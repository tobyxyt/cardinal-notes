import type { IUI } from 'leafer-ui'
import type { InkAlgorithm, InkGeometry, InkStyle, PointerSample } from '../extensions.js'
import type { Viewport } from '../input.js'
import type { PenOptions, StrokePoint } from './types.js'
import { CardinalInkEngine } from './engine.js'
import { tailGeometry } from './ribbon.js'
import { BALLPOINT_CONFIG, BRUSH_CONFIG, DEFAULT_PEN_OPTIONS, HIGHLIGHTER_CONFIG } from './constants.js'

const presets = { fountain: DEFAULT_PEN_OPTIONS, brush: BRUSH_CONFIG, ballpoint: BALLPOINT_CONFIG, highlighter:HIGHLIGHTER_CONFIG }
// Write the original wire format so the baseline app also replays new strokes.
export const cardinalInkId = 'goodnotes-ink-1.2'
export const isPencilId = (id: unknown) => id === cardinalInkId || id === 'cardinal-ink-1'
const nibFor = (style:InkStyle) => style.mode==='highlighter' ? 'highlighter' : style.nib ?? 'fountain'
function options(nib:keyof typeof presets, size:number, zoom:number, color:string): PenOptions {
  // InkStyle already includes the editor's 4x marker scale.
  return {...presets[nib], size:size*zoom/(nib==='highlighter'?4.2:1), color}
}
function raw(p:PointerSample,zoom:number): StrokePoint {
  return {x:p.x*zoom,y:p.y*zoom,pressure:p.pressure,time:p.time,tiltX:p.tiltX,tiltY:p.tiltY}
}

type StrokeData = { pencil:number[][]; zoom:number; nib:keyof typeof presets; size:number; complete:boolean }
export function validPencil(data:Record<string,unknown>): data is StrokeData {
  return typeof data.nib==='string' && Object.hasOwn(presets,data.nib) &&
    typeof data.zoom==='number' && data.zoom>=0.01 && data.zoom<=8 &&
    typeof data.size==='number' && data.size>0 && data.size<=320 &&
    typeof data.complete==='boolean' && Array.isArray(data.pencil) && data.pencil.length>0 &&
    data.pencil.every(row=>Array.isArray(row) && row.length===6 && row.every(n=>Number.isFinite(n) && Math.abs(n)<1e15)
      && Math.abs(row[0])<1e6 && Math.abs(row[1])<1e6 && row[2]>=0 && row[2]<=1)
}

function prepare(data:StrokeData,color:string) {
  const {pencil,zoom,nib,size,complete}=data
  const o=options(nib,size,zoom,color)
  const points=pencil.map(([x,y,pressure,time,tiltX,tiltY])=>({x,y,pressure,time,tiltX,tiltY}))
  const up=complete && points.length>1 ? points.pop() : undefined
  const engine=new CardinalInkEngine()
  engine.begin(points[0],o)
  engine.append(points.slice(1),o)
  return {engine,up,points,o}
}

// A native centerline supplies bounds, hit testing, selection and a fallback
// for older readers. The mounted node paints the varying-width ink.
export const cardinalInk:InkAlgorithm = {
  id:cardinalInkId,
  build(samples,style,complete):InkGeometry {
    if (!samples.length) return {path:''}
    const zoom=style.zoom ?? 1
    const pencil=samples.map(sample=>{
      const p=raw(sample,zoom)
      return [p.x,p.y,p.pressure,p.time,p.tiltX??0,p.tiltY??0]
    })
    const data:StrokeData={pencil,zoom,nib:nibFor(style),size:style.size,complete}
    return {...data,...geometry(prepare(data,style.color),zoom)}
  }
}

function geometry({engine,points,up}:ReturnType<typeof prepare>, zoom:number) {
  const curve=engine.controls
  const xy=(p:{x:number;y:number})=> (p.x/zoom).toFixed(4)+' '+(p.y/zoom).toFixed(4)
  let path='M '+xy(curve[0])
  let width=curve[0].width
  for(let i=1;i<curve.length;i++){
    const p=curve[i], a=curve[i-1]
    width=Math.max(width,p.width)
    const mid={x:(p.x+a.x)/2,y:(p.y+a.y)/2}
    path+=i===1 ? ' L '+xy(p) : ' Q '+xy(a)+' '+xy(mid)
  }
  const tail=up && tailGeometry(curve,points,up)
  if(tail && up) path+=' C '+xy(tail.a)+' '+xy(tail.b)+' '+xy(up)
  if(curve.length===1 && !tail) path+=' l 0.001 0'
  return {path,strokeWidth:width/zoom}
}

// Paint overlapping segments opaquely into a reusable screen-space mask.
// Composite the whole stroke once. No oversized self-intersecting stroked path,
// and no extra opacity at a tight turn. Bound allocation even at 800% zoom.
let markerLayer: HTMLCanvasElement | undefined
function paintMarker(c: CanvasRenderingContext2D, node: IUI, draw: (ctx: CanvasRenderingContext2D) => void) {
  const matrix = c.getTransform()
  const b = node.getBounds('stroke', 'inner')
  const corners = [b.x, b.x + b.width].flatMap(x => [b.y, b.y + b.height].map(y => matrix.transformPoint({ x, y })))
  const left = Math.max(0, Math.floor(Math.min(...corners.map(p => p.x))) - 2)
  const top = Math.max(0, Math.floor(Math.min(...corners.map(p => p.y))) - 2)
  const right = Math.min(c.canvas.width, Math.ceil(Math.max(...corners.map(p => p.x))) + 2)
  const bottom = Math.min(c.canvas.height, Math.ceil(Math.max(...corners.map(p => p.y))) + 2)
  if (right <= left || bottom <= top) return
  const buffer = markerLayer ??= document.createElement('canvas')
  const edge = 1536
  if (buffer.width < Math.min(edge, right-left)) buffer.width = Math.min(edge, Math.ceil((right-left)/256)*256)
  if (buffer.height < Math.min(edge, bottom-top)) buffer.height = Math.min(edge, Math.ceil((bottom-top)/256)*256)
  const mask = buffer.getContext('2d')!
  c.save()
  c.resetTransform()
  // Blend the already clipped mask once, without an outer Leafer copy.
  c.globalCompositeOperation = 'multiply'
  for (let x = left; x < right; x += edge) for (let y = top; y < bottom; y += edge) {
    const w = Math.min(edge, right-x), h = Math.min(edge, bottom-y)
    mask.resetTransform()
    mask.clearRect(0, 0, w, h)
    mask.setTransform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e-x, matrix.f-y)
    draw(mask)
    c.drawImage(buffer, 0, 0, w, h, x, y, w, h)
  }
  c.restore()
}

export function paintPencil(node:IUI,data:StrokeData & {color:string;algorithm?:string}) {
  const replay=prepare(data,data.color)
  const {engine,up,o}=replay
  // The live preview and saved samples stay untouched. Smooth once per
  // mounted fountain stroke, never during a zoom or a tile repaint.
  if (data.nib==='fountain') engine.smoothWidths(o.size)
  if (data.algorithm!==cardinalInkId) node.set(geometry(replay,data.zoom))
  // Leafer installs the world/DPR transform before __draw. Undo the zoom
  // used for physical filtering exactly once, including on imported strokes.
  node.__draw = canvas => {
    const c=canvas.context as unknown as CanvasRenderingContext2D
    function draw(ctx: CanvasRenderingContext2D) {
      ctx.save()
      ctx.scale(1/data.zoom, 1/data.zoom)
      engine.paint(ctx, o, up)
      ctx.restore()
    }
    if (data.nib === 'highlighter') paintMarker(c, node, draw)
    else draw(c)
  }
}

// Reused, non-interactive preview. No React updates or path parsing per move.
export class PencilLayer {
  private canvas?: HTMLCanvasElement
  private pending=false
  constructor(private host:HTMLElement){}
  start(start:PointerSample,style:InkStyle,view:Viewport) {
    const c=this.canvas ??= this.host.ownerDocument.createElement('canvas')
    if(!c.parentElement){
      c.style.cssText='position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:3'
      c.dataset.inkPreview='true'
      this.host.appendChild(c)
    }
    const ratio=window.devicePixelRatio || 1
    const w=Math.round(this.host.clientWidth*ratio), h=Math.round(this.host.clientHeight*ratio)
    if(c.width!==w || c.height!==h){c.width=w;c.height=h}
    const context=c.getContext('2d',{desynchronized:!navigator.platform.startsWith('Win')})!
    const zoom=view.zoom, o=options(nibFor(style),style.size,zoom,style.color)
    const engine=new CardinalInkEngine()
    this.clear()
    c.hidden=false
    context.setTransform(ratio,0,0,ratio,(start.x*zoom+view.x)*ratio,(start.y*zoom+view.y)*ratio)
    let first=true
    return {append(batch:PointerSample[]){
      const points=batch.map(p=>raw(p,zoom))
      if(first){engine.begin(points.shift()!,o,context);first=false}
      if(points.length) engine.append(points,o,context)
    }}
  }
  finish(){this.pending=true}
  rendered=()=>{if(this.pending)this.clear()}
  clear(){
    this.pending=false
    const c=this.canvas
    if(!c || c.hidden)return
    c.hidden=true
    const ctx=c.getContext('2d')!
    ctx.resetTransform()
    ctx.clearRect(0,0,c.width,c.height)
  }
  destroy(){this.canvas?.remove()}
}
