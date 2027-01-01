import {
  CurvePoint,
  PenOptions,
  StrokePoint
} from './types.js';
import { evaluatePressureCurve } from './math/pressure.js';
import { computeFlatnessMultiplier, drawNibStamp } from './math/flatness.js';
import { drawTail } from './ribbon.js';

export class CardinalInkEngine {
  private samples: StrokePoint[] = [];
  private points: StrokePoint[] = [];
  private curvePoints: CurvePoint[] = [];
  private lastVelocity = 0;
  private lastEffectiveWidth = 0;
  private lastFilteredPressure = 0;
  private headingVx = 0;
  private headingVy = 1;

  public begin(point: StrokePoint, options: PenOptions, c?: CanvasRenderingContext2D): void {
    this.widths = []
    this.stable = 0
    this.tipBounds = undefined
    this.samples = [point];
    this.points = [point];
    this.curvePoints = [];
    this.lastVelocity = 0;
    this.lastFilteredPressure = point.pressure > 0 ? point.pressure : 0.4;
    this.headingVx = 0;
    this.headingVy = 1;

    const initialWidth = this.computeEffectiveWidth(point, null, 0, options);
    this.lastEffectiveWidth = initialWidth;

    this.curvePoints.push({
      x: point.x,
      y: point.y,
      width: initialWidth,
      time: point.time,
      pressure: point.pressure
    });

    // 绘制落笔初始印记
    if (!c) return;
    c.canvas.style.opacity = options.penType === 'highlighter' ? '0.45' : '1';
    c.save();
    drawNibStamp(c, point.x, point.y, initialWidth, options);
    c.restore();
  }

  public append(newPoints: StrokePoint[], options: PenOptions, c?: CanvasRenderingContext2D): void {
    if (!this.points.length || !newPoints.length) return;
    c?.save();

    for (const rawPt of newPoints) {
      this.samples.push(rawPt);
      const pt = { ...rawPt };
      const prevFiltered = this.points[this.points.length - 1];
      const dist = Math.hypot(pt.x - prevFiltered.x, pt.y - prevFiltered.y);

      // 1. 等距降噪重采样 (若开启直线抗抖)
      if (options.resampleStep && options.resampleStep > 0.5) {
        if (dist < options.resampleStep) continue;
      } else {
        // 玻璃微抖过滤 (自然手写)
        const wobbleThresh = (options.wobbleFilter ?? 0.60) * 1.5;
        if (wobbleThresh > 0 && this.points.length >= 2 && dist < wobbleThresh) {
          const pA = this.points[this.points.length - 2];
          const v1x = prevFiltered.x - pA.x;
          const v1y = prevFiltered.y - pA.y;
          const v2x = pt.x - prevFiltered.x;
          const v2y = pt.y - prevFiltered.y;
          if (v1x * v2x + v1y * v2y < 0) {
            continue; // 忽略高频亚像素抖动
          }
        }
        if (dist < 0.4) continue;
      }

      // 2. 稳定阻尼滤波 (0 - 200 扩展范围)
      if (options.stabilization > 0) {
        const s = options.stabilization;
        const stabWeight = s <= 1.0 ? s * 0.85 : Math.min(0.95, 0.85 + (s - 1.0) * 0.10);
        pt.x = prevFiltered.x * stabWeight + pt.x * (1 - stabWeight);
        pt.y = prevFiltered.y * stabWeight + pt.y * (1 - stabWeight);
        pt.pressure = prevFiltered.pressure * stabWeight + pt.pressure * (1 - stabWeight);
      }

      // 3. 侧向摩擦阻尼与方向向量滤波 (可选直线消瘤)
      if (options.lateralDrag || options.headingFilter || options.railTension) {
        const hf = this.points.length === 1 ? 0 : Math.min(0.98, options.headingFilter || 0.82);
        const rawDx = pt.x - prevFiltered.x;
        const rawDy = pt.y - prevFiltered.y;
        this.headingVx = this.headingVx * hf + rawDx * (1 - hf);
        this.headingVy = this.headingVy * hf + rawDy * (1 - hf);
        const headLen = Math.hypot(this.headingVx, this.headingVy) || 1;
        const nx = -this.headingVy / headLen;
        const ny = this.headingVx / headLen;
        const latOffset = rawDx * nx + rawDy * ny;
        const rail = Math.abs(latOffset) < dist * 0.43 ? (options.railTension ?? 0) : 0;
        const dampLat = latOffset * (1 - Math.min(0.85, (options.lateralDrag ?? 0) * 0.72 + rail * 0.52));
        pt.x = prevFiltered.x + (rawDx - latOffset * nx) + dampLat * nx;
        pt.y = prevFiltered.y + (rawDy - latOffset * ny) + dampLat * ny;
      }

      // 4. 计算运笔方向角
      let strokeAngle = 0;
      if (options.headingFilter && options.headingFilter > 0) {
        strokeAngle = Math.atan2(this.headingVy, this.headingVx);
      } else {
        strokeAngle = Math.atan2(pt.y - prevFiltered.y, pt.x - prevFiltered.x);
      }

      // 5. 计算有效线宽
      const targetWidth = this.computeEffectiveWidth(pt, prevFiltered, strokeAngle, options);

      // 6. 粘滞平滑阻尼
      const visc = options.widthViscosity ?? 0;
      const baseAlpha = options.stabilization === 0 ? 0.65 : Math.max(0.2, 1 - options.smoothing * 0.7);
      const widthAlpha = visc > 0 ? Math.max(0.10, baseAlpha * (1 - visc * 0.75)) : baseAlpha;
      const effectiveWidth = this.lastEffectiveWidth * (1 - widthAlpha) + targetWidth * widthAlpha;
      this.lastEffectiveWidth = effectiveWidth;

      this.points.push(pt);
      this.curvePoints.push({
        x: pt.x,
        y: pt.y,
        width: effectiveWidth,
        time: pt.time,
        pressure: pt.pressure
      });

      if (c) this.drawStep(c, options, this.curvePoints.length);
    }
    c?.restore();
  }

  private drawStep(c: CanvasRenderingContext2D, options: PenOptions, len: number): void {
    if (len >= 3) {
      const p0 = this.curvePoints[len - 3];
      const p1 = this.curvePoints[len - 2];
      const p2 = this.curvePoints[len - 1];

      const mid1 = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 };
      const mid2 = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
      const segWidth = (p1.width + p2.width) / 2;

      this.drawSegment(c, mid1, p1, mid2, segWidth, options);
    } else if (len === 2) {
      const p0 = this.curvePoints[0];
      const p1 = this.curvePoints[1];
      c.strokeStyle = options.color;
      c.lineWidth = (p0.width + p1.width) / 2;
      c.lineCap = 'round';
      c.lineJoin = 'round';
      c.beginPath();
      c.moveTo(p0.x, p0.y);
      c.lineTo(p1.x, p1.y);
      c.stroke();
    }
  }

  // Leafer supplies an already transformed context. Keep the filter
  // state and geometry cached on the mounted node, never a bitmap.
  public get controls(): readonly CurvePoint[] { return this.curvePoints; }

  // Forward widths are final as soon as a point arrives. The backward pass
  // only revisits the live end, always starting from unsmoothed widths.
  private widths: { raw: number; forward: number; decay: number }[] = []
  private stable = 0
  private tipBounds?: [number, number, number, number]

  public smoothWidths(size: number, live = false) {
    const points = this.curvePoints
    const radius = Math.max(2, Math.min(10, size * 1.5))
    const widths = this.widths
    for (let i = widths.length; i < points.length; i++) {
      const p = points[i], prev = points[i-1]
      const decay = prev ? Math.exp(-Math.hypot(p.x-prev.x, p.y-prev.y)/radius) : 0
      const forward = prev ? p.width + decay * (widths[i-1].forward - p.width) : p.width
      widths.push({ raw:p.width, forward, decay })
    }
    if (points.length < 3) return 0
    let backward = widths[points.length-1].raw
    let influence = 1
    let end = 0
    for (let i = points.length-1; i >= this.stable; i--) {
      const { raw, forward, decay } = widths[i]
      points[i].width = (forward + backward) / 2
      backward = raw + decay * (backward - raw)
      influence *= decay
      if (live && influence < 0.001 && !end) end = i
    }
    if (!live) this.widths = []
    return end
  }

  private paintRange(c: CanvasRenderingContext2D, options: PenOptions, start: number, end: number) {
    const first = this.curvePoints[0]
    if (!start && end) drawNibStamp(c, first.x, first.y, first.width, options)
    for (let i = Math.max(1,start); i < end; i++) this.drawStep(c, options, i+1)
  }

  // The tip responds to every input batch. Only advance the stable layer
  // once per display frame, after all coalesced samples have arrived.
  public preview(tail: CanvasRenderingContext2D, options: PenOptions) {
    const end = Math.max(this.stable, this.smoothWidths(options.size, true))
    this.paintTip(tail, options)
    return end
  }

  public settle(end: number, tail: CanvasRenderingContext2D, options: PenOptions,
                render: (bounds: [number, number, number, number], draw: (ctx: CanvasRenderingContext2D) => void) => void) {
    if (end <= this.stable) return
    render(this.bounds(this.stable, end), ctx => this.paintRange(ctx, options, this.stable, end))
    this.stable = end
    this.paintTip(tail, options)
  }

  private paintTip(tail: CanvasRenderingContext2D, options: PenOptions) {
    // Clear just the previous tip, in stroke coordinates. Include both
    // preceding controls because a quadratic starts at their midpoint.
    if (this.tipBounds) tail.clearRect(...this.tipBounds)
    this.tipBounds = this.bounds(this.stable, this.curvePoints.length)
    this.paintRange(tail, options, this.stable, this.curvePoints.length)
  }

  private bounds(start: number, end: number): [number, number, number, number] {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity, pad = 2
    for (let i = Math.max(0, start-2); i < end; i++) {
      const p = this.curvePoints[i]
      left = Math.min(left,p.x)
      top = Math.min(top,p.y)
      right = Math.max(right,p.x)
      bottom = Math.max(bottom,p.y)
      pad = Math.max(pad,p.width/2 + 2)
    }
    return [left-pad, top-pad, right-left+2*pad, bottom-top+2*pad]
  }

  public paint(c: CanvasRenderingContext2D, options: PenOptions, up?: StrokePoint): void {
    c.save()
    this.paintRange(c, options, 0, this.curvePoints.length)
    if (up) drawTail(c, this.curvePoints, this.samples, up, options);
    c.restore();
  }

  public computeEffectiveWidth(
    pt: StrokePoint,
    prevPt: StrokePoint | null,
    strokeAngle: number,
    options: PenOptions
  ): number {
    const base = options.size;

    // 1. 瞬时速度
    let velocity = 0;
    if (prevPt) {
      const dist = Math.hypot(pt.x - prevPt.x, pt.y - prevPt.y);
      const dt = Math.max(1, pt.time - prevPt.time);
      velocity = dist / dt;
    }
    this.lastVelocity = this.lastVelocity * 0.7 + velocity * 0.3;

    // 2. 硬件压感与非对称滤波
    let p = pt.pressure;
    if (p <= 0 || options.simulatePressure) {
      p = Math.max(0.15, Math.min(0.9, 1.1 - Math.min(1.0, this.lastVelocity / 2.2)));
    }

    const isPressing = p > this.lastFilteredPressure;
    const rect = options.rectification ?? 1.0;
    const alpha = isPressing ? 0.85 : (0.45 + (1 - rect) * 0.35);
    this.lastFilteredPressure = this.lastFilteredPressure * (1 - alpha) + p * alpha;
    const smoothP = this.lastFilteredPressure;

    const pressureMod = evaluatePressureCurve(smoothP, options);

    // 3. 速度变细系数
    const velocityThinning = Math.max(0.5, 1.0 - Math.min(1.0, this.lastVelocity / 3.0) * 0.45);

    // 4. 扁平笔尖切向投影
    const flatnessMod = computeFlatnessMultiplier(strokeAngle, options.nibAngle, options.flatness);

    // 5. 笔型特化计算
    let finalWidth = base * pressureMod * velocityThinning * flatnessMod;

    switch (options.penType) {
      case 'fountain':
        finalWidth = Math.max(0.8, finalWidth * 1.15);
        break;
      case 'ballpoint':
        finalWidth = Math.max(1.0, base * (0.8 + 0.4 * smoothP));
        break;
      case 'brush':
        finalWidth = Math.max(1.2, base * (0.2 + 2.8 * Math.pow(smoothP, 1.3)) * flatnessMod);
        break;
      case 'highlighter':
        finalWidth = base * 4.2;
        break;
    }

    return Math.max(0.7, finalWidth);
  }

  private drawSegment(
    c: CanvasRenderingContext2D,
    from: { x: number; y: number },
    ctrl: { x: number; y: number },
    to: { x: number; y: number },
    width: number,
    options: PenOptions
  ): void {
    c.strokeStyle = options.color;
    c.lineWidth = width;
    c.lineCap = 'round';
    c.lineJoin = 'round';
    c.beginPath();
    c.moveTo(from.x, from.y);
    c.quadraticCurveTo(ctrl.x, ctrl.y, to.x, to.y);
    c.stroke();
  }
}
