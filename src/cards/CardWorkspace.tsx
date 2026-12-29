import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import type { NoteEditor } from '../editor'
import type { LiveCanvas } from './canvasPersistence'
import type { PdfDestination, PdfRegion } from '../pdf/pdfRegion'
import { connectedIds, type LinkTarget, type PickPdf, type References, type Connection } from './links'
import { setLink } from './CanvasLink'
import { flushSync } from 'react-dom'
import type { Tabs } from '../workspace/workspaceStorage'
import CardEditor from './CardEditor'
import CardList from './CardList'
import { insertPdfRegion, recrop } from './PdfRegionShape'
import { useCardPdfReferences } from './useCardPdfReferences'
import { CARD_LIST_KEY, finishDeletion, loadCards, makeCard, saveCards, type Card, type CardListState } from './cardStorage'

export type CardWorkspaceActions = {
  setConnection: (from: string, to: string, add: boolean) => Promise<void>
  placeLink: (cardId: string, target: LinkTarget, label: string, objectId?: string) => void
  adjustRegion: (cardId: string, id: string, previous: PdfRegion, region: PdfRegion) => void
  placePdfRegion: (region: PdfRegion, cardId?: string) => void
  removeCard: (cardId: string) => Promise<void>
  captureCanvas: () => LiveCanvas | null | undefined
}

type CardWorkspaceProps = {
  ref: Ref<CardWorkspaceActions>
  onAdjust: (cardId: string, id: string, region: PdfRegion) => void
  onStartPdfRegion: (cardId: string, ...args: Parameters<PickPdf>) => void
  onConnectionsChange: (pairs: Connection[]) => void
  tabs: Tabs
  onOpenCard: (cardId: string) => void
  onCloseCard: (cardId: string) => void
  onOpenPdfSource: (region: PdfDestination) => void
  onReferencesChange: (references: References) => void
  onReferenceStatusChange: (hasUnknownReferences: boolean) => void
  onCardsChange: (cards: Card[]) => void
}

export default function CardWorkspace({
  ref, tabs, onOpenCard, onCloseCard, onAdjust, onStartPdfRegion, onOpenPdfSource, onReferencesChange, onReferenceStatusChange, onCardsChange, onConnectionsChange,
}: CardWorkspaceProps) {
  const [cards, setCards] = useState(loadCards)
  const activeCard = cards.items.find((card) => card.id === tabs.activeId)
  const byId = new Map(cards.items.map((card) => [card.id, card]))
  const openCards = tabs.ids.flatMap((id) => byId.get(id) ?? [])
  const mounted = useRef<{ cardId: string; editor: NoteEditor; checkpoint: () => void } | null>(null)
  const pendingRegions = useRef(new Map<string, PdfRegion[]>())
  const { watchReferences, hasUnknownReferences, automatic } = useCardPdfReferences(cards.items, onReferencesChange)

  useEffect(() => onConnectionsChange(cards.connections ?? []), [cards.connections, onConnectionsChange])
  useEffect(() => onCardsChange(cards.items), [cards.items, onCardsChange])
  useEffect(() => onReferenceStatusChange(hasUnknownReferences), [hasUnknownReferences, onReferenceStatusChange])

  function onEditorMount(cardId: string, editor: NoteEditor, checkpoint: () => void) {
    const current = { cardId, editor, checkpoint }
    mounted.current = current
    const unwatch = watchReferences(cardId, editor)
    queueMicrotask(() => {
      if (mounted.current !== current) return
      const regions = pendingRegions.current.get(cardId)
      if (!regions) return
      pendingRegions.current.delete(cardId)
      regions.forEach((region) => insertPdfRegion(editor, region))
    })
    return () => {
      unwatch()
      if (mounted.current === current) mounted.current = null
    }
  }

  useImperativeHandle(ref, () => ({
    removeCard,
    async setConnection(from, to, add) {
      if (!from || !to || from === to || (!add && (hasUnknownReferences || connectedIds(automatic, from).has(to)))) return
      await updateCards(latest => {
        if (![from,to].every(id => latest.items.some(card => card.id === id))) return latest
        const connections = (latest.connections ?? []).filter(pair => !(pair.includes(from) && pair.includes(to)))
        if (add) connections.push([from,to])
        return { ...latest, connections }
      })
    },
    placeLink(cardId, target, label, objectId) {
      const current = mounted.current
      if (current?.cardId === cardId) setLink(current.editor, target, label, objectId)
    },
    captureCanvas() {
      if (!activeCard) return tabs.activeId ? undefined : null
      const current = mounted.current
      if (current?.cardId !== activeCard.id) return undefined
      current.checkpoint()
      return { persistenceKey: activeCard.persistenceKey, document: current.editor.committedDocument, viewport: current.editor.getSnapshot().viewport }
    },
    adjustRegion(cardId, id, previous, region) {
      const current = mounted.current
      if (current?.cardId === cardId) recrop(current.editor, id, previous, region)
    },
    placePdfRegion(region, cardId) {
      if (!cardId) {
        createCard(region)
        return
      }
      if (tabs.activeId !== cardId) return

      const current = mounted.current
      if (current?.cardId === cardId) {
        insertPdfRegion(current.editor, region)
      } else {
        const pending = pendingRegions.current.get(cardId) ?? []
        pendingRegions.current.set(cardId, [...pending, region])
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

  function updateCards(update: (latest: CardListState) => CardListState) {
    return navigator.locks.request(CARD_LIST_KEY, () => {
      const next = saveCards(update(loadCards()))
      setCards(next)
      return next
    })
  }

  function createCard(region?: PdfRegion) {
    void updateCards((latest) => {
      const card = makeCard(latest.items)
      if (region) pendingRegions.current.set(card.id, [region])
      return { ...latest, items: [...latest.items, card], activeId: card.id }
    }).then((next) => onOpenCard(next.activeId))
  }

  function renameCard(id: string, value: string) {
    const title = value.trim()
    if (!title) return
    void updateCards((latest) => ({
      ...latest,
      items: latest.items.map((card) => card.id === id ? { ...card, title } : card),
    }))
  }

  async function removeCard(cardId: string) {
    const queued = await navigator.locks.request(CARD_LIST_KEY, () => {
      const latest = loadCards()
      const card = latest.items.find(({ id }) => id === cardId)
      if (!card) return null
      const items = latest.items.filter(({ id }) => id !== cardId)
      const activeId = latest.activeId === cardId ? items[0]?.id ?? '' : latest.activeId
      const next = saveCards({
        items,
        activeId,
        connections: latest.connections?.filter(pair => !pair.includes(cardId)),
        pendingDeletes: [...latest.pendingDeletes, card.persistenceKey],
      })

      // Commit the editor unmount before requesting IndexedDB deletion.
      pendingRegions.current.delete(card.id)
      flushSync(() => setCards(next))
      return card.persistenceKey
    })
    if (queued) await finishDeletion(queued)
  }

  return (
    <div className="card-workspace">
      <CardList
        hasUnknownReferences={hasUnknownReferences}
        items={openCards}
        available={cards.items}
        activeId={tabs.activeId}
        onCreate={() => createCard()}
        onSelect={onOpenCard}
        onRename={renameCard}
        onClose={onCloseCard}
      />
      {activeCard ? (
        <CardEditor key={activeCard.persistenceKey} card={activeCard} onEditorMount={onEditorMount}
          onAdjust={(id, region) => onAdjust(activeCard.id, id, region)}
          cards={cards.items} onOpenCard={onOpenCard}
          onStartPdfRegion={(mode, id) => onStartPdfRegion(activeCard.id, mode, id)} onOpenPdfSource={onOpenPdfSource} />
      ) : <div className="pdf-empty"><strong>打开或新建 Card</strong></div>}
    </div>
  )
}
