import {goodNotesId,paintPencil,validPencil} from './goodnotes/adapter.js'
import { Ellipse, Image, Path, Rect, Text } from 'leafer-ui'
import type { IUI } from 'leafer-ui'
import { number, positive } from './document.js'
import type { ObjectData } from './document.js'
import type { ObjectDefinition } from './extensions.js'

type BoxData = { width: number; height: number; color: string; strokeWidth?: number }
type TextData = { text: string; color: string; fontSize: number }
type ImageData = { url: string; width: number; height: number }
export type InkData = { path: string; color: string; opacity: number; algorithm: string; strokeWidth?: number }
const color = (value: unknown) => typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)
const validBox = (d: ObjectData): d is BoxData => positive(d.width) && positive(d.height) && color(d.color)
  && (d.strokeWidth === undefined || positive(d.strokeWidth))
const boxAttrs = (d: BoxData) => ({
  width: d.width, height: d.height, hitFill: 'all' as const,
  fill: d.strokeWidth ? undefined : d.color,
  stroke: d.strokeWidth ? d.color : undefined, strokeWidth: d.strokeWidth,
})

export const rectangle: ObjectDefinition<BoxData> = {
  type: 'rectangle', validate: validBox,
  render: ({ data }) => new Rect(boxAttrs(data)),
  update: (node, { data }) => node.set(boxAttrs(data)),
}

export const ellipse: ObjectDefinition<BoxData> = {
  type: 'ellipse', validate: validBox,
  render: ({ data }) => new Ellipse(boxAttrs(data)),
  update: (node, { data }) => node.set(boxAttrs(data)),
}

export const textObject: ObjectDefinition<TextData> = {
  type: 'text',
  validate: (d): d is TextData => typeof d.text === 'string' && color(d.color) && positive(d.fontSize),
  render: ({ data }) => new Text({ text: data.text, fill: data.color, fontSize: data.fontSize, hitFill: 'all' }),
  readEditedData: (node, previous) => ({ ...previous, text: String((node as Text).text || ' ') }),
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
  node.blendMode='normal'
  if(data.algorithm!==goodNotesId || !validPencil(data))return
  // The marker is constant-width in 1.2. A single native path avoids
  // accumulating alpha where consecutive segments overlap.
  if(data.nib==='highlighter') node.blendMode='multiply'
  else paintPencil(node,data)
}
