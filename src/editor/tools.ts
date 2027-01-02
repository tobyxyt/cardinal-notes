import { distance, holdMs, isScrub, straighten } from './ink/gestures.js'
import { shapes, equalSides, limitRadius, type ShapeData } from './geometry.js'
import type { DrawingTool, Draft, InkStyle, PointerSample } from './extensions.js'
import type { Point } from './document.js'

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
      const from = type === 'line' && ctx.snap ? ctx.snap(start) : undefined
      const draft = (end: PointerSample): Draft => {
        const style = { color: ctx.color, ...ctx.shapeStyle, strokeWidth: ctx.brushSize }
        if (type === 'line') {
          const origin = from?.point ?? start
          const to = ctx.snap?.(end, origin)
          const point = to?.point ?? end
          const dx = point.x - origin.x, dy = point.y - origin.y
          return { type, transform: origin, data: { ...style, dx, dy, bendX: 0, bendY: 0,
            startLink: from?.link ?? null, endLink: to?.link ?? null } }
        }
        const { transform, width, height } = boxBetween(start, end, equalSides(type) || end.shiftKey)
        const data: ShapeData = { ...style, width, height }
        if (data.radius) data.radius = Math.min(data.radius, limitRadius(type, data))
        return { type, transform, data }
      }
      return {
        move: samples => ctx.preview(draft(samples[samples.length - 1])),
        end: end => {
          if (Math.hypot(end.x - start.x, end.y - start.y) * (ctx.zoom ?? 1) < 4) return
          const next = draft(end)
          if (type !== 'line' || next.data.dx || next.data.dy) ctx.add(next)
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
        mode, color: ctx.color, size: mode === 'pen' ? ctx.brushSize : ctx.brushSize * 4,
        opacity: mode === 'pen' ? 1 : 0.45,
      }
      style.zoom = ctx.zoom ?? 1
      style.nib = ctx.nib ?? 'fountain'
      const local = (p: PointerSample) => ({...p, x:p.x-start.x, y:p.y-start.y})
      const points = [local(start)]
      let live = ctx.liveInk?.(style)
      const zoom = style.zoom
      let anchor = points[0]
      let timer: ReturnType<typeof setTimeout> | undefined
      let straight: PointerSample[] | undefined
      function replay(samples: PointerSample[]) {
        live = ctx.liveInk?.(style)
        if (live) live.append(samples)
        else ctx.preview({type:'ink',transform:start,data:{...algorithm.build(samples,style,false),
          color:style.color,opacity:style.opacity,algorithm:algorithm.id}})
      }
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
          if (next.some(p => distance(p, anchor) * zoom > 4)) {
            anchor = points.at(-1)!
            clearTimeout(timer)
            timer = setTimeout(() => {
              straight = straighten(points, zoom)
              if (straight) replay(straight)
            }, holdMs)
            if (straight) {
              straight = undefined
              replay(points)
              return
            }
          }
          if (!straight) preview(next)
        },
        cancel() { clearTimeout(timer) },
        end(up) {
          clearTimeout(timer)
          const last = local(up)
          if (straight && !up.interrupted && distance(last, anchor)*zoom <= 6) {
            const tip = straight.at(-1)!
            for (let i = straight.length; i < points.length; i++)
              straight.push({ ...points[i], x: tip.x, y: tip.y })
            straight.push({ ...last, x: tip.x, y: tip.y })
          } else {
            straight = undefined
            points.push(last)
            if (!up.interrupted && mode === 'pen' && ctx.scrub && isScrub(points, zoom)) {
              const ids = ctx.scrub(points.map(p => ({ ...p, x:p.x+start.x, y:p.y+start.y })))
              if (ids.length) {
                ids.forEach(ctx.erase)
                return
              }
            }
          }
          ctx.add({type:'ink',transform:start,data:{...algorithm.build(straight ?? points,style,true),
            color:style.color,opacity:style.opacity,algorithm:algorithm.id}})
        }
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

// The text tool opens a native input synchronously on tap.
const text: DrawingTool = { id: 'text', cursor: 'text', begin() {} }
export const builtInTools = [ink('pen'), ink('highlighter'), eraser, ...[...shapes, 'line'].map(shape), text]
