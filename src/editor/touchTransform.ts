import type { IUI } from 'leafer-ui'
import type { Point, Transform } from './document.js'

function center(node: IUI) {
  const { x, y, width, height } = node.getBounds('box', 'world')
  return { x: x + width / 2, y: y + height / 2 }
}

// Measure handles in screen pixels so the touch target stays usable at every zoom.
export function hitHandle(start: Point, circle: IUI, corners: IUI[]) {
  let nearest = 18
  let index = -1
  for (const [i, handle] of [...corners, circle].entries()) {
    if (!handle.visible) continue
    const p = center(handle)
    const distance = Math.hypot(start.x - p.x, start.y - p.y)
    if (distance < nearest) {
      nearest = distance
      index = i
    }
  }
  return index
}

export function anchored(node: IUI, transform: Transform, anchor?: Point) {
  const { x, y, width, height } = node.boxBounds
  const pivot = anchor ?? { x: x + width / 2, y: y + height / 2 }
  const before = node.getLocalPointByInner(pivot)
  node.set(transform)
  const after = node.getLocalPointByInner(pivot)
  node.set({ x: transform.x + before.x - after.x, y: transform.y + before.y - after.y })
}

export function handleDrag(node: IUI, base: Transform, handle: number, start: Point, zoom: number, locked: boolean) {
  const pivot = center(node)
  const angle = (p: Point) => Math.atan2(p.y - pivot.y, p.x - pivot.x)
  const box = { ...node.boxBounds }
  const left = handle === 0 || handle === 6
  const top = handle === 0 || handle === 2
  const anchor = { x: box.x + (left ? box.width : 0), y: box.y + (top ? box.height : 0) }
  const rad = base.rotation * Math.PI / 180
  const c = Math.cos(rad), s = Math.sin(rad)
  const w = box.width * base.scaleX * (left ? -1 : 1)
  const h = box.height * base.scaleY * (top ? -1 : 1)
  return (point: Point) => {
    node.set(base)
    if (handle === 8) {
      const angleNow = base.rotation + (angle(point) - angle(start)) * 180 / Math.PI
      const snap = Math.round(angleNow / 90) * 90
      anchored(node, { ...base, rotation: Math.abs(angleNow - snap) < 3 ? snap : angleNow })
    } else {
      const dx = (point.x - start.x) / zoom, dy = (point.y - start.y) / zoom
      const u = c * dx + s * dy, v = c * dy - s * dx
      const ratio = Math.max(.02, 1 + (u * w + v * h) / (w * w + h * h || 1))
      const scaleX = base.scaleX * (locked ? ratio : w ? Math.max(.02, 1 + u / w) : 1)
      const scaleY = base.scaleY * (locked ? ratio : h ? Math.max(.02, 1 + v / h) : 1)
      anchored(node, { ...base, scaleX, scaleY }, anchor)
    }
  }
}
