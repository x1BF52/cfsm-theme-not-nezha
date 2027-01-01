import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  CHUNK_RELOAD_COOLDOWN_MS,
  claimChunkReloadSlot,
  isChunkLoadError,
  MAX_CHUNK_RELOAD_ATTEMPTS,
} from '../src/lib/chunk-recovery.ts'
import {
  clearDetailNavList,
  loadDetailNavList,
  resolveDetailNeighbors,
  saveDetailNavList,
  shouldIgnoreDetailShortcut,
} from '../src/lib/detail-nav.ts'
import { ONLINE_THRESHOLD_MS } from '../src/lib/format.ts'
import {
  initialRetryDelayMs,
  MAX_WS_RECONNECT_ATTEMPTS,
  resolveHistoryAnalysisEnd,
  SERVER_VISIBILITY_TTL_MS,
  shouldReconnectSocketClose,
  shouldRecoverSilentSocket,
  shouldRefreshServerSnapshot,
  syncHistorySnapshotTick,
  WS_POLICY_VIOLATION_CODE,
  WS_SILENCE_CHECK_MS,
  WS_SILENCE_THRESHOLD_MS,
} from '../src/lib/monitor-recovery.ts'
import { analyzeOutages } from '../src/lib/outages.ts'

describe('monitor recovery and snapshot boundaries', () => {
  it('limits initial HTTP retries to four exponential delays', () => {
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5].map((attempt) => initialRetryDelayMs(attempt)),
      [3_000, 6_000, 12_000, 24_000, null, null]
    )

    assert.equal(initialRetryDelayMs(-1), null)
    assert.equal(initialRetryDelayMs(0.5), null)
    assert.equal(initialRetryDelayMs(Number.NaN), null)

    assert.equal(initialRetryDelayMs(0, 500), 3_000)
    assert.equal(initialRetryDelayMs(1, 502), 6_000)
    assert.equal(initialRetryDelayMs(2, 503), 12_000)
    assert.equal(initialRetryDelayMs(3, 504), 24_000)
  })

  it('does not automatically retry HTTP client errors', () => {
    for (const status of [400, 401, 403, 404, 408, 429]) {
      assert.equal(initialRetryDelayMs(0, status), null)
    }
  })

  it('checks silent sockets before the existing offline threshold', () => {
    const openedAt = 1_700_000_000_000
    const lastFrameAt = openedAt + 30_000

    const state = {
      openedAt,
      lastFrameAt,
      latestReportAt: lastFrameAt,
      recoveredThrough: 0,
    }

    assert.ok(WS_SILENCE_THRESHOLD_MS + WS_SILENCE_CHECK_MS < ONLINE_THRESHOLD_MS)

    assert.equal(
      shouldRecoverSilentSocket({
        ...state,
        now: lastFrameAt + WS_SILENCE_THRESHOLD_MS - 1,
      }),
      false
    )

    assert.equal(
      shouldRecoverSilentSocket({
        ...state,
        now: lastFrameAt + WS_SILENCE_THRESHOLD_MS,
      }),
      true
    )

    assert.equal(
      shouldRecoverSilentSocket({
        ...state,
        now: lastFrameAt + WS_SILENCE_THRESHOLD_MS,
        lastFrameAt: lastFrameAt + 180_000,
      }),
      false
    )
  })

  it('does not repeatedly reconnect quiet sites or unchanged snapshots', () => {
    const openedAt = 1_700_000_000_000
    const now = openedAt + 600_000

    const base = {
      now,
      openedAt,
      lastFrameAt: openedAt,
      recoveredThrough: 0,
    }

    assert.equal(
      shouldRecoverSilentSocket({ ...base, latestReportAt: 0 }),
      false
    )
    assert.equal(
      shouldRecoverSilentSocket({ ...base, latestReportAt: openedAt - 3_600_000 }),
      false
    )
    assert.equal(
      shouldRecoverSilentSocket({ ...base, latestReportAt: openedAt - 15_000 }),
      true
    )
    assert.equal(
      shouldRecoverSilentSocket({
        ...base,
        latestReportAt: openedAt,
        recoveredThrough: openedAt,
      }),
      false
    )
    assert.equal(
      shouldRecoverSilentSocket({
        ...base,
        latestReportAt: openedAt + 60_000,
        recoveredThrough: openedAt,
      }),
      true
    )
    assert.equal(
      shouldRecoverSilentSocket({ ...base, latestReportAt: Number.NaN }),
      false
    )
    assert.equal(
      shouldRecoverSilentSocket({ ...base, latestReportAt: now + 3_600_000 }),
      false
    )
  })

  it('throttles only visibility-based server snapshot refreshes', () => {
    const fetchedAt = 1_700_000_000_000

    assert.equal(shouldRefreshServerSnapshot('visibility', 0, fetchedAt), true)
    assert.equal(
      shouldRefreshServerSnapshot(
        'visibility',
        fetchedAt,
        fetchedAt + SERVER_VISIBILITY_TTL_MS - 1
      ),
      false
    )
    assert.equal(
      shouldRefreshServerSnapshot(
        'visibility',
        fetchedAt,
        fetchedAt + SERVER_VISIBILITY_TTL_MS
      ),
      true
    )
    assert.equal(
      shouldRefreshServerSnapshot('manual', fetchedAt, fetchedAt + 1),
      true
    )
    assert.equal(
      shouldRefreshServerSnapshot('reconnect', fetchedAt, fetchedAt + 1),
      true
    )
    assert.equal(
      shouldRefreshServerSnapshot('visibility', fetchedAt, fetchedAt - 1),
      true
    )
  })

  it('settles an interrupted refresh tick without losing live history', () => {
    const data = [
      { timestamp: 1_000, cpu: 10 },
      { timestamp: 2_000, cpu: 25 },
    ]
    const snapshot = {
      key: 'node-1:1',
      tick: 0,
      data,
      fetchedAt: 2_000,
      error: null,
    }

    const settled = syncHistorySnapshotTick(snapshot, 'node-1:1', 1)
    assert.equal(settled.tick, 1)
    assert.equal(settled.data, data)
    assert.equal(settled.fetchedAt, 2_000)
    assert.equal(settled.error, null)
    assert.equal(snapshot.tick, 0)
    assert.equal(syncHistorySnapshotTick(settled, 'node-1:1', 1), settled)
    assert.equal(syncHistorySnapshotTick(settled, 'node-1:1', 0), settled)
    assert.equal(syncHistorySnapshotTick(settled, 'node-1:24', 2), settled)
  })

  it('anchors long history to its HTTP snapshot and keeps short windows live', () => {
    const fetchedAt = 1_700_000_000_000
    const liveEnd = fetchedAt + 4_200_000

    assert.equal(resolveHistoryAnalysisEnd(168, fetchedAt, liveEnd), fetchedAt)
    assert.equal(resolveHistoryAnalysisEnd(24, fetchedAt, liveEnd), liveEnd)
    assert.equal(resolveHistoryAnalysisEnd(1, fetchedAt, liveEnd), liveEnd)
    assert.equal(resolveHistoryAnalysisEnd(168, null, liveEnd), liveEnd)
    assert.equal(resolveHistoryAnalysisEnd(168, Number.NaN, liveEnd), liveEnd)
  })

  it('does not turn an old seven-day snapshot into a fabricated 70-minute outage', () => {
    const fetchedAt = 1_700_000_000_000
    const liveEnd = fetchedAt + 70 * 60_000
    const hours = 168

    const history = [
      { timestamp: fetchedAt - 15 * 60_000 },
      { timestamp: fetchedAt - 10 * 60_000 },
      { timestamp: fetchedAt - 5 * 60_000 },
      { timestamp: fetchedAt },
    ]

    const unbounded = analyzeOutages(
      history,
      liveEnd - hours * 3_600_000,
      liveEnd,
      { isLiveOnline: false, expectedIntervalMs: 30_000 }
    )
    assert.equal(unbounded.outages.length, 1)
    assert.equal(unbounded.outages[0]?.start, fetchedAt)
    assert.equal(unbounded.outages[0]?.end, liveEnd)

    const anchorNow = resolveHistoryAnalysisEnd(hours, fetchedAt, liveEnd)
    const bounded = analyzeOutages(
      history,
      anchorNow - hours * 3_600_000,
      anchorNow,
      { isLiveOnline: false, snapshotEnd: anchorNow, expectedIntervalMs: 30_000 }
    )
    assert.equal(bounded.status, 'ok')
    assert.equal(bounded.outages.length, 0)

    const historyWithGap = [
      { timestamp: fetchedAt - 50 * 60_000 },
      { timestamp: fetchedAt - 45 * 60_000 },
      { timestamp: fetchedAt - 40 * 60_000 },
      { timestamp: fetchedAt - 10 * 60_000 },
      { timestamp: fetchedAt - 5 * 60_000 },
      { timestamp: fetchedAt },
    ]
    const retained = analyzeOutages(
      historyWithGap,
      anchorNow - hours * 3_600_000,
      anchorNow,
      { isLiveOnline: false, snapshotEnd: anchorNow, expectedIntervalMs: 30_000 }
    )
    assert.equal(retained.outages.length, 1)
    assert.equal(retained.outages[0]?.ongoing, false)
    assert.equal(retained.outages[0]?.start, fetchedAt - 40 * 60_000)
    assert.equal(retained.outages[0]?.end, fetchedAt - 10 * 60_000)
  })

  it('stops WS reconnection on close code 1008 or once max consecutive attempts are reached', () => {
    const base = { closedByUs: false, hidden: false, enabled: true }
    assert.equal(
      shouldReconnectSocketClose({ ...base, code: 1006, attempt: 0 }),
      true
    )
    assert.equal(
      shouldReconnectSocketClose({
        ...base,
        code: 1006,
        attempt: MAX_WS_RECONNECT_ATTEMPTS - 1,
      }),
      true
    )
    assert.equal(
      shouldReconnectSocketClose({
        ...base,
        code: 1006,
        attempt: MAX_WS_RECONNECT_ATTEMPTS,
      }),
      false
    )
    assert.equal(
      shouldReconnectSocketClose({
        ...base,
        code: WS_POLICY_VIOLATION_CODE,
        attempt: 0,
      }),
      false
    )
    assert.equal(
      shouldReconnectSocketClose({
        ...base,
        code: 1006,
        attempt: 0,
        hidden: true,
      }),
      false
    )
    assert.equal(
      shouldReconnectSocketClose({
        ...base,
        code: 1006,
        attempt: 0,
        closedByUs: true,
      }),
      false
    )
  })

  it('detects dynamic chunk load failures and enforces 10s single-reload cooldown', () => {
    assert.equal(
      isChunkLoadError(
        new TypeError(
          'Failed to fetch dynamically imported module: https://tz.wxco.de/assets/server-detail-abc.js'
        )
      ),
      true
    )
    assert.equal(
      isChunkLoadError(new Error('Importing a module script failed.')),
      true
    )
    assert.equal(
      isChunkLoadError(new Error('Unable to preload CSS for /assets/a.css')),
      true
    )
    assert.equal(isChunkLoadError(new Error('Network offline')), false)
    assert.equal(isChunkLoadError(null), false)

    const map = new Map<string, string>()
    const memStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v)
      },
    }
    const t0 = 1_700_000_000_000
    assert.equal(claimChunkReloadSlot(memStorage, t0), true)
    assert.equal(claimChunkReloadSlot(memStorage, t0 + 1_000), false)
    assert.equal(
      claimChunkReloadSlot(memStorage, t0 + CHUNK_RELOAD_COOLDOWN_MS - 1),
      false
    )
    assert.equal(
      claimChunkReloadSlot(memStorage, t0 + CHUNK_RELOAD_COOLDOWN_MS),
      true
    )
    // Exceeding per-session MAX_CHUNK_RELOAD_ATTEMPTS must stop even after cooldown expires
    assert.equal(MAX_CHUNK_RELOAD_ATTEMPTS, 2)
    assert.equal(
      claimChunkReloadSlot(memStorage, t0 + CHUNK_RELOAD_COOLDOWN_MS * 10),
      false
    )
    // Disabled or throwing storage must NEVER loop reloads
    assert.equal(claimChunkReloadSlot(null, t0), false)
    assert.equal(
      claimChunkReloadSlot(
        {
          getItem: () => {
            throw new Error('blocked')
          },
          setItem: () => {
            throw new Error('blocked')
          },
        },
        t0
      ),
      false
    )
  })

  it('tracks ordered detail neighbors cleanly, clears on reset, and avoids hijacking interactive shortcuts', () => {
    clearDetailNavList()
    saveDetailNavList([
      { id: 'a', name: 'Tokyo' },
      { id: 'b', name: 'Hong Kong' },
      { id: 'a', name: 'Duplicate' },
      { id: 'c', name: 'Singapore' },
    ])
    const loaded = loadDetailNavList()
    assert.deepEqual(
      loaded.map((x) => x.id),
      ['a', 'b', 'c']
    )

    assert.deepEqual(resolveDetailNeighbors('a', loaded), {
      prev: null,
      next: { id: 'b', name: 'Hong Kong' },
      index: 0,
      total: 3,
    })
    assert.deepEqual(resolveDetailNeighbors('b', loaded), {
      prev: { id: 'a', name: 'Tokyo' },
      next: { id: 'c', name: 'Singapore' },
      index: 1,
      total: 3,
    })
    assert.deepEqual(resolveDetailNeighbors('c', loaded), {
      prev: { id: 'b', name: 'Hong Kong' },
      next: null,
      index: 2,
      total: 3,
    })
    assert.equal(resolveDetailNeighbors('missing', loaded), null)
    assert.equal(resolveDetailNeighbors('a', [{ id: 'a', name: 'Only' }]), null)

    clearDetailNavList()
    assert.deepEqual(loadDetailNavList(), [])

    assert.equal(
      shouldIgnoreDetailShortcut({ tagName: 'INPUT' } as unknown as EventTarget),
      true
    )
    assert.equal(
      shouldIgnoreDetailShortcut({
        tagName: 'BUTTON',
        closest: (sel: string) => sel.includes('[role="tablist"]'),
      } as unknown as EventTarget),
      true
    )
    assert.equal(
      shouldIgnoreDetailShortcut({
        tagName: 'BODY',
        closest: () => null,
      } as unknown as EventTarget),
      false
    )
  })
})
