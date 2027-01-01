import { useEffect, useRef, useState } from 'react'

const key = 'cardinal-notes:display-ppi:v1'
const changed = 'cardinal-display-change'
type Display = { factor: number; mode: 'auto' | 'manual' | 'unknown' }

function desktop(): Display {
  // Save physical pixels/inch so browser zoom and Windows scaling can change.
  let ppi = 0
  try { ppi = Number(localStorage.getItem(key)) } catch { /* Storage unavailable */ }
  const factor = ppi / devicePixelRatio / 96
  return factor > 0 && factor <= 8 ? { factor, mode: 'manual' } : { factor: 1, mode: 'unknown' }
}

export function usePaperScale() {
  const [display, setDisplay] = useState<Display>(desktop)
  useEffect(() => {
    const bridge = (window as Window & { webkit?: { messageHandlers?: {
      cardinalPaperDisplay?: { postMessage: (request: null) => Promise<number> }
    } } }).webkit?.messageHandlers?.cardinalPaperDisplay
    let generation = 0
    let resolution: MediaQueryList
    function refresh() {
      const current = ++generation
      resolution?.removeEventListener('change', refresh)
      resolution = matchMedia('(resolution: ' + devicePixelRatio + 'dppx)')
      resolution.addEventListener('change', refresh)
      if (!bridge) return setDisplay(desktop())
      void bridge.postMessage(null).catch(() => 0).then(factor => {
        if (generation === current) setDisplay(factor > 0 && factor <= 8 ? { factor, mode: 'auto' } : desktop())
      })
    }
    refresh()
    const events = ['resize', 'pageshow', 'focus', 'storage', changed]
    for (const event of events) window.addEventListener(event, refresh)
    return () => {
      generation++
      resolution.removeEventListener('change', refresh)
      for (const event of events) window.removeEventListener(event, refresh)
    }
  }, [])
  return display
}

export function PaperScale({ mode, apply }: { mode: Display['mode']; apply: (factor: number) => void }) {
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState('')
  const line = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  if (mode === 'auto') return <div><strong>实际尺寸</strong>iPad 自动适配</div>

  function save(reset: boolean) {
    const length = input.current?.valueAsNumber ?? 0
    const pixels = line.current?.getBoundingClientRect().width ?? 0
    const factor = pixels * 25.4 / length / 96
    if (!reset && !(factor >= 0.1 && factor <= 8)) {
      setError('请填写实测的毫米数。')
      return
    }
    try {
      if (reset) localStorage.removeItem(key)
      else localStorage.setItem(key, String(factor * devicePixelRatio * 96))
    } catch {
      setError('无法保存，请允许本机存储。')
      return
    }
    window.dispatchEvent(new Event(changed))
    setEditing(false)
    apply(reset ? 1 : factor)
  }

  return <section className="paper-scale">
    <div><strong>实际尺寸</strong>
      <button aria-expanded={editing} onClick={() => { setEditing(!editing); setError('') }}>
        {editing ? '取消' : mode === 'manual' ? '重新校准' : '校准屏幕'}
      </button>
    </div>
    {editing && <>
      用实体尺测量下方两端之间的距离。
      <div className="scale-line" ref={line} />
      <div>
        <input ref={input} type="number" step="any" inputMode="decimal" aria-label="实测长度" placeholder="实测长度"
          onKeyDown={e => { if (e.key === 'Enter') save(false) }} /> mm
        <button onClick={() => save(false)}>应用</button>
        {mode === 'manual' && <button onClick={() => save(true)}>重置</button>}
      </div>
      {error && <small role="status">{error}</small>}
    </>}
  </section>
}
