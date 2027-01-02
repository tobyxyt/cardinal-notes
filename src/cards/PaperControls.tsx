import { ThemeSetting, useDarkPaper } from '../theme'
import { useLayoutEffect, useRef, useState, useSyncExternalStore, type PointerEvent } from 'react'
import type { NoteEditor, Paper } from '../editor'
import { backgrounds, defaultSpacing, type PaperBackground, type Pattern } from '../editor/document'
import { clamp, mmToUnits, patternGeometry, resize, unitsToMm, type Edge } from '../editor/paper'
import { PaperScale, usePaperScale } from './PaperScale'
import WorkspaceIcon from '../WorkspaceIcon'

// Paper presets use CSS pixels (96 per inch), independent of screen density.
const mm = (value: number) => Math.round(mmToUnits(value))
const formats = [
  { name: '默认', width: 900, height: 1100 },
  { name: 'A3', width: mm(297), height: mm(420) },
  { name: 'A4', width: mm(210), height: mm(297) },
  { name: 'A5', width: mm(148), height: mm(210) },
  { name: 'B5', width: mm(176), height: mm(250) },
  { name: 'Letter', width: 816, height: 1056 },
]

const names = { blank: '空白', grid: '网格', lines: '横线', dots: '点阵' }
const sides = { left: '左', top: '上', right: '右', bottom: '下' }
const edges = Object.keys(sides) as Edge[]

function paperStyle(background: PaperBackground, unit: number) {
  const color = '#8989b023'
  const line = (angle: number) => `linear-gradient(${angle}deg, ${color} 1px, transparent 1px)`
  const patterns = {
    blank: 'none', grid: line(90) + ',' + line(180), lines: line(180),
    dots: 'radial-gradient(circle at center, #8888ad50 1px, transparent 1.35px)',
  }
  return { backgroundImage: patterns[background], backgroundSize: unit + 'px ' + unit + 'px' }
}

function PatternSpacing({ kind, editor, paper }: { kind: Pattern; editor: NoteEditor; paper: Paper }) {
  const value = paper.spacingMm?.[kind] ?? defaultSpacing[kind]
  function apply(next: number) {
    if (!Number.isFinite(next)) return
    const mm = clamp(Math.round(next * 100) / 100, 1, 100)
    if (mm !== value) editor.setPaperSize({ ...paper, spacingMm: { ...paper.spacingMm, [kind]: mm } })
  }
  return <div className="pattern-spacing">
    <strong>{names[kind]}间距</strong>
    <button aria-label="减小间距" disabled={value <= 1} onClick={() => apply(value - 0.5)}>−</button>
    <input key={value} aria-label={names[kind] + '间距'} type="number" inputMode="decimal" min="1" max="100"
      defaultValue={value} step="0.01" onKeyDown={event => {
        if (event.key === 'Escape') event.currentTarget.value = String(value)
        if (event.key === 'Enter' || event.key === 'Escape') event.currentTarget.blur()
      }} onBlur={event => {
        apply(event.currentTarget.valueAsNumber)
        event.currentTarget.value = String(value)
      }} />
    mm
    <button aria-label="增大间距" disabled={value >= 100} onClick={() => apply(value + 0.5)}>+</button>
  </div>
}

export default function PaperControls({ editor }: { editor: NoteEditor }) {
  const { canUndo, canRedo, paper, snapping, preferences, tool, viewport: { x, y, zoom }, objectCount } = useSyncExternalStore(editor.subscribe, editor.getSnapshot)
  const dark = useDarkPaper()
  const scale = usePaperScale()
  const [tooSmall, setTooSmall] = useState(false)
  const landscape = paper.width > paper.height
  const format = formats.find(f => f.width === Math.min(paper.width, paper.height) &&
    f.height === Math.max(paper.width, paper.height))
  function applySize(width: number, height: number) {
    setTooSmall(!editor.applyPaperSize(width, height))
  }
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
      const gap = menu.current.offsetLeft + menu.current.offsetWidth + 6
      // Only visible bars intersecting the button should lift it off the bottom.
      const bars = Array.from(dock.querySelectorAll<HTMLElement>(':scope > .card-tool-bar'))
      let offset = 0
      for (const bar of bars.reverse()) {
        const bottom = dock.offsetHeight - bar.offsetTop - bar.offsetHeight
        const overlap = gap - dock.offsetLeft - bar.offsetLeft
        const collides = bar.offsetHeight && overlap > 0 && bottom < offset + menu.current.offsetHeight + 10
        // At iPad split widths a few pixels of spare space on the right can
        // keep both buttons on the bottom row without wrapping the tools.
        const shift = collides && bar.offsetLeft + bar.offsetWidth + overlap <= dock.clientWidth
        bar.style.transform = shift ? 'translateX(' + overlap + 'px)' : ''
        if (collides && !shift) offset = Math.max(offset, bottom + bar.offsetHeight + 2)
      }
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
    if (!open) { setTooSmall(false); return }
    const dismiss = (event: Event) => {
      if (menu.current?.contains(event.target as Node)) return
      menu.current?.querySelector<HTMLInputElement>('.pattern-spacing input:focus')?.blur()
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
  const { step: interval, offset: origin } = patternGeometry(sheet)
  const left = sheet.x * zoom + x, top = sheet.y * zoom + y
  const width = sheet.width * zoom, height = sheet.height * zoom
  const pattern = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const canvas = pattern.current
    if (!canvas || !size.width || !size.height) return
    const ratio = window.devicePixelRatio || 1
    const w = Math.round(size.width * ratio), h = Math.round(size.height * ratio)
    if (canvas.width !== w) canvas.width = w
    if (canvas.height !== h) canvas.height = h
    const ctx = canvas.getContext('2d')!
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
    ctx.clearRect(0, 0, size.width, size.height)
    // Project from the same document origin as ink. CSS repeated gradients
    // can round a fractional repeat interval on every cell.
    let step = interval * zoom
    const threshold = Math.min(8, interval * 0.6)
    while (step < threshold) step *= 2
    const x0 = Math.max(0, left), y0 = Math.max(0, top)
    const x1 = Math.min(size.width, left + width), y1 = Math.min(size.height, top + height)
    if (x1 <= x0 || y1 <= y0) return
    // At low zoom fade alternate rows and columns before doubling the
    // spacing. Keep the surviving dots at their original document positions.
    const offset = origin * zoom
    const fade = Math.min(1, (step / threshold - 1) * 2)
    const firstX = Math.floor((x0 - x - offset) / step)
    const firstY = Math.floor((y0 - y - offset) / step)
    const lastX = Math.ceil((x1 - x - offset) / step)
    const lastY = Math.ceil((y1 - y - offset) / step)
    ctx.save()
    ctx.beginPath()
    ctx.rect(x0, y0, x1 - x0, y1 - y0)
    ctx.clip()
    if (background === 'dots') {
      ctx.fillStyle = dark ? '#babed266' : '#8888ad50'
      for (let pass = 0; pass <= (fade < 1 ? 1 : 0); pass++) {
        ctx.globalAlpha = pass ? fade : 1
        ctx.beginPath()
        for (let j = firstY; j <= lastY; j++) {
          const cy = y + offset + j * step
          for (let i = firstX; i <= lastX; i++) {
            if (fade < 1 && ((i | j) & 1) !== pass) continue
            const cx = x + offset + i * step
            ctx.moveTo(cx + 1.15, cy)
            ctx.arc(cx, cy, 1.15, 0, 2 * Math.PI)
          }
        }
        ctx.fill()
      }
    } else {
      ctx.fillStyle = dark ? '#a8b6d02b' : '#8989b023'
      for (let j = firstY; j <= lastY; j++) {
        ctx.globalAlpha = j % 2 ? fade : 1
        ctx.fillRect(x0, y + j * step - .5, x1 - x0, 1)
      }
      if (background === 'grid') {
        for (let i = firstX; i <= lastX; i++) {
          ctx.globalAlpha = i % 2 ? fade : 1
          ctx.fillRect(x + i * step - .5, y0, 1, y1 - y0)
        }
      }
    }
    ctx.restore()
  }, [dark, background, interval, origin, size, x, y, zoom, left, top, width, height])
  const midX = clamp((Math.max(0, left) + Math.min(size.width, left + width)) / 2, 30, size.width - 30)
  const midY = clamp((Math.max(0, top) + Math.min(size.height, top + height)) / 2, 70, size.height - 155)
  const positions = {
    left: [left - 19, midY], right: [left + width + 19, midY],
    top: [top < 84 && size.width > 245 ? Math.max(midX, 224) : midX, top - 19], bottom: [midX, top + height + 19],
  }
  return <>
    <div className="card-paper" style={{ left, top, width, height }} />
    {background !== 'blank' && <canvas ref={pattern} className="card-pattern" />}
    {edges.map(side => {
      const [cx, cy] = positions[side]
      return <button key={side} className="paper-handle" aria-label={'向' + sides[side] + '扩展纸张'}
        title="点击扩展约 79.4 mm，拖动调整边界" style={{ left: cx, top: cy, cursor: side === 'top' || side === 'bottom' ? 'ns-resize' : 'ew-resize' }}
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
    {preview && <output className="paper-dimensions">{+unitsToMm(sheet.width).toFixed(1)} × {+unitsToMm(sheet.height).toFixed(1)} mm</output>}
    <div className="card-zoom">
      <button className="tool-button" aria-label="缩小画布" onClick={() => editor.zoomBy(0.8)}><WorkspaceIcon name="minus" /></button>
      <button className="text-button" title={scale.mode === 'unknown' ? '100%（请在画布设置中校准屏幕）' : '实际大小'}
        onClick={() => editor.zoomBy(scale.factor / zoom)}>{Math.max(1, Math.round(zoom / scale.factor * 100))}%</button>
      <button className="tool-button" aria-label="放大画布" onClick={() => editor.zoomBy(1.25)}><WorkspaceIcon name="plus" /></button>
    </div>
    <div className="card-zoom card-history" role="group" aria-label="画布历史">
      <button className="tool-button" title="撤销" aria-label="撤销" disabled={!canUndo} onClick={() => editor.undo()}>
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5 4 10l5 5M4 10h10a6 6 0 0 1 6 6v2" /></svg>
      </button>
      <button className="tool-button" title="重做" aria-label="重做" disabled={!canRedo} onClick={() => editor.redo()}>
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5 5 5-5 5m5-5H10a6 6 0 0 0-6 6v2" /></svg>
      </button>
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
        <div><strong>纸张大小</strong><span>{Math.round(unitsToMm(paper.width))} × {Math.round(unitsToMm(paper.height))} mm</span></div>
        <div className="paper-format">
          <select aria-label="纸张大小" value={format?.name ?? ''} onChange={event => {
            const next = formats.find(f => f.name === event.target.value)
            if (next) applySize(landscape ? next.height : next.width, landscape ? next.width : next.height)
          }}>
            {!format && <option value="" disabled>自定义</option>}
            {formats.map(f => <option key={f.name}>{f.name}</option>)}
          </select>
          <button disabled={paper.width === paper.height} onClick={() => applySize(paper.height, paper.width)}>
            {landscape ? '转为纵向' : '转为横向'}
          </button>
        </div>
        {tooSmall && <small role="status">现有内容超出所选尺寸，纸张未更改。</small>}
        <PaperScale mode={scale.mode} apply={factor => { editor.zoomBy(factor / zoom); setOpen(false) }} />
        <strong>纸张背景</strong>
        <div>{backgrounds.map(kind => <button key={kind} aria-pressed={kind === background}
          onClick={() => editor.setPaperSize({ ...paper, background: kind })}>
          <span style={paperStyle(kind, 10)} />{names[kind]}
        </button>)}</div>
        {background !== 'blank' && <PatternSpacing key={background} kind={background} editor={editor} paper={paper} />}
        <div>
          <button onClick={() => { editor.fitPaper(); setOpen(false) }}>适应画布</button>
          <button disabled={!objectCount} onClick={() => { editor.fitPaper(true); setOpen(false) }}>适应内容</button>
          <button disabled={!objectCount} onClick={() => { editor.trimPaper(); setOpen(false) }}>收起留白</button>
        </div>
        <section className="snap-settings">
          <label>平移模式<input type="checkbox" checked={tool === 'pan'}
            onChange={event => editor.setTool(event.target.checked ? 'pan' : 'pen')} /></label>
          <label>仅双指平移<input type="checkbox" checked={preferences.twoFingerPan}
            onChange={event => editor.setPreferences({ twoFingerPan: event.target.checked })} /></label>
        </section>
        </> : <section className="snap-settings">
          <label><strong>智能吸附</strong>
            <input type="checkbox" checked={snapping.enabled} onChange={e => editor.setSnapping({ enabled:e.target.checked })} />
          </label>
          <fieldset disabled={!snapping.enabled}>
            <legend>吸附目标</legend>
            {([['vertex','顶点'],['middle','边中点'],['center','中心点']] as const).map(([key,title]) =>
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
              onChange={e => editor.setSnapping({ align:e.target.checked })} />边缘、中心和缩放尺寸对齐</label>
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
        <ThemeSetting />
      </div>}
    </div>
  </>
}
