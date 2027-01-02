import { normalizeLink } from './links'
import type { NoteDocument, NoteEditor, NoteObject, Viewport } from '../editor'
import { emptyDocument, parseDocument, sameSpacing, History } from '../editor/document'

export type CanvasData = { document: NoteDocument; viewport: Viewport }
export type LiveCanvas = CanvasData & { persistenceKey: string }
type Header = Pick<NoteDocument, 'version' | 'paper'> & { order: string[]; token: string }
type Loaded = { data: CanvasData; token?: string; legacy?: NoteObject[] }

const stores = ['documents', 'objects', 'views']
const initialView = { x: 0, y: 0, zoom: 1 }
// Compound keys allow references to be read without loading any ink samples.
const range = (...prefix: string[]) => IDBKeyRange.bound(prefix, [...prefix, []])
let connection: Promise<IDBDatabase> | undefined

function database() {
  return connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('cardinal-notes:canvas', 1)
    request.onupgradeneeded = () => {
      for (const store of stores) request.result.createObjectStore(store)
    }
    request.onerror = () => { connection = undefined; reject(request.error) }
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => { db.close(); connection = undefined }
      db.onclose = () => { connection = undefined }
      resolve(db)
    }
  })
}

function transaction<T>(db: IDBDatabase, mode: IDBTransactionMode, run: (
  tx: IDBTransaction, done: (value: T) => void, fail: (cause: unknown) => void
) => void) {
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(stores, mode)
    let result: T
    let failure: unknown
    tx.oncomplete = () => resolve(result)
    tx.onabort = () => reject(failure ?? tx.error ?? new Error('画布事务已中止。'))
    function fail(cause: unknown) {
      failure = cause
      tx.abort()
    }
    try { run(tx, value => { result = value }, fail) } catch (error) { fail(error) }
  })
}

export function parseCanvas(value: unknown): CanvasData {
  const canvas = value as CanvasData
  const view = canvas?.viewport
  if (!view || ![view.x, view.y, view.zoom].every(Number.isFinite) || view.zoom < 0.01 || view.zoom > 8) {
    throw new Error('画布视图无效。')
  }
  const document = parseDocument(canvas.document)
  document.objects = document.objects.map(normalizeLink)
  return { document, viewport: { x: view.x, y: view.y, zoom: view.zoom } }
}

async function load(key: string): Promise<Loaded> {
  const db = await database()
  const { header, objects, viewport } = await transaction<{
    header?: Header; objects: NoteObject[]; viewport?: Viewport
  }>(db, 'readonly', (tx, done) => {
    const header = tx.objectStore('documents').get(key)
    const objects = tx.objectStore('objects').getAll(range(key))
    const view = tx.objectStore('views').get(key)
    view.onsuccess = () => done({ header: header.result, objects: objects.result, viewport: view.result })
  })
  if (!header && !objects.length && !viewport) return { data: { document: emptyDocument(), viewport: initialView } }
  if (!header || !header.token || header.order.length !== objects.length) throw new Error('画布记录不完整。')
  const byId = new Map(objects.map(object => [object.id, object]))
  const document = { version: header.version, paper: header.paper, objects: header.order.map(id => byId.get(id)) }
  const data = parseCanvas({ document, viewport })
  const legacy = objects.filter(o => normalizeLink(o) !== o)
  return { data, token: header.token, legacy }
}

// The header, object delta and view commit together. A stale tab must never overwrite
// a more recent document or silently recreate a deleted Card.
function save(db: IDBDatabase, key: string, previous: Loaded, data: CanvasData) {
  const changed = !previous.token || previous.data.document !== data.document
  const token = changed ? crypto.randomUUID() : previous.token
  const result = transaction<Loaded>(db, 'readwrite', (tx, done, fail) => {
    const headers = tx.objectStore('documents')
    const request = headers.get(key)
    request.onsuccess = () => {
      try {
        if (request.result?.token !== previous.token) {
          throw new Error('另一标签页已更改此 Card，本页修改未保存。')
        }
        if (changed) {
          const records = tx.objectStore('objects')
          const old = new Map(previous.data.document.objects.map(object => [object.id, object]))
          // Rewrite normalized records on the first edit.
          for (const item of previous.legacy ?? []) old.set(item.id, item)
          const { version, paper, objects } = data.document
          const order = objects.map(object => {
            const before = old.get(object.id)
            if (before && before.type !== object.type) records.delete([key, before.type, before.id])
            if (before !== object) records.put(object, [key, object.type, object.id])
            old.delete(object.id)
            return object.id
          })
          for (const { type, id } of old.values()) records.delete([key, type, id])
          headers.put({ version, paper, order, token }, key)
        }
        tx.objectStore('views').put(data.viewport, key)
        done({ token, data, legacy: changed ? undefined : previous.legacy })
      } catch (error) { fail(error) }
    }
  })
  if (changed) void result.then(() => window.dispatchEvent(new Event('notes-changed')), () => {})
  return result
}

export async function writeCanvas(key: string, data: CanvasData) {
  await save(await database(), key, { data: { document: emptyDocument(), viewport: initialView } }, data)
}

// Reuse immutable snapshots only while the saved revision still belongs to
// this tab. The last write may finish after the editor has been unmounted.
const histories = new Map<string, { token?: string; history: History<NoteDocument> }>()
const pending = new Map<string, Promise<void>>()
const failed = new Map<string, { saved: Loaded; draft: CanvasData; error: Error }>()

export async function waitForCanvasSaves(key?: string) {
  if (key) await pending.get(key)
  else await Promise.all(pending.values())
  const failure = key ? failed.get(key) : failed.values().next().value
  if (failure) throw failure.error
}

export async function readCanvas(key: string) {
  await waitForCanvasSaves(key)
  const { data, token } = await load(key)
  return token ? data : null
}

export async function canvasTokens(keys: string[]) {
  return transaction<(string | null)[]>(await database(), 'readonly', (tx, done) => {
    const tokens: (string | null)[] = []
    for (const key of keys) {
      const request = tx.objectStore('documents').get(key)
      request.onsuccess = () => tokens.push(request.result?.token ?? null)
    }
    done(tokens)
  })
}

// Standalone links and PDF regions have their own indexed key ranges.
export async function readReferenceObjects(key: string) {
  await waitForCanvasSaves(key)
  return transaction<NoteObject[]>(await database(), 'readonly', (tx, done) => {
    const records = tx.objectStore('objects')
    const regions = records.getAll(range(key, 'pdf-region'))
    const links = records.getAll(range(key, 'link'))
    links.onsuccess = () => done(regions.result.concat(links.result))
  })
}

export function matchesLiveCanvas(data: CanvasData | null, live: LiveCanvas) {
  const { document, viewport } = data ?? { document: emptyDocument(), viewport: initialView }
  // Creators and the document parser may insert keys in different orders.
  return viewport.x === live.viewport.x && viewport.y === live.viewport.y && viewport.zoom === live.viewport.zoom &&
    document.version === live.document.version && document.paper.x === live.document.paper.x &&
    document.paper.y === live.document.paper.y && document.paper.background === live.document.paper.background && document.paper.width === live.document.paper.width &&
    document.paper.height === live.document.paper.height && sameSpacing(document.paper, live.document.paper) &&
    document.objects.length === live.document.objects.length &&
    document.objects.every((object, index) => {
      const expected = live.document.objects[index]
      return object.id === expected.id && object.type === expected.type &&
        JSON.stringify(object.original) === JSON.stringify(expected.original) &&
        JSON.stringify(object.transform) === JSON.stringify(expected.transform) &&
        JSON.stringify(object.data) === JSON.stringify(expected.data)
    })
}

export async function verifySavedCanvas(live: LiveCanvas) {
  if (!matchesLiveCanvas(await readCanvas(live.persistenceKey), live)) throw new Error('当前画布仍有未保存的修改。')
}

// Reuse immutable objects only after their IndexedDB transaction has committed.
const recent = new Map<string,{token:string;data:WeakRef<CanvasData>}>()
export function savedSnapshot(key:string,token:string|null) {
  const cached=recent.get(key)
  return cached && cached.token===token ? cached.data.deref() : undefined
}

const mounted = new Map<string, Set<(token:string|null, change:(doc:NoteDocument)=>NoteDocument)=>void>>()

export async function receiveCanvas(key:string, token:string|null, change:(doc:NoteDocument)=>NoteDocument, safe:()=>boolean) {
  await waitForCanvasSaves(key)
  const viewers=mounted.get(key)
  if (viewers?.size) {
    if (viewers.size!==1 || !safe()) throw new Error('等待画布空闲后重试。')
    for (const receive of viewers) receive(token,change)
    await waitForCanvasSaves(key)
  } else {
    const db=await database()
    const previous=await load(key)
    if ((previous.token??null)!==token || mounted.has(key) || !safe()) throw new Error('画布已变化，稍后重试。')
    await save(db,key,previous,{...previous.data,document:change(previous.data.document)})
  }
}

export async function openCanvas(key: string) {
  await pending.get(key)
  const db = await database()
  const recovery = failed.get(key)
  let saved = recovery?.saved ?? await load(key)
  const data = recovery?.draft ?? saved.data
  const cached = histories.get(key)
  const history = cached && cached.token === saved.token
    ? cached.history : new History(data.document)

  function watch(editor: NoteEditor, report: (error: string) => void) {
    // Only consume the cache after mounting. A fast tab switch may cancel an open.
    histories.delete(key)
    // Use the editor's document identity as the delta baseline.
    if (!recovery) saved.data = { document: editor.committedDocument, viewport: data.viewport }
    let draft = { document: editor.committedDocument, viewport: data.viewport }
    let timer: number | undefined
    let closed = false
    let running = false
    async function drain() {
      while (true) {
        const next = draft
        try {
          saved = await save(db, key, saved, next)
          if (saved.token) recent.set(key,{token:saved.token,data:new WeakRef(saved.data)})
          failed.delete(key)
          if (!closed) report('')
        } catch (cause) {
          const error = cause instanceof Error && cause.name === 'Error' ? cause : new Error('画布保存失败，请检查存储空间。', { cause })
          failed.set(key, { saved, draft, error })
          if (!closed) report(error.message)
          break
        }
        if (draft === next) break
      }
      running = false
      pending.delete(key)
    }
    function flush() {
      window.clearTimeout(timer)
      timer = undefined
      if (running) return
      const { viewport } = saved.data
      const view = draft.viewport
      if (saved.data.document === draft.document && view.x === viewport.x && view.y === viewport.y && view.zoom === viewport.zoom) return
      running = true
      pending.set(key, drain())
    }
    const unsubscribe = editor.subscribe(() => {
      const document = editor.committedDocument
      const { viewport } = editor.getSnapshot()
      const before = draft
      if (before.document === document && before.viewport.x === viewport.x && before.viewport.y === viewport.y &&
          before.viewport.zoom === viewport.zoom) return
      draft = { document, viewport }
      if (before.document !== document) flush()
      else timer ??= window.setTimeout(flush, 150)
    })
    function receive(token:string|null, change:(doc:NoteDocument)=>NoteDocument) {
      if (running || closed || (saved.token??null)!==token || saved.data.document!==editor.committedDocument)
        throw new Error('等待本机编辑保存。')
      editor.applyRemoteChanges(change(editor.committedDocument))
    }
    const viewers=mounted.get(key)??new Set()
    viewers.add(receive)
    mounted.set(key,viewers)
    function checkpoint() {
      editor.complete()
      flush()
    }
    function visibility() { if (document.hidden) checkpoint() }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', checkpoint)
    if (recovery) flush()
    return {
      checkpoint,
      close() {
        recent.delete(key)
        viewers.delete(receive)
        if (!viewers.size) mounted.delete(key)
        closed = true
        checkpoint()
        unsubscribe()
        if (history.canUndo || history.canRedo) {
          const entry = { token: saved.token, history }
          histories.set(key, entry)
          void pending.get(key)?.then(() => { entry.token = saved.token })
        }
        document.removeEventListener('visibilitychange', visibility)
        window.removeEventListener('pagehide', checkpoint)
      },
    }
  }
  return { data, history, watch, fresh: !saved.token && !recovery }
}

export async function deleteCanvas(key: string) {
  await pending.get(key)
  await transaction<void>(await database(), 'readwrite', tx => {
    tx.objectStore('objects').delete(range(key))
    tx.objectStore('documents').delete(key)
    tx.objectStore('views').delete(key)
  })
  failed.delete(key)
  histories.delete(key)
}
