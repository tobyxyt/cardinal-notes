import { darkPaper, watchPaper } from './appearance.js'
import { claimText, locksFor, watchLocks } from '../sync/textLocks.js'
import { startLasso } from './lasso.js'
import { category, readPreferences, savePreferences, type Preferences, type Presets } from './toolPreferences.js'
import { SnapOverlay } from './snapOverlay.js'
import { moveSnap, resizeSnap, rotationSnap, vertexAngle, type Guide } from './transformSnap.js'
import { linked, readSnapping, saveSnapping, snapGesture, snapRadius, resolveLinks, type SnapSettings } from './snapping.js'
import { anchored, handleDrag, hitHandle } from './touchTransform.js'
import { clamp, include } from './paper.js'
import { InkTiles } from './inkTiles.js'
import { cardinalInk, PencilLayer } from './ink/adapter.js'
import { App, Group, Rect, RenderEvent } from 'leafer-ui'
import type { IUI } from 'leafer-ui'
import { EditorEvent, EditorMoveEvent, EditorRotateEvent, EditorScaleEvent, EditorSkewEvent } from '@leafer-in/editor'
import { openText } from './textInput.js'
import { geometryObjects, shapes, isGeometry, lockAspect, bakeSize, vertices, local, world, type ShapeData } from './geometry.js'
import { emptyDocument, History, identity, number, parseDocument, record, sameSpacing, validObject, validPaper, validTransform } from './document.js'
import { pasteBridge, type PastePayload } from '../ipadFields.js'
import { nativePaste, localCopy, writeTransfer, loadImage, readClipboard, readTransfer, writeClipboard, type Box, type Clip, type Pasted, type PastedImage } from './clipboard.js'
import type { NoteDocument, NoteObject, ObjectData, Paper, Point, Transform } from './document.js'
import type { DrawingTool, Draft, InkAlgorithm, ObjectDefinition, PointerSample, ToolGesture } from './extensions.js'
import { attachInput, zoomAt } from './input.js'
import type { FingerDrag, Viewport } from './input.js'
import { arrowSize, bakeTextSize, imageObject, inkObject, inkPaint, type InkData, isText, textObject, type TextData } from './objects.js'
import { builtInTools } from './tools.js'

export interface EditorOptions {
  document?: NoteDocument; tool?: string; infinite?: boolean; externalPaper?: boolean; selectionColor?: string
  history?: History<NoteDocument>
  hidePaste?: () => void
  showPaste?: (point: Point, paste: (payload?: PastePayload) => void) => void
  cardId?: string
  clipboardNotice?: (message: string, localPaste?: () => void) => void
  checkPasteResources?: (objects: NoteObject[]) => Promise<void>
}
export interface EditorSnapshot {
  readonly tool: string
  readonly color: string
  readonly brushSize: number
  readonly shapeStyle: ObjectData
  readonly snapping: SnapSettings
  readonly transforming: boolean
  readonly inkOnly: boolean
  readonly preferences: Preferences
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

const hasPresets = (id: string) => id === 'pen' || id === 'highlighter' || id === 'text'

const newId = () => globalThis.crypto?.randomUUID?.() ?? 'obj-' + Math.random().toString(36).slice(2)

const transformFrom = (node: Partial<Transform>): Transform => ({
  x: node.x ?? 0, y: node.y ?? 0, scaleX: node.scaleX ?? 1, scaleY: node.scaleY ?? 1,
  rotation: node.rotation ?? 0, skewX: node.skewX ?? 0, skewY: node.skewY ?? 0,
})

export class NoteEditor {
  private app: App
  private stage = new Group()
  private content = new Group({ hitSelf: false })
  private tiles: InkTiles
  private paper = new Rect({ fill: '#fffefa', stroke: '#c4c5c0', strokeWidth: 1, hittable: false })
  private history: History<NoteDocument>
  private input: ReturnType<typeof attachInput>
  private definitions = new Map<string, ObjectDefinition>()
  private tools = new Map(builtInTools.map(tool => [tool.id, tool]))
  private nodes = new Map<string, Mounted>()
  private ids = new WeakMap<IUI, string>()
  private listeners = new Set<() => void>()
  private snapshot!: EditorSnapshot
  private controls!: Omit<EditorSnapshot, "viewport">
  private revision = 0
  private tool = 'pen'
  private preferences = readPreferences()
  private color = this.preferences.pen.color
  private brushSize = this.preferences.pen.size
  private styles = new Map<string, { color: string; size: number }>()
  private snapping = readSnapping()
  private overlay: SnapOverlay
  private bypassSnap = false
  private pointerType = 'mouse'
  private resizeMagnet?: ReturnType<typeof resizeSnap>
  private moveMagnet?: ReturnType<typeof moveSnap>
  private angleMagnet?: ReturnType<typeof rotationSnap>
  private hasLinks = false
  private previewedLinks = new Set<string>()
  private previewingShape = false
  private resizePreviews = new Map<IUI, { shape: IUI; opacity: IUI['opacity'] }>()
  private shapeStyles = new Map<string, ObjectData>()
  private readonly cardId: string
  private stopLocks?: () => void
  private lockMarkers: HTMLElement[] = []
  private editingId?: string
  private textInput?: ReturnType<typeof openText>
  private press?: Point
  private lastTap?: { id: string; time: number }
  private transforming = false
  private inkOnly = false
  private nib: EditorSnapshot['nib']='fountain'
  private pencil: PencilLayer
  private touchSelection = false
  private finite: boolean
  private viewport: Viewport = { x: 0, y: 0, zoom: 1 }
  private preview?: Mounted
  private dirty = new Set<string>()
  private restoreHost: () => void
  private readonly stopPaper: () => void
  private destroyed = false
  private observer?: EditorObserver
  private readonly clipboardNotice: NonNullable<EditorOptions['clipboardNotice']>
  private readonly checkPasteResources?: EditorOptions['checkPasteResources']

  constructor(private host: HTMLElement, options: EditorOptions = {}) {
    this.tiles = new InkTiles(this.content, node => this.getNodeObject(node), () => this.dirty.size > 0 || this.previewingShape, !!options.externalPaper)
    this.overlay = new SnapOverlay(host)
    this.finite = !options.infinite
    this.pencil=new PencilLayer(host)
    this.cardId = options.cardId ?? ''
    this.clipboardNotice = options.clipboardNotice ?? (() => {})
    this.checkPasteResources = options.checkPasteResources
    this.history = options.history ?? new History(options.document ? parseDocument(options.document) : emptyDocument())
    for (const shape of geometryObjects) this.registerObject(shape as ObjectDefinition)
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
        editSize: 'scale', keyEvent: false, skewable: false, rotateGap: 0, lockRatio: true,
        beforeMove: ({ target,x,y }) => {
          const object = this.getNodeObject(target)
          if (!object) return
          const left = target.x ?? 0, top = target.y ?? 0
          const result = this.snapMove(object,{ x:left+x,y:top+y })
          return { x:result.x-left,y:result.y-top }
        },
        beforeScale: ({ target, origin, scaleX, scaleY }) => {
          const object = this.getNodeObject(target)
          if (!object || typeof origin === 'string') return
          const x = target.scaleX ?? 1, y = target.scaleY ?? 1
          const next = this.snapResize(object,origin,x*scaleX,y*scaleY,
            this.lockedAspect(object) || this.input.shiftHeld())
          return { scaleX:next.scaleX/x, scaleY:next.scaleY/y }
        },
        beforeRotate: ({ target,rotation }) => {
          const object = this.getNodeObject(target)
          if (!object) return
          const start = target.rotation ?? 0
          return this.snapRotation(object,start+rotation)-start
        },
        rotatePoint: { width: 10, height: 10, cornerRadius: 5 },
        circleMargin: 28,
        stroke: options.selectionColor ?? '#655ab0',
        beforeSelect: ({ target }) => !target || this.tool === 'select' || this.touchSelection,
        beforeEditInner: ({ target }) => {
          if (this.tool !== 'select') return false
          const object = this.getNodeObject(target)
          if (object && isText(object.type)) this.startText(this.press, object)
          else if (object) this.editObject(object.id)
          return false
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
      this.setTransforming(true)
      this.previewResize()
      this.previewConnections()
    })
    this.reconcile()
    const repaint = () => {
      if (this.paper.parent) this.paper.fill = darkPaper() ? '#20232b' : '#fffefa'
      for (const { object, node, definition } of this.nodes.values()) {
        if (object.type === 'ink') node.set(inkPaint(object.data as InkData))
        else if (isText(object.type) || isGeometry(object.type)) definition?.update?.(node, object)
      }
      this.textInput?.repaint()
      this.tiles.invalidatePaint()
    }
    if (this.paper.parent && darkPaper()) this.paper.fill = '#20232b'
    this.stopPaper = watchPaper(repaint)
    // External objects (PDF regions) still have placeholder bounds at this point.
    this.hasLinks = this.history.current.objects.some(linked)
    this.input = attachInput(host, {
      getViewport: () => this.viewport,
      tap: point => this.tap(point),
      cancelHold: options.hidePaste,
      hold: options.showPaste && (point => {
        const { x, y, zoom } = this.viewport
        const at = { x: (point.x - x) / zoom, y: (point.y - y) / zoom }
        const p = this.history.current.paper
        if (at.x < p.x || at.y < p.y || at.x > p.x + p.width || at.y > p.y + p.height) return false
        if (this.touchHit(point) || this.insideGroup(point)) return false
        this.lastTap = undefined
        options.showPaste!(point, payload => void this.pasteFromClipboard(at, payload))
        return true
      }),
      hover: point => this.overlay.hover(point),
      bypass: value => {
        if (this.bypassSnap === value) return
        this.bypassSnap = value
        this.clearGuides()
        this.updatePorts()
      },
      fingerDrag: point => {
        this.pointerType = 'touch'
        return this.fingerDrag(point)
      },
      preparePointer: (point,type) => {
        this.pointerType = type
        this.press = point
        this.textInput?.close()
        if (this.touchSelection && !isGeometry(this.tool)) this.clearTouchSelection()
      },
      liveInk: () => (this.tool==='pen'||this.tool==='highlighter'),
      twoFingerPan: () => this.preferences.twoFingerPan,
      setViewport: (view, cursor, focus) => this.setViewport(view, cursor, focus),
      pointerMode: (pan, type, point) => pan || this.tool === 'pan' ? 'pan'
        : type === 'pen' && this.useLasso(point) ? 'tool' : this.tool === 'select' ? 'select'
        : this.tool === 'pen' || this.tool === 'highlighter' ? 'ink' : 'tool',
      begin: sample => this.beginTool(sample),
      nativeEnd: (cancelled, up) => {
        const click = !cancelled && !this.dirty.size && up && this.press &&
          Math.hypot(up.x-this.press.x,up.y-this.press.y) < 5
        this.finishTransform(cancelled)
        if (click && !this.textInput) this.hitArrow(up)
      },
      key: event => this.handleKey(event),
      clipboard: event => this.handleClipboard(event),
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
    this.textInput?.close()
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
    if (this.textInput || this.transforming || this.previewingShape || this.dirty.size)
      throw new Error('等待本机编辑保存。')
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
      this.followConnections()
      this.publish()
    }
  }

  registerTool(tool: DrawingTool) {
    if (!tool.id || tool.id === 'select' || tool.id === 'pan' || this.tools.has(tool.id)) throw new Error('Duplicate or reserved tool ID.')
    this.tools.set(tool.id, tool)
  }

  setTool(id: string) {
    if (id !== 'select' && id !== 'pan' && !this.tools.has(id)) throw new Error('Unknown tool: ' + id)
    this.textInput?.close()
    if (id !== this.tool) {
      this.finishInput()
      this.app.editor.hoverTarget = undefined
      if (!hasPresets(this.tool)) this.styles.set(this.tool, { color: this.color, size: this.brushSize })
      const style = hasPresets(id) ? this.preferences[id] : this.styles.get(id)
      this.color = style?.color ?? '#242735'
      this.brushSize = style?.size ?? 3.5
      const filterChanged = this.preferences.excluded.length && (id === 'select' || this.tool === 'select')
      this.tool = id
      if (filterChanged) this.applySelectionFilter()
    }
    this.touchSelection = false
    this.app.editor.config.resizeable = this.app.editor.config.rotateable = id !== 'line'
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

  private get shapeStyle(): ObjectData {
    return this.shapeStyles.get(this.tool) ?? (this.tool === 'line'
      ? { start: 'none', end: 'none', pattern: 'solid' }
      : { fill: false, outline: true })
  }

  setShapeStyle(patch: ObjectData) {
    this.shapeStyles.set(this.tool, { ...this.shapeStyle, ...patch })
    this.publish()
  }

  setSnapping(patch: Partial<SnapSettings>) {
    this.snapping = { ...this.snapping, ...patch }
    saveSnapping(this.snapping)
    this.publish()
  }

  private nodeBounds = (id: string) => this.nodes.get(id)?.node.boxBounds

  private updatePorts() {
    this.overlay.update(this.history.current,this.nodeBounds,this.snapping,this.viewport,
      this.tool === 'line' && !this.bypassSnap && !this.transforming)
  }

  private showGuides = (guides: Guide[], hit?: Point) => this.overlay.show(this.viewport,guides,hit)

  private snapMove(object: NoteObject, point: Point) {
    if (this.bypassSnap || object.type === 'ink') return point
    this.moveMagnet ??= moveSnap(object,this.history.current.objects,this.nodeBounds,
      id => this.nodes.get(id)?.node.getBounds('box','local'),this.snapping,this.pointerType,this.viewport.zoom,this.showGuides)
    return this.moveMagnet?.(point) ?? point
  }

  private lockedAspect(object: NoteObject) {
    return shapes.includes(object.type) ? lockAspect(object.type) : !!this.app.editor.config.lockRatio
  }

  private snapResize(object: NoteObject, origin: Point, scaleX: number, scaleY: number, locked: boolean) {
    if (this.bypassSnap || object.type === 'ink' || !this.snapping.enabled || !this.snapping.align) return { scaleX,scaleY }
    this.resizeMagnet ??= resizeSnap(object,this.history.current.objects,this.nodeBounds,
      snapRadius(this.snapping,this.pointerType,this.viewport.zoom),this.showGuides)
    return this.resizeMagnet(origin,scaleX,scaleY,locked)
  }

  private snapRotation(object: NoteObject, angle: number) {
    if (this.bypassSnap || object.type === 'ink') return angle
    this.angleMagnet ??= rotationSnap(object,this.nodeBounds(object.id)!,this.snapping,this.showGuides)
    return this.angleMagnet(angle)
  }

  beginSnap(pointer: string, exclude = '') {
    this.app.tree.updateLayout()
    const snap = snapGesture(this.history.current.objects, this.nodeBounds, this.snapping, this.viewport, pointer, exclude,
      (points, hit, angle) => this.overlay.show(this.viewport,hit && angle !== undefined ? [{at:hit,angle}] : [],
        hit,this.snapping.display === 'hidden' ? [] : points))
    return (p: Point, origin?: Point) => this.bypassSnap ? { point:p,link:null } : snap(p,origin)
  }

  beginVertexSnap(object: NoteObject, index: number, pointer: string) {
    const points = vertices(object.type,object.data as ShapeData)
    const triangle = object.type === 'triangle'
    const t = object.transform
    const origins = triangle ? points.filter((_,i) => i !== index) : [points[3-index]]
    const angle = vertexAngle(origins.map(p => world(t,p)),this.snapping,this.showGuides,
      snapRadius(this.snapping,pointer,this.viewport.zoom),triangle ? undefined : t)
    const snap = this.beginSnap(pointer,object.id)
    return (point: Point) => {
      this.clearGuides()
      if (this.bypassSnap) return point
      // Only the sloping side can turn. Its upper vertex stays on the top base.
      if (!triangle) point = world(t,{ x:local(t,point).x,y:0 })
      if (this.snapping.geometry) {
        const match = snap(point)
        if (match.point !== point) {
          if (triangle || Math.abs(local(t,match.point).y) < 1e-6) return match.point
          this.clearGuides()
        }
      }
      return angle(point)
    }
  }

  clearGuides() { this.overlay.clear() }

  // Leafer needs the original scaled node for its drag math. Paint a sibling
  // with the final dimensions so even a one-axis resize keeps a uniform stroke.
  private previewResize() {
    for (const id of this.dirty) {
      const entry = this.nodes.get(id)
      if (!entry || !shapes.includes(entry.object.type)) continue
      const { node, object, definition } = entry
      const transform = transformFrom(node)
      if (!validTransform(transform)) continue
      let preview = this.resizePreviews.get(node)
      if (!preview && transform.scaleX === object.transform.scaleX && transform.scaleY === object.transform.scaleY) continue
      const next = bakeSize({ ...object, transform })
      if (!preview) {
        const shape = this.createNode(next, definition, true)
        preview = { shape, opacity: node.opacity }
        this.resizePreviews.set(node, preview)
        this.content.addAt(shape, this.content.children.indexOf(node)+1)
        node.opacity = 0
      } else {
        definition?.update?.(preview.shape,next)
        preview.shape.set(next.transform)
      }
    }
  }

  private clearResizePreviews() {
    for (const [node, { shape, opacity }] of this.resizePreviews) {
      node.opacity = opacity
      shape.destroy()
    }
    this.resizePreviews.clear()
  }

  // Keep the document immutable during drag. The committed pass below folds
  // all affected lines into the same undo entry as the edited target.
  private previewConnections(preview?: NoteObject) {
    if (!this.hasLinks) return
    const objects = this.history.current.objects.map(o => {
      if (preview?.id === o.id) return preview
      const node = this.dirty.has(o.id) && this.nodes.get(o.id)?.node
      return node ? { ...o, transform: transformFrom(node) } : o
    })
    const updated = new Set<string>()
    for (const [id, line] of resolveLinks(objects, this.nodeBounds)) {
      if (preview?.id === id || this.dirty.has(id)) continue
      const entry = this.nodes.get(id)!
      if (line === entry.object && !this.previewedLinks.has(id)) continue
      if (line !== entry.object) updated.add(id)
      entry.definition?.update?.(entry.node, line)
      entry.node.set(line.transform)
    }
    this.previewedLinks = updated
  }

  private followConnections() {
    this.previewedLinks.clear()
    const doc = this.history.current
    this.hasLinks = doc.objects.some(linked)
    if (!this.hasLinks) return
    this.app.tree.updateLayout()
    const resolved = resolveLinks(doc.objects, this.nodeBounds)
    let changed = false
    const objects = doc.objects.map(o => {
      const line = resolved.get(o.id)
      if (!line || line === o) return o
      changed = true
      return line
    })
    if (changed) {
      this.history.current = { ...doc, objects }
      this.reconcile()
    }
  }

  setInkOnly(enabled: boolean) {
    this.inkOnly = enabled
    this.publish()
  }

  setPreferences(patch: Partial<Pick<Preferences, 'lasso' | 'excluded' | 'twoFingerPan' | 'eraserDiameter'>>) {
    this.finishInput()
    this.preferences = { ...this.preferences, ...patch }
    if (patch.excluded) this.applySelectionFilter()
    savePreferences(this.preferences)
    this.publish()
  }

  private applySelectionFilter() {
    this.app.editor.hoverTarget = undefined
    for (const { node, object, definition } of this.nodes.values()) {
      const allowed = this.tool !== 'select' || !this.preferences.excluded.includes(category(object))
      node.hittable = allowed
      node.editable = allowed && definition?.selectable !== false
    }
    const selected = this.app.editor.list
    if (selected.some(n => !n.editable)) this.app.editor.select(selected.filter(n => n.editable))
  }

  setPresets(presets: Presets) {
    if (!hasPresets(this.tool)) return
    this.preferences = { ...this.preferences, [this.tool]: presets }
    savePreferences(this.preferences)
    this.color = presets.color
    this.brushSize = presets.size
    this.publish()
  }

  setBrush(next: { color?: string; size?: number }) {
    if (next.color !== undefined && !/^#[\da-f]{6}$/i.test(next.color)) throw new Error('Expected a six-digit hex color.')
    if (next.size !== undefined && (!number(next.size) || next.size < .5 || next.size > 80)) throw new Error('Brush size must be from 0.5 to 80.')
    this.color = next.color ?? this.color
    this.brushSize = next.size ?? this.brushSize
    if (hasPresets(this.tool)) {
      const { colors, sizes } = this.preferences[this.tool]
      return this.setPresets({ color: this.color, size: this.brushSize,
        colors: colors.includes(this.color) ? colors : [...colors, this.color],
        sizes: sizes.includes(this.brushSize) ? sizes : [...sizes, this.brushSize] })
    }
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

  recolorSelectedInk(color: string) {
    this.finishInput()
    const ids = new Set(this.snapshot.selection)
    const objects = this.history.current.objects.map(o => o.type === 'ink' && ids.has(o.id) && o.data.color !== color
      ? this.makeObject({ ...o, data: { ...o.data, color } }, o.id) : o)
    if (objects.some((o,i) => o !== this.history.current.objects[i])) this.commit({ ...this.history.current, objects })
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
      return entry?.node.editable && !this.preferences.excluded.includes(category(entry.object)) ? [entry.node] : []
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

  private choose(hit?: IUI) {
    const editor = this.app.editor
    editor.hoverTarget = undefined
    if (!hit?.editable) return this.clearTouchSelection()
    this.touchSelection = this.tool !== 'select'
    editor.visible = true
    editor.select(hit)
  }

  private hitArrow(point: Point, hit = this.touchHit(point)) {
    const object = hit && this.getNodeObject(hit)
    if (object?.type !== 'link') return false
    const { x, y, zoom } = this.viewport
    const p = local(object.transform, { x: (point.x-x)/zoom, y: (point.y-y)/zoom })
    const size = arrowSize(object.data as TextData)
    if (p.x < 0 || p.y < 0 || p.x >= size || p.y >= size) return false
    this.lastTap = undefined
    this.activate(object.id)
    return true
  }

  private tap(point: Point) {
    this.textInput?.close()
    const hit = this.touchHit(point)
    const object = hit && this.getNodeObject(hit)
    const time = performance.now()
    const repeat = this.lastTap && this.lastTap.id === object?.id && time - this.lastTap.time < 400
    this.lastTap = object ? { id: object.id, time } : undefined
    if (this.tool === 'pan' || this.hitArrow(point, hit)) return
    if (this.tool === 'text' || this.tool === 'select' && repeat && isText(object?.type)) {
      this.startText(point, isText(object?.type) ? object : undefined)
    } else if (repeat && object && this.tool === 'select' && this.nodes.get(object.id)?.definition?.activate) {
      this.lastTap = undefined
      this.editObject(object.id)
    } else this.choose(hit)
  }

  private startText(point?: Point, object?: NoteObject) {
    this.textInput?.close()
    if (object && locksFor(this.cardId).some(l => l.object === object.id)) {
      this.clipboardNotice('另一台设备正在编辑该文字，请稍后再试。')
      return
    }
    const { x, y, zoom } = this.viewport
    const transform = object?.transform ?? { ...identity, x: (point!.x-x)/zoom, y: (point!.y-y)/zoom }
    const p = this.history.current.paper
    if (!object && this.finite && (transform.x < p.x || transform.y < p.y || transform.x > p.x+p.width || transform.y > p.y+p.height)) return
    const data: TextData = object ? object.data as TextData : { text: '', fontSize: this.brushSize, color: this.color }
    const entry = object && this.nodes.get(object.id)
    this.clearTouchSelection()
    if (entry) entry.node.visible = false
    const link = object?.type === 'link'
    const origin = link ? { ...transform, ...world(transform, { x: arrowSize(data), y: 0 }) } : transform
    const id = object?.id ?? newId()
    this.editingId = id
    const release = this.cardId ? claimText(this.cardId, id) : undefined
    let previous = data.text
    let grouped = false
    this.textInput = openText(this.host, data, origin, this.viewport, point, (text, final) => {
      if (final) {
        this.textInput = undefined
        this.editingId = undefined
        const current = this.nodes.get(id)
        if (current) current.node.visible = true
      }
      try {
        // Clearing the field during replacement must not publish a transient deletion.
        if (text === previous || (!text && !final)) return
        const doc = this.history.current
        const current = this.nodes.get(id)?.object
        const next = text || link ? this.makeObject({
          type: object?.type ?? 'text', transform, data: { ...data, text },
        }, id) : undefined
        const objects = !next ? doc.objects.filter(o => o.id !== id) :
          current ? doc.objects.map(o => o.id === id ? next : o) : [...doc.objects, next]
        // A whole typing session is one undo step, including after a remote rebase.
        if (grouped) this.history.current = { ...doc, objects }
        else this.history.commit({ ...doc, objects })
        grouped = true
        previous = text
        this.changed()
      } finally {
        if (final) release?.()
      }
    })
  }

  private showLocks() {
    const locks = locksFor(this.cardId)
    if (locks.some(l => l.object === this.editingId)) {
      // The gesture can precede the server decision. Keep any local typing as
      // a normal revision so the three-way merge can flag a conflict.
      this.textInput?.close()
      this.clipboardNotice('另一台设备正在编辑该文字，已保留本机输入。')
    }
    for (const marker of this.lockMarkers) marker.remove()
    this.lockMarkers = []
    const { x, y, zoom } = this.viewport
    for (const lock of locks) {
      const entry = this.nodes.get(lock.object)
      if (!entry) continue
      const t = entry.object.transform
      const bounds = this.textBounds(lock.object)!
      const marker = document.createElement('div')
      marker.className = 'card-text-lock'
      marker.dataset.owner = lock.platform + ' 编辑中'
      marker.dataset.platform = lock.platform
      Object.assign(marker.style, {
        width: bounds.width * zoom * Math.abs(t.scaleX) + 'px',
        height: bounds.height * zoom * Math.abs(t.scaleY) + 'px',
        transform: 'translate(' + (x+t.x*zoom) + 'px,' + (y+t.y*zoom) + 'px) rotate(' + t.rotation + 'deg)',
      })
      this.host.append(marker)
      this.lockMarkers.push(marker)
    }
  }

  private insideGroup(point: Point) {
    if (!this.app.editor.multiple) return false
    const box = this.selectionBounds()
    return !!box && point.x >= box.x && point.x <= box.x + box.width &&
      point.y >= box.y && point.y <= box.y + box.height
  }

  private fingerDrag(start: Point): FingerDrag | undefined {
    const editor = this.app.editor
    if (this.tool === 'line') {
      const hit = this.touchHit(start)
      if (!hit || this.getNodeObject(hit)?.type === 'ink') return
      if (!editor.hasItem(hit)) this.choose(hit)
    }
    if (editor.innerEditing || (!editor.editing && this.tool !== 'select')) return
    const { circle, resizePoints } = editor.editBox
    const type = editor.editing && editor.single && this.getNodeObject(editor.list[0])?.type
    const handle = this.tool !== 'line' && editor.editing && type !== 'line' ? hitHandle(start, circle, resizePoints) : -1
    if (handle >= 0 && editor.multiple) {
      const box = this.selectionBounds()!
      const x = box.x + box.width / 2, y = box.y + box.height / 2
      const angle = (p: Point) => Math.atan2(p.y - y, p.x - x)
      const radius = (p: Point) => Math.max(4, Math.hypot(p.x - x, p.y - y))
      let previous = start
      return {
        move: point => {
          if (handle === 8) editor.rotateOf('center', (angle(point) - angle(previous)) * 180 / Math.PI)
          else editor.scaleOf('center', radius(point) / radius(previous))
          previous = point
          editor.updateEditBox()
        },
        end: cancelled => this.finishTransform(cancelled, false),
      }
    }
    if (handle < 0 && !this.insideGroup(start)) {
      const hit = this.touchHit(start)
      if (!hit) return
      if (!editor.hasItem(hit)) {
        // An arrow-only link has no label to tap for selection. A finger drag
        // can pick it up directly without activating the destination.
        const object = this.getNodeObject(hit)
        if (this.tool !== 'select' || object?.type !== 'link' || object.data.text) return
        this.choose(hit)
      }
    }
    const items = editor.list.map(node => ({ node, object: this.getNodeObject(node)! }))
    const { zoom } = this.viewport
    const resize = handle < 0 ? null : handleDrag(items[0].node, items[0].object.transform,
      handle, start, zoom, this.lockedAspect(items[0].object),
      (anchor,x,y,locked) => this.snapResize(items[0].object,anchor,x,y,locked),
      angle => this.snapRotation(items[0].object,angle))
    return {
      move: point => {
        this.setTransforming(true)
        for (const { node, object } of items) {
          this.dirty.add(object.id)
          if (resize) resize(point)
          else {
            const position = { x:object.transform.x + (point.x-start.x)/zoom,y:object.transform.y + (point.y-start.y)/zoom }
            node.set(items.length === 1 ? this.snapMove(object,position) : position)
          }
        }
        if (resize) this.previewResize()
        this.previewConnections()
        this.app.tree.updateLayout()
        editor.updateEditBox()
      },
      end: cancelled => this.finishTransform(cancelled, false),
    }
  }

  transformSelection(action: 'scale' | 'angle', value?: number) {
    this.finishInput()
    for (const node of this.app.editor.list) {
      const object = this.getNodeObject(node)
      if (!object) continue
      const t = { ...object.transform }
      const base = object.original ?? identity
      if (action === 'scale') {
        const factor = (value ?? 100) / 100
        if (!number(factor) || factor <= 0 || factor > 100) return
        t.scaleY = value && this.app.editor.config.lockRatio
          ? t.scaleY * Math.abs(factor * base.scaleX / t.scaleX) : base.scaleY * factor
        t.scaleX = base.scaleX * factor
      }
      if (action === 'angle') t.rotation = value ?? base.rotation
      if (!validTransform(t)) return
      this.dirty.add(object.id)
      anchored(node, t)
    }
    this.finishTransform(false)
  }

  editObject(id: string) {
    const entry = this.nodes.get(id)
    if (entry && isText(entry.object.type)) this.startText(undefined, entry.object)
    else this.activate(id)
  }

  private activate(id: string) {
    const entry = this.nodes.get(id)
    if (entry?.definition?.activate) {
      entry.definition.activate(structuredClone(entry.object), { updateData: data => {
        if (this.nodes.has(id)) this.updateObject(id, { data })
      } })
    }
  }

  textWidth(id: string) {
    return Math.max(12, this.textBounds(id)?.textWidth ?? 0)
  }

  textBounds(id: string) {
    const entry = this.nodes.get(id)
    if (!entry) return
    this.app.tree.updateLayout()
    const { width, height } = entry.node.boxBounds
    const padding = entry.object.type === 'link' ? arrowSize(entry.object.data as TextData) : 0
    return { width, height, textWidth: width - padding }
  }

  selectionBounds() {
    this.app.tree.updateLayout()
    let bounds: Paper | undefined
    for (const node of this.app.editor.list) {
      const b = node.getBounds('stroke', 'world')
      bounds = bounds ? include(bounds, b) : b
    }
    return bounds
  }

  // Preview parameter handles on the mounted node. Only the release enters
  // document history, so a long drag still undoes and persists as one edit.
  previewGeometry(id: string, preview?: NoteObject) {
    const entry = this.nodes.get(id)
    if (!entry || !(isGeometry(entry.object.type) || isText(entry.object.type))) return
    this.previewingShape = !!preview
    const value = preview ?? entry.object
    entry.definition?.update?.(entry.node, value)
    entry.node.set(value.transform)
    this.app.tree.updateLayout()
    this.previewConnections(value)
    this.app.editor.updateEditBox()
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
        paper.y === previous.y && paper.background === previous.background && sameSpacing(paper, previous)) return
    this.commit({ ...this.history.current, paper })
  }

  // Shift only the sheet boundary to contain existing notes at their original coordinates.
  applyPaperSize(width: number, height: number) {
    this.finishInput()
    const previous = this.history.current.paper
    const box = this.contentBounds()
    if (box && (box.width > width || box.height > height)) return false
    const x = box ? clamp(previous.x, box.x + box.width - width, box.x) : previous.x
    const y = box ? clamp(previous.y, box.y + box.height - height, box.y) : previous.y
    this.setPaperSize({ ...previous, x, y, width, height })
    this.fitPaper()
    return true
  }

  trimPaper() {
    const box = this.contentBounds()
    if (!box) return
    this.setPaperSize({ ...this.history.current.paper, x: box.x - 40, y: box.y - 40,
      width: box.width + 80, height: box.height + 80 })
    this.fitPaper()
  }

  setViewport(view: Readonly<Viewport>, cursor?: Point, zoomFocus?: Point) {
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
    if (zoom !== this.viewport.zoom) this.tiles.zoomChanged(zoomFocus ?? cursor)
    this.viewport = { x, y, zoom }
    this.textInput?.place(this.viewport)
    if (this.lockMarkers.length) this.showLocks()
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
    if (cursor) this.overlay.hover(cursor)
  }

  zoomBy(factor: number, anchor = this.viewportCenter()) {
    if (!number(factor) || factor <= 0) throw new Error('Invalid zoom factor.')
    this.setViewport(zoomAt(this.viewport, anchor, this.viewport.zoom * factor), undefined, anchor)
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

  /** Selected objects in stacking order, detached from the document. */
  copySelection(): Clip | undefined {
    this.finishInput()
    const ids = new Set(this.controls.selection)
    const objects = this.history.current.objects.filter(o => ids.has(o.id))
    if (!objects.length) return
    this.app.tree.updateLayout()
    let bounds: Box | undefined
    for (const { id } of objects) {
      const b = this.nodes.get(id)?.node.getBounds('stroke', 'local')
      if (b) bounds = bounds ? include(bounds, b) : { x: b.x, y: b.y, width: b.width, height: b.height }
    }
    const text = objects.flatMap(o => isText(o.type) && o.data.text ? [String(o.data.text)] : []).join('\n')
    return { objects: structuredClone(objects), bounds: bounds!, text }
  }

  // One history entry with fresh IDs. Connectors keep links inside the copied
  // set and release the rest where they are. Resource references stay in data.
  private paste(clip: Clip, at?: Point): string[] {
    this.finishInput()
    const doc = this.history.current
    const ids = new Map<string, string>()
    const sources = clip.objects
    for (const o of sources) {
      if (!validObject(o) || ids.has(o.id) || !this.definitions.get(o.type)?.validate(o.data)) return []
      ids.set(o.id, newId())
    }
    if (!sources.length) return []
    const view = this.getViewportBounds(), b = clip.bounds
    const step = 24 / this.viewport.zoom
    const fit = (position: number, size: number, start: number, space: number) =>
      size > space || position + size <= start || position >= start + space
        ? start + (space-size)/2 : clamp(position,start,start+space-size)
    let dx = at ? at.x - b.width/2 - b.x : fit(b.x,b.width,view.x,view.width) - b.x
    let dy = at ? at.y - b.height/2 - b.y : fit(b.y,b.height,view.y,view.height) - b.y
    const [first] = sources
    const peers = doc.objects.filter(o => o.type === first.type)
    const taken = (x: number,y: number) => peers.some(o =>
      Math.abs(o.transform.x - first.transform.x - x) < .5 && Math.abs(o.transform.y - first.transform.y - y) < .5)
    // Try the opposite direction at an edge, without moving any member
    // independently or changing the scale of oversized groups.
    if (!at && taken(dx,dy)) {
      outer: for (let i = 1; i <= 100; i++) {
        for (const [sx,sy] of [[1,1],[-1,-1],[-1,1],[1,-1],[1,0],[0,1],[-1,0],[0,-1]]) {
          const x = b.width >= view.width ? dx : clamp(b.x+dx+sx*i*step,view.x,view.x+view.width-b.width)-b.x
          const y = b.height >= view.height ? dy : clamp(b.y+dy+sy*i*step,view.y,view.y+view.height-b.height)-b.y
          if (!taken(x,y)) { dx = x; dy = y; break outer }
        }
      }
    }
    const pasted = sources.map(({ id, type, transform, original, data }) => {
      const copy = structuredClone(data)
      for (const key of ['startLink', 'endLink']) {
        const link = copy[key]
        if (record(link) && typeof link.id === 'string') copy[key] = ids.has(link.id) ? { ...link, id: ids.get(link.id)! } : null
      }
      const { scaleX, scaleY, rotation } = transform
      return { id: ids.get(id)!, type, data: copy,
        original: original ? { ...original } : { scaleX, scaleY, rotation },
        transform: { ...transform, x: transform.x + dx, y: transform.y + dy } }
    })
    this.commit({ ...doc, objects: [...doc.objects, ...pasted] })
    const created = pasted.map(o => o.id)
    this.select(created)
    return created
  }

  pasteText(text: string, at?: Point) {
    const value = text.replace(/\r\n?/g, '\n')
    if (!value) return
    const { size, color } = this.preferences.text
    const view = this.getViewportBounds()
    const long = value.split('\n').some(line => line.length > 60)
    const width = long ? Math.min(480, view.width * .8) : undefined
    const id = this.addObject({ type: 'text', data: { text: value, fontSize: size, color, ...(width ? { width } : {}) },
      transform: at ?? { x: view.x + view.width / 2 - (width ?? 0) / 2, y: view.y + view.height / 2 - size } })
    this.select([id])
    return id
  }

  pasteImage({ url, width, height }: PastedImage, at?: Point) {
    const view = this.getViewportBounds()
    const scale = Math.min(1, view.width * .7 / width, view.height * .7 / height)
    const id = this.addObject({ type: 'image', data: { url, width, height }, transform: {
      x: (at?.x ?? view.x + view.width/2) - width * scale/2,
      y: (at?.y ?? view.y + view.height/2) - height * scale/2, scaleX: scale, scaleY: scale,
    } })
    this.select([id])
    return id
  }

  async copy(cut = false) {
    const clip = this.copySelection()
    if (!clip) return
    this.clipboardNotice('')
    const revision = this.revision
    try {
      const current = await writeClipboard(clip)
      if (!cut || this.destroyed) return
      if (!current || revision !== this.revision) {
        this.clipboardNotice('操作期间内容已更改，未删除原对象。')
        return
      }
      if (this.host.ownerDocument.activeElement?.closest('.object-toolbar')) this.host.focus({ preventScroll:true })
      this.removeObjects(clip.objects.map(o => o.id))
    } catch {
      if (!this.destroyed) this.offerLocalPaste(cut ? '剪切失败，原对象已保留。' : '无法写入系统剪贴板。')
    }
  }

  // Permission failures require explicit confirmation before using the local copy.
  private offerLocalPaste(message: string, at?: Point) {
    const clip = localCopy()
    this.clipboardNotice(message, clip ? () => void this.insertPasted({ clip }, at) : undefined)
  }

  async importImage(image: Blob) {
    this.finishInput()
    await this.insertPasted({ image })
  }

  async pasteFromClipboard(at?: Point, payload?: PastePayload) {
    this.finishInput()
    if (payload) this.host.focus({ preventScroll: true })
    try {
      const content = payload ? nativePaste(payload) : await readClipboard()
      if (this.destroyed) return
      const cached = !payload && !content && localCopy()
      if (content) await this.insertPasted(content, at)
      else if (cached) await this.insertPasted({ clip: cached }, at)
      else this.clipboardNotice('剪贴板中没有可粘贴的内容。')
    } catch {
      if (!this.destroyed) this.offerLocalPaste('无法读取剪贴板，请检查剪贴板权限。', at)
    }
  }

  private async insertPasted(content: Pasted, at?: Point) {
    if (this.destroyed) return
    this.clipboardNotice('')
    try {
      if ('clip' in content) {
        try {
          await this.checkPasteResources?.(content.clip.objects)
        } catch {
          if (!this.destroyed) this.clipboardNotice('找不到来源 PDF 或对应页，未粘贴任何对象。')
          return
        }
        if (!this.destroyed && !this.paste(content.clip, at).length) this.clipboardNotice('无法粘贴这组对象，内容无效或不受支持。')
      } else if ('text' in content) this.pasteText(content.text, at)
      else {
        const image = await loadImage(content.image)
        if (!this.destroyed) this.pasteImage(image, at)
      }
    } catch {
      if (!this.destroyed) this.clipboardNotice('image' in content ? '无法读取图片，请尝试 PNG 或 JPEG 格式。' : '粘贴失败，请检查剪贴板内容。')
    }
  }

  private handleClipboard(event: ClipboardEvent) {
    const data = event.clipboardData
    if (!data) return
    if (event.type === 'paste') {
      const content = readTransfer(data)
      if (!content) return
      event.preventDefault()
      void this.insertPasted(content)
      return
    }
    const clip = this.copySelection()
    if (!clip) return
    event.preventDefault()
    try {
      writeTransfer(data,clip)
      this.clipboardNotice('')
      if (event.type === 'cut') this.removeObjects(clip.objects.map(o => o.id))
    } catch {
      this.clipboardNotice('写入剪贴板失败，原对象已保留。')
    }
  }

  undo(): boolean {
    this.finishInput()
    if (!this.history.undo()) return false
    if (this.blockedByLock(this.history.current)) {
      this.history.redo()
      return false
    }
    this.changed()
    return true
  }

  redo(): boolean {
    this.finishInput()
    if (!this.history.redo()) return false
    if (this.blockedByLock(this.history.current)) {
      this.history.undo()
      return false
    }
    this.changed()
    return true
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.stopPaper()
    this.stopLocks?.()
    for (const marker of this.lockMarkers) marker.remove()
    this.listeners.clear()
    this.textInput?.close()
    this.input.destroy()
    this.pencil.destroy()
    this.app.editor.closeInnerEditor()
    this.overlay.destroy()
    this.clearResizePreviews()
    this.tiles.destroy()
    this.app.destroy()
    this.restoreHost()
  }

  private viewportCenter(): Point { return { x: this.host.clientWidth / 2, y: this.host.clientHeight / 2 } }

  private finishInput() {
    this.textInput?.close()
    this.input.cancel()
    this.app.editor.closeInnerEditor()
  }

  private setTransforming(value: boolean) {
    if (this.transforming === value) return
    this.transforming = value
    this.publish()
  }

  private publish() {
    const { paper, objects } = this.history.current
    this.controls = {
      snapping: this.snapping, shapeStyle: this.shapeStyle, transforming: this.transforming, inkOnly: this.inkOnly,
      nib:this.nib, preferences: this.preferences,
      tool: this.tool, color: this.color, brushSize: this.brushSize,
      selection: this.app.editor.list.flatMap(node => this.ids.get(node) ?? []),
      paper: { ...paper }, objectCount: objects.length,
      revision: this.revision, canUndo: this.history.canUndo, canRedo: this.history.canRedo,
    }
    this.publishView()
  }

  private publishView() {
    this.snapshot = { ...this.controls, viewport: { ...this.viewport } }
    this.updatePorts()
    this.listeners.forEach(listener => listener())
  }

  private getNodeObject(node: IUI) { return this.nodes.get(this.ids.get(node) ?? '')?.object }

  private checkData(objects: readonly NoteObject[]) {
    for (const object of objects) {
      const definition = this.definitions.get(object.type)
      if (definition && !definition.validate(object.data)) throw new Error('Invalid data for ' + object.type + '.')
    }
  }

  private makeObject<D extends ObjectData>(draft: Draft<D>, id: string = newId()) {
    const object = { type: draft.type, id, transform: transformFrom(draft.transform ?? {}), data: draft.data }
    if (!validObject(object)) throw new Error('Invalid object.')
    this.checkData([object])
    const { scaleX, scaleY, rotation } = object.transform
    const original = this.nodes.get(id)?.object.original ?? { scaleX, scaleY, rotation }
    return { ...object, original, data: structuredClone(draft.data) }
  }

  private replaceObject(id: string, patch: { transform?: Partial<Transform>; data?: ObjectData }) {
    const entry = this.nodes.get(id)
    if (!entry) throw new Error('Unknown object ID: ' + id)
    const next = this.makeObject({
      type: entry.object.type,
      transform: { ...entry.object.transform, ...patch.transform },
      data: patch.data ?? entry.object.data,
    }, id)
    this.commit({
      ...this.history.current,
      objects: this.history.current.objects.map(object => object.id === id ? next : object),
    })
  }

  applyRemoteChanges(next: NoteDocument) {
    this.checkData(next.objects)
    const previous = this.history.current
    const before = new Map(previous.objects.map(o => [o.id,o]))
    const after = new Map(next.objects.map(o => [o.id,o]))
    const touched = new Set([...before.keys(),...after.keys()].filter(id=>before.get(id)!==after.get(id)))
    const order = new Map(next.objects.map((o,i)=>[o.id,i]))
    if (this.transforming || this.previewingShape || this.dirty.size || (this.editingId && touched.has(this.editingId)))
      throw new Error('等待本机编辑保存。')
    this.history.rebase(next, snapshot=>{
      const objects = snapshot.objects.filter(o=>!touched.has(o.id))
      for (const o of next.objects) if (touched.has(o.id)) objects.push(o)
      // Preserve historical objects absent from the local head (undo of deletion).
      const sorted = objects.filter(o=>order.has(o.id)).sort((a,b)=>order.get(a.id)!-order.get(b.id)!)
      let i=0
      return {...snapshot,paper:next.paper===previous.paper?snapshot.paper:next.paper,
        objects:objects.map(o=>order.has(o.id)?sorted[i++]:o)}
    })
    this.changed()
  }

  private blockedByLock(doc: NoteDocument) {
    for (const lock of locksFor(this.cardId)) {
      const current = this.nodes.get(lock.object)
      if (current?.object === doc.objects.find(o => o.id === lock.object)) continue
      this.clipboardNotice('另一台设备正在编辑该文字，暂时无法修改或删除。')
      current?.node.set(current.object.transform)
      return true
    }
    return false
  }

  private commit(doc: NoteDocument) {
    if (this.blockedByLock(doc)) {
      this.reconcile()
      return
    }
    this.history.commit(doc)
    this.changed()
  }

  private changed() {
    this.previewingShape = false
    this.revision++
    this.reconcile()
    this.followConnections()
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
      if (this.editingId === object.id) entry.node.visible = false
      if (this.content.children[index] !== entry.node) this.content.addAt(entry.node, index)
    })
    if (this.cardId) {
      if (!this.stopLocks) this.stopLocks = watchLocks(() => this.showLocks())
      else this.showLocks()
    }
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
    if (preview || this.tool === 'select' && this.preferences.excluded.includes(category(object))) {
      node.hittable = false
      node.editable = false
    }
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

  private useLasso(point: Point) {
    if (this.tool !== 'select' || !this.preferences.lasso) return false
    const editor = this.app.editor
    if (!editor.editing) return true
    const { circle, resizePoints } = editor.editBox
    if (hitHandle(point, circle, resizePoints) >= 0 || this.insideGroup(point)) return false
    const hit = this.touchHit(point)
    return !hit || !editor.hasItem(hit)
  }

  private lasso(origin: Point): FingerDrag {
    const trace = startLasso(this.host, origin)
    this.app.editor.hoverTarget = undefined
    return {
      move: trace.move,
      end: cancelled => {
        if (cancelled) return trace.cancel()
        const contains = trace.finish()
        if (!contains) return this.tap(origin)
        this.app.tree.updateLayout()
        const nodes: IUI[] = []
        for (const { node, object } of this.nodes.values()) {
          if (node.editable && contains(node, object.type)) nodes.push(node)
        }
        if (nodes.length) this.app.editor.select(nodes)
        else this.clearTouchSelection()
      },
    }
  }

  private beginTool(start: PointerSample): ToolGesture | undefined {
    const screen = (p: Point) => ({ x: p.x*this.viewport.zoom + this.viewport.x, y: p.y*this.viewport.zoom + this.viewport.y })
    const origin = screen(start)
    if (this.tool === 'select' && this.preferences.lasso) {
      const trace = this.lasso(origin)
      return {
        move: batch => batch.forEach(point => trace.move(screen(point))),
        end: up => { trace.move(screen(up)); trace.end(false) },
        cancel: () => trace.end(true),
      }
    }
    if (this.tool === 'text') {
      return { move() {}, end: up => {
        if (Math.hypot(up.x-start.x, up.y-start.y)*this.viewport.zoom > 5) return
        const hit = this.touchHit(origin)
        const existing = hit && this.getNodeObject(hit)
        if (!this.hitArrow(origin, hit)) this.startText(origin, isText(existing?.type) ? existing : undefined)
      } }
    }
    const snap = this.tool === 'line' ? this.beginSnap(start.pointerType) : undefined
    if (isGeometry(this.tool)) {
      // Only a port or empty paper starts a new connector. Decide once, before
      // any motion, so crossing a port while moving a shape cannot draw a line.
      const port = snap?.(start).anchor
      const drag = port ? undefined : this.fingerDrag(origin)
      if (drag) {
        this.clearGuides()
        let moving = false
        const move = (p: Point) => {
          const point = screen(p)
          if (moving || Math.hypot(point.x-origin.x, point.y-origin.y) > 3) {
            moving = true
            drag.move(point)
          }
        }
        return { move: batch => move(batch[batch.length-1]), end: p => { move(p); drag.end(false) }, cancel: () => drag.end(true) }
      }
      this.clearTouchSelection()
    }
    const paper = this.history.current.paper
    const right = paper.x + paper.width, bottom = paper.y + paper.height
    if (this.finite && (start.x < paper.x || start.x > right || start.y < paper.y || start.y > bottom)) {
      this.clearGuides()
      return
    }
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
        this.tiles.setWriting(false)
        if(additions.length) this.pencil.finish()
        else this.pencil.clear()
      }
      this.clearGuides()
      this.setPreview(null)
      hidden.forEach(({ node, visible, hittable }) => node.set({ visible, hittable }))
    }
    const tool = this.tools.get(this.tool)!
    const source = cardinalInk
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
      if (end && isGeometry(this.tool)) {
        const node = additions.length ? this.nodes.get(additions[0].id)?.node : this.touchHit(origin)
        const type = node && this.getNodeObject(node)?.type
        this.choose(type && (isGeometry(type) || this.tool === 'line' && type !== 'ink') ? node : undefined)
      }
      trace?.finish(end ? additions[0] : undefined)
    }
    try {
      gesture = tool.begin(start, {
        snap,
        color: this.color, brushSize: this.brushSize, shapeStyle: this.shapeStyle, inkAlgorithm: trace?.algorithm ?? source,
        nib:this.nib, zoom:this.viewport.zoom,
        liveInk: style=>{
          live=true
          this.tiles.setWriting(true)
          return this.pencil.start(start,style,this.viewport)
        },
        preview: draft => this.setPreview(draft),
        add: draft => { additions.push(this.makeObject(draft)) },
        scrub: points => this.scrubHits(points),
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

  // Test the retained paths, including overlapping strokes and transformed
  // objects, independently of selection filters, stacking and the eraser size.
  private scrubHits(points: PointerSample[]) {
    const ctx = document.createElement('canvas').getContext('2d')
    if (!ctx) return []
    ctx.lineCap = ctx.lineJoin = 'round'
    const step = 1.5 / this.viewport.zoom
    const trace: Point[] = [points[0]]
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity
    for (const [i, p] of points.entries()) {
      left = Math.min(left,p.x)
      right = Math.max(right,p.x)
      top = Math.min(top,p.y)
      bottom = Math.max(bottom,p.y)
      if (!i) continue
      const a = points[i-1]
      const n = Math.ceil(Math.hypot(p.x-a.x,p.y-a.y)/step)
      for (let k=1; k<=n; k++) trace.push({ x:a.x+(p.x-a.x)*k/n, y:a.y+(p.y-a.y)*k/n })
    }
    const ids: string[] = []
    this.app.tree.updateLayout()
    for (const {object, node} of this.nodes.values()) {
      if (object.type !== 'ink' || !node.visible || !object.data.opacity) continue
      const b = node.getBounds('stroke', 'local')
      if (b.x > right+step || b.y > bottom+step || b.x+b.width < left-step || b.y+b.height < top-step) continue
      const path = new Path2D(String(object.data.path))
      const t = object.transform
      const width = Number(object.data.strokeWidth)
      if (width) ctx.lineWidth = width + 2*step/Math.max(Math.abs(t.scaleX),Math.abs(t.scaleY))
      if (trace.some(point => {
        const p = local(t, point)
        return width ? ctx.isPointInStroke(path,p.x,p.y) : ctx.isPointInPath(path,p.x,p.y)
      })) ids.push(object.id)
    }
    return ids
  }

  private hitForErase(point: Point) {
    const { x, y, zoom } = this.viewport
    this.app.tree.updateLayout()
    const result = this.app.selector!.getByPoint(
      { x: point.x * zoom + x, y: point.y * zoom + y },
      this.preferences.eraserDiameter * zoom / 2, { target: this.content, through: true },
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
    this.clearResizePreviews()
    this.resizeMagnet = undefined
    this.moveMagnet = undefined
    this.angleMagnet = undefined
    this.clearGuides()
    this.setTransforming(false)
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
        // Moving a connector itself releases endpoints whose targets are left behind.
        if (linked(object)) {
          const data = { ...object.data }
          for (const key of ['startLink','endLink']) {
            const link = data[key] as { id:string } | null
            if (link && !this.dirty.has(link.id)) data[key] = null
          }
          return { ...object, transform, data }
        }
        const next = { ...object, transform }
        return isText(object.type) ? bakeTextSize(next) : bakeSize(next)
      }
      return object
    })
    this.dirty.clear()
    if (changed) this.commit({ ...this.history.current, objects })
    else {
      this.previewConnections()
      this.app.editor.updateEditBox()
    }
  }

  private handleKey(event: KeyboardEvent) {
    const lower = event.key.toLowerCase()
    const command = event.metaKey || event.ctrlKey
    if (command && (lower === 'x' || (lower === 'c' && pasteBridge())) && !event.altKey && !event.shiftKey && this.controls.selection.length &&
      !this.host.ownerDocument.getSelection()?.toString() && (pasteBridge() || typeof navigator.clipboard?.write === 'function')) {
      // A native cut event cannot confirm the OS write. Prefer the async
      // keyboard path where available, keeping the gesture for WebKit.
      event.preventDefault()
      void this.copy(lower === 'x')
    } else if (command && (lower === 'z' || lower === 'y')) {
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
