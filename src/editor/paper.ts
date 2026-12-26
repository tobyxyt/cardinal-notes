import type { Paper } from './document.js'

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
