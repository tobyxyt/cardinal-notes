import { useEffect, useEffectEvent, useRef, useState, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { usePaperScale } from '../cards/PaperScale'
import { ptToUnits, unitsToMm } from '../editor/paper'
import { regionSize } from './pdfRegion'
import { attachPdfZoom } from './pdfPinch'
import { FLUSH_VIEWS, checkpointView, type PdfView } from '../workspace/workspaceStorage'
import WorkspaceIcon from '../WorkspaceIcon'
import { AnnotationEditorType, AnnotationMode } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { EventBus, LinkTarget, PDFFindController, PDFLinkService, PDFViewer, type PDFPageView } from 'pdfjs-dist/legacy/web/pdf_viewer.mjs'
import 'pdfjs-dist/legacy/web/pdf_viewer.css'
import type { PDFDocumentProxy } from 'pdfjs-dist/types/src/display/api'
import { acquirePdfDocument, pdfAssetUrl } from './pdfDocument'
import type { PdfLink, PdfDestination, PdfRegion, PdfRegionMode, PdfRegionReference } from './pdfRegion'
import PdfRegionMarks from './PdfRegionMarks'
import PdfViewerTools from './PdfViewerTools'
import './pdfViewer.css'
import { pdfPageGeometry } from './pdfRegionGeometry'
import { usePdfRegionSelection } from './usePdfRegionSelection'

export type PdfViewerSession = { viewer: PDFViewer; document: PDFDocumentProxy; links: PDFLinkService }

type PdfViewerReaderProps = {
  id: string
  workspaceId: string
  initialView?: PdfView
  onReadingChange: (pdfId: string, view: PdfView) => void
  editingRegion: PdfRegion | null
  selectionMode: PdfRegionMode | null
  onCancelSelection: () => void
  onConfirmRegion: (region: PdfRegion, create: boolean, originalScale?: number) => void
  onConfirmLink: (link: PdfLink) => void
  references: PdfRegionReference[]
  destination: PdfDestination | null
  onOpenCard: (cardId: string) => void
}

function tapAction(event: PointerEvent<HTMLButtonElement>, action: () => void) {
  if (event.pointerType !== 'touch' || !event.isPrimary) return
  const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
  if (event.clientX >= left && event.clientX <= right && event.clientY >= top && event.clientY <= bottom) {
    action()
  }
}

export default function PdfViewerReader({
  id, workspaceId, initialView, onReadingChange, selectionMode, editingRegion, onCancelSelection, onConfirmRegion, onConfirmLink, references, destination, onOpenCard,
}: PdfViewerReaderProps) {
  const container = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<PDFViewer | null>(null)
  const [pageNumber, setPageNumber] = useState(1)
  const display = usePaperScale()
  const [originalSize, setOriginalSize] = useState(false)
  const [scale, setScale] = useState<number | null>(null)
  const [session, setSession] = useState<PdfViewerSession | null>(null)
  const ready = session !== null
  const [error, setError] = useState('')
  const confirmedRegion = useRef<PdfRegion | null>(null)
  const initial = useRef({ view: initialView, destination })

  useEffect(() => {
    const element = container.current!
    const controller = new AbortController()
    const { signal } = controller
    const eventBus = new EventBus()
    const links = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK })
    const options = {
      container: element,
      eventBus,
      abortSignal: signal,
      linkService: links,
      findController: new PDFFindController({ eventBus, linkService: links }),
      annotationMode: AnnotationMode.ENABLE,
      imageResourcesPath: pdfAssetUrl + 'images/',
      annotationEditorMode: AnnotationEditorType.DISABLE,
      enablePermissions: true,
      enableAutoLinking: false,
      maxCanvasPixels: 4_194_304,
      maxCanvasDim: 4096,
      enableDetailCanvas: true,
    }
    const viewer = new PDFViewer(options)
    viewerRef.current = viewer
    links.setViewer(viewer)
    attachPdfZoom(element, viewer, signal)

    const { view: saved, destination: initialDestination } = initial.current
    const savedScale = saved?.scale ?? 'page-width'
    let restored = false
    let latest: PdfView | undefined
    let saveTimer: number | undefined
    function flushView() {
      if (saveTimer === undefined) return
      window.clearTimeout(saveTimer)
      saveTimer = undefined
      if (latest) onReadingChange(id, latest)
    }
    function scrollToView({ page, left, top }: PdfView) {
      viewer.scrollPageIntoView({
        pageNumber: page, destArray: [null, { name: 'XYZ' }, left, top, null],
        ignoreDestinationZoom: true, allowNegativeOffset: true,
      })
    }
    function checkpoint() {
      if (!latest) return
      checkpointView({ workspaceId, pdfId: id, view: latest })
      flushView()
    }
    window.addEventListener(FLUSH_VIEWS, flushView, { signal })
    window.addEventListener('pagehide', checkpoint, { signal })
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') checkpoint()
    }, { signal })
    eventBus.on('updateviewarea', ({ location }: { location: { pageNumber: number; left: number; top: number } }) => {
      if (!restored) return
      const scale = viewer.currentScaleValue
      let { pageNumber: page, left, top } = location
      // PDF.js reports the first partly visible page as the scroll anchor. Keep the
      // current page when it differs, using the same origin in that page's coordinates.
      const current = viewer.currentPageNumber
      const currentView: PDFPageView | undefined = viewer.getPageView(current - 1)
      if (current !== page && currentView?.pdfPage) {
        const { div } = currentView
        page = current
        const point = currentView.getPagePoint(
          element.scrollLeft - div.offsetLeft - div.clientLeft,
          element.scrollTop - div.offsetTop - div.clientTop,
        )
        left = point[0]
        top = point[1]
      }
      latest = {
        page,
        left: Math.round(left),
        top: Math.round(top),
        scale: scale === 'page-width' || scale === 'page-fit' ? scale : viewer.currentScale,
        ...(viewer.pagesRotation ? { rotation: viewer.pagesRotation } : {}),
        at: Date.now(),
      }
      if (saveTimer === undefined) saveTimer = window.setTimeout(flushView, 650)
    }, { signal })
    eventBus.on('pagesinit', () => {
      if (saved?.rotation) viewer.pagesRotation = saved.rotation
      viewer.currentScaleValue = String(savedScale)
    }, { signal })
    eventBus.on('pagechanging', ({ pageNumber }: { pageNumber: number }) => setPageNumber(pageNumber), { signal })
    eventBus.on('scalechanging', ({ scale }: { scale: number }) => setScale(scale), { signal })
    eventBus.on('pagerendered', ({ error, pageNumber }: { error?: Error; pageNumber: number }) => {
      if (error) setError(`无法显示第 ${pageNumber} 页。`)
    }, { signal })

    // Fit once resizing settles instead of recalculating page scales for every drag frame.
    let fitTimer: number | undefined
    const resize = new ResizeObserver(() => {
      window.clearTimeout(fitTimer)
      fitTimer = window.setTimeout(() => {
        const scale = viewer.currentScaleValue
        if (scale === 'page-width' || scale === 'page-fit') {
          const position = latest
          const previousScale = viewer.currentScale
          viewer.currentScaleValue = scale
          if (position && previousScale !== viewer.currentScale) scrollToView(position)
        }
        viewer.update()
      }, 100)
    })
    resize.observe(element)

    const source = acquirePdfDocument(id)
    async function showDocument() {
      try {
        const pdf = await source.promise
        if (signal.aborted) return
        links.setDocument(pdf)
        viewer.setDocument(pdf)
        await viewer.pagesPromise
        if (signal.aborted) return
        if (saved && !initialDestination && saved.page <= pdf.numPages) {
          // With lazy page initialization, the placeholder viewport may have the first page's size/rotation.
          const page = await pdf.getPage(saved.page)
          if (signal.aborted) return
          const pageView: PDFPageView | undefined = viewer.getPageView(saved.page - 1)
          if (pageView && !pageView.pdfPage) pageView.setPdfPage(page)
          viewer.currentPageNumber = saved.page
          viewer.currentScaleValue = String(savedScale)
          scrollToView(saved)
        }
        restored = true
        viewer.update()
        setSession({ viewer, document: pdf, links })
      } catch (error) {
        if (!signal.aborted) {
          console.error('Could not open the PDF', error)
          setError('无法打开 PDF，请检查文件或重新打开阅读视图。')
        }
      }
    }
    void showDocument()

    return () => {
      flushView()
      controller.abort()
      viewer.setDocument(null)
      links.setDocument(null)
      resize.disconnect()
      window.clearTimeout(fitTimer)
      viewerRef.current = null
      source.release()
    }
  }, [id, workspaceId])

  const pickingPage = selectionMode === 'page'
  const pickingPoint = selectionMode === 'link'
  const drawing = pickingPage || pickingPoint ? null : selectionMode
  const confirmPoint = useEffectEvent(onConfirmLink)

  useEffect(() => {
    const surface = container.current
    if (!pickingPoint || !session || !surface) return
    const controller = new AbortController()
    const { signal } = controller
    // Keep the exact PDF coordinate from pointer-down, but only commit a tap.
    // Native scrolling, a second finger or a drag disqualifies the gesture.
    let tap: { pointer: number; left: number; top: number; link: PdfLink } | undefined
    const cancel = () => { tap = undefined }
    function checkMotion(event: globalThis.PointerEvent) {
      if (tap?.pointer !== event.pointerId) return
      const tolerance = event.pointerType === 'touch' ? 8 : 4
      if (Math.hypot(event.clientX - tap.left, event.clientY - tap.top) > tolerance) cancel()
    }
    surface.addEventListener('pointerdown', event => {
      cancel()
      if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return
      const pageNumber = Number(event.target.closest<HTMLElement>('.page[data-page-number]')?.dataset.pageNumber)
      if (!pageNumber) return
      const geometry = pdfPageGeometry(session.viewer, pageNumber)
      if (!geometry) return
      const { bounds, viewport } = geometry
      const { clientX: left, clientY: top, pointerId: pointer } = event
      if (left < bounds.left || left > bounds.right || top < bounds.top || top > bounds.bottom) return
      const [x,y] = viewport.convertToPdfPoint(
        (left - bounds.left) * viewport.width / bounds.width,
        (top - bounds.top) * viewport.height / bounds.height,
      )
      tap = { pointer, left, top, link: { kind: 'position', pdfId: id, pageNumber, x, y } }
      surface.setPointerCapture(pointer)
    }, { capture: true, signal })
    surface.addEventListener('pointermove', checkMotion, { signal })
    surface.addEventListener('pointerup', event => {
      checkMotion(event)
      if (tap?.pointer !== event.pointerId) return
      const { link } = tap
      cancel()
      confirmPoint(link)
    }, { signal })
    for (const name of ['scroll', 'pointercancel', 'lostpointercapture', 'contextmenu']) {
      surface.addEventListener(name, cancel, { signal })
    }
    return () => controller.abort()
  }, [pickingPoint, session, id])

  const { region, outline } = usePdfRegionSelection(id, drawing, container, viewerRef, editingRegion, ready)

  // PDF.js applies 96/72 and UserUnit to its viewport. Selection coordinates
  // are raw PDF user units, so apply both once when placing the crop.
  const sourceScale = region ? ptToUnits(viewerRef.current?.getPageView(region.pageNumber - 1)?.pdfPage?.userUnit ?? 1) : 1
  const sourceSize = region && regionSize(region)
  function confirm(region: PdfRegion, create = false) {
    // A touch release can be followed by a synthesized click.
    if (confirmedRegion.current === region) return
    confirmedRegion.current = region
    onConfirmRegion(region, create, originalSize && selectionMode === 'insert' ? sourceScale : undefined)
  }

  return (
    <div className="pdf-reader" data-actual-size={scale !== null && Math.abs(scale - display.factor) < 1e-6 || undefined}>
      <div className="pdf-tools">
        <div className="zoom-tools" role="group" aria-label="页面缩放">
          <button type="button" className="tool-button" aria-label="缩小" title="缩小"
            disabled={!ready} onClick={() => viewerRef.current?.decreaseScale()}>
            <WorkspaceIcon name="minus" />
          </button>
          <button type="button" className="text-button zoom-value" aria-label="缩放比例" disabled={!ready}
            title={display.mode === 'unknown' ? '100%（请在画布设置中校准屏幕）' : '实际大小'}
            onClick={() => { if (viewerRef.current) viewerRef.current.currentScale = display.factor }}>
            {scale === null ? '—' : Math.max(1, Math.round(scale / display.factor * 100)) + '%'}
          </button>
          <button type="button" className="tool-button" aria-label="放大" title="放大"
            disabled={!ready} onClick={() => viewerRef.current?.increaseScale()}>
            <WorkspaceIcon name="plus" />
          </button>
          <button type="button" className="tool-button fit-tool" aria-label="适应宽度" title="适应宽度"
            disabled={!ready} onClick={() => {
              if (viewerRef.current) viewerRef.current.currentScaleValue = 'page-width'
            }}>
            <WorkspaceIcon name="fit" />
          </button>
        </div>
        {selectionMode && (
          <div className="selection-actions">
            {selectionMode === 'insert' && sourceSize && <label className="region-size">
              <input type="checkbox" checked={originalSize} onChange={event => setOriginalSize(event.target.checked)} />
              保持原始尺寸
              <span>{+unitsToMm(sourceSize.width * sourceScale).toFixed(1)} × {+unitsToMm(sourceSize.height * sourceScale).toFixed(1)} mm</span>
            </label>}
            {pickingPage ? (
              <button type="button" className="text-button primary-tool" disabled={!ready}
                onClick={() => onConfirmLink({ kind: 'page', pdfId: id, pageNumber: viewerRef.current!.currentPageNumber })}>链接第 {pageNumber} 页</button>
            ) : region ? (
              <button
                type="button"
                className="text-button primary-tool"
                onClick={() => confirm(region)}
                onPointerUp={(event) => tapAction(event, () => confirm(region))}
              >
                {selectionMode === 'edit' ? '确认修改' : '插入当前 Card'}
              </button>
            ) : <span role="status">{pickingPoint ? '点选 PDF 上的位置' : '在单页内拖动选区'}</span>}
            {selectionMode === 'insert' && region && <button className="text-button" onClick={() => confirm(region, true)}>创建 Card</button>}
            <button
              type="button"
              className="text-button"
              onClick={onCancelSelection}
              onPointerUp={(event) => tapAction(event, onCancelSelection)}
            >
              {pickingPage || pickingPoint ? '取消链接' : '取消选区'}
            </button>
          </div>
        )}
        {error ? <span role="alert">{error}</span> : !ready && <span role="status">正在打开 PDF…</span>}
      </div>
      {session && <PdfViewerTools session={session} selecting={drawing !== null} />}
      <div className="pdf-scroll-area">
        <div
          className="pdf-scroll"
          data-selecting={pickingPage ? undefined : selectionMode || undefined}
          ref={container}
          role="region"
          aria-label="PDF 页面"
          tabIndex={0}
        >
          <div className="pdfViewer" />
        </div>
        <PdfRegionMarks
          references={references}
          destination={destination}
          ready={ready}
          selecting={selectionMode !== null}
          surfaceRef={container}
          viewerRef={viewerRef}
          onOpenCard={onOpenCard}
        />
        {outline && createPortal(<div className="pdf-region-outline" style={outline.style} aria-hidden="true">
          {selectionMode === 'edit' && [0, 50, 100].flatMap(x => [0, 50, 100].map(y =>
            x === 50 && y === 50 ? null : <i key={x + '-' + y} style={{ left: x + '%', top: y + '%' }} />))}
        </div>, outline.host)}
      </div>
    </div>
  )
}
