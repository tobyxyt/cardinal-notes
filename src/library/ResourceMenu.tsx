import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from 'react'
import type { Entry } from './resources'

type Anchor = { item: Entry | null; directory: string | null; x: number; y: number; trigger: HTMLElement }

export function useResourceMenu(disabled: boolean) {
  const [menu, setMenu] = useState<Anchor | null>(null)
  const timer = useRef(0)
  const start = useRef<{ x: number; y: number } | null>(null)
  const held = useRef(false)
  const touchTarget = useRef<HTMLElement | null>(null)

  function cancel() {
    window.clearTimeout(timer.current)
    start.current = null
  }
  useEffect(() => {
    // A held finger opens the menu before release. Do not synthesize a click
    // at that point, which may now be over a menu action.
    function release(event: TouchEvent) {
      if (held.current && event.cancelable && touchTarget.current?.contains(event.target as Node)) event.preventDefault()
      touchTarget.current = null
      held.current = false
    }
    document.addEventListener('touchend', release, { passive: false, capture: true })
    return () => {
      cancel()
      document.removeEventListener('touchend', release, true)
    }
  }, [])

  function show(item: Entry | null, trigger: HTMLElement, x?: number, y?: number) {
    cancel()
    if (disabled) return
    const rect = trigger.getBoundingClientRect()
    setMenu({ item, directory: trigger.dataset.destination || null, trigger, x: x ?? rect.left, y: y ?? rect.bottom + 3 })
  }

  function handlers(item: Entry | null) {
    return {
      onContextMenu(event: MouseEvent<HTMLElement>) {
        event.preventDefault()
        event.stopPropagation()
        if (held.current) return
        if (start.current) held.current = true
        const keyboard = !event.clientX && !event.clientY
        show(item, event.currentTarget, keyboard ? undefined : event.clientX, keyboard ? undefined : event.clientY)
      },
      onPointerDownCapture(event: PointerEvent<HTMLElement>) {
        if (!item && event.target instanceof Element && event.target.closest('.resource-row')) return
        cancel()
        held.current = false
        if (disabled || event.pointerType === 'mouse' || !event.isPrimary) return
        const { clientX: x, clientY: y, currentTarget: target } = event
        touchTarget.current = target
        start.current = { x, y }
        timer.current = window.setTimeout(() => {
          held.current = true
          show(item, target, x, y)
        }, 500)
      },
      onPointerMoveCapture(event: PointerEvent) {
        const point = start.current
        if (point && Math.hypot(event.clientX - point.x, event.clientY - point.y) >= 8) cancel()
        if (held.current) event.stopPropagation()
      },
      onPointerUpCapture: cancel,
      onPointerCancelCapture: cancel,
      onDragStartCapture(event: React.DragEvent) {
        cancel()
        if (held.current) event.preventDefault()
      },
      onClickCapture(event: MouseEvent) {
        if (held.current && event.detail) {
          event.preventDefault()
          event.stopPropagation()
          held.current = false
        }
      },
    }
  }
  return { menu, handlers, show, close: () => setMenu(null) }
}

export function ResourceMenu({ anchor, close, children }: {
  anchor: Anchor; close: () => void; children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = ref.current!
    node.showPopover()
    function place() {
      const margin = 8
      node.style.left = Math.max(margin, Math.min(anchor.x, innerWidth - node.offsetWidth - margin)) + 'px'
      node.style.top = Math.max(margin, Math.min(anchor.y, innerHeight - node.offsetHeight - margin)) + 'px'
    }
    place()
    node.querySelector<HTMLElement>('button:enabled')?.focus({ preventScroll: true })
    const observer = new ResizeObserver(place)
    observer.observe(node)
    window.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
    }
  }, [anchor])

  return <div ref={ref} className="resource-menu" role="menu" aria-label="资源操作" popover="auto"
    onToggle={event => { if (event.newState === 'closed') close() }}
    onKeyDown={event => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        event.stopPropagation()
        if (event.key === 'Escape') {
          event.preventDefault()
          const trigger = anchor.trigger
          const button = trigger.matches('button') ? trigger : trigger.querySelector('button.resource-open')
          if (button instanceof HTMLElement) button.focus({ preventScroll: true })
        }
        close()
        return
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      event.preventDefault()
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
      buttons[next]?.focus()
    }}>
    {children}
  </div>
}
