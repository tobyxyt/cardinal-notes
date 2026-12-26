import { goodNotesId } from './goodnotes/adapter.js'
import type { DrawingTool, Draft, InkStyle, PointerSample } from './extensions.js'
import type { ObjectData, Point } from './document.js'

export function boxBetween(start: Point, end: Point, square = false) {
  const dx = end.x - start.x
  const dy = end.y - start.y
  const width = square ? Math.max(Math.abs(dx), Math.abs(dy)) : Math.abs(dx)
  const height = square ? width : Math.abs(dy)
  return {
    transform: { x: start.x - (dx < 0 ? width : 0), y: start.y - (dy < 0 ? height : 0) },
    width: Math.max(1, width), height: Math.max(1, height),
  }
}

function shape(type: string): DrawingTool {
  return {
    id: type, cursor: 'crosshair',
    begin(start, ctx) {
      const style: ObjectData = ctx.outline ? { color: ctx.color, strokeWidth: ctx.brushSize } : { color: ctx.color }
      const draft = (end: PointerSample): Draft => {
        const { transform, width, height } = boxBetween(start, end, end.shiftKey)
        return { type, transform, data: { width, height, ...style } }
      }
      return {
        move: samples => ctx.preview(draft(samples[samples.length - 1])),
        end: end => {
          if (Math.hypot(end.x - start.x, end.y - start.y) >= 3) ctx.add(draft(end))
          else ctx.add({ type, transform: start, data: { width: 110, height: 75, ...style } })
        },
      }
    },
  }
}

function ink(mode: InkStyle['mode']): DrawingTool {
  return {
    id: mode, cursor: 'crosshair',
    begin(start, ctx) {
      const algorithm = ctx.inkAlgorithm
      const style: InkStyle = {
        brush: ctx.brush, mode, color: ctx.color, size: mode === 'pen' ? ctx.brushSize : ctx.brushSize * 4,
        opacity: mode === 'pen' ? 1 : 0.32,
      }
      if (algorithm.id === goodNotesId) {
        style.zoom = ctx.zoom ?? 1
        style.nib = ctx.nib ?? 'fountain'
        if (mode === 'highlighter') style.opacity = 0.45
        const local = (p: PointerSample) => ({...p, x:p.x-start.x, y:p.y-start.y})
        const points = [local(start)]
        const live = ctx.liveInk?.(style)
        // Diagnostic observers also receive all builds. Normal drawing only
        // converts to a retained Leafer object once, on release.
        function preview(batch: PointerSample[]) {
          if (live) {
            live.append(batch)
            algorithm.observePreview?.(points,style)
          }
          else ctx.preview({type:'ink', transform:start, data:{...algorithm.build(points,style,false),
            color:style.color, opacity:style.opacity, algorithm:algorithm.id}})
        }
        preview(points)
        return {
          move(batch) {
            const next = batch.map(local)
            points.push(...next)
            preview(next)
          },
          end(up) {
            points.push(local(up))
            ctx.add({type:'ink',transform:start,data:{...algorithm.build(points,style,true),
              color:style.color,opacity:style.opacity,algorithm:algorithm.id}})
          }
        }
      }
      const samples: PointerSample[] = []
      const append = (sample: PointerSample) => {
        const local = { ...sample, x: sample.x - start.x, y: sample.y - start.y }
        const previous = samples.at(-1)
        if (!previous || local.x !== previous.x || local.y !== previous.y || local.pressure !== previous.pressure) samples.push(local)
      }
      let preview: Draft | null = null
      const draft = (complete: boolean): Draft | null => {
        const geometry = algorithm.build(samples, style, complete)
        return geometry.path
          ? { type: 'ink', transform: start, data: { ...geometry, color: style.color, opacity: style.opacity, algorithm: algorithm.id } }
          : null
      }
      append(start)
      preview = draft(false)
      ctx.preview(preview)
      return {
        move: batch => {
          batch.forEach(append)
          preview = draft(false)
          ctx.preview(preview)
        },
        end: end => {
          const count = samples.length
          const last = samples[count - 1], previous = samples[count - 2]
          const dx = end.x - start.x - last.x, dy = end.y - start.y - last.y
          // Keep the final aligned flick but reject stray zero-pressure hooks.
          const step = previous && Math.hypot(last.x - previous.x, last.y - previous.y)
          const gap = Math.hypot(dx, dy)
          if (end.pointerType !== 'pen' || end.pressure > 0 || !previous ||
              (gap > 0.6 && gap <= Math.max(style.size, step * 2.5) &&
               dx * (last.x - previous.x) + dy * (last.y - previous.y) > 0.65 * gap * step)) {
            append({ ...end, pressure: end.pressure || last.pressure })
          }
          const object = algorithm.stablePreview && count === samples.length ? preview : draft(true)
          if (object) ctx.add(object)
        },
      }
    },
  }
}

const eraser: DrawingTool = {
  id: 'eraser', cursor: 'cell',
  begin(start, ctx) {
    let previous: Point = start
    const eraseAt = (point: Point) => {
      const id = ctx.hit(point)
      if (id) ctx.erase(id)
    }
    const eraseTo = (point: Point) => {
      const steps = Math.min(256, Math.ceil(Math.hypot(point.x - previous.x, point.y - previous.y) / 3))
      for (let step = 1; step <= steps; step++) {
        const t = step / steps
        eraseAt({ x: previous.x + (point.x - previous.x) * t, y: previous.y + (point.y - previous.y) * t })
      }
      previous = point
    }
    eraseAt(start)
    return { move: samples => samples.forEach(eraseTo), end: eraseTo }
  },
}

const text: DrawingTool = {
  id: 'text', cursor: 'text',
  begin(start, ctx) {
    return {
      move() {},
      end: () => ctx.add({ type: 'text', transform: start, data: { text: '双击编辑文字', color: ctx.color, fontSize: ctx.brushSize } }),
    }
  },
}

export const builtInTools = [ink('pen'), ink('highlighter'), eraser, shape('rectangle'), shape('ellipse'), text]
