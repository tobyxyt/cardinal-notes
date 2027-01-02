import { paperColor } from './appearance.js'
import { Ellipse, Group, Path, Rect } from 'leafer-ui'
import { number, positive, record, type Transform, type NoteObject, type ObjectData, type Point } from './document.js'
import type { ObjectDefinition } from './extensions.js'
import { clamp } from './paper.js'

export const shapes = ['rectangle', 'square', 'ellipse', 'circle', 'triangle', 'diamond', 'parallelogram', 'trapezoid']
export const equalSides = (type: string) => type === 'circle' || type === 'square'
export const lockAspect = (type: string) => equalSides(type) || type === 'triangle'
export const rounded = (type: string) => ['rectangle', 'square', 'triangle', 'diamond'].includes(type)
export const adjustable = (type: string) => type === 'parallelogram'
export const isGeometry = (type: string) => type === 'line' || shapes.includes(type)
export const ends = ['none', 'open', 'arrow', 'dot']
export const patterns = ['solid', 'dashed', 'dotted']
export type Paint = {
  color: string; strokeWidth?: number; strokeColor?: string; fill?: boolean; outline?: boolean
  fillAlpha?: number; strokeAlpha?: number; radius?: number; inset?: number
}
// Fractions of the local box keep all vertices editable after a resize.
export type ShapeData = Paint & { width: number; height: number; vertices?: { x: number; y: number }[] }
export type Link = { id: string; key: string }
function validLink(value: unknown) {
  return value == null || record(value) && typeof value.id === 'string' && typeof value.key === 'string'
}
export type LineData = Paint & {
  startLink?: Link | null; endLink?: Link | null
  dx: number; dy: number; bendX: number; bendY: number; pattern?: string; start?: string; end?: string
}
export const hasFill = (d: Paint) => d.fill ?? !d.strokeWidth
export const hasStroke = (d: Paint) => d.outline ?? !!d.strokeWidth
const color = (v: unknown) => typeof v === 'string' && /^#[\da-f]{6}$/i.test(v)
const fraction = (v: unknown) => v === undefined || number(v) && v >= 0 && v <= 1
function validPaint(d: ObjectData) {
  return color(d.color) && (d.strokeColor === undefined || color(d.strokeColor)) &&
    (d.strokeWidth === undefined || positive(d.strokeWidth)) && fraction(d.strokeAlpha) && fraction(d.fillAlpha)
}
function withAlpha(hex: string, alpha = 1) {
  return hex + Math.round(255 * alpha).toString(16).padStart(2, '0')
}
export function inset(type: string, d: Paint) {
  return type === 'triangle' ? clamp(d.inset ?? .5, .05, .95) : clamp(d.inset ?? .2, .02, .46)
}
export function vertices(type: string, d: ShapeData) {
  if (d.vertices) return d.vertices.map(p => ({ x: p.x*d.width, y: p.y*d.height }))
  const { width: w, height: h } = d
  const x = inset(type, d) * w
  const points = type === 'triangle' ? [[x, 0], [0, h], [w, h]]
    : type === 'diamond' ? [[w/2, 0], [w, h/2], [w/2, h], [0, h/2]]
    : [[x, 0], [type === 'trapezoid' ? w-x : w, 0], [type === 'trapezoid' ? w : w-x, h], [0, h]]
  return points.map(([x, y]) => ({ x, y }))
}
export function world(t: Transform, p: Point): Point {
  const a = t.rotation*Math.PI/180
  const x = t.scaleX*p.x, y = t.scaleY*p.y
  return { x: t.x + x*Math.cos(a)-y*Math.sin(a), y: t.y + x*Math.sin(a)+y*Math.cos(a) }
}

export function local(t: Transform, p: Point): Point {
  const a = t.rotation*Math.PI/180
  const x = p.x-t.x, y = p.y-t.y
  return { x: (x*Math.cos(a)+y*Math.sin(a))/t.scaleX, y: (y*Math.cos(a)-x*Math.sin(a))/t.scaleY }
}

function validVertices(type: string, points: unknown) {
  if (points === undefined) return true
  if (!Array.isArray(points) || !points.every(p => record(p) && number(p.x) && number(p.y) &&
      p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1)) return false
  const [a,b,c,d] = points
  if (type === 'triangle' && points.length === 3)
    return Math.abs((b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x)) > 1e-8
  return type === 'trapezoid' && points.length === 4 && a.x < b.x && d.x < c.x &&
    a.y === 0 && b.y === 0 && c.y === 1 && d.y === 1
}

// Rebase the local box without moving the untouched vertices, including after rotation.
export function reshape(object: NoteObject, points: Point[]): NoteObject {
  const xs = points.map(p => p.x), ys = points.map(p => p.y)
  const x = Math.min(...xs), y = Math.min(...ys)
  const width = Math.max(...xs)-x, height = Math.max(...ys)-y
  const vertices = points.map(p => ({ x: (p.x-x)/width, y: (p.y-y)/height }))
  if (!validVertices(object.type, vertices) || width < .01 || height < .01) return object
  const data: ShapeData = { ...object.data as ShapeData, width, height, vertices }
  if (data.radius) data.radius = Math.min(data.radius, limitRadius(object.type, data))
  return { ...object, data, transform: { ...object.transform, ...world(object.transform, { x, y }) } }
}

export function triangleAngles(data: ShapeData) {
  return corners('triangle', data).map(c => c.angle*180/Math.PI)
}

// Keep BC fixed. Construct A on its original side using the sine rule.
export function setAngles(object: NoteObject, [a,b,c]: number[]) {
  const [top,left,right] = vertices('triangle', object.data as ShapeData)
  const dx = right.x-left.x, dy = right.y-left.y
  const side = Math.sign(dx*(top.y-left.y)-dy*(top.x-left.x))
  const rad = Math.PI/180
  const length = Math.sin(c*rad)/Math.sin(a*rad)
  const u = length*Math.cos(b*rad), v = side*length*Math.sin(b*rad)
  return reshape(object, [{ x: left.x+u*dx-v*dy, y: left.y+u*dy+v*dx }, left, right])
}

const xy = (p: Point) => p.x + ' ' + p.y
// The distance from a vertex to the tangent point is r / tan(angle/2).
// Limit each corner to half of either adjacent edge to avoid self-intersection.
function corners(type: string, d: ShapeData) {
  const points = vertices(type, d)
  return points.map((p, i) => {
    const unit = (q: Point) => {
      const length = Math.hypot(q.x-p.x, q.y-p.y)
      return { x: (q.x-p.x)/length, y: (q.y-p.y)/length, length }
    }
    const a = unit(points[(i+points.length-1)%points.length]), b = unit(points[(i+1)%points.length])
    const angle = Math.atan2(Math.abs(a.x*b.y-a.y*b.x), a.x*b.x+a.y*b.y)
    const offset = 1 / Math.tan(angle/2)
    return { p, a, b, offset, max: Math.min(a.length, b.length) / (2*offset), angle }
  })
}
export function limitRadius(type: string, d: ShapeData) {
  return type === 'triangle' || type === 'diamond' ? Math.min(...corners(type,d).map(c => c.max))
    : Math.min(d.width, d.height)/2
}
function polygon(type: string, d: ShapeData, r: number) {
  if (!r) return 'M ' + vertices(type, d).map(xy).join(' L ') + ' Z'
  return corners(type, d).map(({ p, a, b, offset, angle }, i) => {
    const dist = offset*r
    const handle = r * 4/3 * Math.tan((Math.PI-angle)/4)
    const along = (u: Point, t: number) => xy({ x: p.x+u.x*t, y: p.y+u.y*t })
    return (i ? ' L ' : 'M ') + along(a, dist) + ' C ' + along(a, dist-handle) + ' ' + along(b, dist-handle) + ' ' + along(b, dist)
  }).join('') + ' Z'
}

function shape(type: string): ObjectDefinition<ShapeData> {
  const attrs = (d: ShapeData) => {
    const radius = rounded(type) ? Math.min(d.radius ?? 0, limitRadius(type, d)) : 0
    const paint = {
      fill: hasFill(d) ? withAlpha(d.color, d.fillAlpha) : undefined,
      stroke: hasStroke(d) ? withAlpha(paperColor(d.strokeColor ?? d.color), d.strokeAlpha) : undefined,
      strokeWidth: d.strokeWidth ?? 2, hitFill: 'all' as const, strokeJoin: 'round' as const,
    }
    return ['rectangle', 'square', 'ellipse', 'circle'].includes(type)
      ? { ...paint, width: d.width, height: d.height, cornerRadius: radius }
      : { ...paint, path: polygon(type, d, radius) }
  }
  return {
    type, editConfig: { lockRatio: lockAspect(type), flipable: false },
    validate: (d): d is ShapeData => validPaint(d) && positive(d.width) && positive(d.height) && validVertices(type, d.vertices)
      && (!equalSides(type) || d.width === d.height) && fraction(d.inset)
      && (d.radius === undefined || number(d.radius) && d.radius >= 0)
      && (d.fill === undefined || typeof d.fill === 'boolean') && (d.outline === undefined || typeof d.outline === 'boolean'),
    render({ data }) {
      const style = attrs(data)
      if (type === 'ellipse' || type === 'circle') return new Ellipse(style)
      if (type === 'rectangle' || type === 'square') return new Rect(style)
      return new Path(style)
    },
    update: (node, { data }) => node.set(attrs(data)),
  }
}

export function linePoints(d: LineData) {
  const start = { x: 0, y: 0 }, end = { x: d.dx, y: d.dy }
  const mid = { x: d.dx/2 + d.bendX, y: d.dy/2 + d.bendY }
  // B(0.5) must coincide with the visible handle.
  const control = { x: d.dx/2 + 2*d.bendX, y: d.dy/2 + 2*d.bendY }
  return { start, mid, end, control }
}

function renderLine(group: Group, source: LineData) {
  const d = { ...source, color: paperColor(source.color) }
  const width = d.strokeWidth ?? 2
  const { start, end, control } = linePoints(d)
  const dashPattern = d.pattern === 'dotted' ? [.01, 2.4*width] : d.pattern === 'dashed' ? [4*width, 2.5*width] : undefined
  const curve = 'M 0 0 Q ' + xy(control) + ' ' + xy(end)
  group.clear()
  group.opacity = d.strokeAlpha ?? 1
  group.add(new Path({ path: curve, stroke: d.color, strokeWidth: width, dashPattern,
    hitStroke: 'path', hitFill: 'none', strokeCap: 'round', hitRadius: 5 }))
  function tip(p: Point, kind?: string) {
    if (!kind || kind === 'none') return
    const length = Math.max(10, width*3.8)
    const angle = Math.atan2(p.y-control.y, p.x-control.x)
    const wing = (s: number) => xy({ x: p.x-length*Math.cos(angle+s), y: p.y-length*Math.sin(angle+s) })
    if (kind === 'dot') {
      const r = length*.38
      group.add(new Ellipse({ x: p.x-r, y: p.y-r, width: r*2, height: r*2, fill: d.color }))
    } else {
      const path = 'M ' + wing(-.43) + ' L ' + xy(p) + ' L ' + wing(.43)
      group.add(new Path({ path: path + (kind === 'arrow' ? ' Z' : ''), strokeWidth: width, strokeJoin: 'round',
        strokeCap: 'round', stroke: d.color, fill: kind === 'arrow' ? d.color : undefined }))
    }
  }
  tip(start, d.start)
  tip(end, d.end)
}

const line: ObjectDefinition<LineData> = {
  type: 'line', editConfig: { resizeable: false, rotateable: false, hideRotatePoints: true, editBox: false },
  validate: (d): d is LineData => validPaint(d) && validLink(d.startLink) && validLink(d.endLink) && [d.dx,d.dy,d.bendX,d.bendY].every(number)
    && [d.start,d.end].every(v => v === undefined || typeof v === 'string' && ends.includes(v))
    && (d.pattern === undefined || typeof d.pattern === 'string' && patterns.includes(d.pattern)),
  render({ data }) {
    // Marquee selection tests the editable group. Point picking uses its painted children.
    const group = new Group({ hitSelf: true })
    renderLine(group, data)
    return group
  },
  update: (node, { data }) => renderLine(node as Group, data),
}
export const geometryObjects = [...shapes.map(shape), line]

// Bake a completed resize into dimensions. The next redraw uses the original
// stroke width and radius instead of stretching them with the selection frame.
export function bakeSize(object: NoteObject): NoteObject {
  if (!shapes.includes(object.type)) return object
  const { scaleX, scaleY } = object.transform
  if (Math.abs(scaleX) === 1 && Math.abs(scaleY) === 1) return object
  const d = object.data as ShapeData
  const width = Math.max(.01, d.width*Math.abs(scaleX))
  const height = equalSides(object.type) ? width : object.type === 'triangle'
    ? d.height*(width/d.width) : Math.max(.01, d.height*Math.abs(scaleY))
  const data = { ...d, width, height }
  if (data.radius) data.radius = Math.min(data.radius, limitRadius(object.type, data))
  return { ...object, data, transform: { ...object.transform,
    scaleX: Math.sign(scaleX), scaleY: Math.sign(scaleY) } }
}
