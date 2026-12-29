import { Text } from 'leafer-ui'
import type { NoteEditor, ObjectDefinition } from '../editor'
import { arrowSize, textAttrs, textObject } from '../editor/objects'
import { linkData, validLinkData, type LinkData, type LinkTarget } from './links'

function linkAttrs(data: LinkData) {
  const size = arrowSize(data)
  return {
    ...textAttrs(data),
    padding: [0, 0, 0, size],
    width: !data.text ? size : data.width ? data.width + size : undefined,
    height: data.text ? undefined : size,
  }
}

export function linkDefinition(open: (target: LinkTarget) => void): ObjectDefinition<LinkData> {
  return {
    type: 'link',
    editConfig: textObject.editConfig,
    validate: validLinkData,
    render: ({ data }) => {
      const node = new Text(linkAttrs(data))
      node.__draw = (canvas, options, origin) => {
        Text.prototype.__draw.call(node, canvas, options, origin)
        const ctx = canvas.context as unknown as CanvasRenderingContext2D
        const scale = node.fontSize! / 16
        ctx.save()
        ctx.scale(scale, scale)
        ctx.strokeStyle = node.fill as string
        ctx.lineWidth = 2
        ctx.lineCap = ctx.lineJoin = 'round'
        ctx.beginPath()
        ctx.moveTo(5, 17)
        ctx.lineTo(17, 5)
        ctx.lineTo(5, 5)
        ctx.moveTo(17, 5)
        ctx.lineTo(17, 17)
        ctx.stroke()
        ctx.restore()
      }
      return node
    },
    update: (node, { data }) => node.set(linkAttrs(data)),
    activate: ({ data }) => open(data.link),
  }
}

export function setLink(editor: NoteEditor, link: LinkTarget, label: string, objectId?: string) {
  if (objectId) {
    const object = editor.committedDocument.objects.find(o => o.id === objectId)
    if (object?.type !== 'link') return
    editor.updateObject(objectId, { data: { ...object.data, link } })
    editor.select([objectId])
    return
  }
  const view = editor.getViewportBounds()
  const paper = editor.committedDocument.paper
  const x = Math.max(view.x, paper.x), y = Math.max(view.y, paper.y)
  const width = Math.min(view.x + view.width, paper.x + paper.width) - x
  const height = Math.min(view.y + view.height, paper.y + paper.height) - y
  const left = x + Math.max(0, width/2 - 85)
  let top = y + Math.max(0, height/2 - 12)
  const links = editor.committedDocument.objects.filter(o => o.type === 'link')
  const occupied = (candidate: number) => links.some(({ transform: t }) =>
    Math.abs(t.x - left) < 185 && Math.abs(t.y - candidate) < 28 * Math.abs(t.scaleY))
  for (let i = 1; occupied(top) && i <= Math.ceil(height/48); i++) {
    const next = top + 48
    top = next + 25 <= y + height ? next : y
  }
  const id = editor.addObject({
    type: 'link', data: linkData(link, label),
    transform: { x: left, y: top },
  })
  editor.select([id])
}
