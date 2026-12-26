import { useLayoutEffect, useRef, useState, useSyncExternalStore, type PointerEvent } from 'react'
import type { NoteEditor, Paper } from '../editor'
import { backgrounds, type PaperBackground } from '../editor/document'
import { clamp, resize, type Edge } from '../editor/paper'
import WorkspaceIcon from '../WorkspaceIcon'

const names = { blank: '空白', grid: '网格', lines: '横线', dots: '点阵' }
const sides = { left: '左', top: '上', right: '右', bottom: '下' }
const edges = Object.keys(sides) as Edge[]

function paperStyle(background: PaperBackground, unit: number) {
  const color = '#8989b042'
  const line = (angle: number) => `linear-gradient(${angle}deg, ${color} 1px, transparent 1px)`
  const patterns = {
    blank: 'none', grid: line(90) + ',' + line(180), lines: line(180),
    dots: 'radial-gradient(circle at center, #8888ad99 1px, transparent 1.35px)',
  }
  // Suppress sub-pixel density when zoomed far out.
  while (unit < 8) unit *= 2
  return { backgroundImage: patterns[background], backgroundSize: unit + 'px ' + unit + 'px' }
}

export default function PaperControls({ editor }: { editor: NoteEditor }) {
  const { paper, viewport: { x, y, zoom }, objectCount } = useSyncExternalStore(editor.subscribe, editor.getSnapshot)
  const [preview, setPreview] = useState<Paper>()
  const [open, setOpen] = useState(false)
  const menu = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; x: number; y: number; side: Edge; paper: Paper; zoom: number } | null>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const parent = menu.current!.parentElement!
    const observer = new ResizeObserver(() => {
      setSize({ width: parent.clientWidth, height: parent.clientHeight })
      editor.setViewport(editor.getSnapshot().viewport)
    })
    observer.observe(parent)
    return () => observer.disconnect()
  }, [editor])
  useLayoutEffect(() => {
    if (!open) return
    const dismiss = (event: Event) => {
      if (menu.current?.contains(event.target as Node)) return
      setOpen(false)
      if (event.target instanceof Element && event.target.closest('.card-surface')?.parentElement === menu.current?.parentElement) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false) }
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('keydown', key)
    }
  }, [open])

  function adjust(event: PointerEvent, done: boolean) {
    const start = drag.current
    if (!start || event.pointerId !== start.id) return
    const dx = event.clientX - start.x, dy = event.clientY - start.y
    const delta = { left: -dx, right: dx, top: -dy, bottom: dy }[start.side]
    const tap = Math.hypot(dx, dy) < 5
    const request = resize(start.paper, start.side, tap ? (done ? 300 : 0) : delta / start.zoom)
    if (done) {
      drag.current = null
      setPreview(undefined)
      if (start.paper === paper) {
        editor.setPaperSize(request)
        if (tap) {
          const shift = Math.min(300 * start.zoom, (start.side === 'left' || start.side === 'right' ? size.width : size.height) / 2)
          editor.setViewport({ zoom, x: x + (start.side === 'left' ? shift : start.side === 'right' ? -shift : 0),
            y: y + (start.side === 'top' ? shift : start.side === 'bottom' ? -shift : 0) })
        }
      }
    } else setPreview(editor.constrainPaper(request))
  }

  const sheet = preview ?? paper
  const background = sheet.background ?? 'blank'
  const left = sheet.x * zoom + x, top = sheet.y * zoom + y
  const width = sheet.width * zoom, height = sheet.height * zoom
  const midX = clamp((Math.max(0, left) + Math.min(size.width, left + width)) / 2, 30, size.width - 30)
  const midY = clamp((Math.max(0, top) + Math.min(size.height, top + height)) / 2, 70, size.height - 155)
  const positions = {
    left: [left - 19, midY], right: [left + width + 19, midY],
    top: [top < 84 && size.width > 245 ? Math.max(midX, 224) : midX, top - 19], bottom: [midX, top + height + 19],
  }
  return <>
    <div className="card-paper" style={{ left, top, width, height, ...paperStyle(background, 24 * zoom),
      backgroundPosition: `${-sheet.x * zoom}px ${-sheet.y * zoom}px` }} />
    {edges.map(side => {
      const [cx, cy] = positions[side]
      return <button key={side} className="paper-handle" aria-label={'向' + sides[side] + '扩展纸张'}
        title="点击扩展 300，拖动调整边界" style={{ left: cx, top: cy, cursor: side === 'top' || side === 'bottom' ? 'ns-resize' : 'ew-resize' }}
        onPointerDown={event => {
          if (event.button !== 0 || !event.isPrimary || drag.current) return
          event.currentTarget.setPointerCapture(event.pointerId)
          drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, side, paper, zoom }
        }}
        onPointerMove={event => adjust(event, false)} onPointerUp={event => adjust(event, true)}
        onLostPointerCapture={() => { drag.current = null; setPreview(undefined) }}
        onClick={event => { if (!event.detail) editor.setPaperSize(resize(paper, side, 300)) }}>
        <WorkspaceIcon name="plus" />
      </button>
    })}
    {preview && <output className="paper-dimensions">{Math.round(sheet.width)} × {Math.round(sheet.height)}</output>}
    <div className="card-zoom" ref={menu}>
      <button className="tool-button" title="纸张设置" aria-label="纸张设置" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
          <path d="M4 2h8l4 4v12H4zM12 2v5h4M7 10h6M7 14h6" />
        </svg>
      </button>
      <span className="card-divider" />
      <button className="tool-button" aria-label="缩小画布" onClick={() => editor.zoomBy(0.8)}><WorkspaceIcon name="minus" /></button>
      <button className="text-button" title="实际大小" onClick={() => editor.zoomBy(1 / zoom)}>{Math.round(zoom * 100)}%</button>
      <button className="tool-button" aria-label="放大画布" onClick={() => editor.zoomBy(1.25)}><WorkspaceIcon name="plus" /></button>
      {open && <div className="paper-menu" role="group" aria-label="纸张背景">
        <div><strong>纸张背景</strong><span>{Math.round(paper.width)} × {Math.round(paper.height)}</span></div>
        <div>{backgrounds.map(kind => <button key={kind} aria-pressed={kind === background}
          onClick={() => editor.setPaperSize({ ...paper, background: kind })}>
          <span style={paperStyle(kind, 10)} />{names[kind]}
        </button>)}</div>
        <div>
          <button onClick={() => { editor.fitPaper(); setOpen(false) }}>适应画布</button>
          <button disabled={!objectCount} onClick={() => { editor.fitPaper(true); setOpen(false) }}>适应内容</button>
          <button disabled={!objectCount} onClick={() => { editor.trimPaper(); setOpen(false) }}>收起留白</button>
        </div>
      </div>}
    </div>
  </>
}
