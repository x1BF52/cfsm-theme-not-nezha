export interface ParsedHashLocation {
  pathname: string
  search: string
}

/**
 * 解析 hash 字符串（如 ""、"#"、"#/"、"#/?group=JP"、"#/server/abc"）为规范化 pathname 与 search。
 */
export function parseHashUrl(rawHash: string): ParsedHashLocation {
  const withoutHash = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash
  if (!withoutHash) {
    return { pathname: '/', search: '' }
  }

  const qIndex = withoutHash.indexOf('?')
  const rawPath = qIndex === -1 ? withoutHash : withoutHash.slice(0, qIndex)
  const rawSearch = qIndex === -1 ? '' : withoutHash.slice(qIndex)

  const pathname = rawPath
    ? rawPath.startsWith('/')
      ? rawPath
      : `/${rawPath}`
    : '/'
  const search = rawSearch === '?' ? '' : rawSearch

  return { pathname, search }
}

/**
 * 将 pathname + search 格式化为带 `#` 前缀的 hash 字符串。
 */
export function formatHashHref(pathname: string, search: string = ''): string {
  const normalizedPath = pathname
    ? pathname.startsWith('/')
      ? pathname
      : `/${pathname}`
    : '/'
  const normalizedSearch =
    search && search !== '?'
      ? search.startsWith('?')
        ? search
        : `?${search}`
      : ''
  return `#${normalizedPath}${normalizedSearch}`
}

/**
 * 匹配 `/server/:id` 详情路由并安全解码节点 ID（容错畸形百分号编码）。
 */
export function matchServerDetailPath(pathname: string): string | null {
  const match = /^\/server\/([^/]+)\/?$/.exec(pathname)
  if (!match?.[1]) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return match[1]
  }
}
