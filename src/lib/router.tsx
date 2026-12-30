import * as React from 'react'

import {
  formatHashHref,
  matchServerDetailPath,
  parseHashUrl,
} from '@/lib/router-utils'

export { formatHashHref, matchServerDetailPath, parseHashUrl }

export type NavigationType = 'POP' | 'PUSH' | 'REPLACE'

export interface RouterLocation {
  pathname: string
  search: string
  state: unknown
}

export interface NavigateOptions {
  replace?: boolean
  state?: unknown
}

export type NavigateFunction = {
  (to: string, options?: NavigateOptions): void
  (delta: number): void
}

export type SetSearchParams = (
  next: URLSearchParams | ((prev: URLSearchParams) => URLSearchParams),
  options?: { replace?: boolean }
) => void

interface RouterHistoryState {
  __cfsmRouter?: true
  state?: unknown
  idx?: number
}

interface RouterSnapshot {
  location: RouterLocation
  navType: NavigationType
}

interface RouterContextValue {
  location: RouterLocation
  navType: NavigationType
  navigate: NavigateFunction
  updateSearchParams: SetSearchParams
}

const RouterContext = React.createContext<RouterContextValue | null>(null)

function readRouterState(rawState: unknown): unknown {
  if (
    rawState &&
    typeof rawState === 'object' &&
    '__cfsmRouter' in rawState &&
    (rawState as RouterHistoryState).__cfsmRouter === true
  ) {
    return (rawState as RouterHistoryState).state ?? null
  }
  return null
}

function readRouterIdx(rawState: unknown): number {
  if (
    rawState &&
    typeof rawState === 'object' &&
    '__cfsmRouter' in rawState &&
    typeof (rawState as RouterHistoryState).idx === 'number'
  ) {
    return (rawState as RouterHistoryState).idx as number
  }
  return 0
}

function readWindowLocation(): RouterLocation {
  if (typeof window === 'undefined') {
    return { pathname: '/', search: '', state: null }
  }
  const { pathname, search } = parseHashUrl(window.location.hash)
  return {
    pathname,
    search,
    state: readRouterState(window.history.state),
  }
}

export function HashRouter({ children }: { children: React.ReactNode }) {
  const [snapshot, setSnapshot] = React.useState<RouterSnapshot>(() => ({
    location: readWindowLocation(),
    navType: 'POP',
  }))

  const locationRef = React.useRef(snapshot.location)

  React.useEffect(() => {
    locationRef.current = snapshot.location
  }, [snapshot.location])

  React.useEffect(() => {
    const syncFromWindow = () => {
      const next = readWindowLocation()
      const prev = locationRef.current
      if (
        next.pathname === prev.pathname &&
        next.search === prev.search &&
        Object.is(next.state, prev.state)
      ) {
        return
      }
      locationRef.current = next
      setSnapshot({ location: next, navType: 'POP' })
    }

    window.addEventListener('popstate', syncFromWindow)
    window.addEventListener('hashchange', syncFromWindow)
    return () => {
      window.removeEventListener('popstate', syncFromWindow)
      window.removeEventListener('hashchange', syncFromWindow)
    }
  }, [])

  const navigate = React.useCallback<NavigateFunction>(
    (to: string | number, options?: NavigateOptions) => {
      if (typeof to === 'number') {
        window.history.go(to)
        return
      }

      const { pathname, search } = parseHashUrl(to)
      const replace = Boolean(options?.replace)
      const nextState = options?.state ?? null
      const href = formatHashHref(pathname, search)
      const curIdx = readRouterIdx(window.history.state)
      const historyPayload: RouterHistoryState = {
        __cfsmRouter: true,
        state: nextState,
        idx: replace ? curIdx : curIdx + 1,
      }

      if (replace) {
        window.history.replaceState(historyPayload, '', href)
      } else {
        window.history.pushState(historyPayload, '', href)
      }

      const nextLocation: RouterLocation = {
        pathname,
        search,
        state: nextState,
      }
      locationRef.current = nextLocation
      setSnapshot({
        location: nextLocation,
        navType: replace ? 'REPLACE' : 'PUSH',
      })
    },
    []
  )

  // 集中读取 Router 单一真源 locationRef，避免跨组件或同 tick 并发改查询参数互相覆盖
  const updateSearchParams = React.useCallback<SetSearchParams>(
    (next, options) => {
      const current = locationRef.current
      const prevParams = new URLSearchParams(current.search)
      const resolved =
        typeof next === 'function' ? next(prevParams) : new URLSearchParams(next)
      const query = resolved.toString()
      const nextSearch = query ? `?${query}` : ''
      if (nextSearch === current.search) return
      navigate(`${current.pathname}${nextSearch}`, {
        replace: options?.replace ?? false,
        state: current.state,
      })
    },
    [navigate]
  )

  const value = React.useMemo<RouterContextValue>(
    () => ({
      location: snapshot.location,
      navType: snapshot.navType,
      navigate,
      updateSearchParams,
    }),
    [snapshot.location, snapshot.navType, navigate, updateSearchParams]
  )

  return (
    <RouterContext.Provider value={value}>{children}</RouterContext.Provider>
  )
}

function useRouterContext(): RouterContextValue {
  const ctx = React.useContext(RouterContext)
  if (!ctx) {
    throw new Error('Router hooks must be used within <HashRouter>')
  }
  return ctx
}

export function useLocation(): RouterLocation {
  return useRouterContext().location
}

export function useNavigationType(): NavigationType {
  return useRouterContext().navType
}

export function useNavigate(): NavigateFunction {
  return useRouterContext().navigate
}

export function useSearchParams(): [URLSearchParams, SetSearchParams] {
  const { location, updateSearchParams } = useRouterContext()

  const searchParams = React.useMemo(
    () => new URLSearchParams(location.search),
    [location.search]
  )

  return [searchParams, updateSearchParams]
}

export interface LinkProps
  extends Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  to: string
  replace?: boolean
  state?: unknown
}

export function Link({
  to,
  replace,
  state,
  onClick,
  target,
  ...rest
}: LinkProps) {
  const navigate = useNavigate()
  const { pathname, search } = parseHashUrl(to)
  const href = formatHashHref(pathname, search)

  const handleClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e)
    if (
      e.defaultPrevented ||
      e.button !== 0 ||
      e.metaKey ||
      e.altKey ||
      e.ctrlKey ||
      e.shiftKey ||
      (target && target !== '_self')
    ) {
      return
    }
    e.preventDefault()
    navigate(to, { replace, state })
  }

  return <a href={href} target={target} onClick={handleClick} {...rest} />
}
