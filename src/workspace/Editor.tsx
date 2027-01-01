import { lazy, Suspense, useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { useCards, type CardWorkspaceActions } from '../cards/useCards'
import type { RegionPlacement } from '../cards/PdfRegionShape'
import CardEditor from '../cards/CardEditor'
import { verifySavedCanvas } from '../cards/canvasPersistence'
import { loadCards } from '../cards/cardStorage'
import Library, { type LibraryDocument } from '../library/Library'
import { readLibrary } from '../library/libraryStorage'
import { catalog, type Entry } from '../library/resources'
import type { PdfDestination, PdfLink, PdfRegion } from '../pdf/pdfRegion'
import { SplitPane } from '../WorkspaceLayout'
import { PDFS_IMPORTED, usePdfWorkspace } from '../pdf/usePdfWorkspace'
import { listPdfs } from '../pdf/pdfStorage'
import '../pdf/pdf.css'
import DocumentPane from './DocumentPane'
import ResourcePicker from './ResourcePicker'
import type { useWorkspaceSessions } from './useWorkspaceSessions'
import type { Page } from './useWorkspaceNavigation'
import { activate, closeDocument, FLUSH_VIEWS, saveCardView, opposite, pruneDocuments, saveView, sides, type Side } from './workspaceStorage'

const PdfReader = lazy(() => import('../pdf/PdfViewerReader'))
type RegionTarget = { mode: 'insert' | 'link' | 'page'; cardId: string; objectId?: string }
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
  const [target, setTarget] = useState<RegionTarget | null>(null)
  const [source, setSource] = useState<{ side: Side; region: PdfDestination } | null>(null)
  const [picker, setPicker] = useState<Side | null>(null)
  const [dismissed, setDismissed] = useState(false)
  const [error, setError] = useState('')
  const importFolder = useRef<string | null>(null)
  const importSide = useRef<Side>('left')
  const pdfInput = useRef<HTMLInputElement>(null)
  const showingEditor = page === 'editor'
  const cancelPdfJump = useCallback(() => setSource(null), [])
  const pdf = usePdfWorkspace(id => open('pdf:' + id, source!.side, target?.mode === 'edit'),
    showingEditor ? source?.region ?? null : null, cancelPdfJump, onPdfImportingChange)
  const visiblePdf = showingEditor && layout.mode === 'split' &&
    sides.some(side => session[side].activeId.startsWith('pdf:'))
  const activeCards = sides.map(side => session[side].activeId).filter(key => key.startsWith('card:')).map(key => key.slice(5))
  const { cards: cardCatalog, references, hasUnknownReferences, onEditorMount } = useCards(cards, activeCards, workspaceId, (id, view) => {
    void update(workspaceId, current => saveCardView(current, id, view))
  })
  const titles = new Map<string, string>()
  cardCatalog.forEach(card => titles.set('card:' + card.id, card.title))
  pdf.files.forEach(file => titles.set('pdf:' + file.id, file.name))

  useEffect(() => {
    void commit(data => pruneDocuments(data, 'card', new Set(loadCards().items.map(card => card.id))))
  }, [commit, cardCatalog])
  useEffect(() => {
    if (pdf.filesReady) {
      void commit(async data => pruneDocuments(data, 'pdf', new Set((await listPdfs()).map(file => file.id))))
    }
  }, [commit, pdf.files, pdf.filesReady])

  useEffect(() => {
    if (!target) return
    if (!showingEditor || (target.mode === 'insert' && !visiblePdf) || !sides.some(side => session[side].activeId === 'card:' + target.cardId) ||
        (target.mode === 'edit' && (!source || pdf.sourceError))) {
      setTarget(null)
      return
    }
    function cancel(event: KeyboardEvent) { if (event.key === 'Escape') setTarget(null) }
    window.addEventListener('keydown', cancel)
    return () => window.removeEventListener('keydown', cancel)
  }, [target, showingEditor, visiblePdf, session, source, pdf.sourceError])

  function open(key: string, side: Side, move = false) {
    window.dispatchEvent(new Event(FLUSH_VIEWS))
    void update(workspaceId, current => activate(current, key, side, move))
  }

  function selectPdfFiles(folderId: string | null, side: Side = 'left') {
    importFolder.current = folderId
    importSide.current = side
    pdfInput.current?.click()
  }

  async function addCard(folder: string | null, name?: string) {
    const { createLibraryCard } = await import('../library/batch')
    const result = await createLibraryCard(folder, name)
    cards.current?.refreshCards()
    return result
  }

  async function createCard(side: Side, folder: string | null, placement?: RegionPlacement, name?: string) {
    setError('')
    const { card } = await addCard(folder, name)
    setPicker(null)
    setTarget(null)
    if (placement) cards.current?.placePdfRegion(placement, card.id)
    open('card:' + card.id, side)
  }

  function confirmPdfLink(link: PdfLink) {
    if (!target || (target.mode !== 'link' && target.mode !== 'page')) return
    const file = pdf.files.find(file => file.id === link.pdfId)
    if (!file) return
    const name = file.name.replace(/\.pdf$/i, '').slice(0, 120)
    cards.current?.placeLink(target.cardId, link, name + ' · 第 ' + link.pageNumber + ' 页', target.objectId)
    open('card:' + target.cardId, session.activePane)
    setTarget(null)
  }

  function confirmRegion(region: PdfRegion, create: boolean, originalScale?: number) {
    if (!target || (target.mode === 'insert' && !visiblePdf) || target.mode === 'link' || target.mode === 'page') return
    if (target.mode === 'edit') {
      cards.current?.adjustRegion(target.cardId, target.id, target.region, region)
    } else if (create) {
      const side = session.left.activeId === 'card:' + target.cardId ? 'left' : 'right'
      void createCard(side, session.folderId, { region, originalScale }).catch(cause => {
        setError(cause instanceof Error ? cause.message : '无法新建 Card。')
      })
    } else cards.current?.placePdfRegion({ region, originalScale }, target.cardId)
    if (!create) open('card:' + target.cardId, session.activePane)
    setTarget(null)
  }

  async function rename(item: Entry, name: string) {
    const { renameResource } = await import('../library/batch')
    const next = await renameResource(item, name)
    if (item.kind === 'card') cards.current?.refreshCards()
    if (item.kind === 'pdf') window.dispatchEvent(new Event(PDFS_IMPORTED))
    return next
  }

  function pane(side: Side) {
    const other = opposite(side)
    const tabs = session[side]
    const [kind, id] = tabs.activeId.split(':')
    const card = kind === 'card' && cardCatalog.find(item => item.id === id)
    const selection = target && session[other].activeId === 'card:' + target.cardId &&
      (target.mode !== 'edit' || target.region.pdfId === id) ? target : null
    return <DocumentPane side={side} tabs={tabs} active={session.activePane === side} titles={titles}
      focus={() => void update(workspaceId, current => ({ ...current, activePane: side }))}
      add={() => setPicker(picker === side ? null : side)}
      rename={async (key, name) => {
        const item = catalog(readLibrary(), cardCatalog, pdf.files).byKey.get(key)
        if (!item) throw new Error('资源已不存在。')
        await rename(item, name)
      }}
      open={key => { pdf.clearSourceRequest(); open(key, side) }}
      close={key => {
        if (key === 'pdf:' + source?.region.pdfId) pdf.clearSourceRequest()
        void update(workspaceId, current => closeDocument(current, key))
      }}
      move={key => {
        setTarget(null)
        pdf.clearSourceRequest()
        open(key, tabs.ids.includes(key) ? other : side, true)
      }}>
      {card ? <CardEditor canInsertPdf={visiblePdf} key={card.id} card={card} view={session.views[id]} onEditorMount={onEditorMount}
        cards={cardCatalog} onOpenCard={id => open('card:' + id, side)}
        onOpenPdfSource={region => { setTarget(null); setSource({ side: other, region }) }}
        onAdjust={(object, region) => {
          setSource({ side: other, region })
          setTarget({ mode: 'edit', cardId: id, id: object, region })
        }}
        onStartPdfRegion={(mode, objectId) => {
          if (mode === 'insert') {
            if (visiblePdf) {
              pdf.clearSourceRequest()
              setTarget({ mode, cardId: id })
            }
            return
          }
          pdf.clearSourceRequest()
          setTarget({ mode, cardId: id, objectId })
          const key = session[other].activeId.startsWith('pdf:') ? session[other].activeId :
            [...session[other].ids, ...tabs.ids].find(key => key.startsWith('pdf:'))
          if (key) open(key, other, true)
          else setPicker(other)
        }} /> : kind === 'pdf' ?
        <Suspense fallback={<p role="status">正在加载 PDF 阅读器…</p>}>
          <PdfReader key={id} id={id} workspaceId={workspaceId} initialView={session.reading[id]}
            onReadingChange={(id, view) => { void update(workspaceId, current => saveView(current, id, view)) }}
            destination={pdf.destination?.pdfId === id ? pdf.destination : null}
            editingRegion={selection?.mode === 'edit' ? selection.region : null}
            selectionMode={selection?.mode ?? null} onCancelSelection={() => setTarget(null)}
            onConfirmRegion={confirmRegion} onConfirmLink={confirmPdfLink}
            references={references.pdf.filter(ref => ref.region.pdfId === id)}
            onOpenCard={id => open('card:' + id, other)} />
        </Suspense> : null}
    </DocumentPane>
  }

  const currentPdf = ([picker ?? session.activePane, opposite(picker ?? session.activePane)] as const).map(side => session[side].activeId).find(key => key.startsWith('pdf:'))?.slice(4) ?? ''
  return (
    <>
      <div className="editor-page" inert={!showingEditor} data-obscured={!showingEditor ? '' : undefined}>
        <SplitPane left={pane('left')} right={pane('right')} ids={['document-left', 'document-right']}
          labels={['左侧文档', '右侧文档']} mode={layout.mode} width={layout.width}
          onChange={(mode, width) => void update(workspaceId, current => ({ ...current,
            activePane: mode === 'split' ? current.activePane : mode, layout: { mode, width } }))} />
        {showingEditor && picker && <ResourcePicker key={picker} side={picker} folderId={session.folderId}
          close={() => { setPicker(null); setTarget(null) }}
          actions={{
            files: pdf.files, cards: cardCatalog, importing: pdf.importing || pdf.loading,
            open: key => {
              setPicker(null)
              pdf.clearSourceRequest()
              if (key.startsWith('card:')) setTarget(null)
              open(key, picker, !!target && key.startsWith('pdf:'))
            },
            create: (folder, name) => createCard(picker, folder, undefined, name),
            importPdf: folder => { setPicker(null); selectPdfFiles(folder, picker) },
          }} />}
        {showingEditor && (error || pdf.errors || pdf.sourceError || pdf.importing || pdf.notice || (hasUnknownReferences && currentPdf && !dismissed)) &&
          <div className="workspace-error" role="status">
            {error || pdf.errors || pdf.sourceError || (pdf.importing ? '正在导入 PDF…' : pdf.notice || '部分 PDF 引用尚未确认。')}
            {!pdf.importing && <button className="text-button" onClick={() => { setError(''); pdf.dismiss(); setDismissed(true) }}>关闭</button>}
          </div>}
      </div>
      <input ref={pdfInput} type="file" accept=".pdf,application/pdf" aria-label="选择 PDF 文件" multiple hidden
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ''
          if (!files.length) return
          const side = importSide.current
          void pdf.importFiles(files, showingEditor ? id => open('pdf:' + id, side, !!target) : null, importFolder.current)
        }} />
      {page === 'library' && (
        <Library onCreateCard={addCard} files={pdf.files} cards={cardCatalog} references={references.pdf} hasUnknownReferences={hasUnknownReferences}
          loading={pdf.loading} importDisabled={pdf.loading || pdf.importing} onImport={selectPdfFiles}
          importStatus={pdf.importing ? '正在导入 PDF…' : pdf.notice} pdfErrors={pdf.errors}
          onOpenDocument={(document) => {
            setTarget(null)
            cancelPdfJump()
            onOpenDocument(document)
          }} onDelete={onDelete} onRename={rename} onCopy={async (keys, target) => {
            const live = cards.current?.captureCanvases()
            if (live === undefined) throw new Error('当前画布尚未准备好。')
            await Promise.all(live.map(verifySavedCanvas))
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
