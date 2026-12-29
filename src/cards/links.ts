import type { NoteObject } from '../editor'
import type { PdfLink, PdfRegion, PdfRegionReference } from '../pdf/pdfRegion'

export type LinkTarget = { kind: 'card'; cardId: string } | PdfLink
export type LinkData = { link: LinkTarget; linkLabel: string }
export type Connection = [string, string]
export type References = { pdf: PdfRegionReference[]; pairs: Connection[] }
export type Source = PdfRegion | LinkTarget
export type PickPdf = (mode: 'insert' | 'link' | 'page', objectId?: string) => void

export function validTarget(value: unknown): value is LinkTarget {
  if (!value || typeof value !== 'object') return false
  const t = value as LinkTarget
  if (t.kind === 'card') return typeof t.cardId === 'string' && !!t.cardId
  return typeof t.pdfId === 'string' && !!t.pdfId && Number.isSafeInteger(t.pageNumber) && t.pageNumber > 0 &&
    (t.kind === 'page' || (t.kind === 'position' && Number.isFinite(t.x) && Number.isFinite(t.y)))
}

export function validLinkData(data: Record<string, unknown>): data is LinkData {
  return validTarget(data.link) && typeof data.linkLabel === 'string' &&
    data.linkLabel.trim().length > 0 && data.linkLabel.length <= 160
}

export function linkOf(object: NoteObject) {
  return validTarget(object.data.link) ? object.data.link : undefined
}

// Upgrade the earlier labels on tiny PDF regions and the old Card-only object.
export function normalizeLink(object: NoteObject): NoteObject {
  const { type, data } = object
  if (typeof data.linkLabel !== 'string' || data.link !== undefined) return object
  let link: LinkTarget
  if (type === 'card-link' && typeof data.cardId === 'string') {
    link = { kind: 'card', cardId: data.cardId }
  } else if (type === 'pdf-region') {
    const { pdfId, pageNumber, xMin, xMax, yMin, yMax } = data as PdfRegion
    link = { kind: 'position', pdfId, pageNumber, x: (xMin+xMax)/2, y: (yMin+yMax)/2 }
  } else return object
  return { ...object, type: 'link', data: { link, linkLabel: data.linkLabel } }
}

export function connectedIds(pairs: Connection[], current: string) {
  const ids = new Set<string>()
  for (const [a,b] of pairs) {
    if (a === current) ids.add(b)
    if (b === current) ids.add(a)
  }
  ids.delete(current)
  return ids
}
