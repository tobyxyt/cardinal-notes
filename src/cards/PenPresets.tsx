import { useEffect, useRef, useState } from 'react'
import { unitsToMm, unitsToPt, mmToUnits, ptToUnits, clamp } from '../editor/paper'
import type { NoteEditor } from '../editor'
import type { Presets } from '../editor/toolPreferences'
import { colors } from './StyleControls'

type Value = string | number
type Edit = { index: number; value: Value }
type Drag = { index: number; x: number; y: number; timer: number; ready: boolean; to: number }

export default function PenPresets({ editor, presets, text, marker }: { marker: boolean; editor: NoteEditor; presets: Presets; text: boolean }) {
  const sizeLabel = text ? '字号' : '粗细'
  // Marker tools store a quarter of the nominal rendered width.
  const multiplier = marker ? 4 : 1
  const display = (size: number) => +(text ? unitsToPt(size) : unitsToMm(size * multiplier)).toFixed(2)
  const unit = text ? 'pt' : 'mm'
  const min = display(text ? 8 : .5), max = display(text ? 80 : 20), step = text ? .5 : .01
  const [edit, setEdit] = useState<Edit>()
  const panel = useRef<HTMLDivElement>(null)
  const editing = !!edit
  useEffect(() => {
    if (!editing) return
    const dismiss = (e: PointerEvent) => {
      if (!panel.current?.contains(e.target as Node) && !(e.target as Element).closest('.preset-strip')) setEdit(undefined)
    }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setEdit(undefined) }
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('keydown', key)
    }
  }, [editing])

  function save(remove = false) {
    if (!edit) return
    const { index, value } = edit
    function update<T extends Value>(items: T[], next: T): [T[], T] {
      const copy = [...items]
      if (remove) copy.splice(index, 1)
      else copy.splice(index, 1, next)
      return [copy, copy[Math.min(index, copy.length - 1)]]
    }
    if (typeof value === 'string') {
      const [colors, color] = update(presets.colors, value)
      editor.setPresets({ ...presets, colors, color })
    } else {
      const stored = presets.sizes[index]
      const raw = stored !== undefined && display(stored) === value ? stored :
        text ? ptToUnits(value) : clamp(mmToUnits(value) / multiplier, .5, 20)
      const [sizes, size] = update(presets.sizes, raw)
      editor.setPresets({ ...presets, sizes, size })
    }
    setEdit(undefined)
  }

  const color = typeof edit?.value === 'string'
  const list: Value[] = color ? presets.colors : presets.sizes
  const adding = edit?.index === list.length
  const duplicate = edit && list.some((v, i) => (typeof v === 'string' ? v : display(v)) === edit.value && i !== edit.index)
  const invalid = edit && typeof edit.value === 'number' && !(edit.value >= min && edit.value <= max)
  return <>
    <Strip items={presets.colors} current={presets.color} label="颜色" edit={setEdit}
      select={value => editor.setBrush({ color: value })}
      reorder={colors => editor.setPresets({ ...presets, colors })} />
    <Strip items={presets.sizes} current={presets.size} label={sizeLabel} unit={unit} display={display}
      edit={item => setEdit(item && { ...item, value: display(Number(item.value)) })}
      select={value => editor.setBrush({ size: value })}
      reorder={sizes => editor.setPresets({ ...presets, sizes })} />
    {edit && <div ref={panel} className="card-tool-bar card-settings preset-panel" role="group" aria-label="编辑预设">
      {typeof edit.value === 'string' ? <>
        <input aria-label="预设颜色" type="color" value={edit.value} onChange={e => setEdit({ ...edit, value: e.target.value })} />
        <output>{edit.value.toUpperCase()}</output>
      </> : <>
        <input aria-label={sizeLabel} type="range" min={min} max={max} step={step} value={edit.value || min}
          onChange={e => setEdit({ ...edit, value: e.target.valueAsNumber })} />
        <input aria-label={sizeLabel + '数值'} type="number" min={min} max={max} step={step} inputMode="decimal"
          value={Number.isNaN(edit.value) ? '' : edit.value} onChange={e => setEdit({ ...edit, value: e.target.valueAsNumber })} />{unit}
      </>}
      {!adding && <button disabled={list.length === 1} onClick={() => save(true)}>删除</button>}
      <button onClick={() => setEdit(undefined)}>取消</button>
      <button className="preset-save" disabled={!!duplicate || !!invalid} onClick={() => save()}>
        {duplicate ? '已存在' : adding ? '添加' : '完成'}
      </button>
    </div>}
  </>
}

function Strip<T extends Value>({ items, current, label, edit, select, reorder, display = n => n, unit }: {
  display?: (value: number) => number; unit?: string
  items: T[]; current: T; label: string; edit: (edit?: Edit) => void; select: (v: T) => void; reorder: (items: T[]) => void
}) {
  const drag = useRef<Drag | null>(null)
  const suppress = useRef(false)
  const [over, setOver] = useState(-1)
  function clear() {
    window.clearTimeout(drag.current?.timer)
    drag.current = null
    setOver(-1)
  }
  useEffect(() => () => window.clearTimeout(drag.current?.timer), [])
  function move(from: number, to: number) {
    if (from === to || to < 0 || to >= items.length) return
    const next = [...items]
    next.splice(to, 0, ...next.splice(from, 1))
    reorder(next)
    edit()
  }
  return <div className="preset-strip" role="group" aria-label={label + '预设'}>
    <div className="card-option card-colors preset-list" data-font={label === '字号' || undefined}>
      {items.map((value, index) => {
        const name = typeof value === 'string' ? colors.find(c => c[1] === value)?.[0] ?? value : label + ' ' + display(value) + ' ' + unit
        const size = typeof value === 'number' ? Math.min(20, value * 1.6 + 2) : 0
        return <button key={value} aria-label={name} title={name + ' · 再次点击编辑，长按拖动排序'}
          aria-pressed={current === value} data-drop={over === index || undefined}
          onPointerDown={e => {
            if (!e.isPrimary || e.button !== 0) return
            clear()
            suppress.current = false
            const button = e.currentTarget
            button.setPointerCapture(e.pointerId)
            drag.current = { index, to: index, x: e.clientX, y: e.clientY, ready: false, timer: window.setTimeout(() => {
              if (drag.current) {
                drag.current.ready = true
                setOver(index)
              }
            }, 320) }
          }}
          onPointerMove={e => {
            const d = drag.current
            if (!d || !e.isPrimary) return
            const distance = Math.hypot(e.clientX-d.x, e.clientY-d.y)
            if (distance < 5 && !suppress.current) return
            suppress.current = true
            const row = e.currentTarget.parentElement!
            if (!d.ready && e.pointerType !== 'mouse') {
              window.clearTimeout(d.timer)
              row.scrollLeft += d.x - e.clientX
              d.x = e.clientX
              return
            }
            d.ready = true
            const rect = row.getBoundingClientRect()
            if (e.clientX < rect.left+12) row.scrollLeft -= 10
            if (e.clientX > rect.right-12) row.scrollLeft += 10
            const i = Array.from(row.children).findIndex(child => e.clientX < child.getBoundingClientRect().right)
            d.to = i < 0 ? items.length-1 : i
            setOver(d.to)
          }}
          onPointerUp={() => {
            const d = drag.current
            if (d?.ready && suppress.current) move(d.index, d.to)
            clear()
          }}
          onContextMenu={e => e.preventDefault()}
          onPointerCancel={clear}
          onKeyDown={e => {
            if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
              e.preventDefault()
              move(index, index + (e.key === 'ArrowLeft' ? -1 : 1))
            }
          }}
          onClick={e => {
            if (e.detail && suppress.current) return
            if (current === value) edit({ index, value })
            else { edit(); select(value) }
          }}>
          {typeof value === 'string' ? <span style={{ background: value }} /> :
            label === '字号' ? display(value) : <i style={{ width: size, height: size }} />}
        </button>
      })}
    </div>
    <button className="preset-add" aria-label={'添加' + label} onClick={() =>
      edit({ index: items.length, value: typeof current === 'string' ? '#4878df' : label === '字号' ? 22 : 4 })}>＋</button>
  </div>
}
