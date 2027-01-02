import { markerBlend } from './appearance.js'
import { Creator, LeafBoundsHelper, LeafHelper } from 'leafer-ui'
import type { IBranch, IUI, ILeaferCanvas, IRenderOptions } from 'leafer-ui'
import type { NoteObject } from './document.js'

// Keep the rasterizer's clipping edge away from visible variable-width
// contours. Budget the wider gutters within the original RGBA cache size.
const size = 512, pad = 32, extent = size + 2 * pad
const maxTiles = Math.floor(64 * 516 ** 2 / extent ** 2)
type Tile = { surface: ILeaferCanvas; versions: number[]; level: Level; preview: boolean }
type Batch = { x: number; y: number; nodes: IUI[]; versions: number[] }
type Level = { scale:number; offsetX:number; offsetY:number }
type Grid = {
  level: Level; factor: number; left: number; top: number; stretch: number
  minX:number; maxX:number; minY:number; maxY:number
}
type Point = { x:number; y:number }

// Batches are indexed in level pixels. Node bounds and dirty areas are
// in viewport CSS pixels, including the current translation.
function collect(grid:Grid, layer:number, nodes:IUI[], versions:number[]) {
  const batches = new Map<string,Batch>()
  const {factor,left,top} = grid
  const col = (x:number) => Math.floor((x-left)*factor/size)
  const row = (y:number) => Math.floor((y-top)*factor/size)
  const margin = (pad+1)/factor
  for (let k=0;k<nodes.length;k++) {
    const node=nodes[k], b=node.__world
    const x0=Math.max(grid.minX,col(b.x-margin)), x1=Math.min(grid.maxX,col(b.x+b.width+margin))
    const y0=Math.max(grid.minY,row(b.y-margin)), y1=Math.min(grid.maxY,row(b.y+b.height+margin))
    for (let i=x0;i<=x1;i++) for (let j=y0;j<=y1;j++) {
      const key = grid.level.scale+'/'+layer+'/'+i+'/'+j
      let batch = batches.get(key)
      if (!batch) {
        batch = {x:i*size,y:j*size,nodes:[],versions:[]}
        batches.set(key,batch)
      }
      batch.nodes.push(node)
      batch.versions.push(versions[k])
    }
  }
  return batches
}

function tileRect(grid:Grid, batch:Batch) {
  const {factor,left,top,stretch} = grid
  const x = (left*factor+batch.x)*stretch, y = (top*factor+batch.y)*stretch
  const l = Math.round(x), t = Math.round(y)
  // Round shared edges, not widths. Adjacent resampled tiles must never overlap.
  return {x,y,l,t,w:Math.round(x+size*stretch)-l,h:Math.round(y+size*stretch)-t}
}

function blit(ctx:CanvasRenderingContext2D, grid:Grid, batch:Batch, tile:Tile) {
  const {x,y,l,t,w,h} = tileRect(grid,batch)
  const s = grid.stretch
  ctx.save()
  ctx.beginPath()
  ctx.rect(l,t,w,h)
  ctx.clip()
  ctx.drawImage(tile.surface.view,x-pad*s,y-pad*s,extent*s,extent*s)
  ctx.restore()
}

export class InkTiles {
  private cache = new Map<string, Tile>()
  private ids = new WeakMap<NoteObject, number>()
  private next = 0
  private resolution = 0
  private scratch?: ILeaferCanvas
  private half?: HTMLCanvasElement
  private settling?: number
  private frame?: number
  private focus?: Point
  private refining = false
  private passes = 0
  private writing = false

  zoomChanged(focus?:Point) {
    this.focus = focus
    this.passes = 0
    this.refining = true
    window.clearTimeout(this.settling)
    this.settling = window.setTimeout(() => {
      this.settling = undefined
      this.passes = 0
      this.refining = true
      if (!this.writing) this.group.forceRender()
    }, 110)
  }

  setWriting(active:boolean) {
    this.writing = active
    if (!active && this.refining) this.requestPass()
  }

  private requestPass() {
    if (this.frame !== undefined || this.writing) return
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined
      if (this.refining && !this.writing) this.group.forceRender()
    })
  }

  private ready(key:string, batch:Batch) {
    const tile=this.cache.get(key)
    return tile && !tile.preview && tile.versions.length===batch.versions.length &&
      tile.versions.every((v,i)=>v===batch.versions[i])
  }

  constructor(private group: IBranch, private objectFor: (node: IUI) => NoteObject | undefined,
              private editing: () => boolean, private transparentBase: boolean) {
    const original = group.__renderBranch!.bind(group)
    group.__renderBranch = (canvas, options) => {
      // Only intercept the screen pass. Keep hit tests, exports and live transforms native.
      if (options.matrix || options.exporting || options.snapshot || options.shape || options.cellList ||
          options.dimOpacity || options.ignoreOpacity || group.__hasMask || this.editing()) {
        return original(canvas, options)
      }
      // Keep small, non-fountain documents on Leafer's normal pass.
      if (group.children.length < 16 && !group.children.some(node => this.isFountain(node as IUI))) {
        return original(canvas, options)
      }
      const { a: zoom, e: tx, f: ty } = group.__world
      const ratio = canvas.pixelRatio
      const scale = zoom * ratio
      const moving = this.settling !== undefined
      // Reuse a close level or quantize to half octaves while moving.
      // After the gesture use the exact physical scale.
      const levels = new Map<number,Level>()
      for (const tile of this.cache.values()) levels.set(tile.level.scale,tile.level)
      const nearby = this.refining ? [...levels.keys()].sort((a,b)=>
        Math.abs(Math.log(a/scale))-Math.abs(Math.log(b/scale))) : []
      let target = scale
      if (moving && !levels.has(scale)) {
        const nearest = nearby[0]
        target = nearest && Math.abs(Math.log2(nearest/scale)) < 0.18
          ? nearest : 2**(Math.round(2*Math.log2(scale))/2)
      }
      this.resolution = target
      const bounds = options.bounds ?? canvas.bounds
      const gridAt = (resolution:number):Grid => {
        const factor = resolution/zoom
        const level = levels.get(resolution) ?? {scale:resolution,
          offsetX:tx*factor-Math.round(tx*factor),offsetY:ty*factor-Math.round(ty*factor)}
        const left=tx-level.offsetX/factor, top=ty-level.offsetY/factor
        return {level, factor, left, top, stretch:scale/resolution,
          minX:Math.floor((bounds.x-left)*factor/size),maxX:Math.floor((bounds.x+bounds.width-left)*factor/size),
          minY:Math.floor((bounds.y-top)*factor/size),maxY:Math.floor((bounds.y+bounds.height-top)*factor/size)}
      }
      const grid = gridAt(target)
      const alternate = nearby.find(s=>s!==target && s>=scale/2 && s<=scale*1.6)
      const fallback = alternate ? gridAt(alternate) : undefined
      const focus = this.focus ?? {x:canvas.bounds.width/2,y:canvas.bounds.height/2}
      const distance = (b:Batch) => Math.hypot((focus.x-grid.left)*grid.factor-b.x-size/2,
        (focus.y-grid.top)*grid.factor-b.y-size/2)
      // An oversized viewport or many blend layers can exceed the LRU.
      // Bound retries even when the working set cannot stay resident.
      const progressive = this.refining && (moving || this.passes < maxTiles)
      if (!progressive) this.refining = false
      const nodes:IUI[]=[], versions:number[]=[]
      let layer = 0, used = 0, pending = false
      let budget = this.writing ? 0 : moving ? 1 : 2
      const deadline = performance.now() + (moving ? 3 : 6)
      let markerLayer = false
      const flush = () => {
        if (!nodes.length) return
        const batches = collect(grid,layer,nodes,versions)
        const ctx = canvas.context as unknown as CanvasRenderingContext2D
        ctx.save()
        ctx.resetTransform()
        ctx.globalAlpha = 1
        ctx.imageSmoothingEnabled = true
        ctx.globalCompositeOperation = markerLayer ? markerBlend() : 'source-over'
        const entries = [...batches]
        if (progressive) entries.sort((a,b)=>distance(a[1])-distance(b[1]))
        let holes: Path2D | undefined
        // Avoid competing grids evicting each other on large displays.
        const reuse = fallback && (used+batches.size)*2 <= maxTiles ? fallback : undefined
        for (const [key,batch] of entries) {
          const refine = progressive && !this.ready(key,batch)
          const defer = refine && budget<=0 && (moving || this.writing || used+batches.size<=maxTiles)
          if (defer) pending = true
          if (defer && reuse) {
            const {l,t,w,h}=tileRect(grid,batch)
            holes ??= new Path2D()
            holes.rect(l,t,w,h)
            continue
          }
          blit(ctx,grid,batch,this.getTile(key,batch,grid,defer))
          if (refine && !defer) {
            budget--
            if (performance.now()>=deadline) budget=0
          }
        }
        // Only composite the alternate level into gaps. Rebuild its
        // membership from current objects to reject erased or stale ink.
        if (holes && reuse) {
          ctx.clip(holes)
          for (const [key,batch] of collect(reuse,layer,nodes,versions)) {
            blit(ctx,reuse,batch,this.getTile(key,batch,reuse,true))
          }
        }
        ctx.restore()
        used += batches.size
        nodes.length=versions.length=0
      }

      for (const child of group.children) {
        const node = child as IUI
        const obj = this.objectFor(node)
        // Cache stable content below ink together with the strokes, so a
        // document starting with a PDF crop doesn't split every marker run.
        // Leave placeholders and loading images native until pixels are ready.
        const bitmap = obj?.type === 'image' || obj?.type === 'pdf-region'
        const fill = node.__.fill
        const base = this.transparentBase && layer === 0 &&
          (!bitmap || (Array.isArray(fill) && fill[0]?.image?.ready))
        const marker = obj?.type === 'ink' && obj.data.nib === 'highlighter'
        const supported = marker || node.blendMode === 'normal' || node.blendMode === 'pass-through'
        if (!obj || (!base && obj.type !== 'ink') || !supported || node.__hasComplex || used >= maxTiles) {
          flush()
          layer++
          this.native(node, canvas, options)
          continue
        }
        if (!node.__worldOpacity) continue
        const composite = marker && !base
        if (markerLayer !== composite) {
          if (nodes.length) {
            flush()
            layer++
          }
          markerLayer = composite
        }
        let version = this.ids.get(obj)
        if (!version) this.ids.set(obj, version = ++this.next)
        nodes.push(node)
        versions.push(version)
      }
      flush()
      if (progressive) {
        if (!this.writing) this.passes++
        this.refining = pending || moving
        if (pending) this.requestPass()
      }
    }
  }

  private native(node: IUI, canvas: ILeaferCanvas, options: IRenderOptions) {
    if (LeafBoundsHelper.excludeRenderBounds(node, options)) return
    if (node.__hasComplex) LeafHelper.renderComplex(node, canvas, options)
    else node.__render(canvas, options)
  }

  private isFountain(node: IUI) {
    const obj = this.objectFor(node)
    return obj?.type === 'ink' && obj.data.nib === 'fountain'
  }

  private getTile(key: string, batch: Batch, grid:Grid, preview:boolean) {
    const {factor,left,top,level}=grid
    let start = 0
    let tile = this.cache.get(key)
    if (tile) {
      this.cache.delete(key)
      this.cache.set(key, tile)
      // Document objects are immutable. Identity and order cover edits, undo,
      // import, z-order changes and temporarily hidden eraser targets.
      if ((!tile.preview || preview) && tile.versions.length <= batch.versions.length &&
          tile.versions.every((v, i) => v === batch.versions[i])) {
        start = tile.versions.length
        if (start === batch.versions.length) return tile
      }
    } else {
      if (this.cache.size >= maxTiles) {
        const oldest = this.cache.keys().next().value!
        tile = this.cache.get(oldest)!
        this.cache.delete(oldest)
      } else {
        tile = { surface: Creator.canvas!({width:extent, height:extent, pixelRatio:1}), versions:[], level, preview }
      }
      this.cache.set(key, tile)
    }
    tile.level = level
    tile.preview = preview
    // A newly finished stroke usually only needs to be appended.
    if (!start) {
      tile.surface.resetTransform()
      tile.surface.clear()
    }
    const matrix = { a:factor, b:0, c:0, d:factor, scaleX:factor, scaleY:factor,
      e:pad-batch.x-left*factor, f:pad-batch.y-top*factor }
    const scale = 4
    for (let i = start; i < batch.nodes.length;) {
      if (preview || !this.isFountain(batch.nodes[i])) {
        batch.nodes[i++].__render(tile.surface, { matrix })
        continue
      }
      // Resolve consecutive fountain strokes together, maintaining order
      // around highlighters, PDF crops, text and other native objects.
      let end = i+1
      while (end < batch.nodes.length && this.isFountain(batch.nodes[end])) end++
      const target = this.scratch ??= Creator.canvas!({
        width:extent*scale, height:extent*scale, pixelRatio:1,
      })
      const ctx = target.context as unknown as CanvasRenderingContext2D
      let x = extent, y = extent, right = 0, bottom = 0
      // A newly appended dot or short stroke only needs its own pixels.
      for (let j=i; j<end; j++) {
        const b = batch.nodes[j].__world
        x = Math.min(x, Math.max(0, Math.floor(b.x*factor+matrix.e)-3))
        y = Math.min(y, Math.max(0, Math.floor(b.y*factor+matrix.f)-3))
        right = Math.max(right, Math.min(extent, Math.ceil((b.x+b.width)*factor+matrix.e)+3))
        bottom = Math.max(bottom, Math.min(extent, Math.ceil((b.y+b.height)*factor+matrix.f)+3))
      }
      if (right <= x || bottom <= y) { i = end; continue }
      target.resetTransform()
      ctx.clearRect(x*scale,y*scale,(right-x)*scale,(bottom-y)*scale)
      const scaled = { ...matrix, a:factor*scale, d:factor*scale, scaleX:factor*scale, scaleY:factor*scale,
        e:matrix.e*scale, f:matrix.f*scale }
      for (; i<end; i++) batch.nodes[i].__render(target, {matrix:scaled})
      this.resolve(tile.surface, target, x, y, right-x, bottom-y)
    }
    tile.versions = batch.versions
    return tile
  }

  // Two exact 2:1 passes avoid a single bilinear lookup skipping most
  // samples in 4x mode. Only normal-resolution tiles enter the cache.
  private resolve(tile: ILeaferCanvas, source: ILeaferCanvas,
                  x: number, y: number, w: number, h: number) {
    if (!this.half) {
      this.half = document.createElement('canvas')
      this.half.width = this.half.height = extent*2
    }
    const half = this.half.getContext('2d')!
    half.clearRect(x*2,y*2,w*2,h*2)
    half.drawImage(source.view,x*4,y*4,w*4,h*4,x*2,y*2,w*2,h*2)
    const ctx = tile.context as unknown as CanvasRenderingContext2D
    ctx.save()
    ctx.resetTransform()
    ctx.globalAlpha = 1
    ctx.globalCompositeOperation = 'source-over'
    ctx.imageSmoothingEnabled = true
    ctx.drawImage(this.half,x*2,y*2,w*2,h*2,x,y,w,h)
    ctx.restore()
  }

  private releaseScratch() {
    if (this.scratch) {
      this.scratch.view.width = this.scratch.view.height = 0
      this.scratch.destroy()
      this.scratch = undefined
    }
    if (this.half) {
      this.half.width = this.half.height = 0
      this.half = undefined
    }
  }

  invalidatePaint() {
    // Drop cached paint identities, retaining the allocated tile surfaces.
    this.ids = new WeakMap()
    this.group.forceRender()
  }

  destroy() {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame)
    window.clearTimeout(this.settling)
    this.releaseScratch()
    for (const {surface} of this.cache.values()) {
      surface.view.width = surface.view.height = 0
      surface.destroy()
    }
    this.cache.clear()
  }
}
