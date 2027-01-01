import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  aggregateHistoryBucket,
  MAX_OPEN_BUCKET_SAMPLES,
  resolveHistoryBucketMs,
  rollupLiveHistory,
} from '../src/lib/history-rollup.ts'
import type { HistoryPoint } from '../src/lib/types.ts'

describe('history-rollup', () => {
  it('resolves bucket interval from D1 median gap while clamping outage-inflated gaps', () => {
    const baseTs = 1_700_000_000_000
    // Healthy 180s 1h history
    const healthy = Array.from({ length: 20 }, (_, i) => ({
      timestamp: baseTs + i * 180_230,
    }))
    assert.equal(resolveHistoryBucketMs(healthy, 180_000, 3_600_000), 180_230)

    // 1h window with only 2 points separated by a 55-minute outage must clamp to report_interval
    const outageSparse = [
      { timestamp: baseTs },
      { timestamp: baseTs + 55 * 60_000 },
    ]
    assert.equal(
      resolveHistoryBucketMs(outageSparse, 180_000, 3_600_000),
      180_000
    )

    // 24h downsampled history (~432s apart) keeps D1 downsampled cadence
    const downsampled24h = Array.from({ length: 200 }, (_, i) => ({
      timestamp: baseTs + i * 432_000,
    }))
    assert.equal(
      resolveHistoryBucketMs(downsampled24h, 180_000, 86_400_000),
      432_000
    )

    // Fast-reporting node (5s)
    const fast = Array.from({ length: 12 }, (_, i) => ({
      timestamp: baseTs + i * 5_000,
    }))
    assert.equal(resolveHistoryBucketMs(fast, 5_000, 3_600_000), 5_000)

    // Empty history falls back to expected interval (or 0 when unknown)
    assert.equal(resolveHistoryBucketMs([], 180_000, 3_600_000), 180_000)
    assert.equal(resolveHistoryBucketMs([], undefined, 3_600_000), 0)

    // When /api/history resolves before /api/server (expected=0), short windows MUST NOT clamp 180s down to 10s/60s
    const healthy10m = Array.from({ length: 4 }, (_, i) => ({
      timestamp: baseTs + i * 180_000,
    }))
    assert.equal(resolveHistoryBucketMs(healthy10m, 0, 600_000), 180_000)
    assert.equal(resolveHistoryBucketMs(healthy, 0, 3_600_000), 180_230)

    // Fast node (5s) with a 55m outage on 1h must fall back to 5s (not 60s)
    assert.equal(resolveHistoryBucketMs(outageSparse, 5_000, 3_600_000), 5_000)

    // 6h window with a 4h outage must fall back to report_interval (180s), not 6m
    const outage6h = [
      { timestamp: baseTs },
      { timestamp: baseTs + 4 * 3_600_000 },
    ]
    assert.equal(
      resolveHistoryBucketMs(outage6h, 180_000, 6 * 3_600_000),
      180_000
    )
  })

  it('aggregates bucket metrics matching upstream D1 avg/max/latest policy', () => {
    const baseTs = 1_700_000_000_000
    const samples: HistoryPoint[] = [
      {
        timestamp: baseTs + 2_000,
        cpu: 0,
        ram_used: 84,
        ram_total: 442,
        net_in_speed: 100,
        net_out_speed: 50,
        ping_ct: 50,
        ping_cm: null,
        ping_node_1: false,
        loss_cm: 0,
      },
      {
        timestamp: baseTs + 4_000,
        cpu: 0.5,
        ram_used: 86,
        ram_total: 442,
        net_in_speed: 900,
        net_out_speed: 400,
        ping_ct: 70,
        ping_cm: null,
        ping_node_1: false,
        loss_cm: 50,
      },
      {
        timestamp: baseTs + 6_000,
        cpu: 0.25,
        ram_used: 85,
        ram_total: 442,
        net_in_speed: 200,
        net_out_speed: 120,
        processes: 83,
        tcp_conn: 4,
        udp_conn: 2,
        load_avg: '0.01 0.02 0.00',
        ping_ct: 60,
        ping_cm: null,
        ping_node_1: false,
        loss_cm: 25,
      },
    ]

    const agg = aggregateHistoryBucket(samples)
    assert.equal(agg.timestamp, baseTs + 6_000)
    assert.ok(Math.abs((agg.cpu ?? 0) - 0.25) < 1e-12)
    assert.equal(agg.ram_used, 85)
    assert.equal(agg.ram_total, 442)
    assert.equal(agg.net_in_speed, 900)
    assert.equal(agg.net_out_speed, 400)
    assert.equal(agg.processes, 83)
    assert.equal(agg.tcp_conn, 4)
    assert.equal(agg.udp_conn, 2)
    assert.equal(agg.load_avg, '0.01 0.02 0.00')
    assert.equal(agg.ping_ct, 60)
    assert.equal(agg.ping_cm, null)
    assert.equal(agg.ping_node_1, false)
    assert.equal(agg.loss_cm, 25)
  })

  it('prevents 2s WS tail spikes and drops to 0% on 180s D1 history (AWS-JP regression)', () => {
    const startTs = 1_798_800_000_000
    const d1Rows: HistoryPoint[] = Array.from({ length: 19 }, (_, i) => ({
      timestamp: startTs + i * 180_000,
      cpu: 0.1,
      ram_used: 84,
      ram_total: 442,
    }))
    const lastD1Ts = d1Rows[d1Rows.length - 1]!.timestamp

    // User opens detail page 30s after last D1 point and receives raw 2s WS ticks (0%, 0.5%, 0%)
    const wsBurst: HistoryPoint[] = [
      { timestamp: lastD1Ts + 30_000, cpu: 0.5 },
      { timestamp: lastD1Ts + 32_000, cpu: 0 },
      { timestamp: lastD1Ts + 34_000, cpu: 0 },
      { timestamp: lastD1Ts + 36_000, cpu: 0.5 },
      { timestamp: lastD1Ts + 38_000, cpu: 0 },
    ]

    const res = rollupLiveHistory(d1Rows, [], wsBurst, {
      windowMs: 3_600_000,
      baseBucketMs: 180_000,
      expectedIntervalMs: 180_000,
      wssIntervalMs: 2_000,
    })

    // Immature 8s fragment must NOT appear on the 1h chart
    assert.equal(res.baseChanged, false)
    assert.equal(res.hasMatureTail, false)
    assert.equal(res.displayData, d1Rows)
    assert.equal(res.openSamples.length, 5)
    assert.equal(res.observedHighFreq, true)
  })

  it('ignores replayed 90-sample batch already covered by D1 and aggregates a brand-new 90-sample batch accurately', () => {
    const startTs = 1_798_800_000_000
    const d1Rows: HistoryPoint[] = [
      { timestamp: startTs, cpu: 0.1 },
      { timestamp: startTs + 180_000, cpu: 0.09722222222222222 },
    ]
    const lastD1Ts = startTs + 180_000

    // Replay of the ALREADY persisted batch ending exactly at lastD1Ts (with instantaneous last cpu=0)
    const replayedOldBatch: HistoryPoint[] = Array.from(
      { length: 90 },
      (_, i) => ({
        timestamp: startTs + (i + 1) * 2_000,
        cpu: i === 89 ? 0 : i % 10 === 0 ? 0.5 : 0,
      })
    )
    const replayRes = rollupLiveHistory(d1Rows, [], replayedOldBatch, {
      windowMs: 3_600_000,
      baseBucketMs: 180_000,
      expectedIntervalMs: 180_000,
      wssIntervalMs: 2_000,
    })
    assert.equal(replayRes.displayData, d1Rows)
    assert.equal(replayRes.openSamples.length, 0)
    assert.equal(replayRes.displayData[1]?.cpu, 0.09722222222222222)

    // Brand-new 90-sample report batch strictly after lastD1Ts (span = 178s >= 90s)
    const nextBatch: HistoryPoint[] = Array.from({ length: 90 }, (_, i) => ({
      timestamp: lastD1Ts + (i + 1) * 2_000,
      cpu: i < 18 ? 0.5 : 0, // exact average = 9 / 90 = 0.1
      net_in_speed: i === 42 ? 12_345 : 100,
      ...(i === 89 ? { load_avg: '0.00 0.00 0.00', ping_ct: 54 } : {}),
    }))

    const nextRes = rollupLiveHistory(d1Rows, [], nextBatch, {
      windowMs: 3_600_000,
      baseBucketMs: 180_000,
      expectedIntervalMs: 180_000,
      wssIntervalMs: 2_000,
    })
    assert.equal(nextRes.hasMatureTail, true)
    assert.equal(nextRes.displayData.length, 3)
    const tail = nextRes.displayData[2]!
    assert.equal(tail.timestamp, lastD1Ts + 180_000)
    assert.ok(Math.abs((tail.cpu ?? 0) - 0.1) < 1e-12)
    assert.equal(tail.net_in_speed, 12_345)
    assert.equal(tail.load_avg, '0.00 0.00 0.00')
    assert.equal(tail.ping_ct, 54)
  })

  it('matures streaming 2s buckets at >=50% span, folds closed buckets, and stays spike-free on rollover', () => {
    const startTs = 1_798_800_000_000
    let baseData: HistoryPoint[] = [
      { timestamp: startTs, cpu: 0.1 },
      { timestamp: startTs + 180_000, cpu: 0.1 },
    ]
    let openSamples: HistoryPoint[] = []
    let observedHighFreq = false

    // Stream 44 samples (span = 86s < 90s): still immature
    const part1: HistoryPoint[] = Array.from({ length: 44 }, (_, i) => ({
      timestamp: startTs + 182_000 + i * 2_000,
      cpu: i % 5 === 0 ? 0.5 : 0,
    }))
    const r1 = rollupLiveHistory(baseData, openSamples, part1, {
      windowMs: 3_600_000,
      baseBucketMs: 180_000,
      expectedIntervalMs: 180_000,
      observedHighFreq,
    })
    assert.equal(r1.hasMatureTail, false)
    assert.equal(r1.displayData.length, 2)
    assert.equal(r1.observedHighFreq, true)
    baseData = r1.baseData
    openSamples = r1.openSamples
    observedHighFreq = r1.observedHighFreq

    // Stream 2 more samples -> span = 90s (exact maturity threshold!)
    const part2: HistoryPoint[] = [
      { timestamp: startTs + 182_000 + 44 * 2_000, cpu: 0 },
      { timestamp: startTs + 182_000 + 45 * 2_000, cpu: 0 },
    ]
    const r2 = rollupLiveHistory(baseData, openSamples, part2, {
      windowMs: 3_600_000,
      baseBucketMs: 180_000,
      expectedIntervalMs: 180_000,
      observedHighFreq,
    })
    assert.equal(r2.hasMatureTail, true)
    assert.equal(r2.baseChanged, false)
    assert.equal(r2.displayData.length, 3)
    baseData = r2.baseData
    openSamples = r2.openSamples
    observedHighFreq = r2.observedHighFreq

    // Rollover into Bucket 2: 182_000 + 180_000 = 362_000 with a 0.75% spike sample
    const rolloverSample: HistoryPoint[] = [
      { timestamp: startTs + 362_000, cpu: 0.75 },
    ]
    const r3 = rollupLiveHistory(baseData, openSamples, rolloverSample, {
      windowMs: 3_600_000,
      baseBucketMs: 180_000,
      expectedIntervalMs: 180_000,
      observedHighFreq,
    })
    // Bucket 1 folded into baseData; Bucket 2's single 0.75% sample stays hidden in openSamples!
    assert.equal(r3.baseChanged, true)
    assert.equal(r3.baseData.length, 3)
    assert.equal(r3.hasMatureTail, false)
    assert.equal(r3.displayData.length, 3)
    assert.equal(r3.openSamples.length, 1)
    assert.equal(r3.openSamples[0]?.cpu, 0.75)
  })

  it('supports single-point periodic agents, fast-interval passthrough, and open-bucket memory cap', () => {
    const startTs = 1_798_800_000_000
    const d1Rows: HistoryPoint[] = [
      { timestamp: startTs, cpu: 12 },
      { timestamp: startTs + 180_000, cpu: 13 },
    ]

    // Periodic agent (no sub-interval wss): chain openSamples realistically so early jitter is NOT averaged with next period
    const earlyPeriodic = rollupLiveHistory(
      d1Rows,
      [],
      [{ timestamp: startTs + 210_000, cpu: 99 }],
      { baseBucketMs: 180_000, expectedIntervalMs: 180_000 }
    )
    assert.equal(earlyPeriodic.hasMatureTail, false)

    const onSchedulePeriodic = rollupLiveHistory(
      earlyPeriodic.baseData,
      earlyPeriodic.openSamples,
      [{ timestamp: startTs + 360_000, cpu: 15 }],
      { baseBucketMs: 180_000, expectedIntervalMs: 180_000 }
    )
    assert.equal(onSchedulePeriodic.hasMatureTail, true)
    assert.equal(onSchedulePeriodic.displayData.length, 3)
    assert.equal(onSchedulePeriodic.displayData[2]?.cpu, 15)

    // Periodic agent reporting every 180_000ms against slightly drifted 180_230ms bucketMs must NEVER merge pairs
    let pBase: HistoryPoint[] = [
      { timestamp: startTs, cpu: 10 },
      { timestamp: startTs + 180_230, cpu: 10 },
    ]
    let pOpen: HistoryPoint[] = []
    let pHighFreq = false
    const lastP = startTs + 180_230
    for (const [step, val] of [
      [1, 11],
      [2, 22],
      [3, 33],
    ] as const) {
      const r = rollupLiveHistory(
        pBase,
        pOpen,
        [{ timestamp: lastP + step * 180_000, cpu: val }],
        {
          baseBucketMs: 180_230,
          expectedIntervalMs: 180_000,
          observedHighFreq: pHighFreq,
        }
      )
      pBase = r.baseData
      pOpen = r.openSamples
      pHighFreq = r.observedHighFreq
      assert.equal(r.displayData.length, 2 + step)
      assert.equal(r.displayData[r.displayData.length - 1]?.cpu, val)
    }

    // Fast-reporting node (5s <= 15s): immediate passthrough
    const fastD1: HistoryPoint[] = [
      { timestamp: startTs, cpu: 10 },
      { timestamp: startTs + 5_000, cpu: 11 },
    ]
    const fastRes = rollupLiveHistory(
      fastD1,
      [],
      [{ timestamp: startTs + 10_000, cpu: 14 }],
      { baseBucketMs: 5_000, expectedIntervalMs: 5_000, wssIntervalMs: 2_000 }
    )
    assert.equal(fastRes.baseChanged, true)
    assert.equal(fastRes.displayData.length, 3)
    assert.equal(fastRes.openSamples.length, 0)

    // Open-bucket memory cap preserves span AND MAX_NUMERIC_FIELDS peaks
    const hugeBucketMs = 3_000_000
    const peakIndex = 777
    const flood: HistoryPoint[] = Array.from(
      { length: MAX_OPEN_BUCKET_SAMPLES + 500 },
      (_, i) => ({
        timestamp: startTs + 200_000 + i * 1_000,
        cpu: 5,
        net_in_speed: i === peakIndex ? 999_999 : 100,
      })
    )
    const floodRes = rollupLiveHistory(d1Rows, [], flood, {
      baseBucketMs: hugeBucketMs,
      expectedIntervalMs: hugeBucketMs,
      wssIntervalMs: 1_000,
    })
    assert.equal(floodRes.openSamples.length, MAX_OPEN_BUCKET_SAMPLES)
    assert.equal(floodRes.openSamples[0]?.timestamp, flood[0]?.timestamp)
    assert.equal(
      floodRes.openSamples[floodRes.openSamples.length - 1]?.timestamp,
      flood[flood.length - 1]?.timestamp
    )
    assert.equal(floodRes.hasMatureTail, true)
    assert.equal(
      floodRes.displayData[floodRes.displayData.length - 1]?.net_in_speed,
      999_999
    )
    assert.ok(
      floodRes.openSamples.some((s) => s.net_in_speed === 999_999),
      'pinned max peak sample must survive open-bucket thinning'
    )
  })

  it('recovers cleanly when 2s WSS degrades to periodic single-point reports and rejects rogue future timestamps', () => {
    const startTs = 1_798_800_000_000
    let baseData: HistoryPoint[] = [
      { timestamp: startTs, cpu: 1 },
      { timestamp: startTs + 180_000, cpu: 1 },
    ]
    let openSamples: HistoryPoint[] = []
    let observedHighFreq = true
    const lastD1 = startTs + 180_000

    // WSS schedule paused: server still reports wss_report_interval=2s in config,
    // but only single periodic reports arrive every 180s
    const c1 = rollupLiveHistory(
      baseData,
      openSamples,
      [{ timestamp: lastD1 + 180_000, cpu: 11 }],
      {
        windowMs: 3_600_000,
        baseBucketMs: 180_000,
        expectedIntervalMs: 180_000,
        wssIntervalMs: 2_000,
        observedHighFreq,
      }
    )
    // Cycle 1 held defensively in case 2s ticks follow immediately
    assert.equal(c1.hasMatureTail, false)
    baseData = c1.baseData
    openSamples = c1.openSamples
    observedHighFreq = c1.observedHighFreq

    // Cycle 2 arrives 180s later with no 2s sub-samples -> proves periodic mode, flushes c1 AND displays c2
    const c2 = rollupLiveHistory(
      baseData,
      openSamples,
      [{ timestamp: lastD1 + 360_000, cpu: 12 }],
      {
        windowMs: 3_600_000,
        baseBucketMs: 180_000,
        expectedIntervalMs: 180_000,
        wssIntervalMs: 2_000,
        observedHighFreq,
      }
    )
    assert.equal(c2.baseChanged, true)
    assert.equal(c2.hasMatureTail, true)
    assert.equal(c2.observedHighFreq, false)
    assert.deepEqual(
      c2.displayData.map((p) => p.cpu),
      [1, 1, 11, 12]
    )
    baseData = c2.baseData
    openSamples = c2.openSamples
    observedHighFreq = c2.observedHighFreq

    // Cycle 3 continues smoothly
    const c3 = rollupLiveHistory(
      baseData,
      openSamples,
      [{ timestamp: lastD1 + 540_000, cpu: 13 }],
      {
        windowMs: 3_600_000,
        baseBucketMs: 180_000,
        expectedIntervalMs: 180_000,
        wssIntervalMs: 2_000,
        observedHighFreq,
      }
    )
    assert.deepEqual(
      c3.displayData.map((p) => p.cpu),
      [1, 1, 11, 12, 13]
    )
    baseData = c3.baseData
    openSamples = c3.openSamples
    observedHighFreq = c3.observedHighFreq

    // When 2s WSS resumes, high-freq protection re-engages immediately
    const resumed = rollupLiveHistory(
      baseData,
      openSamples,
      [
        { timestamp: lastD1 + 720_000, cpu: 0.5 },
        { timestamp: lastD1 + 722_000, cpu: 0 },
      ],
      {
        windowMs: 3_600_000,
        baseBucketMs: 180_000,
        expectedIntervalMs: 180_000,
        wssIntervalMs: 2_000,
        observedHighFreq,
      }
    )
    assert.equal(resumed.observedHighFreq, true)
    assert.equal(resumed.hasMatureTail, false)
    assert.deepEqual(
      resumed.displayData.map((p) => p.cpu),
      [1, 1, 11, 12, 13]
    )

    // Rogue future timestamp (> maxTimestamp) must be dropped without wiping D1 history
    const futureRes = rollupLiveHistory(
      baseData,
      [],
      [{ timestamp: lastD1 + 10 * 3_600_000, cpu: 99 }],
      {
        windowMs: 3_600_000,
        baseBucketMs: 180_000,
        expectedIntervalMs: 180_000,
        maxTimestamp: lastD1 + 900_000,
      }
    )
    assert.equal(futureRes.displayData, baseData)
    assert.equal(futureRes.openSamples.length, 0)
  })
})
