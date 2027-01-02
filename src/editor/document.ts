export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type ObjectData = { [key: string]: Json }

export interface Point { x: number; y: number }
export interface Transform extends Point {
  scaleX: number
  scaleY: number
  rotation: number
  skewX: number
  skewY: number
}
export const backgrounds = ['blank', 'grid', 'lines', 'dots'] as const
export type PaperBackground = typeof backgrounds[number]
export const defaultSpacing = { grid: 5, lines: 6.35, dots: 6.35 }
export type Pattern = keyof typeof defaultSpacing
export interface Paper extends Point {
  width: number
  height: number
  background?: PaperBackground
  spacingMm?: Partial<Record<Pattern, number>>
}

export function sameSpacing(a: Paper, b: Paper) {
  return (Object.keys(defaultSpacing) as Pattern[]).every(kind =>
    (a.spacingMm?.[kind] ?? defaultSpacing[kind]) === (b.spacingMm?.[kind] ?? defaultSpacing[kind]))
}
export interface NoteObject<D extends ObjectData = ObjectData> {
  id: string
  type: string
  original?: Pick<Transform, 'scaleX' | 'scaleY' | 'rotation'>
  transform: Transform
  data: D
}
export interface NoteDocument {
  version: 1
  paper: Paper
  objects: NoteObject[]
}

export const identity: Transform = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, skewX: 0, skewY: 0 }
export const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
export const positive = (value: unknown): value is number => number(value) && value > 0
export const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype

export function isJson(value: unknown, depth = 0): value is Json {
  if (depth > 64) return false
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || number(value)) return true
  if (Array.isArray(value)) return Array.from(value).every(item => isJson(item, depth + 1))
  return record(value) && Object.values(value).every(item => isJson(item, depth + 1))
}

export function validPaper(value: unknown): value is Paper {
  return record(value) && number(value.x) && number(value.y) && positive(value.width) && positive(value.height)
    && (value.background === undefined || backgrounds.some(item => item === value.background))
    && (value.spacingMm === undefined || (record(value.spacingMm) && Object.entries(value.spacingMm).every(
      ([key, mm]) => Object.hasOwn(defaultSpacing, key) && number(mm) && mm >= 1 && mm <= 100)))
    && value.width >= 64 && value.height >= 64
}

export function validTransform(value: unknown): value is Transform {
  return record(value) && Object.keys(identity).every(key => number(value[key]))
    && value.scaleX !== 0 && value.scaleY !== 0
}

export function validObject(value: unknown): value is NoteObject {
  return record(value) && typeof value.id === 'string' && value.id.length > 0
    && typeof value.type === 'string' && value.type.length > 0 && validTransform(value.transform)
    && (value.original === undefined || (record(value.original) && number(value.original.rotation)
      && number(value.original.scaleX) && value.original.scaleX !== 0 && number(value.original.scaleY) && value.original.scaleY !== 0))
    && record(value.data) && isJson(value.data)
}

export function parseDocument(source: string | NoteDocument): NoteDocument {
  const value: unknown = typeof source === 'string' ? JSON.parse(source) : source
  if (!record(value) || value.version !== 1 || !record(value.paper) || !Array.isArray(value.objects)) {
    throw new Error('Invalid document.')
  }
  const paper = { x: 0, y: 0, ...value.paper }
  if (!validPaper(paper)) {
    throw new Error('Expected a version 1 document with a valid paper size and objects.')
  }
  const ids = new Set<string>()
  const objects = Array.from(value.objects, (object: unknown) => {
    if (!validObject(object) || ids.has(object.id)) throw new Error('Invalid object or duplicate object ID.')
    ids.add(object.id)
    const { id, type, transform, data } = object
    const { x, y, scaleX, scaleY, rotation, skewX, skewY } = transform
    // Before baselines were stored, the first available transform is the best reference.
    const base = object.original ?? transform
    const original = { scaleX: base.scaleX, scaleY: base.scaleY, rotation: base.rotation }
    return { id, type, original, transform: { x, y, scaleX, scaleY, rotation, skewX, skewY }, data: structuredClone(data) }
  })
  return { version: 1, paper: { x: paper.x, y: paper.y, width: paper.width, height: paper.height,
    background: paper.background ?? 'blank', ...(paper.spacingMm && { spacingMm: { ...paper.spacingMm } }) }, objects }
}

export const emptyDocument = (): NoteDocument => ({ version: 1, paper: { x: 0, y: 0, width: 900, height: 1100, background: 'blank' }, objects: [] })

// Documents are immutable inside the editor. History shares unchanged objects and image strings.
export class History<T> {
  private past: T[] = []
  private future: T[] = []
  private readonly limit: number
  current: T

  constructor(current: T, limit = 80) {
    this.current = current
    this.limit = limit
  }

  get canUndo() { return this.past.length > 0 }
  get canRedo() { return this.future.length > 0 }

  commit(next: T) {
    this.past.push(this.current)
    if (this.past.length > this.limit) this.past.shift()
    this.current = next
    this.future = []
  }

  rebase(next: T, apply: (snapshot: T) => T) {
    this.past = this.past.map(apply)
    this.future = this.future.map(apply)
    this.current = next
  }

  undo() {
    if (!this.canUndo) return false
    this.future.push(this.current)
    this.current = this.past.pop()!
    return true
  }

  redo() {
    if (!this.canRedo) return false
    this.past.push(this.current)
    this.current = this.future.pop()!
    return true
  }
}
