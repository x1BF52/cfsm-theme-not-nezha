import * as React from 'react'

import {
  buildSeriesPathGeometry,
  computeInnerNiceTicks,
  computeTimeTicks,
  findNearestRowIndex,
  type NumericScale,
} from '@/lib/chart-utils'

export interface TimeSeriesDefinition<T> {
  key: string
  label: string
  color: string
  area?: boolean
  getValue: (row: T) => number | null
}

interface TimeSeriesChartProps<T extends { t: number }> {
  rows: readonly T[]
  series: readonly TimeSeriesDefinition<T>[]
  xDomain: [number, number]
  yScale: NumericScale
  yAxisWidth?: number
  showLegend?: boolean
  allowYZoom?: boolean
  resetKey: string
  formatXTick: (ts: number) => string
  formatYTick: (v: number, step: number) => string
  formatTooltipTime: (ts: number) => string
  formatTooltipValue: (v: number) => string
  ariaLabel: string
}

const PAD_TOP = 10
const PAD_RIGHT = 10
const PAD_BOTTOM = 24
const ZOOM_MIN_SPAN = 1

export function TimeSeriesChart<T extends { t: number }>({
  rows,
  series,
  xDomain,
  yScale,
  yAxisWidth = 42,
  showLegend = false,
  allowYZoom = false,
  resetKey,
  formatXTick,
  formatYTick,
  formatTooltipTime,
  formatTooltipValue,
  ariaLabel,
}: TimeSeriesChartProps<T>) {
  const uid = React.useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const boxRef = React.useRef<HTMLDivElement>(null)
  const tipRef = React.useRef<HTMLDivElement>(null)
  const [size, setSize] = React.useState({ w: 0, h: 0 })
  const [tipWidth, setTipWidth] = React.useState(184)
  const [hoverIdx, setHoverIdx] = React.useState<number | null>(null)
  const [zoomState, setZoomState] = React.useState<{
    key: string
    lo: number
    hi: number
  } | null>(null)
  const panRef = React.useRef<{
    y0: number
    lo: number
    hi: number
    moved: boolean
  } | null>(null)

  const activeZoom =
    allowYZoom && zoomState && zoomState.key === resetKey ? zoomState : null

  // 缩放/平移时保持精确连续的 [lo, hi] 坐标域，仅在域内部生成对齐刻度，彻底消除放大被取整吞回或拖动死区
  const effectiveYScale = React.useMemo<NumericScale>(() => {
    if (!activeZoom) return yScale
    return {
      min: activeZoom.lo,
      max: activeZoom.hi,
      ticks: computeInnerNiceTicks(activeZoom.lo, activeZoom.hi, 4),
    }
  }, [activeZoom, yScale])

  const yTickStep = React.useMemo(() => {
    const t = effectiveYScale.ticks
    if (t.length >= 2) {
      const diff = Math.abs(t[1]! - t[0]!)
      if (Number.isFinite(diff) && diff > 0) return diff
    }
    return Math.max(1e-6, (effectiveYScale.max - effectiveYScale.min) / 4)
  }, [effectiveYScale])

  // 监听容器尺寸，支持桌面缩放与移动端横竖屏切换
  React.useLayoutEffect(() => {
    const el = boxRef.current
    if (!el) return
    const measure = () => {
      const rect = el.getBoundingClientRect()
      const w = Math.floor(rect.width)
      const h = Math.floor(rect.height)
      setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 测量实际 Tooltip 宽度，确保 360px 窄屏在数值/线路名变化后仍严丝合缝绝不溢出视口
  React.useLayoutEffect(() => {
    if (hoverIdx === null || !tipRef.current) return
    const w = Math.ceil(tipRef.current.offsetWidth)
    if (w > 0) {
      setTipWidth((prev) => (prev === w ? prev : w))
    }
  }, [hoverIdx, rows, series])

  const plotLeft = yAxisWidth
  const plotTop = PAD_TOP
  const plotW = Math.max(0, size.w - plotLeft - PAD_RIGHT)
  const plotH = Math.max(0, size.h - plotTop - PAD_BOTTOM)

  const [xMin, xMax] = xDomain
  const xSpan = Math.max(1, xMax - xMin)
  const yMin = effectiveYScale.min
  const yMax = effectiveYScale.max
  const ySpan = Math.max(1e-9, yMax - yMin)
  const yMaxCap = Math.max(1_000, yScale.max * 2)

  const xOf = React.useCallback(
    (t: number) => plotLeft + ((t - xMin) / xSpan) * plotW,
    [plotLeft, xMin, xSpan, plotW]
  )
  const yOf = React.useCallback(
    (v: number) => plotTop + (1 - (v - yMin) / ySpan) * plotH,
    [plotTop, yMin, ySpan, plotH]
  )

  // 非 passive 滚轮监听器：仅在允许纵向缩放（延迟图）且量程实际可变化时接管滚轮，到达边界还给页面滚动
  const wheelCtxRef = React.useRef({
    allowYZoom,
    resetKey,
    plotTop,
    plotH,
    yMin,
    yMax,
    yMaxCap,
  })
  React.useEffect(() => {
    wheelCtxRef.current = {
      allowYZoom,
      resetKey,
      plotTop,
      plotH,
      yMin,
      yMax,
      yMaxCap,
    }
  }, [allowYZoom, resetKey, plotTop, plotH, yMin, yMax, yMaxCap])

  React.useEffect(() => {
    const el = boxRef.current
    if (!el || !allowYZoom) return
    const onWheel = (e: WheelEvent) => {
      const ctx = wheelCtxRef.current
      if (!ctx.allowYZoom || ctx.plotH <= 0) return
      const rect = el.getBoundingClientRect()
      const py = e.clientY - rect.top
      if (py < ctx.plotTop || py > ctx.plotTop + ctx.plotH) return

      const ratio = Math.min(1, Math.max(0, (py - ctx.plotTop) / ctx.plotH))
      const curSpan = Math.max(ZOOM_MIN_SPAN, ctx.yMax - ctx.yMin)
      const anchor = ctx.yMax - ratio * curSpan
      const factor = e.deltaY > 0 ? 1.15 : 1 / 1.15
      const nextSpan = Math.min(
        ctx.yMaxCap,
        Math.max(ZOOM_MIN_SPAN, curSpan * factor)
      )
      let nextHi = anchor + ratio * nextSpan
      let nextLo = nextHi - nextSpan
      if (nextLo < 0) {
        nextLo = 0
        nextHi = Math.min(ctx.yMaxCap, nextSpan)
      }
      if (nextHi > ctx.yMaxCap) {
        nextHi = ctx.yMaxCap
        nextLo = Math.max(0, ctx.yMaxCap - nextSpan)
      }

      if (
        Math.abs(nextLo - ctx.yMin) < 1e-4 &&
        Math.abs(nextHi - ctx.yMax) < 1e-4
      ) {
        return
      }
      e.preventDefault()
      setZoomState({ key: ctx.resetKey, lo: nextLo, hi: nextHi })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [allowYZoom])

  const hasAnyActiveValue = React.useCallback(
    (row: T) =>
      series.some((s) => {
        const v = s.getValue(row)
        return v !== null && Number.isFinite(v)
      }),
    [series]
  )

  const xTicks = React.useMemo<
    { t: number; anchor: 'start' | 'middle' | 'end' }[]
  >(() => {
    if (plotW <= 0) return []
    const maxCount = Math.max(2, Math.min(7, Math.floor(plotW / 72)))
    const raw = computeTimeTicks(xMin, xMax, maxCount)
    const edgePad = 24
    const kept: { t: number; anchor: 'start' | 'middle' | 'end' }[] = []
    let lastX = -Infinity
    for (const t of raw) {
      const x = plotLeft + ((t - xMin) / xSpan) * plotW
      if (
        x - lastX >= 56 &&
        x >= plotLeft + edgePad &&
        x <= plotLeft + plotW - edgePad
      ) {
        kept.push({ t, anchor: 'middle' })
        lastX = x
      }
    }
    if (kept.length >= 2) return kept
    if (plotW < 84) return [{ t: Math.round((xMin + xMax) / 2), anchor: 'middle' }]
    return [
      { t: xMin, anchor: 'start' },
      { t: xMax, anchor: 'end' },
    ]
  }, [plotW, plotLeft, xMin, xMax, xSpan])

  const geometries = React.useMemo(() => {
    if (plotW <= 0 || plotH <= 0) return []
    const baselineY = plotTop + plotH
    return series.map((s) => ({
      series: s,
      geo: buildSeriesPathGeometry(
        rows,
        s.getValue,
        xOf,
        yOf,
        baselineY,
        Boolean(s.area)
      ),
    }))
  }, [rows, series, plotW, plotH, plotTop, xOf, yOf])

  const updateHoverFromClientX = (clientX: number) => {
    const el = boxRef.current
    if (!el || plotW <= 0 || rows.length === 0) return
    const rect = el.getBoundingClientRect()
    const px = clientX - rect.left
    const clampedX = Math.min(plotLeft + plotW, Math.max(plotLeft, px))
    const targetT = xMin + ((clampedX - plotLeft) / plotW) * xSpan
    const idx = findNearestRowIndex(rows, targetT, hasAnyActiveValue)
    setHoverIdx(idx >= 0 ? idx : null)
  }

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // 放行内部按钮（如「重置量程」），避免父容器 setPointerCapture 吞掉 click
    if ((e.target as HTMLElement | null)?.closest('button')) return

    if (allowYZoom && e.pointerType === 'mouse' && e.button === 0 && plotH > 0) {
      panRef.current = {
        y0: e.clientY,
        lo: yMin,
        hi: yMax,
        moved: false,
      }
      try {
        e.currentTarget.setPointerCapture(e.pointerId)
      } catch {
        /* ignore */
      }
    } else {
      updateHoverFromClientX(e.clientX)
    }
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const pan = panRef.current
    if (pan && allowYZoom && plotH > 0) {
      const dy = e.clientY - pan.y0
      if (Math.abs(dy) >= 3) pan.moved = true
      if (pan.moved) {
        const span = Math.max(ZOOM_MIN_SPAN, pan.hi - pan.lo)
        const deltaVal = (dy / plotH) * span
        let nextLo = pan.lo + deltaVal
        let nextHi = pan.hi + deltaVal
        if (nextLo < 0) {
          nextLo = 0
          nextHi = Math.min(yMaxCap, span)
        }
        if (nextHi > yMaxCap) {
          nextHi = yMaxCap
          nextLo = Math.max(0, yMaxCap - span)
        }
        setZoomState({ key: resetKey, lo: nextLo, hi: nextHi })
        return
      }
    }
    updateHoverFromClientX(e.clientX)
  }

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (panRef.current) {
      panRef.current = null
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId)
        }
      } catch {
        /* ignore */
      }
    }
  }

  const hoveredRow =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < rows.length
      ? rows[hoverIdx]!
      : null
  const hoveredEntries = hoveredRow
    ? series
        .map((s) => ({
          series: s,
          value: s.getValue(hoveredRow),
        }))
        .filter(
          (item): item is { series: TimeSeriesDefinition<T>; value: number } =>
            item.value !== null && Number.isFinite(item.value)
        )
    : []

  const hoverX = hoveredRow ? xOf(hoveredRow.t) : null
  const tooltipLeftPx = React.useMemo(() => {
    if (hoverX === null || size.w <= 0) return 4
    const gap = 12
    const maxLeft = Math.max(4, size.w - tipWidth - 4)
    const rightCandidate = hoverX + gap
    const leftCandidate = hoverX - tipWidth - gap
    if (rightCandidate + tipWidth <= size.w - 4) {
      return Math.max(4, rightCandidate)
    }
    if (leftCandidate >= 4) {
      return Math.min(maxLeft, leftCandidate)
    }
    // 极窄屏两侧都略紧时，优先放到空间更大的一侧并严格夹紧在 [4, size.w - tipWidth - 4]
    const preferred =
      hoverX > size.w / 2 ? leftCandidate : rightCandidate
    return Math.min(maxLeft, Math.max(4, preferred))
  }, [hoverX, size.w, tipWidth])

  return (
    <div className="flex h-full w-full flex-col">
      <div
        ref={boxRef}
        role="img"
        aria-label={ariaLabel}
        className={`relative min-h-0 flex-1 touch-pan-y select-none ${
          allowYZoom ? 'cursor-ns-resize' : 'cursor-crosshair'
        }`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={(e) => {
          handlePointerUp(e)
          setHoverIdx(null)
        }}
        onPointerLeave={() => {
          panRef.current = null
          setHoverIdx(null)
        }}
        onDoubleClick={() => {
          if (allowYZoom) setZoomState(null)
        }}
      >
        {size.w > 0 && size.h > 0 && (
          <svg
            width={size.w}
            height={size.h}
            viewBox={`0 0 ${size.w} ${size.h}`}
            className="block overflow-hidden"
          >
            <defs>
              <clipPath id={`${uid}-clip`}>
                <rect
                  x={plotLeft}
                  y={plotTop - 2}
                  width={Math.max(0, plotW)}
                  height={Math.max(0, plotH + 4)}
                />
              </clipPath>
              {series.map(
                (s) =>
                  s.area && (
                    <linearGradient
                      key={s.key}
                      id={`${uid}-grad-${s.key}`}
                      x1="0"
                      y1="0"
                      x2="0"
                      y2="1"
                    >
                      <stop offset="0%" stopColor={s.color} stopOpacity={0.2} />
                      <stop
                        offset="100%"
                        stopColor={s.color}
                        stopOpacity={0.01}
                      />
                    </linearGradient>
                  )
              )}
            </defs>

            {/* 水平虚线网格 + Y 轴刻度 */}
            {effectiveYScale.ticks.map((tick) => {
              const y = yOf(tick)
              if (y < plotTop - 1 || y > plotTop + plotH + 1) return null
              return (
                <g key={`y-${tick}`}>
                  <line
                    x1={plotLeft}
                    x2={plotLeft + plotW}
                    y1={y}
                    y2={y}
                    stroke="var(--border)"
                    strokeOpacity={0.5}
                    strokeDasharray="3 3"
                  />
                  <text
                    x={plotLeft - 6}
                    y={y}
                    textAnchor="end"
                    dominantBaseline="middle"
                    fontSize={11}
                    fill="var(--muted-foreground)"
                    style={{ fontVariantNumeric: 'tabular-nums' }}
                  >
                    {formatYTick(tick, yTickStep)}
                  </text>
                </g>
              )
            })}

            {/* X 轴时间刻度 */}
            {xTicks.map(({ t, anchor }) => {
              const x =
                anchor === 'start'
                  ? plotLeft + 2
                  : anchor === 'end'
                    ? plotLeft + plotW - 2
                    : xOf(t)
              return (
                <text
                  key={`x-${t}-${anchor}`}
                  x={x}
                  y={size.h - 6}
                  textAnchor={anchor}
                  fontSize={11}
                  fill="var(--muted-foreground)"
                  style={{ fontVariantNumeric: 'tabular-nums' }}
                >
                  {formatXTick(t)}
                </text>
              )
            })}

            {/* 数据曲线（裁剪在绘图区内） */}
            <g clipPath={`url(#${uid}-clip)`}>
              {geometries.map(({ series: s, geo }) => (
                <g key={s.key}>
                  {s.area && geo.areaPath && (
                    <path
                      d={geo.areaPath}
                      fill={`url(#${uid}-grad-${s.key})`}
                      stroke="none"
                    />
                  )}
                  {geo.linePath && (
                    <path
                      d={geo.linePath}
                      fill="none"
                      stroke={s.color}
                      strokeWidth={1.75}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  )}
                  {geo.isolatedDots.map((pt, i) => (
                    <circle
                      key={i}
                      cx={pt.x}
                      cy={pt.y}
                      r={2.5}
                      fill={s.color}
                      stroke="var(--card)"
                      strokeWidth={1.5}
                    />
                  ))}
                </g>
              ))}

              {/* 悬停竖线与激活圆点 */}
              {hoverX !== null && hoveredEntries.length > 0 && (
                <g>
                  <line
                    x1={hoverX}
                    x2={hoverX}
                    y1={plotTop}
                    y2={plotTop + plotH}
                    stroke="var(--border)"
                    strokeWidth={1}
                    strokeDasharray="3 3"
                  />
                  {hoveredEntries.map(({ series: s, value }) => (
                    <circle
                      key={s.key}
                      cx={hoverX}
                      cy={yOf(value)}
                      r={3.5}
                      fill={s.color}
                      stroke="var(--card)"
                      strokeWidth={2}
                    />
                  ))}
                </g>
              )}
            </g>
          </svg>
        )}

        {/* 延迟图已缩放时的轻量复位徽章 */}
        {activeZoom && (
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              setZoomState(null)
            }}
            className="absolute top-1.5 right-2 z-10 rounded-md border border-border/70 bg-card/90 px-2 py-0.5 text-[11px] font-medium text-muted-foreground shadow-xs backdrop-blur-xs transition-colors hover:text-foreground"
          >
            重置量程
          </button>
        )}

        {/* 悬停 Tooltip（按实测宽度严格夹紧在容器内，360px 绝不溢出） */}
        {hoveredRow && hoverX !== null && hoveredEntries.length > 0 && (
          <div
            ref={tipRef}
            className="pointer-events-none absolute top-2 z-20 min-w-[132px] max-w-[200px] rounded-lg border border-border/70 bg-popover/95 px-2.5 py-2 text-xs text-popover-foreground shadow-md backdrop-blur-xs"
            style={{ left: `${tooltipLeftPx}px` }}
          >
            <div className="mb-1.5 text-[11px] font-medium text-muted-foreground tabular-nums">
              {formatTooltipTime(hoveredRow.t)}
            </div>
            <div className="space-y-1">
              {hoveredEntries.map(({ series: s, value }) => (
                <div
                  key={s.key}
                  className="flex items-center justify-between gap-3 tabular-nums"
                >
                  <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                    <span
                      className="inline-block size-2 shrink-0 rounded-[2px]"
                      style={{ backgroundColor: s.color }}
                      aria-hidden="true"
                    />
                    <span className="truncate">{s.label}</span>
                  </span>
                  <span className="font-medium whitespace-nowrap text-foreground">
                    {formatTooltipValue(value)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 多序列图例 */}
      {showLegend && series.length > 0 && (
        <div className="flex flex-wrap items-center justify-center gap-x-3.5 gap-y-1 pt-2 text-xs text-muted-foreground">
          {series.map((s) => (
            <span
              key={s.key}
              className="inline-flex max-w-[140px] items-center gap-1.5"
            >
              <span
                className="inline-block size-2 shrink-0 rounded-[2px]"
                style={{ backgroundColor: s.color }}
                aria-hidden="true"
              />
              <span className="truncate">{s.label}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
