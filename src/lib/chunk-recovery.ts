// 动态 Chunk 加载失败自动恢复：
// 主题升级发版后，老页面点进懒加载详情页/表格/图表时可能命中已失效的旧 hash，
// 通过 sessionStorage「10 秒冷却 + 每会话最多 2 次」双保险自动刷新以拉取新版索引，
// 若 CDN/缓存持续异常则停止自动刷新并交由 ErrorBoundary 手动兜底，彻底杜绝无限刷新循环。

export const CHUNK_RELOAD_STORAGE_KEY = 'cfsm-chunk-reload-at'
export const CHUNK_RELOAD_COOLDOWN_MS = 10_000
export const MAX_CHUNK_RELOAD_ATTEMPTS = 2

const CHUNK_ERROR_RE =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|Loading (?:CSS )?chunk .* failed|ChunkLoadError/i

export function isChunkLoadError(err: unknown): boolean {
  if (!err) return false
  if (typeof err === 'string') return CHUNK_ERROR_RE.test(err)
  if (err instanceof Error) {
    return (
      CHUNK_ERROR_RE.test(err.name) || CHUNK_ERROR_RE.test(err.message)
    )
  }
  if (typeof err === 'object') {
    const rec = err as Record<string, unknown>
    const msg = typeof rec.message === 'string' ? rec.message : ''
    const name = typeof rec.name === 'string' ? rec.name : ''
    return CHUNK_ERROR_RE.test(name) || CHUNK_ERROR_RE.test(msg)
  }
  return false
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function parseReloadState(raw: string | null): { ts: number; count: number } {
  if (!raw) return { ts: Number.NaN, count: 0 }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') {
      const rec = parsed as Record<string, unknown>
      const ts = typeof rec.ts === 'number' ? rec.ts : Number(rec.ts)
      const count =
        typeof rec.count === 'number' && Number.isInteger(rec.count)
          ? Math.max(0, rec.count)
          : 0
      return { ts, count }
    }
  } catch {
    /* fall back to legacy numeric timestamp */
  }
  const legacyTs = Number(raw)
  return Number.isFinite(legacyTs)
    ? { ts: legacyTs, count: 1 }
    : { ts: Number.NaN, count: 0 }
}

// 同时满足「超过 10s 冷却」且「本会话累计次数 < MAX_CHUNK_RELOAD_ATTEMPTS」才允许自动刷新；
// 存储不可用或超限时返回 false，严格避免死循环刷新。
export function claimChunkReloadSlot(
  storage: StorageLike | null | undefined,
  now = Date.now()
): boolean {
  if (!storage || !Number.isFinite(now)) return false
  try {
    const state = parseReloadState(storage.getItem(CHUNK_RELOAD_STORAGE_KEY))
    if (state.count >= MAX_CHUNK_RELOAD_ATTEMPTS) {
      return false
    }
    if (
      Number.isFinite(state.ts) &&
      now >= state.ts &&
      now - state.ts < CHUNK_RELOAD_COOLDOWN_MS
    ) {
      return false
    }
    storage.setItem(
      CHUNK_RELOAD_STORAGE_KEY,
      JSON.stringify({ ts: now, count: state.count + 1 })
    )
    return true
  } catch {
    return false
  }
}

export function tryRecoverChunkLoad(): boolean {
  if (typeof window === 'undefined') return false
  let storage: StorageLike | null = null
  try {
    storage = window.sessionStorage
  } catch {
    return false
  }
  if (!claimChunkReloadSlot(storage)) return false
  try {
    window.location.reload()
    return true
  } catch {
    return false
  }
}

// 注册 Vite 内置的动态模块预加载失败事件监听，早于组件渲染阶段拦截失效 chunk
export function installChunkRecovery(): () => void {
  if (typeof window === 'undefined') return () => {}
  const onPreloadError = (ev: Event) => {
    if (tryRecoverChunkLoad()) {
      ev.preventDefault()
    }
  }
  window.addEventListener('vite:preloadError', onPreloadError)
  return () => {
    window.removeEventListener('vite:preloadError', onPreloadError)
  }
}
