import type { Point } from './document.js'
import type { PointerSample, ToolGesture } from './extensions.js'

export interface Viewport extends Point { zoom: number }

export interface FingerDrag {
  move(point: Point): void
  end(cancelled: boolean): void
}

interface InputTarget {
  tap(point: Point): void
  cancelHold?(): void
  hold?(point: Point): boolean
  fingerDrag(point: Point): FingerDrag | undefined
  preparePointer(point: Point, type: string): void
  hover(point?: Point): void
  bypass(value: boolean): void
  getViewport(): Viewport
  twoFingerPan(): boolean
  liveInk(): boolean
  setViewport(view: Viewport, cursor?: Point, zoomFocus?: Point): void
  pointerMode(pan: boolean, type: string, point: Point): 'pan' | 'select' | 'tool' | 'ink'
  begin(sample: PointerSample): ToolGesture | void
  nativeEnd(cancelled: boolean, point?: Point): void
  key(event: KeyboardEvent): void
  clipboard(event: ClipboardEvent): void
}

export function zoomAt(view: Viewport, anchor: Point, zoom: number): Viewport {
  zoom = Math.max(0.01, Math.min(8, zoom))
  const ratio = zoom / view.zoom
  return { zoom, x: anchor.x - (anchor.x - view.x) * ratio, y: anchor.y - (anchor.y - view.y) * ratio }
}

const center = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)

export function attachInput(host: HTMLElement, target: InputTarget) {
  const events = new AbortController()
  const capture = { signal: events.signal, capture: true, passive: false }
  const listen = { signal: events.signal }
  const doc = host.ownerDocument
  const win = doc.defaultView!
  const owned = new Set<number>()
  const fingers = new Map<number, Point>()
  let active: { id: number; rect?: DOMRect; pan?: Point; gesture?: ToolGesture; inkEnd?: PointerSample } | undefined
  let nativeId: number | undefined
  let pinch: { view: Viewport; center: Point; span: number } | undefined
  let pendingView: Viewport | undefined
  let pendingFocus: Point | undefined
  let touchRect: DOMRect | undefined
  let dragging = false
  let single = false
  let holdTimer = 0
  let held = false
  let fingerDrag: FingerDrag | undefined
  const finishDrag = (cancelled: boolean) => {
    win.clearTimeout(holdTimer)
    if (held) target.cancelHold?.()
    held = false
    const drag = fingerDrag
    fingerDrag = undefined
    single = false
    drag?.end(cancelled)
  }
  let space = false
  let shift = false

  let pending: PointerSample[] = []

  const fromHost = (event: Event) => event.composedPath().includes(host)
  // selectstart often targets a text node, not the contenteditable element.
  const isEditingText = (event: Event) => event.composedPath().some(node =>
    node instanceof HTMLElement && node.isContentEditable && host.contains(node))
  const local = (event: PointerEvent | WheelEvent | Touch, rect = host.getBoundingClientRect()): Point =>
    ({ x: event.clientX - rect.left, y: event.clientY - rect.top })
  const sample = (event: PointerEvent, rect?: DOMRect, pointerType = event.pointerType): PointerSample => {
    const { x, y } = local(event, rect)
    const view = target.getViewport()
    return {
      x: (x - view.x) / view.zoom, y: (y - view.y) / view.zoom,
      tiltX: event.tiltX ?? 0, tiltY: event.tiltY ?? 0,
      pressure: pointerType === 'pen' ? event.pressure : 0.5,
      pointerType: pointerType === 'pen' || pointerType === 'touch' ? pointerType : 'mouse',
      time: event.timeStamp, shiftKey: event.shiftKey,
    }
  }
  const consume = (event: Event) => {
    event.preventDefault()
    event.stopPropagation()
  }
  const claim = (event: PointerEvent) => {
    consume(event)
    owned.add(event.pointerId)
    try { host.setPointerCapture(event.pointerId) } catch { /* Synthetic events do not own a native pointer. */ }
  }
  const flushView = () => {
    if (!pendingView) return
    const view = pendingView
    pendingView = undefined
    target.setViewport(view, undefined, pendingFocus)
    pendingFocus = undefined
  }
  const flush = () => {
    flushView()
    if (!pending.length) return
    const batch = pending
    pending = []
    if (active?.inkEnd) active.inkEnd = batch[batch.length - 1]
    active?.gesture?.move(batch)
  }

  // CHILD_START can be idle on an unchanged scene. Wake input even then.
  let frame: number | undefined
  const schedule = () => {
    frame ??= win.requestAnimationFrame(() => {
      frame = undefined
      flush()
    })
  }
  const cancel = () => {
    if (frame !== undefined) win.cancelAnimationFrame(frame)
    frame = undefined
    pendingView = undefined
    pendingFocus = undefined
    pending = []
    finishDrag(true)
    const prior = active
    active = undefined
    prior?.gesture?.cancel?.()
    for (const id of owned) if (host.hasPointerCapture(id)) host.releasePointerCapture(id)
    owned.clear()
    pinch = undefined
    fingers.clear()
    if (nativeId !== undefined) {
      nativeId = undefined
      target.nativeEnd(true)
    }
  }
  const panBy = (x: number, y: number) => {
    const view = target.getViewport()
    target.setViewport({ ...view, x: view.x + x, y: view.y + y })
  }

  // Match use-gesture's TouchEvent strategy on touch screens. Keep one
  // input stream per gesture and track contacts by ID, never by list order.
  const nativeTouch = 'ontouchstart' in win && win.navigator.maxTouchPoints > 0
  type Contact = PointerEvent | Touch
  const startFinger = (id: number, e: Contact) => {
    if (active || nativeId !== undefined || fingers.has(id)) return
    if (!fingers.size) {
      dragging = false
      single = true
      touchRect = host.getBoundingClientRect()
      if (target.hold) holdTimer = win.setTimeout(() => {
        const point = fingers.get(id)
        if (single && !dragging && point) held = !!target.hold?.(point)
      }, 500)
    } else {
      finishDrag(true)
    }
    fingers.set(id, local(e, touchRect))
  }
  const moveFinger = (id: number, e: Contact) => {
    const prior = fingers.get(id)
    if (!prior) return
    const point = local(e, touchRect ??= host.getBoundingClientRect())
    const view = pendingView ?? target.getViewport()
    if (fingers.size === 1) {
      if (!dragging && distance(prior, point) < 6) return
      win.clearTimeout(holdTimer)
      if (held) { target.cancelHold?.(); held = false }
      if (single && !dragging) fingerDrag = target.fingerDrag({ x: prior.x, y: prior.y })
      dragging = true
      if (fingerDrag) fingerDrag.move(point)
      else if (!target.twoFingerPan()) {
        schedule()
        pendingView = { ...view, x: view.x + point.x - prior.x, y: view.y + point.y - prior.y }
      }
    } else {
      const [a, b] = fingers.keys()
      if (id === a || id === b) {
        const other = fingers.get(id === a ? b : a)!
        pinch ??= { view, center: center(prior, other), span: Math.max(1, distance(prior, other)) }
        dragging = true
        const next = center(point, other)
        pendingFocus = next
        const zoomed = zoomAt(pinch.view, pinch.center, pinch.view.zoom * distance(point, other) / pinch.span)
        schedule()
        pendingView = { zoom: zoomed.zoom, x: zoomed.x + next.x - pinch.center.x, y: zoomed.y + next.y - pinch.center.y }
      }
    }
    Object.assign(prior, point)
  }
  const endFinger = (id: number, cancelled: boolean) => {
    const point = fingers.get(id)
    if (!point) return
    fingers.delete(id)
    if (single && !cancelled && !dragging) {
      if (held) held = false // Leave the menu open on release.
      else target.tap(point)
    }
    finishDrag(cancelled)
    pinch = undefined
    flushView()
  }
  const touch = (event: TouchEvent) => {
    if (isEditingText(event)) return
    event.stopPropagation()
    // Cancel the parallel WebKit touch stream only on the drawing surface.
    // Continue tracking fingers below for the editor's own pan and pinch.
    if (event.cancelable) event.preventDefault()
    if (!nativeTouch) return
    // Reconcile missing ends too (for example after a system gesture).
    const contacts = Array.from(event.touches)
    for (const id of fingers.keys()) {
      if (!contacts.some(t => t.identifier === id)) {
        const released = Array.from(event.changedTouches).find(t => t.identifier === id)
        if (released && event.type === 'touchend' && single) moveFinger(id, released)
        endFinger(id, event.type !== 'touchend' || !released)
      }
    }
    if (event.type === 'touchstart') {
      for (const t of Array.from(event.changedTouches)) {
        if ((t as Touch & { touchType?: string }).touchType !== 'stylus') startFinger(t.identifier, t)
      }
    } else if (event.type === 'touchmove') {
      for (const t of contacts) moveFinger(t.identifier, t)
    }
  }
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel'] as const) {
    host.addEventListener(type, touch, capture)
  }

  // Leafer also subscribes to mouse events. Pointer Events already handle
  // real mice, so a compatibility mousedown must never start a selection.
  for (const type of ['mousedown', 'mouseup', 'dblclick'] as const) {
    host.addEventListener(type, event => {
      if (!isEditingText(event)) consume(event)
    }, capture)
  }

  const finishGesture = (cancelled: boolean, up?: PointerEvent) => {
    if (!active) return
    const current = active
    owned.delete(current.id)
    try {
      if (!cancelled) flush()
    } catch (error) {
      current.gesture?.cancel?.()
      throw error
    } finally {
      active = undefined
      pending = []
    }
    const end = up ? sample(up) : current.inkEnd
    if (cancelled || !end) current.gesture?.cancel?.()
    else current.gesture?.end(up ? end : { ...end, interrupted: true })
  }

  host.addEventListener('pointerdown', event => {
    if (isEditingText(event) || event.button > 1 && event.pointerType !== 'touch') return
    const id = event.pointerId
    if (event.pointerType === 'touch') {
      if (nativeTouch) consume(event)
      else {
        claim(event)
        startFinger(id, event)
      }
      return
    }
    const mode = target.pointerMode(space || event.button === 1, event.pointerType, local(event))
    // The next Pencil down starts a fresh stroke even if the previous up
    // was lost. Commit the last known point, never bridge the two contacts.
    if (mode === 'ink' && event.pointerType === 'pen' && active?.inkEnd) finishGesture(false)
    if (active || nativeId !== undefined || (fingers.size && event.pointerType !== 'pen')) {
      claim(event)
      return
    }
    finishDrag(true)
    target.bypass(event.altKey)
    target.preparePointer(local(event), event.pointerType)
    host.focus({ preventScroll: true })
    // Once a pen starts, existing contacts stay parked until they lift.
    flushView()
    pinch = undefined
    fingers.clear()
    if (mode === 'select') {
      shift = event.shiftKey
      nativeId = id
      return
    }
    claim(event)
    active = { id }
    if (mode === 'pan') active.pan = local(event)
    else {
      const rect = host.getBoundingClientRect()
      const start = sample(event, rect)
      if (mode === 'ink' && start.pointerType === 'pen') active.inkEnd = start
      active.gesture = target.begin(start) || undefined
      active.rect = rect
    }
  }, capture)

  const invalidateRect = () => {
    touchRect = undefined
    if (active) active.rect = undefined
  }
  win.addEventListener('resize', () => {
    if (active?.inkEnd && target.liveInk()) finishGesture(false)
    invalidateRect()
  }, listen)
  win.addEventListener('scroll', invalidateRect, { ...listen, capture: true })

  doc.addEventListener('pointermove', event => {
    if (event.pointerId === nativeId) shift = event.shiftKey
    const id = event.pointerId
    if (!owned.has(id)) {
      if (isEditingText(event)) return
      if (!event.buttons && event.pointerType !== 'touch' && fromHost(event)) target.hover(local(event))
      if ((event.pointerType === 'touch' && fromHost(event)) || (active && fromHost(event))) consume(event)
      return
    }
    consume(event)
    if (id === active?.id) {
      if (active.pan) {
        const next = local(event)
        panBy(next.x - active.pan.x, next.y - active.pan.y)
        active.pan = next
      } else if (active.gesture) {
        const rect = active.rect ?? host.getBoundingClientRect()
        const live = target.liveInk()
        if (!live) schedule()
        const batch = event.getCoalescedEvents?.() ?? []
        for (const item of batch) pending.push(sample(item, rect, event.pointerType))
        const last = batch.at(-1)
        if (!last || !live && (last.clientX !== event.clientX || last.clientY !== event.clientY || last.pressure !== event.pressure)) {
          pending.push(sample(event, rect))
        }
        if (live) flush()
      }
    } else if (!nativeTouch) moveFinger(id, event)
  }, capture)

  const end = (event: PointerEvent, cancelled: boolean) => {
    const id = event.pointerId
    if (!owned.delete(id)) {
      if (isEditingText(event)) return
      if (fromHost(event) && event.pointerType === 'touch') consume(event)
      return
    }
    consume(event)
    if (!nativeTouch && event.pointerType === 'touch') {
      if (!cancelled && single) moveFinger(id, event)
      endFinger(id, cancelled)
    }
    if (id === active?.id) finishGesture(cancelled && !(active.inkEnd && target.liveInk()), cancelled ? undefined : event)
  }
  doc.addEventListener('pointerup', event => end(event, false), capture)
  doc.addEventListener('pointercancel', event => end(event, true), capture)
  host.addEventListener('lostpointercapture', event => {
    // Implicit capture can move from a child canvas to the host on touch.
    // Capture loss is not a cancellation. Document listeners still receive
    // up/cancel, including when capture is lost between rapid taps.
    if (active?.inkEnd && active.id === event.pointerId) {
      if (target.liveInk() && event.target === host && !host.hasPointerCapture(event.pointerId)) finishGesture(false)
      return
    }
    if (event.target === host && !host.hasPointerCapture(event.pointerId)) end(event, true)
  }, capture)

  // Installed after Leafer's document listener so its transform sees the final pointer event first.
  doc.addEventListener('pointerup', event => {
    if (event.pointerId === nativeId) {
      nativeId = undefined
      target.nativeEnd(false, local(event))
    }
  }, listen)
  doc.addEventListener('pointercancel', event => {
    if (event.pointerId === nativeId) {
      nativeId = undefined
      target.nativeEnd(true)
    }
  }, listen)

  for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
    host.addEventListener(type, event => { if (!isEditingText(event)) consume(event) }, capture)
  }
  // Leafer also listens for pointerleave directly on its canvas.
  host.addEventListener('pointerleave', event => {
    target.hover()
    if (event.pointerType === 'touch') event.stopPropagation()
  }, capture)
  host.addEventListener('selectstart', event => {
    if (!isEditingText(event)) consume(event)
  }, capture)
  host.addEventListener('wheel', event => {
    if (isEditingText(event)) return
    consume(event)
    if (active || nativeId !== undefined || fingers.size) return
    const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? host.clientHeight : 1
    const view = target.getViewport()
    const cursor = local(event)
    const next = event.ctrlKey || event.metaKey
      ? zoomAt(view, cursor, view.zoom * Math.exp(-event.deltaY * factor / 230))
      : { ...view, x: view.x - event.deltaX * factor, y: view.y - event.deltaY * factor }
    target.setViewport(next, cursor)
  }, capture)

  host.addEventListener('keydown', event => {
    if (isEditingText(event) || event.target !== host) return
    if (event.code === 'Space') {
      space = true
      event.preventDefault()
    } else if (event.key === 'Escape' && (active || nativeId !== undefined)) {
      event.preventDefault()
      cancel()
    } else if (!active && nativeId === undefined) target.key(event)
  }, capture)
  win.addEventListener('keydown', event => {
    if (event.key === 'Alt' && !isEditingText(event)) target.bypass(true)
  }, capture)
  // Card switches leave focus on the tab. Keep shortcuts local to this
  // workspace and leave text fields and PDF selections to the browser.
  const workspace = host.closest('.document-pane')
  const cardFocus = () => {
    const field = doc.activeElement
    return field === host || (field && workspace?.contains(field) &&
      field.matches('.pane-tabs button, .card-editor button'))
  }
  doc.addEventListener('keydown', event => {
    if (event.defaultPrevented || !cardFocus() || active || nativeId !== undefined || isEditingText(event)) return
    if ((event.ctrlKey || event.metaKey) && ['c', 'x', 'z', 'y'].includes(event.key.toLowerCase())) target.key(event)
  }, listen)
  for (const type of ['copy', 'cut', 'paste'] as const) {
    doc.addEventListener(type, event => {
      if (event.defaultPrevented || !cardFocus() || isEditingText(event) || active || nativeId !== undefined) return
      if (event.type !== 'paste' && doc.getSelection()?.toString()) return
      target.clipboard(event)
    }, listen)
  }
  win.addEventListener('keyup', event => {
    if (event.code === 'Space') space = false
    if (event.key === 'Alt') target.bypass(false)
  }, capture)
  win.addEventListener('blur', () => {
    target.bypass(false)
    space = false
    if (active?.inkEnd && target.liveInk()) finishGesture(false)
    cancel()
  }, listen)
  host.addEventListener('blur', () => { space = false }, listen)

  function complete() {
    flush()
    finishDrag(false)
    fingers.clear()
    if (active?.inkEnd) finishGesture(false)
    if (nativeId !== undefined) {
      nativeId = undefined
      target.nativeEnd(false)
    }
  }

  return { cancel, flush, complete, shiftHeld: () => nativeId !== undefined && shift, destroy() { cancel(); events.abort() } }
}
