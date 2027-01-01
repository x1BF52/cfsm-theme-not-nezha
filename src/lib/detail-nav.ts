// 详情页上一台/下一台轻量导航列表：
// 首页按当前筛选/排序顺序写入，详情页读取以支持顶栏 < > 与键盘 ← / → 巡检，
// 退出登录或进入门禁态时立即清空，避免跨会话泄漏私有节点名称。

export interface DetailNavItem {
  id: string
  name: string
}

export interface DetailNeighbors {
  prev: DetailNavItem | null
  next: DetailNavItem | null
  index: number
  total: number
}

export const DETAIL_NAV_STORAGE_KEY = 'cfsm-detail-nav'
const MAX_NAV_ITEMS = 500

let memoryList: DetailNavItem[] = []
let lastSavedJson = ''

function sanitizeNavList(raw: unknown): DetailNavItem[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: DetailNavItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name =
      typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : id
    out.push({ id, name })
    if (out.length >= MAX_NAV_ITEMS) break
  }
  return out
}

export function saveDetailNavList(items: readonly DetailNavItem[]): void {
  const clean = sanitizeNavList(items)
  const serialized = JSON.stringify(clean)
  if (serialized === lastSavedJson) return
  memoryList = clean
  lastSavedJson = serialized
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(DETAIL_NAV_STORAGE_KEY, serialized)
    }
  } catch {
    /* ignore storage quota / privacy restrictions */
  }
}

export function loadDetailNavList(): DetailNavItem[] {
  if (memoryList.length > 0) return memoryList
  try {
    if (typeof sessionStorage === 'undefined') return []
    const raw = sessionStorage.getItem(DETAIL_NAV_STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    memoryList = sanitizeNavList(parsed)
    lastSavedJson = JSON.stringify(memoryList)
    return memoryList
  } catch {
    return []
  }
}

export function clearDetailNavList(): void {
  memoryList = []
  lastSavedJson = ''
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(DETAIL_NAV_STORAGE_KEY)
    }
  } catch {
    /* ignore */
  }
}

export function resolveDetailNeighbors(
  currentId: string,
  list: readonly DetailNavItem[]
): DetailNeighbors | null {
  if (!currentId || list.length < 2) return null
  const index = list.findIndex((item) => item.id === currentId)
  if (index === -1) return null
  return {
    prev: index > 0 ? (list[index - 1] ?? null) : null,
    next: index < list.length - 1 ? (list[index + 1] ?? null) : null,
    index,
    total: list.length,
  }
}

// 避免劫持输入框、TabList 方向键或菜单键盘导航
export function shouldIgnoreDetailShortcut(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as {
    tagName?: string
    isContentEditable?: boolean
    closest?: (selector: string) => unknown
  }
  const tag = (el.tagName || '').toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (el.isContentEditable) return true
  if (typeof el.closest === 'function') {
    if (
      el.closest(
        'input,textarea,select,[contenteditable="true"],[role="tablist"],[role="menu"],[role="listbox"],[role="dialog"]'
      )
    ) {
      return true
    }
  }
  return false
}
