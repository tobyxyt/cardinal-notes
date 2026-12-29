import { PathCommandMap, type IUI } from 'leafer-ui'
import type { Point } from './document.js'

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)

// Project the outline once. Test both containment and edge crossings, so even
// a thin line passing straight through the loop counts without an endpoint inside.
function overlaps(node: IUI, loop: Point[], path: Path2D, context: CanvasRenderingContext2D, box: boolean) {
  const { a, b, c, d, e, f } = node.worldTransform
  const project = (x: number, y: number) => ({ x: a*x + c*y + e, y: b*x + d*y + f })
  const radius = node.stroke ? (typeof node.strokeWidth === 'number' ? node.strokeWidth : 1) * Math.max(Math.hypot(a,b), Math.hypot(c,d)) / 2 : 0
  if (radius) context.lineWidth = radius * 2
  const inside = (p: Point) => context.isPointInPath(path,p.x,p.y) ||
    (!!radius && context.isPointInStroke(path,p.x,p.y))
  const outline = new Path2D()
  let last: Point, start: Point

  function segment(end: Point) {
    const from = last
    last = end
    outline.lineTo(end.x, end.y)
    if (inside(end)) return true
    const dx = end.x-from.x, dy = end.y-from.y
    const length = dx*dx + dy*dy
    const near = (p: Point) => {
      const t = length ? Math.max(0, Math.min(1, ((p.x-from.x)*dx + (p.y-from.y)*dy)/length)) : 0
      return Math.hypot(from.x+t*dx-p.x, from.y+t*dy-p.y) <= radius
    }
    let prev = loop[loop.length-1]
    for (const p of loop) {
      const ux = p.x-prev.x, uy = p.y-prev.y
      const det = dx*uy-dy*ux
      if (det) {
        const x = prev.x-from.x, y = prev.y-from.y
        const t = (x*uy-y*ux)/det, u = (x*dy-y*dx)/det
        if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return true
      }
      if (radius && near(p)) return true
      prev = p
    }
    return false
  }
  function begin(p: Point) {
    last = start = p
    outline.moveTo(p.x,p.y)
    return inside(p)
  }

  if (box) {
    const { x, y, width, height } = node.boxBounds
    if (begin(project(x,y)) || segment(project(x+width,y)) || segment(project(x+width,y+height)) ||
        segment(project(x,y+height)) || segment(project(x,y))) return true
  } else {
    const commands = node.getPath(true)
    const { M, L, C, Z } = PathCommandMap
    let i = 0
    const point = () => project(commands[i++], commands[i++])
    while (i < commands.length) {
      const op = commands[i++]
      if (op === M) { if (begin(point())) return true }
      else if (op === L || op === Z) { if (segment(op === Z ? start! : point())) return true }
      else if (op === C) {
        const from = last!, p = point(), q = point(), end = point()
        const length = distance(from,p) + distance(p,q) + distance(q,end)
        const steps = Math.min(4096, Math.max(1, Math.ceil(length / 2)))
        for (let k = 1; k <= steps; k++) {
          const t = k / steps, u = 1 - t
          if (segment({
            x: u**3*from.x + 3*u*u*t*p.x + 3*u*t*t*q.x + t**3*end.x,
            y: u**3*from.y + 3*u*u*t*p.y + 3*u*t*t*q.y + t**3*end.y,
          })) return true
        }
      } else break
    }
  }
  return (box || !!node.fill) && context.isPointInPath(outline,loop[0].x,loop[0].y)
}

export function startLasso(host: HTMLElement, start: Point) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const polygon = document.createElementNS(svg.namespaceURI!, 'polygon')
  svg.setAttribute('class', 'selection-lasso')
  svg.setAttribute('aria-hidden', 'true')
  const loop = [start]
  svg.append(polygon)
  host.append(svg)
  let last = start, points = start.x + ',' + start.y
  let left = start.x, right = left, top = start.y, bottom = top
  const path = new Path2D()
  path.moveTo(left, top)
  return {
    move(p: Point) {
      if (distance(p, last) < 1) return
      last = p
      loop.push(p)
      left = Math.min(left,p.x)
      right = Math.max(right,p.x)
      top = Math.min(top,p.y)
      bottom = Math.max(bottom,p.y)
      path.lineTo(p.x,p.y)
      points += ' ' + p.x + ',' + p.y
      polygon.setAttribute('points',points)
    },
    cancel: () => svg.remove(),
    finish() {
      svg.remove()
      if (loop.length < 3 || Math.hypot(right-left,bottom-top) < 2) return
      path.closePath()
      const context = document.createElement('canvas').getContext('2d')!
      context.lineJoin = 'round'
      function hit(node: IUI, type: string): boolean {
        const { x, y, width, height } = node.getBounds('stroke','world')
        if (x > right || y > bottom || x + width < left || y + height < top) return false
        if (type === 'line') return node.children!.some(child => hit(child as IUI, 'tip'))
        const box = ['text','link','image','pdf-region'].includes(type)
        return overlaps(node,loop,path,context,box)
      }
      return hit
    },
  }
}
