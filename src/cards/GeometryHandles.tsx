import { useRef, useState, type PointerEvent } from 'react'
import type { NoteEditor, NoteObject, Point, Viewport } from '../editor'
import { adjustable, vertices, reshape, local, world, inset, limitRadius, linePoints, rounded, type LineData, type ShapeData } from '../editor/geometry'
import { isText, type TextData } from '../editor/objects'
import { clamp } from '../editor/paper'
import type { Snap } from '../editor/snapping'

type Handle = { edge?: number; name: string; point: Point; vertex?: number; endpoint?: 'start' | 'end'; change: (delta: Point) => NoteObject }

function handles(object: NoteObject, view: Viewport, editor: NoteEditor): Handle[] {
  const { type, transform } = object
  if (isText(type)) {
    const data = object.data as TextData
    const box = editor.textBounds(object.id)
    if (!box || !data.text) return []
    const { width, height, textWidth } = box
    return [true, false].map(left => ({
      name: left ? '文本框左边缘' : '文本框右边缘',
      edge: Math.max(10, height * Math.abs(transform.scaleY) * view.zoom - 14),
      point: { x: left ? 0 : width, y: height/2 },
      change(delta) {
        const next = Math.max(12, textWidth + (left ? -delta.x : delta.x))
        const origin = world(transform, { x: textWidth - next, y: 0 })
        return { ...object, transform: left ? { ...transform, ...origin } : transform, data: { ...data, width: next } }
      },
    }))
  }
  if (type === 'line') {
    const d = object.data as LineData
    const { start, mid, end } = linePoints(d)
    return [
      { name: '线条起点', endpoint: 'start', point: start, change(p) {
        return { ...object, transform: { ...transform, ...world(transform, p) },
          data: { ...d, dx: d.dx-p.x, dy: d.dy-p.y } }
      } },
      { name: '线条终点', endpoint: 'end', point: end, change: p => ({ ...object, data: { ...d, dx: d.dx+p.x, dy: d.dy+p.y } }) },
      { name: '弯曲控制点', point: mid, change: p => ({ ...object, data: { ...d, bendX: d.bendX+p.x, bendY: d.bendY+p.y } }) },
    ]
  }
  const d = object.data as ShapeData
  const result: Handle[] = []
  const gap = 17/view.zoom
  if (rounded(type)) {
    const max = limitRadius(type, d)
    const radius = Math.min(d.radius ?? 0, max)
    const polygon = type === 'triangle' || type === 'diamond'
    const y = polygon ? d.height*.62 : Math.min(gap, d.height/2)
    const x = polygon ? d.width*.3 : Math.min(gap, d.width/4)
    const travel = Math.max(.001, d.width/2-x)
    result.push({ name: '圆角控制点', point: { x: x+travel*radius/max, y },
      change: p => ({ ...object, data: { ...d, radius: clamp(radius + p.x*max/travel, 0, max) } }) })
  }
  if (type === 'triangle' || type === 'trapezoid') {
    const points = vertices(type, d)
    const names = type === 'triangle' ? ['顶点 A','顶点 B','顶点 C'] : ['梯形左上顶点','梯形右上顶点']
    names.forEach((name, i) => result.push({ name, vertex:i, point: points[i], change(delta) {
      const p = points[i]
      const x = p.x + delta.x
      const next = type === 'triangle' ? { x, y:p.y+delta.y } :
        { x: i === 0 ? Math.min(x, points[1].x-1) : Math.max(x, points[0].x+1), y:0 }
      return reshape(object, points.map((point,j) => i === j ? next : point))
    } }))
  }
  if (adjustable(type)) {
    const current = inset(type, d)
    result.push({ name: '顶点控制点', vertex:0, point: { x: d.width*current, y: Math.min(gap, d.height*.22) },
      change: p => ({ ...object, data: { ...d, inset: inset(type, { ...d, inset: current + p.x/d.width }) } }) })
  }
  return result
}

export default function GeometryHandles({ editor, object, view, hide }: {
  editor: NoteEditor; object: NoteObject; view: Viewport; hide: (value: boolean) => void
}) {
  const [preview, setPreview] = useState<NoteObject>()
  const drag = useRef<{ id: number; x: number; y: number; handle: Handle; snap?: Snap; vertex?: (p: Point) => Point; latest?: NoteObject } | null>(null)
  function move(e: PointerEvent, done = false) {
    const start = drag.current
    if (!start || start.id !== e.pointerId) return
    const t = object.transform
    const dx = (e.clientX-start.x)/view.zoom, dy = (e.clientY-start.y)/view.zoom
    if (dx || dy || start.latest) {
      const { handle, snap } = start
      const from = world(t, handle.point)
      const target = { x: from.x+dx, y: from.y+dy }
      const line = handle.endpoint && linePoints(object.data as LineData)
      const result = line && snap?.(target, world(t, handle.endpoint === 'start' ? line.end : line.start))
      const p = local(t, result?.point ?? start.vertex?.(target) ?? target)
      const next = handle.change({ x:p.x-handle.point.x, y:p.y-handle.point.y })
      if (result) next.data[handle.endpoint+'Link'] = result.link
      start.latest = next
      editor.previewGeometry(object.id, next)
      setPreview(next)
    }
    if (done) {
      drag.current = null
      editor.clearGuides()
      hide(false)
      setPreview(undefined)
      if (start.latest) editor.updateObject(object.id, start.latest)
    }
  }
  const current = preview ?? object
  return handles(current, view, editor).map(handle => {
    const delta = world(current.transform, handle.point)
    const left = view.x + delta.x*view.zoom
    const top = view.y + delta.y*view.zoom
    return <button key={handle.name} className="geometry-handle" aria-label={handle.name} title={handle.name}
      data-letter={handle.name.startsWith('顶点 ') ? handle.name.slice(-1) : undefined}
      data-end={!!handle.endpoint || undefined} data-vertex={handle.name.startsWith('顶点 ') || handle.name.startsWith('梯形') || undefined} style={handle.edge ? { left, top, height: handle.edge, transform: 'translate(-50%, -50%) rotate('+current.transform.rotation+'deg)' } : { left, top }}
      data-edge={!!handle.edge || undefined}
      onPointerDown={e => {
        if (!e.isPrimary || e.button !== 0 || drag.current) return
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, handle,
          vertex: handle.vertex === undefined ? undefined : editor.beginVertexSnap(object,handle.vertex,e.pointerType),
          snap: handle.endpoint ? editor.beginSnap(e.pointerType,object.id) : undefined }
        hide(true)
      }} onPointerMove={e => move(e)} onPointerUp={e => move(e, true)}
      onLostPointerCapture={() => {
        if (!drag.current) return
        drag.current = null
        editor.clearGuides()
        editor.previewGeometry(object.id)
        setPreview(undefined)
        hide(false)
      }}
      onDoubleClick={() => {
        if (handle.name === '弯曲控制点') editor.updateObject(object.id, { data: { ...object.data, bendX: 0, bendY: 0 } })
      }} />
  })
}
