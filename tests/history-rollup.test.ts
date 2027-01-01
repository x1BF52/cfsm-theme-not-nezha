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

    // Periodic agent (no sub-interval wss): early point (< 0.8 * 180s) ignored, on-schedule point emitted
    const earlyPeriodic = rollupLiveHistory(
      d1Rows,
      [],
      [{ timestamp: startTs + 210_000, cpu: 99 }],
      { baseBucketMs: 180_000, expectedIntervalMs: 180_000 }
    )
    assert.equal(earlyPeriodic.hasMatureTail, false)

    const onSchedulePeriodic = rollupLiveHistory(
      d1Rows,
      [],
      [{ timestamp: startTs + 360_000, cpu: 15 }],
      { baseBucketMs: 180_000, expectedIntervalMs: 180_000 }
    )
    assert.equal(onSchedulePeriodic.hasMatureTail, true)
    assert.equal(onSchedulePeriodic.displayData.length, 3)
    assert.equal(onSchedulePeriodic.displayData[2]?.cpu, 15)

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

    // Open-bucket memory cap preserves span and bounds sample count
    const hugeBucketMs = 3_000_000
    const flood: HistoryPoint[] = Array.from(
      { length: MAX_OPEN_BUCKET_SAMPLES + 500 },
      (_, i) => ({
        timestamp: startTs + 200_000 + i * 1_000,
        cpu: 5,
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
  })
})
