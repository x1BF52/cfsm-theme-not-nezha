import * as React from 'react'

import { cn } from '@/lib/utils'

interface TabsContextValue {
  value: string
  onValueChange: (value: string) => void
  baseId: string
  fallbackValue: string | null
  registerTrigger: (value: string, disabled: boolean) => () => void
  registerPanel: (value: string) => () => void
  hasPanel: (value: string) => boolean
}

const TabsContext = React.createContext<TabsContextValue | null>(null)

function useTabsContext(): TabsContextValue {
  const ctx = React.useContext(TabsContext)
  if (!ctx) {
    throw new Error('Tabs components must be used within <Tabs>')
  }
  return ctx
}

/** 无碰撞 hex 编码，确保任意分组名/特殊字符生成唯一合法 DOM ID */
function safeTabIdPart(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    out += value.charCodeAt(i).toString(16).padStart(4, '0')
  }
  return out || 'empty'
}

function Tabs({
  className,
  value: controlledValue,
  defaultValue = '',
  onValueChange,
  ...props
}: React.ComponentProps<'div'> & {
  value?: string
  defaultValue?: string
  onValueChange?: (value: string) => void
}) {
  const [uncontrolledValue, setUncontrolledValue] = React.useState(defaultValue)
  const isControlled = controlledValue !== undefined
  const value = isControlled ? controlledValue : uncontrolledValue
  const baseId = React.useId()

  const [triggers, setTriggers] = React.useState<
    { value: string; disabled: boolean }[]
  >([])
  const [panels, setPanels] = React.useState<string[]>([])

  const handleValueChange = React.useCallback(
    (next: string) => {
      if (!isControlled) {
        setUncontrolledValue(next)
      }
      onValueChange?.(next)
    },
    [isControlled, onValueChange]
  )

  const registerTrigger = React.useCallback(
    (triggerValue: string, disabled: boolean) => {
      setTriggers((prev) => {
        const idx = prev.findIndex((t) => t.value === triggerValue)
        if (idx >= 0) {
          if (prev[idx]?.disabled === disabled) return prev
          const copy = prev.slice()
          copy[idx] = { value: triggerValue, disabled }
          return copy
        }
        return [...prev, { value: triggerValue, disabled }]
      })
      return () => {
        setTriggers((prev) => prev.filter((t) => t.value !== triggerValue))
      }
    },
    []
  )

  const registerPanel = React.useCallback((panelValue: string) => {
    setPanels((prev) =>
      prev.includes(panelValue) ? prev : [...prev, panelValue]
    )
    return () => {
      setPanels((prev) => prev.filter((v) => v !== panelValue))
    }
  }, [])

  const hasPanel = React.useCallback(
    (panelValue: string) => panels.includes(panelValue),
    [panels]
  )

  const fallbackValue = React.useMemo(() => {
    const activeEnabled = triggers.some(
      (t) => t.value === value && !t.disabled
    )
    if (activeEnabled) return null
    return triggers.find((t) => !t.disabled)?.value ?? null
  }, [triggers, value])

  const ctx = React.useMemo<TabsContextValue>(
    () => ({
      value,
      onValueChange: handleValueChange,
      baseId,
      fallbackValue,
      registerTrigger,
      registerPanel,
      hasPanel,
    }),
    [
      value,
      handleValueChange,
      baseId,
      fallbackValue,
      registerTrigger,
      registerPanel,
      hasPanel,
    ]
  )

  return (
    <TabsContext.Provider value={ctx}>
      <div
        data-slot="tabs"
        className={cn('flex flex-col gap-2', className)}
        {...props}
      />
    </TabsContext.Provider>
  )
}

function TabsList({
  className,
  onKeyDown,
  ...props
}: React.ComponentProps<'div'>) {
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(e)
    if (e.defaultPrevented) return

    const tabs = Array.from(
      e.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="tab"]:not(:disabled)'
      )
    )
    if (tabs.length === 0) return

    const currentIndex = tabs.indexOf(document.activeElement as HTMLButtonElement)
    if (currentIndex === -1) return

    let nextTab: HTMLButtonElement | undefined
    if (e.key === 'ArrowRight') {
      nextTab = tabs[(currentIndex + 1) % tabs.length]
    } else if (e.key === 'ArrowLeft') {
      nextTab = tabs[(currentIndex - 1 + tabs.length) % tabs.length]
    } else if (e.key === 'Home') {
      nextTab = tabs[0]
    } else if (e.key === 'End') {
      nextTab = tabs[tabs.length - 1]
    }

    if (nextTab) {
      e.preventDefault()
      nextTab.focus()
      nextTab.click()
    }
  }

  return (
    <div
      role="tablist"
      data-slot="tabs-list"
      onKeyDown={handleKeyDown}
      className={cn(
        'bg-muted text-muted-foreground inline-flex h-9 w-fit items-center justify-center rounded-lg p-[3px]',
        className
      )}
      {...props}
    />
  )
}

function TabsTrigger({
  className,
  value,
  disabled = false,
  onClick,
  ...props
}: React.ComponentProps<'button'> & { value: string }) {
  const ctx = useTabsContext()
  const { registerTrigger } = ctx
  const active = ctx.value === value
  const isTabStop = !disabled && (active || ctx.fallbackValue === value)
  const safePart = safeTabIdPart(value)

  React.useEffect(
    () => registerTrigger(value, Boolean(disabled)),
    [registerTrigger, value, disabled]
  )

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    onClick?.(e)
    if (!e.defaultPrevented && !active) {
      ctx.onValueChange(value)
    }
  }

  return (
    <button
      type="button"
      role="tab"
      id={`${ctx.baseId}-tab-${safePart}`}
      aria-controls={
        ctx.hasPanel(value) ? `${ctx.baseId}-panel-${safePart}` : undefined
      }
      aria-selected={active}
      disabled={disabled}
      tabIndex={isTabStop ? 0 : -1}
      data-slot="tabs-trigger"
      data-state={active ? 'active' : 'inactive'}
      onClick={handleClick}
      className={cn(
        "data-[state=active]:bg-background dark:data-[state=active]:text-foreground focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:outline-ring dark:data-[state=active]:border-input dark:data-[state=active]:bg-input/30 text-foreground dark:text-muted-foreground inline-flex h-[calc(100%-1px)] flex-1 items-center justify-center gap-1.5 rounded-md border border-transparent px-2 py-1 text-sm font-medium whitespace-nowrap transition-[color,box-shadow] focus-visible:ring-[3px] focus-visible:outline-1 disabled:pointer-events-none disabled:opacity-50 data-[state=active]:shadow-sm [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    />
  )
}

function TabsContent({
  className,
  value,
  ...props
}: React.ComponentProps<'div'> & { value: string }) {
  const ctx = useTabsContext()
  const { registerPanel } = ctx
  const active = ctx.value === value
  const safePart = safeTabIdPart(value)

  React.useEffect(() => {
    if (!active) return
    return registerPanel(value)
  }, [registerPanel, value, active])

  if (!active) return null

  return (
    <div
      role="tabpanel"
      id={`${ctx.baseId}-panel-${safePart}`}
      aria-labelledby={`${ctx.baseId}-tab-${safePart}`}
      data-slot="tabs-content"
      data-state="active"
      className={cn('flex-1 outline-none', className)}
      {...props}
    />
  )
}

export { Tabs, TabsList, TabsTrigger, TabsContent }
