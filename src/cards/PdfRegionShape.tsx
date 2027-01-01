import { Rect } from 'leafer-ui'
import type { NoteEditor, ObjectDefinition } from '../editor'
import { regionSize, type PdfRegion } from '../pdf/pdfRegion'
import { validRegion } from './pdfReferenceIndex'

export function pdfRegionDefinition(open: (region: PdfRegion) => void): ObjectDefinition<PdfRegion> {
  return {
    type: 'pdf-region',
    validate: validRegion,
    render({ data }) {
      const node = new Rect({ ...regionSize(data), fill: '#f0eff7', hitFill: 'all' })
      void import('../pdf/renderPdfRegion').then(async ({ renderPdfRegion }) => {
        if (node.destroyed) return
        const bitmap = await renderPdfRegion(data, 1536)
        if (!node.destroyed) node.fill = { type: 'image', url: bitmap.toDataURL(), mode: 'stretch' }
      }).catch(() => { if (!node.destroyed) node.fill = '#fce0e0' })
      return node
    },
    activate: ({ data }) => open(data),
  }
}

export type RegionPlacement = { region: PdfRegion; originalScale?: number }

export function insertPdfRegion(editor: NoteEditor, { region, originalScale }: RegionPlacement) {
  const { width, height } = regionSize(region)
  const viewport = editor.getViewportBounds()
  const paper = editor.committedDocument.paper
  const x = Math.max(viewport.x, paper.x), y = Math.max(viewport.y, paper.y)
  const view = { x, y,
    width: Math.min(viewport.x + viewport.width, paper.x + paper.width) - x,
    height: Math.min(viewport.y + viewport.height, paper.y + paper.height) - y,
  }
  const scale = originalScale ?? Math.min(2, view.width * 0.7 / width, view.height * 0.65 / height)
  const id = editor.addObject({
    type: 'pdf-region',
    transform: {
      x: view.x + (view.width - width * scale) / 2,
      y: view.y + (view.height - height * scale) / 2,
      scaleX: scale, scaleY: scale,
    },
    data: region,
  })
  editor.select([id])
}

// Top-left corner in the source page's rotated axes. A common PDF point must
// stay at the same canvas position even when the object itself is rotated.
function corner(r: PdfRegion) {
  switch (r.rotation) {
    case 90: return [r.yMin, r.xMin]
    case 180: return [-r.xMax, r.yMin]
    case 270: return [-r.yMax, -r.xMax]
    default: return [r.xMin, -r.yMax]
  }
}

export function recrop(editor: NoteEditor, id: string, previous: PdfRegion, region: PdfRegion) {
  const object = editor.committedDocument.objects.find(item => item.id === id)
  if (object?.type !== 'pdf-region' || previous.pdfId !== region.pdfId || previous.pageNumber !== region.pageNumber ||
      Object.entries(previous).some(([key, value]) => object.data[key] !== value)) return
  const data = { ...object.data, ...region, rotation: previous.rotation }
  const [x0, y0] = corner(previous), [x1, y1] = corner(data)
  const t = object.transform
  const dx = (x1 - x0) * t.scaleX, dy = (y1 - y0) * t.scaleY
  const a = t.rotation * Math.PI / 180
  editor.updateObject(id, { data, transform: {
    x: t.x + dx * Math.cos(a) - dy * Math.sin(a),
    y: t.y + dx * Math.sin(a) + dy * Math.cos(a),
  } })
}
