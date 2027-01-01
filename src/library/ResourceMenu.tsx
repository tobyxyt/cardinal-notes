import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from 'react'
import type { Entry } from './resources'

type Anchor = { item: Entry | null; directory: string | null; x: number; y: number; trigger: HTMLElement }

export function useResourceMenu(disabled: boolean) {
  const [menu, setMenu] = useState<Anchor | null>(null)
  const timer = useRef(0)
  const start = useRef<{ x: number; y: number } | null>(null)
  const blockClick = useRef(false)

  function cancel() {
    window.clearTimeout(timer.current)
    start.current = null
  }
  useEffect(() => {
    // WebKit can synthesize a click on the item or on the newly opened menu.
    function reset() { blockClick.current = false }
    function block(event: Event) {
      if (!blockClick.current || (event instanceof MouseEvent && !event.detail)) return
      if (event.cancelable) event.preventDefault()
      if (event.type === 'click') event.stopImmediatePropagation()
    }
    document.addEventListener('pointerdown', reset, true)
    document.addEventListener('click', block, true)
    document.addEventListener('touchend', block, { passive: false, capture: true })
    return () => {
      cancel()
      document.removeEventListener('pointerdown', reset, true)
      document.removeEventListener('click', block, true)
      document.removeEventListener('touchend', block, true)
    }
  }, [])

  function show(item: Entry | null, trigger: HTMLElement, x?: number, y?: number) {
    if (disabled) return
    const rect = trigger.getBoundingClientRect()
    setMenu({ item, directory: trigger.dataset.destination || null, trigger, x: x ?? rect.left, y: y ?? rect.bottom + 3 })
  }

  function handlers(item: Entry | null) {
    return {
      onContextMenu(event: MouseEvent<HTMLElement>) {
        event.preventDefault()
        event.stopPropagation()
        if (start.current || blockClick.current) return
        const keyboard = !event.clientX && !event.clientY
        show(item, event.currentTarget, keyboard ? undefined : event.clientX, keyboard ? undefined : event.clientY)
      },
      onPointerDownCapture(event: PointerEvent<HTMLElement>) {
        if (!item && event.target instanceof Element && event.target.closest('.resource-row')) return
        cancel()
        if (disabled || event.pointerType === 'mouse' || !event.isPrimary) return
        const { clientX: x, clientY: y, currentTarget: target } = event
        start.current = { x, y }
        timer.current = window.setTimeout(() => {
          blockClick.current = true
          show(item, target, x, y)
        }, 500)
      },
      onPointerMoveCapture(event: PointerEvent) {
        const point = start.current
        if (point && Math.hypot(event.clientX - point.x, event.clientY - point.y) >= 8) {
          cancel()
          blockClick.current = true
          setMenu(null)
        }
      },
      onPointerUpCapture: cancel,
      onPointerCancelCapture: cancel,
      onDragStartCapture(event: React.DragEvent) {
        if (start.current || blockClick.current) event.preventDefault()
        else setMenu(null)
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

  useEffect(() => {
    function outside(event: Event) {
      if (!ref.current?.contains(event.target as Node)) close()
    }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  }, [close])

  return <div ref={ref} className="resource-menu" role="menu" aria-label="资源操作" popover="manual"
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
