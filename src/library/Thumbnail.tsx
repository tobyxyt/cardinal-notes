import { useDarkPaper } from '../theme'
import { markerBlend, markerOpacity, paperColor } from '../editor/appearance'
import { useEffect, useRef, useState } from 'react'
import { readCanvas } from '../cards/canvasPersistence'
import type { Card } from '../cards/cardStorage'
import { emptyDocument } from '../editor/document'
import { hasFill, hasStroke, isGeometry, linePoints, vertices, type LineData, type ShapeData } from '../editor/geometry'
import { regionSize, type PdfRegion } from '../pdf/pdfRegion'
import WorkspaceIcon from '../WorkspaceIcon'
import type { LibraryDocument } from './Library'

async function drawCard(canvas: HTMLCanvasElement, key: string) {
  const { paper, objects } = (await readCanvas(key))?.document ?? emptyDocument()
  const scale = 300 / Math.max(paper.width, paper.height)
  canvas.width = Math.ceil(paper.width * scale)
  canvas.height = Math.ceil(paper.height * scale)
  const ctx = canvas.getContext('2d')!
  ctx.scale(scale, scale)
  ctx.translate(-paper.x, -paper.y)
  for (const { type, transform: t, data } of objects) {
    if (!canvas.isConnected) return
    ctx.save()
    ctx.translate(t.x, t.y)
    ctx.rotate(t.rotation * Math.PI / 180)
    ctx.scale(t.scaleX, t.scaleY)
    const marker = type === 'ink' && data.nib === 'highlighter'
    ctx.fillStyle = ctx.strokeStyle = isGeometry(type) ? String(data.color) : paperColor(String(data.color), marker)
    ctx.lineWidth = Number(data.strokeWidth) || 1
    if (type === 'ink') {
      if (marker) ctx.globalCompositeOperation = markerBlend()
      ctx.globalAlpha = marker ? markerOpacity(Number(data.opacity)) : Number(data.opacity)
      ctx.lineCap = ctx.lineJoin = 'round'
      const path = new Path2D(String(data.path))
      if (data.strokeWidth) ctx.stroke(path)
      else ctx.fill(path)
    } else if (type === 'pdf-region') {
      const region = data as PdfRegion
      const { width, height } = regionSize(region)
      const { renderPdfRegion } = await import('../pdf/renderPdfRegion')
      ctx.drawImage(await renderPdfRegion(region, 300), 0, 0, width, height)
    } else if (type === 'image' && String(data.url).startsWith('data:image/')) {
      const image = new Image()
      image.src = String(data.url)
      await image.decode()
      ctx.drawImage(image, 0, 0, Number(data.width), Number(data.height))
    } else if (typeof data.text === 'string') {
      const size = Number(data.fontSize) || 16
      ctx.font = size + 'px Arial'
      ctx.textBaseline = 'top'
      data.text.split('\n').forEach((line,i) => ctx.fillText(line, 0, i * size * 1.4))
    } else if (isGeometry(type)) {
      const shape = data as ShapeData
      ctx.strokeStyle = paperColor(shape.strokeColor ?? shape.color)
      ctx.beginPath()
      if (type === 'line') {
        const { control, end } = linePoints(data as LineData)
        ctx.moveTo(0,0)
        ctx.quadraticCurveTo(control.x, control.y, end.x, end.y)
      } else {
        const x = shape.width/2, y = shape.height/2
        if (type === 'ellipse' || type === 'circle') ctx.ellipse(x,y,x,y,0,0,Math.PI*2)
        else for (const point of vertices(type, shape)) ctx.lineTo(point.x, point.y)
        ctx.closePath()
        if (hasFill(shape)) ctx.fill()
      }
      if (hasStroke(shape) || type === 'line') ctx.stroke()
    }
    ctx.restore()
  }
}

async function drawPdf(canvas: HTMLCanvasElement, id: string) {
  const { acquirePdfDocument } = await import('../pdf/pdfDocument')
  const source = acquirePdfDocument(id)
  try {
    const page = await (await source.promise).getPage(1)
    if (!canvas.isConnected) return
    const base = page.getViewport({ scale: 1 })
    const viewport = page.getViewport({ scale: 300 / Math.max(base.width, base.height) })
    canvas.width = Math.ceil(viewport.width)
    canvas.height = Math.ceil(viewport.height)
    await page.render({ canvas, viewport }).promise
  } finally { source.release() }
}

// Keep large PDF files and Card object lists out of memory until visible.
let queue = Promise.resolve()
export default function Thumbnail({ item, card }: { item: LibraryDocument; card?: Card }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const [failed, setFailed] = useState(false)
  const dark = useDarkPaper()
  const key = card?.persistenceKey
  const darkCard = !!key && dark
  useEffect(() => {
    const canvas = ref.current!
    let disposed = false
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return
      observer.disconnect()
      queue = queue.then(async () => {
        if (disposed) return
        if (key) await drawCard(canvas, key)
        else await drawPdf(canvas, item.id)
      }).catch(() => { if (!disposed) setFailed(true) })
    })
    observer.observe(canvas)
    return () => { disposed = true; observer.disconnect() }
  }, [key, item.id, darkCard])
  return failed ? <WorkspaceIcon name={item.kind} /> : <canvas ref={ref} aria-hidden="true" />
}
