import { nativeIos } from './platform'
import { installIpadFields } from './ipadFields'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'

if (nativeIos) {
  document.documentElement.dataset.nativeIos = ''
  installIpadFields()
  // Request focus from the actual finger gesture, before WebKit's synthetic
  // click. Leave Pencil input, text selection and scrolling to the system.
  let field: HTMLElement | null = null
  document.addEventListener('pointerdown', event => {
    field = event.pointerType === 'touch' && event.isPrimary && event.target instanceof Element
      ? event.target.closest<HTMLElement>('input[type=search],input[type=text],input:not([type]),textarea,[contenteditable=plaintext-only]')
      : null
  }, true)
  document.addEventListener('pointercancel', () => { field = null }, true)
  document.addEventListener('pointerup', event => {
    const target = field
    field = null
    if (!target || event.pointerType !== 'touch' || !event.isPrimary || target === document.activeElement) return
    if (target.contains(document.elementFromPoint(event.clientX, event.clientY))) target.focus()
  }, true)
  const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]')
  if (viewport && !viewport.content.includes('viewport-fit=')) viewport.content += ', viewport-fit=cover'
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
