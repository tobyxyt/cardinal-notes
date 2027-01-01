import { unitsToMm, unitsToPt, ptToUnits, mmToUnits } from '../editor/paper'
import { useState } from 'react'
import type { ObjectData } from '../editor'
import { ends, hasFill, hasStroke, patterns, type LineData, type Paint } from '../editor/geometry'

export const colors = [
  ['墨黑', '#242735'], ['紫色', '#655ab0'], ['蓝色', '#3078d4'],
  ['绿色', '#148775'], ['红色', '#db4253'], ['黄色', '#ffc83d'],
]
export function Palette({ color, change, values }: { color: string; change: (value: string) => void; values?: string[] }) {
  const swatches = values?.map(v => colors.find(c => c[1] === v) ?? [v,v]) ?? colors
  return <div className="card-option card-colors">
    {swatches.map(([name, value]) => <button key={value} title={name} aria-label={name}
      aria-pressed={color === value} onClick={() => change(value)}>
      <span style={{ background: value }} />
    </button>)}
    <label className="card-custom" title="自定义颜色">
      {color && !swatches.some(([, value]) => value === color) && <span style={{ background: color }} />}
      <input aria-label="自定义颜色" type="color" value={color || "#242735"} onChange={event => change(event.target.value)} />
    </label>
  </div>
}

export function Numeric({ name, label, value, min = 0, max = 10000, disabled, change, suffix = 'mm' }: {
  name: string; label?: string; disabled?: boolean; value: number; min?: number; max?: number; suffix?: string; change: (n: number) => void
}) {
  const toDisplay = suffix === 'mm' ? unitsToMm : suffix === 'pt' ? unitsToPt : (n: number) => n
  const toDocument = suffix === 'mm' ? mmToUnits : suffix === 'pt' ? ptToUnits : (n: number) => n
  const display = +toDisplay(value).toFixed(2)
  return <label className="card-number">{label ?? name}
    <input disabled={disabled} key={display} type="number" step="any" min={toDisplay(min)} max={toDisplay(max)} defaultValue={display}
      aria-label={name} inputMode="decimal" onKeyDown={event => {
        if (event.key === 'Escape') event.currentTarget.value = String(display)
        if (event.key === 'Enter' || event.key === 'Escape') event.currentTarget.blur()
      }}
      onBlur={event => {
        const field = event.currentTarget
        const n = field.valueAsNumber
        field.value = String(display)
        if (Number.isFinite(n) && n !== display) change(Math.min(max, Math.max(min, toDocument(n))))
      }} />{suffix}
  </label>
}

export function StyleControls({ mode, data, change, compact, palette }: {
  palette?: string[]
  compact?: { panel: string; toggle: (panel: string) => void }
  mode: 'shape' | 'line' | 'text' | 'ink' | 'marker'; data: Paint; change: (patch: ObjectData) => void
}) {
  const [expanded, setPanel] = useState('')
  const panel = compact?.panel ?? expanded
  const shape = mode === 'shape'
  const line = mode === 'line'
  const stroke = panel === '描边'
  const color = stroke ? data.strokeColor ?? data.color : data.color
  const alpha = mode === 'marker' ? 'opacity' : stroke || line ? 'strokeAlpha' : 'fillAlpha'
  const alphaValue = Number((data as ObjectData)[alpha] ?? 1)
  function swatch(name: string, value: string, enabled = true) {
    return <button className="style-trigger" title={name} aria-label={name} aria-expanded={panel === name} onClick={() => compact ? compact.toggle(name) : setPanel(panel === name ? '' : name)}>
      <span className={name === '描边' && enabled ? 'stroke-swatch' : ''} style={{ background: enabled ? value : 'linear-gradient(135deg, white 43%, #d54e54 44% 56%, white 57%)' }} />{!compact && name}
    </button>
  }
  const enabled = stroke ? hasStroke(data) : hasFill(data)
  return <>
    {shape ? <>
      {swatch('填充', data.color, hasFill(data))}
      {swatch('描边', data.strokeColor ?? data.color, hasStroke(data))}
    </> : swatch('颜色', data.color)}
    {!compact && (line || shape && hasStroke(data)) && <Numeric name="粗细" value={data.strokeWidth ?? 2} min={.5} max={80}
      change={strokeWidth => change({ strokeWidth })} />}
    {!compact && line && <LineStyle data={data as LineData} change={change} />}
    {['填充','描边','颜色'].includes(panel) && <div className={compact ? 'object-panel' : 'color-panel'}>
      {shape && <button aria-pressed={!enabled} onClick={() => {
        // Keep one visible paint when switching from an outline to a solid.
        const patch: ObjectData = stroke ? { outline: !enabled } : { fill: !enabled }
        if (enabled && stroke && !hasFill(data)) patch.fill = true
        if (enabled && !stroke && !hasStroke(data)) patch.outline = true
        change(patch)
      }}>无{panel}</button>}
      <Palette color={color} values={palette} change={value => {
        if (!shape) change({ color: value })
        else if (stroke) change({ strokeColor: value, outline: true })
        else change({ color: value, fill: true, strokeColor: data.strokeColor ?? data.color })
      }} />
      {(shape || line || mode === 'marker') && <Numeric name={panel + '不透明度'} label="不透明度" suffix="%"
        value={alphaValue * 100} max={100} change={value => change({ [alpha]: value / 100 })} />}
    </div>}
  </>
}

export function LineStyle({ data, change }: { data: LineData; change: (patch: ObjectData) => void }) {
  const tips = ['无', '开口箭头', '实心箭头', '圆点']
  return <>
    <select aria-label="线形" value={data.pattern ?? 'solid'} onChange={event => change({ pattern: event.target.value })}>
      {patterns.map((p, i) => <option value={p} key={p}>{['实线', '虚线', '点线'][i]}</option>)}
    </select>
    {(['start', 'end'] as const).map(key => {
      const title = key === 'start' ? '起点' : '终点'
      return <select key={key} aria-label={title} value={data[key] ?? 'none'} onChange={event => change({ [key]: event.target.value })}>
        {ends.map((kind, i) => <option value={kind} key={kind}>{title} · {tips[i]}</option>)}
      </select>
    })}
  </>
}
