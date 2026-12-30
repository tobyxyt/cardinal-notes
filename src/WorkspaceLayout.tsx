import { useEffect, useRef, type CSSProperties, type PointerEvent, type ReactNode } from 'react'
import WorkspaceIcon from './WorkspaceIcon'

export type WorkspaceMode = 'pdf' | 'split' | 'card'
export type Layout = { mode: WorkspaceMode; pdfWidth: number }

const LAYOUT_KEY = 'cardinal-notes:workspace-layout'
const SNAP = 15
const MIN_PANE_PIXELS = 244

export function loadLayout(): Layout {
  try {
    const value = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? 'null') as Layout | null
    if (value && ['pdf', 'split', 'card'].includes(value.mode) &&
        Number.isFinite(value.pdfWidth) && value.pdfWidth >= SNAP && value.pdfWidth <= 100 - SNAP) return value
  } catch {
    // An unavailable preference does not prevent opening the workspace.
  }
  return { mode: 'split', pdfWidth: 50 }
}

type Drag = {
  pointerId: number
  start: number
  offset: number
  raw: number
  moved: boolean
}

function splitRatio(percent: number, available: number) {
  const minimum = Math.min(44, Math.max(SNAP, MIN_PANE_PIXELS / Math.max(1, available) * 100))
  return Math.max(minimum, Math.min(100 - minimum, percent))
}

export default function WorkspaceLayout({
  layout, onChange, pdf, card, overlay,
}: {
  layout: Layout
  onChange: (layout: Layout) => void
  pdf: ReactNode
  card: ReactNode
  overlay: ReactNode
}) {
  return <SplitPane dataMode={layout.mode} left={pdf} right={card} overlay={overlay} ids={['pdf-pane', 'card-pane']} labels={['PDF', 'Card']}
    mode={layout.mode === 'pdf' ? 'left' : layout.mode === 'card' ? 'right' : 'split'} width={layout.pdfWidth}
    onChange={(mode, pdfWidth) => onChange({ mode: mode === 'left' ? 'pdf' : mode === 'right' ? 'card' : 'split', pdfWidth })} />
}

export type SplitMode = 'left' | 'right' | 'split'

export function SplitPane({ left, right, overlay, ids, labels, mode, width, onChange, dataMode = mode }: {
  left: ReactNode
  right: ReactNode
  overlay?: ReactNode
  ids: [string, string]
  labels: [string, string]
  dataMode?: string
  mode: SplitMode
  width: number
  onChange: (mode: SplitMode, width: number) => void
}) {
  const restore = '展开 ' + labels[mode === 'right' ? 0 : 1] + '，恢复双栏'
  const surface = useRef<HTMLDivElement>(null)
  const separator = useRef<HTMLDivElement>(null)
  const edge = useRef<HTMLButtonElement>(null)
  const drag = useRef<Drag | null>(null)
  const frame = useRef(0)
  const returnFocus = useRef(false)

  useEffect(() => {
    // Prevent touch momentum from consuming the first tap after a divider drag.
    const divider = separator.current!
    function preventScroll(event: TouchEvent) {
      if (event.cancelable && drag.current) event.preventDefault()
    }
    divider.addEventListener('touchmove', preventScroll, { passive: false })
    return () => divider.removeEventListener('touchmove', preventScroll)
  }, [])

  function clearPreview() {
    cancelAnimationFrame(frame.current)
    frame.current = 0
    surface.current?.style.removeProperty('--drag-ratio')
    if (surface.current) {
      delete surface.current.dataset.resizing
      delete surface.current.dataset.snap
    }
    drag.current = null
  }

  useEffect(() => {
    clearPreview()
    if (returnFocus.current) {
      returnFocus.current = false
      if (mode === 'split') separator.current?.focus()
      else edge.current?.focus()
    }
    return clearPreview
  }, [mode])

  function changeMode(next: SplitMode) {
    returnFocus.current = true
    onChange(next, width)
  }

  function reset() {
    clearPreview()
    onChange('split', 50)
  }

  function startResize(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0 || drag.current) return
    const divider = event.currentTarget
    divider.focus({ preventScroll: true })
    divider.setPointerCapture(event.pointerId)
    drag.current = {
      pointerId: event.pointerId,
      start: event.clientX,
      offset: event.clientX - divider.getBoundingClientRect().left,
      raw: width,
      moved: false,
    }
    event.preventDefault()
  }

  function updatePosition(event: PointerEvent<HTMLDivElement>, current: Drag) {
    const bounds = surface.current!.getBoundingClientRect()
    const available = bounds.width - event.currentTarget.offsetWidth
    if (available <= 0) return
    current.moved ||= Math.abs(event.clientX - current.start) >= 3
    current.raw = (event.clientX - bounds.left - current.offset) / available * 100
  }

  function resize(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current
    if (!current || current.pointerId !== event.pointerId) return
    updatePosition(event, current)
    if (!current.moved || frame.current) return
    frame.current = requestAnimationFrame(() => {
      frame.current = 0
      const element = surface.current!
      element.dataset.resizing = ''
      element.dataset.snap = current.raw <= SNAP ? 'left' : current.raw >= 100 - SNAP ? 'right' : ''
      element.style.setProperty('--drag-ratio', String(current.raw / 100))
    })
  }

  function endResize(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current
    if (!current || current.pointerId !== event.pointerId) return
    updatePosition(event, current)
    const available = surface.current!.clientWidth - event.currentTarget.offsetWidth
    clearPreview()
    if (!current.moved || available <= 0) return
    if (current.raw <= SNAP) changeMode('right')
    else if (current.raw >= 100 - SNAP) changeMode('left')
    else onChange('split', splitRatio(current.raw, available))
  }

  const style = { '--split-ratio': width / 100 } as CSSProperties

  return (
    <div className="split-workspace" data-mode={dataMode} data-visible={mode} ref={surface} style={style}>
      <div className={'workspace-pane pane-left ' + ids[0]} id={ids[0]} inert={mode === 'right'}>{left}</div>
      <div className={'workspace-pane pane-right ' + ids[1]} id={ids[1]} inert={mode === 'left'}>{right}</div>
      <div
        className="workspace-divider"
        ref={separator}
        hidden={mode !== 'split'}
        role="separator"
        tabIndex={0}
        aria-label={'调整 ' + labels.join(' 和 ') + ' 栏宽'}
        aria-orientation="vertical"
        aria-controls={ids.join(' ')}
        aria-valuemin={SNAP}
        aria-valuemax={100 - SNAP}
        aria-valuenow={Math.round(width)}
        title="拖动调整宽度，双击恢复等宽"
        onPointerDown={startResize}
        onPointerMove={resize}
        onPointerUp={endResize}
        onPointerCancel={clearPreview}
        onLostPointerCapture={clearPreview}
        onDoubleClick={reset}
        onKeyDown={(event) => {
          const { key } = event
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', 'Escape'].includes(key)) return
          if (key === 'Escape' && !drag.current) return
          event.preventDefault()
          event.stopPropagation()
          if (key === 'Escape') clearPreview()
          else if (key === 'Home') changeMode('right')
          else if (key === 'End') changeMode('left')
          else if (key === 'Enter') reset()
          else {
            const available = surface.current!.clientWidth - event.currentTarget.offsetWidth
            const delta = key === 'ArrowLeft' ? -5 : 5
            onChange('split', splitRatio(width + delta, available))
          }
        }}
      />
      {overlay}
      {mode !== 'split' && (
        <button
          type="button"
          className="workspace-edge"
          ref={edge}
          onPointerUp={(event) => {
            // Some touch browsers suppress the click immediately after a separator drag.
            if (event.pointerType !== 'touch' || !event.isPrimary) return
            const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
            if (event.clientX >= left && event.clientX <= right && event.clientY >= top && event.clientY <= bottom) {
              changeMode('split')
            }
          }}
          onClick={(event) => {
            if ('pointerType' in event.nativeEvent && event.nativeEvent.pointerType === 'touch') return
            changeMode('split')
          }}
          aria-label={restore}
          title={restore}
        >
          <WorkspaceIcon name={mode === 'right' ? 'right' : 'left'} />
        </button>
      )}
    </div>
  )
}
