import { nativeIos } from '../platform'
import { useLayoutEffect, useMemo, useRef, useState, useEffectEvent } from 'react'
import WorkspaceIcon from '../WorkspaceIcon'
import type { Card } from '../cards/cardStorage'
import type { PdfFile } from '../pdf/pdfStorage'
import { readLibrary } from '../library/libraryStorage'
import { catalog, key, normalized } from '../library/resources'

type Folder = string | null
type Actions = {
  files: PdfFile[]
  cards: Card[]
  importing: boolean
  open: (key: string) => void
  create: (folder: Folder, name?: string) => Promise<void>
  importPdf: (folder: Folder) => void
}

export default function ResourcePicker({ folderId, close, actions, save, side }: {
  folderId: Folder
  close: () => void
  side?: 'left' | 'right'
  actions?: Actions
  save?: (folder: Folder) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [library] = useState(() => {
    try { return readLibrary() } catch { return null }
  })
  const index = useMemo(() => library && catalog(library, actions?.cards ?? [], actions?.files ?? []),
    [library, actions?.cards, actions?.files])
  const initial = folderId && index?.folders.has(folderId) ? folderId : null
  const [parent, setParent] = useState(initial)
  const [name, setName] = useState('')
  const [creating, setCreating] = useState(false)
  const [failure, setFailure] = useState('')
  const dismiss = useEffectEvent(close)
  async function create(folder: Folder, title?: string) {
    if (creating || !actions) return
    setFailure('')
    setCreating(true)
    try { await actions.create(folder, title) }
    catch (cause) { setFailure(cause instanceof Error ? cause.message : '无法新建 Card。') }
    finally { setCreating(false) }
  }
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState<'create' | 'importPdf' | null>(null)
  const title = save ? '默认资源目录' : mode === 'create' ? '新建 Card' : mode ? '导入 PDF' : '打开资源'
  useLayoutEffect(() => {
    const element = dialog.current!
    if (!side) {
      element.showModal()
      return () => element.close()
    }
    const trigger = document.querySelector<HTMLElement>('#document-' + side + ' .resource-trigger')
    function position() {
      const rect = trigger?.getBoundingClientRect()
      const right = rect?.width ? rect.right : window.innerWidth - 8
      const top = rect?.width ? rect.bottom + 5 : 64
      element.style.left = Math.max(8, right - element.offsetWidth) + 'px'
      element.style.top = top + 'px'
      element.style.maxHeight = Math.max(0, (window.visualViewport?.height ?? window.innerHeight) - top - 8) + 'px'
    }
    function outside(event: PointerEvent) {
      if (!event.composedPath().includes(element) && (!trigger || !event.composedPath().includes(trigger))) dismiss()
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.isComposing) {
        dismiss()
      }
    }
    position()
    window.addEventListener('resize', position)
    window.visualViewport?.addEventListener('resize', position)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape)
    return () => {
      // Keep clipboard and undo shortcuts scoped to the pane after the menu unmounts.
      if (element.contains(document.activeElement) || document.activeElement === document.body) {
        trigger?.focus({ preventScroll: true })
      }
      window.removeEventListener('resize', position)
      window.visualViewport?.removeEventListener('resize', position)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape)
    }
  }, [side])
  const folder = index?.folders.get(parent ?? '')
  const search = normalized(query)
  const entries = (search ? index?.all.filter(item => normalized(item.title).includes(search)) : index?.group(parent))
    ?.filter(item => !mode || item.kind === 'folder')
  function browse(id: Folder) { setParent(id); setQuery(''); setFailure('') }
  return <dialog className="resource-picker" open={side ? true : undefined} data-dropdown={side} ref={dialog} aria-label={title} onCancel={close}
    onClick={event => { if (event.target === dialog.current) close() }}>
    <div>
      <header><strong>{title}</strong>
        <button className="tool-button" aria-label="关闭" onClick={close}><WorkspaceIcon name="close" /></button>
      </header>
      {!index ? <p role="alert">无法读取 Library。</p> : <>
        {actions && !mode && <>
          <div className="picker-actions">
            <button className="text-button" disabled={creating} onClick={() => void create(initial)}>快速新建 Card</button>
            <button className="text-button" disabled={actions.importing} onClick={() => actions.importPdf(initial)}>快速导入 PDF</button>
            <button className="text-button" onClick={() => { setMode('create'); setQuery('') }}>新建 Card…</button>
            <button className="text-button" disabled={actions.importing} onClick={() => { setMode('importPdf'); setQuery('') }}>导入 PDF…</button>
          </div>
          <input type="search" aria-label="搜索 Library" placeholder="搜索整个 Library" value={query}
            onChange={event => setQuery(event.target.value)} />
        </>}
        {mode === 'create' && <input aria-label="Card 名称" placeholder="Card 名称" autoFocus={!nativeIos}
          value={name} onChange={event => { setName(event.target.value); setFailure('') }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && name.trim()) void create(parent, name)
          }} />}
        <header>
          <button className="tool-button" disabled={!folder && !search} aria-label="返回上级"
            onClick={() => browse(search ? parent : folder?.parentId ?? null)}><WorkspaceIcon name="left" /></button>
          <span>{search ? '搜索结果' : folder?.name ?? 'Library'}</span>
          {folder && <button className="text-button" onClick={() => browse(null)}>根目录</button>}
        </header>
        <div className="picker-entries" key={parent}>
          {entries?.map(item => <button key={key(item)} className="text-button"
            onClick={() => item.kind === 'folder' ? browse(item.id) : actions?.open(key(item))}>
            <WorkspaceIcon name={item.kind} /><span>{item.title}</span>
            {item.kind === 'folder' ? <WorkspaceIcon name="right" /> : <small>{item.kind === 'pdf' ? 'PDF' : 'Card'}</small>}
          </button>)}
          {!entries?.length && <p>{search ? '没有匹配的资源' : '此目录为空'}</p>}
        </div>
        {failure && <div role="alert">{failure}</div>}
        {(save || mode) && <footer>
          {mode && <button className="text-button" onClick={() => { setMode(null); setFailure('') }}>返回</button>}
          <button className="text-button workspace-add" disabled={creating || (mode === 'create' && !name.trim())} onClick={() => {
            if (mode === 'create') void create(parent, name)
            else if (mode) actions?.importPdf(parent)
            else save?.(parent)
          }}>{save ? '设为默认目录' : mode === 'create' ? '在此新建' : '导入到此处'}</button>
        </footer>}
      </>}
    </div>
  </dialog>
}
