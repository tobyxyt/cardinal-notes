import { nativeIos } from '../platform'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import WorkspaceIcon from '../WorkspaceIcon'
import type { Side, Tabs } from './workspaceStorage'

const dragType = 'application/x-cardinal-tab'

export default function DocumentPane({ side, tabs, active, titles, children, focus, open, close, move, add, rename }: {
  side: Side
  tabs: Tabs
  active: boolean
  titles: Map<string, string>
  children: ReactNode
  focus: () => void
  open: (key: string) => void
  close: (key: string) => void
  move: (key: string) => void
  add: () => void
  rename: (key: string, title: string) => Promise<void>
}) {
  const strip = useRef<HTMLDivElement>(null)
  const [editing, setEditing] = useState('')
  const [error, setError] = useState('')
  const hold = useRef(0)
  const dialog = useRef<HTMLDialogElement>(null)
  function stopHold() { window.clearTimeout(hold.current) }
  useEffect(() => stopHold, [])
  function edit(key: string) {
    stopHold()
    if (!titles.has(key)) return
    setError('')
    setEditing(key)
  }
  useEffect(() => {
    if (!editing) return
    const node = dialog.current!
    // Let a finger tap initiate editing after a long Pencil press.
    node.querySelector('strong')?.toggleAttribute('autofocus', nativeIos)
    node.showModal()
    const field = node.querySelector('input')!
    if (document.activeElement === field) field.setSelectionRange(0, field.value.length - (editing.startsWith('pdf:') ? 4 : 0))
  }, [editing])
  const label = side === 'left' ? '左栏' : '右栏'
  useEffect(() => {
    const button = strip.current?.querySelector<HTMLButtonElement>('[data-active] .tab-label')
    button?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    if (active && document.activeElement?.matches('.pane-tabs button') && !strip.current?.parentElement?.contains(document.activeElement)) {
      button?.focus({ preventScroll: true })
    }
  }, [tabs.activeId, active])
  return <section className="document-pane" aria-label={label} data-focused={active || undefined}
    onPointerDownCapture={() => { if (!active) focus() }}
    onDragOver={event => {
      if (event.dataTransfer.types.includes(dragType)) { event.preventDefault(); event.dataTransfer.dropEffect = 'move' }
    }}
    onDrop={event => {
      const key = event.dataTransfer.getData(dragType)
      if (key && titles.has(key) && !tabs.ids.includes(key)) { event.preventDefault(); move(key) }
    }}>
    <div className="pane-tabs">
      <div className="tab-strip" ref={strip}>
        {tabs.ids.map(key => {
          const title = titles.get(key) ?? '加载中…'
          return <div key={key} className="pane-tab" data-active={tabs.activeId === key ? '' : undefined}
            draggable onDragStart={event => {
              event.dataTransfer.setData(dragType, key)
              event.dataTransfer.effectAllowed = 'move'
            }}>
            <button className="tab-label" title={title} aria-pressed={tabs.activeId === key}
              onDoubleClick={() => edit(key)}
              onContextMenu={event => { event.preventDefault(); edit(key) }}
              onKeyDown={event => { if (event.key === 'F2') edit(key) }}
              onPointerDown={event => {
                if (event.pointerType !== 'mouse') hold.current = window.setTimeout(() => edit(key), 520)
              }}
              onPointerMove={event => { if (Math.hypot(event.movementX,event.movementY) > 5) stopHold() }}
              onPointerUp={stopHold} onPointerCancel={stopHold}
              onClick={() => { if (!editing) open(key) }}>{title}</button>
            <button className="tab-close" aria-label={'关闭 ' + title} onClick={() => close(key)}><WorkspaceIcon name="close" /></button>
          </div>
        })}
      </div>
      {editing && <dialog className="resource-picker" ref={dialog} onCancel={() => setEditing('')} aria-label="重命名资源">
        <form className="rename-document" onSubmit={async event => {
          event.preventDefault()
          try {
            await rename(editing, String(new FormData(event.currentTarget).get('name')))
            setEditing('')
          } catch (cause) { setError(cause instanceof Error ? cause.message : '无法重命名。') }
        }}>
          <strong tabIndex={nativeIos ? -1 : undefined}>重命名{editing.startsWith('pdf:') ? ' PDF' : ' Card'}</strong>
          <input name="name" aria-label="资源名称" required defaultValue={titles.get(editing)} />
          {error && <span role="alert">{error}</span>}
          <footer><button type="button" className="text-button" onClick={() => setEditing('')}>取消</button>
            <button className="text-button workspace-add">保存</button></footer>
        </form>
      </dialog>}
      {tabs.activeId && <button className="tool-button" aria-label="移到另一栏" title="移到另一栏"
        onClick={() => move(tabs.activeId)}><WorkspaceIcon name={side === 'left' ? 'right' : 'left'} /></button>}
      <button className="tool-button resource-trigger" aria-label="打开资源" title="打开资源" onClick={add}><WorkspaceIcon name="plus" /></button>
    </div>
    {children || <div className="document-empty">点击 + 打开资源</div>}
  </section>
}
