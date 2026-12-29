import { useEffect, useState, type RefObject } from 'react'
import type { PDFViewer } from 'pdfjs-dist/legacy/web/pdf_viewer.mjs'
import type { PdfRegion, PdfRegionMode } from './pdfRegion'

import { pageOverlay, pdfPageGeometry, projectPdfRegion, type PdfPageGeometry } from './pdfRegionGeometry'

type Outline = ReturnType<typeof projectPdfRegion>

export function usePdfRegionSelection(
  pdfId: string,
  mode: Exclude<PdfRegionMode, 'page' | 'link'> | null,
  container: RefObject<HTMLDivElement | null>,
  viewerRef: RefObject<PDFViewer | null>,
  initial: PdfRegion | null,
  ready: boolean,
) {
  const [region, setRegion] = useState<PdfRegion | null>(null)
  const [outline, setOutline] = useState<ReturnType<typeof pageOverlay>>(null)

  useEffect(() => {
    setRegion(null)
    setOutline(null)
    const surface = container.current
    const viewer = viewerRef.current
    if (!mode || !surface || !viewer || !ready || (mode === 'edit' && initial?.pdfId !== pdfId)) return

    const controller = new AbortController()
    const { signal } = controller
    let draft = mode === 'edit' ? initial : null
    let previous = draft
    let edit: { before: PdfRegion; rect: Outline; x: number; y: number; horizontal: number; vertical: number } | null = null
    let drag: { id: number; pageNumber: number; rotation: number; x: number; y: number } | null = null

    function pdfPoint(event: PointerEvent, geometry: PdfPageGeometry) {
      const { bounds, viewport } = geometry
      const x = Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width))
      const y = Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height))
      return viewport.convertToPdfPoint(x * viewport.width, y * viewport.height)
    }

    function projectedOutline(): Outline | null {
      if (!draft) return null
      const geometry = pdfPageGeometry(viewer!, draft.pageNumber)
      return geometry ? projectPdfRegion(draft, geometry, surface!.getBoundingClientRect()) : null
    }

    function redraw() {
      setOutline(draft && pageOverlay(viewer!, draft))
    }

    function onDown(event: PointerEvent) {
      // A second finger changes the gesture to zoom. Restore the last
      // confirmed rectangle instead of finishing a selection under the pinch.
      if (event.pointerType === 'touch' && !event.isPrimary && drag) {
        const { id } = drag
        drag = edit = null
        draft = previous
        if (surface!.hasPointerCapture(id)) surface!.releasePointerCapture(id)
        setRegion(draft)
        redraw()
        return
      }
      if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return
      if (drag) return
      previous = draft
      if (mode === 'edit' && draft) {
        const rect = projectedOutline()
        if (!rect) return
        const origin = surface!.getBoundingClientRect()
        const x = event.clientX - origin.left - rect.left, y = event.clientY - origin.top - rect.top
        const radius = event.pointerType === 'touch' ? 18 : 10
        if (x < -radius || y < -radius || x > rect.width + radius || y > rect.height + radius) return
        const edge = (n: number, size: number) => {
          const margin = Math.min(radius, size / 3)
          return n <= margin ? -1 : n >= size - margin ? 1 : 0
        }
        edit = { before: draft, rect, x: event.clientX, y: event.clientY,
          horizontal: edge(x, rect.width), vertical: edge(y, rect.height) }
        drag = { id: event.pointerId, pageNumber: draft.pageNumber, rotation: draft.rotation, x, y }
        event.stopPropagation()
        surface!.setPointerCapture(event.pointerId)
        setRegion(null)
        return
      }
      const pageNumber = Number(event.target.closest('.page[data-page-number]')?.getAttribute('data-page-number'))
      const geometry = pdfPageGeometry(viewer!, pageNumber)
      if (!geometry) return
      const { bounds, viewport } = geometry
      if (event.clientX < bounds.left || event.clientX > bounds.right ||
          event.clientY < bounds.top || event.clientY > bounds.bottom) return
      event.stopPropagation()
      surface!.setPointerCapture(event.pointerId)
      const [x, y] = pdfPoint(event, geometry)
      drag = { id: event.pointerId, pageNumber, rotation: viewport.rotation, x, y }
      draft = null
      setRegion(null)
      redraw()
    }

    function onMove(event: PointerEvent) {
      if (!drag || drag.id !== event.pointerId) return
      const geometry = pdfPageGeometry(viewer!, drag.pageNumber)
      if (!geometry) return
      if (edit) {
        const { bounds, viewport } = geometry
        const origin = surface!.getBoundingClientRect()
        const { rect, horizontal, vertical } = edit
        const axis = (start: number, size: number, delta: number, limit: number, edge: number) => {
          let end = start + size
          if (edge < 0) start = Math.max(0, Math.min(end - 4, start + delta))
          if (edge > 0) end = Math.min(limit, Math.max(start + 4, end + delta))
          if (!horizontal && !vertical) {
            start = Math.max(0, Math.min(limit - size, start + delta))
            end = start + size
          }
          return [start, end]
        }
        const [l, r] = axis(rect.left + origin.left - bounds.left, rect.width, event.clientX - edit.x, bounds.width, horizontal)
        const [t, b] = axis(rect.top + origin.top - bounds.top, rect.height, event.clientY - edit.y, bounds.height, vertical)
        const [x1, y1] = viewport.convertToPdfPoint(l * viewport.width / bounds.width, t * viewport.height / bounds.height)
        const [x2, y2] = viewport.convertToPdfPoint(r * viewport.width / bounds.width, b * viewport.height / bounds.height)
        draft = { ...edit.before, xMin: Math.min(x1, x2), yMin: Math.min(y1, y2),
          xMax: Math.max(x1, x2), yMax: Math.max(y1, y2) }
        redraw()
        return
      }
      const [x, y] = pdfPoint(event, geometry)
      draft = {
        pdfId,
        pageNumber: drag.pageNumber,
        rotation: drag.rotation,
        xMin: Math.min(drag.x, x),
        yMin: Math.min(drag.y, y),
        xMax: Math.max(drag.x, x),
        yMax: Math.max(drag.y, y),
      }
      redraw()
    }

    function onUp(event: PointerEvent) {
      if (drag?.id !== event.pointerId) return
      onMove(event)
      const box = projectedOutline()
      if (!box || box.width < 3.99 || box.height < 3.99) draft = edit?.before ?? null
      edit = null
      drag = null
      setRegion(draft)
      redraw()
    }

    function onCancel(event: PointerEvent) {
      if (drag?.id !== event.pointerId) return
      drag = null
      draft = previous
      edit = null
      setRegion(draft)
      redraw()
    }

    setRegion(draft)
    redraw()
    surface.addEventListener('pointerdown', onDown, { capture: true, signal })
    surface.addEventListener('pointermove', onMove, { signal })
    surface.addEventListener('pointerup', onUp, { signal })
    surface.addEventListener('pointercancel', onCancel, { signal })
    surface.addEventListener('lostpointercapture', onCancel, { signal })
    viewer.eventBus.on('pagerender', redraw, { signal })
    viewer.eventBus.on('pagerendered', redraw, { signal })
    viewer.eventBus.on('rotationchanging', redraw, { signal })

    return () => {
      controller.abort()
      if (drag && surface.hasPointerCapture(drag.id)) surface.releasePointerCapture(drag.id)
    }
  }, [pdfId, mode, container, viewerRef, initial, ready])

  return mode ? { region, outline } : { region: null, outline: null }
}
