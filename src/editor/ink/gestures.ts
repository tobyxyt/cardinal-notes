import type { PointerSample } from '../extensions.js'
import type { Point } from '../document.js'

export const holdMs = 380
export const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)

// Work in screen points so zooming changes neither the hold tolerance nor the
// size of handwriting that can qualify. Keep every pressure/tilt/time sample.
export function straighten(points: PointerSample[], zoom: number) {
  const first = points[0], last = points.at(-1)!
  const length = distance(first, last)
  if (length * zoom < 46 || points.length < 4) return
  const dx = (last.x - first.x) / length, dy = (last.y - first.y) / length
  const tolerance = Math.min(9 / zoom, Math.max(3.5 / zoom, length * .045))
  let progress = 0, error = 0, travelled = 0
  const result: PointerSample[] = []
  for (const [i, p] of points.entries()) {
    const x = p.x - first.x, y = p.y - first.y
    const off = Math.abs(x * dy - y * dx)
    const along = x * dx + y * dy
    if (off > tolerance || progress - along > 4 / zoom) return
    if (i) travelled += distance(p, points[i-1])
    progress = Math.min(length, Math.max(progress, along))
    error += off * off
    result.push({ ...p, x: first.x + progress * dx, y: first.y + progress * dy })
  }
  if (travelled <= length * 1.16 && error <= points.length * (tolerance * .62) ** 2) return result
}

// Find the long axis of the gesture, then count full traversals of the same
// band. A row of letters, a small cross-out or a slow shaded area should fail.
export function isScrub(points: PointerSample[], zoom: number) {
  if (points.length < 10 || points[0].pointerType !== 'pen') return false
  const ms = points.at(-1)!.time - points[0].time
  if (ms <= 0 || ms > 1100) return false
  let x = 0, y = 0, length = 0
  for (const [i, p] of points.entries()) {
    x += p.x
    y += p.y
    if (i) length += distance(p, points[i-1]) * zoom
  }
  if (length < 155 || length / ms < .42 || length > 3600) return false
  x /= points.length
  y /= points.length
  let xx = 0, yy = 0, xy = 0
  for (const p of points) {
    xx += (p.x-x)**2
    yy += (p.y-y)**2
    xy += (p.x-x)*(p.y-y)
  }
  const angle = Math.atan2(2*xy, xx-yy)/2
  const dx = Math.cos(angle)*zoom, dy = Math.sin(angle)*zoom
  let min = Infinity, max = -Infinity, top = Infinity, bottom = -Infinity
  const positions = points.map(p => {
    const along = (p.x-x)*dx + (p.y-y)*dy
    const across = (p.y-y)*dx - (p.x-x)*dy
    min = Math.min(min, along)
    max = Math.max(max, along)
    top = Math.min(top, across)
    bottom = Math.max(bottom, across)
    return along
  })
  const span = max - min
  if (span < 32 || bottom-top > span*.62 || length < span*3.5) return false
  let side = 0, passes = 0
  for (const pos of positions) {
    const next = pos < min+span*.23 ? -1 : pos > max-span*.23 ? 1 : 0
    if (!next || next === side) continue
    if (side) passes++
    side = next
  }
  return passes >= 5
}
