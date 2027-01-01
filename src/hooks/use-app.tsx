import * as React from 'react'

import {
  discardAllPreloads,
  fetchConfig,
  fetchServers,
  isAuthError,
  isForbiddenError,
  setGatedSessionHint,
} from '@/lib/api'
import { clearDetailNavList } from '@/lib/detail-nav'
import {
  DEFAULT_EXCHANGE_RATES,
  getDailyExchangeRates,
  type ExchangeRates,
} from '@/lib/finance'
import {
  initPreferences,
  prefsFromThemeOptions,
  savePreferences,
  type Preferences,
} from '@/lib/preferences'
import { resolveAccessState, type AccessState } from '@/lib/protocol'
import type { NetNames } from '@/lib/three-net'
import type { ApiConfig, SysConfig } from '@/lib/types'
import {
  resolveVisibilityPolicy,
  type VisibilityPolicy,
} from '@/lib/visibility'

export type { NetNames }

interface AppContextValue {
  config: ApiConfig | null
  configLoading: boolean
  configError: string | null
  retryConfig: () => void
  sessionEpoch: number
  accessState: AccessState
  markAuthRequired: () => void
  markVerificationRequired: () => void
  sysConfig: SysConfig | undefined
  setSysConfig: (next: SysConfig | undefined) => void
  ensureSysConfig: () => void
  visibility: VisibilityPolicy
  netNames: NetNames
  prefs: Preferences
  rates: ExchangeRates
  setPref: <K extends keyof Preferences>(key: K, value: Preferences[K]) => void
}

const AppContext = React.createContext<AppContextValue | null>(null)

function syncThemeColor(dark: boolean) {
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (!meta) {
    meta = document.createElement('meta')
    meta.name = 'theme-color'
    document.head.appendChild(meta)
  }
  meta.content = dark ? '#141414' : '#ffffff'
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [initialPrefs] = React.useState(() => initPreferences())
  const [config, setConfig] = React.useState<ApiConfig | null>(null)
  const [configLoading, setConfigLoading] = React.useState(true)
  const [configError, setConfigError] = React.useState<string | null>(null)
  const [configRetryTick, setConfigRetryTick] = React.useState(0)
  const [sessionEpoch, setSessionEpoch] = React.useState(0)
  const sessionEpochRef = React.useRef(0)
  const [accessOverride, setAccessOverride] = React.useState<
    'login-required' | 'verification-required' | null
  >(null)
  const [sysConfig, setSysConfig] = React.useState<SysConfig | undefined>()
  const sysConfigRef = React.useRef<SysConfig | undefined>(undefined)
  const sysConfigPromiseRef = React.useRef<Promise<void> | null>(null)
  const sysConfigAbortRef = React.useRef<AbortController | null>(null)
  const [prefs, setPrefs] = React.useState<Preferences>(initialPrefs.prefs)
  const [rates, setRates] = React.useState<ExchangeRates>(DEFAULT_EXCHANGE_RATES)
  const hydratedRef = React.useRef(initialPrefs.hasStored)
  const lastGateRef = React.useRef<'login-required' | 'verification-required' | null>(
    null
  )

  const accessState: AccessState =
    accessOverride ?? resolveAccessState(config, configLoading)

  // 递增会话版本并清理旧会话数据/飞行中请求，借 React key 彻底隔离敏感页面状态
  const resetSession = React.useCallback(() => {
    sessionEpochRef.current += 1
    setSessionEpoch(sessionEpochRef.current)
    clearDetailNavList()
    sysConfigAbortRef.current?.abort()
    sysConfigAbortRef.current = null
    sysConfigPromiseRef.current = null
    sysConfigRef.current = undefined
    setSysConfig(undefined)
    setConfig(null)
  }, [])

  // 若站点处于登录/验证门禁，立即中止并丢弃未消费的首屏并发预取（如 /api/servers）
  React.useEffect(() => {
    if (
      accessState === 'login-required' ||
      accessState === 'verification-required'
    ) {
      lastGateRef.current = accessState
      clearDetailNavList()
      discardAllPreloads()
    }
  }, [accessState])

  React.useEffect(() => {
    return () => {
      sysConfigAbortRef.current?.abort()
    }
  }, [])

  const markAuthRequired = React.useCallback(() => {
    lastGateRef.current = 'login-required'
    setGatedSessionHint(true)
    resetSession()
    setAccessOverride('login-required')
  }, [resetSession])

  const markVerificationRequired = React.useCallback(() => {
    lastGateRef.current = 'verification-required'
    setGatedSessionHint(true)
    resetSession()
    setAccessOverride('verification-required')
  }, [resetSession])

  const updateSysConfig = React.useCallback((next: SysConfig | undefined) => {
    sysConfigRef.current = next
    setSysConfig(next)
  }, [])

  // 直接访问/刷新详情页时不会挂载 Dashboard，按需拉取一次 sysConfig 保持全局隐藏策略一致
  const ensureSysConfig = React.useCallback(() => {
    if (accessState !== 'ready') return
    if (sysConfigRef.current !== undefined || sysConfigPromiseRef.current) return
    const epoch = sessionEpochRef.current
    const controller = new AbortController()
    sysConfigAbortRef.current = controller
    const p = fetchServers({ signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted || epoch !== sessionEpochRef.current) {
          return
        }
        if (data.sysConfig !== undefined) {
          sysConfigRef.current = data.sysConfig
          setSysConfig(data.sysConfig)
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || epoch !== sessionEpochRef.current) {
          return
        }
        if (isAuthError(err)) {
          markAuthRequired()
        } else if (isForbiddenError(err)) {
          markVerificationRequired()
        }
      })
      .finally(() => {
        if (sysConfigPromiseRef.current === p) {
          sysConfigPromiseRef.current = null
        }
        if (sysConfigAbortRef.current === controller) {
          sysConfigAbortRef.current = null
        }
      })
    sysConfigPromiseRef.current = p
  }, [accessState, markAuthRequired, markVerificationRequired])

  const retryConfig = React.useCallback(() => {
    // 门禁重检期间递增会话版本并清空旧授权配置与 sysConfig，强制先进入 checking 状态
    resetSession()
    setAccessOverride(null)
    setConfigLoading(true)
    setConfigRetryTick((n) => n + 1)
  }, [resetSession])

  React.useEffect(() => {
    const controller = new AbortController()
    fetchConfig({ signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) {
          const isGated =
            data.is_public === false || data.turnstile_enabled === true
          setGatedSessionHint(isGated)
          const nextAccess = resolveAccessState(data, false)
          if (nextAccess === 'ready') {
            lastGateRef.current = null
          }
          setConfig(data)
          setConfigError(null)
          setAccessOverride(null)
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          if (isAuthError(err)) {
            markAuthRequired()
          } else if (isForbiddenError(err)) {
            markVerificationRequired()
          } else {
            // 若此前处于鉴权门禁，重检网络失败时维持门禁，绝不降级放行旧数据
            if (lastGateRef.current) {
              setAccessOverride(lastGateRef.current)
            }
            setConfigError(err instanceof Error ? err.message : String(err))
          }
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setConfigLoading(false)
        }
      })
    return () => controller.abort()
  }, [configRetryTick, markAuthRequired, markVerificationRequired])

  React.useEffect(() => {
    let cancelled = false
    getDailyExchangeRates()
      .then(({ rates: next }) => {
        if (!cancelled) setRates(next)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  // 无本地偏好时，采用站点默认（theme_options / display_mode / preferred_theme）
  React.useEffect(() => {
    if (!config || hydratedRef.current) return
    hydratedRef.current = true
    const fromTheme = prefsFromThemeOptions(config.theme_options || {})
    setPrefs((prev) => {
      const next: Preferences = { ...prev, ...fromTheme }
      if (config.preferred_theme === 'dark' || config.preferred_theme === 'light') {
        next.mode = config.preferred_theme
      }
      if (config.display_mode === 'table' || config.display_mode === 'ring') {
        next.view = config.display_mode
      }
      return next
    })
  }, [config])

  const setPref = React.useCallback(
    <K extends keyof Preferences>(key: K, value: Preferences[K]) => {
      setPrefs((prev) => {
        const next = { ...prev, [key]: value }
        savePreferences(next)
        return next
      })
    },
    []
  )

  // 同步站点标题与语言
  React.useEffect(() => {
    if (config?.site_title) {
      document.title = config.site_title
    }
    if (config?.default_language && config.default_language !== 'auto') {
      document.documentElement.lang = config.default_language
    }
  }, [config?.site_title, config?.default_language])

  // 应用主题、主色、表面模式到 DOM
  React.useEffect(() => {
    const root = document.documentElement
    const dark =
      prefs.mode === 'dark' ||
      (prefs.mode === 'system' &&
        window.matchMedia('(prefers-color-scheme: dark)').matches)
    root.classList.toggle('dark', dark)
    syncThemeColor(dark)

    if (prefs.accent && prefs.accent !== 'default') {
      root.dataset.accent = prefs.accent
    } else {
      delete root.dataset.accent
    }

    if (prefs.surface && prefs.surface !== 'solid') {
      root.dataset.surface = prefs.surface
    } else {
      delete root.dataset.surface
    }
  }, [prefs.mode, prefs.accent, prefs.surface])

  // 跟随系统模式（兼容旧版 Safari MediaQueryList.addListener）
  React.useEffect(() => {
    if (prefs.mode !== 'system') return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      document.documentElement.classList.toggle('dark', mq.matches)
      syncThemeColor(mq.matches)
    }
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', apply)
      return () => mq.removeEventListener('change', apply)
    }
    mq.addListener(apply)
    return () => mq.removeListener(apply)
  }, [prefs.mode])

  const visibility = React.useMemo(
    () => resolveVisibilityPolicy(sysConfig),
    [sysConfig]
  )

  const netNames = React.useMemo<NetNames>(
    () => ({
      ct: config?.custom_ct_name || sysConfig?.custom_ct_name || '电信',
      cu: config?.custom_cu_name || sysConfig?.custom_cu_name || '联通',
      cm: config?.custom_cm_name || sysConfig?.custom_cm_name || '移动',
      bd: config?.custom_bd_name || sysConfig?.custom_bd_name || 'BGP',
      node_1: config?.node_1_name || sysConfig?.node_1_name || 'Node 1',
      node_2: config?.node_2_name || sysConfig?.node_2_name || 'Node 2',
      node_3: config?.node_3_name || sysConfig?.node_3_name || 'Node 3',
      node_4: config?.node_4_name || sysConfig?.node_4_name || 'Node 4',
    }),
    [
      config?.custom_ct_name,
      config?.custom_cu_name,
      config?.custom_cm_name,
      config?.custom_bd_name,
      config?.node_1_name,
      config?.node_2_name,
      config?.node_3_name,
      config?.node_4_name,
      sysConfig?.custom_ct_name,
      sysConfig?.custom_cu_name,
      sysConfig?.custom_cm_name,
      sysConfig?.custom_bd_name,
      sysConfig?.node_1_name,
      sysConfig?.node_2_name,
      sysConfig?.node_3_name,
      sysConfig?.node_4_name,
    ]
  )

  const value = React.useMemo<AppContextValue>(
    () => ({
      config,
      configLoading,
      configError,
      retryConfig,
      sessionEpoch,
      accessState,
      markAuthRequired,
      markVerificationRequired,
      sysConfig,
      setSysConfig: updateSysConfig,
      ensureSysConfig,
      visibility,
      netNames,
      prefs,
      rates,
      setPref,
    }),
    [
      config,
      configLoading,
      configError,
      retryConfig,
      sessionEpoch,
      accessState,
      markAuthRequired,
      markVerificationRequired,
      sysConfig,
      updateSysConfig,
      ensureSysConfig,
      visibility,
      netNames,
      prefs,
      rates,
      setPref,
    ]
  )

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}

export function useApp(): AppContextValue {
  const ctx = React.useContext(AppContext)
  if (!ctx) throw new Error('useApp must be used within AppProvider')
  return ctx
}
