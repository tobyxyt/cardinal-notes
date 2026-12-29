import {goodNotesId,paintPencil,validPencil} from './goodnotes/adapter.js'
import { Image, Path, Text } from 'leafer-ui'
import type { IUI } from 'leafer-ui'
import { number, positive } from './document.js'
import type { NoteObject, ObjectData } from './document.js'
import type { ObjectDefinition } from './extensions.js'

export type TextData = { text: string; color: string; fontSize: number; width?: number; align?: 'left' | 'center' | 'right' }
type ImageData = { url: string; width: number; height: number }
export type InkData = { path: string; color: string; opacity: number; algorithm: string; strokeWidth?: number }
const color = (value: unknown) => typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)
export const isText = (type?: string) => type === 'text' || type === 'link'
export const arrowSize = (data: TextData) => data.fontSize * 1.4

// Persist a corner resize in text units so the next edit uses the displayed
// font size. An explicit wrap width scales together with the glyphs.
export function bakeTextSize(object: NoteObject): NoteObject {
  const { transform } = object
  const factor = Math.abs(transform.scaleY)
  if (factor === 1) return object
  const data = { ...object.data as TextData }
  data.fontSize *= factor
  if (data.width) data.width *= factor
  return { ...object, data, transform: { ...transform, scaleX: transform.scaleX/factor, scaleY: Math.sign(transform.scaleY) } }
}

export const textAttrs = (d: TextData) => ({
  text: d.text, fill: d.color, fontSize: d.fontSize, width: d.width, textAlign: d.align ?? 'left',
  fontFamily: 'Arial, sans-serif', lineHeight: d.fontSize * 1.4, hitBox: true,
})
export const textObject: ObjectDefinition<TextData> = {
  type: 'text',
  editConfig: { lockRatio: true, flipable: false, hideResizeLines: true, hideRotatePoints: true },
  validate: (d): d is TextData => typeof d.text === 'string' && color(d.color) && positive(d.fontSize)
    && (d.width === undefined || positive(d.width)) && (d.align === undefined || ['left','center','right'].includes(String(d.align))),
  render: ({ data }) => new Text(textAttrs(data)),
  update: (node, { data }) => node.set(textAttrs(data)),
}

export const imageObject: ObjectDefinition<ImageData> = {
  type: 'image',
  validate: (d): d is ImageData => typeof d.url === 'string'
    && /^data:image\/(png|jpeg|webp|gif|bmp|avif);base64,[A-Za-z0-9+/]+={0,2}$/i.test(d.url)
    && positive(d.width) && positive(d.height),
  render: ({ data }) => new Image({ url: data.url, width: data.width, height: data.height, hitFill: 'all' }),
}

function inkAttrs(data: InkData) {
  return {
    path: data.path, opacity: data.opacity,
    fill: data.strokeWidth ? undefined : data.color,
    stroke: data.strokeWidth ? data.color : undefined,
    strokeWidth: data.strokeWidth, strokeCap: 'round' as const, strokeJoin: 'round' as const,
    hitFill: data.strokeWidth ? 'none' as const : 'path' as const,
    hitStroke: data.strokeWidth ? 'path' as const : 'none' as const,
  }
}

export const inkObject: ObjectDefinition<InkData> = {
  type: 'ink',
  validate: (d): d is InkData => typeof d.path === 'string' && /^[Mm][\d\s.,eEACHLMQSTVZachlmqstvz+-]+$/.test(d.path)
    && color(d.color) && number(d.opacity) && d.opacity >= 0 && d.opacity <= 1
    && (d.algorithm !== goodNotesId || validPencil(d))
    && typeof d.algorithm === 'string' && (d.strokeWidth === undefined || positive(d.strokeWidth)),
  render: ({ data }) => {
    const node=new Path(inkAttrs(data))
    setInkRenderer(node,data)
    return node
  },
  update: (node: IUI, { data }) => {
    node.set(inkAttrs(data))
    setInkRenderer(node,data)
  },
}

function setInkRenderer(node:IUI,data:InkData) {
  node.__draw=Path.prototype.__draw
  // "normal" makes Leafer copy a viewport-sized temporary canvas using
  // the full stroke bounds, even when those bounds extend off screen.
  node.blendMode='pass-through'
  if(data.algorithm!==goodNotesId || !validPencil(data))return
  paintPencil(node, data)
}
