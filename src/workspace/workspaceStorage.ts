import type { Viewport } from '../editor'
import { loadCards } from '../cards/cardStorage'
import { datasetKey } from '../dataset'
import { readActivePdfId } from '../pdf/pdfStorage'
import type { SplitMode } from '../WorkspaceLayout'

export const GENERAL_WORKSPACE = 'general'
export const WORKSPACES_KEY = datasetKey('workspaces')
export const FLUSH_VIEWS = 'workspace-flush'
export const READING_CHECKPOINT = datasetKey('reading-checkpoint')
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type Tabs = { ids: string[]; activeId: string }
export type DocumentKind = 'pdf' | 'card'
export type PdfView = { page: number; scale: number | 'page-width' | 'page-fit'; left: number; top: number; at: number; rotation?: number }
export type WorkspaceSession = {
  id: string
  name: string
  left: Tabs
  right: Tabs
  activePane: Side
  folderId: string | null
  layout: { mode: SplitMode; width: number }
  views: Record<string, Viewport>
  reading: Record<string, PdfView>
}
export type WorkspaceData = { activeId: string | null; items: WorkspaceSession[] }

const emptyTabs = (): Tabs => ({ ids: [], activeId: '' })

export function newWorkspace(id: string, name: string): WorkspaceSession {
  return { id, name, left: emptyTabs(), right: emptyTabs(), activePane: 'left', folderId: null,
    layout: { mode: 'split', width: 50 }, reading: {}, views: {} }
}

export const sides = ['left', 'right'] as const
export type Side = typeof sides[number]
export const opposite = (side: Side) => side === 'left' ? 'right' : 'left'
export function documentIds(session: WorkspaceSession, kind: DocumentKind) {
  return sides.flatMap(side => session[side].ids.filter(key => key.startsWith(kind + ':')).map(key => key.slice(kind.length + 1)))
}

type LegacyLayout = { mode: 'pdf' | 'split' | 'card'; pdfWidth: number }

const LAYOUT_KEY = 'cardinal-notes:workspace-layout'
const SNAP = 15

function loadLayout(): LegacyLayout {
  try {
    const value = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? 'null') as LegacyLayout | null
    if (value && ['pdf', 'split', 'card'].includes(value.mode) &&
        Number.isFinite(value.pdfWidth) && value.pdfWidth >= SNAP && value.pdfWidth <= 100 - SNAP) return value
  } catch {
    // An unavailable preference does not prevent opening the workspace.
  }
  return { mode: 'split', pdfWidth: 50 }
}

function legacyTabs(kind: DocumentKind, tabs: Tabs): Tabs {
  return { ids: tabs.ids.map(id => kind + ':' + id), activeId: tabs.activeId ? kind + ':' + tabs.activeId : '' }
}
function migrate(id: string, name: string, pdf: Tabs, card: Tabs, layout: LegacyLayout): WorkspaceSession {
  if (!['pdf','card','split'].includes(layout.mode)) throw new Error('工作区布局无效。')
  const mode = layout.mode === 'pdf' ? 'left' : layout.mode === 'card' ? 'right' : 'split'
  return { ...newWorkspace(id, name), left: legacyTabs('pdf', pdf), right: legacyTabs('card', card),
    activePane: mode === 'split' ? 'left' : mode, layout: { mode, width: layout.pdfWidth } }
}

function seedWorkspaces(card: Tabs, pdfId: string | null, layout: LegacyLayout): WorkspaceData {
  const general = migrate(GENERAL_WORKSPACE, 'General', pdfId ? { ids: [pdfId], activeId: pdfId } : emptyTabs(), card, layout)
  return { activeId: general.id, items: [general] }
}

function openTab(tabs: Tabs, id: string): Tabs {
  if (tabs.activeId === id) return tabs
  return { ids: tabs.ids.includes(id) ? tabs.ids : [...tabs.ids, id], activeId: id }
}

function closeTab(tabs: Tabs, id: string): Tabs {
  const index = tabs.ids.indexOf(id)
  if (index < 0) return tabs
  const ids = tabs.ids.filter((item) => item !== id)
  return { ids, activeId: tabs.activeId === id ? ids[Math.min(index, ids.length - 1)] ?? '' : tabs.activeId }
}

export function activate(session: WorkspaceSession, key: string, side = session.activePane, move = false) {
  const other = opposite(side)
  if (session[other].ids.includes(key)) {
    if (!move) side = other
    else session = { ...session, [other]: closeTab(session[other], key) }
  }
  const layout = session.layout.mode === opposite(side) ? { ...session.layout, mode: 'split' as const } : session.layout
  return { ...session, [side]: openTab(session[side], key), activePane: side, layout }
}

export function closeDocument(session: WorkspaceSession, key: string) {
  const [kind, id] = key.split(':')
  const next = { ...session, left: closeTab(session.left, key), right: closeTab(session.right, key) }
  if (kind === 'pdf') {
    next.reading = { ...session.reading }
    delete next.reading[id]
  } else {
    next.views = { ...session.views }
    delete next.views[id]
  }
  return next
}

export function clearTabs(session: WorkspaceSession): WorkspaceSession {
  return { ...session, left: emptyTabs(), right: emptyTabs(), reading: {}, views: {} }
}

export function changeSession(data: WorkspaceData, id: string, change: (session: WorkspaceSession) => WorkspaceSession) {
  const items = data.items.map((session) => session.id === id ? change(session) : session)
  return items.some((item, index) => item !== data.items[index]) ? { ...data, items } : data
}

export function pruneDocuments(data: WorkspaceData, kind: DocumentKind, available: ReadonlySet<string>) {
  const items = data.items.map((session) =>
    documentIds(session, kind).reduce((current, id) => available.has(id) ? current : closeDocument(current, kind + ':' + id), session),
  )
  return items.some((item, index) => item !== data.items[index]) ? { ...data, items } : data
}

function validViewport(v: Viewport) {
  return v && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.zoom) && v.zoom > 0
}

export function saveCardView(session: WorkspaceSession, id: string, view: Viewport): WorkspaceSession {
  if (!documentIds(session, 'card').includes(id) || !validViewport(view)) return session
  return { ...session, views: { ...session.views, [id]: view } }
}

function validView(value: unknown): value is PdfView {
  const view = value as PdfView
  return !!view && Number.isSafeInteger(view.page) && view.page > 0 &&
    (view.scale === 'page-width' || view.scale === 'page-fit' || (Number.isFinite(view.scale) && view.scale > 0 && view.scale <= 100)) &&
    (view.rotation === undefined || [0, 90, 180, 270].includes(view.rotation)) &&
    Number.isFinite(view.left) && Number.isFinite(view.top) && Number.isFinite(view.at) && view.at >= 0
}

export function saveView(session: WorkspaceSession, id: string, view: PdfView): WorkspaceSession {
  const previous = session.reading[id]
  if (!documentIds(session, 'pdf').includes(id) || !validView(view) || (previous && (previous.at > view.at ||
      (previous.page === view.page && previous.scale === view.scale && previous.left === view.left &&
        previous.top === view.top && (previous.rotation ?? 0) === (view.rotation ?? 0))))) {
    return session
  }
  return { ...session, reading: { ...session.reading, [id]: view } }
}

export function validateWorkspaces(value: unknown): WorkspaceData {
  const data = value as WorkspaceData
  const bad = new Error('工作区或会话数据无效。')
  if (!data || !Array.isArray(data.items)) throw bad
  const seen = new Set<string>()
  const items = data.items.map(raw => {
    const old = raw as unknown as { pdf: Tabs; card: Tabs; layout: LegacyLayout }
    const session = raw && !raw.left && old.pdf && old.card
      ? { ...migrate(raw.id, raw.name, old.pdf, old.card, old.layout), reading: raw.reading } : raw
    if (!session || typeof session.id !== 'string' || (session.id !== GENERAL_WORKSPACE && !UUID.test(session.id)) ||
        seen.has(session.id) || typeof session.name !== 'string' || !session.name.trim() ||
        !session.layout || !['left', 'split', 'right'].includes(session.layout.mode) ||
        !sides.includes(session.activePane) || (session.folderId !== null && !UUID.test(session.folderId)) ||
        !Number.isFinite(session.layout.width) || session.layout.width < 15 || session.layout.width > 85) throw bad
    seen.add(session.id)
    for (const tabs of [session.left, session.right]) {
      if (!tabs || !Array.isArray(tabs.ids) || tabs.ids.some((id) => typeof id !== 'string' || !/^(pdf|card):/.test(id) || !UUID.test(id.slice(id.indexOf(':') + 1))) ||
          new Set(tabs.ids).size !== tabs.ids.length ||
          (tabs.ids.length ? !tabs.ids.includes(tabs.activeId) : tabs.activeId !== '')) throw bad
    }
    const keys = new Set([...session.left.ids, ...session.right.ids])
    if (keys.size !== session.left.ids.length + session.right.ids.length ||
        !session.views || typeof session.views !== 'object' || Array.isArray(session.views) ||
        Object.entries(session.views).some(([id, v]) => !keys.has('card:' + id) ||
          !validViewport(v))) throw bad
    if (!session.reading || typeof session.reading !== 'object' || Array.isArray(session.reading) ||
        Object.entries(session.reading).some(([id, view]) => !keys.has('pdf:' + id) || !validView(view))) throw bad
    return session
  })
  if (!seen.has(GENERAL_WORKSPACE) || (data.activeId !== null && !seen.has(data.activeId))) throw bad
  return { ...data, items }
}

export function readWorkspaces(): WorkspaceData {
  const saved = localStorage.getItem(WORKSPACES_KEY)
  if (saved !== null) {
    try {
      const parsed = JSON.parse(saved) as WorkspaceData
      const data = validateWorkspaces({ ...parsed, activeId: null })
      return { ...data, activeId: data.items.some(({ id }) => id === parsed.activeId) ? parsed.activeId : null }
    } catch {
      // A damaged session does not prevent access to the global document catalogs.
    }
  }
  return readLegacyWorkspace()
}

export function readLegacyWorkspace() {
  const cards = loadCards()
  const ids = cards.items.map(({ id }) => id)
  const data = seedWorkspaces({ ids, activeId: ids.includes(cards.activeId) ? cards.activeId : ids[0] ?? '' },
    readActivePdfId(), loadLayout())
  return { ...data, activeId: null }
}

export function updateWorkspaces(change: (data: WorkspaceData) => WorkspaceData | Promise<WorkspaceData>) {
  return navigator.locks.request(WORKSPACES_KEY, async () => {
    const current = readWorkspaces()
    const next = await change(current)
    if (next === current) return current
    const data = validateWorkspaces(next)
    const encoded = JSON.stringify(data)
    if (encoded !== localStorage.getItem(WORKSPACES_KEY)) localStorage.setItem(WORKSPACES_KEY, encoded)
    return data
  })
}

type Checkpoint = { workspaceId: string } & (
  { pdfId: string; view: PdfView } | { cardId: string; view: Viewport }
)

// Locks may not resolve before pagehide. Keep both panes until the next successful save.
export function readCheckpoints(): Checkpoint[] {
  try {
    const value = JSON.parse(sessionStorage.getItem(READING_CHECKPOINT) ?? '[]')
    const pending: Checkpoint[] = Array.isArray(value) ? value : [value]
    return pending.filter(item => item && typeof item.workspaceId === 'string' &&
      ('pdfId' in item ? UUID.test(item.pdfId) && validView(item.view) : UUID.test(item.cardId) && validViewport(item.view)))
  } catch { return [] }
}

export function checkpointView(item: Checkpoint) {
  try {
    const pending = readCheckpoints().filter(other => other.workspaceId === item.workspaceId &&
      ('pdfId' in item ? !('pdfId' in other) || other.pdfId !== item.pdfId : !('cardId' in other) || other.cardId !== item.cardId))
    sessionStorage.setItem(READING_CHECKPOINT, JSON.stringify([...pending, item]))
  } catch { /* Regular saves still apply. */ }
}

export function restoreViews(data: WorkspaceData, pending: Checkpoint[]) {
  return pending.reduce((next, item) => changeSession(next, item.workspaceId, session =>
    'pdfId' in item ? saveView(session, item.pdfId, item.view) : saveCardView(session, item.cardId, item.view)), data)
}
