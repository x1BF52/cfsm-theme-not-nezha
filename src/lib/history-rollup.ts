import { medianGap } from './outages.ts'
import { mergeHistoryPoints } from './protocol.ts'
import type { HistoryPoint } from './types.ts'

// 当历史步长 <= 15s 时，D1 本身已是高频采样，不存在聚合口径错配，可直接实时追加
export const HIGH_FREQ_PASSTHROUGH_BUCKET_MS = 15_000
// 高频 WS 流至少需覆盖半个时间桶才具统计代表性，防止 1~5 个 2s 瞬时样本在曲线末尾拉出尖刺
export const MIN_HIGH_FREQ_BUCKET_SPAN_RATIO = 0.5
// 非高频（每上报周期仅推单点）流需距离上一个历史点至少达到 80% 步长才视为新一轮周期上报
export const MIN_PERIODIC_GAP_RATIO = 0.8
// 单个开放桶保留的原始样本上限，超过后按等步长均匀稀疏以保持时间跨度与均值稳定
export const MAX_OPEN_BUCKET_SAMPLES = 2_000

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
  /** 此前是否已观测到高频子间隔 WS 样本（跨桶滚动时保持记忆） */
  observedHighFreq?: boolean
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

function thinSamplesPreservingSpan(
  samples: readonly HistoryPoint[],
  limit: number
): HistoryPoint[] {
  if (samples.length <= limit || limit < 2) return [...samples]
  const out: HistoryPoint[] = []
  const lastIdx = samples.length - 1
  const step = lastIdx / (limit - 1)
  for (let i = 0; i < limit; i += 1) {
    const idx = i === limit - 1 ? lastIdx : Math.round(i * step)
    const item = samples[idx]
    if (item) out.push(item)
  }
  return out
}

// 依据 D1 历史点中位步长与节点 report_interval 推导当前曲线的时间桶宽度。
// 对仅含少量断线前后样本的短窗口做上限约束，避免一次长断线把中位步长误拉大成数十分钟。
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

  const driftCeiling = expected > 0 ? Math.ceil(expected * 1.25) : 0
  const downsampleCeiling =
    windowMs && Number.isFinite(windowMs) && windowMs > 0
      ? Math.ceil(windowMs / 60)
      : expected > 0
        ? Math.max(expected * 4, 900_000)
        : 900_000
  const maxReasonableGap = Math.max(driftCeiling, downsampleCeiling)

  if (rawGap <= 0) return expected
  if (expected > 0 && rawGap > maxReasonableGap) {
    // 严重断线把中位步长拉偏时，退回常规上报周期与长窗降采样上限中的较大者
    return Math.max(expected, downsampleCeiling)
  }
  const boundedGap = Math.min(rawGap, maxReasonableGap)
  return Math.max(boundedGap, expected)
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

function isBucketMature(
  bucket: readonly HistoryPoint[],
  bucketMs: number,
  isHighFreq: boolean,
  prevAnchorTs: number
): boolean {
  if (bucket.length === 0) return false
  const firstTs = bucket[0]!.timestamp
  const lastTs = bucket[bucket.length - 1]!.timestamp
  const spanMs = Math.max(0, lastTs - firstTs)

  if (isHighFreq) {
    return spanMs >= bucketMs * MIN_HIGH_FREQ_BUCKET_SPAN_RATIO
  }

  // 非高频流（单点周期上报）：无历史基线时直接展示；已有基线时需满足一个完整上报步长
  if (!Number.isFinite(prevAnchorTs)) return true
  if (spanMs >= bucketMs * MIN_HIGH_FREQ_BUCKET_SPAN_RATIO) return true
  return lastTs - prevAnchorTs >= bucketMs * MIN_PERIODIC_GAP_RATIO
}

// 将实时 WS 样本按当前历史曲线的时间桶步长做同口径滚动聚合：
// 1. 严格忽略 <= baseData 最新时间戳的样本（防止重放已入库批次污染历史区间或覆盖 D1 均值）
// 2. 当步长 <= 15s（本身为高频历史）时直通追加
// 3. 否则按 bucketMs 顺序分桶；已完结且成熟的桶归档进 baseData，末尾未满半个步长的碎片暂存不画，消除尾部针刺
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
  } = options

  const lastBaseTs = getLatestTimestamp(baseData)
  const effectiveBucketMs = Math.max(
    Number.isFinite(baseBucketMs) && baseBucketMs > 0 ? baseBucketMs : 0,
    Number.isFinite(expectedIntervalMs) && expectedIntervalMs > 0
      ? expectedIntervalMs
      : 0
  )

  const filteredRaw: HistoryPoint[] = []
  for (const pt of openSamples) {
    if (Number.isFinite(pt.timestamp) && pt.timestamp > lastBaseTs) {
      filteredRaw.push(pt)
    }
  }
  for (const pt of incomingSamples) {
    if (Number.isFinite(pt.timestamp) && pt.timestamp > lastBaseTs) {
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

  // 检测实时样本间是否存在高频子间隔（< 0.5 * bucketMs）
  let detectedHighFreq = initialHighFreq
  if (!detectedHighFreq) {
    for (let i = 1; i < sortedLive.length; i += 1) {
      const delta = sortedLive[i]!.timestamp - sortedLive[i - 1]!.timestamp
      if (delta > 0 && delta < effectiveBucketMs * 0.5) {
        detectedHighFreq = true
        break
      }
    }
  }

  // 按每个桶首个样本的时间戳顺序分桶，避免固定取模在周期轻微漂移时把末尾全量样本切到下一个空桶
  const buckets: HistoryPoint[][] = []
  for (const pt of sortedLive) {
    const current = buckets[buckets.length - 1]
    if (!current) {
      buckets.push([pt])
      continue
    }
    const bucketStart = current[0]!.timestamp
    if (pt.timestamp - bucketStart < effectiveBucketMs) {
      current.push(pt)
    } else {
      buckets.push([pt])
    }
  }

  const closedAggregated: HistoryPoint[] = []
  let anchorTs = lastBaseTs

  for (let i = 0; i < buckets.length - 1; i += 1) {
    const bucket = buckets[i]!
    if (isBucketMature(bucket, effectiveBucketMs, detectedHighFreq, anchorTs)) {
      const agg = aggregateHistoryBucket(bucket)
      closedAggregated.push(agg)
      anchorTs = agg.timestamp
    }
  }

  const nextBaseData =
    closedAggregated.length > 0
      ? mergeHistoryPoints(baseData, closedAggregated, windowMs)
      : baseData

  const trailingRaw = buckets[buckets.length - 1] ?? []
  const boundedOpen = thinSamplesPreservingSpan(
    trailingRaw,
    MAX_OPEN_BUCKET_SAMPLES
  )

  const tailMature = isBucketMature(
    boundedOpen,
    effectiveBucketMs,
    detectedHighFreq,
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
