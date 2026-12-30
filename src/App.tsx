import { lazy, Suspense, useEffect, useRef } from 'react'

import { DetailSkeleton } from '@/components/detail-skeleton'
import { ErrorBoundary } from '@/components/error-boundary'
import { AppProvider, useApp } from '@/hooks/use-app'
import {
  HashRouter,
  matchServerDetailPath,
  useLocation,
  useNavigate,
  useNavigationType,
} from '@/lib/router'
import { Dashboard } from '@/pages/dashboard'

const ServerDetail = lazy(() =>
  import('@/pages/server-detail').then((m) => ({ default: m.ServerDetail }))
)

function ScrollManager() {
  const { pathname } = useLocation()
  const navType = useNavigationType()
  const positions = useRef<Record<string, number>>({})
  const prevPathnameRef = useRef<string | null>(null)

  // 记录每个路由的滚动位置（不在 cleanup 中读取，避免路由切换后拿到被新页高度 clamp 的值）
  useEffect(() => {
    const onScroll = () => {
      positions.current[pathname] = window.scrollY
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      window.removeEventListener('scroll', onScroll)
    }
  }, [pathname])

  useEffect(() => {
    const prevPathname = prevPathnameRef.current
    prevPathnameRef.current = pathname
    // 同路由仅更新查询参数（如筛选/排序 replace）时不强制滚回顶部
    if (prevPathname === pathname) return

    if (navType === 'POP') {
      // 返回：恢复位置（列表数据异步渲染，重试几次直到高度足够；用户主动滚动时立即让出控制权）
      const target = positions.current[pathname] ?? 0
      if (target <= 0) {
        window.scrollTo(0, 0)
        return
      }
      let attempts = 0
      let cancelled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const stop = () => {
        cancelled = true
        if (timer) clearTimeout(timer)
      }
      const restore = () => {
        if (cancelled) return
        window.scrollTo(0, target)
        attempts += 1
        if (attempts < 10 && Math.abs(window.scrollY - target) > 4) {
          timer = setTimeout(restore, 60)
        }
      }
      const onKeyScroll = (e: KeyboardEvent) => {
        if (
          e.key === 'ArrowDown' ||
          e.key === 'ArrowUp' ||
          e.key === 'PageDown' ||
          e.key === 'PageUp' ||
          e.key === 'Home' ||
          e.key === 'End' ||
          e.key === ' '
        ) {
          stop()
        }
      }
      window.addEventListener('wheel', stop, { passive: true, once: true })
      window.addEventListener('touchstart', stop, { passive: true, once: true })
      window.addEventListener('keydown', onKeyScroll)
      restore()
      return () => {
        stop()
        window.removeEventListener('wheel', stop)
        window.removeEventListener('touchstart', stop)
        window.removeEventListener('keydown', onKeyScroll)
      }
    }
    // 前进：新页面从顶部开始
    window.scrollTo(0, 0)
  }, [pathname, navType])

  return null
}

function AppRoutes() {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const { sessionEpoch } = useApp()
  const serverId = matchServerDetailPath(pathname)
  const isKnownRoute = pathname === '/' || serverId !== null

  useEffect(() => {
    if (!isKnownRoute) {
      navigate('/', { replace: true })
    }
  }, [isKnownRoute, navigate])

  if (!isKnownRoute) {
    return null
  }

  if (serverId !== null) {
    return (
      <Suspense fallback={<DetailSkeleton />}>
        <ServerDetail key={`${sessionEpoch}:${serverId}`} id={serverId} />
      </Suspense>
    )
  }

  return <Dashboard key={sessionEpoch} />
}

export default function App() {
  return (
    <ErrorBoundary>
      <AppProvider>
        <HashRouter>
          <ScrollManager />
          <div className="min-h-svh">
            <AppRoutes />
          </div>
        </HashRouter>
      </AppProvider>
    </ErrorBoundary>
  )
}
