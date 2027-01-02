import { editingCard } from './textLocks'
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
  receiveCanvas,
  writeCanvas,
  savedSnapshot,
  readReferenceObjects,
  deleteCanvas,
  parseCanvas,
  readCanvas,
  waitForCanvasSaves,
  type CanvasData,
} from '../cards/canvasPersistence'
import { datasetKey, readActiveDataset, workspaceDataset } from '../dataset'
import { forgetReferenceIndex, REFERENCE_CHANGE, sourcesIn } from '../cards/pdfReferenceIndex'
import { publish } from '../library/batch'
import { WORKSPACES_KEY, updateWorkspaces } from '../workspace/workspaceStorage'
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
const encoded = new WeakMap<object, { blob: Blob; hash: string }>()
async function snapshot(rev: Revision, reusable?: Rows, delta?: Rows) {
  const { cards, library, pdfs } = rev
  const files = new Map<string, Blob>(),
    catalog: Catalog = {}
  const views = new Map<string, CanvasData['viewport']>()
  validateLibrary(library, new Set(pdfs.map((f) => f.id)), new Set(cards.items.map((c) => c.id)))
  for (const f of library.folders) catalog['folder:' + f.id] = { name: f.name, parent: f.parentId }
  for (const f of pdfs) {
    const parent = library.placements.find((p) => p.pdfId === f.id)?.folderId ?? null
    catalog['pdf:' + f.id] = { name: f.name, parent, hash: f.hash }
    if (!reusable || reusable['pdf:' + f.id]?.data?.hash !== f.hash) files.set(f.hash, await readPdf(f.id))
  }
  for (const [index, card] of cards.items.entries()) {
    const parent = library.cardPlacements?.find((p) => p.cardId === card.id)?.folderId ?? null
    const previous = reusable?.['card:' + card.id]?.data
    if (
      !delta?.['card:' + card.id] &&
      previous &&
      clean?.cards.items[index]?.id === card.id &&
      clean.tokens[index] === rev.tokens[index]
    ) {
      catalog['card:' + card.id] = { ...previous, name: card.title, parent }
      continue
    }
    const canvas = savedSnapshot(card.persistenceKey, rev.tokens[index]) ?? (await readCanvas(card.persistenceKey))
    if (canvas) views.set(card.id, canvas.viewport)
    const doc = canvas?.document ?? emptyDocument()
    const objects: [string, string][] = []
    for (const item of doc.objects) {
      let entry = encoded.get(item)
      if (!entry) {
        const blob = new Blob([canonical(item)])
        entry = { blob, hash: await sha(blob) }
        encoded.set(item, entry)
      }
      const { blob, hash } = entry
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

async function materialize(peer: Peer, output: Catalog, local: Snapshot, only?: Set<string>) {
  const manifest = manifestFor(output)
  const data: ValidatedBackup = { manifest, canvases: new Map(), pdfs: [] }
  await prefetch(
    peer,
    local.files,
    Object.entries(output).flatMap(([k, d]) =>
      only && !only.has(k) ? [] : (d.objects?.map((pair) => pair[1]) ?? []),
    ),
  )
  const pages = new Map<string, number>()
  async function get(hash: string) {
    if (!local.files.has(hash)) {
      const match = Object.entries(local.catalog).find(
        ([key, item]) => key.startsWith('pdf:') && item.hash === hash,
      )
      local.files.set(hash, match ? await readPdf(match[0].slice(4)) : await download(peer, hash))
    }
    return local.files.get(hash)!
  }
  for (const file of manifest.pdfs) {
    if (only && !only.has('pdf:' + file.id)) {
      pages.set(file.id, Number.MAX_SAFE_INTEGER)
      continue
    }
    const blob = new Blob([await get(file.hash)], { type: 'application/pdf' })
    pages.set(file.id, await verifyPdf(file, blob))
    data.pdfs.push({ file, blob })
  }
  for (const { id, title } of manifest.cards) {
    if (only && !only.has('card:' + id)) continue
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
    if (only)
      for (const obj of canvas.document.objects) {
        const ref = obj.type === 'pdf-region' ? obj.data : obj.type === 'link' ? obj.data.link : null
        if (
          ref &&
          typeof ref === 'object' &&
          'pdfId' in ref &&
          typeof ref.pdfId === 'string' &&
          pages.get(ref.pdfId) === Number.MAX_SAFE_INTEGER
        ) {
          const f = manifest.pdfs.find((f) => f.id === ref.pdfId)!
          pages.set(f.id, await verifyPdf(f, await get(f.hash)))
        }
      }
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
  safe: (canvas?: boolean) => boolean,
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
  const reuse = cleanCursor === key + ':' + base.cursor && !saved?.pending && !choices.size
  if (!manual && reuse && delta.cursor === base.cursor && equal(clean, rev)) return []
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
  const local = await snapshot(rev, reuse ? base.rows : undefined, delta.rows)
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
  const diff = new Set(
    [...Object.keys(output), ...Object.keys(local.catalog)].filter((k) => !equal(output[k], local.catalog[k])),
  )
  const incoming = diff.size > 0
  const live = !!saved && incoming && !choices.size
  const only = new Set(
    [...diff].filter((k) => {
      const a = local.catalog[k],
        b = output[k]
      return b && (!a || a.hash !== b.hash || a.paper !== b.paper || !equal(a.objects, b.objects))
    }),
  )
  const staged = incoming ? await materialize(peer, output, local, live ? only : undefined) : undefined
  if (live && staged) {
    const deleted = Object.keys(local.catalog).filter(
      (k) => !output[k] && (k.startsWith('pdf:') || k.startsWith('card:')),
    )
    if (deleted.length)
      for (const card of rev.cards.items) {
        if (!output['card:' + card.id]) continue
        const objects =
          staged.canvases.get(card.id)?.document.objects ?? (await readReferenceObjects(card.persistenceKey))
        for (const src of sourcesIn(objects))
          if (deleted.includes('pdfId' in src ? 'pdf:' + src.pdfId : 'card:' + src.cardId))
            throw new Error('删除与新引用冲突。请先处理「' + card.title + '」中的链接或选区。')
      }
  }
  const changed = Object.keys(changes).length > 0
  if (changed) {
    manifestFor(output)
    const files = new Map<string, Blob>()
    for (const [k, { data }] of Object.entries(changes)) {
      // The server already verified every blob referenced by its current row.
      const prior = remote[k]?.data
      const known = new Set(prior?.objects?.map(pair => pair[1]))
      for (const hash of data?.hash ? [data.hash] : (data?.objects?.map((pair) => pair[1]) ?? [])) {
        if (hash !== prior?.hash && !known.has(hash) && local.files.has(hash)) files.set(hash, local.files.get(hash)!)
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
    if (live && staged) {
      await install(rev, local.catalog, output, staged, safe)
      // Never reuse an incoming row as a local baseline until its token is observed.
      clean = {
        ...rev,
        tokens: rev.tokens.map((t, i) => (only.has('card:' + rev.cards.items[i].id) ? 'invalid' : t)),
      }
    }
    await store<Checkpoint>(checkpoint(peer, dataset), { cursor, rows: { ...remote, ...changes } })
    cleanCursor = key + ':' + cursor
  }
  if (staged && !live) {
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
    if (!live) clean = rev
  }
  return []
}

async function install(rev: Revision, before: Catalog, after: Catalog, data: ValidatedBackup, safe: (canvas?: boolean) => boolean) {
  const { manifest } = data
  const old = new Map(rev.cards.items.map((c, i) => [c.id, { ...c, token: rev.tokens[i] }]))
  const items = manifest.cards.map(({ id, title }) => ({
    id,
    title,
    persistenceKey: old.get(id)?.persistenceKey ?? datasetKey('card:' + id),
  }))
  const removed = rev.cards.items.filter((c) => !after['card:' + c.id])
  const removedFiles = rev.pdfs.filter(
    (f) =>
      !equal(before['pdf:' + f.id], after['pdf:' + f.id]) &&
      (!after['pdf:' + f.id] || data.pdfs.some((x) => x.file.id === f.id) || after['pdf:' + f.id].name !== f.name),
  )
  const catalogChanged =
    removedFiles.length ||
    data.pdfs.length ||
    !equal(items, rev.cards.items) ||
    !equal(manifest.library, { ...rev.library, cardPlacements: rev.library.cardPlacements ?? [] }) ||
    !equal(manifest.connections, rev.cards.connections ?? [])
  if (removed.some(c => editingCard(c.id))) throw new Error('等待本机编辑保存。')
  if (!safe(!catalogChanged)) throw new Error(retry)
  for (const [id, canvas] of data.canvases) {
    const original = old.get(id)
    if (!original) continue
    const prior = before['card:' + id],
      next = after['card:' + id]
    const hashes = new Map(prior.objects)
    forgetReferenceIndex(original.persistenceKey)
    await receiveCanvas(
      original.persistenceKey,
      original.token,
      (doc) => {
        const byId = new Map(doc.objects.map((o) => [o.id, o]))
        return {
          ...canvas.document,
          paper: prior.paper === next.paper ? doc.paper : canvas.document.paper,
          objects: canvas.document.objects.map((o, i) =>
            hashes.get(o.id) === next.objects![i][1] ? byId.get(o.id)! : o,
          ),
        }
      },
      () => safe(true),
    )
    window.dispatchEvent(new CustomEvent(REFERENCE_CHANGE, { detail: original.persistenceKey }))
  }
  if (!catalogChanged) return
  await navigator.locks.request(CARD_LIST_KEY, () =>
    navigator.locks.request(LIBRARY_KEY, async () => {
      const created: string[] = []
      try {
        for (const c of items)
          if (!old.has(c.id)) {
            const canvas = data.canvases.get(c.id)!
            // A retry can find a canvas staged before an interrupted catalog write.
            const existing = await readCanvas(c.persistenceKey)
            if (existing && !equal(existing.document, canvas.document))
              throw new Error('暂存画布与远端不一致，请检查后再同步。')
            if (!existing) {
              await writeCanvas(c.persistenceKey, canvas)
              created.push(c.persistenceKey)
            }
          }
        for (const f of removedFiles)
          if (after['pdf:' + f.id] && !data.pdfs.some((x) => x.file.id === f.id))
            data.pdfs.push({ file: manifest.pdfs.find((x) => x.id === f.id)!, blob: await readPdf(f.id) })
        const latest = await revision()
        if (
          !safe() ||
          !equal(latest.cards, rev.cards) ||
          !equal(latest.library, rev.library) ||
          !equal(latest.pdfs, rev.pdfs) ||
          removed.some((c) => old.get(c.id)?.token !== latest.tokens[rev.cards.items.indexOf(c)])
        )
          throw new Error(retry)
        await publish(
          manifest.library,
          {
            items,
            connections: manifest.connections,
            activeId: after['card:' + rev.cards.activeId] ? rev.cards.activeId : (items[0]?.id ?? ''),
            pendingDeletes: [...rev.cards.pendingDeletes, ...removed.map((c) => c.persistenceKey)],
          },
          removedFiles.map((f) => f.id),
          data.pdfs,
        )
      } catch (e) {
        await Promise.all(created.map(deleteCanvas))
        throw e
      }
    }),
  )
  await updateWorkspaces(() => manifestFor(after).workspaces)
  for (const key of [WORKSPACES_KEY, CARD_LIST_KEY, LIBRARY_KEY])
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: localStorage.getItem(key) }))
  window.dispatchEvent(new Event('cardinal-notes:pdfs-imported'))
}
