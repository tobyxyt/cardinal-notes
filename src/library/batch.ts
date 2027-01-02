import { locksFor } from '../sync/textLocks'
import { datasetKey } from '../dataset'
import { CARD_LIST_KEY, loadCards, makeCard, saveCards, type Card, type CardListState } from '../cards/cardStorage'
import { deleteCanvas, readCanvas, writeCanvas } from '../cards/canvasPersistence'
import { linkOf } from '../cards/links'
import { readSettledReferences } from '../cards/pdfReferenceIndex'
import { changePdfs, listPdfs, readPdf, renamePdf, type PdfFile } from '../pdf/pdfStorage'
import { pruneDocuments, updateWorkspaces } from '../workspace/workspaceStorage'
import { LIBRARY_KEY, moveCard, nameFolder, readLibrary, recordDeletions, validateLibrary, type LibraryData } from './libraryStorage'
import { catalog, key, normalized, type Entry } from './resources'

type PdfCopy = { file: PdfFile; blob: Blob }

// Stage new canvases before publishing the catalogs. PDF changes commit in a
// single IndexedDB transaction. Restore the catalogs if that transaction aborts.
export async function publish(data: LibraryData, cards: CardListState, remove: string[], add: PdfCopy[]) {
  const previous = [LIBRARY_KEY, CARD_LIST_KEY].map(name => [name, localStorage.getItem(name)] as const)
  validateLibrary(data, undefined, new Set(cards.items.map(card => card.id)))
  try {
    localStorage.setItem(LIBRARY_KEY, JSON.stringify(data))
    saveCards(cards)
    if (remove.length || add.length) await changePdfs(remove, add)
  } catch (error) {
    for (const [name, value] of previous.reverse()) {
      if (value === null) localStorage.removeItem(name)
      else localStorage.setItem(name, value)
    }
    throw error
  }
}

function uniqueName(item: Entry, names: Set<string>) {
  const ext = item.kind === 'pdf' ? item.title.match(/\.pdf$/i)?.[0] ?? '' : ''
  const base = item.title.slice(0, item.title.length - ext.length)
  let name = item.title
  for (let n = 2; names.has(normalized(name)); n++) name = base + ' (' + n + ')' + ext
  names.add(normalized(name))
  return name
}

async function duplicateCanvas(source: Card, destination: Card, ids: Map<string,string>) {
  const canvas = await readCanvas(source.persistenceKey)
  if (!canvas) return
  for (const object of canvas.document.objects) {
    if (object.type === 'pdf-region') {
      const id = String(object.data.pdfId)
      object.data.pdfId = ids.get('pdf:' + id) ?? id
    }
    const link = linkOf(object)
    if (link?.kind === 'card') link.cardId = ids.get('card:' + link.cardId) ?? link.cardId
    else if (link) link.pdfId = ids.get('pdf:' + link.pdfId) ?? link.pdfId
  }
  await writeCanvas(destination.persistenceKey, canvas)
}

export function createLibraryCard(folder: string | null, name?: string) {
  return navigator.locks.request(CARD_LIST_KEY, () => navigator.locks.request(LIBRARY_KEY, async () => {
    const data = readLibrary()
    const cards = loadCards()
    const index = catalog(data, cards.items, await listPdfs())
    const parent = folder && index.folders.has(folder) ? folder : null
    const names = new Set(index.group(parent).map(item => normalized(item.title)))
    const card = makeCard(cards.items)
    if (name !== undefined) {
      card.title = name.trim()
      if (!card.title) throw new Error('请输入 Card 名称。')
      if (names.has(normalized(card.title))) throw new Error('此目录已有同名资源。')
    } else {
      card.title = uniqueName({ kind: 'card', ...card, parent }, names)
    }
    const next = parent ? moveCard(data, card.id, parent) : data
    await publish(next, { ...cards, items: [...cards.items, card] }, [], [])
    return { card, data: next }
  }))
}

export function renameResource(item: Entry, value: string) {
  return navigator.locks.request(CARD_LIST_KEY, () => navigator.locks.request(LIBRARY_KEY, async () => {
    const data = readLibrary()
    const cards = loadCards()
    const files = await listPdfs()
    const index = catalog(data, cards.items, files)
    const resource = index.byKey.get(key(item))
    if (!resource) throw new Error('该资源已不存在。')
    let name = value.trim()
    if (!name || (item.kind === 'pdf' && name.toLowerCase() === '.pdf')) throw new Error('请输入名称。')
    if (item.kind === 'pdf' && !/\.pdf$/i.test(name)) name += '.pdf'
    if (index.group(resource.parent).some(entry => entry !== resource && normalized(entry.title) === normalized(name))) {
      throw new Error('此目录已有同名资源。')
    }
    if (item.kind === 'folder') {
      const next = nameFolder(data, name, resource.parent, item.id)
      localStorage.setItem(LIBRARY_KEY, JSON.stringify(next))
      window.dispatchEvent(new Event('notes-changed'))
      return next
    }
    if (item.kind === 'card') {
      saveCards({ ...cards, items: cards.items.map(card => card.id === item.id ? { ...card, title: name } : card) })
    } else await renamePdf(files.find(file => file.id === item.id)!, name)
    return data
  }))
}

export function copyResources(keys: string[], target: string | null) {
  return navigator.locks.request(CARD_LIST_KEY, () => navigator.locks.request(LIBRARY_KEY, async () => {
    const data = readLibrary()
    const cards = loadCards()
    const files = await listPdfs()
    const index = catalog(data, cards.items, files)
    const roots = index.roots(keys)
    index.checkTarget(roots, target)
    const items = index.descendants(roots)
    const ids = new Map(items.map(item => [key(item), crypto.randomUUID()]))
    const names = new Map<string | null, Set<string>>([[target, new Set(index.group(target).map(e => normalized(e.title)))]])
    const copies: Card[] = []
    const pdfs: PdfCopy[] = []
    const next = structuredClone(data)
    try {
      for (const item of items) {
        const id = ids.get(key(item))!
        const parent = ids.get('folder:' + item.parent) ?? target
        if (!names.has(parent)) names.set(parent, new Set())
        const title = uniqueName(item, names.get(parent)!)
        if (item.kind === 'folder') {
          next.folders.push({ id, name: title, parentId: parent })
        } else if (item.kind === 'pdf') {
          const file = files.find(file => file.id === item.id)!
          pdfs.push({ file: { ...file, id, name: title }, blob: await readPdf(item.id) })
          if (parent) next.placements.push({ pdfId: id, folderId: parent })
        } else {
          const copy = { id, title, persistenceKey: datasetKey('card:' + id) }
          copies.push(copy)
          await duplicateCanvas(cards.items.find(card => card.id === item.id)!, copy, ids)
          if (parent) (next.cardPlacements ??= []).push({ cardId: id, folderId: parent })
        }
      }
      await publish(next, { ...cards, items: [...cards.items, ...copies] }, [], pdfs)
      return next
    } catch (cause) {
      await Promise.allSettled(copies.map(card => deleteCanvas(card.persistenceKey)))
      throw cause
    }
  }))
}

// Called after the editor has flushed and released the shared workspace lease.
export async function deleteResources(keys: string[]) {
  await navigator.locks.request(CARD_LIST_KEY, () => navigator.locks.request(LIBRARY_KEY, async () => {
    const data = readLibrary()
    const cards = loadCards()
    const files = await listPdfs()
    const index = catalog(data, cards.items, files)
    const removed = new Set(index.descendants(index.roots(keys)).map(key))
    // Never delete a child added by another tab after the confirmation.
    if (removed.size !== keys.length) throw new Error('文件夹内容已变化，请重新确认删除范围。')
    if (cards.items.some(c => removed.has('card:' + c.id) && locksFor(c.id).length))
      throw new Error('另一台设备正在编辑此 Card，请稍后再删除。')
    const items = cards.items.filter(card => !removed.has('card:' + card.id))
    const pdfs = files.filter(file => removed.has('pdf:' + file.id))
    for (const card of items) {
      for (const source of await readSettledReferences(card.persistenceKey)) {
        const pdf = 'pdfId' in source
        if (removed.has(pdf ? 'pdf:' + source.pdfId : 'card:' + source.cardId)) {
          throw new Error((pdf ? '此 PDF' : '此 Card') + ' 仍被 Card 引用，请先移除「' + card.title + '」中的链接或选区。')
        }
      }
    }
    const pending = cards.items.filter(card => removed.has('card:' + card.id)).map(card => card.persistenceKey)
    const next = {
      folders: data.folders.filter(folder => !removed.has('folder:' + folder.id)),
      placements: data.placements.filter(item => !removed.has('pdf:' + item.pdfId)),
      cardPlacements: data.cardPlacements?.filter(item => !removed.has('card:' + item.cardId)),
    }
    await publish(next, {
      items, activeId: removed.has('card:' + cards.activeId) ? items[0]?.id ?? '' : cards.activeId,
      connections: cards.connections?.filter(pair => !pair.some(id => removed.has('card:' + id))),
      pendingDeletes: [...cards.pendingDeletes, ...pending],
    }, pdfs.map(file => file.id), [])
    recordDeletions([...removed])
    const cardIds = new Set(items.map(item => item.id))
    const pdfIds = new Set(files.filter(file => !removed.has('pdf:' + file.id)).map(file => file.id))
    await updateWorkspaces(current => pruneDocuments(pruneDocuments(current, 'card', cardIds), 'pdf', pdfIds))
  }))
}
