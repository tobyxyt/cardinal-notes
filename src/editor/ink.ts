import { getStrokePoints, getStrokeOutlinePoints } from 'perfect-freehand'
import type { BrushSettings, InkAlgorithm, PointerSample } from './extensions.js'

export const defaultBrush: Readonly<BrushSettings> = Object.freeze({
  thinning: 0.2, smoothing: 0.48, streamline: 0.46, start: 0, end: 0,
})

// A centered triangular filter removes isolated pressure spikes without
// shifting the transition down the stroke. Only use samples already in hand.
function pressureAt(samples: readonly PointerSample[], i: number, fallback: number) {
  let total = 0, weight = 0
  for (let j = Math.max(0, i - 3); j <= Math.min(samples.length - 1, i + 3); j++) {
    const p = samples[j]
    if (!(p.pressure > 0) || Math.abs(p.time - samples[i].time) > 32) continue
    const w = 4 - Math.abs(j - i)
    total += w * Math.min(1, p.pressure)
    weight += w
  }
  return weight ? total / weight : fallback
}

// Like Google Ink Stroke Modeler's closest-point projection, advance only
// along the raw polyline. A local window prevents jumps to a later crossing.
// https://github.com/google/ink-stroke-modeler/blob/main/ink_stroke_modeler/internal/stylus_state_modeler.cc
export function penPoints(samples: readonly PointerSample[], size: number, streamline: number) {
  const raw: PointerSample[] = []
  const input: number[][] = []
  for (const p of samples) {
    const prev = raw.at(-1)
    const d = prev ? Math.hypot(p.x - prev.x, p.y - prev.y) : 0
    if (prev && d < Math.min(0.35, size * 0.08)) continue
    // PFH carries its third channel through centerline smoothing unchanged.
    // Use it as a source index until projection, even if PFH skips a point.
    const index = raw.length
    if (prev) {
      const steps = Math.min(256, Math.ceil(d / Math.max(2, Math.min(4, size * 0.5))))
      for (let j = 1; j < steps; j++) {
        const t = j / steps
        input.push([prev.x + (p.x - prev.x) * t, prev.y + (p.y - prev.y) * t, index])
      }
    }
    input.push([p.x, p.y, index])
    raw.push(p)
  }
  // Avoid PFH 1.2.2's two-point special case, which drops the third channel.
  if (input.length === 2) {
    const [a, b] = input
    input.splice(1, 0, [(a[0]+b[0])/2, (a[1]+b[1])/2, 1])
  }
  const points = getStrokePoints(input, { size: 0.1, streamline, last: true })
  if (!points.length) return points
  const pressures: number[] = []
  for (let i = 0; i < raw.length; i++) {
    pressures.push(pressureAt(raw, i, pressures[i-1] ?? 0.5))
  }
  if (raw.length === 1) points.length = 1
  points[0].pressure = pressures[0]
  let cursor = 0
  for (let i = 1; i < points.length - 1; i++) {
    const tip = points[i]
    const end = tip.pressure
    const [x, y] = tip.point
    let best = Infinity, at = cursor
    for (let j = Math.max(Math.floor(cursor), end - 8); j < end; j++) {
      const a = raw[j], b = raw[j+1]
      const dx = b.x - a.x, dy = b.y - a.y
      const t = Math.max(0, Math.min(1, ((x-a.x)*dx + (y-a.y)*dy) / (dx*dx + dy*dy)))
      if (j + t < cursor) continue
      const error = (x-a.x-t*dx)**2 + (y-a.y-t*dy)**2
      if (error <= best) {
        best = error
        at = j + t
      }
    }
    cursor = at
    const j = Math.floor(at)
    const t = at - j
    tip.pressure = t ? pressures[j] + t * (pressures[j+1] - pressures[j]) : pressures[j]
  }
  if (points.length > 1) points[points.length-1].pressure = pressures[pressures.length-1]
  return points
}

// Closed midpoint quadratics for Leafer and JSON. No rendering dependencies.
function pathFor(outline: number[][]) {
  if (!outline.length) return ''
  const round = (n: number) => Math.round(n * 100) / 100
  const midpoint = (a: number[], b: number[]) =>
    round((a[0] + b[0]) / 2) + ' ' + round((a[1] + b[1]) / 2)
  let path = 'M' + midpoint(outline[outline.length - 1], outline[0]) + ' Q'
  for (let i = 0; i < outline.length; i++) {
    const p = outline[i]
    path += ' ' + round(p[0]) + ' ' + round(p[1]) + ' ' + midpoint(p, outline[(i + 1) % outline.length])
  }
  return path + ' Z'
}

export const perfectFreehand: InkAlgorithm = {
  id: 'perfect-freehand',
  stablePreview: true,
  build(samples, { size, mode, brush = defaultBrush }) {
    if (!samples.length) return { path: '' }
    const pen = samples[0].pointerType === 'pen'
    const marker = mode === 'highlighter'
    const points = pen ? penPoints(samples, size, brush.streamline)
      : getStrokePoints(samples.map(p => [p.x, p.y, 0.5]), { size, streamline: brush.streamline, last: true })
    if (samples.length === 1 || points[points.length - 1].runningLength < 0.4) points.length = 1
    const length = points[points.length - 1].runningLength
    const taper = (amount: number) => marker || length < Math.max(3, size)
      ? 0 : Math.min(size * 3 * amount, length * 0.35)
    const outline = getStrokeOutlinePoints(points, {
      size, smoothing: brush.smoothing, thinning: marker ? 0 : brush.thinning,
      simulatePressure: !pen, last: true,
      start: { taper: taper(brush.start) }, end: { taper: taper(brush.end) },
    })
    return { path: pathFor(outline) }
  },
}
