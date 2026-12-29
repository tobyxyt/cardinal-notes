import { useEffect, useMemo, useState, type RefObject } from 'react'
import type { PDFViewer } from 'pdfjs-dist/legacy/web/pdf_viewer.mjs'
import type { PdfDestination, PdfRegion, PdfRegionReference } from './pdfRegion'
import { createPortal } from 'react-dom'
import { pageOverlay, pdfPageGeometry, projectPdfRegion } from './pdfRegionGeometry'

type Marker = { key: string; region: PdfRegion; cards: Map<string, string> }
type Position = NonNullable<ReturnType<typeof pageOverlay>>
type PositionedMarker = { marker: Marker; position: Position }

type Props = {
  references: PdfRegionReference[]
  destination: PdfDestination | null
  ready: boolean
  selecting: boolean
  surfaceRef: RefObject<HTMLDivElement | null>
  viewerRef: RefObject<PDFViewer | null>
  onOpenCard: (cardId: string) => void
}

export default function PdfRegionMarks({
  references, destination, ready, selecting, surfaceRef, viewerRef, onOpenCard,
}: Props) {
  const markers = useMemo(() => {
    const grouped = new Map<string, Marker>()
    for (const { cardId, cardTitle, region } of references) {
      if ('kind' in region) continue
      const { pageNumber, xMin, yMin, xMax, yMax } = region
      const key = [pageNumber, xMin, yMin, xMax, yMax].join(':')
      let marker = grouped.get(key)
      if (!marker) grouped.set(key, marker = { key, region, cards: new Map() })
      marker.cards.set(cardId, cardTitle)
    }
    return grouped
  }, [references])
  const [visible, setVisible] = useState<PositionedMarker[]>([])
  const [highlight, setHighlight] = useState<PdfRegion | null>(null)
  const [highlightPosition, setHighlightPosition] = useState<Position | null>(null)
  const [chooser, setChooser] = useState<string | null>(null)

  useEffect(() => setChooser(null), [selecting, destination])

  useEffect(() => {
    const surface = surfaceRef.current
    const viewer = viewerRef.current
    setHighlight(null)
    if (!destination || !ready || !surface || !viewer) return

    if ('kind' in destination && destination.kind === 'page') {
      viewer.scrollPageIntoView({ pageNumber: destination.pageNumber })
      return
    }
    const target = destination
    const controller = new AbortController()
    let done = false
    let timeout: number | undefined
    function locate() {
      if (done) return true
      const geometry = pdfPageGeometry(viewer!, destination!.pageNumber)
      if (!geometry) return false
      done = true
      // Only a crop owns a permanent rectangle. A point gets a transient
      // highlight with a fixed screen size, even at a different zoom.
      const radius = 12 / geometry.viewport.scale
      const focus = 'kind' in target ? {
        pdfId: target.pdfId, pageNumber: target.pageNumber, rotation: geometry.viewport.rotation,
        xMin: target.x-radius, xMax: target.x+radius, yMin: target.y-radius, yMax: target.y+radius,
      } : target
      const rect = projectPdfRegion(focus, geometry, surface!.getBoundingClientRect())
      surface!.scrollBy({
        left: rect.left + rect.width / 2 - surface!.clientWidth / 2,
        top: rect.top + rect.height / 2 - surface!.clientHeight / 2,
        behavior: 'instant',
      })
      setHighlight(focus)
      timeout = window.setTimeout(() => setHighlight(null), 3200)
      return true
    }

    if (!locate()) {
      viewer.eventBus.on('pagerendered', ({ pageNumber }: { pageNumber: number }) => {
        if (pageNumber === destination.pageNumber) locate()
      }, { signal: controller.signal })
      viewer.scrollPageIntoView({ pageNumber: destination.pageNumber })
    }
    return () => {
      controller.abort()
      window.clearTimeout(timeout)
    }
  }, [destination, ready, surfaceRef, viewerRef])

  useEffect(() => {
    const surface = surfaceRef.current
    const viewer = viewerRef.current
    if (!ready || !surface || !viewer || (!markers.size && !highlight)) {
      setVisible([])
      setHighlightPosition(null)
      return
    }

    const controller = new AbortController()
    const { signal } = controller
    const pages = new Set([...markers.values()].map(({ region }) => region.pageNumber))
    if (highlight) pages.add(highlight.pageNumber)
    function refresh() {
      setVisible([...markers.values()].flatMap(marker => {
        const position = pageOverlay(viewer!, marker.region)
        return position ? [{ marker, position }] : []
      }))
      setHighlightPosition(highlight && pageOverlay(viewer!, highlight))
    }
    function renderPage({ pageNumber }: { pageNumber: number }) {
      if (pages.has(pageNumber)) refresh()
    }
    // PDF.js replaces canvas wrappers as pages leave and reenter its buffer.
    viewer.eventBus.on('pagerender', renderPage, { signal })
    viewer.eventBus.on('pagerendered', renderPage, { signal })
    viewer.eventBus.on('rotationchanging', refresh, { signal })
    refresh()
    return () => controller.abort()
  }, [markers, highlight, ready, surfaceRef, viewerRef])

  const choices = chooser && !selecting ? markers.get(chooser)?.cards : undefined

  return (
    <>
      {visible.map(({ marker, position }) => createPortal(
        <div className="pdf-history-mark" style={position.style}>
          {!selecting && (
            <button
              type="button"
              className="pdf-history-open"
              aria-label={marker.cards.size === 1 ? `打开 Card：${marker.cards.values().next().value}` : '选择引用此选区的 Card'}
              title={Array.from(marker.cards.values()).join('、')}
              onClick={() => {
                if (marker.cards.size === 1) {
                  setChooser(null)
                  onOpenCard(marker.cards.keys().next().value!)
                } else setChooser(marker.key)
              }}
            >
              ↗
            </button>
          )}
        </div>, position.host, marker.key
      ))}
      {highlightPosition && createPortal(
        <div className="pdf-jump-highlight" style={highlightPosition.style} aria-hidden="true" />, highlightPosition.host
      )}
      {choices && choices.size > 1 && (
        <div className="pdf-history-choices" role="group" aria-label="引用此选区的 Card">
          {[...choices].map(([id, title]) => (
            <button key={id} type="button" onClick={() => { setChooser(null); onOpenCard(id) }}>{title}</button>
          ))}
          <button type="button" onClick={() => setChooser(null)}>关闭</button>
        </div>
      )}
    </>
  )
}
