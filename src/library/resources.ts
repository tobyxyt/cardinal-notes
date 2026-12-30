import type { Card } from '../cards/cardStorage'
import type { PdfFile } from '../pdf/pdfStorage'
import { folderContains, moveCard, moveFolder, movePdf, removeFolder, type LibraryData } from './libraryStorage'

export type Entry = ({ kind: 'folder' } | { kind: 'card' | 'pdf' }) & { id: string; title: string; parent: string | null }
export const key = (entry: Pick<Entry, 'kind' | 'id'>) => entry.kind + ':' + entry.id
export const normalized = (name: string) => name.trim().normalize().toLowerCase()

export function catalog(data: LibraryData, cards: Card[], files: PdfFile[]) {
  const folders = new Map(data.folders.map(folder => [folder.id, folder]))
  const pdfParents = new Map(data.placements.map(item => [item.pdfId, item.folderId]))
  const cardParents = new Map(data.cardPlacements?.map(item => [item.cardId, item.folderId]))
  const all: Entry[] = [
    ...data.folders.map(f => ({ kind: 'folder' as const, id: f.id, title: f.name, parent: f.parentId })),
    ...files.map(f => ({ kind: 'pdf' as const, id: f.id, title: f.name, parent: pdfParents.get(f.id) ?? null })),
    ...cards.map(c => ({ kind: 'card' as const, id: c.id, title: c.title, parent: cardParents.get(c.id) ?? null })),
  ]
  all.sort((a,b) => Number(b.kind === 'folder') - Number(a.kind === 'folder') || a.title.localeCompare(b.title))
  const byKey = new Map(all.map(entry => [key(entry), entry]))
  const groups = new Map<string | null, Entry[]>()
  for (const entry of all) {
    if (!groups.has(entry.parent)) groups.set(entry.parent, [])
    groups.get(entry.parent)!.push(entry)
  }
  const group = (parent: string | null) => groups.get(parent) ?? []
  function roots(selection: Iterable<string>) {
    const keys = new Set(selection)
    return [...keys].map(id => {
      const entry = byKey.get(id)
      if (!entry) throw new Error('部分资源已不存在，请重新选择。')
      return entry
    }).filter(entry => {
      for (let id = entry.parent; id; id = folders.get(id)!.parentId) {
        if (keys.has('folder:' + id)) return false
      }
      return true
    })
  }
  function descendants(items: Entry[]): Entry[] {
    return items.flatMap(item => item.kind === 'folder' ? [item, ...descendants(group(item.id))] : [item])
  }
  function checkTarget(items: Entry[], target: string | null) {
    if (target && !folders.has(target)) throw new Error('目标文件夹已不存在。')
    if (items.some(item => item.kind === 'folder' && folderContains(folders, item.id, target))) {
      throw new Error('不能将文件夹放入自身或其子文件夹。')
    }
  }
  function checkNames(items: Entry[], target: string | null, excluded?: string) {
    const names = new Set(group(target).filter(item => key(item) !== excluded).map(item => normalized(item.title)))
    for (const item of items) {
      const name = normalized(item.title)
      if (names.has(name)) throw new Error('目标目录存在同名资源「' + item.title + '」，本次未移动任何资源。')
      names.add(name)
    }
  }
  function unwrap(id: string) {
    checkNames(group(id), folders.get(id)?.parentId ?? null, 'folder:' + id)
    return removeFolder(data, id)
  }
  function move(selection: string[], target: string | null) {
    const items = roots(selection)
    checkTarget(items, target)
    const moving = items.filter(item => item.parent !== target)
    checkNames(moving, target)
    let next = data
    for (const item of moving) {
      const place = item.kind === 'folder' ? moveFolder : item.kind === 'card' ? moveCard : movePdf
      next = place(next, item.id, target)
    }
    return next
  }
  return { all, folders, byKey, group, roots, descendants, checkTarget, move, unwrap }
}
