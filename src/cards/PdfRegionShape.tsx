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

export function insertPdfRegion(editor: NoteEditor, region: PdfRegion) {
  const { width, height } = regionSize(region)
  const view = editor.getViewportBounds()
  const scale = Math.min(2, view.width * 0.7 / width, view.height * 0.65 / height)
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
