import { useLayoutEffect, useRef, useState } from 'react'
import { createEditor, goodNotesId, type NoteEditor } from '../editor'
import type { PdfRegion } from '../pdf/pdfRegion'
import type { Card } from './cardStorage'
import { openCanvas } from './canvasPersistence'
import { allowReferenceWrites } from './pdfReferenceIndex'
import { pdfRegionDefinition } from './PdfRegionShape'
import PaperControls from './PaperControls'
import CardToolbar from './CardToolbar'
import './CardEditor.css'

type Props = {
  card: Card
  onEditorMount: (id: string, editor: NoteEditor, checkpoint: () => void) => () => void
  onAdjust: (id: string, region: PdfRegion) => void
  onStartPdfRegion: () => void
  onOpenPdfSource: (region: PdfRegion) => void
}

export default function CardEditor(props: Props) {
  const { id, persistenceKey } = props.card
  const host = useRef<HTMLDivElement>(null)
  const callbacks = useRef(props)
  useLayoutEffect(() => { callbacks.current = props })
  const [editor, setEditor] = useState<NoteEditor>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const retry = useRef<() => void>(() => {})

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
          document: session.data.document, externalPaper: true,
          selectionColor: getComputedStyle(element).getPropertyValue('--focus').trim(),
        })
        current.registerObject(pdfRegionDefinition(region => callbacks.current.onOpenPdfSource(region)))
        current.setInkAlgorithm(goodNotesId)
        const writer = session.watch(current, setError)
        current.includeContent()
        if (!session.fresh) current.setViewport(session.data.viewport)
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
    {editor && <CardToolbar editor={editor} adjust={props.onAdjust} insert={props.onStartPdfRegion} open={props.onOpenPdfSource} />}
    {error && <div role="alert" className="card-save-error">{error}
      <button className="text-button" onClick={() => retry.current()}>重试</button>
    </div>}
  </div>
}
