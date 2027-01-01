import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  buildBinarySpeedTicks,
  buildSeriesPathGeometry,
  computeInnerNiceTicks,
  computeLatencyAutoScale,
  computeNiceLinearScale,
  computeTimeTicks,
  computeZeroBasedScale,
  downsampleMultiSeries,
  findNearestRowIndex,
  formatAxisNumber,
  formatLossAxis,
  formatSpeedAxis,
  insertGapBreaksWithThreshold,
} from '../src/lib/chart-utils.ts'
import { isFreeServer } from '../src/lib/finance.ts'
import {
  filterDisplayTags,
  formatGpuInfo,
  formatGroupTag,
  formatLossPercent,
  formatSpeedCompact,
  getUsageTone,
  isFlagEnabled,
  normalizeRegionCode,
  normalizeServerGroup,
  parseBootTimeMs,
  parseServerTags,
  trafficPercentRaw,
} from '../src/lib/format.ts'
import { analyzeOutages } from '../src/lib/outages.ts'

describe('chart-utils & format regressions', () => {
  it('generates strictly increasing binary speed ticks without duplicates on tiny rates', () => {
    for (const maxRate of [0, 0.2, 1, 2, 10, 512, 1023, 1024, 1.9 * 1024 * 1024]) {
      const ticks = buildBinarySpeedTicks(maxRate)
      assert.ok(ticks.length >= 2, `expected >=2 ticks for ${maxRate}`)
      for (let i = 1; i < ticks.length; i += 1) {
        assert.ok(
          (ticks[i] ?? 0) > (ticks[i - 1] ?? -1),
          `ticks must strictly increase for ${maxRate}: ${ticks.join(',')}`
        )
      }
      assert.ok(
        (ticks[ticks.length - 1] ?? 0) >= maxRate,
        `top tick must cover maxRate ${maxRate}: ${ticks.join(',')}`
      )
    }

    const mbTicks = buildBinarySpeedTicks(1.9 * 1024 * 1024)
    assert.deepEqual(
      mbTicks.map((t) => formatSpeedAxis(t)),
      ['0', '512K/s', '1M/s', '1.5M/s', '2M/s']
    )
  })

  it('formats low packet loss axis with decimals and avoids duplicate 0%/1% ticks', () => {
    assert.equal(formatLossAxis(0, 1), '0%')
    assert.equal(formatLossAxis(0.5, 1), '0.5%')
    assert.equal(formatLossAxis(1, 1), '1%')
    assert.equal(formatLossAxis(25, 40), '25%')
  })

  it('keeps chart gap breaks 100% consistent with analyzeOutages threshold', () => {
    // 60s 正常采样间隔，中间出现 200s 空档（> 180s 阈值）
    const base = 1_700_000_000_000
    const timestamps = [
      base,
      base + 60_000,
      base + 120_000,
      base + 320_000,
      base + 380_000,
    ]
    const outages = analyzeOutages(
      timestamps.map((timestamp) => ({ timestamp })),
      base,
      base + 380_000,
      { isLiveOnline: true }
    )
    assert.equal(outages.outages.length, 1)

    const rows = timestamps.map((t) => ({ t, cpu: 10 as number | null }))
    const gapped = insertGapBreaksWithThreshold(rows, (t) => ({ t, cpu: null }))
    const gapRows = gapped.filter((r) => r.cpu === null)
    assert.equal(gapRows.length, 1)
  })

  it('preserves secondary series spikes during multi-series downsampling', () => {
    const base = 1_700_000_000_000
    const rows = Array.from({ length: 120 }, (_, i) => ({
      t: base + i * 60_000,
      netIn: 100 + (i % 10),
      netOut: i === 57 ? 95 : 1,
    }))
    const sampled = downsampleMultiSeries(
      rows,
      ['netIn', 'netOut'],
      (r) => r.netIn === null && r.netOut === null,
      30
    )
    assert.ok(
      sampled.some((r) => r.netOut === 95),
      'secondary series spike (netOut=95) must be preserved'
    )
    assert.equal(sampled[0]?.t, rows[0]?.t)
    assert.equal(sampled[sampled.length - 1]?.t, rows[rows.length - 1]?.t)
  })

  it('formats compact speeds cleanly, unifies 75/90 thresholds, and preserves over-quota percent', () => {
    assert.equal(formatSpeedCompact(0), '0B/s')
    assert.equal(formatSpeedCompact(128.6 * 1024 * 1024), '129M/s')
    assert.equal(formatSpeedCompact(12.34 * 1024 * 1024), '12.3M/s')
    assert.equal(getUsageTone(74.9), 'normal')
    assert.equal(getUsageTone(75), 'warning')
    assert.equal(getUsageTone(89.9), 'warning')
    assert.equal(getUsageTone(90), 'destructive')
    assert.equal(Math.round(trafficPercentRaw(1280, 1000)), 128)
  })

  it('parses D1 string boolean flags, JSON gpu_info arrays, and string boot_time accurately', () => {
    assert.equal(isFlagEnabled('1'), true)
    assert.equal(isFlagEnabled(1), true)
    assert.equal(isFlagEnabled('0'), false)
    assert.equal(isFlagEnabled(0), false)
    assert.equal(isFlagEnabled(''), false)

    assert.equal(
      formatGpuInfo('[{"name":"Microsoft Basic Render Driver","info":0,"id":"0"}]'),
      'Microsoft Basic Render Driver'
    )
    assert.equal(
      formatGpuInfo('[{"name":"RTX 4090","info":42,"id":"0"}]'),
      'RTX 4090 (42%)'
    )
    assert.equal(formatGpuInfo('[]'), '')
    assert.equal(parseBootTimeMs('1797656397822'), 1797656397822)
    assert.equal(parseBootTimeMs('1700000000'), 1700000000000)

    assert.equal(formatGroupTag(undefined), null)
    assert.equal(formatGroupTag(''), null)
    assert.equal(formatGroupTag('   '), null)
    assert.equal(formatGroupTag('Default'), null)
    assert.equal(formatGroupTag(' default '), null)
    assert.equal(formatGroupTag('DEFAULT'), null)
    assert.equal(formatGroupTag(' 自用 '), '自用')
    assert.equal(normalizeServerGroup(''), 'Default')
    assert.equal(normalizeServerGroup(' default '), 'Default')
    assert.equal(normalizeServerGroup('DEFAULT'), 'Default')
    assert.equal(normalizeServerGroup('  hi '), 'hi')
    assert.equal(normalizeRegionCode(' hk '), 'HK')
    assert.equal(formatLossPercent(0), '0%')
    assert.equal(formatLossPercent(0.01), '<0.1%')
    assert.equal(formatLossPercent(0.5), '0.5%')
    assert.equal(formatLossPercent(12), '12%')
    assert.deepEqual(parseServerTags('pay as you go, CN2，pay as you go;解锁'), [
      'pay as you go',
      'CN2',
      '解锁',
    ])
    assert.deepEqual(parseServerTags(''), [])
    assert.equal(isFreeServer({ tags: '香港，白嫖中' }), true)
    assert.equal(isFreeServer({ tags: '香港;白嫖中' }), true)
    assert.equal(isFreeServer({ tags: '香港,自用' }), false)
    assert.deepEqual(filterDisplayTags(['hi', 'pay as you go', 'HI'], 'hi'), [
      'pay as you go',
    ])
  })

  it('computes nice linear/zero scales and enforces 25% min-span guardrail for steady latency', () => {
    const cpuScale = computeZeroBasedScale(0.12, { capTop: 100 })
    assert.equal(cpuScale.min, 0)
    assert.ok(cpuScale.max >= 0.12 && cpuScale.max <= 0.25)
    assert.ok(cpuScale.ticks.length >= 3)

    // CPU/RAM near 100% must cap at 100 instead of overflowing to 120%
    const nearFull = computeZeroBasedScale(98, { capTop: 100 })
    assert.equal(nearFull.max, 100)
    assert.equal(nearFull.min, 0)

    // Steady 128-134ms latency: 25% min-span guardrail keeps span >= ~33.5ms (no fake earthquake)
    const steadyLatency = computeLatencyAutoScale(128, 134)
    assert.ok(steadyLatency.min >= 0 && steadyLatency.min <= 128)
    assert.ok(steadyLatency.max >= 134)
    assert.ok(
      steadyLatency.max - steadyLatency.min >= 134 * 0.25,
      `steady latency span too narrow: ${steadyLatency.min}..${steadyLatency.max}`
    )

    // Wide 40-180ms latency uses natural data extent
    const wideLatency = computeLatencyAutoScale(40, 180)
    assert.ok(wideLatency.min <= 40 && wideLatency.max >= 180)

    // All-zero / invalid latency falls back safely
    const zeroLatency = computeLatencyAutoScale(Infinity, 0)
    assert.equal(zeroLatency.min, 0)
    assert.ok(zeroLatency.max > 0)

    const generic = computeNiceLinearScale(12, 48, 4, true)
    assert.ok(generic.min <= 12 && generic.max >= 48)
    for (let i = 1; i < generic.ticks.length; i += 1) {
      assert.ok(generic.ticks[i]! > generic.ticks[i - 1]!)
    }

    // Inner nice ticks strictly stay inside exact zoomed [lo, hi] without snapping bounds outward
    const zoomedTicks = computeInnerNiceTicks(115, 145, 4)
    assert.ok(zoomedTicks.length >= 2)
    for (const tk of zoomedTicks) {
      assert.ok(tk >= 115 && tk <= 145, `tick ${tk} must stay inside [115, 145]`)
    }

    // Step-aware formatting guarantees unique labels for all-zero loss, tiny loss, tiny load, and zoomed latency
    assert.deepEqual(
      [0, 0.5, 1].map((v) => `${formatAxisNumber(v, 0.5)}%`),
      ['0%', '0.5%', '1%']
    )
    assert.deepEqual(
      [0, 0.05, 0.1, 0.15, 0.2].map((v) => `${formatAxisNumber(v, 0.05)}%`),
      ['0%', '0.05%', '0.1%', '0.15%', '0.2%']
    )
    assert.deepEqual(
      [129, 129.25, 129.5, 129.75, 130].map((v) => `${formatAxisNumber(v, 0.25)}ms`),
      ['129ms', '129.25ms', '129.5ms', '129.75ms', '130ms']
    )
    assert.deepEqual(
      [0, 0.00002, 0.00004, 0.00006, 0.00008].map((v) =>
        formatAxisNumber(v, 0.00002)
      ),
      ['0', '0.00002', '0.00004', '0.00006', '0.00008']
    )

    // Single-carrier intermittent nulls (null, 1, null, 2) must NEVER be falsely bridged during downsampling
    const carrierRows = Array.from({ length: 40 }, (_, i) => ({
      t: 1_000 + i * 1_000,
      ct: 50 as number | null,
      cm:
        i === 10 || i === 12
          ? null
          : i === 11
            ? 1
            : i === 13
              ? 2
              : (10 as number | null),
    }))
    const ds = downsampleMultiSeries(
      carrierRows,
      ['ct', 'cm'],
      (r) => r.ct === null && r.cm === null,
      12
    )
    const idx1 = ds.findIndex((r) => r.t === 1_000 + 11 * 1_000)
    const idx2 = ds.findIndex((r) => r.t === 1_000 + 13 * 1_000)
    if (idx1 !== -1 && idx2 !== -1 && idx2 > idx1) {
      assert.ok(
        ds.slice(idx1 + 1, idx2).some((r) => r.cm === null),
        'downsampling must preserve null separator between cm=1 and cm=2'
      )
    }
  })

  it('generates clock-aligned time ticks, skips gap rows in nearest lookup, and emits isolated dots', () => {
    const start = 1_798_800_000_000
    const ticks1h = computeTimeTicks(start, start + 3_600_000, 5)
    assert.ok(ticks1h.length >= 2)
    for (let i = 0; i < ticks1h.length; i += 1) {
      assert.ok(ticks1h[i]! >= start && ticks1h[i]! <= start + 3_600_000)
      if (i > 0) assert.ok(ticks1h[i]! > ticks1h[i - 1]!)
    }

    const rows = [
      { t: 1000, v: 10 as number | null },
      { t: 2000, v: 20 as number | null },
      { t: 3000, v: null as number | null }, // gap row
      { t: 4000, v: 40 as number | null }, // isolated single point between two gaps
      { t: 5000, v: null as number | null }, // gap row
      { t: 6000, v: 60 as number | null },
    ]
    const hasVal = (r: (typeof rows)[number]) => r.v !== null

    assert.equal(findNearestRowIndex(rows, 2900, hasVal), 1)
    assert.equal(findNearestRowIndex(rows, 3100, hasVal), 3)
    assert.equal(findNearestRowIndex(rows, 5000, hasVal), 3)
    // Out-of-bounds right/left hover (e.g. targetT > lastT when node is offline) must never throw
    assert.equal(findNearestRowIndex(rows, 99_999, hasVal), 5)
    assert.equal(findNearestRowIndex(rows, 0, hasVal), 0)

    const geo = buildSeriesPathGeometry(
      rows,
      (r) => r.v,
      (t) => t / 10,
      (v) => 100 - v,
      100,
      true
    )
    assert.ok(geo.linePath.startsWith('M100.0,90.0L200.0,80.0'))
    assert.ok(geo.areaPath.includes('L200.0,100.0L100.0,100.0Z'))
    // Both t=4000 (isolated between gaps) and t=6000 (isolated trailing point) become visible dots!
    assert.equal(geo.isolatedDots.length, 2)
    assert.deepEqual(geo.isolatedDots[0], { x: 400, y: 60 })
    assert.deepEqual(geo.isolatedDots[1], { x: 600, y: 40 })
  })
})
