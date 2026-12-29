import type { NoteObject, Point, Transform } from './document.js'
import { world, local } from './geometry.js'
import { anchors, snapOutline, snapTargets, snapRadius, type Bounds, type Box, type SnapSettings } from './snapping.js'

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
  const edges = prefs.edge && !['line','circle','ellipse'].includes(o.type)
  const points = edges ? snapOutline(o,box) : []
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

// All coordinates are in document units. Targets are collected once per drag.
// Lines following this object must not pull the object back to its own start.
export function moveSnap(o: NoteObject, objects: readonly NoteObject[], bounds: Bounds, frame: Bounds,
  prefs: SnapSettings, pointer: string, zoom: number, show: DrawGuides) {
  const initial = frame(o.id)
  if (!prefs.enabled || !initial) return
  // Leafer mutates its layout bounds in place while dragging.
  const box = { ...initial }
  const targets = snapTargets(objects, o.id)
  const points = (item: NoteObject) => anchors(item,bounds).filter(p => prefs[p.kind])
  const source = prefs.geometry ? points(o) : []
  const candidates = prefs.geometry ? targets.flatMap(points) : []
  const boxes = prefs.align ? targets.flatMap(t => frame(t.id) ?? []) : []
  const targetsByAxis = axes.map(axis => ({
    axis, initial: axisValues(box,axis), targets: boxes.map(b => axisValues(b,axis)),
  }))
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
    for (const { axis, initial, targets } of targetsByAxis) {
      const values = initial.map(v => v+delta[axis])
      let offset = Infinity
      let at = 0
      for (const target of targets) {
        for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
          if ((i === 1) !== (j === 1)) continue
          const diff = target[j] - values[i]
          if (Math.abs(diff) < Math.abs(offset)) { offset = diff; at = target[j] }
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

// Compare lengths in document units, along the object's own axes. Both input
// paths supply absolute scales so the fixed corner never drifts as snaps change.
export function resizeSnap(o: NoteObject, objects: readonly NoteObject[], bounds: Bounds,
  radius: number, show: DrawGuides) {
  const box = { ...bounds(o.id)! }
  const base = o.transform
  const targets = snapTargets(objects,o.id).flatMap(item => {
    const b = bounds(item.id)
    if (!b) return []
    const t = item.transform
    return [{
      width: Math.abs(b.width*t.scaleX), height: Math.abs(b.height*t.scaleY),
      parallel: Math.abs(Math.sin((base.rotation-t.rotation)*rad)) < 1e-7,
      corners: [world(t,b), world(t,{ x:b.x+b.width,y:b.y+b.height })],
    }]
  })
  return (origin: Point, scaleX: number, scaleY: number, locked: boolean) => {
    const pivot = world(base,origin)
    const result = { scaleX,scaleY }
    const guides: Guide[] = []
    let closest = Infinity
    for (const axis of axes) {
      const horizontal = axis === 'x'
      const key = horizontal ? 'scaleX' : 'scaleY'
      const size = horizontal ? 'width' : 'height'
      const length = box[size]
      const span = (box[axis]+length/2-origin[axis])*2
      if (!length || Math.abs(span) < 1e-6) continue
      const angle = base.rotation + (horizontal ? 0 : 90)
      const dx = Math.cos(angle*rad), dy = Math.sin(angle*rad)
      const raw = span*(horizontal ? scaleX : scaleY)
      let best = Infinity, hit = 0
      const consider = (value: number) => {
        const diff = Math.abs(value-raw)
        if (value*raw > 0 && diff <= radius && diff < best && Math.abs(value/span/base[key]) >= .02) {
          best = diff
          hit = value
        }
      }
      for (const target of targets) {
        consider(Math.sign(raw)*target[size])
        if (target.parallel) for (const p of target.corners) consider((p.x-pivot.x)*dx+(p.y-pivot.y)*dy)
      }
      if (!Number.isFinite(best)) continue
      if (locked) {
        // A small change on a narrow side can move the other side a long way.
        const ratio = hit/span/base[key]
        const error = Math.max(Math.abs((base.scaleX*ratio-scaleX)*box.width),
          Math.abs((base.scaleY*ratio-scaleY)*box.height))
        if (error > radius || error >= closest) continue
        closest = error
        guides.length = 0
        result.scaleX = base.scaleX*ratio
        result.scaleY = base.scaleY*ratio
      } else result[key] = hit/span
      guides.push({ at:{ x:pivot.x+dx*hit,y:pivot.y+dy*hit },angle:angle+90 })
    }
    show(guides)
    return result
  }
}
