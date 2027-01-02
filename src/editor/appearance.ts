// Display only. Never feed these colors back into the document, brush presets
// or the ink algorithm's stored samples.
export const darkPaper = () => document.documentElement.dataset.theme === 'dark'
export const paperChange = 'cardinal-paper-theme'
export function watchPaper(update: () => void) {
  window.addEventListener(paperChange, update)
  return () => window.removeEventListener(paperChange, update)
}

const mapped = new Map<string,string>()
function linear(channel: number) {
  const x = channel / 255
  return x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4
}
function luminance([r,g,b]: number[]) {
  return .2126 * linear(r) + .7152 * linear(g) + .0722 * linear(b)
}
export function paperColor(color: string, marker = false) {
  if (!darkPaper()) return color
  const key = marker ? 'marker:' + color : color
  const cached = mapped.get(key)
  if (cached) return cached
  if (!/^#[a-f0-9]{6}$/i.test(color)) return color
  const rgb = [1,3,5].map(i => parseInt(color.slice(i,i+2),16))
  const brightness = luminance(rgb)
  let result = color
  // On #20232b, 0.28 gives at least 4.9:1. Keep bright colors unchanged.
  const minimum = marker ? .46 : .28
  if (brightness < minimum) {
    if (Math.max(...rgb) - Math.min(...rgb) <= 24 && brightness < .09) result = '#edf0f7'
    else {
      // Raise value first, preserving both hue and saturation. Only mix in
      // white if a channel reaches its limit before contrast is sufficient.
      const peak = Math.max(...rgb)
      const lift = (t: number) => rgb.map(c => Math.round(t <= .5
        ? c * (1 + (255/peak - 1)*2*t)
        : c * 255/peak + (255 - c*255/peak)*(2*t-1)))
      let low = 0, high = 1
      for (let i=0; i<9; i++) {
        const mid = (low+high)/2
        if (luminance(lift(mid)) < minimum) low = mid
        else high = mid
      }
      result = '#' + lift(high).map(c => c.toString(16).padStart(2,'0')).join('')
    }
  }
  if (mapped.size >= 512) mapped.clear()
  mapped.set(key,result)
  return result
}
export const markerOpacity = (opacity: number) => darkPaper() ? opacity * .83 : opacity
export const markerBlend = () => darkPaper() ? 'screen' : 'multiply'
