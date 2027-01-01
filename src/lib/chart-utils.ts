import { computeGapThreshold } from './outages.ts'

export function formatSpeedAxis(v: number): string {
  if (!Number.isFinite(v) || v === 0) return '0'
  const abs = Math.abs(v)
  if (abs < 1024) return `${Math.round(v)}B/s`
  const units = ['K/s', 'M/s', 'G/s', 'T/s']
  const i = Math.max(
    0,
    Math.min(Math.floor(Math.log(abs) / Math.log(1024)) - 1, units.length - 1)
  )
  const value = v / Math.pow(1024, i + 1)
  const rounded =
    Math.abs(value) < 10 ? Number(value.toFixed(1)) : Math.round(value)
  return `${rounded}${units[i] ?? 'K/s'}`
}

export function formatLossAxis(v: number, maxVal: number): string {
  if (!Number.isFinite(v)) return ''
  if (v === 0) return '0%'
  if (maxVal > 0 && maxVal <= 5) {
    return `${Number(v.toFixed(1))}%`
  }
  return `${Math.round(v)}%`
}

// 按 1024 进制生成严格递增且覆盖 maxBytesPerSec 的网速刻度，修复 0.2/1/2 B/s 重复刻度与 1023→1024 跳变
export function buildBinarySpeedTicks(maxBytesPerSec: number): number[] {
  if (!Number.isFinite(maxBytesPerSec) || maxBytesPerSec <= 0) {
    return [0, 256, 512, 768, 1024]
  }

  // < 1 KB/s 使用严格递增整数步长，避免 Math.round 产生 [0, 0, 1, 1] 重复刻度
  if (maxBytesPerSec < 1024) {
    const intSteps = [1, 2, 4, 8, 16, 32, 64, 128, 256]
    const step = intSteps.find((s) => s * 4 >= maxBytesPerSec) ?? 256
    const count = Math.max(1, Math.min(4, Math.ceil(maxBytesPerSec / step)))
    const ticks: number[] = []
    for (let i = 0; i <= count; i += 1) {
      ticks.push(i * step)
    }
    return ticks
  }

  let unit = 1024
  const units = [1024, 1024 ** 2, 1024 ** 3, 1024 ** 4]
  for (const u of units) {
    if (maxBytesPerSec >= u) unit = u
  }

  const scaled = maxBytesPerSec / unit
  const niceSteps = [
    0.25, 0.5, 1, 2, 2.5, 4, 5, 8, 10, 16, 20, 25, 32, 50, 64, 100, 128, 200,
    256, 512, 1024,
  ]
  const rawStep = scaled / 4
  const step = niceSteps.find((s) => s >= rawStep) ?? Math.ceil(rawStep)
  const top = Math.ceil(scaled / step) * step

  const ticks: number[] = []
  for (let v = 0; v <= top + step * 0.001; v += step) {
    const val = Math.round(v * unit)
    if (ticks.length === 0 || val > (ticks[ticks.length - 1] ?? -1)) {
      ticks.push(val)
    }
    if (ticks.length >= 6) break
  }

  const last = ticks[ticks.length - 1] ?? 0
  if (last < maxBytesPerSec) {
    ticks.push(Math.round((top + step) * unit))
  }
  return ticks
}

// 与 outages.ts 共享同一空档阈值，在真实断线处插入 null 断点行
export function insertGapBreaksWithThreshold<T extends { t: number }>(
  rows: T[],
  makeGap: (t: number) => T,
  expectedIntervalMs?: number
): T[] {
  if (rows.length < 2) return rows
  const timestamps = rows.map((r) => r.t)
  const threshold = computeGapThreshold(timestamps, expectedIntervalMs)

  const out: T[] = []
  for (let i = 0; i < rows.length; i += 1) {
    const curr = rows[i]
    if (!curr) continue
    const prev = rows[i - 1]
    if (prev && curr.t - prev.t > threshold) {
      out.push(makeGap(prev.t + 1))
    }
    out.push(curr)
  }
  return out
}

// 多序列独立极值保留降采样：
// 1. 保留每段首尾采样点
// 2. 在每个桶内，对每条可见序列分别保留最小值、最大值以及 null 缺测边界，避免主线峰值掩盖辅线尖刺
export function downsampleMultiSeries<T extends { t: number }>(
  rows: T[],
  seriesKeys: (keyof T)[],
  isGap: (row: T) => boolean,
  maxPoints = 600
): T[] {
  if (rows.length <= maxPoints || seriesKeys.length === 0) return rows

  const segments: { gap: boolean; rows: T[] }[] = []
  for (const row of rows) {
    if (isGap(row)) {
      segments.push({ gap: true, rows: [row] })
    } else {
      const last = segments[segments.length - 1]
      if (last && !last.gap) last.rows.push(row)
      else segments.push({ gap: false, rows: [row] })
    }
  }

  const totalReal = segments.reduce(
    (acc, s) => acc + (s.gap ? 0 : s.rows.length),
    0
  )
  const out: T[] = []

  for (const seg of segments) {
    if (seg.gap) {
      const gapRow = seg.rows[0]
      if (gapRow) out.push(gapRow)
      continue
    }
    const segLen = seg.rows.length
    const budget = Math.max(
      4,
      Math.round((segLen / Math.max(1, totalReal)) * maxPoints)
    )
    if (segLen <= budget) {
      out.push(...seg.rows)
      continue
    }

    // 按序列数分配桶数量，控制合并后的总点数接近预算
    const picksPerBucket = Math.min(6, seriesKeys.length * 2)
    const bucketCount = Math.max(1, Math.floor(budget / picksPerBucket))
    const bucketSize = Math.ceil(segLen / bucketCount)

    const picked = new Set<number>([0, segLen - 1])

    for (let i = 0; i < segLen; i += bucketSize) {
      const end = Math.min(i + bucketSize, segLen)
      for (const key of seriesKeys) {
        let minIdx = -1
        let maxIdx = -1
        let minVal = Infinity
        let maxVal = -Infinity
        let firstNullIdx = -1

        for (let j = i; j < end; j += 1) {
          const row = seg.rows[j]
          if (!row) continue
          const raw = row[key]
          const v =
            typeof raw === 'number' && Number.isFinite(raw) ? raw : null
          if (v === null) {
            if (firstNullIdx === -1) firstNullIdx = j
            continue
          }
          if (v < minVal) {
            minVal = v
            minIdx = j
          }
          if (v > maxVal) {
            maxVal = v
            maxIdx = j
          }
        }

        if (minIdx !== -1) picked.add(minIdx)
        if (maxIdx !== -1) picked.add(maxIdx)
        // 若桶内同时存在有效值和缺失值，保留缺失边界避免错误跨段连线
        if (firstNullIdx !== -1 && (minIdx !== -1 || maxIdx !== -1)) {
          picked.add(firstNullIdx)
        }
      }
    }

    const initialSorted = Array.from(picked).sort((a, b) => a - b)
    // 二次边界补洞：确保任意单条序列的两个相邻选中有效点之间若原数组存在 null，绝不跨缺测连出假桥
    const bridgedNulls: number[] = []
    for (let k = 1; k < initialSorted.length; k += 1) {
      const prevIdx = initialSorted[k - 1]!
      const currIdx = initialSorted[k]!
      if (currIdx - prevIdx <= 1) continue
      for (const key of seriesKeys) {
        const pv = seg.rows[prevIdx]?.[key]
        const cv = seg.rows[currIdx]?.[key]
        const pValid = typeof pv === 'number' && Number.isFinite(pv)
        const cValid = typeof cv === 'number' && Number.isFinite(cv)
        if (!pValid || !cValid) continue
        for (let j = prevIdx + 1; j < currIdx; j += 1) {
          const mv = seg.rows[j]?.[key]
          if (typeof mv !== 'number' || !Number.isFinite(mv)) {
            bridgedNulls.push(j)
            break
          }
        }
      }
    }
    for (const idx of bridgedNulls) picked.add(idx)

    const sortedIndices = Array.from(picked).sort((a, b) => a - b)
    for (const idx of sortedIndices) {
      const row = seg.rows[idx]
      if (row) out.push(row)
    }
  }

  return out
}

// 延迟自动量程最小视距护栏：纵轴跨度至少为顶端值的 25%，防止 130ms ± 5ms 的平稳线路被放大成满屏地震波
export const LATENCY_MIN_SPAN_RATIO = 0.25

export interface NumericScale {
  min: number
  max: number
  ticks: number[]
}

function pickNiceStep(rawStep: number): number {
  if (!Number.isFinite(rawStep) || rawStep <= 0) return 1
  const exp = Math.floor(Math.log10(rawStep))
  const mag = Math.pow(10, exp)
  const norm = rawStep / mag
  let nice = 10
  if (norm <= 1) nice = 1
  else if (norm <= 1.5) nice = 1.5
  else if (norm <= 2) nice = 2
  else if (norm <= 2.5) nice = 2.5
  else if (norm <= 5) nice = 5
  return nice * mag
}

function cleanFloat(n: number, step = 1): number {
  const eps = Number.isFinite(step) && step > 0 ? step * 1e-9 : 1e-12
  if (Object.is(n, -0) || Math.abs(n) < eps) return 0
  return Number(n.toPrecision(12))
}

// 按刻度实际步长自适应小数位，保证任意量程（全零丢包、0.05%/0.00002 极小步长、0.25ms 放大延迟）精确且绝无重复标签
export function formatAxisNumber(v: number, step: number): string {
  if (!Number.isFinite(v)) return ''
  const absStep =
    Number.isFinite(step) && step > 0 ? Math.abs(step) : Math.abs(v)
  const zeroEps = absStep > 0 ? absStep * 1e-9 : 1e-12
  if (Math.abs(v) < zeroEps) return '0'
  if (absStep >= 1) {
    return String(Math.round(v))
  }
  let decimals = Math.min(8, Math.max(1, Math.ceil(-Math.log10(absStep))))
  // 处理 0.25 / 0.025 这类四分步长：确保 129.25 / 129.75 不被四舍五入丢精
  const scaled = absStep * Math.pow(10, decimals)
  if (decimals < 8 && Math.abs(scaled - Math.round(scaled)) > 1e-6) {
    decimals += 1
  }
  return String(Number(v.toFixed(decimals)))
}

// 生成严格落在 [lo, hi] 内部且干净递增的刻度（用于已缩放/平移时的精确坐标域，不向外反推回原边界）
export function computeInnerNiceTicks(
  lo: number,
  hi: number,
  targetSegments = 4
): number[] {
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) {
    return Number.isFinite(lo) ? [cleanFloat(lo)] : []
  }
  const segs = Math.max(2, Math.round(targetSegments))
  const span = hi - lo
  const step = pickNiceStep(span / segs)
  const first = cleanFloat(Math.ceil((lo - step * 1e-9) / step) * step, step)
  const ticks: number[] = []
  const maxIter = Math.max(12, segs * 3)
  for (let i = 0; i <= maxIter; i += 1) {
    const val = cleanFloat(first + i * step, step)
    if (val > hi + step * 1e-6) break
    if (val >= lo - step * 1e-6) {
      ticks.push(val)
    }
  }
  if (ticks.length < 2) {
    return [cleanFloat(lo, span), cleanFloat((lo + hi) / 2, span), cleanFloat(hi, span)]
  }
  return ticks
}

// 生成覆盖 [lo, hi] 且刻度干净递增的线性比例尺
export function computeNiceLinearScale(
  lo: number,
  hi: number,
  targetSegments = 4,
  clampMinZero = true
): NumericScale {
  let minVal = Number.isFinite(lo) ? lo : 0
  let maxVal = Number.isFinite(hi) ? hi : 1
  if (minVal > maxVal) {
    const tmp = minVal
    minVal = maxVal
    maxVal = tmp
  }
  if (clampMinZero && minVal < 0) minVal = 0
  if (maxVal <= minVal) {
    const pad = minVal > 0 ? minVal * 0.2 : 1
    maxVal = minVal + pad
  }

  const segs = Math.max(2, Math.round(targetSegments))
  const step = pickNiceStep((maxVal - minVal) / segs)
  let niceMin = cleanFloat(Math.floor(minVal / step) * step, step)
  if (clampMinZero && niceMin < 0) niceMin = 0
  let niceMax = cleanFloat(Math.ceil(maxVal / step) * step, step)
  if (niceMax <= niceMin) niceMax = cleanFloat(niceMin + step, step)

  const ticks: number[] = []
  const maxIter = Math.max(12, segs * 3)
  for (let i = 0; i <= maxIter; i += 1) {
    const val = cleanFloat(niceMin + i * step, step)
    ticks.push(val)
    if (val >= niceMax - step * 1e-6) break
  }
  const top = ticks[ticks.length - 1] ?? niceMax
  if (top < maxVal - step * 1e-6) {
    ticks.push(cleanFloat(top + step, step))
  }
  return {
    min: ticks[0] ?? niceMin,
    max: ticks[ticks.length - 1] ?? niceMax,
    ticks,
  }
}

// 从 0 开始的比例尺（用于 CPU / 内存 / 负载 / 丢包）
export function computeZeroBasedScale(
  maxVal: number,
  options: { minTop?: number; capTop?: number; targetSegments?: number } = {}
): NumericScale {
  const { minTop = 0, capTop, targetSegments = 4 } = options
  const segs = Math.max(2, Math.round(targetSegments))
  const safeMax = Number.isFinite(maxVal) && maxVal > 0 ? maxVal : 0
  let targetTop = Math.max(safeMax, minTop)
  if (targetTop <= 0) targetTop = 1
  if (capTop !== undefined && safeMax <= capTop && targetTop > capTop) {
    targetTop = capTop
  }

  const scale = computeNiceLinearScale(0, targetTop, segs, true)
  if (capTop !== undefined && safeMax <= capTop && scale.max > capTop) {
    const step = capTop / segs
    const ticks: number[] = []
    for (let i = 0; i <= segs; i += 1) {
      ticks.push(cleanFloat(i * step, step))
    }
    return { min: 0, max: capTop, ticks }
  }
  return scale
}

// 延迟专用自动量程：不强行锚定 0，但保证跨度 >= 25% 最大值（至少 4ms），避免窄幅抖动被放大成地震波
export function computeLatencyAutoScale(
  minVal: number,
  maxVal: number,
  minSpanRatio = LATENCY_MIN_SPAN_RATIO
): NumericScale {
  if (!Number.isFinite(maxVal) || maxVal <= 0) {
    return computeNiceLinearScale(0, 40, 4, true)
  }
  const safeMax = Math.max(0, maxVal)
  const safeMin = Number.isFinite(minVal)
    ? Math.max(0, Math.min(minVal, safeMax))
    : 0
  const minSpan = Math.max(4, safeMax * minSpanRatio)
  let lo = safeMin
  let hi = safeMax

  if (hi - lo < minSpan) {
    const mid = (lo + hi) / 2
    lo = mid - minSpan / 2
    hi = mid + minSpan / 2
    if (lo < 0) {
      lo = 0
      hi = Math.max(hi, minSpan)
    }
  } else {
    // 为自然波动留出少量上下呼吸空间，避免曲线贴死边框
    const pad = (hi - lo) * 0.08
    lo = Math.max(0, lo - pad)
    hi = hi + pad
  }

  return computeNiceLinearScale(lo, hi, 4, true)
}

// 生成对齐整点/整分的时间轴刻度
const TIME_STEP_CANDIDATES_MS = [
  15_000, // 15s
  30_000, // 30s
  60_000, // 1m
  120_000, // 2m
  300_000, // 5m
  600_000, // 10m
  900_000, // 15m
  1_800_000, // 30m
  3_600_000, // 1h
  7_200_000, // 2h
  10_800_000, // 3h
  21_600_000, // 6h
  43_200_000, // 12h
  86_400_000, // 1d
  172_800_000, // 2d
] as const

export function computeTimeTicks(
  minT: number,
  maxT: number,
  maxTicks = 5
): number[] {
  if (!Number.isFinite(minT) || !Number.isFinite(maxT) || maxT <= minT) {
    return Number.isFinite(minT) ? [minT] : []
  }
  const span = maxT - minT
  const target = Math.max(2, Math.floor(maxTicks))
  const rawStep = span / target
  const step =
    TIME_STEP_CANDIDATES_MS.find((s) => s >= rawStep) ??
    Math.ceil(rawStep / 86_400_000) * 86_400_000

  // 考虑本地时区偏移，让 1h/6h/1d 刻度对齐本地整点/零点而非 UTC 偏移
  const tzOffsetMs = new Date(minT).getTimezoneOffset() * 60_000
  const alignedStart =
    Math.ceil((minT - tzOffsetMs) / step) * step + tzOffsetMs

  const ticks: number[] = []
  for (let t = alignedStart; t <= maxT; t += step) {
    if (t >= minT && t <= maxT) {
      ticks.push(t)
    }
    if (ticks.length > target + 4) break
  }

  if (ticks.length < 2) {
    return [minT, Math.round((minT + maxT) / 2), maxT]
  }
  return ticks
}

// 在有序数据行中二分查找距目标时间戳最近的非纯空档行
export function findNearestRowIndex<T extends { t: number }>(
  rows: readonly T[],
  targetT: number,
  hasAnyValue: (row: T) => boolean
): number {
  if (rows.length === 0 || !Number.isFinite(targetT)) return -1
  let lo = 0
  let hi = rows.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if ((rows[mid]?.t ?? 0) < targetT) lo = mid + 1
    else hi = mid
  }
  lo = Math.min(rows.length - 1, Math.max(0, lo))

  let left = lo
  while (left >= 0 && !hasAnyValue(rows[left]!)) left -= 1
  let right = lo
  while (right < rows.length && !hasAnyValue(rows[right]!)) right += 1

  if (left < 0 && right >= rows.length) return -1
  if (left < 0) return right
  if (right >= rows.length) return left
  return Math.abs(rows[left]!.t - targetT) <= Math.abs(rows[right]!.t - targetT)
    ? left
    : right
}

export interface SeriesPathGeometry {
  linePath: string
  areaPath: string
  isolatedDots: { x: number; y: number }[]
}

// 将单条序列转为 SVG 路径：遇到 null 自动断笔不跨断线连桥，孤立单点输出可见圆点
export function buildSeriesPathGeometry<T extends { t: number }>(
  rows: readonly T[],
  getValue: (row: T) => number | null,
  xOf: (t: number) => number,
  yOf: (v: number) => number,
  baselineY: number,
  withArea: boolean
): SeriesPathGeometry {
  const lineParts: string[] = []
  const areaParts: string[] = []
  const isolatedDots: { x: number; y: number }[] = []

  let seg: { x: number; y: number }[] = []

  const flushSegment = () => {
    if (seg.length === 0) return
    if (seg.length === 1) {
      isolatedDots.push(seg[0]!)
    } else {
      let d = `M${seg[0]!.x.toFixed(1)},${seg[0]!.y.toFixed(1)}`
      for (let i = 1; i < seg.length; i += 1) {
        d += `L${seg[i]!.x.toFixed(1)},${seg[i]!.y.toFixed(1)}`
      }
      lineParts.push(d)
      if (withArea) {
        const first = seg[0]!
        const last = seg[seg.length - 1]!
        areaParts.push(
          `${d}L${last.x.toFixed(1)},${baselineY.toFixed(1)}L${first.x.toFixed(1)},${baselineY.toFixed(1)}Z`
        )
      }
    }
    seg = []
  }

  for (const row of rows) {
    const v = getValue(row)
    if (v === null || !Number.isFinite(v)) {
      flushSegment()
      continue
    }
    const x = xOf(row.t)
    const y = yOf(v)
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      flushSegment()
      continue
    }
    seg.push({ x, y })
  }
  flushSegment()

  return {
    linePath: lineParts.join(''),
    areaPath: areaParts.join(''),
    isolatedDots,
  }
}

