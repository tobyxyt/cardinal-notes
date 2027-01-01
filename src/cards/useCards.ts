import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import type { NoteEditor, Viewport } from '../editor'
import type { LiveCanvas } from './canvasPersistence'
import type { PdfRegion } from '../pdf/pdfRegion'
import { type LinkTarget, type References } from './links'
import { setLink } from './CanvasLink'
import { flushSync } from 'react-dom'
import { checkpointView, FLUSH_VIEWS } from '../workspace/workspaceStorage'
import { insertPdfRegion, recrop, type RegionPlacement } from './PdfRegionShape'
import { useCardPdfReferences } from './useCardPdfReferences'
import { CARD_LIST_KEY, finishDeletion, loadCards, type CardListState } from './cardStorage'

export type CardWorkspaceActions = {
  placeLink: (cardId: string, target: LinkTarget, label: string, objectId?: string) => void
  adjustRegion: (cardId: string, id: string, previous: PdfRegion, region: PdfRegion) => void
  placePdfRegion: (placement: RegionPlacement, cardId: string) => void
  refreshCards: () => void
  captureCanvases: () => LiveCanvas[] | undefined
}

export function useCards(ref: Ref<CardWorkspaceActions>, active: string[], workspaceId: string, saveView: (id: string, view: Viewport) => void) {
  const [references, report] = useState<References>({ pdf: [] })
  const [cards, setCards] = useState(loadCards)
  const mounted = useRef(new Map<string, { editor: NoteEditor; checkpoint: () => void }>())
  const pendingRegions = useRef(new Map<string, RegionPlacement[]>())
  const { watchReferences, hasUnknownReferences } = useCardPdfReferences(cards.items, report)

  function onEditorMount(cardId: string, editor: NoteEditor, checkpoint: () => void) {
    const current = { editor, checkpoint }
    mounted.current.set(cardId, current)
    const unwatch = watchReferences(cardId, editor)
    let previous: Viewport | undefined
    let timer: number | undefined
    function flush() {
      window.clearTimeout(timer)
      timer = undefined
      const view = editor.getSnapshot().viewport
      if (previous && view.x === previous.x && view.y === previous.y && view.zoom === previous.zoom) return
      previous = view
      saveView(cardId, view)
    }
    flush()
    const unsubscribe = editor.subscribe(() => {
      const view = editor.getSnapshot().viewport
      if (view !== previous) timer ??= window.setTimeout(flush, 300)
    })
    window.addEventListener(FLUSH_VIEWS, flush)
    function onHide() {
      checkpointView({ workspaceId, cardId, view: editor.getSnapshot().viewport })
      flush()
    }
    window.addEventListener('pagehide', onHide)
    queueMicrotask(() => {
      if (mounted.current.get(cardId) !== current) return
      const regions = pendingRegions.current.get(cardId)
      if (!regions) return
      pendingRegions.current.delete(cardId)
      regions.forEach(placement => insertPdfRegion(editor, placement))
    })
    return () => {
      unwatch()
      unsubscribe()
      flush()
      window.removeEventListener(FLUSH_VIEWS, flush)
      window.removeEventListener('pagehide', onHide)
      mounted.current.delete(cardId)
    }
  }

  useImperativeHandle(ref, () => ({
    refreshCards: () => setCards(loadCards()),
    placeLink(cardId, target, label, objectId) {
      const current = mounted.current.get(cardId)
      if (current) setLink(current.editor, target, label, objectId)
    },
    captureCanvases() {
      const result: LiveCanvas[] = []
      for (const id of active) {
        const card = cards.items.find(card => card.id === id)
        const current = mounted.current.get(id)
        if (!card || !current) return undefined
        current.checkpoint()
        result.push({ persistenceKey: card.persistenceKey, document: current.editor.committedDocument,
          viewport: current.editor.getSnapshot().viewport })
      }
      return result
    },
    adjustRegion(cardId, id, previous, region) {
      const current = mounted.current.get(cardId)
      if (current) recrop(current.editor, id, previous, region)
    },
    placePdfRegion(placement, cardId) {
      const current = mounted.current.get(cardId)
      if (current) {
        insertPdfRegion(current.editor, placement)
      } else {
        const pending = pendingRegions.current.get(cardId) ?? []
        pendingRegions.current.set(cardId, [...pending, placement])
      }
    },
  }))

  useEffect(() => {
    function onStorage(event: StorageEvent) {
      if (event.key !== CARD_LIST_KEY || !event.newValue) return
      const { pendingDeletes } = JSON.parse(event.newValue) as CardListState
      const latest = loadCards()
      // Close an editor for a removed card before this tab also attempts cleanup.
      flushSync(() => setCards(latest))
      pendingDeletes?.forEach((key) => { void finishDeletion(key) })
    }

    window.addEventListener('storage', onStorage)
    loadCards().pendingDeletes.forEach((key) => { void finishDeletion(key) })
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  return { cards: cards.items, references, hasUnknownReferences, onEditorMount }
}
