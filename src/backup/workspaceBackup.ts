import { BlobReader, BlobWriter, TextReader, ZipReader, ZipWriter, type FileEntry } from '@zip.js/zip.js'
import { CARD_LIST_SUFFIX, loadCards, type CardListState } from '../cards/cardStorage'
import { validLinkData, validTarget, type Connection } from '../cards/links'
import { validRegion } from '../cards/pdfReferenceIndex'
import { geometryObjects } from '../editor/geometry'
import { imageObject, inkObject, textObject } from '../editor/objects'
import { ACTIVE_DATASET_KEY, datasetKey, readActiveDataset, workspaceDataset } from '../dataset'
import { openPdf, pdfHash } from '../pdf/pdfDocument'
import { listPdfs, readPdf, removeStagedPdfs, writeRestoredPdfs, type PdfFile } from '../pdf/pdfStorage'
import { matchesLiveCanvas, readCanvas, deleteCanvas, parseCanvas, writeCanvas, type CanvasData, type LiveCanvas } from '../cards/canvasPersistence'

import { LIBRARY_KEY, libraryKey, readLibrary, validateLibrary, type LibraryData } from '../library/libraryStorage'

import { documentIds, pruneDocuments, readWorkspaces, validateWorkspaces, WORKSPACES_KEY, type WorkspaceData } from '../workspace/workspaceStorage'

const FORMAT = 'cardinal-notes-backup'
const VERSION = 5
const LIMIT = 512 * 1024 * 1024
const JSON_LIMIT = 32 * 1024 * 1024
const MAX_ENTRIES = 10_000
const MANIFEST = 'backup.json'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Manifest = {
  format: typeof FORMAT
  version: number
  workspaces: WorkspaceData
  cards: { id: string; title: string; canvas: boolean }[]
  connections?: Connection[]
  pdfs: PdfFile[]
  library: LibraryData
}

export type ValidatedBackup = {
  manifest: Manifest
  canvases: Map<string, CanvasData>
  pdfs: { file: PdfFile; blob: Blob }[]
}

const cardPath = (id: string) => `cards/${id}.json`
const pdfPath = (id: string) => `pdfs/${id}.pdf`

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export function checkManifest(value: unknown): Manifest {
  const manifest = value as Manifest | null
  check(manifest?.format === FORMAT, '这不是 Cardinal Notes 备份。')
  check(manifest.version === VERSION || manifest.version === 4, '备份格式版本不兼容。')
  check(Array.isArray(manifest.cards) && Array.isArray(manifest.pdfs), '备份缺少 Card 或 PDF 清单。')

  const cards = new Set<string>()
  for (const card of manifest.cards) {
    check(card && typeof card.id === 'string' && UUID.test(card.id) && !cards.has(card.id) &&
      typeof card.title === 'string' && card.title.trim() && typeof card.canvas === 'boolean', 'Card 清单无效或存在重复 ID。')
    cards.add(card.id)
  }

  if (manifest.connections !== undefined) {
    check(Array.isArray(manifest.connections), 'Card 关联清单无效。')
    const seen = new Set<string>()
    for (const pair of manifest.connections) {
      check(Array.isArray(pair) && pair.length === 2 && pair[0] !== pair[1] &&
        pair.every(id => cards.has(id)), 'Card 关联目标无效。')
      const key = [...pair].sort().join(':')
      check(!seen.has(key), 'Card 关联重复。')
      seen.add(key)
    }
  }

  const pdfIds = new Set<string>()
  for (const file of manifest.pdfs) {
    check(file && typeof file.id === 'string' && UUID.test(file.id) && !pdfIds.has(file.id) &&
      typeof file.name === 'string' && file.name && typeof file.hash === 'string' &&
      /^[a-f0-9]{64}$/.test(file.hash), 'PDF 清单无效、ID 重复。')
    pdfIds.add(file.id)
  }
  const library = validateLibrary(manifest.library, pdfIds, cards)
  const workspaces = validateWorkspaces(manifest.workspaces)
  for (const session of workspaces.items) {
    check(documentIds(session, 'card').every((id) => cards.has(id)) && documentIds(session, 'pdf').every((id) => pdfIds.has(id)),
      '工作区引用的文档不在备份清单中。')
  }
  return { ...manifest, library, workspaces }
}

export async function verifyPdf(file: PdfFile, blob: Blob) {
  const bytes = await blob.arrayBuffer()
  check(bytes.byteLength && await pdfHash(bytes) === file.hash, `PDF 内容不完整或校验失败：${file.name}`)
  const task = openPdf(bytes)
  try {
    const pdf = await task.promise
    await pdf.getPage(1)
    return pdf.numPages
  } catch {
    throw new Error(`备份中的 PDF 无法读取：${file.name}`)
  } finally {
    await task.destroy().catch(() => undefined)
  }
}

export function verifyCanvas(canvas: CanvasData, title: string, pages: Map<string, number>) {
  const definitions = [...geometryObjects, textObject, inkObject, imageObject, { type: 'link', validate: validLinkData }]
  for (const { type, data } of canvas.document.objects) {
    if (type === 'link') {
      const link = data.link
      // Deleted Cards leave editable links, while referenced PDFs are protected.
      check(validTarget(link) && (link.kind === 'card' ? UUID.test(link.cardId) :
        link.pageNumber <= (pages.get(link.pdfId) ?? 0)), `链接目标无效：${title}`)
    }
    if (type === 'pdf-region') {
      check(validRegion(data) && data.pageNumber <= (pages.get(data.pdfId) ?? 0), `PDF 选区或来源无效：${title}`)
    } else {
      check(definitions.find(definition => definition.type === type)?.validate(data), `画布对象无效：${title}`)
    }
  }
}

export async function exportWorkspace(canvases: LiveCanvas[]) {
  const state = loadCards()
  const pdfs = await listPdfs()
  const workspaces = await navigator.locks.request(WORKSPACES_KEY, () => pruneDocuments(
    pruneDocuments(readWorkspaces(), 'card', new Set(state.items.map(({ id }) => id))),
    'pdf', new Set(pdfs.map(({ id }) => id)),
  ))
  const library = await navigator.locks.request(LIBRARY_KEY, readLibrary)
  const ids = new Set(state.items.map(card => card.id))
  library.cardPlacements = library.cardPlacements?.filter(item => ids.has(item.cardId))
  const manifest: Manifest = {
    format: FORMAT,
    version: VERSION,
    workspaces,
    connections: state.connections ?? [],
    cards: state.items.map(({ id, title }) => ({ id, title, canvas: false })),
    pdfs,
    library,
  }
  const writer = new ZipWriter(new BlobWriter('application/zip'), { level: 0, useWebWorkers: false })
  let total = 0
  let count = 0

  function reserve(size: number) {
    total += size
    count += 1
    check(total <= LIMIT && count <= MAX_ENTRIES, '备份超过本版的文件大小或条目上限。')
  }

  async function addBlob(path: string, blob: Blob) {
    reserve(blob.size)
    await writer.add(path, new BlobReader(blob))
  }

  async function addJson(path: string, value: unknown) {
    const json = JSON.stringify(value)
    const reader = new TextReader(json)
    const size = new Blob([json]).size
    check(size <= JSON_LIMIT, '备份中的清单或画布记录过大。')
    reserve(size)
    await writer.add(path, reader)
  }

  try {
    const pages = new Map<string, number>()
    for (const file of pdfs) {
      const blob = await readPdf(file.id).catch(() => { throw new Error(`本地 PDF 文件缺失：${file.name}`) })
      check(total + blob.size <= LIMIT, '备份超过 512 MiB。')
      pages.set(file.id, await verifyPdf(file, blob))
      await addBlob(pdfPath(file.id), blob)
    }
    const remaining = new Map(canvases.map(canvas => [canvas.persistenceKey, canvas]))
    for (const [index, card] of state.items.entries()) {
      const data = await readCanvas(card.persistenceKey)
      const live = remaining.get(card.persistenceKey)
      if (live) {
        check(matchesLiveCanvas(data, live), '当前画布的最新修改尚未写入磁盘，导出已停止。')
        remaining.delete(card.persistenceKey)
      }
      if (!data) continue
      verifyCanvas(data, card.title, pages)
      manifest.cards[index].canvas = true
      await addJson(cardPath(card.id), data)
    }
    check(!remaining.size, '当前 Card 已经改变，请重新导出。')
    checkManifest(manifest)
    await addJson(MANIFEST, manifest)
  } catch (error) {
    await writer.close().catch(() => undefined)
    throw error
  }
  const blob = await writer.close()
  check(blob.size <= LIMIT, '备份超过 512 MiB。')
  return blob
}

export async function readBackup(file: Blob): Promise<ValidatedBackup> {
  check(file.size > 0 && file.size <= LIMIT, '请选择不超过 512 MiB 的 ZIP 备份。')
  const reader = new ZipReader(new BlobReader(file), { checkCrc32: true, strictness: 'strict' })
  try {
    const files = await reader.getEntries({ strictness: 'strict' }).catch(() => { throw new Error('ZIP 无法读取或已损坏。') })
    check(files.length <= MAX_ENTRIES, '备份条目数超出上限。')
    const entries = new Map<string, FileEntry>()
    let total = 0
    for (const entry of files) {
      // The backup writer uses stored ZIP entries. Validate sizes before reading any payload.
      check(!entry.directory && !entries.has(entry.filename) && !entry.encrypted &&
        entry.compressionMethod === 0 && entry.uncompressedSize === entry.compressedSize &&
        Number.isSafeInteger(entry.uncompressedSize) && entry.uncompressedSize >= 0, '备份包含重复或不支持的 ZIP 条目。')
      total += entry.uncompressedSize
      check(total <= LIMIT && total <= file.size, '备份内容大小无效。')
      entries.set(entry.filename, entry)
    }

    async function read(path: string, max = LIMIT, type?: string) {
      const entry = entries.get(path)
      check(entry, `备份缺少必要文件：${path}`)
      check(entry.uncompressedSize <= max, `备份文件过大：${path}`)
      entries.delete(path)
      try {
        const blob = await entry.getData(new BlobWriter(type), { checkCrc32: true, useWebWorkers: false })
        check(blob.size === entry.uncompressedSize, '文件大小不符。')
        return blob
      } catch {
        throw new Error(`ZIP 校验失败或文件损坏：${path}`)
      }
    }

    async function readJson(path: string): Promise<unknown> {
      const blob = await read(path, JSON_LIMIT)
      try {
        return JSON.parse(await blob.text()) as unknown
      } catch {
        throw new Error(`备份 JSON 无效：${path}`)
      }
    }

    const manifest = checkManifest(await readJson(MANIFEST))
    const pdfs: ValidatedBackup['pdfs'] = []
    const pages = new Map<string, number>()
    for (const file of manifest.pdfs) {
      const blob = await read(pdfPath(file.id), LIMIT, 'application/pdf')
      pages.set(file.id, await verifyPdf(file, blob))
      pdfs.push({ file, blob })
    }

    const canvases = new Map<string, CanvasData>()
    for (const card of manifest.cards) {
      if (!card.canvas) continue
      const data = parseCanvas(await readJson(cardPath(card.id)))
      verifyCanvas(data, card.title, pages)
      canvases.set(card.id, data)
    }
    check(entries.size === 0, '备份包含未列入清单的文件。')
    return { manifest, canvases, pdfs }
  } finally {
    await reader.close().catch(() => undefined)
  }
}

export async function restoreWorkspace({ manifest, canvases, pdfs }: ValidatedBackup,
  beforeSwitch?: (dataset: string) => Promise<void>) {
  check(readActiveDataset() === workspaceDataset, '当前数据已在另一标签页切换，请刷新后重试。')
  const dataset = crypto.randomUUID()
  const cardsKey = datasetKey(CARD_LIST_SUFFIX, dataset)
  const workspacesKey = datasetKey('workspaces', dataset)
  const foldersKey = libraryKey(dataset)
  const cards: CardListState = {
    items: manifest.cards.map(({ id, title }) => ({ id, title, persistenceKey: datasetKey(`card:${id}`, dataset) })),
    activeId: manifest.cards[0]?.id ?? '',
    connections: manifest.connections ?? [],
    pendingDeletes: [],
  }
  const created: string[] = []
  try {
    for (const card of cards.items) {
      const canvas = canvases.get(card.id)
      if (!canvas) continue
      created.push(card.persistenceKey)
      await writeCanvas(card.persistenceKey, canvas)
    }
    await writeRestoredPdfs(dataset, pdfs)
    localStorage.setItem(cardsKey, JSON.stringify(cards))
    localStorage.setItem(workspacesKey, JSON.stringify(manifest.workspaces))
    localStorage.setItem(foldersKey, JSON.stringify(manifest.library))
    await beforeSwitch?.(dataset)
    // A single atomic pointer write activates both Card and PDF data on the next load.
    localStorage.setItem(ACTIVE_DATASET_KEY, dataset)
  } catch (error) {
    localStorage.removeItem(cardsKey)
    localStorage.removeItem(workspacesKey)
    localStorage.removeItem(foldersKey)
    await Promise.all([...created.map(deleteCanvas), removeStagedPdfs(dataset)])
    if (error instanceof DOMException && error.name === 'QuotaExceededError') {
      throw new Error('浏览器存储空间不足，恢复未切换，当前数据仍可使用。')
    }
    throw new Error('恢复写入失败，当前数据仍可使用。', { cause: error })
  }
}
