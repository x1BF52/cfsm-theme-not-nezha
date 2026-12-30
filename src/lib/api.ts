import {
  normalizeConfig,
  normalizeHistoryPoints,
  normalizeServer,
  normalizeServersResponse,
} from './protocol.ts'
import type {
  ApiConfig,
  HistoryPoint,
  Server,
  ServersResponse,
} from './types.ts'

const DEFAULT_TIMEOUT_MS = 15_000
const PRELOAD_MAX_AGE_MS = 14_000
const MAX_AUTH_ROTATION_RETRIES = 3

export interface PreloadResult {
  ok: boolean
  data?: unknown
  status?: number
  timedOut?: boolean
  error?: unknown
}

export interface PreloadEntry {
  base: string
  auth: string
  createdAt: number
  settled?: boolean
  abort?: () => void
  promise: Promise<PreloadResult>
}

declare global {
  interface Window {
    __CFSM_PRELOAD__?: Record<string, PreloadEntry>
  }
}

// 与 CF-Server-Monitor 官方前端保持一致的鉴权与 Turnstile 凭证键名
const JWT_STORAGE_KEY = 'jwt_token'
const TURNSTILE_TOKEN_KEY = 'turnstile_token'
const TURNSTILE_VERIFIED_KEY = 'turnstile_verified'
const GATED_HINT_SESSION_KEY = 'cfsm-gated'

function readStorage(key: string): string {
  try {
    if (typeof localStorage === 'undefined') return ''
    return localStorage.getItem(key) || ''
  } catch {
    return ''
  }
}

function removeStorage(key: string) {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.removeItem(key)
  } catch {
    /* ignore */
  }
}

export function setGatedSessionHint(gated: boolean): void {
  try {
    if (typeof sessionStorage === 'undefined') return
    if (gated) {
      sessionStorage.setItem(GATED_HINT_SESSION_KEY, '1')
    } else {
      sessionStorage.removeItem(GATED_HINT_SESSION_KEY)
    }
  } catch {
    /* ignore */
  }
}

export function getStoredJwtToken(): string {
  return readStorage(JWT_STORAGE_KEY).trim()
}

export function clearStoredAuth(): void {
  removeStorage(JWT_STORAGE_KEY)
}

export function clearStoredTurnstile(): void {
  removeStorage(TURNSTILE_TOKEN_KEY)
  removeStorage(TURNSTILE_VERIFIED_KEY)
}

interface AuthSnapshot {
  jwt: string
  turnstileToken: string
  turnstileVerified: string
  signature: string
}

function getAuthSnapshot(): AuthSnapshot {
  const jwt = getStoredJwtToken()
  const turnstileToken = readStorage(TURNSTILE_TOKEN_KEY).trim()
  const turnstileVerified = readStorage(TURNSTILE_VERIFIED_KEY).trim()
  return {
    jwt,
    turnstileToken,
    turnstileVerified,
    signature: `${jwt}\n${turnstileToken}\n${turnstileVerified}`,
  }
}

function handleAuthFailureStatus(status: number, snap: AuthSnapshot): boolean {
  if (status === 401) {
    const curJwt = getStoredJwtToken()
    // 凭证已在请求途中被其他标签页轮换为新值：不清空新凭证，并通知外层用新凭证重试
    if (curJwt !== snap.jwt) {
      return curJwt.length > 0
    }
    if (snap.jwt) {
      clearStoredAuth()
    }
    return false
  }
  if (status === 403) {
    const curToken = readStorage(TURNSTILE_TOKEN_KEY).trim()
    const curVerified = readStorage(TURNSTILE_VERIFIED_KEY).trim()
    // 完整比对 Turnstile 凭证对：任一字段变化即视为已轮换，绝不误删新凭证
    if (curToken !== snap.turnstileToken || curVerified !== snap.turnstileVerified) {
      return curToken.length > 0 || curVerified.length > 0
    }
    if (snap.turnstileToken || snap.turnstileVerified) {
      clearStoredTurnstile()
    }
    return false
  }
  return false
}

function buildAuthHeaders(snap: AuthSnapshot): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (snap.jwt) {
    headers.Authorization = `Bearer ${snap.jwt}`
  }
  if (snap.turnstileToken) {
    headers['X-Turnstile-Token'] = snap.turnstileToken
  }
  if (snap.turnstileVerified) {
    headers['X-Turnstile-Verified'] = snap.turnstileVerified
  }
  return headers
}

// 同源部署时 API Base = 当前 origin；
// 跨域 / 静态托管时通过 <meta name="apiBase" content="https://..."> 指定（支持逗号分隔多地址故障切换）。
export function resolveApiBases(
  metaContent?: string,
  fallbackOrigin?: string
): string[] {
  const origin =
    fallbackOrigin ??
    (typeof window !== 'undefined'
      ? window.location.origin
      : 'http://127.0.0.1:8787')
  const meta =
    metaContent ??
    (typeof document !== 'undefined'
      ? document.querySelector('meta[name="apiBase"]')?.getAttribute('content') ||
        ''
      : '')
  const parsed = meta
    .split(',')
    .map((item) => item.trim().replace(/\/+$/, ''))
    .filter((item) => /^https?:\/\//i.test(item))

  return parsed.length > 0 ? parsed : [origin.replace(/\/+$/, '')]
}

export const API_BASES = resolveApiBases()

export function apiUrl(path: string, base: string = getActiveApiBase()): string {
  const normalized = path.startsWith('/') ? path : `/${path}`
  return `${base}${normalized}`
}

export function isCrossOriginApi(base: string = getActiveApiBase()): boolean {
  if (typeof window === 'undefined' || !base) return false
  try {
    return new URL(base).origin !== window.location.origin
  } catch {
    return false
  }
}

export function assetUrl(path: string, base: string = getActiveApiBase()): string {
  const normalized = path.startsWith('/') ? path : `/${path}`
  return isCrossOriginApi(base) ? `${base}${normalized}` : normalized
}

export function adminUrl(base: string = getActiveApiBase()): string {
  return isCrossOriginApi(base) ? `${base}/admin#/admin` : '/admin#/admin'
}

export function wsUrl(path: string, base: string = getActiveApiBase()): string {
  const url = new URL(apiUrl(path, base))
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const jwt = getStoredJwtToken()
  if (jwt && !url.searchParams.has('token')) {
    url.searchParams.set('token', jwt)
  }
  return url.toString()
}

export interface FetchOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export class HttpStatusError extends Error {
  status: number
  authRotated: boolean
  constructor(message: string, status: number, authRotated = false) {
    super(message)
    this.name = 'HttpStatusError'
    this.status = status
    this.authRotated = authRotated
  }
}

export class AuthRotationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AuthRotationError'
  }
}

export function isAuthError(err: unknown): boolean {
  return err instanceof HttpStatusError && err.status === 401
}

export function isForbiddenError(err: unknown): boolean {
  return err instanceof HttpStatusError && err.status === 403
}

function createAbortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason
  return new Error('Request aborted')
}

// 超时保护覆盖完整的 fetch + 响应体 JSON 读取阶段，防止慢响应体悬挂
async function fetchJsonWithTimeout<T>(
  url: string,
  path: string,
  authSnap: AuthSnapshot,
  options: FetchOptions = {}
): Promise<T> {
  const { signal, timeoutMs = DEFAULT_TIMEOUT_MS } = options
  if (signal?.aborted) {
    throw createAbortError(signal)
  }

  const controller = new AbortController()
  let timedOut = false
  const onAbort = () => controller.abort(signal?.reason)

  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true })
  }

  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`Request timeout after ${timeoutMs}ms`))
  }, timeoutMs)

  try {
    const res = await fetch(url, {
      headers: buildAuthHeaders(authSnap),
      cache: 'no-store',
      signal: controller.signal,
    })
    if (signal?.aborted) {
      throw createAbortError(signal)
    }
    if (!res.ok) {
      const authRotated = handleAuthFailureStatus(res.status, authSnap)
      throw new HttpStatusError(
        `GET ${path} failed: ${res.status}`,
        res.status,
        authRotated
      )
    }
    const data = (await res.json()) as T
    if (signal?.aborted) {
      throw createAbortError(signal)
    }
    return data
  } catch (err) {
    if (signal?.aborted) {
      throw createAbortError(signal)
    }
    if (timedOut) {
      throw new Error(`Request timeout after ${timeoutMs}ms`)
    }
    throw err
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

export function discardAllPreloads(): void {
  if (typeof window === 'undefined' || !window.__CFSM_PRELOAD__) return
  const store = window.__CFSM_PRELOAD__
  for (const key of Object.keys(store)) {
    store[key]?.abort?.()
    delete store[key]
  }
}

async function consumePreload<T>(
  path: string,
  base: string,
  authSnap: AuthSnapshot,
  options: FetchOptions = {}
): Promise<{ hit: true; data: T } | { hit: false }> {
  if (typeof window === 'undefined' || !window.__CFSM_PRELOAD__) {
    return { hit: false }
  }
  const store = window.__CFSM_PRELOAD__
  const entry = store[path]
  if (!entry) return { hit: false }

  // base 不匹配时不删除，避免误杀其他候选 base 的有效预取
  if (entry.base !== base) {
    return { hit: false }
  }

  // 一次性消费：避免后续重试或刷新复用到旧快照
  delete store[path]

  const isFresh =
    typeof entry.createdAt === 'number' &&
    Date.now() - entry.createdAt <= PRELOAD_MAX_AGE_MS
  if (!isFresh || entry.auth !== authSnap.signature) {
    entry.abort?.()
    return { hit: false }
  }

  const { signal, timeoutMs = DEFAULT_TIMEOUT_MS } = options
  if (signal?.aborted) {
    entry.abort?.()
    throw createAbortError(signal)
  }

  const wasAlreadySettled = Boolean(entry.settled)

  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined

  const racePromises: Promise<PreloadResult>[] = [entry.promise]

  if (signal) {
    racePromises.push(
      new Promise<never>((_, reject) => {
        onAbort = () => {
          entry.abort?.()
          reject(createAbortError(signal))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      })
    )
  }

  if (timeoutMs > 0) {
    racePromises.push(
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          entry.abort?.()
          reject(new Error(`Request timeout after ${timeoutMs}ms`))
        }, timeoutMs)
      })
    )
  }

  let result: PreloadResult
  try {
    result = await Promise.race(racePromises)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort)
    }
  }

  // 即使已完成的预取与紧随其后的 abort 竞争，也绝不产生清理凭证等副作用
  if (signal?.aborted) {
    throw createAbortError(signal)
  }

  if (result.ok) {
    return { hit: true, data: result.data as T }
  }

  if (typeof result.status === 'number') {
    const authRotated = handleAuthFailureStatus(result.status, authSnap)
    throw new HttpStatusError(
      `GET ${path} failed: ${result.status}`,
      result.status,
      authRotated
    )
  }

  // 若预取在消费前就已超时或瞬时失败，降级为普通 fetch 重试而非直接判死
  if (result.timedOut) {
    if (wasAlreadySettled) return { hit: false }
    throw new Error(`Request timeout after ${timeoutMs}ms`)
  }

  if (wasAlreadySettled) {
    return { hit: false }
  }

  // 确保不把底层 AbortError 当作主动取消透传出去
  if (result.error instanceof Error && result.error.name !== 'AbortError') {
    throw result.error
  }
  throw new Error(
    result.error instanceof Error
      ? result.error.message || `GET ${path} failed`
      : String(result.error ?? `GET ${path} failed`)
  )
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidBooleanFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return true
  if (value === 0 || value === 1) return true
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    return (
      normalized === 'true' ||
      normalized === 'false' ||
      normalized === '0' ||
      normalized === '1'
    )
  }
  return false
}

export function isValidConfigPayload(data: unknown): boolean {
  if (!isPlainObject(data)) return false
  // 拒绝携带显式错误信息的错误对象（即使伴随 version 等字段）
  if ('error' in data && data.error != null && data.error !== false && data.error !== '') {
    return false
  }
  const boolFields = [
    'is_public',
    'authorization',
    'turnstile_enabled',
    'verified',
  ] as const
  for (const field of boolFields) {
    if (field in data && !isValidBooleanFlag(data[field])) {
      return false
    }
  }
  if ('version' in data && typeof data.version !== 'string') {
    return false
  }
  if ('site_title' in data && typeof data.site_title !== 'string') {
    return false
  }
  return (
    'is_public' in data ||
    'authorization' in data ||
    'turnstile_enabled' in data ||
    (typeof data.version === 'string' && data.version.trim().length > 0) ||
    (typeof data.site_title === 'string' && data.site_title.trim().length > 0)
  )
}

export function isValidServersPayload(data: unknown): boolean {
  return isPlainObject(data) && Array.isArray(data.servers)
}

export function isValidServerPayload(data: unknown, expectedId: string): boolean {
  return isPlainObject(data) && String(data.id ?? '') === expectedId
}

export function createJsonClient(bases: string[]) {
  let activeBase = bases[0] ?? ''
  let activeBaseEpoch = 0

  async function requestOnBase<T>(
    path: string,
    base: string,
    options: FetchOptions
  ): Promise<T> {
    let allowPreload = true
    for (let attempt = 0; attempt <= MAX_AUTH_ROTATION_RETRIES; attempt += 1) {
      const authSnap = getAuthSnapshot()
      try {
        let data: T
        if (allowPreload) {
          allowPreload = false
          const preloaded = await consumePreload<T>(path, base, authSnap, options)
          data = preloaded.hit
            ? preloaded.data
            : await fetchJsonWithTimeout<T>(
                apiUrl(path, base),
                path,
                authSnap,
                options
              )
        } else {
          data = await fetchJsonWithTimeout<T>(
            apiUrl(path, base),
            path,
            authSnap,
            options
          )
        }

        // 凭证在请求飞行期间发生轮换（A → B → C）：丢弃旧响应并用新凭证重拉；达上限则拒绝提交过期数据
        if (getAuthSnapshot().signature !== authSnap.signature) {
          if (attempt < MAX_AUTH_ROTATION_RETRIES) {
            continue
          }
          throw new AuthRotationError(
            `Authentication changed during GET ${path}`
          )
        }
        return data
      } catch (err) {
        if (options.signal?.aborted) {
          throw err
        }
        // 仅当旧凭证被其他标签页轮换为新凭证时才用新凭证重试；达上限则抛专用错误，绝不误触发新会话门禁
        if (err instanceof HttpStatusError && err.authRotated) {
          if (attempt < MAX_AUTH_ROTATION_RETRIES) {
            continue
          }
          throw new AuthRotationError(
            `Authentication changed during GET ${path}`
          )
        }
        throw err
      }
    }
    throw new AuthRotationError(`GET ${path} failed after auth rotation retries`)
  }

  async function getJson<T>(
    path: string,
    options: FetchOptions = {},
    validate?: (data: unknown) => boolean
  ): Promise<T> {
    const startEpoch = activeBaseEpoch
    const candidates = [
      activeBase,
      ...bases.filter((base) => base !== activeBase),
    ].filter(Boolean)

    let lastError: Error | null = null
    for (const base of candidates) {
      try {
        const data = await requestOnBase<T>(path, base, options)
        if (validate && !validate(data)) {
          throw new Error(`Invalid response payload for GET ${path}`)
        }

        // 防止旧 epoch 的慢请求在已切换故障源后把 activeBase 回写为旧地址
        if (base !== activeBase && startEpoch === activeBaseEpoch) {
          activeBase = base
          activeBaseEpoch += 1
        }
        return data
      } catch (err) {
        if (options.signal?.aborted) {
          throw err
        }
        if (err instanceof AuthRotationError) {
          throw err
        }
        if (err instanceof HttpStatusError && err.status >= 400 && err.status < 500) {
          throw err
        }
        lastError = err instanceof Error ? err : new Error(String(err))
      }
    }

    throw lastError ?? new Error(`GET ${path} failed`)
  }

  return {
    getJson,
    getActiveBase: () => activeBase,
  }
}

const defaultClient = createJsonClient(API_BASES)

export function getActiveApiBase(): string {
  return defaultClient.getActiveBase()
}

export const fetchConfig = async (options?: FetchOptions) =>
  normalizeConfig(
    await defaultClient.getJson<ApiConfig>(
      '/api/config',
      options,
      isValidConfigPayload
    )
  )

export const fetchServers = async (options?: FetchOptions) =>
  normalizeServersResponse(
    await defaultClient.getJson<ServersResponse>(
      '/api/servers',
      options,
      isValidServersPayload
    )
  )

export const fetchServer = async (id: string, options?: FetchOptions) =>
  normalizeServer(
    await defaultClient.getJson<Server>(
      `/api/server?id=${encodeURIComponent(id)}`,
      options,
      (d) => isValidServerPayload(d, id)
    )
  )

export const fetchHistory = async (
  id: string,
  hours: number,
  options?: FetchOptions
) =>
  normalizeHistoryPoints(
    await defaultClient.getJson<HistoryPoint[]>(
      `/api/history/all?id=${encodeURIComponent(id)}&hours=${hours}`,
      options,
      (d) => Array.isArray(d)
    )
  )
