import type { Connection } from './links'
import { datasetKey } from '../dataset'
import { deleteCanvas } from './canvasPersistence'
import { forgetReferenceIndex } from './pdfReferenceIndex'

export type Card = {
  id: string
  title: string
  persistenceKey: string
}

export type CardListState = {
  items: Card[]
  activeId: string
  connections?: Connection[]
  pendingDeletes: string[]
}

export const CARD_LIST_SUFFIX = 'cards:v2'
export const CARD_LIST_KEY = datasetKey(CARD_LIST_SUFFIX)

export function makeCard(items: Card[]): Card {
  const id = crypto.randomUUID()
  let number = items.length + 1
  while (items.some((card) => card.title === `Card ${number}`)) number += 1
  return { id, title: `Card ${number}`, persistenceKey: datasetKey(`card:${id}`) }
}

export function saveCards(cards: CardListState) {
  localStorage.setItem(CARD_LIST_KEY, JSON.stringify(cards))
  window.dispatchEvent(new Event('notes-changed'))
  return cards
}

export function loadCards(): CardListState {
  const saved = localStorage.getItem(CARD_LIST_KEY)
  if (saved) return JSON.parse(saved) as CardListState
  const card = makeCard([])
  return saveCards({ items: [card], activeId: card.id, pendingDeletes: [] })
}

const deletingCanvases = new Set<string>()

export async function finishDeletion(persistenceKey: string) {
  if (deletingCanvases.has(persistenceKey)) return
  deletingCanvases.add(persistenceKey)
  try {
    await deleteCanvas(persistenceKey)
    forgetReferenceIndex(persistenceKey)
    await navigator.locks.request(CARD_LIST_KEY, () => {
      const cards = loadCards()
      if (cards.pendingDeletes.includes(persistenceKey)) {
        saveCards({
          ...cards,
          pendingDeletes: cards.pendingDeletes.filter((key) => key !== persistenceKey),
        })
      }
    })
  } catch (error) {
    // Keep the cleanup queued so reopening the app retries it.
    console.error('Could not delete the Card canvas', error)
  } finally {
    deletingCanvases.delete(persistenceKey)
  }
}
