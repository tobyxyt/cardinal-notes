import { nativeIos } from '../platform'
import { useEffect, useRef, useState } from 'react'
import { SplitPane, type SplitMode } from '../WorkspaceLayout'
import Thumbnail from './Thumbnail'
import { datasetKey } from '../dataset'
import WorkspaceIcon from '../WorkspaceIcon'
import type { Card } from '../cards/cardStorage'
import type { PdfRegionReference } from '../pdf/pdfRegion'
import type { PdfFile } from '../pdf/pdfStorage'
import {
  EMPTY_LIBRARY, LIBRARY_KEY, folderContains, nameFolder, readLibrary,
  updateLibrary, type Folder, type LibraryData,
} from './libraryStorage'
import { catalog, key, type Entry } from './resources'
import { ResourceMenu, useResourceMenu } from './ResourceMenu'
import { useSelection } from './useSelection'
import './library.css'

export type LibraryDocument = { kind: 'pdf' | 'card'; id: string }
type NameForm = { createCard?: boolean; item?: Entry; parentId: string | null; name: string }

type Preferences = { mode: SplitMode; width: number; grid: boolean; folder: string | null }
const preferenceKey = datasetKey('library-view')
function preferences(): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(preferenceKey) ?? 'null')
    if (saved && ['split','left','right'].includes(saved.mode) && Number.isFinite(saved.width) &&
      saved.width >= 15 && saved.width <= 85 && typeof saved.grid === 'boolean') return saved
  } catch { /* Optional display preference. */ }
  return { mode: 'split', width: 25, grid: true, folder: null }
}

export default function Library({
  onCreateCard, files, cards, references, hasUnknownReferences, loading, importDisabled, importStatus, pdfErrors, onImport, onOpenDocument, onDelete, onCopy, onRename,
}: {
  files: PdfFile[]
  cards: Card[]
  references: PdfRegionReference[]
  hasUnknownReferences: boolean
  loading: boolean
  importDisabled: boolean
  importStatus: string
  pdfErrors: string
  onCreateCard: (folder: string | null, name: string) => Promise<{ data: LibraryData }>
  onImport: (folder: string | null) => void
  onOpenDocument: (document: LibraryDocument) => void
  onDelete: (keys: string[]) => void
  onRename: (item: Entry, name: string) => Promise<LibraryData>
  onCopy: (keys: string[], target: string | null) => Promise<LibraryData>
}) {
  const [view, setView] = useState(preferences)
  const [search, setSearch] = useState('')
  const [picker, setPicker] = useState<{ keys: string[]; target: string | null } | null>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const content = useRef<HTMLDivElement>(null)
  useEffect(() => {
    try { localStorage.setItem(preferenceKey, JSON.stringify(view)) } catch { /* Optional. */ }
  }, [view])
  useEffect(() => {
    if (picker) dialog.current?.showModal()
    else dialog.current?.close()
  }, [picker])
  const [data, setData] = useState<LibraryData>(EMPTY_LIBRARY)
  const [collapsed, setCollapsed] = useState(new Set<string>())
  const [form, setForm] = useState<NameForm | null>(null)
  const [error, setError] = useState('')
  const [writing, setWriting] = useState(false)
  const [storageReady, setStorageReady] = useState(false)
  const disabled = writing || !storageReady || loading || importDisabled
  const context = useResourceMenu(disabled)
  const selected = context.menu?.item
  const unknown = hasUnknownReferences || loading

  useEffect(() => {
    function refresh() {
      try {
        setData(readLibrary())
        setStorageReady(true)
        setError('')
      } catch (cause) {
        setStorageReady(false)
        setError(cause instanceof Error ? cause.message : '无法读取 Library。')
      }
    }
    function onStorage(event: StorageEvent) {
      if (event.key === LIBRARY_KEY || event.key === null) refresh()
    }
    refresh()
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [files, cards])

  async function change(update: (data: LibraryData) => LibraryData) {
    setWriting(true)
    setError('')
    try {
      setData(await updateLibrary(update))
      return true
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法保存 Library。')
      return false
    } finally {
      setWriting(false)
    }
  }

  const index = catalog(data, cards, files)
  const { folders: folderById, group, all: entries } = index
  const cardsById = new Map(cards.map(card => [card.id, card]))
  const current = view.folder && folderById.has(view.folder) ? view.folder : null
  useEffect(() => {
    if (!current || view.mode === 'right') return
    document.querySelector('#tree-pane [aria-current]')?.scrollIntoView({ block: 'nearest' })
  }, [current, view.mode])
  const trail: Folder[] = []
  for (let id = current; id; id = folderById.get(id)!.parentId) trail.unshift(folderById.get(id)!)
  const query = search.trim().toLocaleLowerCase()
  const results = query ? entries.filter(item => item.title.toLocaleLowerCase().includes(query)) : group(current)
  const related = new Set<string>()
  if (selected) for (const { cardId, region: { pdfId } } of references) {
    if (selected.kind === 'card' && selected.id === cardId) related.add('pdf:' + pdfId)
    if (selected.kind === 'pdf' && selected.id === pdfId) related.add('card:' + cardId)
  }

  function browse(folder: string | null) {
    setError('')
    setView({ ...view, folder })
    setSearch('')
    setCollapsed(previous => {
      const next = new Set(previous)
      for (let id = folder; id; id = folderById.get(id)?.parentId ?? null) next.delete(id)
      return next
    })
    content.current?.scrollTo(0, 0)
  }

  function open(item: Entry) {
    if (item.kind === 'folder') browse(item.id)
    else onOpenDocument(item)
  }

  function visibleTree(parent: string | null): Entry[] {
    return group(parent).flatMap(item => item.kind === 'folder' && !collapsed.has(item.id)
      ? [item, ...visibleTree(item.id)] : [item])
  }
  const targets = picker ? group(picker.target).filter(item => item.kind === 'folder') : []
  const flatTree = view.mode === 'left' && Boolean(query)
  const treeItems = flatTree ? results : visibleTree(null)

  function choose(keys: string[]) {
    setError('')
    setPicker({ keys, target: selected ? selected.parent : current })
  }

  async function transfer(keys: string[], target: string | null, copy: boolean) {
    if (disabled || !keys.length) return false
    setWriting(true)
    setError('')
    try {
      const next = copy ? await onCopy(keys, target)
        : await updateLibrary(latest => catalog(latest, cards, files).move(keys, target))
      setData(next)
      setSearch('')
      return true
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '资源操作失败。')
      return false
    } finally { setWriting(false) }
  }

  function remove(keys: string[]) {
    if (!keys.length || disabled) return
    if (keys.some(id => !index.byKey.has(id))) {
      setError('部分资源已不存在，请重新选择。')
      return
    }
    const items = index.descendants(index.roots(keys))
    const label = items.length === 1 ? '「' + items[0].title + '」' : '所选资源及子项（共 ' + items.length + ' 项）'
    if (!window.confirm('永久删除' + label + '？将从 Library 和所有工作区移除，无法撤销。')) return
    onDelete(items.map(key))
  }

  const selection = useSelection({
    tree: view.mode === 'right' ? results : treeItems,
    folder: view.mode === 'left' ? treeItems : results,
  }, disabled, current, transfer, choose, remove)
  const { multi, picked, clipboard, destination } = selection
  const batch = multi || picked.size > 0
  useEffect(() => {
    if (view.mode !== 'split') selection.focus(view.mode === 'left' ? 'tree' : 'folder')
  }, [view.mode])

  function icon(item: Entry) {
    return item.kind === 'pdf'
      ? <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="M4 2h8l4 4v12H4z M12 2v5h4 M7 11h6 M7 14h4" />
        </svg>
      : <WorkspaceIcon name={item.kind} />
  }

  const scope = selected ? picked.has(key(selected)) ? [...picked] : [key(selected)] : []
  const single = scope.length === 1 ? selected : null
  const pasteTarget = selected ? selected.kind === 'folder' ? selected.id : selected.parent : context.menu?.directory ?? null
  const canPaste = clipboard && scope.length <= 1 && clipboard.keys.every(id => {
    const item = index.byKey.get(id)
    return item && (item.kind !== 'folder' || !folderContains(folderById, item.id, pasteTarget))
  })
  function action(label: string, run: () => void, icon: React.ComponentProps<typeof WorkspaceIcon>['name']) {
    return <button role="menuitem" className={icon === 'trash' ? 'danger' : undefined}
      onClick={() => { context.close(); run() }}><WorkspaceIcon name={icon} />{label}</button>
  }

  function more(item: Entry) {
    return <button className="tool-button resource-more" aria-haspopup="menu" aria-label={'管理 ' + item.title} title="管理" disabled={disabled}
      onClick={event => context.show(item, event.currentTarget)}><WorkspaceIcon name="more" /></button>
  }

  function tree(items: Entry[], flat = false): React.ReactNode {
    return items.map(item => {
      const folder = !flat && item.kind === 'folder'
      const expanded = !collapsed.has(item.id)
      return <li key={key(item)}>
        <div className="resource-row" {...context.handlers(item)} data-kind={item.kind} {...(item.kind === 'folder' ? destination(item.id) : {})} aria-current={item.kind === 'folder' && current === item.id ? 'location' : undefined}>
          {folder ? <button className="tool-button" aria-label={(expanded ? '折叠 ' : '展开 ') + item.title}
            aria-expanded={expanded} onClick={() => {
              const next = new Set(collapsed)
              if (expanded) next.add(item.id)
              else next.delete(item.id)
              setCollapsed(next)
            }}><WorkspaceIcon name={expanded ? 'down' : 'right'} /></button> : <i />}
          <button className="resource-open" aria-label={item.title} title={item.title} {...selection.source(item, 'tree', open)}>
            {icon(item)}<span>{item.title}</span>
          </button>
          {more(item)}
        </div>
        {folder && expanded && group(item.id).length > 0 && <ul>{tree(group(item.id))}</ul>}
      </li>
    })
  }

  const treePane = <section aria-label="Tree Pane" className="resource-tree"
    onFocus={() => selection.focus('tree')} onPointerDown={() => selection.focus('tree')}>
    <button className="resource-open" {...destination(null)} {...context.handlers(null)} aria-current={!current ? 'location' : undefined} onClick={() => browse(null)}>
      <WorkspaceIcon name="library" />Library
    </button>
    <ul>{flatTree ? tree(results, true) : tree(group(null))}</ul>
  </section>

  const folderPane = <section aria-label="Folder Pane" className="resource-folder"
    onFocus={() => selection.focus('folder')} onPointerDown={() => selection.focus('folder')}>
    <header>
      <nav aria-label="文件夹路径">
        <button className="text-button" {...destination(null)} {...context.handlers(null)} onClick={() => browse(null)}>Library</button>
        {trail.map(folder => <button key={folder.id} {...destination(folder.id)} className="text-button" onClick={() => browse(folder.id)}>
          <WorkspaceIcon name="right" />{folder.name}
        </button>)}
      </nav>
      <div className="layout-switch">
        {[true, false].map(grid => <button key={String(grid)} className="layout-option" aria-pressed={view.grid === grid}
          onClick={() => setView({ ...view, grid })}>{grid ? '缩略图' : '列表'}</button>)}
      </div>
    </header>
    <div ref={content} className="resource-scroll" {...destination(current)} {...context.handlers(null)}>
      {query && <p>搜索整个 Library · {results.length} 项</p>}
      <ul className={view.grid ? 'resource-grid' : 'resource-list'}>
        {results.map(item => <li key={key(item)} className="resource-row" {...context.handlers(item)} data-kind={item.kind}
          {...(item.kind === 'folder' ? destination(item.id) : {})}>
          <button className="resource-open" aria-label={item.title} title={item.title} {...selection.source(item, 'folder', open)}>
            {view.grid && item.kind !== 'folder' && view.mode !== 'left'
              ? <Thumbnail item={item} card={item.kind === 'card' ? cardsById.get(item.id) : undefined} />
              : icon(item)}
            <span>{item.title}</span>
            <small>{item.kind === 'folder' ? group(item.id).length + ' 项' : item.kind === 'pdf' ? 'PDF' : 'Card'}</small>
          </button>
          {more(item)}
        </li>)}
      </ul>
      {!results.length && !error && !pdfErrors && <p className="resource-empty">
        {loading || !storageReady ? '正在加载…' : query ? '没有匹配的资源' : '此文件夹为空'}
      </p>}
    </div>
  </section>

  return <main ref={selection.surface} className="library-page" data-multi={batch || undefined} aria-label="Library">
    <div className="resource-drag-preview" ref={selection.preview} aria-hidden="true" hidden />
    <div className="library-toolbar">
      <div className="layout-switch">
        {(['left','right'] as const).map(side => <button key={side} className="layout-option"
          aria-pressed={view.mode === 'split' || view.mode === side}
          onClick={() => setView({ ...view, mode: view.mode === 'split' ? (side === 'left' ? 'right' : 'left') : 'split' })}>
          <WorkspaceIcon name={side === 'left' ? 'library' : 'folder'} />{side === 'left' ? '树状栏' : '文件夹栏'}
        </button>)}
      </div>
      <input type="search" aria-label="搜索 Library" placeholder="搜索 Library" value={search} onChange={event => { setSearch(event.target.value); selection.focus('folder') }} />
      <button className="text-button" aria-pressed={batch} disabled={disabled}
        onClick={() => batch ? selection.clear() : selection.begin()}>{batch ? '完成' : '多选'}</button>
      {!batch && <>
        <button className="text-button" disabled={disabled} onClick={() => setForm({ parentId: current, name: '' })}>
          <WorkspaceIcon name="folder" />新建文件夹</button>
        <button className="text-button" disabled={disabled} onClick={() => setForm({ createCard: true, parentId: current, name: '' })}><WorkspaceIcon name="plus" />新建 Card</button>
        <button className="text-button primary-tool" disabled={disabled} onClick={() => onImport(current)}>
          <WorkspaceIcon name="import" />导入 PDF</button>
      </>}
    </div>
    {(batch || clipboard) && <div className="library-actions" role={batch ? 'toolbar' : 'group'} aria-label={batch ? '批量操作' : '剪贴板'}>
      {batch && <>
        <span>已选 {picked.size} 项</span>
        <button className="text-button" disabled={disabled} onClick={selection.all}>全选</button>
        <button className="text-button" disabled={disabled || !picked.size} onClick={() => selection.store(false)}>复制</button>
        <button className="text-button" disabled={disabled || !picked.size} onClick={() => selection.store(true)}>剪切</button>
        <button className="text-button" disabled={disabled || !picked.size} onClick={selection.move}>移动到</button>
        <button className="text-button danger" disabled={disabled || !picked.size} onClick={selection.remove}>删除</button>
      </>}
      {clipboard && <>
        <button className="text-button primary-tool" disabled={disabled} onClick={() => void selection.paste()}>粘贴</button>
        <span>{clipboard.cut ? '已剪切' : '已复制'} {clipboard.keys.length} 项</span>
        <button className="tool-button" aria-label="取消粘贴" onClick={selection.cancel}><WorkspaceIcon name="close" /></button>
      </>}
    </div>}
    {error && !picker && <p role="alert">{error}</p>}
    {pdfErrors && <p role="alert">{pdfErrors}</p>}
    {importStatus && <p role="status">{importStatus}</p>}
    {form && <form className="library-form" onSubmit={async event => {
      event.preventDefault()
      if (!form.item && !form.createCard) {
        if (await change(data => nameFolder(data, form.name, form.parentId))) {
          browse(form.parentId)
          setForm(null)
        }
        return
      }
      setWriting(true)
      setError('')
      try {
        if (form.item) setData(await onRename(form.item, form.name))
        else {
          const result = await onCreateCard(form.parentId, form.name)
          setData(result.data)
          browse(form.parentId)
        }
        setForm(null)
        setSearch('')
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '无法重命名。')
      } finally { setWriting(false) }
    }}>
      {form.item ? '重命名' : form.createCard ? '新建 Card' : '新建文件夹'}
      <input key={form.item ? key(form.item) : form.createCard ? 'card' : 'folder'} required autoFocus={!nativeIos}
        aria-label={form.createCard ? 'Card 名称' : !form.item || form.item.kind === 'folder' ? '文件夹名称' : '资源名称'}
        onFocus={event => event.currentTarget.select()} onKeyDown={event => { if (event.key === 'Escape') setForm(null) }}
        value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} />
      <button className="text-button primary-tool" disabled={disabled}>保存</button>
      <button type="button" className="text-button" onClick={() => setForm(null)}>取消</button>
    </form>}
    <div className="library-panes">
      <SplitPane left={treePane} right={folderPane} ids={['tree-pane','folder-pane']} labels={['树状栏','文件夹栏']}
        mode={view.mode} width={view.width} onChange={(mode, width) => setView({ ...view, mode, width })} />
    </div>
    <dialog ref={dialog} aria-label="移动到" onCancel={() => setPicker(null)}>
      {picker && <>
        <header><strong>移动到</strong>
          <button className="tool-button" aria-label="关闭" onClick={() => setPicker(null)}><WorkspaceIcon name="close" /></button>
        </header>
        <div className="library-target">
          <button className="tool-button" disabled={!picker.target} aria-label="返回上级"
            onClick={() => { setError(''); setPicker({ ...picker, target: folderById.get(picker.target!)?.parentId ?? null }) }}>
            <WorkspaceIcon name="left" /></button>
          <strong>{picker.target ? folderById.get(picker.target)?.name : '根目录'}</strong>
        </div>
        <div className="library-choices">
          {targets.map(folder =>
            <button key={folder.id} className="resource-open" disabled={picker.keys.includes(key(folder))}
              onClick={() => { setError(''); setPicker({ ...picker, target: folder.id }) }}>
              <WorkspaceIcon name="folder" /><span>{folder.title}</span><WorkspaceIcon name="right" />
            </button>)}
          {!targets.length && <p>没有子文件夹</p>}
        </div>
        {error && <p role="alert">{error}</p>}
        <button className="text-button primary-tool" disabled={disabled || picker.keys.some(id => {
          const item = index.byKey.get(id)
          return !item || (item.kind === 'folder' && folderContains(folderById, item.id, picker.target))
        })} onClick={async () => {
          if (await transfer(picker.keys, picker.target, false)) {
            setPicker(null)
            selection.clear()
          }
        }}>移动到此处</button>
      </>}
    </dialog>
    {context.menu && <ResourceMenu anchor={context.menu} close={context.close}>
      <strong>{single ? single.title : selected ? '已选 ' + scope.length + ' 项' : folderById.get(pasteTarget ?? '')?.name ?? 'Library'}</strong>
      {single && action('打开', () => { selection.clear(); open(single) }, 'right')}
      {selected && <>
        {action('复制', () => selection.store(false, scope), 'copy')}
        {action('剪切', () => selection.store(true, scope), 'cut')}
      </>}
      {canPaste && action(single?.kind === 'folder' ? '粘贴到此文件夹' : '粘贴',
        () => void selection.paste(pasteTarget), 'paste')}
      {selected && action('移动到', () => choose(scope), 'folder')}
      {single && action('重命名', () => {
        setError('')
        setForm({ item: single, parentId: single.parent, name: single.title })
      }, 'rename')}
      <hr />
      {!batch ? action('多选', () => selection.begin(selected ? key(selected) : undefined), 'select') : <>
        {selected && !picked.has(key(selected)) && action('加入选区', () => selection.begin(key(selected)), 'plus')}
        {action('全选', selection.all, 'select')}
        {action('退出多选', selection.clear, 'close')}
      </>}
      {!selected && action('新建文件夹', () => setForm({ parentId: pasteTarget, name: '' }), 'folder')}
      {single && single.kind !== 'folder' && <>
        <hr />
        <p>关联 {single.kind === 'card' ? 'PDF' : 'Cards'} · {related.size}{unknown && '（部分引用待确认）'}</p>
        {entries.filter(doc => related.has(key(doc))).map(doc =>
          <button role="menuitem" key={key(doc)} onClick={() => { context.close(); open(doc) }}>
            <WorkspaceIcon name={doc.kind} /><span>{doc.title}</span>
          </button>)}
      </>}
      {selected && <hr />}
      {single?.kind === 'folder' && action('删除文件夹，保留内容', () => {
        if (!window.confirm('删除「' + single.title + '」？内容将移到上一级。')) return
        void change(data => catalog(data, cards, files).unwrap(single.id)).then(saved => {
          if (!saved) return
          if (current === single.id) browse(single.parent)
          selection.clear()
        })
      }, 'folder')}
      {selected && action('永久删除', () => remove(scope), 'trash')}
    </ResourceMenu>}
  </main>
}
