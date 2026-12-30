import { lazy, Suspense, useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import CardWorkspace, { type CardWorkspaceActions } from '../cards/CardWorkspace'
import { verifySavedCanvas } from '../cards/canvasPersistence'
import { loadCards, type Card } from '../cards/cardStorage'
import Library, { type LibraryDocument } from '../library/Library'
import type { PdfDestination, PdfLink, PdfRegion } from '../pdf/pdfRegion'
import type { References, Connection } from '../cards/links'
import WorkspaceLayout from '../WorkspaceLayout'
import WorkspaceNavigation from '../WorkspaceNavigation'
import { PDFS_IMPORTED, usePdfWorkspace } from '../pdf/usePdfWorkspace'
import { listPdfs } from '../pdf/pdfStorage'
import type { useWorkspaceSessions } from './useWorkspaceSessions'
import type { Page } from './useWorkspaceNavigation'
import { saveView, showPane, updateTab, pruneDocuments, type DocumentKind } from './workspaceStorage'

const PdfWorkspace = lazy(() => import('../pdf/PdfWorkspace'))
type RegionTarget = { mode: 'create' } | { mode: 'insert' | 'link' | 'page'; cardId: string; objectId?: string }
  | { mode: 'edit'; cardId: string; id: string; region: PdfRegion }

export default function Editor({
  cards, onPdfImportingChange, sessions, page, onOpenDocument, onDelete,
}: {
  cards: RefObject<CardWorkspaceActions | null>
  onPdfImportingChange: (pending: boolean) => void
  sessions: ReturnType<typeof useWorkspaceSessions>
  page: Page
  onOpenDocument: (document: LibraryDocument) => void
  onDelete: (keys: string[]) => void
}) {
  const { active: session, update, commit } = sessions
  const { id: workspaceId, layout } = session
  const [selection, setSelection] = useState<{ workspaceId: string; target: RegionTarget } | null>(null)
  const target = selection?.workspaceId === workspaceId ? selection.target : null
  const [source, setSource] = useState<{ workspaceId: string; region: PdfDestination } | null>(null)
  const destination = source?.workspaceId === workspaceId ? source.region : null
  const [references, setReferences] = useState<References>({ pdf: [], pairs: [] })
  const [manual, setManual] = useState<Connection[]>([])
  const [hasUnknownReferences, setHasUnknownReferences] = useState(true)
  const activeCardId = session.card.activeId
  const [cardCatalog, setCardCatalog] = useState<Card[]>([])
  const importFolder = useRef<string | null>(null)
  const pdfInput = useRef<HTMLInputElement>(null)
  const cancelPdfJump = useCallback(() => setSource(null), [])
  const pdf = usePdfWorkspace(session.pdf, (id) => openInSession('pdf', id), (id) => closeInSession('pdf', id),
    page === 'editor' ? destination : null, cancelPdfJump, onPdfImportingChange)
  const onCardsChange = useCallback((items: Card[]) => {
    setCardCatalog(items)
    void commit((data) => pruneDocuments(data, 'card', new Set(loadCards().items.map(({ id }) => id))))
  }, [commit])

  useEffect(() => {
    if (pdf.filesReady) {
      void commit(async (data) => pruneDocuments(data, 'pdf', new Set((await listPdfs()).map(({ id }) => id))))
    }
  }, [commit, pdf.files, pdf.filesReady])

  useEffect(() => {
    setSelection((current) => current && (current.workspaceId !== workspaceId ||
      (current.target.mode !== 'create' && current.target.cardId !== activeCardId)) ? null : current)
    setSource((current) => current?.workspaceId === workspaceId ? current : null)
  }, [workspaceId, activeCardId])

  useEffect(() => {
    if (target?.mode === 'edit' && (!destination || pdf.sourceError)) setSelection(null)
  }, [target, destination, pdf.sourceError])

  function setTarget(next: RegionTarget | null) {
    setSelection(next ? { workspaceId, target: next } : null)
  }

  function openInSession(kind: DocumentKind, id: string) {
    void update(workspaceId, (current) => showPane(updateTab(current, kind, id, true), kind))
  }

  function closeInSession(kind: DocumentKind, id: string) {
    void update(workspaceId, (current) => updateTab(current, kind, id, false))
  }

  useEffect(() => {
    if (!target || page !== 'editor') return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setSelection(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [target, page])

  function revealPane(pane: 'pdf' | 'card') {
    void update(workspaceId, (current) => showPane(current, pane))
  }

  function openPdfSource(region: PdfDestination) {
    revealPane('pdf')
    setTarget(null)
    setSource({ workspaceId, region: { ...region } })
  }

  function openPdf(id: string) {
    pdf.selectPdf(id)
  }

  function openCard(id: string) {
    openInSession('card', id)
  }

  function selectPdfFiles(folderId: string | null = null) {
    importFolder.current = folderId
    pdfInput.current?.click()
  }

  function confirmPdfLink(link: PdfLink) {
    if (!target || (target.mode !== 'link' && target.mode !== 'page')) return
    const { pdfId, pageNumber } = link
    const file = pdf.files.find(file => file.id === pdfId)
    if (!file) return
    const name = file.name.replace(/\.pdf$/i, '').slice(0, 120)
    cards.current?.placeLink(target.cardId, link, name + ' · 第 ' + pageNumber + ' 页', target.objectId)
    revealPane('card')
    setTarget(null)
  }

  function confirmRegion(region: PdfRegion) {
    if (!target || target.mode === 'link' || target.mode === 'page') return
    revealPane('card')
    if (target.mode === 'edit') {
      cards.current?.adjustRegion(target.cardId, target.id, target.region, region)
    } else cards.current?.placePdfRegion(region, target.mode === 'insert' ? target.cardId : undefined)
    setTarget(null)
  }

  const showingEditor = page === 'editor'

  return (
    <>
      <div className="editor-page" inert={!showingEditor} data-obscured={!showingEditor ? '' : undefined}>
        <WorkspaceLayout
          layout={layout}
          onChange={(layout) => { void update(workspaceId, (current) => ({ ...current, layout })) }}
          pdf={(
            <Suspense fallback={<p className="workspace-notice" role="status">正在加载 PDF 阅读器…</p>}>
              <PdfWorkspace
                pdf={pdf}
                workspaceId={workspaceId}
                reading={session.reading}
                onReadingChange={(id, view) => { void update(workspaceId, (current) => saveView(current, id, view)) }}
                onImport={() => selectPdfFiles()}
                editingRegion={target?.mode === 'edit' ? target.region : null}
                selectionMode={target?.mode === 'edit' && target.region.pdfId !== pdf.activeId ? null : target?.mode ?? null}
                onStartSelection={() => setTarget({ mode: 'create' })}
                onCancelSelection={() => setTarget(null)}
                onConfirmRegion={confirmRegion}
                onConfirmLink={confirmPdfLink}
                references={references.pdf}
                onOpenCard={openCard}
              />
            </Suspense>
          )}
          card={(
            <CardWorkspace
              ref={cards}
              onAdjust={(cardId, id, region) => {
                revealPane('pdf')
                setSource({ workspaceId, region })
                setTarget({ mode: 'edit', cardId, id, region })
              }}
              onConnectionsChange={setManual}
              onStartPdfRegion={(cardId, mode, objectId) => {
                revealPane('pdf')
                setTarget({ mode, cardId, objectId })
              }}
              tabs={session.card}
              onOpenCard={openCard}
              onCloseCard={(id) => closeInSession('card', id)}
              onOpenPdfSource={openPdfSource}
              onReferencesChange={setReferences}
              onReferenceStatusChange={setHasUnknownReferences}
              onCardsChange={onCardsChange}
            />
          )}
          overlay={showingEditor && (
            <WorkspaceNavigation mode={layout.mode} pdf={pdf} activeCardId={activeCardId} references={references.pdf}
              cards={cardCatalog} manual={manual} automatic={references.pairs}
              onConnection={async (other, add) => { await cards.current?.setConnection(activeCardId, other, add) }}
              hasUnknownReferences={hasUnknownReferences} onImport={() => selectPdfFiles()} onOpenPdf={openPdf}
              onOpenCard={openCard} />
          )}
        />
      </div>
      <input ref={pdfInput} type="file" accept=".pdf,application/pdf" aria-label="选择 PDF 文件" multiple hidden
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ''
          if (!files.length) return
          void pdf.importFiles(files, showingEditor, importFolder.current)
        }} />
      {page === 'library' && (
        <Library onCreateCard={async () => {
          if (!cards.current) throw new Error('Card 尚未准备好。')
          return cards.current.addLibraryCard()
        }} files={pdf.files} cards={cardCatalog} references={references.pdf} hasUnknownReferences={hasUnknownReferences}
          loading={pdf.loading} importDisabled={pdf.loading || pdf.importing} onImport={selectPdfFiles}
          importStatus={pdf.importing ? '正在导入 PDF…' : pdf.notice} pdfErrors={pdf.errors}
          onOpenDocument={(document) => {
            setSelection(null)
            cancelPdfJump()
            onOpenDocument(document)
          }} onDelete={onDelete} onRename={async (item, name) => {
            const { renameResource } = await import('../library/batch')
            const next = await renameResource(item, name)
            if (item.kind === 'card') cards.current?.refreshCards()
            if (item.kind === 'pdf') window.dispatchEvent(new Event(PDFS_IMPORTED))
            return next
          }} onCopy={async (keys, target) => {
            const live = cards.current?.captureCanvas()
            if (live === undefined) throw new Error('当前画布尚未准备好。')
            if (live) await verifySavedCanvas(live)
            const { copyResources } = await import('../library/batch')
            const next = await copyResources(keys, target)
            cards.current?.refreshCards()
            window.dispatchEvent(new Event(PDFS_IMPORTED))
            return next
          }} />
      )}
    </>
  )
}
