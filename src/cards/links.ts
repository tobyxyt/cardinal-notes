import { textObject, type TextData } from '../editor/objects'
import type { NoteObject, ObjectData } from '../editor'
import type { PdfLink, PdfRegion, PdfRegionReference } from '../pdf/pdfRegion'

export type LinkTarget = { kind: 'card'; cardId: string } | PdfLink
export type LinkData = TextData & { link: LinkTarget }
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

export function validLinkData(data: ObjectData): data is LinkData {
  return validTarget(data.link) && textObject.validate(data)
}

export function linkOf(object: NoteObject) {
  return object.type === 'link' && validTarget(object.data.link) ? object.data.link : undefined
}

export function linkData(link: LinkTarget, text: string): LinkData {
  return { link, text, fontSize: 17, color: '#5747ad' }
}

export function normalizeLink(object: NoteObject): NoteObject {
  const { type, data } = object
  if (type === 'link') {
    return typeof data.linkLabel === 'string' && validTarget(data.link)
      ? { ...object, data: linkData(data.link, data.linkLabel) } : object
  }
  if (data.link === undefined) return object
  const { link, ...rest } = data
  return { ...object, data: rest }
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
