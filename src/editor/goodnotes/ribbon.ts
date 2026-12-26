import type { CurvePoint, PenOptions, StrokePoint } from './types.js';

type Point = { x: number; y: number };
const mix = (a: Point, b: Point, t: number) => ({
  x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t
});
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

// Resume exactly where the original live spline stopped. The first segment
// is a line to the second point; subsequent quadratics end at midpoints.
export function tailGeometry(curve: readonly CurvePoint[], samples: readonly StrokePoint[], up: StrokePoint) {
  const last = curve.at(-1)!;
  const prev = curve.at(-2) ?? last;
  const start = curve.length > 2 ? mix(prev, last, 0.5) : last;
  const width = (last.width + prev.width) / 2;
  const gap = distance(start, up);
  if (gap < 0.05) return;

  // Preserve the outgoing tangent and use the recent raw heading to round
  // a late turn. Bound both handles so stray lift coordinates cannot loop.
  const heading = distance(prev, last);
  const a = heading > 0.01 ? mix(start, {x:start.x+last.x-prev.x, y:start.y+last.y-prev.y},
    Math.min(2, gap / (3 * heading))) : mix(start, up, 1/3);
  let b = mix(start, up, 2/3);
  for (let i = samples.length - 1; i >= Math.max(0, samples.length - 6); i--) {
    const d = distance(samples[i], up);
    if (d < Math.min(5, gap * 0.25)) continue;
    b = mix(up, samples[i], Math.min(1, gap / (3 * d)));
    break;
  }

  return { start, a, b, width, gap };
}

export function drawTail(c: CanvasRenderingContext2D, curve: CurvePoint[],
                         samples: StrokePoint[], up: StrokePoint, o: PenOptions): void {
  const tail = tailGeometry(curve, samples, up);
  if (!tail) return;
  const { start, a, b, width, gap } = tail;
  // Never feed pointerup pressure (normally zero) into the velocity model.
  // Reserve only the last few CSS pixels for taper, regardless of filter lag.
  const taper = o.penType === 'highlighter' || !o.tipSharpness || gap < 2
    ? 0 : Math.min(12, Math.max(3, width * 1.8), gap * 0.4);
  const at = (t: number) => {
    const ab = mix(a,b,t);
    return mix(mix(mix(start,a,t), ab, t), mix(ab,mix(b,up,t),t), t);
  };
  const tip: Point[] = [up];
  let length = 0, t = 1;
  const count = Math.ceil((distance(start,a)+distance(a,b)+distance(b,up)) / 0.45);
  for (let i = 1; length < taper && i <= count; i++) {
    t = 1 - i/count;
    const p = at(t);
    length += distance(p, tip.at(-1)!);
    tip.push(p);
  }

  // De Casteljau split: keep the full-width part a native cubic stroke.
  const split = tip.at(-1)!;
  const p1 = mix(start, a, t), p2 = mix(p1, mix(a, b, t), t);
  c.save();
  c.strokeStyle = c.fillStyle = o.color;
  c.lineWidth = width;
  c.lineCap = 'round';
  c.beginPath();
  c.moveTo(start.x, start.y);
  c.bezierCurveTo(p1.x, p1.y, p2.x, p2.y, split.x, split.y);
  c.stroke();

  if (length > 0) {
    // Smoothstep by arc length. A single closed outline avoids visible
    // transitions between constant-width strokes in the narrow tip.
    const strength = o.tipSharpness * 0.75 * Math.min(1, gap/8);
    const other: Point[] = [];
    let traveled = 0;
    c.beginPath();
    for (let i = 0; i < tip.length; i++) {
      const p = tip[i], before = tip[i-1] ?? p, after = tip[i+1] ?? p;
      traveled += distance(p, before);
      const u = traveled / length;
      const radius = width/2 * (1 - strength * (1 - u*u*(3 - 2*u)));
      const scale = radius / (distance(before, after) || 1);
      const nx = (before.y - after.y) * scale, ny = (after.x - before.x) * scale;
      c.lineTo(p.x + nx, p.y + ny);
      other.push({ x: p.x - nx, y: p.y - ny });
    }
    for (const p of other.reverse()) c.lineTo(p.x, p.y);
    c.closePath();
    c.fill();
    c.beginPath();
    c.arc(up.x, up.y, width/2 * (1 - strength), 0, 2*Math.PI);
    c.fill();
  }
  c.restore();
}
