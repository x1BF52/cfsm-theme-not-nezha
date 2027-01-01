import { medianGap } from './outages.ts'
import { mergeHistoryPoints } from './protocol.ts'
import type { HistoryPoint } from './types.ts'

// 当历史步长 <= 15s 时，D1 本身已是高频采样，不存在聚合口径错配，可直接实时追加
export const HIGH_FREQ_PASSTHROUGH_BUCKET_MS = 15_000
// 高频 WS 流至少需覆盖半个时间桶才具统计代表性，防止 1~5 个 2s 瞬时样本在曲线末尾拉出尖刺
export const MIN_HIGH_FREQ_BUCKET_SPAN_RATIO = 0.5
// 非高频（每上报周期仅推单点）流需距离上一个历史点至少达到 80% 步长才视为新一轮周期上报
export const MIN_PERIODIC_GAP_RATIO = 0.8
// 单个开放桶保留的原始样本上限，超过后按等步长均匀稀疏并保留峰值索引
export const MAX_OPEN_BUCKET_SAMPLES = 2_000
// 允许的客户端/服务端时钟轻微超前容差（与 monitor-recovery.ts 一致取 60 秒），防止超前时间戳裁掉短窗历史
export const MAX_FUTURE_TIMESTAMP_SKEW_MS = 60_000

// 与上游 CF-Server-Monitor (src/utils/historyFields.js) 保持完全一致的聚合口径：
// - CPU / 内存 / Swap / 探测延迟与丢包：桶内均值 (avg)
// - 瞬时网速 / 进程数 / 连接数：桶内峰值 (max)
// - 总量容量与 load_avg：桶内最新有效值 (last)
const AVG_NUMERIC_FIELDS = ['cpu', 'ram_used', 'swap_used'] as const

const AVG_PROBE_FIELDS = [
  'ping_ct',
  'ping_cu',
  'ping_cm',
  'ping_bd',
  'ping_node_1',
  'ping_node_2',
  'ping_node_3',
  'ping_node_4',
  'loss_ct',
  'loss_cu',
  'loss_cm',
  'loss_bd',
  'loss_node_1',
  'loss_node_2',
  'loss_node_3',
  'loss_node_4',
] as const

const MAX_NUMERIC_FIELDS = [
  'net_in_speed',
  'net_out_speed',
  'processes',
  'tcp_conn',
  'udp_conn',
] as const

const LATEST_NUMERIC_FIELDS = [
  'ram_total',
  'swap_total',
  'disk_total',
  'disk_used',
] as const

export interface HistoryRollupOptions {
  /** 历史时间窗口长度（毫秒）；传入时裁剪超出最新时间戳 - windowMs 的旧点 */
  windowMs?: number
  /** 由 D1 历史点算出的基准时间桶宽度（毫秒） */
  baseBucketMs?: number
  /** 节点配置的常规上报周期（毫秒，server.report_interval * 1000） */
  expectedIntervalMs?: number
  /** 节点配置的 WSS 实时上报周期（毫秒，server.wss_report_interval * 1000） */
  wssIntervalMs?: number
  /** 此前是否已观测到高频子间隔 WS 样本（跨桶滚动时保持记忆，降级为周期单点时自动复位） */
  observedHighFreq?: boolean
  /** 允许接收的最大时间戳上限（毫秒），用于拦截异常未来时间戳冲毁历史窗口 */
  maxTimestamp?: number
}

export interface HistoryRollupResult {
  /** 归档已完结桶后的稳定基线（不含当前未完结开放桶，按 windowMs 裁剪） */
  baseData: HistoryPoint[]
  /** 可直接喂给图表的完整曲线（baseData + 已成熟的开放桶） */
  displayData: HistoryPoint[]
  /** 当前最后一个仍处于开放状态的原始样本队列 */
  openSamples: HistoryPoint[]
  /** 供后续调用沿用的高频流记忆标记 */
  observedHighFreq: boolean
  /** 相对输入 baseData，本次是否有新的完结桶归档 */
  baseChanged: boolean
  /** 当前开放桶是否已成熟并追加到 displayData 末尾 */
  hasMatureTail: boolean
}

function getLatestTimestamp(rows: readonly { timestamp: number }[]): number {
  let latest = Number.NEGATIVE_INFINITY
  for (const row of rows) {
    if (Number.isFinite(row.timestamp) && row.timestamp > latest) {
      latest = row.timestamp
    }
  }
  return latest
}

function dedupeAndSortPoints(points: readonly HistoryPoint[]): HistoryPoint[] {
  if (points.length === 0) return []
  return mergeHistoryPoints([], [...points])
}

// 超过上限时均匀稀疏，同时强制保留首尾与全部 MAX_NUMERIC_FIELDS 峰值样本，防止网速/连接数峰值丢失
function thinSamplesPreservingSpanAndPeaks(
  samples: readonly HistoryPoint[],
  limit: number
): HistoryPoint[] {
  if (samples.length <= limit || limit < 2) return [...samples]
  const lastIdx = samples.length - 1
  const pinned = new Set<number>([0, lastIdx])

  for (const key of MAX_NUMERIC_FIELDS) {
    let maxIdx = -1
    let maxVal = Number.NEGATIVE_INFINITY
    for (let i = 0; i < samples.length; i += 1) {
      const v = samples[i]?.[key]
      if (typeof v === 'number' && Number.isFinite(v) && v > maxVal) {
        maxVal = v
        maxIdx = i
      }
    }
    if (maxIdx !== -1) pinned.add(maxIdx)
  }

  const step = lastIdx / (limit - 1)
  const picked = new Set<number>(pinned)
  for (let i = 0; i < limit; i += 1) {
    const idx = i === limit - 1 ? lastIdx : Math.round(i * step)
    picked.add(idx)
  }

  // 若网格与峰值合并后略超 limit，从非 pinned 索引中均匀裁剪至严格 <= limit
  const sorted = Array.from(picked).sort((a, b) => a - b)
  if (sorted.length > limit) {
    const excess = sorted.length - limit
    const removable = sorted.filter((idx) => !pinned.has(idx))
    const dropSet = new Set<number>()
    const dropStep = removable.length / excess
    for (let i = 0; i < excess; i += 1) {
      const idx = removable[Math.min(removable.length - 1, Math.floor(i * dropStep))]
      if (idx !== undefined) dropSet.add(idx)
    }
    return sorted
      .filter((idx) => !dropSet.has(idx))
      .map((idx) => samples[idx]!)
  }

  return sorted.map((idx) => samples[idx]!)
}

// 依据 D1 历史点中位步长与节点 report_interval 推导当前曲线的时间桶宽度：
// - expected 未知（如 /api/history 先于 /api/server 返回）时，绝不按短窗 windowMs/60 错压 180s 步长
// - expected 已知且遭遇严重断线拉偏中位步长时，干净退回 expected（避免把 5s 快报节点放大成 60s）
// - >1h 长窗口允许保留后端按 long_history_points 降采样后的合理步长
export function resolveHistoryBucketMs(
  httpRows: readonly { timestamp: number }[],
  expectedIntervalMs?: number,
  windowMs?: number
): number {
  const expected =
    typeof expectedIntervalMs === 'number' &&
    Number.isFinite(expectedIntervalMs) &&
    expectedIntervalMs > 0
      ? expectedIntervalMs
      : 0

  const tsSet = new Set<number>()
  for (const row of httpRows) {
    if (Number.isFinite(row.timestamp) && row.timestamp > 0) {
      tsSet.add(row.timestamp)
    }
  }
  const sorted = Array.from(tsSet).sort((a, b) => a - b)
  const rawGap = medianGap(sorted)

  if (rawGap <= 0) return expected

  const isLongWindow =
    typeof windowMs === 'number' &&
    Number.isFinite(windowMs) &&
    windowMs > 3_600_000
  const longWindowCeiling = isLongWindow ? Math.ceil(windowMs / 60) : 0

  if (expected > 0) {
    // <=1h 后端不做降采样，仅允许 Agent 周期正常漂移（+25%）；>1h 才放宽到长窗降采样上限
    const driftCeiling = Math.ceil(expected * 1.25)
    const maxReasonableGap = Math.max(driftCeiling, longWindowCeiling)
    if (rawGap > maxReasonableGap) {
      return expected
    }
    return Math.max(rawGap, expected)
  }

  // expected 未知：仅防止极端多小时断线拉爆桶宽，绝不误伤常规 60s/180s/300s 上报周期
  const unknownCeiling = Math.max(900_000, longWindowCeiling)
  return Math.min(rawGap, unknownCeiling)
}

// 将同一时间桶内的多个原始样本聚合为单个与 D1 口径一致的历史数据点
export function aggregateHistoryBucket(
  samples: readonly HistoryPoint[]
): HistoryPoint {
  const ordered = dedupeAndSortPoints(samples)
  const last = ordered[ordered.length - 1]
  if (!last) {
    return { timestamp: 0 }
  }
  if (ordered.length === 1) {
    return { ...last }
  }

  const out: HistoryPoint = { timestamp: last.timestamp }
  const outRec = out as unknown as Record<string, unknown>

  for (const key of AVG_NUMERIC_FIELDS) {
    let sum = 0
    let count = 0
    for (const s of ordered) {
      const v = s[key]
      if (typeof v === 'number' && Number.isFinite(v)) {
        sum += v
        count += 1
      }
    }
    if (count > 0) {
      outRec[key] = sum / count
    }
  }

  for (const key of AVG_PROBE_FIELDS) {
    let sum = 0
    let count = 0
    let sawNull = false
    let sawFalse = false
    for (const s of ordered) {
      const v = s[key]
      if (typeof v === 'number' && Number.isFinite(v)) {
        sum += v
        count += 1
      } else if (v === null) {
        sawNull = true
      } else if (v === false) {
        sawFalse = true
      }
    }
    if (count > 0) {
      outRec[key] = sum / count
    } else if (sawNull) {
      outRec[key] = null
    } else if (sawFalse) {
      outRec[key] = false
    }
  }

  for (const key of MAX_NUMERIC_FIELDS) {
    let max = Number.NEGATIVE_INFINITY
    let count = 0
    for (const s of ordered) {
      const v = s[key]
      if (typeof v === 'number' && Number.isFinite(v)) {
        if (v > max) max = v
        count += 1
      }
    }
    if (count > 0) {
      outRec[key] = max
    }
  }

  for (const key of LATEST_NUMERIC_FIELDS) {
    for (let i = ordered.length - 1; i >= 0; i -= 1) {
      const v = ordered[i]?.[key]
      if (typeof v === 'number' && Number.isFinite(v)) {
        outRec[key] = v
        break
      }
    }
  }

  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const v = ordered[i]?.load_avg
    if (typeof v === 'string' && v.trim().length > 0) {
      out.load_avg = v
      break
    }
  }

  return out
}

function isTailBucketMature(
  bucket: readonly HistoryPoint[],
  bucketMs: number,
  isHighFreq: boolean,
  prevAnchorTs: number
): boolean {
  if (bucket.length === 0) return false
  const firstTs = bucket[0]!.timestamp
  const lastTs = bucket[bucket.length - 1]!.timestamp
  const spanMs = Math.max(0, lastTs - firstTs)

  if (isHighFreq || bucket.length >= 2) {
    return spanMs >= bucketMs * MIN_HIGH_FREQ_BUCKET_SPAN_RATIO
  }

  // 非高频单点周期上报：无基线时直接展示；有基线时需间隔 >= 80% 步长
  if (!Number.isFinite(prevAnchorTs)) return true
  return lastTs - prevAnchorTs >= bucketMs * MIN_PERIODIC_GAP_RATIO
}

// 将实时 WS 样本按当前历史曲线的时间桶步长做同口径滚动聚合：
// 1. 严格过滤 <= baseData 最新时间戳的样本及超出 maxTimestamp 的异常未来样本
// 2. 当步长 <= 15s（本身为高频历史）时直通追加
// 3. 顺序分桶时，样本相对桶内前一点间隔 >= 80% 步长或相对桶起点 >= 100% 步长即开启新桶，防止周期早抖动吞并相邻周期
// 4. 高频流降级为周期单点上报（如 WSS 定时休眠）时，若单点已完结且前后均为完整周期，自动放行并复位高频记忆，永不冻结曲线
export function rollupLiveHistory(
  baseData: HistoryPoint[],
  openSamples: readonly HistoryPoint[],
  incomingSamples: readonly HistoryPoint[],
  options: HistoryRollupOptions = {}
): HistoryRollupResult {
  const {
    windowMs,
    baseBucketMs = 0,
    expectedIntervalMs = 0,
    wssIntervalMs = 0,
    observedHighFreq = false,
    maxTimestamp,
  } = options

  const lastBaseTs = getLatestTimestamp(baseData)
  const effectiveBucketMs = Math.max(
    Number.isFinite(baseBucketMs) && baseBucketMs > 0 ? baseBucketMs : 0,
    Number.isFinite(expectedIntervalMs) && expectedIntervalMs > 0
      ? expectedIntervalMs
      : 0
  )
  const upperTs =
    typeof maxTimestamp === 'number' && Number.isFinite(maxTimestamp)
      ? maxTimestamp
      : Number.POSITIVE_INFINITY

  const filteredRaw: HistoryPoint[] = []
  for (const pt of openSamples) {
    if (
      Number.isFinite(pt.timestamp) &&
      pt.timestamp > lastBaseTs &&
      pt.timestamp <= upperTs
    ) {
      filteredRaw.push(pt)
    }
  }
  for (const pt of incomingSamples) {
    if (
      Number.isFinite(pt.timestamp) &&
      pt.timestamp > lastBaseTs &&
      pt.timestamp <= upperTs
    ) {
      filteredRaw.push(pt)
    }
  }

  const hasKnownHighFreqWss =
    effectiveBucketMs > HIGH_FREQ_PASSTHROUGH_BUCKET_MS &&
    Number.isFinite(wssIntervalMs) &&
    wssIntervalMs > 0 &&
    wssIntervalMs < effectiveBucketMs * 0.5

  const initialHighFreq = observedHighFreq || hasKnownHighFreqWss

  if (filteredRaw.length === 0) {
    return {
      baseData,
      displayData: baseData,
      openSamples: [],
      observedHighFreq: initialHighFreq,
      baseChanged: false,
      hasMatureTail: false,
    }
  }

  const sortedLive = dedupeAndSortPoints(filteredRaw)

  // 低步长（<= 15s）或未知步长：直接走逐点追加
  if (effectiveBucketMs <= HIGH_FREQ_PASSTHROUGH_BUCKET_MS) {
    const merged = mergeHistoryPoints(baseData, sortedLive, windowMs)
    return {
      baseData: merged,
      displayData: merged,
      openSamples: [],
      observedHighFreq: initialHighFreq,
      baseChanged: true,
      hasMatureTail: false,
    }
  }

  // 顺序分桶：
  // - 相对桶内上一条样本间隔 >= 80% 步长即开新桶（避免 179s 周期被 180.23s 桶宽成对吞并，也不跨断线合桶）
  // - 相对桶首样本跨度 >= 100% 步长即开新桶
  const periodicSplitGap = effectiveBucketMs * MIN_PERIODIC_GAP_RATIO
  const buckets: HistoryPoint[][] = []
  for (const pt of sortedLive) {
    const current = buckets[buckets.length - 1]
    if (!current) {
      buckets.push([pt])
      continue
    }
    const bucketStart = current[0]!.timestamp
    const prevInBucket = current[current.length - 1]!.timestamp
    if (
      pt.timestamp - prevInBucket < periodicSplitGap &&
      pt.timestamp - bucketStart < effectiveBucketMs
    ) {
      current.push(pt)
    } else {
      buckets.push([pt])
    }
  }

  // 仅在“同一桶内”存在高频子间隔样本时才认定实际观测到高频流，避免跨桶抖动误触
  let sawSubIntervalInsideBucket = false
  for (const bucket of buckets) {
    for (let i = 1; i < bucket.length; i += 1) {
      const delta = bucket[i]!.timestamp - bucket[i - 1]!.timestamp
      if (delta > 0 && delta < effectiveBucketMs * 0.5) {
        sawSubIntervalInsideBucket = true
        break
      }
    }
    if (sawSubIntervalInsideBucket) break
  }

  let detectedHighFreq = initialHighFreq || sawSubIntervalInsideBucket
  const closedAggregated: HistoryPoint[] = []
  let anchorTs = lastBaseTs

  for (let i = 0; i < buckets.length - 1; i += 1) {
    const bucket = buckets[i]!
    const nextBucketStart = buckets[i + 1]![0]!.timestamp
    const firstTs = bucket[0]!.timestamp
    const lastTs = bucket[bucket.length - 1]!.timestamp
    const spanMs = Math.max(0, lastTs - firstTs)

    // 完结桶判定：
    // 1. 多样本桶覆盖 >= 50% 步长：正常成熟归档
    // 2. 单点完结桶且前后均满周期（>= 80% 步长）：确认为周期单点上报（含 WSS 定时休眠降级），归档并复位高频记忆
    const isFullPeriodSinglePoint =
      bucket.length === 1 &&
      (!Number.isFinite(anchorTs) || lastTs - anchorTs >= periodicSplitGap) &&
      nextBucketStart - lastTs >= periodicSplitGap

    if (spanMs >= effectiveBucketMs * MIN_HIGH_FREQ_BUCKET_SPAN_RATIO) {
      const agg = aggregateHistoryBucket(bucket)
      closedAggregated.push(agg)
      anchorTs = agg.timestamp
    } else if (isFullPeriodSinglePoint) {
      const agg = aggregateHistoryBucket(bucket)
      closedAggregated.push(agg)
      anchorTs = agg.timestamp
      if (!sawSubIntervalInsideBucket) {
        detectedHighFreq = false
      }
    }
  }

  const nextBaseData =
    closedAggregated.length > 0
      ? mergeHistoryPoints(baseData, closedAggregated, windowMs)
      : baseData

  const trailingRaw = buckets[buckets.length - 1] ?? []
  const boundedOpen = thinSamplesPreservingSpanAndPeaks(
    trailingRaw,
    MAX_OPEN_BUCKET_SAMPLES
  )

  // 尾部开放桶是否按高频流门槛判定：若本次流已确认降级为周期单点且尾桶本身非多点，直接按周期放行
  const tailIsHighFreq = detectedHighFreq || trailingRaw.length >= 2
  const tailMature = isTailBucketMature(
    boundedOpen,
    effectiveBucketMs,
    tailIsHighFreq,
    anchorTs
  )

  const displayData = tailMature
    ? mergeHistoryPoints(
        nextBaseData,
        [aggregateHistoryBucket(boundedOpen)],
        windowMs
      )
    : nextBaseData

  return {
    baseData: nextBaseData,
    displayData,
    openSamples: boundedOpen,
    observedHighFreq: detectedHighFreq,
    baseChanged: closedAggregated.length > 0,
    hasMatureTail: tailMature,
  }
}
