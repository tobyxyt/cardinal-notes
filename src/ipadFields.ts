export type PastePayload = { token?: string; text?: string; html?: string; image?: string }
type Field = HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement
const targets = new WeakMap<HTMLButtonElement, (payload: PastePayload) => void>()

export function pasteTarget(receive: (payload: PastePayload) => void) {
  return (button: HTMLButtonElement | null) => {
    if (!button) return
    targets.set(button, receive)
    return () => { targets.delete(button) }
  }
}

export function pasteBridge() {
  return (window as FieldWindow).webkit?.messageHandlers?.cardinalPaste
}
type FieldWindow = Window & {
  webkit?: { messageHandlers?: {
    cardinalPaste?: { postMessage: (data: number[][] | PastePayload | 'reset') => Promise<unknown> }
    cardinalFields?: { postMessage: (frames: number[][]) => void } } }
  cardinalReceivePaste?: (id: number, payload: PastePayload) => void
  cardinalFocusField?: (id: number, x: number, y: number) => void
}

// Only the iPad shell installs this handler. Canvas text is created and focused
// in the drawing gesture and must never be covered by an entry button.
export function installIpadFields() {
  const host = window as FieldWindow
  const bridge = host.webkit?.messageHandlers?.cardinalFields
  if (!bridge) return

  const paste = pasteBridge()
  // A reloaded web document has no in-memory copy from the previous page.
  if (paste) void paste.postMessage('reset').catch(() => {})
  const selector = 'input:not([type]),input[type=text],input[type=search],input[type=number],textarea' + (paste ? ',button[data-paste]' : '')
  const ids = new WeakMap<Field, number>()
  const viewport = window.visualViewport
  let next = 0
  let pending = false
  let previous = ''

  function schedule() {
    if (pending) return
    pending = true
    requestAnimationFrame(sync)
  }

  const sizes = new ResizeObserver(schedule)
  let observed = new Set<Element>()
  function sync() {
    pending = false
    const width = viewport?.width ?? innerWidth
    const left = viewport?.offsetLeft ?? 0
    const top = viewport?.offsetTop ?? 0
    const frames: number[][] = []
    const buttons: number[][] = []
    const live = new Set<Element>()
    for (const field of document.querySelectorAll<Field>(selector)) {
      for (let node: Element | null = field; node && !live.has(node); node = node.parentElement) {
        live.add(node)
        if (!observed.has(node)) sizes.observe(node)
      }
      if (field.matches(':disabled') || !width) continue
      if (!(field instanceof HTMLButtonElement) &&
        (field.readOnly || (document.hasFocus() && document.activeElement === field))) continue
      const box = field.getBoundingClientRect()
      let x = Math.max(left, box.left), y = Math.max(top, box.top)
      let right = Math.min(left + width, box.right)
      let bottom = Math.min(top + (viewport?.height ?? innerHeight), box.bottom)
      // Clip scrolled toolbars and dialogs before handing rectangles to UIKit.
      for (let node = field.parentElement; node && right > x && bottom > y; node = node.parentElement) {
        const style = getComputedStyle(node)
        if (style.overflowX === 'visible' && style.overflowY === 'visible') continue
        const bounds = node.getBoundingClientRect()
        if (style.overflowX !== 'visible') {
          x = Math.max(x, bounds.left)
          right = Math.min(right, bounds.right)
        }
        if (style.overflowY !== 'visible') {
          y = Math.max(y, bounds.top)
          bottom = Math.min(bottom, bounds.bottom)
        }
      }
      if (right <= x || bottom <= y || !field.contains(document.elementFromPoint((x + right)/2, (y + bottom)/2))) continue
      if (!ids.has(field)) ids.set(field, ++next)
      // Use one scale for both axes. Keyboard presentation changes viewport
      // height independently of the WKWebView's bounds.
      const rect = [ids.get(field)!, (x-left)/width, (y-top)/width, (right-x)/width, (bottom-y)/width]
      if (field instanceof HTMLButtonElement) buttons.push([...rect, Number(field.dataset.paste === 'label')])
      else frames.push(rect)
    }
    for (const node of observed) if (!live.has(node)) sizes.unobserve(node)
    observed = live
    const key = JSON.stringify([innerWidth, width, frames, buttons])
    if (key !== previous) {
      previous = key
      bridge!.postMessage(frames)
      if (paste) void paste.postMessage(buttons).then(() => {
        if (key !== previous) return
        for (const field of document.querySelectorAll<HTMLButtonElement>('button[data-paste]')) {
          field.toggleAttribute('data-native-paste', buttons.some(row => row[0] === ids.get(field)))
        }
      }).catch(() => {
        document.querySelectorAll('[data-native-paste]').forEach(node => node.removeAttribute('data-native-paste'))
      })
    }
  }

  if (paste) host.cardinalReceivePaste = (id, payload) => {
    for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-paste]')) {
      if (ids.get(button) !== id || !button.getClientRects().length) continue
      const box = button.getBoundingClientRect()
      if (button.contains(document.elementFromPoint(box.x + box.width/2, box.y + box.height/2))) {
        targets.get(button)?.(payload)
      }
      break
    }
  }

  host.cardinalFocusField = (id, x, y) => {
    const width = viewport?.width ?? innerWidth
    const target = document.elementFromPoint(x*width + (viewport?.offsetLeft ?? 0), y*width + (viewport?.offsetTop ?? 0))
    // The dialog may have moved or been replaced between touch-down and release.
    if ((target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)
      && ids.get(target) === id && target.matches(selector) && !target.matches(':disabled,:focus') && !target.readOnly) {
      target.focus()
    }
    schedule()
  }

  // Ignore canvas transforms, ink updates and PDF text spans. No polling.
  new MutationObserver(records => {
    for (const record of records) {
      if (observed.has(record.target as Element) || record.target instanceof HTMLDialogElement ||
        [...record.addedNodes].some(node => node instanceof Element && (node.matches(selector) || node.querySelector(selector)))) {
        schedule()
        return
      }
    }
  }).observe(document.body, { subtree: true, childList: true, attributes: true,
    attributeFilter: ['class', 'hidden', 'open', 'disabled', 'readonly', 'type', 'inert'] })
  for (const event of ['focus', 'blur', 'resize', 'transitionend', 'animationend']) window.addEventListener(event, schedule, true)
  document.addEventListener('scroll', event => {
    if (event.target === document || observed.has(event.target as Element)) schedule()
  }, true)
  viewport?.addEventListener('resize', schedule)
  viewport?.addEventListener('scroll', schedule)
  schedule()
}
