import type { NoteObject } from './document.js'

export const categories = { ink: '笔迹', marker: '荧光笔', shape: '图形和线条', text: '文字和链接', image: '图片和 PDF' }
export type Category = keyof typeof categories
export function category(o: NoteObject): Category {
  if (o.type === 'ink') return o.data.nib === 'highlighter' ? 'marker' : 'ink'
  if (o.type === 'text' || o.type === 'link') return 'text'
  if (o.type === 'image' || o.type === 'pdf-region') return 'image'
  return 'shape'
}

export type Presets = { colors: string[]; sizes: number[]; color: string; size: number }
const defaults = {
  pen: { colors: ['#242735','#655ab0','#3078d4','#148775','#db4253','#ffc83d'], sizes: [1.5, 3.5, 6], color: '#242735', size: 3.5 },
  text: { colors: ['#242735','#655ab0','#3078d4','#148775','#db4253','#ffc83d'], sizes: [14, 18, 24, 32, 48], color: '#242735', size: 24 },
  highlighter: { colors: ['#ffc83d','#148775','#ff84ac','#57baff'], sizes: [3, 5, 8], color: '#ffc83d', size: 5 },
  eraserDiameter: 10, lasso: false, excluded: [] as Category[], twoFingerPan: false,
}
export type Preferences = typeof defaults
const key = 'cardinal:tool-preferences'
function valid(p: Presets) {
  return Array.isArray(p?.colors) && p.colors.includes(p.color) && p.colors.every(c => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c)) &&
    Array.isArray(p.sizes) && p.sizes.includes(p.size) && p.sizes.every(n => Number.isFinite(n) && n >= .5 && n <= 80)
}
export function readPreferences(): Preferences {
  try {
    const saved: Preferences = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (valid(saved?.pen) && valid(saved.highlighter) && typeof saved.lasso === 'boolean' &&
        typeof saved.twoFingerPan === 'boolean' && Array.isArray(saved.excluded) &&
        saved.excluded.every(c => Object.hasOwn(categories, c))) {
      const text = valid(saved.text) && saved.text.sizes.every(n => n >= 8) ? saved.text : defaults.text
      if (text.sizes.join(',') === '12,14,16,18,20,24,28,32,36,48') {
        text.sizes = defaults.text.sizes
        if (!text.sizes.includes(text.size)) text.sizes = [...text.sizes, text.size].sort((a,b) => a-b)
      }
      const eraserDiameter = saved.eraserDiameter >= .5 && saved.eraserDiameter <= 80 && Number.isFinite(saved.eraserDiameter)
        ? saved.eraserDiameter : defaults.eraserDiameter
      return { ...saved, text, eraserDiameter }
    }
  } catch { /* Storage may be unavailable. */ }
  return defaults
}
export function savePreferences(value: Preferences) {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* Keep this editor usable. */ }
}
