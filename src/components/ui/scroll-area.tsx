import * as React from 'react'

import { cn } from '@/lib/utils'

function ScrollArea({
  className,
  children,
  tabIndex = 0,
  ...props
}: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="scroll-area"
      tabIndex={tabIndex}
      className={cn(
        'relative overflow-y-auto overscroll-contain focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
        className
      )}
      {...props}
    >
      {children}
    </div>
  )
}

export { ScrollArea }
