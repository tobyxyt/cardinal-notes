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
  const { paper, snapping, viewport: { x, y, zoom }, objectCount } = useSyncExternalStore(editor.subscribe, editor.getSnapshot)
  const [preview, setPreview] = useState<Paper>()
  const [snapTab,setSnapTab] = useState(false)
  const [open, setOpen] = useState(false)
  const menu = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; x: number; y: number; side: Edge; paper: Paper; zoom: number } | null>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const parent = menu.current!.parentElement!
    const dock = parent.querySelector<HTMLElement>('.card-tool-dock')
    const position = () => {
      if (!dock || !menu.current) return
      const gap = menu.current.offsetWidth + 16
      const bars = Array.from(dock.children) as HTMLElement[]
      const offset = bars.reduce((margin,bar) => dock.offsetLeft+bar.offsetLeft < gap
        ? Math.max(margin,dock.offsetHeight-bar.offsetTop+6) : margin,0)
      menu.current.style.marginBottom = offset+'px'
      menu.current.style.setProperty('--menu-height',Math.max(100,parent.clientHeight-offset-86)+'px')
    }
    const observer = new ResizeObserver(() => {
      position()
      setSize({ width: parent.clientWidth, height: parent.clientHeight })
      editor.setViewport(editor.getSnapshot().viewport)
    })
    observer.observe(parent)
    const dockObserver = new ResizeObserver(position)
    if (dock) dockObserver.observe(dock)
    return () => { observer.disconnect(); dockObserver.disconnect() }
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
    <div className="card-zoom">
      <button className="tool-button" aria-label="缩小画布" onClick={() => editor.zoomBy(0.8)}><WorkspaceIcon name="minus" /></button>
      <button className="text-button" title="实际大小" onClick={() => editor.zoomBy(1 / zoom)}>{Math.round(zoom * 100)}%</button>
      <button className="tool-button" aria-label="放大画布" onClick={() => editor.zoomBy(1.25)}><WorkspaceIcon name="plus" /></button>
    </div>
    <div className="card-zoom canvas-settings" ref={menu}>
      <button className="tool-button" title="画布设置" aria-label="画布设置" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
          <circle cx="12" cy="12" r="3.3" />
          <path d="M10 2h4l.6 2.4 1.8.8 2.2-1.3 2.7 2.7L20 8.8l.8 1.8 2.2.6v3.6l-2.2.6-.8 1.8 1.3 2.2-2.7 2.7-2.2-1.3-1.8.8L14 24h-4l-.6-2.4-1.8-.8-2.2 1.3-2.7-2.7L4 17.2l-.8-1.8-2.2-.6v-3.6l2.2-.6L4 8.8 2.7 6.6l2.7-2.7 2.2 1.3 1.8-.8z" transform="translate(1.2 .3) scale(.9)" />
        </svg>
      </button>
      {open && <div className="paper-menu" role="group" aria-label="纸张和吸附设置" style={{ maxHeight:'var(--menu-height)' }}>
        <div className="settings-tabs">
          <button aria-pressed={!snapTab} onClick={() => setSnapTab(false)}>纸张</button>
          <button aria-pressed={snapTab} onClick={() => setSnapTab(true)}>吸附</button>
        </div>
        {!snapTab ? <>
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
        </> : <section className="snap-settings">
          <label><strong>智能吸附</strong>
            <input type="checkbox" checked={snapping.enabled} onChange={e => editor.setSnapping({ enabled:e.target.checked })} />
          </label>
          <fieldset disabled={!snapping.enabled}>
            <legend>吸附目标</legend>
            {([['vertex','顶点'],['middle','边中点'],['center','中心点'],['grid','网格']] as const).map(([key,title]) =>
              <label key={key}><input type="checkbox" checked={snapping[key]}
                onChange={e => editor.setSnapping({ [key]:e.target.checked })} />{title}</label>)}
            <label className="snap-distance">吸附距离
              <input type="range" min="4" max="16" value={snapping.distance}
                onChange={e => editor.setSnapping({ distance:e.target.valueAsNumber })} />
              <output>{snapping.distance}</output>
            </label>
          </fieldset>
          <fieldset disabled={!snapping.enabled}>
            <legend>线条</legend>
            <label><input type="checkbox" checked={snapping.connected}
              onChange={e => editor.setSnapping({ connected:e.target.checked })} />保持连接</label>
            <label className="port-display">吸附点
              <select aria-label="吸附点显示" value={snapping.display}
                onChange={event => editor.setSnapping({ display:event.target.value as typeof snapping.display })}>
                <option value="always">始终显示</option><option value="near">靠近显示</option><option value="hidden">隐藏</option>
              </select>
            </label>
            <small>从吸附点画线，拖动图形其他区域可移动。</small>
          </fieldset>
          <fieldset disabled={!snapping.enabled}>
            <legend>图形</legend>
            <label><input type="checkbox" checked={snapping.align}
              onChange={e => editor.setSnapping({ align:e.target.checked })} />边缘和中心对齐</label>
            <label><input type="checkbox" checked={snapping.geometry}
              onChange={e => editor.setSnapping({ geometry:e.target.checked })} />几何点吸附</label>
          </fieldset>
          <fieldset disabled={!snapping.enabled}>
            <legend>角度</legend>
            {([['rotation','旋转'],['edge','图形边'],['angle','直线']] as const).map(([key,title]) =>
              <label key={key}><input type="checkbox" checked={snapping[key]}
                onChange={e => editor.setSnapping({ [key]:e.target.checked })} />{title}</label>)}
            <div className="settings-tabs">{[15,30,45,90].map(step =>
              <button key={step} aria-pressed={snapping.step === step} onClick={() => editor.setSnapping({ step })}>{step}°</button>)}</div>
          </fieldset>
        </section>}
      </div>}
    </div>
  </>
}
