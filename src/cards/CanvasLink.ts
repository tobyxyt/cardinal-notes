import { Text } from 'leafer-ui'
import type { NoteEditor, ObjectDefinition, ObjectData } from '../editor'
import { validLinkData, type LinkData, type LinkTarget } from './links'

export function linkText(label: string) {
  return new Text({
    text: '↗  ' + label, fontFamily: 'Arial, sans-serif', fontSize: 17,
    fill: '#5747ad', textDecoration: 'under', hitFill: 'all', lineHeight: 25,
  })
}

export function linkDefinition(open: (target: LinkTarget) => void): ObjectDefinition<LinkData> {
  return {
    type: 'link',
    validate: validLinkData,
    render: ({ data }) => linkText(data.linkLabel),
    activate: ({ data }) => open(data.link),
  }
}

export function setLink(editor: NoteEditor, link: LinkTarget, label: string, objectId?: string) {
  const linkLabel = label.trim().slice(0, 160) || 'Link'
  if (objectId) {
    const object = editor.committedDocument.objects.find(o => o.id === objectId)
    if (!object) return
    const data: ObjectData = object.type === 'link' ? { link, linkLabel } : { ...object.data, link }
    editor.updateObject(objectId, { data })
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
  const links = editor.committedDocument.objects.filter(o => o.data.linkLabel)
  const occupied = (candidate: number) => links.some(({ transform: t }) =>
    Math.abs(t.x - left) < 185 && Math.abs(t.y - candidate) < 28 * Math.abs(t.scaleY))
  for (let i = 1; occupied(top) && i <= Math.ceil(height/48); i++) {
    const next = top + 48
    top = next + 25 <= y + height ? next : y
  }
  const id = editor.addObject({
    type: 'link', data: { link, linkLabel },
    transform: { x: left, y: top },
  })
  editor.select([id])
}
