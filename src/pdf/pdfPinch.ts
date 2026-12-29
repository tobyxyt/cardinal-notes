import type { PDFViewer } from 'pdfjs-dist/legacy/web/pdf_viewer.mjs'

type Grip = { x: number; y: number; span: number }
type Anchor = { page: HTMLElement; x: number; y: number }

export function attachPdfZoom(surface: HTMLElement, viewer: PDFViewer, signal: AbortSignal) {
  let start: Grip | undefined, previous: Grip | undefined, latest: Grip | undefined
  let scale = 1, frame = 0
  let anchor: Anchor | undefined

  function anchorAt(x: number, y: number): Anchor | undefined {
    const page = document.elementFromPoint(x, y)?.closest<HTMLElement>('.page')
    if (!page || !surface.contains(page)) return
    const box = page.getBoundingClientRect()
    return { page, x: (x - box.left) / box.width, y: (y - box.top) / box.height }
  }

  function measure(touches: TouchList): Grip {
    const [a, b] = [touches[0], touches[1]]
    const rect = surface.getBoundingClientRect()
    return {
      x: (a.clientX + b.clientX) / 2 - rect.left,
      y: (a.clientY + b.clientY) / 2 - rect.top,
      span: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
    }
  }

  function apply() {
    frame = 0
    if (!start || !latest || !previous) return
    const factor = scale * latest.span / start.span / viewer.currentScale
    zoomAt(factor, previous.x, previous.y, anchor, latest.x - previous.x, latest.y - previous.y)
    previous = latest
  }

  function zoomAt(factor: number, x: number, y: number, point?: Anchor, dx = 0, dy = 0) {
    // PDF.js expects the origin relative to the container's offset parent.
    if (factor === 1) viewer.panBy(dx, dy)
    else viewer.updateScale({
      scaleFactor: factor, drawingDelay: 140,
      origin: [surface.offsetLeft + x, surface.offsetTop + y],
      pan: [dx, dy],
    })
    // A fitted page can have centered margins which disappear during zoom.
    // Correct for the actual page layout, including rounded CSS dimensions.
    if (point) {
      const box = point.page.getBoundingClientRect()
      const origin = surface.getBoundingClientRect()
      surface.scrollBy({
        left: box.left + box.width * point.x - origin.left - x - dx,
        top: box.top + box.height * point.y - origin.top - y - dy,
        behavior: 'instant',
      })
    }
  }

  function finish() {
    if (frame) {
      cancelAnimationFrame(frame)
      apply()
    }
    anchor = start = previous = latest = undefined
  }

  const opts = { signal, passive: false }
  surface.addEventListener('wheel', event => {
    if (!event.ctrlKey && !event.metaKey) return
    event.preventDefault()
    if (start || !viewer.pdfDocument || !event.deltaY) return
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? surface.clientHeight : 1
    const rect = surface.getBoundingClientRect()
    zoomAt(Math.exp(-event.deltaY * unit / 230), event.clientX - rect.left, event.clientY - rect.top,
      anchorAt(event.clientX, event.clientY))
  }, opts)
  surface.addEventListener('touchstart', event => {
    finish()
    if (event.touches.length !== 2 || !viewer.pdfDocument) return
    if (!Array.from(event.touches).every(t => surface.contains(t.target as Node))) return
    if (event.cancelable) event.preventDefault()
    start = previous = measure(event.touches)
    scale = viewer.currentScale
    const origin = surface.getBoundingClientRect()
    anchor = anchorAt(origin.left + start.x, origin.top + start.y)
  }, opts)
  surface.addEventListener('touchmove', event => {
    if (!start || event.touches.length !== 2) return
    if (event.cancelable) event.preventDefault()
    latest = measure(event.touches)
    if (!frame) frame = requestAnimationFrame(apply)
  }, opts)
  surface.addEventListener('touchend', finish, { signal })
  surface.addEventListener('touchcancel', finish, { signal })
  signal.addEventListener('abort', () => cancelAnimationFrame(frame), { once: true })
}
