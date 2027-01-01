import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { NoteEditor, NoteObject, ObjectData } from '../editor'
import { bakeSize, setAngles, triangleAngles, reshape, vertices, type LineData, equalSides, isGeometry, limitRadius, rounded, shapes, type Paint, type ShapeData } from '../editor/geometry'
import { clamp, unitsToPt } from '../editor/paper'
import { regionSize, type PdfRegion } from '../pdf/pdfRegion'
import WorkspaceIcon from '../WorkspaceIcon'
import { isText } from '../editor/objects'
import { linkOf, type LinkTarget } from './links'
import { regionIn } from './pdfReferenceIndex'
import GeometryHandles from './GeometryHandles'
import { LineStyle, Numeric, StyleControls, Palette } from './StyleControls'

type Props = {
  editor: NoteEditor
  follow: (link: LinkTarget) => void
  editLink: (id: string) => void
  adjust: (id: string, region: PdfRegion) => void
  open: (region: PdfRegion) => void
}

function Angles({ object, editor }: { object: NoteObject; editor: NoteEditor }) {
  const [locked, lock] = useState(-1)
  const angles = triangleAngles(object.data as ShapeData)
  function apply(values: number[]) {
    editor.updateObject(object.id, setAngles(object,values))
  }
  function change(index: number, value: number) {
    const next = [...angles]
    next[index] = value
    const others = [0,1,2].filter(i => i !== index)
    const remaining = 180-value
    if (locked >= 0) next[3-index-locked] = remaining-angles[locked]
    else {
      const [i,j] = others
      next[i] = remaining*angles[i]/(angles[i]+angles[j])
      next[j] = remaining-next[i]
    }
    if (next.every(n => n > .001)) apply(next)
  }
  const base = (180-angles[0])/2
  return <div className="object-panel angle-panel">
    {angles.map((value,i) => {
      const letter = 'ABC'[i]
      const title = '锁定角 ' + letter
      return <div key={i}>
        <Numeric name={'内角 ' + letter} label={letter} value={value} suffix="°" min={.1}
          max={locked >= 0 && locked !== i ? 179.99-angles[locked] : 179.9}
          disabled={locked === i} change={n => change(i,n)} />
        <button title={title} aria-label={title} aria-pressed={i === locked} onClick={() => lock(i === locked ? -1 : i)}>
          <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6">
            <rect x="4" y="9" width="12" height="9" rx="2" />
            <path d={i === locked ? 'M6 9V6a4 4 0 0 1 8 0v3' : 'M6 9V6a4 4 0 0 1 8 0'} />
          </svg>
        </button>
      </div>
    })}
    {['等边','等腰','直角'].map((name,i) => <button key={name} onClick={() => {
      lock(-1)
      apply([[60,60,60],[angles[0],base,base],[90,45,45]][i])
    }}>{name}</button>)}
  </div>
}

function Properties({ object, editor, open, adjust, follow, editLink }: Props & { object: NoteObject }) {
  const [panel,setPanel] = useState('')
  const toggle = (name: string) => setPanel(panel === name ? '' : name)
  const { type, data, transform, id } = object
  function icon(name: string, path: string, action?: () => void) {
    return <button className="tool-button" title={name} aria-label={name} aria-expanded={action ? undefined : panel === name}
      onClick={action ?? (() => toggle(name))}>
      <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.55"
        strokeLinecap="round" strokeLinejoin="round"><path d={path} /></svg>
    </button>
  }
  const region = regionIn(object)
  const size = region ? regionSize(region) : type === 'image' ? { width: Number(data.width), height: Number(data.height) } : null
  const link = linkOf(object)
  const shape = shapes.includes(type)
  const line = type === 'line'
  const text = isText(type)
  const textPresets = editor.getControlsSnapshot().preferences.text
  const uniform = equalSides(type)
  const d = data as ShapeData
  const mode = shape ? 'shape' : line ? 'line' : text ? 'text' : data.nib === 'highlighter' ? 'marker' : 'ink'
  const percent = Math.abs(transform.scaleX / (object.original?.scaleX ?? 1)) * 100
  function patch(changes: ObjectData) {
    const next = { ...data, ...changes }
    if (shape && rounded(type) && next.radius) next.radius = Math.min(Number(next.radius), limitRadius(type, next as ShapeData))
    editor.updateObject(id, { data: next, transform })
  }
  return <>
    {(shape || text || line || type === 'ink') && <StyleControls compact={{ panel,toggle }} mode={mode} palette={text ? textPresets.colors : undefined} data={data as Paint} change={patch} />}
    {(line || shape) && icon('线宽','M3 4H17 M3 9H17V10H3Z M3 14H17V16H3Z')}
    {panel === '线宽' && <div className="object-panel"><Numeric name="粗细" value={d.strokeWidth ?? 2} min={.5} max={80}
      change={strokeWidth => patch({ strokeWidth, ...(shape ? { outline:true } : {}) })} /></div>}
    {line && <>
      {icon('线条样式','M2 14L5 12M8 10L11 8M14 6L18 3M12 3H18V9')}
      {panel === '线条样式' && <div className="object-panel"><LineStyle data={data as LineData} change={patch} /></div>}
      {icon('恢复直线','M2 15L18 5M2 15Q4 2 10 5', () => patch({ bendX:0,bendY:0 }))}
      {!!(data.startLink || data.endLink) && icon('断开连接','M8 6L11 3a4 4 0 0 1 6 6l-2 2M12 14l-3 3a4 4 0 0 1-6-6l2-2M3 3l14 14',
        () => patch({ startLink:null,endLink:null }))}
    </>}
    {shape && icon('尺寸','M3 8V3H8M12 17H17V12M3 3L17 17')}
    {shape && rounded(type) && icon('圆角设置','M3 17V10Q3 3 10 3H17M3 3H4M17 16V17H16')}
    {type === 'triangle' && icon('角度设置','M17 16H2L15 3M9 16Q9 12 7 11')}
    {panel === '角度设置' && <Angles object={object} editor={editor} />}
    {type === 'trapezoid' && icon('梯形设置','M2 16L6 4H14L18 16Z')}
    {panel === '梯形设置' && <div className="object-panel">
      {['等腰','左直角','右直角'].map((name,i) => <button key={name} onClick={() => {
        const [a,b,c,base] = vertices(type,d)
        const center = (base.x+c.x)/2
        const half = (b.x-a.x)/2
        const left = i === 0 ? center-half : i === 1 ? base.x : Math.min(a.x,c.x-1)
        const right = i === 0 ? center+half : i === 2 ? c.x : Math.max(b.x,base.x+1)
        editor.updateObject(id,reshape(object,[{ ...a,x:left },{ ...b,x:right },c,base]))
      }}>{name}</button>)}
    </div>}
    {panel === '尺寸' && <div className="object-panel">
      <Numeric name={uniform ? type === 'circle' ? '直径' : '边长' : '宽'} min={1} value={d.width}
        change={width => patch(uniform ? { width, height: width } : type === 'triangle' ? { width,height:width*d.height/d.width } : { width })} />
      {!uniform && <Numeric name="高" min={1} value={d.height} change={height => patch(type === 'triangle' ? { height,width:height*d.width/d.height } : { height })} />}
    </div>}
    {panel === '圆角设置' && <div className="object-panel"><Numeric name="圆角" value={Math.min(d.radius ?? 0, limitRadius(type, d))}
        max={limitRadius(type, d)} change={radius => patch({ radius })} /></div>}
    {text && <>
      <button className="text-button" onClick={() => editor.editObject(id)}>编辑文字</button>
      {icon('文字样式','M2 6V3H13V6M7.5 3V17M4 17H11M12 11V9H18V11M15 9V17')}
      {panel === '文字样式' && <div className="object-panel">
      <div className="font-presets" role="group" aria-label="常用字号">{textPresets.sizes.map(fontSize =>
        <button key={fontSize} aria-pressed={fontSize === data.fontSize} onClick={() => patch({ fontSize })}>{unitsToPt(fontSize)}</button>)} pt</div>
      <Numeric name="字号" suffix="pt" value={Number(data.fontSize)} min={8} max={256} change={fontSize => patch({ fontSize })} />
      <Numeric name="文本宽度" label="宽" min={12} value={Number(data.width ?? editor.textWidth(id))}
        change={width => patch({ width })} />
      <select aria-label="对齐" value={String(data.align ?? 'left')} onChange={event => {
        patch({ align: event.target.value, width: data.width ?? Math.max(12, editor.textWidth(id)) })
      }}>
        <option value="left">左对齐</option><option value="center">居中</option><option value="right">右对齐</option>
      </select></div>}
    </>}
    {link && <button className="text-button" onClick={() => follow(link)}>打开链接</button>}
    {link && icon('编辑链接', 'M8 6l3-3a4.25 4.25 0 0 1 6 6l-3 3M6 8l-3 3a4.25 4.25 0 0 0 6 6l3-3M7 13l6-6', () => editLink(id))}
    {region && <>
      <button className="text-button" onClick={() => adjust(id, region)}>调整选区</button>
      <button className="text-button" onClick={() => open(region)}>跳转到 PDF 来源</button>
    </>}
    {!shape && !text && !line && icon('缩放设置','M3 8V3H8M12 17H17V12M3 3L17 17')}
    {panel === '缩放设置' && <div className="object-panel">
      {size && (['width', 'height'] as const).map(axis => {
        const length = size[axis] * Math.abs(axis === 'width' ? transform.scaleX : transform.scaleY)
        return <Numeric key={axis} name={axis === 'width' ? '宽' : '高'} min={length * .01 / percent}
          max={length * 10000 / percent} value={length}
          change={v => editor.transformSelection('scale', Math.min(10000, percent * v / length))} />
      })}
      <Numeric name="元素缩放" label="缩放" suffix="%" min={.01} value={percent} change={v => editor.transformSelection('scale', v)} />
      <button className="tool-button" title="恢复缩放" aria-label="恢复缩放" onClick={() => editor.transformSelection('scale')}>↺</button>
    </div>}
    {!line && icon('旋转设置','M3 9A7 7 0 1 1 5 15M3 3V9H9')}
    {panel === '旋转设置' && <div className="object-panel">
      <Numeric name="元素旋转" label="旋转" suffix="°" value={transform.rotation} min={-360} max={360} change={v => editor.transformSelection('angle', v)} />
      <button className="tool-button" title="恢复旋转" aria-label="恢复旋转" onClick={() => editor.transformSelection('angle')}>↺</button>
    </div>}
  </>
}

export default function ObjectToolbar(props: Props) {
  const { editor } = props
  const { viewport, selection, transforming, tool } = useSyncExternalStore(editor.subscribe, editor.getSnapshot)
  const [busy, setBusy] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const single = selection.length === 1 ? editor.committedDocument.objects.find(o => o.id === selection[0]) : undefined
  const object = single && bakeSize(single)
  const ids = new Set(selection)
  const ink = selection.length > 1 ? editor.committedDocument.objects.filter(o => ids.has(o.id) && o.type === 'ink') : []
  const color = ink.length && ink.every(o => o.data.color === ink[0].data.color) ? String(ink[0].data.color) : ''
  useLayoutEffect(() => {
    const bar = ref.current
    if (!bar) return
    const parent = bar.parentElement!
    function position() {
      const box = editor.selectionBounds()
      const w = parent.clientWidth, h = parent.clientHeight
      if (!box || box.x+box.width < 0 || box.y+box.height < 0 || box.x > w || box.y > h) {
        bar!.style.visibility = 'hidden'
        return
      }
      const { offsetWidth: bw, offsetHeight: bh } = bar!
      const limit = h - (parent.querySelector('.card-tool-dock')?.clientHeight ?? 50) - 24 - bh
      const left = clamp(box.x + box.width/2 - bw/2, 8, w-bw-8)
      const top = left < 208 ? 64 : 8
      const above = box.y-bh-20, below = box.y+box.height+54
      const y = above >= top ? above : below <= limit ? below : top
      const panel = bar!.querySelector<HTMLElement>('.object-panel')
      if (panel) {
        const above = y - panel.offsetHeight - 6
        const below = y + bh + 6
        const py = above >= 6 && (y < box.y || below + panel.offsetHeight > limit+bh) ? above : below
        panel.style.top = clamp(py, 4, limit+bh-panel.offsetHeight)-y + 'px'
        panel.style.left = clamp(left+(bw-panel.offsetWidth)/2, 6, w-panel.offsetWidth-6)-left + 'px'
      }
      Object.assign(bar!.style, { visibility: busy || transforming ? 'hidden' : 'visible',
        left: left + 'px', top: clamp(y, 4, limit) + 'px' })
    }
    const observer = new ResizeObserver(position)
    observer.observe(parent)
    observer.observe(bar)
    const panel = bar.querySelector('.object-panel')
    if (panel) observer.observe(panel)
    const mutations = new MutationObserver(position)
    mutations.observe(bar,{ childList:true, subtree:true })
    position()
    return () => { observer.disconnect(); mutations.disconnect() }
  })
  return <>
    {object && (tool === 'select' || isGeometry(tool)) && (tool !== 'line' || object.type === 'line') &&
      (isGeometry(object.type) || isText(object.type)) && !transforming && <GeometryHandles key={object.id}
      object={object} view={viewport} editor={editor} hide={setBusy} />}
    <div ref={ref} className="card-tool-bar card-settings object-toolbar" role="group" aria-label="对象属性">
      {selection.length > 1 && <span>已选 {selection.length} 项</span>}
      {!!ink.length && <Palette color={color} change={value => editor.recolorSelectedInk(value)} />}
      {object && <Properties {...props} object={object} key={object.id} />}
      <button className="tool-button" aria-label="复制所选" title="复制 (Ctrl+C)" onClick={() => void editor.copy()}>
        <WorkspaceIcon name="copy" />
      </button>
      <button className="tool-button" aria-label="剪切所选" title="剪切 (Ctrl+X)" onClick={() => void editor.copy(true)}>
        <WorkspaceIcon name="cut" />
      </button>
      <button className="tool-button" aria-label="删除所选" title="删除所选" onClick={() => editor.removeObjects(selection)}>
        <WorkspaceIcon name="trash" />
      </button>
    </div>
  </>
}
