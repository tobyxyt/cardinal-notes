import { defaultSpacing, type Paper } from './document.js'

// Paper sizes use whole document pixels. Repeating patterns retain subpixel precision.
export const ptToUnits = (pt: number) => pt * 96 / 72
export const unitsToPt = (units: number) => units * 72 / 96
export const mmToUnits = (mm: number) => mm * 96 / 25.4
export const unitsToMm = (units: number) => units * 25.4 / 96

// Project the unrounded interval from the document origin at every zoom.
export function patternGeometry(paper: Paper) {
  const kind = paper.background
  const step = !kind || kind === 'blank' ? 24 : mmToUnits(paper.spacingMm?.[kind] ?? defaultSpacing[kind])
  const offset = kind === 'dots' ? step / 2 : 0
  return { step, offset }
}

export type Edge = 'left' | 'right' | 'top' | 'bottom'
export const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max))

export function include(paper: Paper, bounds: Paper): Paper {
  const x = Math.min(paper.x, bounds.x)
  const y = Math.min(paper.y, bounds.y)
  const width = Math.max(paper.x + paper.width, bounds.x + bounds.width) - x
  const height = Math.max(paper.y + paper.height, bounds.y + bounds.height) - y
  return { ...paper, x, y, width, height }
}

export function resize(paper: Paper, side: Edge, delta: number): Paper {
  const horizontal = side === 'left' || side === 'right'
  const size = horizontal ? 'width' : 'height'
  const amount = Math.max(64 - paper[size], Math.round(delta))
  return {
    ...paper, [size]: paper[size] + amount,
    x: paper.x - (side === 'left' ? amount : 0),
    y: paper.y - (side === 'top' ? amount : 0),
  }
}
