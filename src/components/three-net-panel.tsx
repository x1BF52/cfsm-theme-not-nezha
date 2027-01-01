import * as React from 'react'
import { createPortal } from 'react-dom'

import { PingSparkline } from '@/components/ping-sparkline'
import { formatLossPercent } from '@/lib/format'
import type { PingStyle } from '@/lib/preferences'
import {
  buildServerCarriers,
  CARRIER_COLORS,
  formatBucketTime,
  latencyTextLevel,
  lossLevel,
  type CarrierBucket,
  type HealthLevel,
  type NetNames,
} from '@/lib/three-net'
import type { Server } from '@/lib/types'
import { cn } from '@/lib/utils'

const LEVEL_BG: Record<HealthLevel, string> = {
  empty: 'var(--border)',
  excellent: 'var(--ping-good)',
  good: 'var(--ping-low)',
  warn: 'var(--ping-warn)',
  bad: 'var(--ping-bad)',
}

const PING_TEXT_CLASS: Record<'excellent' | 'good', string> = {
  excellent: 'text-[var(--ping-good-foreground)]',
  good: 'text-foreground',
}

const LOSS_TEXT_CLASS: Record<'excellent' | 'warn' | 'bad', string> = {
  excellent: 'text-muted-foreground/70',
  warn: 'text-[var(--ping-warn-foreground)]',
  bad: 'text-[var(--ping-bad-foreground)]',
}

interface TooltipState {
  text: string
  x: number
  y: number
  below: boolean
}

function buildBucketTooltip(label: string, bucket: CarrierBucket): string {
  const parts = [label]
  const time = formatBucketTime(bucket.ts)
  if (time) parts.push(time)
  if (bucket.timeout) {
    parts.push('超时')
    if (bucket.loss !== null && bucket.loss > 0) {
      parts.push(`丢包 ${formatLossPercent(bucket.loss)}`)
    }
  } else if (bucket.ping === null && bucket.loss === null) {
    parts.push(bucket.level === 'bad' ? '超时' : '无样本')
  } else {
    if (bucket.ping !== null) {
      parts.push(`${Math.round(bucket.ping)} ms`)
    }
    if (bucket.loss !== null) {
      parts.push(`丢包 ${formatLossPercent(bucket.loss)}`)
    }
  }
  return parts.join(' · ')
}

function ThreeNetPanelBase({
  server,
  netNames,
  style = 'strip',
  latencyWindow,
}: {
  server: Server
  netNames: NetNames
  style?: PingStyle
  latencyWindow?: { points: number; hours: number }
}) {
  const [tooltip, setTooltip] = React.useState<TooltipState | null>(null)
  const tooltipOpen = tooltip !== null
  const panelRef = React.useRef<HTMLDivElement>(null)
  const lastTouchAtRef = React.useRef(0)
  const suppressClickUntilRef = React.useRef(0)
  const dismissTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(
    null
  )

  const clearDismissTimer = React.useCallback(() => {
    if (dismissTimerRef.current !== null) {
      clearTimeout(dismissTimerRef.current)
      dismissTimerRef.current = null
    }
  }, [])

  const hideTooltip = React.useCallback(() => {
    clearDismissTimer()
    setTooltip(null)
  }, [clearDismissTimer])

  React.useEffect(() => clearDismissTimer, [clearDismissTimer])

  React.useEffect(() => {
    if (!tooltipOpen) return
    const onOutsidePointerDown = (e: PointerEvent) => {
      if (
        panelRef.current &&
        e.target instanceof Node &&
        panelRef.current.contains(e.target)
      ) {
        return
      }
      hideTooltip()
    }
    window.addEventListener('scroll', hideTooltip, {
      passive: true,
      capture: true,
    })
    window.addEventListener('resize', hideTooltip, { passive: true })
    window.addEventListener('pointerdown', onOutsidePointerDown, {
      passive: true,
      capture: true,
    })
    return () => {
      window.removeEventListener('scroll', hideTooltip, { capture: true })
      window.removeEventListener('resize', hideTooltip)
      window.removeEventListener('pointerdown', onOutsidePointerDown, {
        capture: true,
      })
    }
  }, [tooltipOpen, hideTooltip])

  const carriers = React.useMemo(
    () =>
      buildServerCarriers(server, netNames, {
        bucketCount: latencyWindow?.points ?? 20,
        windowHours: latencyWindow?.hours ?? 2,
      }),
    [server, netNames, latencyWindow?.points, latencyWindow?.hours]
  )

  const hasAnyData =
    (server.ping && server.ping.length > 0) ||
    (server.loss && server.loss.length > 0) ||
    carriers.some(
      (c) =>
        c.ping.kind === 'ok' || c.ping.kind === 'timeout' || c.loss !== null
    )

  if (carriers.length === 0 || !hasAnyData) return null

  const showBucketTip = (
    el: HTMLElement,
    label: string,
    bucket: CarrierBucket,
    autoDismissMs = 0
  ): boolean => {
    if (bucket.ts <= 0 && bucket.level === 'empty') {
      hideTooltip()
      return false
    }
    clearDismissTimer()
    const rect = el.getBoundingClientRect()
    const x = Math.max(
      108,
      Math.min(window.innerWidth - 108, rect.left + rect.width / 2)
    )
    const below = rect.top < 44
    const y = below ? rect.bottom + 8 : rect.top - 8
    setTooltip({ text: buildBucketTooltip(label, bucket), x, y, below })
    if (autoDismissMs > 0) {
      dismissTimerRef.current = setTimeout(() => {
        dismissTimerRef.current = null
        setTooltip(null)
      }, autoDismissMs)
    }
    return true
  }

  if (style === 'sparkline') {
    const pingWindow = server.ping || []
    return (
      <div className="space-y-2 pt-0.5">
        <div
          className="grid gap-2"
          style={{
            gridTemplateColumns: `repeat(${Math.min(carriers.length, 4)}, minmax(0, 1fr))`,
          }}
        >
          {carriers.map((c) => (
            <div key={c.key} className="text-center">
              <div className="flex items-center justify-center gap-1 text-[11px] text-muted-foreground">
                <span
                  className="inline-block size-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: CARRIER_COLORS[c.key] }}
                  aria-hidden="true"
                />
                <span className="truncate">{c.label}</span>
              </div>
              <div
                className={cn(
                  'text-xs font-medium tabular-nums',
                  c.ping.kind === 'timeout'
                    ? 'text-[var(--ping-bad-foreground)]'
                    : c.ping.kind === 'ok' && c.ping.value !== null
                      ? PING_TEXT_CLASS[latencyTextLevel(c.ping.value)]
                      : 'text-muted-foreground'
                )}
              >
                {c.ping.kind === 'timeout' ? (
                  '超时'
                ) : c.ping.kind === 'ok' && c.ping.value !== null ? (
                  <>
                    {Math.round(c.ping.value)}
                    <span className="ml-0.5 text-[10px] font-normal text-muted-foreground">
                      ms
                    </span>
                  </>
                ) : (
                  '—'
                )}
              </div>
              {c.loss !== null && c.loss > 0 && (
                <div
                  className={cn(
                    'text-[10px] font-medium tabular-nums',
                    LOSS_TEXT_CLASS[lossLevel(c.loss)]
                  )}
                >
                  {formatLossPercent(c.loss)}
                </div>
              )}
            </div>
          ))}
        </div>
        {pingWindow.length > 1 && (
          <div className="h-7">
            <PingSparkline points={pingWindow} />
          </div>
        )}
      </div>
    )
  }

  return (
    <>
      {/* 无子框 2×2 留白排版 + 6px 极细刻度条，与上方资源进度条视觉重量完全统一 */}
      <div
        ref={panelRef}
        className={cn(
          'grid gap-x-5 gap-y-2.5 pt-0.5',
          carriers.length === 1 ? 'grid-cols-1' : 'grid-cols-2'
        )}
      >
        {carriers.map((c) => {
          const pingCls =
            c.ping.kind === 'timeout'
              ? 'text-[var(--ping-bad-foreground)]'
              : c.ping.kind === 'ok' && c.ping.value !== null
                ? PING_TEXT_CLASS[latencyTextLevel(c.ping.value)]
                : 'text-muted-foreground'
          const lossCls =
            c.loss === null ? '' : LOSS_TEXT_CLASS[lossLevel(c.loss)]

          return (
            <div
              key={c.key}
              className="space-y-1.5"
              onMouseLeave={hideTooltip}
            >
              <div className="flex items-baseline justify-between gap-1 text-xs">
                <span className="truncate text-[11px] text-muted-foreground">
                  {c.label}
                </span>
                <span className="flex shrink-0 items-baseline gap-1.5 tabular-nums">
                  {c.loss !== null && c.loss > 0 && (
                    <span className={cn('text-[10px] font-medium', lossCls)}>
                      {formatLossPercent(c.loss)}
                    </span>
                  )}
                  <span className={cn('text-[11px] font-medium', pingCls)}>
                    {c.ping.kind === 'timeout'
                      ? '超时'
                      : c.ping.kind === 'ok' && c.ping.value !== null
                        ? `${Math.round(c.ping.value)}ms`
                        : '—'}
                  </span>
                </span>
              </div>

              <div
                className="flex h-1.5 items-center gap-[2px]"
                role="img"
                aria-label={`${c.label} 近期延迟与丢包状态`}
                onClick={(e) => {
                  // 触屏点按有效延迟格时阻止事件冒泡到外层卡片 <Link>，防止误跳详情页看不到气泡
                  if (Date.now() <= suppressClickUntilRef.current) {
                    suppressClickUntilRef.current = 0
                    e.preventDefault()
                    e.stopPropagation()
                  }
                }}
              >
                {c.buckets.map((bucket, idx) => {
                  const isEmpty = bucket.level === 'empty'
                  return (
                    <span
                      key={idx}
                      className={cn(
                        'block h-1.5 flex-1 rounded-full transition-[opacity,transform] duration-150',
                        isEmpty
                          ? 'opacity-40'
                          : 'opacity-85 hover:scale-y-125 hover:opacity-100'
                      )}
                      style={{ backgroundColor: LEVEL_BG[bucket.level] }}
                      onMouseEnter={(e) => {
                        if (Date.now() - lastTouchAtRef.current < 800) return
                        showBucketTip(e.currentTarget, c.label, bucket)
                      }}
                      onMouseLeave={hideTooltip}
                      onPointerDown={(e) => {
                        if (e.pointerType !== 'mouse') {
                          lastTouchAtRef.current = Date.now()
                          const shown = showBucketTip(
                            e.currentTarget,
                            c.label,
                            bucket,
                            2_500
                          )
                          suppressClickUntilRef.current = shown
                            ? Date.now() + 800
                            : 0
                        }
                      }}
                    />
                  )
                })}
              </div>
            </div>
          )
        })}
      </div>

      {tooltip &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="tooltip"
            className="pointer-events-none fixed z-50 max-w-[calc(100vw-16px)] truncate whitespace-nowrap rounded-md border bg-popover px-2 py-1 text-[11px] font-medium text-popover-foreground shadow-md tabular-nums"
            style={{
              left: `${tooltip.x}px`,
              top: `${tooltip.y}px`,
              transform: tooltip.below
                ? 'translate(-50%, 0)'
                : 'translate(-50%, -100%)',
            }}
          >
            {tooltip.text}
          </div>,
          document.body
        )}
    </>
  )
}

export const ThreeNetPanel = React.memo(ThreeNetPanelBase)
