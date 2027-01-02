import { darkPaper, paperChange, watchPaper } from './editor/appearance'
import { useSyncExternalStore } from 'react'

const key = 'cardinal-notes:appearance'
const system = matchMedia('(prefers-color-scheme: dark)')
const choices = { system: '跟随系统', light: '浅色模式', dark: '深色模式' }
type Theme = keyof typeof choices
const subscribers = new Set<() => void>()
function read(): Theme {
  try {
    const value = localStorage.getItem(key)
    if (value === 'dark' || value === 'light') return value
  } catch { /* Storage is optional for appearance. */ }
  return 'system'
}
let preference = read()
function apply() {
  const resolved = preference === 'system' ? (system.matches ? 'dark' : 'light') : preference
  if (document.documentElement.dataset.theme !== resolved) {
    document.documentElement.dataset.theme = resolved
    window.dispatchEvent(new Event(paperChange))
  }
  const host = window as Window & { webkit?: { messageHandlers?: { cardinalTheme?: { postMessage(mode: Theme): void } } } }
  host.webkit?.messageHandlers?.cardinalTheme?.postMessage(preference)
  subscribers.forEach(update => update())
}
apply()
system.addEventListener('change', () => { if (preference === 'system') apply() })
window.addEventListener('storage', event => {
  if (event.key === key || event.key === null) {
    preference = read()
    apply()
  }
})
function subscribe(update: () => void) {
  subscribers.add(update)
  return () => { subscribers.delete(update) }
}

export const useDarkPaper = () => useSyncExternalStore(watchPaper, darkPaper)

export function ThemeSetting() {
  const theme = useSyncExternalStore(subscribe, () => preference)
  return <label className="theme-setting">外观设置
    <select aria-label="外观设置" value={theme} onChange={event => {
      preference = event.target.value as Theme
      try { localStorage.setItem(key, preference) } catch { /* Session only. */ }
      apply()
    }}>
      {Object.entries(choices).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select>
  </label>
}
