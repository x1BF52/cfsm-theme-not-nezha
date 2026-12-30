import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, it } from 'node:test'

import {
  AuthRotationError,
  createJsonClient,
  discardAllPreloads,
  fetchConfig,
  fetchServer,
  fetchServers,
  getActiveApiBase,
  HttpStatusError,
  isValidConfigPayload,
  isValidServerPayload,
  isValidServersPayload,
  type PreloadEntry,
} from '../src/lib/api.ts'
import {
  formatHashHref,
  matchServerDetailPath,
  parseHashUrl,
} from '../src/lib/router-utils.ts'

describe('router-utils', () => {
  it('parses empty, root, query, and detail hashes consistently', () => {
    assert.deepEqual(parseHashUrl(''), { pathname: '/', search: '' })
    assert.deepEqual(parseHashUrl('#'), { pathname: '/', search: '' })
    assert.deepEqual(parseHashUrl('#/'), { pathname: '/', search: '' })
    assert.deepEqual(parseHashUrl('#/?group=JP&sort=cpu'), {
      pathname: '/',
      search: '?group=JP&sort=cpu',
    })
    assert.deepEqual(parseHashUrl('#/server/node-1?hours=24'), {
      pathname: '/server/node-1',
      search: '?hours=24',
    })
    assert.deepEqual(parseHashUrl('server/node-2'), {
      pathname: '/server/node-2',
      search: '',
    })
    assert.deepEqual(parseHashUrl('#/?'), { pathname: '/', search: '' })
  })

  it('formats hash hrefs cleanly', () => {
    assert.equal(formatHashHref('/'), '#/')
    assert.equal(formatHashHref('/', ''), '#/')
    assert.equal(formatHashHref('/', '?'), '#/')
    assert.equal(formatHashHref('/', 'group=HK'), '#/?group=HK')
    assert.equal(formatHashHref('/', '?group=HK'), '#/?group=HK')
    assert.equal(formatHashHref('server/a%20b'), '#/server/a%20b')
  })

  it('matches server detail routes and handles URI decoding safely', () => {
    assert.equal(matchServerDetailPath('/'), null)
    assert.equal(matchServerDetailPath('/server/'), null)
    assert.equal(matchServerDetailPath('/server/a/b'), null)
    assert.equal(matchServerDetailPath('/server/us-01'), 'us-01')
    assert.equal(matchServerDetailPath('/server/us-01/'), 'us-01')
    assert.equal(matchServerDetailPath('/server/node%201%2Ftest'), 'node 1/test')
    assert.equal(matchServerDetailPath('/server/%E0%A4%A'), '%E0%A4%A')
  })
})

describe('index.html preload ordering', () => {
  it('places apiBase placeholder before preload script and preload script before CSS in source and dist', () => {
    const srcHtml = readFileSync(
      new URL('../index.html', import.meta.url),
      'utf8'
    )
    const metaIdx = srcHtml.indexOf('<meta name="apiBase"')
    const preloadIdx = srcHtml.indexOf('window.__CFSM_PRELOAD__')
    const headCloseIdx = srcHtml.indexOf('</head>')
    assert.ok(metaIdx > 0, 'meta[name="apiBase"] placeholder must exist')
    assert.ok(
      preloadIdx > metaIdx,
      'preload script must run after meta[name="apiBase"]'
    )
    assert.ok(
      preloadIdx < headCloseIdx,
      'preload script must be in <head> before Vite injects blocking stylesheet'
    )

    const distUrl = new URL('../dist/index.html', import.meta.url)
    if (process.env.CI) {
      assert.ok(
        existsSync(distUrl),
        'dist/index.html must exist in CI (run build before test)'
      )
    }
    if (existsSync(distUrl)) {
      const distHtml = readFileSync(distUrl, 'utf8')
      const distMeta = distHtml.indexOf('<meta name="apiBase"')
      const distPreload = distHtml.indexOf('window.__CFSM_PRELOAD__')
      const distCss = distHtml.indexOf('rel="stylesheet"')
      assert.ok(distMeta > 0 && distPreload > distMeta)
      assert.ok(
        distCss > distPreload,
        'built stylesheet link must come AFTER preload script so CSS never blocks preload'
      )
    }
  })
})

describe('api preload consumption, auth rotation, and multi-base failover', () => {
  const originalWindow = (globalThis as Record<string, unknown>).window
  const originalLocalStorage = (globalThis as Record<string, unknown>).localStorage
  const originalFetch = globalThis.fetch

  let storageMap: Map<string, string>
  let mockWindow: { __CFSM_PRELOAD__?: Record<string, PreloadEntry> }

  beforeEach(() => {
    storageMap = new Map()
    mockWindow = { __CFSM_PRELOAD__: Object.create(null) }
    ;(globalThis as Record<string, unknown>).window = mockWindow
    ;(globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, String(v)),
      removeItem: (k: string) => storageMap.delete(k),
    }
  })

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window
    } else {
      ;(globalThis as Record<string, unknown>).window = originalWindow
    }
    if (originalLocalStorage === undefined) {
      delete (globalThis as Record<string, unknown>).localStorage
    } else {
      ;(globalThis as Record<string, unknown>).localStorage = originalLocalStorage
    }
    globalThis.fetch = originalFetch
  })

  it('consumes a fresh matching preload once, then falls back to fetch', async () => {
    let fetchCalls = 0
    globalThis.fetch = (async () => {
      fetchCalls += 1
      return new Response(
        JSON.stringify({ site_title: 'From Fetch', is_public: true }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as typeof fetch

    mockWindow.__CFSM_PRELOAD__!['/api/config'] = {
      base: getActiveApiBase(),
      auth: '\n\n',
      createdAt: Date.now(),
      promise: Promise.resolve({
        ok: true,
        data: { site_title: 'From Preload', is_public: true },
      }),
    }

    const first = await fetchConfig()
    assert.equal(first.site_title, 'From Preload')
    assert.equal(fetchCalls, 0)
    assert.equal(mockWindow.__CFSM_PRELOAD__!['/api/config'], undefined)

    const second = await fetchConfig()
    assert.equal(second.site_title, 'From Fetch')
    assert.equal(fetchCalls, 1)
  })

  it('ignores stale/auth-mismatched preloads and preserves entries for other bases', async () => {
    let abortCount = 0
    let fetchCalls = 0
    globalThis.fetch = (async () => {
      fetchCalls += 1
      return new Response(
        JSON.stringify({ site_title: 'Fresh', is_public: true }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as typeof fetch

    // 1. Expired preload
    mockWindow.__CFSM_PRELOAD__!['/api/config'] = {
      base: getActiveApiBase(),
      auth: '\n\n',
      createdAt: Date.now() - 20_000,
      abort: () => {
        abortCount += 1
      },
      promise: Promise.resolve({ ok: true, data: { site_title: 'Stale' } }),
    }
    const r1 = await fetchConfig()
    assert.equal(r1.site_title, 'Fresh')
    assert.equal(abortCount, 1)

    // 2. Base mismatch does NOT delete entry belonging to another candidate base
    mockWindow.__CFSM_PRELOAD__!['/api/config'] = {
      base: 'https://other.example.com',
      auth: '\n\n',
      createdAt: Date.now(),
      abort: () => {
        abortCount += 1
      },
      promise: Promise.resolve({ ok: true, data: { site_title: 'WrongBase' } }),
    }
    const r2 = await fetchConfig()
    assert.equal(r2.site_title, 'Fresh')
    assert.equal(abortCount, 1)
    assert.ok(mockWindow.__CFSM_PRELOAD__!['/api/config'])
    delete mockWindow.__CFSM_PRELOAD__!['/api/config']

    // 3. Auth signature mismatch aborts & falls back
    storageMap.set('jwt_token', 'tok-123')
    mockWindow.__CFSM_PRELOAD__!['/api/config'] = {
      base: getActiveApiBase(),
      auth: '\n\n',
      createdAt: Date.now(),
      abort: () => {
        abortCount += 1
      },
      promise: Promise.resolve({ ok: true, data: { site_title: 'WrongAuth' } }),
    }
    const r3 = await fetchConfig()
    assert.equal(r3.site_title, 'Fresh')
    assert.equal(abortCount, 2)
    assert.equal(fetchCalls, 3)
  })

  it('rejects active preload timeouts with non-AbortError and falls back if already settled with error', async () => {
    let resolvePreload!: (v: { ok: false; timedOut: true }) => void
    mockWindow.__CFSM_PRELOAD__!['/api/server?id=node-1'] = {
      base: getActiveApiBase(),
      auth: '\n\n',
      createdAt: Date.now(),
      settled: false,
      promise: new Promise((r) => {
        resolvePreload = r
      }),
    }

    const pending = fetchServer('node-1')
    resolvePreload({ ok: false, timedOut: true })
    await assert.rejects(
      () => pending,
      (err: unknown) =>
        err instanceof Error &&
        err.name !== 'AbortError' &&
        /timeout/i.test(err.message)
    )

    let fetchCalls = 0
    globalThis.fetch = (async () => {
      fetchCalls += 1
      return new Response(
        JSON.stringify({ id: 'node-1', name: 'Node 1' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as typeof fetch

    mockWindow.__CFSM_PRELOAD__!['/api/server?id=node-1'] = {
      base: getActiveApiBase(),
      auth: '\n\n',
      createdAt: Date.now(),
      settled: true,
      promise: Promise.resolve({ ok: false, timedOut: true }),
    }

    const recovered = await fetchServer('node-1')
    assert.equal(recovered.id, 'node-1')
    assert.equal(fetchCalls, 1)
  })

  it('handles stale 401/403 and continuous A -> B -> C credential rotation without wiping new tokens', async () => {
    // 1. Stale 403 when turnstile_token rotated (tokenA/1 -> tokenB/1) must NOT wipe tokenB and retries with tokenB
    storageMap.set('turnstile_token', 'token-A')
    storageMap.set('turnstile_verified', '1')
    let retriedTurnstileHeader = ''
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const h = init?.headers as Record<string, string> | undefined
      retriedTurnstileHeader = h?.['X-Turnstile-Token'] ?? ''
      return new Response(JSON.stringify({ servers: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    let resolvePreload403!: (v: { ok: false; status: number }) => void
    mockWindow.__CFSM_PRELOAD__!['/api/servers'] = {
      base: getActiveApiBase(),
      auth: '\ntoken-A\n1',
      createdAt: Date.now(),
      promise: new Promise((r) => {
        resolvePreload403 = r
      }),
    }
    const p403 = fetchServers()
    storageMap.set('turnstile_token', 'token-B')
    resolvePreload403({ ok: false, status: 403 })
    const resServers = await p403
    assert.deepEqual(resServers.servers, [])
    assert.equal(storageMap.get('turnstile_token'), 'token-B')
    assert.equal(storageMap.get('turnstile_verified'), '1')
    assert.equal(retriedTurnstileHeader, 'token-B')

    // 2. Continuous JWT rotation A -> B -> C mid-flight commits C's response
    storageMap.clear()
    storageMap.set('jwt_token', 'jwt-A')
    const seenAuths: string[] = []
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const h = init?.headers as Record<string, string> | undefined
      const auth = h?.Authorization ?? ''
      seenAuths.push(auth)
      if (auth === 'Bearer jwt-B') {
        storageMap.set('jwt_token', 'jwt-C')
        return new Response(
          JSON.stringify({ site_title: 'Session-B', is_public: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response(
        JSON.stringify({ site_title: 'Session-C', is_public: false }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as typeof fetch

    let resolvePreloadA!: (v: { ok: false; status: number }) => void
    mockWindow.__CFSM_PRELOAD__!['/api/config'] = {
      base: getActiveApiBase(),
      auth: 'jwt-A\n\n',
      createdAt: Date.now(),
      promise: new Promise((r) => {
        resolvePreloadA = r
      }),
    }
    const pRotate = fetchConfig()
    storageMap.set('jwt_token', 'jwt-B')
    resolvePreloadA({ ok: false, status: 401 })
    const cfg = await pRotate
    assert.equal(cfg.site_title, 'Session-C')
    assert.deepEqual(seenAuths, ['Bearer jwt-B', 'Bearer jwt-C'])
    assert.equal(storageMap.get('jwt_token'), 'jwt-C')
  })

  it('handles preloaded 401/403 when token unchanged and avoids side effects when aborted', async () => {
    storageMap.set('jwt_token', 'expired-jwt')
    mockWindow.__CFSM_PRELOAD__!['/api/servers'] = {
      base: getActiveApiBase(),
      auth: 'expired-jwt\n\n',
      createdAt: Date.now(),
      promise: Promise.resolve({ ok: false, status: 401 }),
    }

    await assert.rejects(
      () => fetchServers(),
      (err: unknown) => err instanceof HttpStatusError && err.status === 401
    )
    assert.equal(storageMap.has('jwt_token'), false)

    // Pre-aborted signal must NOT clear stored token even if preload already resolved 401
    storageMap.set('jwt_token', 'keep-me')
    const abortedCtrl = new AbortController()
    abortedCtrl.abort(new Error('already-aborted'))
    mockWindow.__CFSM_PRELOAD__!['/api/servers'] = {
      base: getActiveApiBase(),
      auth: 'keep-me\n\n',
      createdAt: Date.now(),
      promise: Promise.resolve({ ok: false, status: 401 }),
    }
    await assert.rejects(
      () => fetchServers({ signal: abortedCtrl.signal }),
      /already-aborted/
    )
    assert.equal(storageMap.get('jwt_token'), 'keep-me')

    storageMap.set('turnstile_token', 'ts-tok')
    storageMap.set('turnstile_verified', '1')
    mockWindow.__CFSM_PRELOAD__!['/api/servers'] = {
      base: getActiveApiBase(),
      auth: 'keep-me\nts-tok\n1',
      createdAt: Date.now(),
      promise: Promise.resolve({ ok: false, status: 403 }),
    }
    await assert.rejects(
      () => fetchServers(),
      (err: unknown) => err instanceof HttpStatusError && err.status === 403
    )
    assert.equal(storageMap.has('turnstile_token'), false)
    assert.equal(storageMap.has('turnstile_verified'), false)
  })

  it('throws AuthRotationError instead of committing stale data or triggering gate when rotation cap is exhausted', async () => {
    // 1. Continuous 200 rotation A -> B -> C -> D -> E hits retry cap and refuses to return D's stale data
    const client = createJsonClient([
      'https://base-a.example',
      'https://base-b.example',
    ])
    const tokens = ['jwt-A', 'jwt-B', 'jwt-C', 'jwt-D', 'jwt-E']
    let step = 0
    const seenUrls: string[] = []
    storageMap.set('jwt_token', tokens[0]!)
    globalThis.fetch = (async (url: string | URL | Request) => {
      seenUrls.push(String(url))
      step += 1
      storageMap.set('jwt_token', tokens[step] ?? 'jwt-Z')
      return new Response(
        JSON.stringify({ is_public: false, site_title: `Stale-${step}` }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as typeof fetch

    await assert.rejects(
      () => client.getJson('/api/config', {}, isValidConfigPayload),
      (err: unknown) => err instanceof AuthRotationError
    )
    // Bounded to 4 attempts on Base A; must NOT fail over to Base B
    assert.equal(seenUrls.length, 4)
    assert.ok(seenUrls.every((u) => u.startsWith('https://base-a.example/')))

    // 2. Continuous rotated 401 A -> B -> C -> D -> E throws AuthRotationError (NOT HttpStatusError 401)
    step = 0
    seenUrls.length = 0
    storageMap.set('jwt_token', tokens[0]!)
    globalThis.fetch = (async (url: string | URL | Request) => {
      seenUrls.push(String(url))
      step += 1
      storageMap.set('jwt_token', tokens[step] ?? 'jwt-Z')
      return new Response('unauthorized', { status: 401 })
    }) as typeof fetch

    await assert.rejects(
      () => client.getJson('/api/servers', {}, isValidServersPayload),
      (err: unknown) =>
        err instanceof AuthRotationError && !(err instanceof HttpStatusError)
    )
    assert.equal(seenUrls.length, 4)
    assert.equal(storageMap.get('jwt_token'), 'jwt-E')
  })

  it('rejects malformed config protocol fields and fails over to Base B', async () => {
    assert.equal(
      isValidConfigPayload({ error: 'upstream failed', version: '1.0' }),
      false
    )
    assert.equal(isValidConfigPayload({ is_public: null }), false)
    assert.equal(isValidConfigPayload({ authorization: 'invalid' }), false)
    assert.equal(isValidConfigPayload({ is_public: 1, authorization: '0' }), true)
    assert.equal(
      isValidConfigPayload({ is_public: false, turnstile_enabled: 'true' }),
      true
    )

    const badPayloads = [
      { error: 'upstream failed', version: '1.0' },
      { is_public: null },
      { authorization: 'invalid' },
    ]
    for (const bad of badPayloads) {
      const client = createJsonClient([
        'https://base-a.example',
        'https://base-b.example',
      ])
      globalThis.fetch = (async (url: string | URL | Request) => {
        if (String(url).startsWith('https://base-a.example')) {
          return new Response(JSON.stringify(bad), { status: 200 })
        }
        return new Response(
          JSON.stringify({ is_public: true, site_title: 'Healthy-B' }),
          { status: 200 }
        )
      }) as typeof fetch

      const cfg = await client.getJson<{ site_title: string }>(
        '/api/config',
        {},
        isValidConfigPayload
      )
      assert.equal(cfg.site_title, 'Healthy-B')
      assert.equal(client.getActiveBase(), 'https://base-b.example')
    }
  })

  it('fails over from Base A to Base B on bogus 200 payloads and prevents stale epoch overwrite', async () => {
    const client = createJsonClient([
      'https://base-a.example',
      'https://base-b.example',
    ])

    globalThis.fetch = (async (url: string | URL | Request) => {
      const s = String(url)
      if (s.startsWith('https://base-a.example/api/servers')) {
        // Raw array violates normalizeServersResponse contract
        return new Response(JSON.stringify([]), { status: 200 })
      }
      if (s.startsWith('https://base-a.example/api/config')) {
        // 3-field error object without protocol fields
        return new Response(
          JSON.stringify({ error: 'unavailable', code: 503, requestId: 'r1' }),
          { status: 200 }
        )
      }
      if (s.startsWith('https://base-a.example/api/server')) {
        // Mismatched node id
        return new Response(JSON.stringify({ id: 'wrong-id' }), { status: 200 })
      }
      if (s.startsWith('https://base-b.example/api/servers')) {
        return new Response(JSON.stringify({ servers: [{ id: 's1' }] }), {
          status: 200,
        })
      }
      if (s.startsWith('https://base-b.example/api/config')) {
        return new Response(
          JSON.stringify({ is_public: true, site_title: 'B' }),
          { status: 200 }
        )
      }
      if (s.startsWith('https://base-b.example/api/server')) {
        return new Response(JSON.stringify({ id: 'n1', name: 'Node 1' }), {
          status: 200,
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const servers = await client.getJson<{ servers: { id: string }[] }>(
      '/api/servers',
      {},
      isValidServersPayload
    )
    assert.equal(servers.servers.length, 1)
    assert.equal(client.getActiveBase(), 'https://base-b.example')

    // Fresh client: verify bogus config & wrong server id fail over cleanly too
    const client2 = createJsonClient([
      'https://base-a.example',
      'https://base-b.example',
    ])
    const cfg = await client2.getJson<{ site_title: string }>(
      '/api/config',
      {},
      isValidConfigPayload
    )
    assert.equal(cfg.site_title, 'B')
    assert.equal(client2.getActiveBase(), 'https://base-b.example')

    const client3 = createJsonClient([
      'https://base-a.example',
      'https://base-b.example',
    ])
    const srv = await client3.getJson<{ id: string }>(
      '/api/server?id=n1',
      {},
      (d) => isValidServerPayload(d, 'n1')
    )
    assert.equal(srv.id, 'n1')
    assert.equal(client3.getActiveBase(), 'https://base-b.example')

    // Epoch race: slow request started on Base A finishes AFTER fast failover to Base B
    const client4 = createJsonClient([
      'https://base-a.example',
      'https://base-b.example',
    ])
    let resolveSlowA!: (r: Response) => void
    globalThis.fetch = (async (url: string | URL | Request) => {
      const s = String(url)
      if (s === 'https://base-a.example/api/slow') {
        return new Promise<Response>((r) => {
          resolveSlowA = r
        })
      }
      if (s === 'https://base-a.example/api/fast') {
        return new Response('err', { status: 502 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    const slowReq = client4.getJson('/api/slow')
    await client4.getJson('/api/fast')
    assert.equal(client4.getActiveBase(), 'https://base-b.example')
    resolveSlowA(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    await slowReq
    assert.equal(client4.getActiveBase(), 'https://base-b.example')
  })

  it('aborts preloaded request when caller AbortSignal fires and discards unused preloads', async () => {
    let aborted = false
    const controller = new AbortController()
    mockWindow.__CFSM_PRELOAD__!['/api/config'] = {
      base: getActiveApiBase(),
      auth: '\n\n',
      createdAt: Date.now(),
      abort: () => {
        aborted = true
      },
      promise: new Promise(() => {
        /* pending */
      }),
    }

    const pending = fetchConfig({ signal: controller.signal })
    controller.abort(new Error('cancelled-by-test'))
    await assert.rejects(() => pending, /cancelled-by-test/)
    assert.equal(aborted, true)

    let discarded = false
    mockWindow.__CFSM_PRELOAD__!['/api/servers'] = {
      base: getActiveApiBase(),
      auth: '\n\n',
      createdAt: Date.now(),
      abort: () => {
        discarded = true
      },
      promise: Promise.resolve({ ok: true, data: {} }),
    }
    discardAllPreloads()
    assert.equal(discarded, true)
    assert.equal(Object.keys(mockWindow.__CFSM_PRELOAD__!).length, 0)
  })
})
