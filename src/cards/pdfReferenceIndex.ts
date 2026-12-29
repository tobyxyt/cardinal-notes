import { linkOf, validTarget, type Source } from './links'
import type { NoteObject } from '../editor'
import { datasetKey } from '../dataset'
import type { PdfRegion } from '../pdf/pdfRegion'
import { readReferenceObjects, waitForCanvasSaves } from './canvasPersistence'

// A cache entry exists only after reading committed records with no editor holding
// the shared lock. Each editor invalidates it before the editor can start writing.
// Participating tabs must run this protocol; the cache doesn't cover external DB writers.
export const REFERENCE_INDEX_PREFIX = datasetKey('pdf-reference-index:v3:')
const indexKey = (key: string) => REFERENCE_INDEX_PREFIX + key
const writerLock = (key: string) => datasetKey('pdf-reference-writer:' + key)
export const REFERENCE_CHANGE = datasetKey('pdf-region-changes')

export function regionIn(record: NoteObject): PdfRegion | undefined {
  if (record.type !== 'pdf-region') return
  const { pdfId, pageNumber, rotation, xMin, yMin, xMax, yMax } = record.data as PdfRegion
  return { pdfId, pageNumber, rotation, xMin, yMin, xMax, yMax }
}

export function validRegion(value: unknown): value is PdfRegion {
  if (!value || typeof value !== 'object') return false
  const { pdfId, pageNumber, rotation, xMin, yMin, xMax, yMax } = value as PdfRegion
  return typeof pdfId === 'string' && pdfId.length > 0 && Number.isInteger(pageNumber) &&
    pageNumber > 0 && [0, 90, 180, 270].includes(rotation) &&
    [xMin, yMin, xMax, yMax].every(Number.isFinite) && xMax > xMin && yMax > yMin
}

export function sourcesIn(objects: readonly NoteObject[]): Source[] {
  const sources: Source[] = []
  for (const object of objects) {
    const region = regionIn(object)
    if (region) sources.push(region)
    const link = linkOf(object)
    if (link) sources.push(link)
  }
  return sources
}

async function savedSources(key: string): Promise<Source[]> {
  const { objects, links } = await readReferenceObjects(key)
  return [...objects.flatMap(record => regionIn(record) ?? []), ...links]
}

function readIndex(key: string): Source[] | undefined {
  try {
    const cached: unknown = JSON.parse(localStorage.getItem(indexKey(key)) ?? 'null')
    if (Array.isArray(cached) && cached.every(s => validTarget(s) || validRegion(s))) return cached
  } catch {
    // Missing, unreadable and malformed entries all require a source read.
  }
}

export function forgetReferenceIndex(key: string) {
  localStorage.removeItem(indexKey(key))
}

export function readReferences(key: string, signal: AbortSignal) {
  return navigator.locks.request(writerLock(key), { ifAvailable: true }, async (lock) => {
    if (signal.aborted) return null
    const cached = lock && readIndex(key)
    if (cached) return { sources: cached, editing: false }

    const sources = await savedSources(key)
    if (signal.aborted) return null
    if (lock) {
      try {
        localStorage.setItem(indexKey(key), JSON.stringify(sources))
      } catch {
        // An unavailable or full cache must not affect the source or the result.
      }
    }
    return { sources, editing: !lock }
  })
}

export function readSettledReferences(key: string) {
  return navigator.locks.request(writerLock(key), { signal: AbortSignal.timeout(5000) }, async () => {
    return (await savedSources(key)).filter(s => 'pdfId' in s)
  }).catch((cause) => {
    if (cause instanceof DOMException && cause.name === 'TimeoutError') {
      throw new Error('Card 画布仍在保存，请稍后重试。')
    }
    throw cause
  })
}

export function allowReferenceWrites(key: string, ready: () => void, failed: () => void) {
  const abort = new AbortController()
  const channel = new BroadcastChannel(REFERENCE_CHANGE)
  let stop: (() => void) | undefined
  void navigator.locks.request(writerLock(key), { mode: 'shared', signal: abort.signal }, () => {
    if (abort.signal.aborted) return
    forgetReferenceIndex(key)
    channel.postMessage({ persistenceKey: key })
    return new Promise<void>((resolve) => {
      stop = () => {
        // Keep the index dirty until the unmounted editor's delayed writes have finished.
        void waitForCanvasSaves(key).catch((error) => {
          console.error('Could not save Card', error)
        }).finally(() => {
          resolve()
          channel.postMessage({ persistenceKey: key })
          window.dispatchEvent(new CustomEvent(REFERENCE_CHANGE, { detail: key }))
          channel.close()
        })
      }
      ready()
    })
  }).catch((error) => {
    if (!abort.signal.aborted) {
      console.error('Could not open Card for PDF references', error)
      failed()
    }
  })
  return () => {
    abort.abort()
    if (stop) stop()
    else channel.close()
  }
}
