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
export interface Paper { width: number; height: number }
export interface NoteObject<D extends ObjectData = ObjectData> {
  id: string
  type: string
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
  return record(value) && positive(value.width) && positive(value.height)
    && value.width >= 64 && value.height >= 64 && value.width <= 10000 && value.height <= 10000
}

export function validTransform(value: unknown): value is Transform {
  return record(value) && Object.keys(identity).every(key => number(value[key]))
    && value.scaleX !== 0 && value.scaleY !== 0
}

export function validObject(value: unknown): value is NoteObject {
  return record(value) && typeof value.id === 'string' && value.id.length > 0
    && typeof value.type === 'string' && value.type.length > 0 && validTransform(value.transform)
    && record(value.data) && isJson(value.data)
}

export function parseDocument(source: string | NoteDocument): NoteDocument {
  const value: unknown = typeof source === 'string' ? JSON.parse(source) : source
  if (!record(value) || value.version !== 1 || !validPaper(value.paper) || !Array.isArray(value.objects)) {
    throw new Error('Expected a version 1 document with a valid paper size and objects.')
  }
  const ids = new Set<string>()
  const objects = Array.from(value.objects, (object: unknown) => {
    if (!validObject(object) || ids.has(object.id)) throw new Error('Invalid object or duplicate object ID.')
    ids.add(object.id)
    const { id, type, transform, data } = object
    const { x, y, scaleX, scaleY, rotation, skewX, skewY } = transform
    return { id, type, transform: { x, y, scaleX, scaleY, rotation, skewX, skewY }, data: structuredClone(data) }
  })
  return { version: 1, paper: { width: value.paper.width, height: value.paper.height }, objects }
}

export const emptyDocument = (): NoteDocument => ({ version: 1, paper: { width: 900, height: 1100 }, objects: [] })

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
