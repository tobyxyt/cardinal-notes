import { Creator, LeafBoundsHelper, LeafHelper } from 'leafer-ui'
import type { IBranch, IUI, ILeaferCanvas, IRenderOptions } from 'leafer-ui'
import type { NoteObject } from './document.js'

// Physical pixels. The gutter supplies bilinear samples across tile boundaries.
const size = 512, pad = 2, extent = size + 2 * pad
const maxTiles = 64
type Tile = { surface: ILeaferCanvas; versions: number[] }
type Batch = { x: number; y: number; nodes: IUI[]; versions: number[] }

export class InkTiles {
  private cache = new Map<string, Tile>()
  private ids = new WeakMap<NoteObject, number>()
  private next = 0
  private resolution = 0
  private timer?: number
  private frame?: number
  private zoom = 0
  private offsetX = 0
  private offsetY = 0

  constructor(group: IBranch, private objectFor: (node: IUI) => NoteObject | undefined,
              private editing: () => boolean, private transparentBase: boolean) {
    const original = group.__renderBranch!.bind(group)
    group.__renderBranch = (canvas, options) => {
      // Only intercept the screen pass. Keep hit tests, exports and live transforms native.
      if (group.children.length < 16 || options.matrix || options.exporting || options.snapshot || options.shape || options.cellList ||
          options.dimOpacity || options.ignoreOpacity || group.__hasMask || this.editing()) {
        return original(canvas, options)
      }
      const { a: zoom, e: tx, f: ty } = group.__world
      const ratio = canvas.pixelRatio
      const scale = zoom * ratio
      if (!this.resolution || scale / this.resolution > 2 || scale / this.resolution < 0.5) {
        this.reset(scale, tx * ratio, ty * ratio)
      }
      if (scale !== this.zoom) {
        this.zoom = scale
        this.cancelRefresh()
        if (scale !== this.resolution) {
          this.timer = window.setTimeout(() => {
            // A single busy frame can outlast the timer. Allow queued viewport
            // changes to reach Leafer before committing a new resolution.
            this.frame = requestAnimationFrame(() => {
              this.frame = requestAnimationFrame(() => {
                const { e, f } = group.__world
                this.reset(scale, e * ratio, f * ratio)
                group.forceRender()
              })
            })
          }, 180)
        }
      }

      const factor = this.resolution / zoom
      // Rasterize on the device pixel grid at rest, including fractional anchors.
      const left = tx - this.offsetX / factor, top = ty - this.offsetY / factor
      const bounds = options.bounds ?? canvas.bounds
      const col = (x: number) => Math.floor((x - left) * factor / size)
      const row = (y: number) => Math.floor((y - top) * factor / size)
      const minX = col(bounds.x), minY = row(bounds.y)
      const maxX = col(bounds.x + bounds.width), maxY = row(bounds.y + bounds.height)
      const margin = (pad + 1) / factor
      const batches = new Map<string, Batch>()
      let layer = 0, used = 0
      // Card paper lives behind a transparent canvas. In its first ink run,
      // source-over and multiply can share the same tile in document order.
      // Above other objects, only consecutive multiply strokes can be grouped.
      let multiply = false
      const flush = () => {
        if (!batches.size) return
        const ctx = canvas.context as unknown as CanvasRenderingContext2D
        ctx.save()
        ctx.resetTransform()
        ctx.globalAlpha = 1
        ctx.globalCompositeOperation = multiply ? 'multiply' : 'source-over'
        const step = ratio / factor
        for (const [key, batch] of batches) {
          const tile = this.getTile(key, batch, factor, left, top)
          const x = left * ratio + batch.x * step, y = top * ratio + batch.y * step
          const w = size * step
          // Shared integer clip edges avoid translucent seams at fractional zoom.
          ctx.save()
          ctx.beginPath()
          ctx.rect(Math.round(x), Math.round(y), Math.round(x+w)-Math.round(x), Math.round(y+w)-Math.round(y))
          ctx.clip()
          ctx.drawImage(tile.surface.view, x-pad*step, y-pad*step, extent*step, extent*step)
          ctx.restore()
        }
        ctx.restore()
        used += batches.size
        batches.clear()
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
        const marker = node.blendMode === 'multiply' && obj?.data.nib === 'highlighter'
        const supported = marker || node.blendMode === 'normal' || node.blendMode === 'pass-through'
        if (!obj || (!base && obj.type !== 'ink') || !supported || node.__hasComplex || used >= maxTiles) {
          flush()
          layer++
          this.native(node, canvas, options)
          continue
        }
        if (!node.__worldOpacity) continue
        const composite = marker && !base
        if (multiply !== composite) {
          if (batches.size) {
            flush()
            layer++
          }
          multiply = composite
        }
        // Include all ink in a touched tile, even outside the dirty rectangle.
        const b = node.__world
        const x0 = Math.max(minX, col(b.x-margin)), x1 = Math.min(maxX, col(b.x+b.width+margin))
        const y0 = Math.max(minY, row(b.y-margin)), y1 = Math.min(maxY, row(b.y+b.height+margin))
        if (x1 < x0 || y1 < y0) continue
        let version = this.ids.get(obj)
        if (!version) this.ids.set(obj, version = ++this.next)
        for (let i=x0; i<=x1; i++) for (let j=y0; j<=y1; j++) {
          const key = layer + '/' + i + '/' + j
          let batch = batches.get(key)
          if (!batch) {
            batch = { x:i*size, y:j*size, nodes:[], versions:[] }
            batches.set(key, batch)
          }
          batch.nodes.push(node)
          batch.versions.push(version)
        }
      }
      flush()
    }
  }

  private native(node: IUI, canvas: ILeaferCanvas, options: IRenderOptions) {
    if (LeafBoundsHelper.excludeRenderBounds(node, options)) return
    if (node.__hasComplex) LeafHelper.renderComplex(node, canvas, options)
    else node.__render(canvas, options)
  }

  private getTile(key: string, batch: Batch, factor: number, left: number, top: number) {
    let start = 0
    let tile = this.cache.get(key)
    if (tile) {
      this.cache.delete(key)
      this.cache.set(key, tile)
      // Document objects are immutable. Identity and order cover edits, undo,
      // import, z-order changes and temporarily hidden eraser targets.
      if (tile.versions.length <= batch.versions.length &&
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
        tile = { surface: Creator.canvas!({width:extent, height:extent, pixelRatio:1}), versions:[] }
      }
      this.cache.set(key, tile)
    }
    // A newly finished stroke usually only needs to be appended.
    if (!start) {
      tile.surface.resetTransform()
      tile.surface.clear()
    }
    const matrix = { a:factor, b:0, c:0, d:factor, scaleX:factor, scaleY:factor,
      e:pad-batch.x-left*factor, f:pad-batch.y-top*factor }
    for (let i = start; i < batch.nodes.length; i++) batch.nodes[i].__render(tile.surface, { matrix })
    tile.versions = batch.versions
    return tile
  }

  private reset(scale: number, x: number, y: number) {
    this.offsetX = x - Math.round(x)
    this.offsetY = y - Math.round(y)
    this.resolution = scale
    for (const tile of this.cache.values()) tile.versions = []
  }

  private cancelRefresh() {
    window.clearTimeout(this.timer)
    if (this.frame !== undefined) cancelAnimationFrame(this.frame)
  }

  destroy() {
    this.cancelRefresh()
    for (const {surface} of this.cache.values()) {
      surface.view.width = surface.view.height = 0
      surface.destroy()
    }
    this.cache.clear()
  }
}
