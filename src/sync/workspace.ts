import {
  checkManifest,
  restoreWorkspace,
  verifyCanvas,
  verifyPdf,
  type ValidatedBackup,
} from '../backup/workspaceBackup'
import { CARD_LIST_KEY, CARD_LIST_SUFFIX, loadCards } from '../cards/cardStorage'
import {
  canvasTokens,
  deleteCanvas,
  parseCanvas,
  readCanvas,
  waitForCanvasSaves,
  type CanvasData,
} from '../cards/canvasPersistence'
import { datasetKey, readActiveDataset, workspaceDataset } from '../dataset'
import { emptyDocument } from '../editor/document'
import { DELETIONS_KEY, LIBRARY_KEY, readLibrary, validateLibrary } from '../library/libraryStorage'
import { listPdfs, readPdf, removeStagedPdfs } from '../pdf/pdfStorage'
import { pruneDocuments, readWorkspaces } from '../workspace/workspaceStorage'
import { canonical, equal, reconcile, type Catalog, type Choice, type Conflict, type Rows } from './merge'
import { call, download, prefetch, sha, store, upload, type Checkpoint, type Peer } from './transport'

const retry = '本地数据发生变化，稍后重试。'
const checkpoint = (peer: Peer, dataset: string) => peer.pin + ':' + dataset
const generation = (dataset: string) => datasetKey('sync-generation', dataset)

async function revision() {
  if (readActiveDataset() !== workspaceDataset || !localStorage.getItem(CARD_LIST_KEY)) throw new Error(retry)
  await waitForCanvasSaves()
  const cards = loadCards()
  const library = readLibrary()
  const pdfs = await listPdfs()
  const tokens = await canvasTokens(cards.items.map((c) => c.persistenceKey))
  return { cards, library, pdfs, tokens }
}
type Revision = Awaited<ReturnType<typeof revision>>
async function snapshot(rev: Revision, reusable?: Rows) {
  const { cards, library, pdfs } = rev
  const files = new Map<string, Blob>(),
    catalog: Catalog = {}
  const views = new Map<string, CanvasData['viewport']>()
  validateLibrary(library, new Set(pdfs.map((f) => f.id)), new Set(cards.items.map((c) => c.id)))
  for (const f of library.folders) catalog['folder:' + f.id] = { name: f.name, parent: f.parentId }
  for (const f of pdfs) {
    const parent = library.placements.find((p) => p.pdfId === f.id)?.folderId ?? null
    catalog['pdf:' + f.id] = { name: f.name, parent, hash: f.hash }
    files.set(f.hash, await readPdf(f.id))
  }
  for (const [index, card] of cards.items.entries()) {
    const parent = library.cardPlacements?.find((p) => p.cardId === card.id)?.folderId ?? null
    const previous = reusable?.['card:' + card.id]?.data
    if (previous && clean?.cards.items[index]?.id === card.id && clean.tokens[index] === rev.tokens[index]) {
      catalog['card:' + card.id] = { ...previous, name: card.title, parent }
      continue
    }
    const canvas = await readCanvas(card.persistenceKey)
    if (canvas) views.set(card.id, canvas.viewport)
    const doc = canvas?.document ?? emptyDocument()
    const objects: [string, string][] = []
    for (const item of doc.objects) {
      const blob = new Blob([canonical(item)])
      const hash = await sha(blob)
      files.set(hash, blob)
      objects.push([item.id, hash])
    }
    catalog['card:' + card.id] = { name: card.title, parent, paper: canonical(doc.paper), objects }
  }
  for (const pair of cards.connections ?? [])
    catalog['edge:' + [...pair].sort().join(':')] = { name: '连接', parent: null }
  return { catalog, files, views }
}
type Snapshot = Awaited<ReturnType<typeof snapshot>>

function manifestFor(output: Catalog) {
  const manifest: ValidatedBackup['manifest'] = {
    format: 'cardinal-notes-backup',
    version: 5,
    cards: [],
    pdfs: [],
    library: { folders: [], placements: [], cardPlacements: [] },
    connections: [],
    workspaces: readWorkspaces(),
  }
  const { library } = manifest
  for (const [k, d] of Object.entries(output)) {
    const [kind, id, to] = k.split(':')
    if (kind === 'card') {
      manifest.cards.push({ id, title: d.name, canvas: true })
      if (d.parent) library.cardPlacements!.push({ cardId: id, folderId: d.parent })
    } else if (kind === 'pdf') {
      manifest.pdfs.push({ id, name: d.name, hash: d.hash! })
      if (d.parent) library.placements.push({ pdfId: id, folderId: d.parent })
    } else if (kind === 'folder') library.folders.push({ id, name: d.name, parentId: d.parent })
    else if (kind === 'edge') manifest.connections!.push([id, to])
    else throw new Error('未知资源类型。')
  }
  const cards = new Set(manifest.cards.map((c) => c.id)),
    pdfs = new Set(manifest.pdfs.map((f) => f.id))
  const workspaces = pruneDocuments(pruneDocuments(manifest.workspaces, 'card', cards), 'pdf', pdfs)
  manifest.workspaces = {
    ...workspaces,
    items: workspaces.items.map((s) =>
      s.folderId && !output['folder:' + s.folderId] ? { ...s, folderId: null } : s,
    ),
  }
  try {
    return checkManifest(manifest)
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : '资源关系无效。'
    throw new Error(detail + ' 已暂停合并。请检查两端最近移动或删除的资源，修正关联后重试。')
  }
}

async function materialize(peer: Peer, output: Catalog, local: Snapshot) {
  const manifest = manifestFor(output)
  const data: ValidatedBackup = { manifest, canvases: new Map(), pdfs: [] }
  await prefetch(
    peer,
    local.files,
    Object.values(output).flatMap((d) => d.objects?.map((pair) => pair[1]) ?? []),
  )
  const pages = new Map<string, number>()
  async function get(hash: string) {
    if (!local.files.has(hash)) local.files.set(hash, await download(peer, hash))
    return local.files.get(hash)!
  }
  for (const file of manifest.pdfs) {
    const blob = new Blob([await get(file.hash)], { type: 'application/pdf' })
    pages.set(file.id, await verifyPdf(file, blob))
    data.pdfs.push({ file, blob })
  }
  for (const { id, title } of manifest.cards) {
    const item = output['card:' + id]
    const objects = []
    for (const [objectId, hash] of item.objects!) {
      const object = JSON.parse(await (await get(hash)).text())
      if (object.id !== objectId) throw new Error('画布对象 ID 不匹配。')
      objects.push(object)
    }
    const canvas = parseCanvas({
      document: { version: 1, paper: JSON.parse(item.paper!), objects },
      viewport: local.views.get(id) ?? { x: 0, y: 0, zoom: 1 },
    })
    verifyCanvas(canvas, title, pages)
    data.canvases.set(id, canvas)
  }
  return data
}

// Only retire generations created by sync. Never remove the original or a user restore.
async function retire(dataset: string, peer: Peer) {
  if (!dataset || readActiveDataset() === dataset || localStorage.getItem(generation(dataset)) !== peer.pin) return
  const prefix = datasetKey('', dataset)
  const cards = JSON.parse(localStorage.getItem(datasetKey(CARD_LIST_SUFFIX, dataset)) ?? 'null')
  if (!cards) return
  for (const card of cards.items) {
    if (card.persistenceKey === prefix + 'card:' + card.id) await deleteCanvas(card.persistenceKey)
  }
  await removeStagedPdfs(dataset)
  await store(checkpoint(peer, dataset), null)
  for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) localStorage.removeItem(key)
}

export type Apply = (task: () => Promise<void>) => Promise<void>
let clean: Revision | undefined
let cleanCursor: string | undefined
type Journal = Checkpoint & { pending?: { operation: string; changes: Rows } }
export async function sync(
  peer: Peer,
  choices: Map<string, Choice>,
  apply: Apply,
  manual: boolean,
): Promise<Conflict[]> {
  const key = checkpoint(peer, workspaceDataset)
  const saved = await store<Journal>(key)
  let base: Checkpoint = saved ?? { cursor: 0, rows: {} }
  if (saved?.pending) {
    // A disconnected upload may have committed even if the reply never arrived.
    const { operation, changes } = saved.pending
    const { cursor } = await call<{ cursor: number | null }>(peer, 'receipt', { operation })
    if (cursor !== null) base = { cursor, rows: { ...saved.rows, ...changes } }
  }
  const delta = await call<Checkpoint>(peer, 'pull', { cursor: base.cursor })
  const remote = { ...base.rows, ...delta.rows }
  const rev = await revision()
  const reuse = cleanCursor === key + ':' + base.cursor && delta.cursor === base.cursor && !saved?.pending
  if (!manual && reuse && equal(clean, rev)) return []
  if (
    Object.entries(base.rows).some(([k, r]) => k.startsWith('folder:') && r.data) &&
    !localStorage.getItem(LIBRARY_KEY)
  )
    throw new Error('本地目录记录缺失，已暂停同步。')
  for (const [i, c] of rev.cards.items.entries()) {
    const prior = base.rows['card:' + c.id]?.data
    if (!rev.tokens[i] && prior && (prior.objects?.length || prior.paper !== canonical(emptyDocument().paper)))
      throw new Error('本地画布记录缺失，已暂停同步。')
  }
  const local = await snapshot(rev, reuse ? base.rows : undefined)
  const receipts = localStorage.getItem(DELETIONS_KEY)
  const { changes, conflicts, output } = reconcile(
    base.rows,
    local.catalog,
    remote,
    peer.device,
    choices,
    new Set<string>(JSON.parse(receipts ?? '[]')),
  )
  if (conflicts.length) return conflicts
  const incoming = !equal(output, local.catalog)
  const staged = incoming ? await materialize(peer, output, reuse ? await snapshot(rev) : local) : undefined
  const changed = Object.keys(changes).length > 0
  if (changed) {
    manifestFor(output)
    const files = new Map<string, Blob>()
    for (const { data } of Object.values(changes)) {
      for (const hash of data?.hash ? [data.hash] : (data?.objects?.map((pair) => pair[1]) ?? [])) {
        if (local.files.has(hash)) files.set(hash, local.files.get(hash)!)
      }
    }
    await upload(peer, files)
  }
  async function commit(dataset: string) {
    if (!equal(rev, await revision())) throw new Error(retry)
    let cursor = delta.cursor
    if (changed) {
      const operation = crypto.randomUUID()
      if (!staged) await store<Journal>(key, { cursor, rows: remote, pending: { operation, changes } })
      const result = await call<{ cursor: number }>(peer, 'publish', { cursor, changes, operation })
      cursor = result.cursor
    }
    await store<Checkpoint>(checkpoint(peer, dataset), { cursor, rows: { ...remote, ...changes } })
    cleanCursor = key + ':' + cursor
  }
  if (staged) {
    await apply(async () => {
      if (!equal(rev, await revision())) throw new Error(retry)
      staged.manifest = manifestFor(output)
      let candidate = ''
      try {
        await restoreWorkspace(staged, async (dataset) => {
          candidate = dataset
          localStorage.setItem(generation(dataset), peer.pin)
          const pref = localStorage.getItem(datasetKey('library-view'))
          if (pref) localStorage.setItem(datasetKey('library-view', dataset), pref)
          await commit(dataset)
        })
      } catch (error) {
        if (candidate && candidate !== readActiveDataset()) {
          localStorage.removeItem(generation(candidate))
          localStorage.removeItem(datasetKey('library-view', candidate))
          await store(checkpoint(peer, candidate), null).catch(console.error)
        }
        throw error
      }
      await retire(workspaceDataset, peer).catch(console.error)
      window.dispatchEvent(new Event('sync-reload'))
      window.location.reload()
    })
  } else {
    await commit(workspaceDataset)
    if (receipts && receipts === localStorage.getItem(DELETIONS_KEY)) localStorage.removeItem(DELETIONS_KEY)
    clean = rev
  }
  return []
}
