import { paperColor } from './appearance.js'
import type { Point, Transform } from './document.js'
import type { Viewport } from './input.js'
import type { TextData } from './objects.js'

function caret(field: HTMLElement, point?: Point) {
  const doc = field.ownerDocument
  const range = doc.createRange()
  range.selectNodeContents(field)
  range.collapse(false)
  if (point) {
    const { x, y } = point
    const pos = doc.caretPositionFromPoint?.(x, y)
    const fallback = !pos && doc.caretRangeFromPoint?.(x, y)
    const node = pos?.offsetNode ?? (fallback && fallback.startContainer)
    if (node && field.contains(node)) {
      range.setStart(node, pos?.offset ?? (fallback ? fallback.startOffset : 0))
      range.collapse(true)
    }
  }
  const selection = doc.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

// Mount and focus inside the initiating pointer/touch handler, before any async
// state update. WebKit needs the live gesture to present the software keyboard.
export function openText(host: HTMLElement, data: TextData, transform: Transform, view: Viewport,
                         point: Point | undefined, save: (text: string, final: boolean) => void) {
  const field = host.ownerDocument.createElement('div')
  field.className = 'card-text-input'
  field.setAttribute('role', 'textbox')
  field.setAttribute('aria-multiline', 'true')
  field.setAttribute('aria-label', '编辑画布文字')
  field.contentEditable = 'plaintext-only'
  field.inputMode = 'text'
  const { fontSize, color, width, align } = data
  // Use a readable native font size on iOS, then transform to document units.
  const size = Math.max(16, fontSize)
  const ratio = fontSize / size
  Object.assign(field.style, { color: paperColor(color), fontSize: size + 'px', textAlign: align ?? 'left',
    width: width ? width / ratio + 'px' : 'max-content' })
  field.textContent = data.text
  function place(v: Viewport) {
    const { x, y, scaleX, scaleY, rotation } = transform
    const s = v.zoom * ratio
    field.style.transform = 'translate(' + (v.x + x*v.zoom) + 'px,' + (v.y + y*v.zoom)
      + 'px) rotate(' + rotation + 'deg) scale(' + s*scaleX + ',' + s*scaleY + ')'
  }
  place(view)
  host.append(field)
  let done = false
  let composing = false
  let timer: number | undefined
  function read() {
    const text = field.innerText.replace(/\r/g, '')
    return text.trim() ? text : ''
  }
  function queue() {
    if (done || composing || timer !== undefined) return
    timer = window.setTimeout(() => {
      timer = undefined
      if (!done && !composing) save(read(), false)
    }, 500)
  }
  field.addEventListener('compositionstart', () => { composing = true })
  field.addEventListener('compositionend', () => { composing = false; queue() })
  field.addEventListener('input', event => {
    if (!(event as InputEvent).isComposing) queue()
  })
  function close() {
    if (done) return
    done = true
    clearTimeout(timer)
    const text = read()
    field.remove()
    save(text, true)
  }
  field.addEventListener('keydown', event => {
    event.stopPropagation()
    if (!event.isComposing && event.key === 'Escape') {
      event.preventDefault()
      close()
      host.focus({ preventScroll: true })
    }
  })
  field.addEventListener('blur', close)
  field.focus({ preventScroll: true })
  const rect = host.getBoundingClientRect()
  caret(field, point && { x: rect.left + point.x, y: rect.top + point.y })
  return { close, place, repaint: () => { field.style.color = paperColor(color) } }
}
