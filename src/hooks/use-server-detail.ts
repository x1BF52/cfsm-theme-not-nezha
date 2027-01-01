import * as React from 'react'

import {
  useMonitorSocket,
  type ResumeReason,
} from '@/hooks/use-monitor-socket'
import {
  fetchHistory,
  fetchServer,
  isAuthError,
  isForbiddenError,
} from '@/lib/api'
import {
  resolveHistoryBucketMs,
  rollupLiveHistory,
} from '@/lib/history-rollup'
import {
  shouldRefreshServerSnapshot,
  syncHistorySnapshotTick,
} from '@/lib/monitor-recovery'
import { mergeHistoryPoints, sampleToHistoryPoint } from '@/lib/protocol'
import {
  applySampleIfNewer,
  mergeServerSnapshot,
  sanitizeSamplePatch,
} from '@/lib/server-sync'
import type { HistoryPoint, Sample, Server, WsBatchUpdate } from '@/lib/types'

interface HistorySnapshot {
  key: string
  tick: number
  data: HistoryPoint[]
  fetchedAt: number | null
  error: string | null
}

interface CachedHistoryEntry {
  baseData: HistoryPoint[]
  displayData: HistoryPoint[]
  httpWatermarkTs: number
  bucketMs: number
  openSamples: HistoryPoint[]
  observedHighFreq: boolean
  hasMatureTail: boolean
  fetchedAt: number
}

interface UseServerDetailOptions {
  initialHours?: number
  wsTimeoutMinutes?: number
  enabled?: boolean
  onAuthError?: () => void
  onForbiddenError?: () => void
  onResumeSync?: () => void
}

// 根据时间窗口决定历史快照新鲜度，避免切标签页或来回切窗重复读 D1
function historyFreshnessMs(hours: number): number {
  if (hours <= 1) return 30_000
  if (hours <= 24) return 120_000
  return 300_000
}

// 注意：调用方应按 `key={id}` 挂载详情内容组件，让节点切换自然创建全新状态，
// 避免在 effect 中同步重置 state 触发重复历史请求。
export function useServerDetail(
  id: string,
  {
    initialHours = 1,
    wsTimeoutMinutes = 0,
    enabled = true,
    onAuthError,
    onForbiddenError,
    onResumeSync,
  }: UseServerDetailOptions = {}
) {
  const [server, setServer] = React.useState<Server | null>(null)
  const [serverLoading, setServerLoading] = React.useState(true)
  const [serverError, setServerError] = React.useState<string | null>(null)

  const [hours, setHours] = React.useState(initialHours)
  const [historyReloadTick, setHistoryReloadTick] = React.useState(0)
  const requestKey = `${id}:${hours}`
  const [historyState, setHistoryState] = React.useState<HistorySnapshot>({
    key: '',
    tick: -1,
    data: [],
    fetchedAt: null,
    error: null,
  })

  const serverSeqRef = React.useRef(0)
  const serverAbortRef = React.useRef<AbortController | null>(null)
  const lastServerFetchedAtRef = React.useRef(0)
  const historySeqRef = React.useRef(0)
  const historyAbortRef = React.useRef<AbortController | null>(null)
  const hoursRef = React.useRef(hours)
  const historyTickRef = React.useRef(historyReloadTick)
  const lastForcedTickRef = React.useRef(historyReloadTick)
  const historyStateKeyRef = React.useRef('')
  const historyMetaRef = React.useRef<{
    key: string
    fetchedAt: number | null
    error: string | null
  }>({ key: '', fetchedAt: null, error: null })
  // 详情生命周期内的时间窗口内存缓存（按 id:hours 键控，来回切换命中 TTL 直接复用）
  const historyCacheRef = React.useRef<Map<string, CachedHistoryEntry>>(
    new Map()
  )
  // HTTP 历史请求飞行期间暂存的 WS 实时点，返回后按同口径聚合入曲线（容纳 >=2 轮 90 样本批次）
  const pendingHistoryPointsRef = React.useRef<HistoryPoint[]>([])
  const reportIntervalMsRef = React.useRef(0)
  const wssIntervalMsRef = React.useRef(0)
  const hasServerRef = React.useRef(false)
  // 若 WS 首包比 HTTP 快照更早到达，暂存并在 HTTP 返回后立即合并，避免首包丢失
  const pendingSamplesRef = React.useRef<Sample[]>([])
  const onAuthErrorRef = React.useRef(onAuthError)
  const onForbiddenErrorRef = React.useRef(onForbiddenError)
  const onResumeSyncRef = React.useRef(onResumeSync)

  React.useEffect(() => {
    hoursRef.current = hours
  }, [hours])

  React.useEffect(() => {
    historyTickRef.current = historyReloadTick
  }, [historyReloadTick])

  React.useEffect(() => {
    historyStateKeyRef.current = historyState.key
    historyMetaRef.current = {
      key: historyState.key,
      fetchedAt: historyState.fetchedAt,
      error: historyState.error,
    }
  }, [historyState.key, historyState.fetchedAt, historyState.error])

  React.useEffect(() => {
    onAuthErrorRef.current = onAuthError
  }, [onAuthError])

  React.useEffect(() => {
    onForbiddenErrorRef.current = onForbiddenError
  }, [onForbiddenError])

  React.useEffect(() => {
    onResumeSyncRef.current = onResumeSync
  }, [onResumeSync])

  const loadServerSnapshot = React.useCallback(
    (options: { silent?: boolean } = {}) => {
      const { silent = false } = options
      serverAbortRef.current?.abort()
      const controller = new AbortController()
      serverAbortRef.current = controller
      const seq = ++serverSeqRef.current

      fetchServer(id, { signal: controller.signal })
        .then((data) => {
          if (seq !== serverSeqRef.current || controller.signal.aborted) return
          const isFreshSession = !hasServerRef.current
          lastServerFetchedAtRef.current = Date.now()
          reportIntervalMsRef.current =
            typeof data.report_interval === 'number' &&
            Number.isFinite(data.report_interval) &&
            data.report_interval > 0
              ? data.report_interval * 1000
              : 0
          wssIntervalMsRef.current =
            typeof data.wss_report_interval === 'number' &&
            Number.isFinite(data.wss_report_interval) &&
            data.wss_report_interval > 0
              ? data.wss_report_interval * 1000
              : 0
          // 同步置位 hasServerRef，彻底消除 HTTP resolve 与 effect 提交之间的微秒级首包缓存窗口
          hasServerRef.current = true
          const pending =
            pendingSamplesRef.current.length > 0
              ? pendingSamplesRef.current.splice(0)
              : []
          setServer((prev) => {
            let next =
              !isFreshSession && prev && prev.id === data.id
                ? mergeServerSnapshot(prev, data)
                : data
            for (const sample of pending) {
              const applied = applySampleIfNewer(next, sample)
              if (applied.changed) next = applied.server
            }
            return next
          })
          setServerError(null)
        })
        .catch((err: unknown) => {
          if (
            seq !== serverSeqRef.current ||
            controller.signal.aborted
          ) {
            return
          }
          if (isAuthError(err)) {
            onAuthErrorRef.current?.()
            return
          }
          if (isForbiddenError(err)) {
            onForbiddenErrorRef.current?.()
            return
          }
          if (!silent || !hasServerRef.current) {
            setServerError(err instanceof Error ? err.message : String(err))
          }
        })
        .finally(() => {
          if (seq === serverSeqRef.current && !controller.signal.aborted) {
            setServerLoading(false)
          }
        })
    },
    [id]
  )

  const loadHistorySnapshot = React.useCallback(
    (
      targetHours: number,
      options: { silent?: boolean; force?: boolean; tick?: number } = {}
    ) => {
      const { silent = false, force = false } = options
      const targetKey = `${id}:${targetHours}`
      const targetTick = options.tick ?? historyTickRef.current
      const ttl = historyFreshnessMs(targetHours)
      const now = Date.now()
      const meta = historyMetaRef.current

      // 同窗口仍在 TTL 内且无错：复用当前快照，并同步可能因切窗取消而滞后的 tick
      if (
        !force &&
        meta.key === targetKey &&
        !meta.error &&
        meta.fetchedAt !== null &&
        now >= meta.fetchedAt &&
        now - meta.fetchedAt < ttl
      ) {
        if (options.tick !== undefined) {
          const seq = historySeqRef.current
          queueMicrotask(() => {
            if (seq !== historySeqRef.current) return
            setHistoryState((prev) =>
              syncHistorySnapshotTick(prev, targetKey, targetTick)
            )
          })
        }
        return
      }

      // 切换回刚看过的历史窗口且仍在内存缓存 TTL 内：跳过 D1 查询，通过微任务提交复用缓存
      const cached = !force ? historyCacheRef.current.get(targetKey) : undefined
      if (cached && now - cached.fetchedAt < ttl) {
        historyAbortRef.current?.abort()
        const seq = ++historySeqRef.current
        let nextEntry = cached
        if (targetHours <= 24 && pendingHistoryPointsRef.current.length > 0) {
          const buffered = pendingHistoryPointsRef.current.splice(0)
          const windowMs = targetHours * 3_600_000
          const rolled = rollupLiveHistory(
            cached.baseData,
            cached.openSamples,
            buffered,
            {
              windowMs,
              baseBucketMs: cached.bucketMs,
              expectedIntervalMs: reportIntervalMsRef.current,
              wssIntervalMs: wssIntervalMsRef.current,
              observedHighFreq: cached.observedHighFreq,
            }
          )
          const updatedAt =
            rolled.baseChanged || rolled.hasMatureTail || cached.hasMatureTail
              ? Date.now()
              : cached.fetchedAt
          nextEntry = {
            ...cached,
            baseData: rolled.baseData,
            displayData: rolled.displayData,
            openSamples: rolled.openSamples,
            observedHighFreq: rolled.observedHighFreq,
            hasMatureTail: rolled.hasMatureTail,
            fetchedAt: updatedAt,
          }
          historyCacheRef.current.set(targetKey, nextEntry)
        }
        queueMicrotask(() => {
          if (seq !== historySeqRef.current) return
          historyStateKeyRef.current = targetKey
          setHistoryState({
            key: targetKey,
            tick: targetTick,
            data: nextEntry.displayData,
            fetchedAt: nextEntry.fetchedAt,
            error: null,
          })
        })
        return
      }

      historyAbortRef.current?.abort()
      const controller = new AbortController()
      historyAbortRef.current = controller
      const seq = ++historySeqRef.current

      fetchHistory(id, targetHours, { signal: controller.signal })
        .then((rows) => {
          if (seq !== historySeqRef.current || controller.signal.aborted) return
          const httpRows = Array.isArray(rows) ? rows : []
          const fetchedAt = Date.now()
          const windowMs = targetHours <= 24 ? targetHours * 3_600_000 : undefined
          const httpWatermarkTs = httpRows.reduce(
            (max, row) => (row.timestamp > max ? row.timestamp : max),
            Number.NEGATIVE_INFINITY
          )
          const bucketMs = resolveHistoryBucketMs(
            httpRows,
            reportIntervalMsRef.current,
            windowMs
          )
          const prevEntry = historyCacheRef.current.get(targetKey)
          let nextEntry: CachedHistoryEntry

          if (targetHours <= 24) {
            const buffered =
              pendingHistoryPointsRef.current.length > 0
                ? pendingHistoryPointsRef.current.splice(0)
                : []
            // 仅保留严格晚于本次 D1 快照且原本来自 WS 聚合归档的已完成桶，防止旧 D1 点回灌或覆盖均值
            const prevClosedLive = prevEntry
              ? prevEntry.baseData.filter(
                  (pt) =>
                    pt.timestamp > prevEntry.httpWatermarkTs &&
                    pt.timestamp > httpWatermarkTs
                )
              : []
            const seedBase =
              prevClosedLive.length > 0
                ? mergeHistoryPoints(httpRows, prevClosedLive, windowMs)
                : httpRows
            const seedOpen = prevEntry
              ? prevEntry.openSamples.filter(
                  (pt) => pt.timestamp > httpWatermarkTs
                )
              : []
            const rolled = rollupLiveHistory(seedBase, seedOpen, buffered, {
              windowMs,
              baseBucketMs: bucketMs,
              expectedIntervalMs: reportIntervalMsRef.current,
              wssIntervalMs: wssIntervalMsRef.current,
              observedHighFreq: prevEntry?.observedHighFreq ?? false,
            })
            nextEntry = {
              baseData: rolled.baseData,
              displayData: rolled.displayData,
              httpWatermarkTs,
              bucketMs,
              openSamples: rolled.openSamples,
              observedHighFreq: rolled.observedHighFreq,
              hasMatureTail: rolled.hasMatureTail,
              fetchedAt,
            }
          } else {
            nextEntry = {
              baseData: httpRows,
              displayData: httpRows,
              httpWatermarkTs,
              bucketMs,
              openSamples: [],
              observedHighFreq: false,
              hasMatureTail: false,
              fetchedAt,
            }
          }

          historyCacheRef.current.set(targetKey, nextEntry)
          historyStateKeyRef.current = targetKey
          setHistoryState({
            key: targetKey,
            tick: targetTick,
            data: nextEntry.displayData,
            fetchedAt,
            error: null,
          })
        })
        .catch((err: unknown) => {
          if (
            seq !== historySeqRef.current ||
            controller.signal.aborted
          ) {
            return
          }
          if (isAuthError(err)) {
            onAuthErrorRef.current?.()
            return
          }
          if (isForbiddenError(err)) {
            onForbiddenErrorRef.current?.()
            return
          }
          if (!silent || meta.key !== targetKey) {
            setHistoryState({
              key: targetKey,
              tick: targetTick,
              data: [],
              fetchedAt: null,
              error: err instanceof Error ? err.message : String(err),
            })
          } else {
            // 静默恢复替代手动刷新并失败时，保留旧曲线同时收尾 loading
            setHistoryState((prev) =>
              syncHistorySnapshotTick(prev, targetKey, targetTick)
            )
          }
        })
    },
    [id]
  )

  // 首次加载节点详情；离开 ready 态时清理敏感缓存，防止门禁重检期间闪现旧数据
  React.useEffect(() => {
    if (!enabled) {
      serverSeqRef.current += 1
      serverAbortRef.current?.abort()
      historySeqRef.current += 1
      historyAbortRef.current?.abort()
      hasServerRef.current = false
      lastServerFetchedAtRef.current = 0
      reportIntervalMsRef.current = 0
      wssIntervalMsRef.current = 0
      pendingSamplesRef.current = []
      pendingHistoryPointsRef.current = []
      historyCacheRef.current.clear()
      historyMetaRef.current = { key: '', fetchedAt: null, error: null }
      return
    }
    loadServerSnapshot({ silent: false })
    return () => {
      serverSeqRef.current += 1
      serverAbortRef.current?.abort()
    }
  }, [enabled, loadServerSnapshot])

  // 首次或切换时间窗口/手动刷新时拉取历史曲线（切回近期看过的窗口复用缓存，仅手动刷新强制重拉）
  React.useEffect(() => {
    if (!enabled) return
    const isManualReload = historyReloadTick !== lastForcedTickRef.current
    lastForcedTickRef.current = historyReloadTick
    loadHistorySnapshot(hours, {
      silent: false,
      force: isManualReload,
      tick: historyReloadTick,
    })
    return () => {
      historySeqRef.current += 1
      historyAbortRef.current?.abort()
    }
  }, [enabled, hours, historyReloadTick, loadHistorySnapshot])

  const handleFlush = React.useCallback(
    (batches: WsBatchUpdate[]) => {
      const relevantSamples = batches.flatMap((msg) =>
        msg.updates
          .filter((u) => u.serverId === id)
          .flatMap((u) => u.samples)
      )
      if (relevantSamples.length === 0) return

      if (!hasServerRef.current) {
        // HTTP 快照尚未返回，先在 updater 外缓存最新 20 条样本，待快照返回后补齐
        pendingSamplesRef.current = [
          ...pendingSamplesRef.current,
          ...relevantSamples,
        ].slice(-20)
      } else {
        setServer((prev) => {
          if (!prev) return prev
          let next = prev
          let changed = false
          for (const sample of relevantSamples) {
            const applied = applySampleIfNewer(next, sample)
            if (applied.changed) {
              next = applied.server
              changed = true
            }
          }
          return changed ? next : prev
        })
      }

      // 短/中时间窗口（<= 24h）将实时样本平滑追加到历史曲线；若目标窗口尚在加载，则先暂存待合并
      const currentHours = hoursRef.current
      if (currentHours <= 24) {
        const addedPoints: HistoryPoint[] = []
        for (const sample of relevantSamples) {
          const patch = sanitizeSamplePatch(
            sample.data || sample.payload || sample.metrics
          )
          const ts =
            Number.isFinite(sample.ts) && sample.ts > 0
              ? sample.ts
              : typeof patch.timestamp === 'number' && patch.timestamp > 0
                ? patch.timestamp
                : 0
          const pt = sampleToHistoryPoint(ts, patch)
          if (pt) addedPoints.push(pt)
        }

        if (addedPoints.length > 0) {
          const targetKey = `${id}:${currentHours}`
          const windowMs = currentHours * 3_600_000
          const entry = historyCacheRef.current.get(targetKey)
          if (
            historyStateKeyRef.current !== targetKey ||
            !entry ||
            historyMetaRef.current.error
          ) {
            pendingHistoryPointsRef.current = [
              ...pendingHistoryPointsRef.current,
              ...addedPoints,
            ].slice(-240)
          } else {
            const incoming =
              pendingHistoryPointsRef.current.length > 0
                ? [...pendingHistoryPointsRef.current.splice(0), ...addedPoints]
                : addedPoints
            const rolled = rollupLiveHistory(
              entry.baseData,
              entry.openSamples,
              incoming,
              {
                windowMs,
                baseBucketMs: entry.bucketMs,
                expectedIntervalMs: reportIntervalMsRef.current,
                wssIntervalMs: wssIntervalMsRef.current,
                observedHighFreq: entry.observedHighFreq,
              }
            )
            const shouldCommit =
              rolled.baseChanged || rolled.hasMatureTail || entry.hasMatureTail
            const nextFetchedAt = shouldCommit ? Date.now() : entry.fetchedAt
            historyCacheRef.current.set(targetKey, {
              ...entry,
              baseData: rolled.baseData,
              displayData: rolled.displayData,
              openSamples: rolled.openSamples,
              observedHighFreq: rolled.observedHighFreq,
              hasMatureTail: rolled.hasMatureTail,
              fetchedAt: nextFetchedAt,
            })
            if (shouldCommit) {
              setHistoryState((prev) => {
                if (prev.key !== targetKey || prev.error) return prev
                return {
                  ...prev,
                  data: rolled.displayData,
                  fetchedAt: nextFetchedAt,
                }
              })
            }
          }
        }
      }
    },
    [id]
  )

  const handleResume = React.useCallback(
    (reason: ResumeReason) => {
      onResumeSyncRef.current?.()
      if (
        shouldRefreshServerSnapshot(
          reason,
          lastServerFetchedAtRef.current,
          Date.now()
        )
      ) {
        loadServerSnapshot({ silent: true })
      }
      // 异常断线自动重连成功后强制补齐缺失历史，避免断网期间在图表与断线分析里留下假空档
      loadHistorySnapshot(hoursRef.current, {
        silent: true,
        force: reason === 'reconnect',
      })
    },
    [loadServerSnapshot, loadHistorySnapshot]
  )

  const { connection, frozenAt, reconnect } = useMonitorSocket({
    path: `/api/ws?subscribe=${encodeURIComponent(id)}`,
    enabled,
    latestReportAt: server?.last_updated ?? 0,
    timeoutMinutes: wsTimeoutMinutes,
    onFlush: handleFlush,
    onResume: handleResume,
  })

  const historyMatchesKey = historyState.key === requestKey
  const history = historyMatchesKey ? historyState.data : []
  const historyError = historyMatchesKey ? historyState.error : null
  const historyFetchedAt = historyMatchesKey ? historyState.fetchedAt : null
  const historyLoading =
    enabled && (!historyMatchesKey || historyState.tick !== historyReloadTick)

  const retryServer = React.useCallback(() => {
    setServerLoading(true)
    setServerError(null)
    onResumeSyncRef.current?.()
    loadServerSnapshot({ silent: false })
  }, [loadServerSnapshot])

  const retryHistory = React.useCallback(() => {
    setHistoryReloadTick((n) => n + 1)
  }, [])

  return {
    server: enabled ? server : null,
    serverLoading: enabled ? serverLoading : true,
    serverError: enabled ? serverError : null,
    history: enabled ? history : [],
    historyLoading,
    historyError: enabled ? historyError : null,
    historyFetchedAt: enabled ? historyFetchedAt : null,
    hours,
    setHours,
    connection,
    frozenAt,
    reconnect,
    retryServer,
    retryHistory,
  }
}
