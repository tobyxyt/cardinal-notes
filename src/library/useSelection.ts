import { useEffect, useRef, useState, type DragEvent, type MouseEvent, type PointerEvent } from 'react'
import { key, type Entry } from './resources'

type Pane = 'tree' | 'folder'
type Destination = string | null
type Clipboard = { keys: string[]; cut: boolean }

export function useSelection(visible: Record<Pane, Entry[]>, disabled: boolean, current: Destination,
  transfer: (keys: string[], target: Destination, copy: boolean) => Promise<boolean>,
  choose: (keys: string[]) => void, remove: (keys: string[]) => void) {
  const surface = useRef<HTMLElement>(null)
  const [multi, setMulti] = useState(false)
  const [picked, setPicked] = useState(new Set<string>())
  const [clipboard, setClipboard] = useState<Clipboard | null>(null)
  const [hover, setHover] = useState<Destination | undefined>()
  const pane = useRef<Pane>('folder')
  const anchor = useRef('')
  const drag = useRef<string[] | null>(null)
  const touch = useRef<{ id: number; x: number; y: number } | null>(null)
  const suppressClick = useRef(false)
  const keys = [...picked]

  useEffect(() => {
    const node = surface.current!
    // Stop scroll momentum from consuming the tap immediately after a touch drop.
    function preventScroll(event: TouchEvent) {
      if (touch.current && event.cancelable) event.preventDefault()
    }
    node.addEventListener('touchmove', preventScroll, { passive: false })
    return () => node.removeEventListener('touchmove', preventScroll)
  }, [])

  function clear() {
    setPicked(new Set())
    setMulti(false)
    anchor.current = ''
  }
  function all() {
    const order = visible[pane.current].map(key)
    setPicked(new Set(order))
    anchor.current = order[0] ?? ''
  }
  function select(event: MouseEvent, item: Entry, side: Pane, open: (item: Entry) => void) {
    if (suppressClick.current && event.detail) { suppressClick.current = false; return }
    pane.current = side
    const id = key(item)
    const toggle = event.ctrlKey || event.metaKey
    if (!multi && !toggle && !event.shiftKey) {
      clear()
      open(item)
      return
    }
    const next = new Set(picked)
    const order = visible[side].map(key)
    const from = order.indexOf(anchor.current)
    if (event.shiftKey && from >= 0) {
      const to = order.indexOf(id)
      if (!toggle) next.clear()
      order.slice(Math.min(from, to), Math.max(from, to) + 1).forEach(id => next.add(id))
    } else {
      if (next.has(id)) next.delete(id)
      else next.add(id)
      anchor.current = id
    }
    setPicked(next)
  }

  function begin(id?: string) {
    setMulti(true)
    if (id) {
      setPicked(new Set([...picked, id]))
      anchor.current = id
    }
  }
  function store(cut: boolean, items = keys) {
    if (!items.length) return
    setClipboard({ keys: items, cut })
    clear()
  }
  async function paste(target = current) {
    if (!clipboard || disabled) return
    if (await transfer(clipboard.keys, target, !clipboard.cut)) {
      if (clipboard.cut) setClipboard(null)
      clear()
    }
  }

  useEffect(() => {
    function keyboard(event: KeyboardEvent) {
      if (disabled || event.defaultPrevented || event.isComposing || document.querySelector('dialog[open], .resource-menu:popover-open') ||
          (event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable=true]'))) return
      const cmd = event.ctrlKey || event.metaKey
      const k = event.key.toLowerCase()
      if (cmd && k === 'a') all()
      else if (cmd && keys.length && (k === 'c' || k === 'x')) store(k === 'x')
      else if (cmd && k === 'v' && clipboard) void paste()
      else if (k === 'delete' && keys.length && !event.repeat) remove(keys)
      else if (k === 'escape') {
        if (multi || keys.length) clear()
        else setClipboard(null)
      } else return
      event.preventDefault()
    }
    window.addEventListener('keydown', keyboard)
    return () => window.removeEventListener('keydown', keyboard)
  })

  function finish(target?: Destination) {
    const moving = drag.current
    drag.current = null
    touch.current = null
    setHover(undefined)
    if (moving && target !== undefined && !disabled) {
      void transfer(moving, target, false).then(saved => { if (saved) clear() })
    }
  }
  function destination(target: Destination) {
    return {
      'data-destination': target ?? '',
      'data-over': hover === target || undefined,
      onDragOver(event: DragEvent) {
        if (!drag.current) return
        event.preventDefault()
        event.stopPropagation()
        event.dataTransfer.dropEffect = 'move'
        setHover(target)
      },
      onDragLeave(event: DragEvent) {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHover(undefined)
      },
      onDrop(event: DragEvent) {
        if (!drag.current) return
        event.preventDefault()
        event.stopPropagation()
        finish(target)
      },
    }
  }
  function targetAt(event: PointerEvent) {
    const node = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-destination]')
    return node ? node.dataset.destination || null : undefined
  }
  function source(item: Entry, side: Pane, open: (item: Entry) => void) {
    const id = key(item)
    const selected = picked.has(id)
    const moving = selected ? keys : [id]
    return {
      draggable: !disabled,
      'aria-pressed': multi || picked.size ? selected : undefined,
      'data-cut': clipboard?.cut && clipboard.keys.includes(id) || undefined,
      onClick: (event: MouseEvent) => select(event, item, side, open),
      onDragStart(event: DragEvent) {
        if (touch.current) { event.preventDefault(); return }
        drag.current = moving
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('application/x-cardinal-resources', JSON.stringify(moving))
      },
      onDragEnd: () => finish(),
      onPointerDown(event: PointerEvent) {
        suppressClick.current = false
        if (!disabled && selected && event.isPrimary && event.pointerType !== 'mouse') {
          touch.current = { id: event.pointerId, x: event.clientX, y: event.clientY }
          event.currentTarget.setPointerCapture(event.pointerId)
        }
      },
      onPointerMove(event: PointerEvent) {
        const start = touch.current
        if (!start || start.id !== event.pointerId || Math.hypot(event.clientX-start.x, event.clientY-start.y) < 8) return
        drag.current = moving
        setHover(targetAt(event))
      },
      onPointerUp(event: PointerEvent) {
        if (touch.current?.id !== event.pointerId) return
        suppressClick.current = !!drag.current
        finish(targetAt(event))
      },
      onPointerCancel() { if (touch.current) finish() },
      onLostPointerCapture() { if (touch.current) finish() },
    }
  }
  return { surface, multi, begin, picked, clear, all, store, paste, clipboard, cancel: () => setClipboard(null),
    move: () => choose(keys), remove: () => remove(keys), source, destination,
    focus: (side: Pane) => { pane.current = side } }
}
