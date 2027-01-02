import type { IUI, IEditorConfig } from 'leafer-ui'
import type { NoteObject, ObjectData, Point, Transform } from './document.js'

export interface PointerSample extends Point {
  pressure: number
  pointerType: 'mouse' | 'pen' | 'touch'
  tiltX?: number
  tiltY?: number
  time: number
  shiftKey: boolean
  interrupted?: boolean
}

export interface InkStyle {
  zoom?: number
  nib?: 'fountain' | 'ballpoint' | 'brush'
  color: string
  size: number
  opacity: number
  mode: 'pen' | 'highlighter'
}
export type InkGeometry = { path: string; strokeWidth?: number; pencil?: number[][]; zoom?: number; size?: number; nib?: string; complete?: boolean }
export interface InkAlgorithm {
  observePreview?(samples: readonly PointerSample[], style: Readonly<InkStyle>): void
  id: string
  build(samples: readonly PointerSample[], style: Readonly<InkStyle>, complete: boolean): InkGeometry
}

export interface ObjectDefinition<D extends ObjectData = ObjectData> {
  type: string
  validate(data: ObjectData): data is D
  /** Return an unattached Leafer node and express position through the document transform. */
  render(object: Readonly<NoteObject<D>>): IUI
  /** Optionally reuse a node when its data changes, including during tool previews. */
  update?(node: IUI, object: Readonly<NoteObject<D>>): void
  selectable?: boolean
  erasable?: boolean
  editConfig?: IEditorConfig
  /** If supplied, overrides the native inner editor for double activation of this object. */
  activate?(object: Readonly<NoteObject<D>>, context: ObjectEditContext<D>): void
}

export interface ObjectEditContext<D extends ObjectData> {
  updateData(data: D): void
}

export interface Draft<D extends ObjectData = ObjectData> {
  type: string
  transform?: Partial<Transform>
  data: D
}

export interface ToolContext {
  readonly color: string
  readonly brushSize: number
  readonly shapeStyle: ObjectData
  snap?: import('./snapping.js').Snap
  readonly zoom?: number
  readonly nib?: InkStyle['nib']
  liveInk?(style: InkStyle): { append(samples: PointerSample[]): void }
  readonly inkAlgorithm: InkAlgorithm
  preview(draft: Draft | null): void
  add(draft: Draft): void
  scrub?(samples: PointerSample[]): string[]
  hit(point: Point): string | undefined
  erase(id: string): void
}

export interface ToolGesture {
  move(samples: readonly PointerSample[]): void
  end(sample: PointerSample): void
  cancel?(): void
}

export interface DrawingTool {
  id: string
  cursor?: string
  begin(sample: PointerSample, context: ToolContext): ToolGesture | void
}
