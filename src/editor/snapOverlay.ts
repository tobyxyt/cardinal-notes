import type { NoteDocument, Point } from './document.js'
import { anchors, type Anchor, type Bounds, type SnapSettings } from './snapping.js'
import type { Viewport } from './input.js'
import type { Guide } from './transformSnap.js'

export class SnapOverlay {
  private ports = document.createElement('div')
  private feedback = document.createElement('div')
  private groups = new Map<string,HTMLElement>()
  private points: Anchor[] = []
  private doc?: NoteDocument
  private prefs?: SnapSettings
  private view?: Viewport
  private near?: string

  constructor(private host: HTMLElement) {
    this.ports.className = 'snap-ports'
    this.feedback.className = 'snap-guides'
    this.ports.ariaHidden = this.feedback.ariaHidden = 'true'
  }

  update(doc: NoteDocument, bounds: Bounds, prefs: SnapSettings, view: Viewport, visible: boolean) {
    if (!visible || !prefs.enabled || prefs.display === 'hidden') {
      this.ports.remove()
      this.highlight()
      return
    }
    if (doc !== this.doc || prefs !== this.prefs) {
      this.doc = doc
      this.prefs = prefs
      this.points = doc.objects.flatMap(o => o.type === 'ink' ? [] : anchors(o,bounds)).filter(p => prefs[p.kind])
      this.groups.clear()
      this.near = undefined
      this.ports.replaceChildren()
      this.ports.dataset.mode = prefs.display
      this.ports.style.setProperty('--port-size', Math.min(8,prefs.distance)+'px')
      for (const point of this.points) {
        let group = this.groups.get(point.id)
        if (!group) {
          this.groups.set(point.id,group = document.createElement('div'))
          this.ports.append(group)
        }
        const dot = document.createElement('span')
        dot.style.left = point.x+'px'
        dot.style.top = point.y+'px'
        group.append(dot)
      }
    }
    if (this.view !== view) {
      this.view = view
      this.ports.style.transform = 'translate('+view.x+'px,'+view.y+'px) scale('+view.zoom+')'
      this.ports.style.setProperty('--dot-scale',String(1/view.zoom))
    }
    if (!this.ports.parentElement) this.host.append(this.ports)
  }

  hover(cursor?: Point) {
    if (!this.ports.parentElement || !this.view) return
    let best = 30
    let near: string | undefined
    const { x,y,zoom } = this.view
    if (cursor) for (const p of this.points) {
      const d = Math.hypot(x+p.x*zoom-cursor.x,y+p.y*zoom-cursor.y)
      if (d <= best) { best = d; near = p.id }
    }
    this.highlight(near)
  }

  private highlight(id?: string) {
    if (id === this.near) return
    if (this.near) this.groups.get(this.near)?.classList.remove('near')
    if (id) this.groups.get(id)?.classList.add('near')
    this.near = id
  }

  show(view: Viewport, guides: Guide[], hit?: Point, points: Point[] = []) {
    if (!guides.length && !points.length && !hit) return this.clear()
    if (!this.feedback.parentElement) this.host.append(this.feedback)
    const place = (p: Point, tag: string) => {
      const node = document.createElement(tag)
      node.style.left = view.x + p.x*view.zoom + 'px'
      node.style.top = view.y + p.y*view.zoom + 'px'
      return node
    }
    const dots = hit && !points.includes(hit) ? [...points,hit] : points
    this.feedback.replaceChildren(...guides.map(({at,angle}) => {
      const line = place(at,'i')
      line.style.transform = 'translateX(-50%) rotate('+angle+'deg)'
      return line
    }), ...dots.map(p => {
      const dot = place(p,'span')
      if (p === hit) dot.className = 'snap-hit'
      return dot
    }))
  }

  clear() { this.feedback.remove() }
  destroy() { this.clear(); this.ports.remove() }
}
