import { pasteTarget, type PastePayload } from '../ipadFields'
import { useLayoutEffect, useRef, useState } from 'react'
import { createEditor, type NoteEditor, type NoteObject, type Viewport } from '../editor'
import { readPdf } from '../pdf/pdfStorage'
import type { PdfDestination, PdfRegion } from '../pdf/pdfRegion'
import type { Card } from './cardStorage'
import { openCanvas } from './canvasPersistence'
import { allowReferenceWrites, sourcesIn } from './pdfReferenceIndex'
import { linkDefinition } from './CanvasLink'
import { type LinkTarget, type PickPdf } from './links'
import { pdfRegionDefinition } from './PdfRegionShape'
import PaperControls from './PaperControls'
import CardToolbar from './CardToolbar'
import './CardEditor.css'

async function checkPasteResources(objects: NoteObject[]) {
  const pages = new Map<string, number>()
  for (const source of sourcesIn(objects)) {
    if ('pdfId' in source) pages.set(source.pdfId, Math.max(source.pageNumber, pages.get(source.pdfId) ?? 0))
  }
  if (!pages.size) return
  const { acquirePdfDocument } = await import('../pdf/pdfDocument')
  for (const [id, page] of pages) {
    // An open PDF can still be cached after its file was deleted.
    await readPdf(id)
    const handle = acquirePdfDocument(id)
    try {
      if ((await handle.promise).numPages < page) throw new Error('Missing PDF page')
    } finally { handle.release() }
  }
}

type Props = {
  card: Card
  view?: Viewport
  onEditorMount: (id: string, editor: NoteEditor, checkpoint: () => void) => () => void
  onAdjust: (id: string, region: PdfRegion) => void
  cards: Card[]
  onOpenCard: (id: string) => void
  canInsertPdf: boolean
  onStartPdfRegion: PickPdf
  onOpenPdfSource: (region: PdfDestination) => void
}

export default function CardEditor(props: Props) {
  const { id, persistenceKey } = props.card
  const host = useRef<HTMLDivElement>(null)
  const callbacks = useRef(props)
  useLayoutEffect(() => { callbacks.current = props })
  const [editor, setEditor] = useState<NoteEditor>()
  const [error, setError] = useState('')
  const [menu, setMenu] = useState<{ x: number; y: number; paste: (payload?: PastePayload) => void }>()
  const [notice, setNotice] = useState<{ message: string; localPaste?: () => void }>()
  const [missing, setMissing] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const retry = useRef<() => void>(() => {})

  useLayoutEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(undefined), notice.localPaste ? 6000 : 2800)
    return () => window.clearTimeout(timer)
  }, [notice])

  useLayoutEffect(() => {
    if (!menu) return
    const close = () => setMenu(undefined)
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Element && event.target.closest('.paper-paste')?.parentElement === host.current?.parentElement)) close()
    }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape)
    window.addEventListener('resize', close)
    const stop = editor?.subscribe(close)
    return () => {
      stop?.()
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape)
      window.removeEventListener('resize', close)
    }
  }, [menu, editor])

  function follow(target: LinkTarget) {
    const props = callbacks.current
    if (target.kind !== 'card') props.onOpenPdfSource(target)
    else if (props.cards.some(card => card.id === target.cardId)) props.onOpenCard(target.cardId)
    else setMissing(true)
  }

  useLayoutEffect(() => {
    const element = host.current!
    let disposed = false
    let current: NoteEditor | undefined
    let stop: (() => void) | undefined
    let close: (() => void) | undefined
    retry.current = () => setAttempt(n => n + 1)
    setError('')
    function failed() {
      if (!disposed) setError('无法打开画布，已保留原始记录。')
    }
    async function mount() {
      try {
        const session = await openCanvas(persistenceKey)
        if (disposed) return
        current = createEditor(element, {
          cardId: id, history: session.history, externalPaper: true,
          checkPasteResources,
          showPaste: (point, paste) => setMenu({ ...point, paste }),
          hidePaste: () => setMenu(undefined),
          clipboardNotice: (message, localPaste) => setNotice(message ? { message, localPaste } : undefined),
          selectionColor: getComputedStyle(element).getPropertyValue('--focus').trim(),
        })
        current.registerObject(pdfRegionDefinition(region => callbacks.current.onOpenPdfSource(region)))
        current.registerObject(linkDefinition(follow))
        const writer = session.watch(current, setError)
        current.includeContent()
        if (callbacks.current.view || !session.fresh) current.setViewport(callbacks.current.view ?? session.data.viewport)
        else current.setViewport({ x: 38, y: 48, zoom: 1 })
        close = writer.close
        retry.current = writer.checkpoint
        stop = callbacks.current.onEditorMount(id, current, writer.checkpoint)
        if (import.meta.env.MODE === 'test') Object.assign(element, { noteEditor: current })
        setEditor(current)
      } catch (cause) {
        console.error('Could not open Card', cause)
        failed()
      }
    }
    const release = allowReferenceWrites(persistenceKey, () => void mount(), failed)
    return () => {
      disposed = true
      close?.()
      stop?.()
      current?.destroy()
      release()
    }
  }, [id, persistenceKey, attempt])

  return <div className="card-editor">
    {editor && <PaperControls editor={editor} />}
    <div className="card-surface" ref={host} aria-label="Card 画布" data-key={persistenceKey}
      data-ready={!!editor} />
    {editor && <CardToolbar canInsertPdf={props.canInsertPdf} editor={editor} follow={follow} cards={props.cards.filter(card => card.id !== id)} adjust={props.onAdjust} insert={props.onStartPdfRegion} open={props.onOpenPdfSource} />}
    {menu && <button className="text-button paper-paste" data-paste="label"
      ref={pasteTarget(payload => { setMenu(undefined); menu.paste(payload) })} style={{
      left: 'clamp(6px, ' + (menu.x - 38) + 'px, 100% - 82px)',
      top: menu.y < 65 ? menu.y + 16 : menu.y - 60,
    }} onClick={() => { setMenu(undefined); menu.paste() }}>粘贴</button>}
    {notice && <div role="alert" className="card-save-error">{notice.message}
      {notice.localPaste && <button className="text-button" onClick={notice.localPaste}>粘贴应用内副本</button>}
      <button className="text-button" onClick={() => setNotice(undefined)}>关闭</button>
    </div>}
    {missing && <div role="alert" className="card-save-error">链接的 Card 已被删除。
      <button className="text-button" onClick={() => setMissing(false)}>关闭</button>
    </div>}
    {error && <div role="alert" className="card-save-error">{error}
      <button className="text-button" onClick={() => retry.current()}>重试</button>
    </div>}
  </div>
}
