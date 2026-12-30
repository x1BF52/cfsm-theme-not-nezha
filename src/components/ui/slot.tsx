import * as React from 'react'

import { cn } from '@/lib/utils'

type RefCleanup = () => void

function assignRef<T>(
  ref: React.Ref<T> | undefined,
  value: T | null
): RefCleanup | undefined {
  if (!ref) return undefined
  if (typeof ref === 'function') {
    const cleanup = ref(value)
    return typeof cleanup === 'function' ? cleanup : undefined
  }
  ;(ref as React.MutableRefObject<T | null>).current = value
  return undefined
}

/**
 * 组合多个 React Ref，完整支持 React 19 混合 cleanup（返回 disposer 的回调 ref + 普通回调/对象 ref）。
 */
export function composeRefs<T>(
  ...refs: (React.Ref<T> | undefined)[]
): React.RefCallback<T> {
  return (node) => {
    const cleanups: RefCleanup[] = []
    let hasDisposer = false

    for (const ref of refs) {
      if (!ref) continue
      const disposer = assignRef(ref, node)
      if (disposer) {
        hasDisposer = true
        cleanups.push(disposer)
      } else {
        cleanups.push(() => {
          assignRef(ref, null)
        })
      }
    }

    // 只要任一 ref 返回了 React 19 cleanup，则统一返回组合 cleanup，确保同组普通 ref 卸载时也会被置空
    if (hasDisposer) {
      return () => {
        for (const fn of cleanups) {
          fn()
        }
      }
    }
  }
}

export function useComposedRefs<T>(
  ref1: React.Ref<T> | undefined,
  ref2: React.Ref<T> | undefined
): React.RefCallback<T> {
  return React.useMemo(() => composeRefs(ref1, ref2), [ref1, ref2])
}

/**
 * 轻量 Slot：替代外部 Slot 依赖，合并 className、style、事件处理器与 ref。
 */
export function Slot({
  children,
  ref,
  ...slotProps
}: React.HTMLAttributes<HTMLElement> & {
  children?: React.ReactNode
  ref?: React.Ref<HTMLElement>
}) {
  const isElement = React.isValidElement<Record<string, unknown>>(children)
  const childRef = isElement
    ? (children.props.ref as React.Ref<HTMLElement> | undefined)
    : undefined
  const mergedRef = useComposedRefs(ref, childRef)

  if (!isElement) {
    return null
  }

  const childProps = children.props
  const merged: Record<string, unknown> = { ...slotProps, ...childProps }

  for (const key of Object.keys(slotProps)) {
    const slotVal = (slotProps as Record<string, unknown>)[key]
    const childVal = childProps[key]

    if (key === 'className') {
      merged.className = cn(
        slotVal as string | undefined,
        childVal as string | undefined
      )
    } else if (key === 'style') {
      merged.style = {
        ...(slotVal as React.CSSProperties | undefined),
        ...(childVal as React.CSSProperties | undefined),
      }
    } else if (
      /^on[A-Z]/.test(key) &&
      typeof slotVal === 'function' &&
      typeof childVal === 'function'
    ) {
      merged[key] = (...args: unknown[]) => {
        ;(childVal as (...a: unknown[]) => void)(...args)
        ;(slotVal as (...a: unknown[]) => void)(...args)
      }
    }
  }

  if (ref || childRef) {
    merged.ref = mergedRef
  }

  return React.cloneElement(children, merged)
}
