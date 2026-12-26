import { anchored, handleDrag, hitHandle } from './touchTransform.js'
import { clamp, include } from './paper.js'
import { InkTiles } from './inkTiles.js'
import {goodNotesInk,goodNotesId,PencilLayer} from './goodnotes/adapter.js'
import { App, Group, Rect, RenderEvent } from 'leafer-ui'
import type { IUI } from 'leafer-ui'
import { EditorEvent, EditorMoveEvent, EditorRotateEvent, EditorScaleEvent, EditorSkewEvent, InnerEditorEvent } from '@leafer-in/editor'
import '@leafer-in/text-editor'
import { emptyDocument, History, identity, number, parseDocument, validObject, validPaper, validTransform } from './document.js'
import type { NoteDocument, NoteObject, ObjectData, Paper, Point, Transform } from './document.js'
import type { DrawingTool, Draft, InkAlgorithm, ObjectDefinition, PointerSample, ToolGesture } from './extensions.js'
import { attachInput, zoomAt } from './input.js'
import type { FingerDrag, Viewport } from './input.js'
import { defaultBrush, perfectFreehand } from './ink.js'
import type { BrushSettings } from './extensions.js'
import { ellipse, imageObject, inkObject, rectangle, textObject } from './objects.js'
import { builtInTools } from './tools.js'

export interface EditorOptions { document?: NoteDocument; tool?: string; infinite?: boolean; externalPaper?: boolean; selectionColor?: string }
export interface EditorSnapshot {
  readonly tool: string
  readonly color: string
  readonly brushSize: number
  readonly outline: boolean
  readonly inkOnly: boolean
  readonly brush: Readonly<BrushSettings>
  readonly lockRatio: boolean
  readonly twoFingerPan: boolean
  readonly algorithm: string
  readonly nib: 'fountain' | 'ballpoint' | 'brush'
  readonly selection: readonly string[]
  readonly paper: Readonly<Paper>
  readonly viewport: Readonly<Viewport>
  readonly objectCount: number
  readonly revision: number
  readonly canUndo: boolean
  readonly canRedo: boolean
}

// Optional instrumentation. No middleware or per-sample work when detached.
export interface EditorObserver {
  document(doc: Readonly<NoteDocument>): void
  render(start: boolean): void
  ink(start: PointerSample, source: InkAlgorithm): {
    algorithm: InkAlgorithm
    finish(object?: NoteObject): void
  }
}

interface Mounted { object: NoteObject; node: IUI; definition?: ObjectDefinition }

const transformFrom = (node: Partial<Transform>): Transform => ({
  x: node.x ?? 0, y: node.y ?? 0, scaleX: node.scaleX ?? 1, scaleY: node.scaleY ?? 1,
  rotation: node.rotation ?? 0, skewX: node.skewX ?? 0, skewY: node.skewY ?? 0,
})

export class NoteEditor {
  private app: App
  private stage = new Group()
  private content = new Group({ hitSelf: false })
  private tiles = new InkTiles(this.content, node => this.getNodeObject(node), () => this.dirty.size > 0)
  private paper = new Rect({ fill: '#fffefa', stroke: '#c4c5c0', strokeWidth: 1, hittable: false })
  private history: History<NoteDocument>
  private input: ReturnType<typeof attachInput>
  private definitions = new Map<string, ObjectDefinition>()
  private tools = new Map(builtInTools.map(tool => [tool.id, tool]))
  private algorithms = new Map<string, InkAlgorithm>([[perfectFreehand.id, perfectFreehand],[goodNotesId,goodNotesInk]])
  private nodes = new Map<string, Mounted>()
  private ids = new WeakMap<IUI, string>()
  private listeners = new Set<() => void>()
  private snapshot!: EditorSnapshot
  private controls!: Omit<EditorSnapshot, "viewport">
  private revision = 0
  private tool = 'pen'
  private color = '#242735'
  private brushSize = 3.5
  private styles = new Map<string, { color: string; size: number }>([
    ['highlighter', { color: '#ffc83d', size: 5 }],
    ['text', { color: '#242735', size: 24 }],
  ])
  private outline = false
  private inkOnly = false
  private nib: EditorSnapshot['nib']='fountain'
  private pencil: PencilLayer
  private algorithm = perfectFreehand.id
  private brush = defaultBrush
  private twoFingerPan = false
  private touchSelection = false
  private finite: boolean
  private viewport: Viewport = { x: 0, y: 0, zoom: 1 }
  private preview?: Mounted
  private dirty = new Set<string>()
  private restoreHost: () => void
  private destroyed = false
  private observer?: EditorObserver

  constructor(private host: HTMLElement, options: EditorOptions = {}) {
    this.finite = !options.infinite
    this.pencil=new PencilLayer(host)
    this.history = new History(options.document ? parseDocument(options.document) : emptyDocument())
    this.registerObject(rectangle)
    this.registerObject(ellipse)
    this.registerObject(inkObject)
    this.registerObject(textObject)
    this.registerObject(imageObject)
    this.checkData(this.history.current.objects)
    if (options.tool && options.tool !== 'select' && options.tool !== 'pan' && !this.tools.has(options.tool)) {
      throw new Error('Unknown initial tool: ' + options.tool)
    }
    const tabIndex = host.getAttribute('tabindex')
    const { touchAction, cursor } = host.style
    if (tabIndex === null) host.tabIndex = 0
    host.style.touchAction = 'none'
    this.restoreHost = () => {
      if (tabIndex === null) host.removeAttribute('tabindex')
      host.style.touchAction = touchAction
      host.style.cursor = cursor
    }

    this.app = new App({
      view: host,
      keyEvent: false,
      pointer: { type: 'pointer', touch: false, preventDefaultMenu: true },
      editor: {
        editSize: 'scale', keyEvent: false, skewable: false, rotateGap: 90, lockRatio: true,
        rotatePoint: { width: 10, height: 10, cornerRadius: 5 },
        circleMargin: 28,
        stroke: options.selectionColor ?? '#655ab0',
        beforeSelect: ({ target }) => !target || this.tool === 'select' || this.touchSelection,
        beforeEditInner: ({ target }) => {
          if (this.tool !== 'select') return false
          const object = this.getNodeObject(target)
          const definition = this.nodes.get(this.ids.get(target) ?? '')?.definition
          if (object && definition?.activate) {
            definition.activate(structuredClone(object), { updateData: data => {
              if (this.nodes.has(object.id)) this.updateObject(object.id, { data })
            } })
            return false
          }
          return !!definition?.readEditedData
        },
      },
    })
    this.app.tree.add(this.stage)
    if (!options.infinite && !options.externalPaper) this.stage.add(this.paper)
    this.stage.add(this.content)
    this.app.editor.on(EditorEvent.AFTER_SELECT, () => this.publish())
    this.app.editor.on([
      EditorMoveEvent.MOVE, EditorScaleEvent.SCALE, EditorRotateEvent.ROTATE, EditorSkewEvent.SKEW,
    ], () => {
      for (const node of this.app.editor.list) {
        const id = this.ids.get(node)
        if (id) this.dirty.add(id)
      }
    })
    this.app.editor.on(InnerEditorEvent.CLOSE, (event: InnerEditorEvent) => {
      const current = this.getNodeObject(event.editTarget)
      const read = this.nodes.get(this.ids.get(event.editTarget) ?? '')?.definition?.readEditedData
      if (current && read) {
        const data = read(event.editTarget, structuredClone(current.data))
        if (JSON.stringify(data) !== JSON.stringify(current.data)) {
          // Keep the text node mounted while the plugin finishes closing its inner editor.
          this.replaceObject(current.id, { data }, event.editTarget)
        }
      }
    })
    this.reconcile()
    this.input = attachInput(host, {
      getViewport: () => this.viewport,
      tap: point => this.tap(point),
      fingerDrag: point => this.fingerDrag(point),
      clearTouchSelection: () => {
        if (this.touchSelection) this.clearTouchSelection()
      },
      liveInk: () => this.algorithm===goodNotesId && (this.tool==='pen'||this.tool==='highlighter'),
      twoFingerPan: () => this.twoFingerPan,
      setViewport: (view, cursor) => this.setViewport(view, cursor),
      pointerMode: pan => pan || this.tool === 'pan' ? 'pan' : this.tool === 'select' ? 'select'
        : this.tool === 'pen' || this.tool === 'highlighter' ? 'ink' : 'tool',
      begin: sample => this.beginTool(sample),
      nativeEnd: cancelled => this.finishTransform(cancelled),
      key: event => this.handleKey(event),
    })
    // Drain coalesced input before Leafer paints, not on a second frame.
    this.app.tree.on(RenderEvent.END, this.pencil.rendered)
    this.app.on(RenderEvent.CHILD_START, this.input.flush)
    this.setTool(options.tool ?? 'pen')
    if (!options.infinite) this.fitPaper()
  }

  observe(observer: EditorObserver) {
    if (this.observer) throw new Error('An observer is already attached.')
    const start = () => observer.render(true)
    const end = () => observer.render(false)
    observer.document(this.history.current)
    this.observer = observer
    this.app.tree.on(RenderEvent.START, start)
    this.app.tree.on(RenderEvent.END, end)
    return () => {
      if (this.observer !== observer) return
      this.observer = undefined
      if (this.destroyed) return
      this.app.tree.off(RenderEvent.START, start)
      this.app.tree.off(RenderEvent.END, end)
    }
  }

  getSnapshot = (): EditorSnapshot => this.snapshot

  getControlsSnapshot = () => this.controls

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  // Immutable snapshots let persistence compare object identity without cloning the ink on every stroke.
  get committedDocument(): Readonly<NoteDocument> { return this.history.current }

  complete() {
    this.input.complete()
    this.app.editor.closeInnerEditor()
  }

  getViewportBounds() {
    const { x, y, zoom } = this.viewport
    return { x: -x / zoom, y: -y / zoom, width: this.host.clientWidth / zoom, height: this.host.clientHeight / zoom }
  }

  getDocument(): NoteDocument { return structuredClone(this.history.current) }
  exportJSON(space = 2): string { return JSON.stringify(this.history.current, null, space) }

  importDocument(source: string | NoteDocument) {
    const next = parseDocument(source)
    this.checkData(next.objects)
    this.finishInput()
    this.app.editor.cancel()
    this.commit(next)
  }

  registerObject<D extends ObjectData>(definition: ObjectDefinition<D>) {
    if (!definition.type || this.definitions.has(definition.type)) throw new Error('Duplicate or empty object type.')
    const objects = this.history.current.objects.filter(object => object.type === definition.type)
    if (objects.some(object => !definition.validate(object.data))) throw new Error('Existing object data does not match the definition.')
    this.definitions.set(definition.type, definition as unknown as ObjectDefinition)
    if (this.app && objects.length) {
      this.select([])
      for (const object of objects) this.removeNode(object.id)
      this.reconcile()
      this.publish()
    }
  }

  registerTool(tool: DrawingTool) {
    if (!tool.id || tool.id === 'select' || tool.id === 'pan' || this.tools.has(tool.id)) throw new Error('Duplicate or reserved tool ID.')
    this.tools.set(tool.id, tool)
  }

  registerInkAlgorithm(algorithm: InkAlgorithm) {
    if (!algorithm.id || this.algorithms.has(algorithm.id)) throw new Error('Duplicate or empty algorithm ID.')
    this.algorithms.set(algorithm.id, algorithm)
  }

  setTool(id: string) {
    if (id !== 'select' && id !== 'pan' && !this.tools.has(id)) throw new Error('Unknown tool: ' + id)
    if (id !== this.tool) {
      this.finishInput()
      this.app.editor.hoverTarget = undefined
      this.styles.set(this.tool, { color: this.color, size: this.brushSize })
      const style = this.styles.get(id)
      this.color = style?.color ?? '#242735'
      this.brushSize = style?.size ?? 3.5
      this.tool = id
    }
    this.touchSelection = false
    const selecting = id === 'select'
    if (!selecting) this.app.editor.cancel()
    this.app.editor.visible = selecting
    this.app.editor.hittable = selecting
    this.content.hitChildren = id !== 'pen' && id !== 'highlighter'
    this.host.style.cursor = selecting ? 'default' : id === 'pan' ? 'grab' : this.tools.get(id)?.cursor ?? 'crosshair'
    this.publish()
  }

  setNib(nib: EditorSnapshot['nib']) {
    this.finishInput()
    this.nib=nib
    this.publish()
  }

  setInkAlgorithm(id: string) {
    if (!this.algorithms.has(id)) throw new Error('Unknown ink algorithm: ' + id)
    this.finishInput()
    this.algorithm = id
    this.publish()
  }

  setOutline(enabled: boolean) {
    this.outline = enabled
    this.publish()
  }

  setInkOnly(enabled: boolean) {
    this.inkOnly = enabled
    this.publish()
  }

  setTwoFingerPan(enabled: boolean) {
    this.twoFingerPan = enabled
    this.publish()
  }

  setBrush(next: { color?: string; size?: number } & Partial<BrushSettings>) {
    if (next.color !== undefined && !/^#[\da-f]{6}$/i.test(next.color)) throw new Error('Expected a six-digit hex color.')
    if (next.size !== undefined && (!number(next.size) || next.size < 1 || next.size > 80)) throw new Error('Brush size must be from 1 to 80.')
    const brush = { ...this.brush }
    for (const key of Object.keys(defaultBrush) as (keyof BrushSettings)[]) {
      const value = next[key]
      if (value === undefined) continue
      if (!number(value) || value < 0 || value > 1) throw new Error(key + ' must be between 0 and 1.')
      brush[key] = value
    }
    this.brush = Object.freeze(brush)
    this.color = next.color ?? this.color
    this.brushSize = next.size ?? this.brushSize
    this.publish()
  }

  addObject<D extends ObjectData>(draft: Draft<D>): string {
    const object = this.makeObject(draft)
    this.finishInput()
    this.commit({ ...this.history.current, objects: [...this.history.current.objects, object] })
    return object.id
  }

  updateObject(id: string, patch: { transform?: Partial<Transform>; data?: ObjectData }) {
    this.finishInput()
    this.replaceObject(id, patch)
  }

  removeObjects(ids: readonly string[]) {
    this.finishInput()
    const removing = new Set(ids)
    const objects = this.history.current.objects.filter(object => !removing.has(object.id))
    if (objects.length !== this.history.current.objects.length) this.commit({ ...this.history.current, objects })
  }

  select(ids: readonly string[]) {
    const nodes = ids.flatMap(id => {
      const entry = this.nodes.get(id)
      return entry?.node.editable ? [entry.node] : []
    })
    if (nodes.length) {
      this.setTool('select')
      this.app.editor.select(nodes)
    } else this.clearTouchSelection()
  }

  private clearTouchSelection() {
    this.touchSelection = false
    this.app.editor.cancel()
    this.app.editor.visible = this.tool === 'select'
  }

  private touchHit(point: Point) {
    this.app.tree.updateLayout()
    const previous = this.content.hitChildren
    this.content.hitChildren = true
    try {
      const hit = this.app.selector!.getByPoint(point, 4, { target: this.content })
      return hit.path.list.find(leaf => this.ids.has(leaf as IUI)) as IUI | undefined
    } finally { this.content.hitChildren = previous }
  }

  private tap(point: Point) {
    const editor = this.app.editor
    editor.closeInnerEditor()
    editor.hoverTarget = undefined
    const hit = this.touchHit(point)
    if (!hit?.editable) return this.clearTouchSelection()
    this.touchSelection = this.tool !== 'select'
    editor.visible = true
    editor.select(hit)
  }

  private fingerDrag(start: Point): FingerDrag | undefined {
    const editor = this.app.editor
    if (!editor.editing || editor.innerEditing) return
    const { circle, resizePoints } = editor.editBox
    const handle = editor.single ? hitHandle(start, circle, resizePoints) : -1
    if (handle < 0) {
      const hit = this.touchHit(start)
      if (!hit || !editor.hasItem(hit)) return
    }
    const items = editor.list.map(node => ({ node, object: this.getNodeObject(node)! }))
    const { zoom } = this.viewport
    const resize = handle < 0 ? null : handleDrag(items[0].node, items[0].object.transform,
      handle, start, zoom, !!editor.config.lockRatio)
    return {
      move: point => {
        for (const { node, object } of items) {
          this.dirty.add(object.id)
          if (resize) resize(point)
          else node.set({ x: object.transform.x + (point.x - start.x) / zoom,
            y: object.transform.y + (point.y - start.y) / zoom })
        }
        this.app.tree.updateLayout()
        editor.updateEditBox()
      },
      end: cancelled => this.finishTransform(cancelled, false),
    }
  }

  setLockRatio(enabled: boolean) {
    this.app.editor.config.lockRatio = enabled
    this.publish()
  }

  transformSelection(action: 'scale' | 'angle' | 'ratio' | 'reset', value?: number) {
    this.finishInput()
    for (const node of this.app.editor.list) {
      const object = this.getNodeObject(node)
      if (!object) continue
      const t = { ...object.transform }
      const base = object.original ?? identity
      if (action === 'scale' || action === 'reset') {
        const factor = (value ?? 100) / 100
        if (!number(factor) || factor <= 0 || factor > 100) return
        t.scaleY = value && this.app.editor.config.lockRatio
          ? t.scaleY * Math.abs(factor * base.scaleX / t.scaleX) : base.scaleY * factor
        t.scaleX = base.scaleX * factor
      }
      if (action === 'ratio') t.scaleY = base.scaleY * Math.abs(t.scaleX / base.scaleX)
      if (action === 'angle' || action === 'reset') t.rotation = value ?? base.rotation
      if (!validTransform(t)) return
      this.dirty.add(object.id)
      anchored(node, t)
    }
    this.finishTransform(false)
  }

  editObject(id: string) {
    const entry = this.nodes.get(id)
    if (!entry?.node.editable) return
    this.select([id])
    this.app.editor.openInnerEditor(entry.node)
  }

  private contentBounds() {
    if (!this.content.children.length) return
    const { x, y, width, height } = this.content.getBounds('stroke', 'local')
    return { x, y, width, height }
  }

  constrainPaper(paper: Paper) {
    const bounds = this.contentBounds()
    return bounds ? include(paper, bounds) : paper
  }

  includeContent() {
    this.setPaperSize(this.history.current.paper)
  }

  setPaperSize(request: Readonly<Paper>) {
    if (!validPaper(request)) throw new Error('Invalid paper dimensions.')
    this.finishInput()
    const paper = this.constrainPaper(request)
    const previous = this.history.current.paper
    if (paper.width === previous.width && paper.height === previous.height && paper.x === previous.x &&
        paper.y === previous.y && paper.background === previous.background) return
    this.commit({ ...this.history.current, paper })
  }

  trimPaper() {
    const box = this.contentBounds()
    if (!box) return
    this.setPaperSize({ ...this.history.current.paper, x: box.x - 40, y: box.y - 40,
      width: box.width + 80, height: box.height + 80 })
    this.fitPaper()
  }

  setViewport(view: Readonly<Viewport>, cursor?: Point) {
    if (!number(view.x) || !number(view.y) || !number(view.zoom)) throw new Error('Invalid viewport.')
    const zoom = clamp(view.zoom, 0.01, 8)
    let { x, y } = view
    if (this.finite && this.host.clientWidth && this.host.clientHeight) {
      const paper = this.history.current.paper
      const mx = Math.min(96, paper.width * zoom / 2, this.host.clientWidth / 3)
      const my = Math.min(96, paper.height * zoom / 2, this.host.clientHeight / 3)
      x = clamp(x, mx - (paper.x + paper.width) * zoom, this.host.clientWidth - mx - paper.x * zoom)
      y = clamp(y, my - (paper.y + paper.height) * zoom, this.host.clientHeight - my - paper.y * zoom)
    }
    if (this.snapshot && x === this.viewport.x && y === this.viewport.y && zoom === this.viewport.zoom) return
    this.viewport = { x, y, zoom }
    this.stage.set({ x, y, scaleX: zoom, scaleY: zoom })
    // Moving our stage does not trigger a Leafer pointer event.
    if (this.tool === 'select' || this.touchSelection) {
      const editor = this.app.editor
      editor.hoverTarget = undefined
      if (cursor || editor.editing) this.app.tree.updateLayout()
      if (editor.editing) editor.updateEditBox()
      if (cursor && this.tool === 'select' && !editor.innerEditing && !editor.dragging) {
        const hit = this.app.selector!.getByPoint(cursor, 0, { target: this.content })
        const node = hit.path.list.find(leaf => this.ids.has(leaf as IUI)) as IUI | undefined
        if (node?.editable && !editor.hasItem(node)) editor.hoverTarget = node
      }
    }
    this.publishView()
  }

  zoomBy(factor: number, anchor = this.viewportCenter()) {
    if (!number(factor) || factor <= 0) throw new Error('Invalid zoom factor.')
    this.setViewport(zoomAt(this.viewport, anchor, this.viewport.zoom * factor))
  }

  fitPaper(content = false) {
    const box = content && this.contentBounds() || this.history.current.paper
    const center = this.viewportCenter()
    if (!center.x || !center.y) return
    const top = 68, bottom = Math.min(center.y * .8, 184)
    const zoom = clamp(Math.min((center.x * 2 - 88) / box.width, (center.y * 2 - top - bottom) / box.height), .01, 8)
    this.setViewport({ zoom, x: center.x - (box.x + box.width / 2) * zoom,
      y: center.y + (top - bottom) / 2 - (box.y + box.height / 2) * zoom })
  }

  undo(): boolean {
    this.finishInput()
    if (!this.history.undo()) return false
    this.changed()
    return true
  }

  redo(): boolean {
    this.finishInput()
    if (!this.history.redo()) return false
    this.changed()
    return true
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.listeners.clear()
    this.input.destroy()
    this.pencil.destroy()
    this.app.editor.closeInnerEditor()
    this.tiles.destroy()
    this.app.destroy()
    this.restoreHost()
  }

  private viewportCenter(): Point { return { x: this.host.clientWidth / 2, y: this.host.clientHeight / 2 } }

  private finishInput() {
    this.input.cancel()
    this.app.editor.closeInnerEditor()
  }

  private publish() {
    const { paper, objects } = this.history.current
    this.controls = {
      lockRatio: !!this.app.editor.config.lockRatio,
      outline: this.outline, inkOnly: this.inkOnly,
      nib:this.nib, brush: this.brush, twoFingerPan: this.twoFingerPan,
      tool: this.tool, color: this.color, brushSize: this.brushSize, algorithm: this.algorithm,
      selection: this.app.editor.list.flatMap(node => this.ids.get(node) ?? []),
      paper: { ...paper }, objectCount: objects.length,
      revision: this.revision, canUndo: this.history.canUndo, canRedo: this.history.canRedo,
    }
    this.publishView()
  }

  private publishView() {
    this.snapshot = { ...this.controls, viewport: { ...this.viewport } }
    this.listeners.forEach(listener => listener())
  }

  private getNodeObject(node: IUI) { return this.nodes.get(this.ids.get(node) ?? '')?.object }

  private checkData(objects: readonly NoteObject[]) {
    for (const object of objects) {
      const definition = this.definitions.get(object.type)
      if (definition && !definition.validate(object.data)) throw new Error('Invalid data for ' + object.type + '.')
    }
  }

  private makeObject<D extends ObjectData>(draft: Draft<D>, id: string = globalThis.crypto?.randomUUID?.() ?? 'obj-' + Math.random().toString(36).slice(2)) {
    const object = { type: draft.type, id, transform: transformFrom(draft.transform ?? {}), data: draft.data }
    if (!validObject(object)) throw new Error('Invalid object.')
    this.checkData([object])
    const { scaleX, scaleY, rotation } = object.transform
    const original = this.nodes.get(id)?.object.original ?? { scaleX, scaleY, rotation }
    return { ...object, original, data: structuredClone(draft.data) }
  }

  private replaceObject(id: string, patch: { transform?: Partial<Transform>; data?: ObjectData }, keepNode?: IUI) {
    const entry = this.nodes.get(id)
    if (!entry) throw new Error('Unknown object ID: ' + id)
    const next = this.makeObject({
      type: entry.object.type,
      transform: { ...entry.object.transform, ...patch.transform },
      data: patch.data ?? entry.object.data,
    }, id)
    if (keepNode === entry.node) entry.object = next
    this.commit({
      ...this.history.current,
      objects: this.history.current.objects.map(object => object.id === id ? next : object),
    })
  }

  private commit(doc: NoteDocument) {
    this.history.commit(doc)
    this.changed()
  }

  private changed() {
    this.revision++
    this.reconcile()
    if (this.finite) {
      // Keep ink margins, text growth and recropped PDF content inside the same history entry.
      const doc = this.history.current
      const paper = this.constrainPaper(doc.paper)
      if (paper.width !== doc.paper.width || paper.height !== doc.paper.height ||
          paper.x !== doc.paper.x || paper.y !== doc.paper.y) {
        this.history.current = { ...doc, paper }
        if (this.paper.parent) this.paper.set({ x: paper.x, y: paper.y, width: paper.width, height: paper.height })
      }
      this.setViewport(this.viewport)
    }
    this.observer?.document(this.history.current)
    if (this.app.editor.editing) this.app.editor.updateEditBox()
    this.publish()
  }

  private removeNode(id: string) {
    const entry = this.nodes.get(id)
    if (!entry) return
    this.nodes.delete(id)
    this.ids.delete(entry.node)
    entry.node.destroy()
  }

  private reconcile() {
    const { objects, paper } = this.history.current
    const previousSelection = this.app.editor.list.flatMap(node => this.ids.get(node) ?? [])
    const wanted = new Set(objects.map(object => object.id))
    for (const id of this.nodes.keys()) if (!wanted.has(id)) this.removeNode(id)
    objects.forEach((object, index) => {
      let entry = this.nodes.get(object.id)
      if (entry?.object !== object) {
        const sameData = entry?.object.type === object.type && entry.object.data === object.data
        const candidate = sameData ? entry?.definition : this.definitions.get(object.type)
        const definition = sameData || candidate?.validate(object.data) ? candidate : undefined
        if (entry?.object.type === object.type && (sameData || definition && definition === entry.definition && definition.update)) {
          if (!sameData) definition?.update?.(entry.node, object)
          entry.node.set(object.transform)
          entry.object = object
        } else {
          this.removeNode(object.id)
          const node = this.createNode(object, definition)
          entry = { object, node, definition }
          this.ids.set(node, object.id)
          this.nodes.set(object.id, entry)
        }
      }
      if (this.content.children[index] !== entry.node) this.content.addAt(entry.node, index)
    })
    if (this.paper.parent) this.paper.set({ x: paper.x, y: paper.y, width: paper.width, height: paper.height })
    const selection = previousSelection.flatMap(id => {
      const node = this.nodes.get(id)?.node
      return node?.editable ? [node] : []
    })
    const current = this.app.editor.list
    if (current.length !== selection.length || current.some((node, i) => node !== selection[i])) {
      if (selection.length) this.app.editor.select(selection)
      else this.app.editor.cancel()
    }
  }

  private createNode(object: NoteObject, definition?: ObjectDefinition, preview = false) {
    const node = definition?.render(object) ?? new Rect({
      width: 92, height: 54, fill: '#e5e2db', stroke: '#8f8172', dashPattern: [4, 3],
    })
    node.set({ ...object.transform, editable: !preview && definition?.selectable !== false })
    if (definition?.editConfig) node.editConfig = { ...definition.editConfig, editSize: 'scale' }
    if (preview) node.hittable = false
    return node
  }

  private setPreview(draft: Draft | null) {
    const previous = this.preview
    if (draft) {
      const object = { id: '', type: draft.type, transform: transformFrom(draft.transform ?? {}), data: draft.data }
      const update = this.definitions.get(draft.type)?.update
      if (previous?.object.type === draft.type && update) {
        update(previous.node, object)
        previous.node.set(object.transform)
        return
      }
      previous?.node.destroy()
      const node = this.createNode(object, this.definitions.get(draft.type), true)
      this.stage.add(node)
      this.preview = { object, node }
    } else {
      previous?.node.destroy()
      this.preview = undefined
    }
  }

  private beginTool(start: PointerSample): ToolGesture | undefined {
    const paper = this.history.current.paper
    const right = paper.x + paper.width, bottom = paper.y + paper.height
    if (this.finite && (start.x < paper.x || start.x > right || start.y < paper.y || start.y > bottom)) return
    const bounded = (p: PointerSample) => {
      if (this.finite) {
        p.x = clamp(p.x, paper.x, right)
        p.y = clamp(p.y, paper.y, bottom)
      }
      return p
    }
    const additions: NoteObject[] = []
    const hidden = new Map<string, { node: IUI; visible: IUI['visible']; hittable: IUI['hittable'] }>()
    let live=false
    const cleanup = () => {
      if(live) {
        if(additions.length) this.pencil.finish()
        else this.pencil.clear()
      }
      this.setPreview(null)
      hidden.forEach(({ node, visible, hittable }) => node.set({ visible, hittable }))
    }
    const tool = this.tools.get(this.tool)!
    const source = this.algorithms.get(this.algorithm)!
    const trace = this.tool === 'pen' || this.tool === 'highlighter' ? this.observer?.ink(start, source) : undefined
    let gesture: ToolGesture | void
    const finish = (end?: PointerSample) => {
      try {
        if (end) gesture?.end(end)
        else gesture?.cancel?.()
      } finally { cleanup() }
      if (end && (hidden.size || additions.length)) {
        const objects = this.history.current.objects.filter(object => !hidden.has(object.id))
        this.commit({ ...this.history.current, objects: [...objects, ...additions] })
      }
      trace?.finish(end ? additions[0] : undefined)
    }
    try {
      gesture = tool.begin(start, {
        color: this.color, brushSize: this.brushSize, outline: this.outline, inkAlgorithm: trace?.algorithm ?? source,
        brush: this.brush, nib:this.nib, zoom:this.viewport.zoom,
        liveInk: style=>{
          live=true
          return this.pencil.start(start,style,this.viewport)
        },
        preview: draft => this.setPreview(draft),
        add: draft => { additions.push(this.makeObject(draft)) },
        hit: point => this.hitForErase(point),
        erase: id => {
          const entry = this.nodes.get(id)
          if (entry && !hidden.has(id) && this.definitions.get(entry.object.type)?.erasable !== false) {
            const { node } = entry
            hidden.set(id, { node, visible: node.visible, hittable: node.hittable })
            node.set({ visible: false, hittable: false })
          }
        },
      })
    } catch (error) {
      cleanup()
      throw error
    }
    return {
      move: samples => { samples.forEach(bounded); gesture?.move(samples) },
      end: point => finish(bounded(point)),
      cancel: () => finish(),
    }
  }

  private hitForErase(point: Point) {
    const { x, y, zoom } = this.viewport
    this.app.tree.updateLayout()
    const result = this.app.selector!.getByPoint(
      { x: point.x * zoom + x, y: point.y * zoom + y },
      5, { target: this.content, through: true },
    )
    for (const leaf of result.throughPath?.list ?? result.path.list) {
      let node = leaf as IUI | undefined
      while (node && node !== this.content) {
        const object = this.getNodeObject(node)
        if (object && (!this.inkOnly || object.type === 'ink') && this.definitions.get(object.type)?.erasable !== false && node.visible) return object.id
        node = node.parent as IUI | undefined
      }
    }
  }

  // A move alone cannot grow the paper. Keep the whole selection together
  // when its outermost edge reaches a boundary.
  private constrainMove() {
    const paper = this.history.current.paper
    let bounds: Paper | undefined
    for (const id of this.dirty) {
      const entry = this.nodes.get(id)
      if (!entry) continue
      const { node, object: { transform } } = entry
      if (node.rotation !== transform.rotation || node.scaleX !== transform.scaleX || node.scaleY !== transform.scaleY) return
      const box = node.getBounds('stroke', 'local')
      bounds = bounds ? include(bounds, box) : box
    }
    if (!bounds) return
    const dx = clamp(bounds.x, paper.x, paper.x + paper.width - bounds.width) - bounds.x
    const dy = clamp(bounds.y, paper.y, paper.y + paper.height - bounds.height) - bounds.y
    if (!dx && !dy) return
    for (const id of this.dirty) {
      const node = this.nodes.get(id)?.node
      if (node) node.set({ x: (node.x ?? 0) + dx, y: (node.y ?? 0) + dy })
    }
  }

  private finishTransform(cancelled: boolean, native = true) {
    if (native && cancelled) this.app.interaction!.pointerCancel()
    if (!this.dirty.size) return
    if (!cancelled && this.finite) this.constrainMove()
    let changed = false
    const objects = this.history.current.objects.map(object => {
      if (!this.dirty.has(object.id)) return object
      const node = this.nodes.get(object.id)?.node
      if (!node) return object
      const transform = transformFrom(node)
      if (cancelled || !validTransform(transform)) node.set(object.transform)
      else if (Object.keys(identity).some(key => transform[key as keyof Transform] !== object.transform[key as keyof Transform])) {
        changed = true
        return { ...object, transform }
      }
      return object
    })
    this.dirty.clear()
    if (changed) this.commit({ ...this.history.current, objects })
    else this.app.editor.updateEditBox()
  }

  private handleKey(event: KeyboardEvent) {
    const lower = event.key.toLowerCase()
    const command = event.metaKey || event.ctrlKey
    if (command && (lower === 'z' || lower === 'y')) {
      event.preventDefault()
      if (lower === 'y' || event.shiftKey) this.redo()
      else this.undo()
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      this.removeObjects(this.snapshot.selection)
    } else if (event.key === 'Escape') {
      this.select([])
    } else if (!command && !event.altKey) {
      const tools: Record<string, string> = { v: 'select', h: 'pan', p: 'pen', m: 'highlighter', e: 'eraser', r: 'rectangle', o: 'ellipse', t: 'text' }
      if (tools[lower]) this.setTool(tools[lower])
    }
  }
}

export function createEditor(host: HTMLElement, options?: EditorOptions) {
  return new NoteEditor(host, options)
}
