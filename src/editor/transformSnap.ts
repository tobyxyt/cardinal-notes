import type { NoteObject, Point, Transform } from './document.js'
import { shapes, vertices, world, local, type ShapeData, type LineData } from './geometry.js'
import { anchors, snapRadius, type Bounds, type Box, type SnapSettings } from './snapping.js'

export type Guide = { at: Point; angle: number }
export type DrawGuides = (guides: Guide[], hit?: Point) => void
const rad = Math.PI/180
const direction = (from: Point, to: Point) => Math.atan2(to.y-from.y,to.x-from.x)/rad
const add = (a: Point,b: Point) => ({ x:a.x+b.x,y:a.y+b.y })
const distance = (a: Point,b: Point) => Math.hypot(a.x-b.x,a.y-b.y)

// The angle entering a detent and the angle leaving it are deliberately different.
// Measure against the unsnapped pointer so a slow drag can always escape.
function angleLatch(step: number) {
  let held = -1
  let last: { angle: number; time: number } | undefined
  return (angles: number[]) => {
    const time = performance.now()
    const speed = last && time > last.time ? Math.abs(angles[0]-last.angle)/(time-last.time) : 0
    last = { angle:angles[0],time }
    const deltas = angles.map(a => Math.round(a/step)*step-a)
    if (held < 0 || Math.abs(deltas[held]) > 5) {
      held = -1
      let nearest = speed > .6 ? 1 : 3
      deltas.forEach((value,i) => {
        if (Math.abs(value) <= nearest) { nearest = Math.abs(value); held = i }
      })
    }
    return held < 0 ? undefined : { index:held, delta:deltas[held] }
  }
}

export function rotationSnap(o: NoteObject, box: Box, prefs: SnapSettings, show: DrawGuides) {
  const edges = prefs.edge && ['triangle','diamond','parallelogram','trapezoid','square','rectangle'].includes(o.type)
  const d = o.data as ShapeData
  const points = !edges ? [] : ['rectangle','square'].includes(o.type)
    ? [{x:0,y:0},{x:d.width,y:0},{x:d.width,y:d.height},{x:0,y:d.height}]
    : vertices(o.type,d)
  const pivot = { x:box.x+box.width/2, y:box.y+box.height/2 }
  const center = world(o.transform,pivot)
  const base = { ...o.transform, rotation:0 }
  const offsets = points.map((p,i) => direction(world(base,p),world(base,points[(i+1)%points.length])))
  if (prefs.rotation) offsets.push(0)
  const latch = angleLatch(prefs.step)
  return (angle: number) => {
    if (!prefs.enabled || !offsets.length) return angle
    const match = latch(offsets.map(offset => angle+offset))
    if (!match) { show([]); return angle }
    const offset = offsets[match.index]
    const rotation = Math.round((angle+offset)/prefs.step)*prefs.step-offset
    // Derive guides from the final orientation. Numerically tied candidates
    // can latch in different orders even when they produce the same rotation.
    const guides: Guide[] = []
    const transform = { ...o.transform,...center,rotation }
    points.forEach((p,i) => {
      const direction = rotation+offsets[i]
      const aligned = Math.round(direction/prefs.step)*prefs.step
      if (Math.abs(direction-aligned) > 1e-7) return
      guides.push({ at:world(transform,{ x:p.x-pivot.x,y:p.y-pivot.y }), angle:aligned })
    })
    show(guides.length ? guides : [{ at:center,angle:rotation }])
    return rotation
  }
}

// Intersect the two forward rays through the fixed vertices. Parallel rays,
// intersections behind an endpoint and distant intersections cannot form a snap.
function vertexIntersection([a,b]: Point[], angles: number[], step: number, tolerance: number) {
  const [first,second] = angles.map(angle => Math.round(angle/step)*step)
  if (Math.abs(first-angles[0]) > tolerance || Math.abs(second-angles[1]) > tolerance) return
  const ux = Math.cos(first*rad), uy = Math.sin(first*rad)
  const vx = Math.cos(second*rad), vy = Math.sin(second*rad)
  const det = ux*vy-uy*vx
  if (Math.abs(det) < 1e-8) return
  const dx = b.x-a.x, dy = b.y-a.y
  const t = (dx*vy-dy*vx)/det
  const s = (dx*uy-dy*ux)/det
  if (t <= 1e-8 || s <= 1e-8) return
  return {
    point: { x:a.x+t*ux, y:a.y+t*uy },
    guides: [{ at:a,angle:first },{ at:b,angle:second }],
  }
}

export function vertexAngle(origins: Point[], prefs: SnapSettings, show: DrawGuides, radius: number, topBase?: Transform) {
  const latch = angleLatch(prefs.step)
  let paired = false
  return (point: Point) => {
    if (!prefs.enabled || !prefs.edge) return point
    const angles = origins.map(p => direction(p,point))
    if (origins.length === 2) {
      const pair = vertexIntersection(origins,angles,prefs.step,paired ? 5 : 3)
      if (pair && distance(point,pair.point) <= radius*(paired ? 1.5 : 1)) {
        paired = true
        show(pair.guides,pair.point)
        return pair.point
      }
      paired = false
    }
    const match = latch(angles)
    if (!match) return point
    const origin = origins[match.index]
    const length = distance(origin,point)
    const angle = angles[match.index]+match.delta
    if (topBase) {
      // Intersect the direction ray with local y=0 after rotating back.
      const base = local(topBase,origin)
      const theta = (angle-topBase.rotation)*rad
      if (Math.abs(Math.sin(theta)) < 1e-6) return point
      const x = base.x - base.y*topBase.scaleY/topBase.scaleX/Math.tan(theta)
      const hit = world(topBase,{ x,y:0 })
      if (distance(hit,point) > length*.15) return point
      show([{ at:origin,angle }])
      return hit
    }
    show([{ at:origin,angle }])
    return { x:origin.x+length*Math.cos(angle*rad), y:origin.y+length*Math.sin(angle*rad) }
  }
}

const axes = ['x','y'] as const
const axisValues = (b: Box, axis: 'x' | 'y') => {
  const size = axis === 'x' ? b.width : b.height
  return [b[axis],b[axis]+size/2,b[axis]+size]
}
function movable(type: string) {
  return shapes.includes(type) || ['text','image','pdf-region'].includes(type)
}

// All coordinates are in document units. Targets are collected once per drag.
// Lines following this object must not pull the object back to its own start.
export function moveSnap(o: NoteObject, objects: readonly NoteObject[], bounds: Bounds, frame: Bounds,
  prefs: SnapSettings, pointer: string, zoom: number, show: DrawGuides) {
  const initial = frame(o.id)
  if (!prefs.enabled || !movable(o.type) || !initial) return
  // Leafer mutates its layout bounds in place while dragging.
  const box = { ...initial }
  const targets = objects.filter(other => {
    if (other.id === o.id) return false
    if (other.type !== 'line') return movable(other.type)
    const line = other.data as LineData
    return line.startLink?.id !== o.id && line.endLink?.id !== o.id
  })
  const points = (item: NoteObject) => anchors(item,bounds).filter(p => prefs[p.kind])
  const source = prefs.geometry ? points(o) : []
  const candidates = prefs.geometry ? targets.flatMap(points) : []
  const boxes = prefs.align ? targets.flatMap(t => t.type === 'line' ? [] : frame(t.id) ?? []) : []
  const radius = snapRadius(prefs,pointer,zoom)
  return (position: Point) => {
    const delta = { x:position.x-o.transform.x,y:position.y-o.transform.y }
    let best = radius
    let pair: { from: Point; to: Point } | undefined
    for (const p of source) {
      const from = add(p,delta)
      for (const to of candidates) {
        const d = distance(from,to)
        if (d <= best) { best = d; pair = { from,to } }
      }
    }
    if (pair) {
      const { from,to } = pair
      show([],to)
      return { x:position.x+to.x-from.x,y:position.y+to.y-from.y }
    }
    const guides: Guide[] = []
    const result = { ...position }
    for (const axis of axes) {
      const values = axisValues(box,axis).map(v => v+delta[axis])
      let offset = Infinity
      let at = 0
      for (const b of boxes) {
        const target = axisValues(b,axis)
        for (const [i,v] of values.entries()) for (const [j,w] of target.entries()) {
          if ((i === 1) !== (j === 1)) continue
          if (Math.abs(w-v) < Math.abs(offset)) { offset = w-v; at = w }
        }
      }
      if (Math.abs(offset) <= radius) {
        result[axis] += offset
        guides.push({ at: { x:at,y:at }, angle:axis === 'x' ? 90 : 0 })
      } else if (prefs.grid) {
        const diff = Math.round(values[0]/24)*24-values[0]
        if (Math.abs(diff) <= radius) result[axis] += diff
      }
    }
    show(guides)
    return result
  }
}
