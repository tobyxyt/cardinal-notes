import type { NoteObject, Point } from './document.js'
import { linePoints, local, shapes, vertices, world, type LineData, type Link, type ShapeData } from './geometry.js'
import type { Viewport } from './input.js'

export const snapDefaults = {
  enabled: true, connected: false, vertex: true, center: true, middle: true,
  grid: false, angle: true, distance: 8, rotation: true, edge: true, step: 45,
  align: true, geometry: true, display: 'always' as 'always' | 'near' | 'hidden',
}
export type SnapSettings = typeof snapDefaults
const storageKey = 'cardinal:snapping'
export function readSnapping(): SnapSettings {
  try {
    const saved = { ...snapDefaults,...JSON.parse(localStorage.getItem(storageKey) ?? '{}') }
    if (Object.entries(snapDefaults).every(([key,v]) => typeof saved[key] === typeof v)
      && ['always','near','hidden'].includes(saved.display) && [15,30,45,90].includes(saved.step)
      && saved.distance >= 4 && saved.distance <= 16) return saved
  } catch { /* Storage is optional for preferences. */ }
  return { ...snapDefaults }
}
export function saveSnapping(settings: SnapSettings) {
  try { localStorage.setItem(storageKey, JSON.stringify(settings)) } catch { /* Session only */ }
}

type Kind = 'vertex' | 'middle' | 'center'
export type Anchor = Point & Link & { kind: Kind }
export type Box = Point & { width: number; height: number }
export type Bounds = (id: string) => Box | undefined
const distance = (a: Point, b: Point) => Math.hypot(a.x-b.x, a.y-b.y)
const middle = (a: Point, b: Point) => ({ x: (a.x+b.x)/2, y: (a.y+b.y)/2 })

// Rectangular objects share one outline for ports and rotation guides.
// True polygons supply their own vertices. Ellipses only expose the four extrema.
export function snapOutline(o: NoteObject, box?: Box) {
  const d = o.data as ShapeData
  if (['triangle','diamond','parallelogram','trapezoid'].includes(o.type)) return vertices(o.type,d)
  const frame = shapes.includes(o.type) ? { x: 0, y: 0, width: d.width, height: d.height } : box
  if (!frame) return []
  const { x, y, width: w, height: h } = frame
  return [{ x,y }, { x:x+w,y }, { x:x+w,y:y+h }, { x,y:y+h }]
}

export function anchors(o: NoteObject, bounds: Bounds) {
  const { type, transform, id } = o
  const result: Anchor[] = []
  function add(p: Point, kind: Kind, index = 0) {
    result.push({ ...world(transform, p), id, kind, key: kind + index })
  }
  if (type === 'line') {
    const line = linePoints(o.data as LineData)
    add(line.start, 'vertex')
    add(line.end, 'vertex', 1)
    add(line.mid, 'middle')
  } else {
    const round = type === 'circle' || type === 'ellipse'
    const points = snapOutline(o, bounds(id))
    // Polygon area centroid, including asymmetric trapezoids.
    let area = 0, cx = 0, cy = 0
    points.forEach((p,i) => {
      const q = points[(i+1)%points.length]
      if (!round) add(p, 'vertex', i)
      add(middle(p,q), 'middle', i)
      const cross = p.x*q.y-q.x*p.y
      area += cross
      cx += (p.x+q.x)*cross
      cy += (p.y+q.y)*cross
    })
    if (area) add({ x: cx/(3*area), y: cy/(3*area) }, 'center')
  }
  return result
}

export const snapRadius = (prefs: SnapSettings, pointer: string, zoom: number) =>
  prefs.distance*(pointer === 'touch' ? 2 : pointer === 'pen' ? 1.25 : 1)/zoom

export type SnapResult = { point: Point; link: Link | null; anchor?: Anchor }
export type Snap = (p: Point, origin?: Point) => SnapResult

// Exclude the dragged object and any lines that follow it, including chains.
export function snapTargets(objects: readonly NoteObject[], exclude: string) {
  if (!exclude) return objects.filter(o => o.type !== 'ink')
  const excluded = new Set([exclude])
  const children = new Map<string,string[]>()
  for (const o of objects) if (o.type === 'line') {
    const d = o.data as LineData
    for (const ref of [d.startLink, d.endLink]) if (ref) {
      const ids = children.get(ref.id) ?? []
      ids.push(o.id)
      children.set(ref.id, ids)
    }
  }
  for (const id of excluded) for (const child of children.get(id) ?? []) excluded.add(child)
  return objects.filter(o => o.type !== 'ink' && !excluded.has(o.id))
}

export function snapGesture(objects: readonly NoteObject[], bounds: Bounds, prefs: SnapSettings,
  view: Viewport, pointer: string, exclude: string, show: (points: Point[], hit?: Point, direction?: number) => void): Snap {
  if (!prefs.enabled) return point => ({ point, link: null })
  const candidates = snapTargets(objects, exclude).flatMap(o => anchors(o, bounds)).filter(a => prefs[a.kind])
  const radius = snapRadius(prefs,pointer,view.zoom)
  let held: Anchor | undefined
  return (p, origin) => {
    let nearest: Anchor | undefined
    let best = radius*2.5
    for (const a of candidates) {
      const d = distance(p,a)
      if (d <= best) { nearest = a; best = d }
    }
    if (!held || distance(held,p) > radius*1.5) held = best <= radius ? nearest : undefined
    const target = held ?? nearest
    const markers = target ? candidates.filter(a => a.id === target.id) : []
    if (held) {
      const { x,y,id,key } = held
      show(markers, held)
      return { point: { x,y }, anchor:held, link: prefs.connected ? { id,key } : null }
    }
    let point = p
    let direction: number | undefined
    if (prefs.grid) {
      const grid = { x: Math.round(p.x/24)*24, y: Math.round(p.y/24)*24 }
      if (distance(p,grid) <= radius) point = grid
    }
    if (origin && prefs.angle && point === p) {
      const angle = Math.atan2(p.y-origin.y, p.x-origin.x)
      const step = Math.PI* prefs.step/180
      const snapped = Math.round(angle/step)*step
      if (Math.abs(angle-snapped) < Math.PI/60) {
        direction = snapped*180/Math.PI
        const length = distance(origin,p)
        point = { x: origin.x+length*Math.cos(snapped), y: origin.y+length*Math.sin(snapped) }
      }
    }
    show(markers, point === p ? undefined : point, direction)
    return { point, link: null }
  }
}

export function linked(o: NoteObject) {
  return o.type === 'line' && !!(o.data.startLink || o.data.endLink)
}

// Resolve parents before children, independent of z-order. Missing targets and
// cycles release their endpoint at the last known position.
export function resolveLinks(objects: readonly NoteObject[], bounds: Bounds) {
  const byId = new Map(objects.map(o => [o.id,o]))
  const resolved = new Map<string,NoteObject>()
  const pending = new Set<string>()
  function visit(o: NoteObject): NoteObject {
    if (!linked(o)) return o
    const cached = resolved.get(o.id)
    if (cached) return cached
    pending.add(o.id)
    const d = o.data as LineData
    function target(ref?: Link | null) {
      if (!ref || pending.has(ref.id)) return
      const parent = byId.get(ref.id)
      return parent && anchors(visit(parent), bounds).find(a => a.key === ref.key)
    }
    const a = target(d.startLink), b = target(d.endLink)
    const t = o.transform
    const end = world(t, { x: d.dx, y: d.dy })
    let next = o
    if (d.startLink && (!a || distance(t,a) > 1e-8) || d.endLink && (!b || distance(end,b) > 1e-8)) {
      const transform = a ? { ...t, x:a.x, y:a.y } : t
      const delta = local(transform,b ?? end)
      next = { ...o, transform, data: { ...d, dx:delta.x, dy:delta.y,
        startLink: a ? d.startLink! : null, endLink: b ? d.endLink! : null } }
    }
    pending.delete(o.id)
    resolved.set(o.id,next)
    return next
  }
  for (const o of objects) if (linked(o)) visit(o)
  return resolved
}
