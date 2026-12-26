import type { IUI } from 'leafer-ui'
import type { InkAlgorithm, InkGeometry, InkStyle, PointerSample } from '../extensions.js'
import type { Viewport } from '../input.js'
import type { PenOptions, StrokePoint } from './types.js'
import { GoodNotesEngine } from './engine.js'
import { tailGeometry } from './ribbon.js'
import { BALLPOINT_CONFIG, BRUSH_CONFIG, DEFAULT_PEN_OPTIONS, HIGHLIGHTER_CONFIG } from './constants.js'

const presets = { fountain: DEFAULT_PEN_OPTIONS, brush: BRUSH_CONFIG, ballpoint: BALLPOINT_CONFIG, highlighter:HIGHLIGHTER_CONFIG }
export const goodNotesId = 'goodnotes-ink-1.2'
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
    typeof data.zoom==='number' && data.zoom>=0.1 && data.zoom<=8 &&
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
  const engine=new GoodNotesEngine()
  engine.begin(points[0],o)
  engine.append(points.slice(1),o)
  return {engine,up,points,o}
}

// A native centerline supplies bounds, hit testing, selection and a fallback
// for older readers. The mounted node paints 1.2's actual varying-width curves.
export const goodNotesInk:InkAlgorithm = {
  id:goodNotesId,
  build(samples,style,complete):InkGeometry {
    if (!samples.length) return {path:''}
    const zoom=style.zoom ?? 1
    const pencil=samples.map(sample=>{
      const p=raw(sample,zoom)
      return [p.x,p.y,p.pressure,p.time,p.tiltX??0,p.tiltY??0]
    })
    const data:StrokeData={pencil,zoom,nib:nibFor(style),size:style.size,complete}
    const {engine,points,up}=prepare(data,style.color)
    const curve=engine.controls
    const xy=(p:{x:number;y:number})=> (p.x/zoom).toFixed(4)+' '+(p.y/zoom).toFixed(4)
    let path='M '+xy(curve[0])
    let width=curve[0].width
    for(let i=1;i<curve.length;i++){
      const p=curve[i], a=curve[i-1]
      width=Math.max(width,p.width)
      path+=i===1 ? ' L '+xy(p) : ' Q '+xy(a)+' '+xy({x:(p.x+a.x)/2,y:(p.y+a.y)/2})
    }
    const tail=up && tailGeometry(curve,points,up)
    if(tail && up) path+=' C '+xy(tail.a)+' '+xy(tail.b)+' '+xy(up)
    if(curve.length===1 && !tail) path+=' l 0.001 0'
    return {...data,path,strokeWidth:width/zoom}
  }
}

export function paintPencil(node:IUI,data:StrokeData & {color:string}) {
  const {engine,up,o}=prepare(data,data.color)
  // Leafer installs the world/DPR transform before __draw. Undo the zoom
  // used for physical filtering exactly once, including on imported strokes.
  node.__draw = canvas => {
    const c=canvas.context as unknown as CanvasRenderingContext2D
    c.save()
    c.scale(1/data.zoom,1/data.zoom)
    engine.paint(c,o,up)
    c.restore()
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
    const engine=new GoodNotesEngine()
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
