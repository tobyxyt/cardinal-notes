import type { PDFViewer } from 'pdfjs-dist/legacy/web/pdf_viewer.mjs'

type Grip = { x: number; y: number; span: number }

export function attachPdfPinch(surface: HTMLElement, viewer: PDFViewer, signal: AbortSignal) {
  let start: Grip | undefined, previous: Grip | undefined, latest: Grip | undefined
  let scale = 1, frame = 0
  let anchor: { page: HTMLElement; x: number; y: number } | undefined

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
    const dx = latest.x - previous.x, dy = latest.y - previous.y
    // PDF.js expects the origin relative to the container's offset parent.
    if (factor === 1) viewer.panBy(dx, dy)
    else viewer.updateScale({
      scaleFactor: factor, drawingDelay: 140,
      origin: [surface.offsetLeft + previous.x, surface.offsetTop + previous.y],
      pan: [dx, dy],
    })
    // A fitted page can have centered margins which disappear during zoom.
    // Correct for the actual page layout, including rounded CSS dimensions.
    if (anchor) {
      const box = anchor.page.getBoundingClientRect()
      const origin = surface.getBoundingClientRect()
      surface.scrollBy({
        left: box.left + box.width * anchor.x - origin.left - latest.x,
        top: box.top + box.height * anchor.y - origin.top - latest.y,
        behavior: 'instant',
      })
    }
    previous = latest
  }

  function finish() {
    if (frame) {
      cancelAnimationFrame(frame)
      apply()
    }
    anchor = start = previous = latest = undefined
  }

  const opts = { signal, passive: false }
  surface.addEventListener('touchstart', event => {
    finish()
    if (event.touches.length !== 2 || !viewer.pdfDocument) return
    if (!Array.from(event.touches).every(t => surface.contains(t.target as Node))) return
    if (event.cancelable) event.preventDefault()
    start = previous = measure(event.touches)
    scale = viewer.currentScale
    const origin = surface.getBoundingClientRect()
    const x = origin.left + start.x, y = origin.top + start.y
    const page = document.elementFromPoint(x, y)?.closest<HTMLElement>('.page')
    if (page && surface.contains(page)) {
      const box = page.getBoundingClientRect()
      anchor = { page, x: (x - box.left) / box.width, y: (y - box.top) / box.height }
    }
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
