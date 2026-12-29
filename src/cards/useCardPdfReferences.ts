import { useEffect, useMemo, useRef, useState } from 'react'
import type { NoteEditor } from '../editor'
import type { Source, References } from './links'
import type { Card } from './cardStorage'
import { readReferences, REFERENCE_CHANGE, REFERENCE_INDEX_PREFIX, sourcesIn } from './pdfReferenceIndex'

export function useCardPdfReferences(items: Card[], report: (references: References) => void) {
  const [byCard, setByCard] = useState(() => new Map<string, Source[]>())
  const active = useRef<string | null>(null)
  const channel = useRef<BroadcastChannel | null>(null)
  const enqueue = useRef<(key?: string) => void>(() => undefined)

  useEffect(() => {
    const controller = new AbortController()
    const connection = new BroadcastChannel(REFERENCE_CHANGE)
    channel.current = connection
    const pending = new Set<Card>()
    const editingOrFailed = new Set<Card>()
    let reading = false
    let timer: number | undefined

    async function refresh() {
      timer = undefined
      reading = true
      for (const card of pending) {
        pending.delete(card)
        if (controller.signal.aborted) break
        if (active.current === card.id) {
          editingOrFailed.delete(card)
          continue
        }
        try {
          const result = await readReferences(card.persistenceKey, controller.signal)
          if (controller.signal.aborted || !result || active.current === card.id) continue
          if (result.editing) editingOrFailed.add(card)
          else editingOrFailed.delete(card)
          setByCard((current) => {
            if (active.current === card.id ||
                JSON.stringify(current.get(card.id)) === JSON.stringify(result.sources)) return current
            return new Map(current).set(card.id, result.sources)
          })
        } catch (error) {
          if (controller.signal.aborted) break
          if (!editingOrFailed.has(card)) console.error('Could not read Card references', error)
          editingOrFailed.add(card)
          setByCard((current) => {
            if (active.current === card.id || !current.has(card.id)) return current
            const next = new Map(current)
            next.delete(card.id)
            return next
          })
        }
      }
      reading = false
      // A crashed tab cannot send a close notification. Retry only unresolved Cards
      // so their index is rebuilt when its writer lock goes away.
      if (editingOrFailed.size && !controller.signal.aborted) {
        timer = window.setTimeout(() => {
          for (const card of editingOrFailed) pending.add(card)
          void refresh()
        }, 1500)
      }
    }

    function schedule(key?: string) {
      for (const card of items) {
        if (key === undefined || card.persistenceKey === key) pending.add(card)
      }
      if (reading || !pending.size) return
      window.clearTimeout(timer)
      timer = window.setTimeout(() => void refresh(), 0)
    }
    enqueue.current = schedule
    function onStorage(event: StorageEvent) {
      if (event.key?.startsWith(REFERENCE_INDEX_PREFIX)) schedule(event.key.slice(REFERENCE_INDEX_PREFIX.length))
    }
    function onRelease(event: Event) { schedule((event as CustomEvent<string>).detail) }
    connection.onmessage = ({ data }) => {
      if (typeof data?.persistenceKey === 'string') schedule(data.persistenceKey)
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener(REFERENCE_CHANGE, onRelease)
    setByCard((current) => {
      const ids = new Set(items.map(({ id }) => id))
      return [...current.keys()].every((id) => ids.has(id)) ? current
        : new Map([...current].filter(([id]) => ids.has(id)))
    })
    schedule()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(REFERENCE_CHANGE, onRelease)
      channel.current = null
      connection.close()
    }
  }, [items])

  const references = useMemo(() => {
    const references: References = { pdf: [], pairs: [] }
    for (const { id, title } of items) {
      for (const source of byCard.get(id) ?? []) {
        if ('cardId' in source) references.pairs.push([id, source.cardId])
        else references.pdf.push({ cardId: id, cardTitle: title, region: source })
      }
    }
    return references
  }, [items, byCard])
  useEffect(() => report(references), [report, references])

  function watchReferences(cardId: string, editor: NoteEditor) {
    active.current = cardId
    const key = items.find(({ id }) => id === cardId)?.persistenceKey
    let revision = -1
    let previous = ''
    function publish() {
      const current = editor.getSnapshot().revision
      if (revision === current) return
      revision = current
      const next = sourcesIn(editor.committedDocument.objects)
      const signature = JSON.stringify(next)
      if (signature === previous) return
      previous = signature
      setByCard((current) => new Map(current).set(cardId, next))
      if (key) channel.current?.postMessage({ persistenceKey: key })
    }
    publish()
    const unlisten = editor.subscribe(publish)
    return () => {
      unlisten()
      if (active.current === cardId) active.current = null
      if (key) enqueue.current(key)
    }
  }

  return { watchReferences, automatic: references.pairs, hasUnknownReferences: items.some(({ id }) => !byCard.has(id)) }
}
