import { pasteBridge, type PastePayload } from '../ipadFields.js'
import { number, record, validObject } from './document.js'
import type { NoteObject, Point } from './document.js'

export type Box = Point & { width: number; height: number }
/** Objects in document order, so a paste keeps their relative stacking. */
export interface Clip { objects: NoteObject[]; bounds: Box; text: string }
export type Pasted = { clip: Clip } | { image: Blob } | { text: string }
export type PastedImage = { url: string; width: number; height: number }

// The payload travels inside text/html, so other apps still receive the plain
// text while any Card in any tab can restore the exact objects.
const attribute = 'data-cardinal-notes'
let latest: Clip | undefined
let sequence = 0
let nativeCopy: { token: string; clip: Clip } | undefined

const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// WebKit can strip custom HTML attributes. Keep a nonempty plain format for drawings.
function plain(clip: Clip) {
  return clip.text || 'Cardinal Notes · ' + clip.objects.length + ' 个对象'
}

function encodeClip(clip: Clip) {
  const text = plain(clip)
  const payload = escape(JSON.stringify({ version: 1, objects: clip.objects, bounds: clip.bounds }))
  return {
    'text/plain': text,
    'text/html': `<div ${attribute}="${payload}">${escape(text).replace(/\n/g, '<br>')}</div>`,
  }
}

function decodeClip(html: string): Clip | undefined {
  if (!html.includes(attribute)) return
  try {
    const value: unknown = JSON.parse(new DOMParser().parseFromString(html, 'text/html')
      .querySelector(`[${attribute}]`)?.getAttribute(attribute) ?? '')
    if (!record(value) || value.version !== 1 || !Array.isArray(value.objects) || !record(value.bounds)) return
    const { x, y, width, height } = value.bounds
    const objects = value.objects
    if (!objects.every(validObject)) return
    if (!objects.length || ![x, y, width, height].every(number) || Number(width) < 0 || Number(height) < 0) return
    const text = objects.flatMap(o => typeof o.data.text === 'string' ? [o.data.text] : []).join('\n')
    return { objects, bounds: { x, y, width, height } as Box, text }
  } catch { return }
}

// Prefer our own objects, then a copied picture, then text. Office apps add a
// rendered bitmap next to their text, so text with HTML but no <img> wins.
function pick(html: string, text: string, image?: Blob): Pasted | undefined {
  const clip = decodeClip(html)
  if (clip) {
    latest = clip
    return { clip }
  }
  if (latest && !image && !html.includes(attribute) && text === plain(latest)) return { clip: latest }
  if (image || text || html) latest = undefined
  if (image && !(text.trim() && html && !/<img[\s>]/i.test(html))) return { image }
  if (text.length) return { text }
  if (image) return { image }
}

export function readTransfer(data: DataTransfer) {
  const image = Array.from(data.files).find(file => file.type.startsWith('image/'))
  const html = data.getData('text/html'), text = data.getData('text/plain')
  if (!html && !text && !data.types.length && latest) return { clip: latest }
  return pick(html, text, image)
}

export function writeTransfer(data: DataTransfer, clip: Clip) {
  const formats = encodeClip(clip)
  for (const [type, value] of Object.entries(formats)) data.setData(type, value)
  if (!data.types.includes('text/html')) throw new Error('Clipboard rejected objects')
  sequence++
  latest = clip
}

export async function writeClipboard(clip: Clip) {
  const request = ++sequence
  latest = clip
  const formats = encodeClip(clip)
  const bridge = pasteBridge()
  if (bridge) {
    const token = crypto.randomUUID()
    const result = await bridge.postMessage({ token, text: formats['text/plain'], html: formats['text/html'] })
    if (result !== token) throw new Error('Clipboard write failed')
    if (request === sequence) nativeCopy = { token, clip }
    return request === sequence
  }
  const item = new ClipboardItem(Object.fromEntries(Object.entries(formats).map(([type, value]) =>
    [type, new Blob([value], { type })])))
  await navigator.clipboard.write([item])
  return request === sequence
}

export function nativePaste(payload: PastePayload): Pasted | undefined {
  if (payload.token) return nativeCopy?.token === payload.token ? { clip: nativeCopy.clip } : undefined
  // A changed system clipboard must not revive objects by matching plain text.
  nativeCopy = undefined
  latest = undefined
  const { text = '', html = '', image } = payload
  let blob: Blob | undefined
  if (image) {
    const raw = atob(image)
    const bytes = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
    const type = image.startsWith('iVBORw0KGgo') ? 'image/png' : image.startsWith('/9j/') ? 'image/jpeg' : ''
    blob = new Blob([bytes], { type })
  }
  const picked = pick(html, text, blob)
  if (picked || !html) return picked
  const template = document.createElement('template')
  template.innerHTML = html
  const label = template.content.textContent
  if (label) return { text: label }
}

export function localCopy() { return latest }

export async function readClipboard(): Promise<Pasted | undefined> {
  let html = '', text = '', image: Blob | undefined
  const items = await navigator.clipboard.read()
  for (const item of items) {
    for (const type of item.types) {
      if (type === 'text/html') html ||= await (await item.getType(type)).text()
      else if (type === 'text/plain') text ||= await (await item.getType(type)).text()
      else if (type.startsWith('image/')) image ??= await item.getType(type)
    }
  }
  if (items.length && !html && !text && !image && items.some(item =>
    item.types.some(type => type !== 'text/plain' && type !== 'text/html'))) latest = undefined
  return pick(html, text, image)
}

const stored = /^image\/(png|jpeg|webp|gif|bmp|avif)$/i
const limit = 4096

export async function loadImage(blob: Blob): Promise<PastedImage> {
  const bitmap = await createImageBitmap(blob)
  const { width, height } = bitmap
  try {
    if (stored.test(blob.type) && Math.max(width, height) <= limit) {
      const url = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(reader.error)
        reader.readAsDataURL(blob)
      })
      return { url, width, height }
    }
    // Formats the document cannot store (TIFF, SVG...) and huge captures become PNG.
    const scale = Math.min(1, limit / Math.max(width, height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    return { url: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height }
  } finally { bitmap.close() }
}
