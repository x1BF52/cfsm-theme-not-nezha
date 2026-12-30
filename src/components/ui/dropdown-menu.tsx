import * as React from 'react'

import { Slot, useComposedRefs } from '@/components/ui/slot'
import { cn } from '@/lib/utils'

interface DropdownMenuContextValue {
  open: boolean
  setOpen: (next: boolean) => void
  menuId: string
  triggerId: string
  triggerRef: React.RefObject<HTMLElement | null>
  contentRef: React.RefObject<HTMLDivElement | null>
  pendingFocusRef: React.RefObject<'first' | 'last' | null>
}

const DropdownMenuContext =
  React.createContext<DropdownMenuContextValue | null>(null)

function useDropdownMenuContext(): DropdownMenuContextValue {
  const ctx = React.useContext(DropdownMenuContext)
  if (!ctx) {
    throw new Error('DropdownMenu components must be used within <DropdownMenu>')
  }
  return ctx
}

function getEnabledMenuItems(container: HTMLElement | null): HTMLElement[] {
  if (!container) return []
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      '[role="menuitem"]:not([data-disabled="true"]):not([aria-disabled="true"])'
    )
  )
}

function DropdownMenu({
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  children,
}: {
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  modal?: boolean
  children?: React.ReactNode
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)
  const isControlled = controlledOpen !== undefined
  const open = isControlled ? controlledOpen : uncontrolledOpen

  const rootRef = React.useRef<HTMLDivElement | null>(null)
  const triggerRef = React.useRef<HTMLElement | null>(null)
  const contentRef = React.useRef<HTMLDivElement | null>(null)
  const pendingFocusRef = React.useRef<'first' | 'last' | null>(null)
  const baseId = React.useId()
  const menuId = `${baseId}-menu`
  const triggerId = `${baseId}-trigger`

  const setOpen = React.useCallback(
    (next: boolean) => {
      if (!isControlled) {
        setUncontrolledOpen(next)
      }
      onOpenChange?.(next)
    },
    [isControlled, onOpenChange]
  )

  React.useEffect(() => {
    if (!open) return

    const onPointerDown = (e: Event) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
      if (e.key === 'Escape') {
        e.preventDefault()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }

    const onFocusIn = (e: FocusEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }

    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('focusin', onFocusIn)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('focusin', onFocusIn)
    }
  }, [open, setOpen])

  const value = React.useMemo<DropdownMenuContextValue>(
    () => ({
      open,
      setOpen,
      menuId,
      triggerId,
      triggerRef,
      contentRef,
      pendingFocusRef,
    }),
    [open, setOpen, menuId, triggerId]
  )

  return (
    <DropdownMenuContext.Provider value={value}>
      <div
        ref={rootRef}
        data-slot="dropdown-menu"
        className="relative inline-flex"
      >
        {children}
      </div>
    </DropdownMenuContext.Provider>
  )
}

function DropdownMenuTrigger({
  asChild = false,
  onClick,
  onKeyDown,
  ref,
  children,
  ...props
}: React.ComponentProps<'button'> & { asChild?: boolean }) {
  const { open, setOpen, menuId, triggerId, triggerRef, contentRef, pendingFocusRef } =
    useDropdownMenuContext()

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    onClick?.(e)
    if (e.defaultPrevented) return
    // detail === 0 代表键盘（Enter / Space）触发的原生 click，打开后聚焦首项
    const isKeyboardClick = e.detail === 0
    if (!open) {
      pendingFocusRef.current = isKeyboardClick ? 'first' : null
      setOpen(true)
    } else {
      pendingFocusRef.current = null
      setOpen(false)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    onKeyDown?.(e)
    if (e.defaultPrevented) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) {
        pendingFocusRef.current = e.key === 'ArrowUp' ? 'last' : 'first'
        setOpen(true)
      } else {
        pendingFocusRef.current = null
        const items = getEnabledMenuItems(contentRef.current)
        if (items.length > 0) {
          ;(e.key === 'ArrowUp' ? items[items.length - 1] : items[0])?.focus()
        }
      }
    }
  }

  const triggerProps = {
    id: triggerId,
    'data-slot': 'dropdown-menu-trigger',
    'data-state': open ? 'open' : 'closed',
    'aria-haspopup': 'menu' as const,
    'aria-expanded': open,
    'aria-controls': open ? menuId : undefined,
    onClick: handleClick,
    onKeyDown: handleKeyDown,
    ...props,
  }

  const mergedRef = useComposedRefs(
    triggerRef as React.Ref<HTMLElement>,
    ref as React.Ref<HTMLElement> | undefined
  )

  if (asChild) {
    return (
      <Slot
        ref={mergedRef}
        {...(triggerProps as React.HTMLAttributes<HTMLElement>)}
      >
        {children}
      </Slot>
    )
  }

  return (
    <button
      type="button"
      ref={mergedRef as React.Ref<HTMLButtonElement>}
      {...triggerProps}
    >
      {children}
    </button>
  )
}

function DropdownMenuContent({
  className,
  align = 'start',
  sideOffset = 4,
  style,
  onKeyDown,
  ref,
  children,
  ...props
}: React.ComponentProps<'div'> & {
  align?: 'start' | 'center' | 'end'
  sideOffset?: number
}) {
  const { open, setOpen, menuId, triggerId, triggerRef, contentRef, pendingFocusRef } =
    useDropdownMenuContext()
  const [placement, setPlacement] = React.useState<{
    side: 'bottom' | 'top'
    shiftX: number
    maxHeight: number | null
  }>({ side: 'bottom', shiftX: 0, maxHeight: null })

  const mergedRef = useComposedRefs(
    contentRef,
    ref as React.Ref<HTMLDivElement> | undefined
  )

  React.useLayoutEffect(() => {
    if (!open) return

    const updatePosition = () => {
      const el = contentRef.current
      const trigger = triggerRef.current
      if (!el || !trigger) return

      const triggerRect = trigger.getBoundingClientRect()
      const menuRect = el.getBoundingClientRect()
      const vw = window.visualViewport?.width ?? window.innerWidth
      const vh = window.visualViewport?.height ?? window.innerHeight
      const pad = 8

      const spaceBelow = vh - triggerRect.bottom - sideOffset - pad
      const spaceAbove = triggerRect.top - sideOffset - pad
      const naturalHeight = Math.max(el.scrollHeight, menuRect.height)
      const side: 'bottom' | 'top' =
        naturalHeight > spaceBelow && spaceAbove > spaceBelow
          ? 'top'
          : 'bottom'
      const availableY = side === 'top' ? spaceAbove : spaceBelow
      const maxHeight = Math.max(48, Math.floor(availableY))

      // 计算未平移时的理想左边界
      const width = Math.min(menuRect.width, Math.max(128, vw - pad * 2))
      let expectedLeft = triggerRect.left
      if (align === 'end') {
        expectedLeft = triggerRect.right - width
      } else if (align === 'center') {
        expectedLeft = triggerRect.left + (triggerRect.width - width) / 2
      }

      let shiftX = 0
      const expectedRight = expectedLeft + width
      if (expectedRight > vw - pad) {
        shiftX = vw - pad - expectedRight
      }
      if (expectedLeft + shiftX < pad) {
        shiftX = pad - expectedLeft
      }

      setPlacement((prev) =>
        prev.side === side &&
        Math.abs(prev.shiftX - shiftX) < 0.5 &&
        prev.maxHeight === maxHeight
          ? prev
          : { side, shiftX, maxHeight }
      )
    }

    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, {
      passive: true,
      capture: true,
    })
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [open, align, sideOffset, contentRef, triggerRef])

  React.useEffect(() => {
    if (!open) return
    const target = pendingFocusRef.current
    pendingFocusRef.current = null
    if (!target) return
    const items = getEnabledMenuItems(contentRef.current)
    if (items.length === 0) return
    ;(target === 'last' ? items[items.length - 1] : items[0])?.focus()
  }, [open, contentRef, pendingFocusRef])

  if (!open) return null

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(e)
    if (e.defaultPrevented) return

    const items = getEnabledMenuItems(contentRef.current)
    if (items.length === 0) return

    const currentIndex = items.indexOf(document.activeElement as HTMLElement)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      const nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % items.length
      items[nextIndex]?.focus()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      const prevIndex =
        currentIndex === -1
          ? items.length - 1
          : (currentIndex - 1 + items.length) % items.length
      items[prevIndex]?.focus()
    } else if (e.key === 'Home') {
      e.preventDefault()
      items[0]?.focus()
    } else if (e.key === 'End') {
      e.preventDefault()
      items[items.length - 1]?.focus()
    } else if (e.key === 'Tab') {
      // 先将焦点回到触发器，再关闭菜单，保证浏览器按原生顺序移动焦点而不丢焦
      triggerRef.current?.focus()
      setOpen(false)
    }
  }

  const alignStyle: React.CSSProperties =
    align === 'end'
      ? {
          right: 0,
          transform:
            placement.shiftX !== 0
              ? `translateX(${placement.shiftX}px)`
              : undefined,
        }
      : align === 'center'
        ? {
            left: '50%',
            transform: `translateX(calc(-50% + ${placement.shiftX}px))`,
          }
        : {
            left: 0,
            transform:
              placement.shiftX !== 0
                ? `translateX(${placement.shiftX}px)`
                : undefined,
          }

  const offsetStyle: React.CSSProperties =
    placement.side === 'top'
      ? { bottom: `calc(100% + ${sideOffset}px)` }
      : { top: `calc(100% + ${sideOffset}px)` }

  const sizeStyle: React.CSSProperties = {
    maxWidth: 'calc(100dvw - 16px)',
    ...(placement.maxHeight !== null
      ? ({ '--dd-max-h': `${placement.maxHeight}px` } as React.CSSProperties)
      : {}),
  }

  return (
    <div
      ref={mergedRef}
      id={menuId}
      role="menu"
      aria-labelledby={triggerId}
      data-slot="dropdown-menu-content"
      data-state="open"
      data-side={placement.side}
      onKeyDown={handleKeyDown}
      style={{ ...offsetStyle, ...alignStyle, ...sizeStyle, ...style }}
      className={cn(
        'bg-popover text-popover-foreground absolute z-50 max-h-[var(--dd-max-h,calc(100dvh-16px))] min-w-[8rem] overflow-x-hidden overflow-y-auto rounded-md border p-1 shadow-md',
        className
      )}
      {...props}
    >
      {children}
    </div>
  )
}

function DropdownMenuItem({
  className,
  inset,
  variant = 'default',
  disabled = false,
  onClick,
  onKeyDown,
  onPointerMove,
  ...props
}: React.ComponentProps<'button'> & {
  inset?: boolean
  variant?: 'default' | 'destructive'
}) {
  const { setOpen, triggerRef } = useDropdownMenuContext()

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (disabled) {
      e.preventDefault()
      return
    }
    const isKeyboardClick = e.detail === 0
    onClick?.(e)
    if (!e.defaultPrevented) {
      setOpen(false)
      if (isKeyboardClick) {
        triggerRef.current?.focus()
      }
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    onKeyDown?.(e)
    if (e.defaultPrevented || disabled) return
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      e.currentTarget.click()
    }
  }

  // 与键鼠混用保持单一高亮项（类似 Radix 行为）
  const handlePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    onPointerMove?.(e)
    if (disabled || e.pointerType !== 'mouse') return
    if (document.activeElement !== e.currentTarget) {
      e.currentTarget.focus({ preventScroll: true })
    }
  }

  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      disabled={disabled}
      aria-disabled={disabled || undefined}
      data-slot="dropdown-menu-item"
      data-inset={inset || undefined}
      data-variant={variant}
      data-disabled={disabled || undefined}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      onPointerMove={handlePointerMove}
      className={cn(
        "focus:bg-accent focus:text-accent-foreground data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 dark:data-[variant=destructive]:focus:bg-destructive/20 data-[variant=destructive]:focus:text-destructive data-[variant=destructive]:*:[svg]:!text-destructive [&_svg:not([class*='text-'])]:text-muted-foreground relative flex w-full cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-hidden select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[inset]:pl-8 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    />
  )
}

function DropdownMenuLabel({
  className,
  inset,
  ...props
}: React.ComponentProps<'div'> & { inset?: boolean }) {
  return (
    <div
      data-slot="dropdown-menu-label"
      data-inset={inset || undefined}
      className={cn(
        'px-2 py-1.5 text-sm font-medium data-[inset]:pl-8',
        className
      )}
      {...props}
    />
  )
}

function DropdownMenuSeparator({
  className,
  ...props
}: React.ComponentProps<'div'>) {
  return (
    <div
      role="separator"
      data-slot="dropdown-menu-separator"
      className={cn('bg-border -mx-1 my-1 h-px', className)}
      {...props}
    />
  )
}

export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuSeparator,
}
