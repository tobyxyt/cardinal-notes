import { useSyncExternalStore } from 'react'
import { goodNotesId, perfectFreehand, type EditorSnapshot, type NoteEditor, type NoteObject } from '../editor'
import type { PdfRegion } from '../pdf/pdfRegion'
import { regionIn } from './pdfReferenceIndex'
import WorkspaceIcon from '../WorkspaceIcon'

const tools = [
  ['select', '选择', 'M4 2l12 9-6 1-3 6z'],
  ['pan', '平移', 'M6 10V5a1.4 1.4 0 0 1 3 0v4-6a1.4 1.4 0 0 1 3 0v6-4a1.4 1.4 0 0 1 3 0v5-2a1.4 1.4 0 0 1 3 0v4q0 6-7 6H9q-2 0-4-3l-3-4q-1-3 2-2l2 2'],
  ['pen', '画笔', 'M3 17l2-8 7-5 4 4-5 7z M12 4l2-2 4 4-2 2 M3 17l5-5 M9 11h.1'],
  ['highlighter', '荧光笔', 'M3 15l4-4 3 3-4 3H3z M6 10l8-8 4 4-8 8z M10 18h7'],
  ['eraser', '橡皮擦', 'M3 12l9-10 6 6-8 9H7z M7 8l6 6 M10 17h7'],
  ['text', '文字', 'M4 6V3h12v3 M10 3v14 M7 17h6'],
  ['rectangle', '矩形', 'M3 4h14v12H3z'],
  ['ellipse', '椭圆', 'M2 10a8 7 0 1 0 16 0 8 7 0 1 0-16 0'],
] as const

function TransformOptions({ editor, object, lock }: { editor: NoteEditor; object: NoteObject; lock: boolean }) {
  const { scaleX, rotation } = object.transform
  const percent = Math.abs(scaleX / (object.original?.scaleX ?? 1)) * 100
  function input(action: 'scale' | 'angle', label: string, value: number, unit: string) {
    const display = +value.toFixed(2)
    return <span className="card-option">
      <label>{label} <input key={object.id + ':' + display} type="number" step="any" defaultValue={display}
        aria-label={'元素' + label} inputMode="decimal"
        onKeyDown={event => {
          if (event.key === 'Escape') event.currentTarget.value = String(display)
          if (event.key === 'Enter' || event.key === 'Escape') event.currentTarget.blur()
        }}
        onBlur={event => {
          const field = event.currentTarget
          const next = field.valueAsNumber
          field.value = String(display)
          if (Number.isFinite(next) && next !== display && editor.getSnapshot().selection[0] === object.id)
            editor.transformSelection(action, next)
        }} />{unit}</label>
      <button className="tool-button" title={'恢复' + label} aria-label={'恢复' + label}
        onClick={() => editor.transformSelection(action)}>↺</button>
    </span>
  }
  return <div className="card-tool-bar card-transform">
    {input('scale', '缩放', percent, '%')}
    {input('angle', '旋转', rotation, '°')}
    <button className="text-button" aria-pressed={lock} onClick={() => editor.setLockRatio(!lock)}>锁定比例</button>
    <button className="text-button" onClick={() => editor.transformSelection('ratio')}>恢复比例</button>
    <button className="text-button" onClick={() => editor.transformSelection('reset')}>恢复全部</button>
    <button className="tool-button" aria-label="删除所选" onClick={() => editor.removeObjects([object.id])}><WorkspaceIcon name="trash" /></button>
  </div>
}

const colors = [
  ['墨黑', '#242735'], ['紫色', '#655ab0'], ['蓝色', '#3078d4'],
  ['绿色', '#148775'], ['红色', '#dc505b'], ['黄色', '#ffc83d'],
] as const

type Controls = Omit<EditorSnapshot, 'viewport'>

function ToolOptions({ editor, state }: { editor: NoteEditor; state: Controls }) {
  const { tool, algorithm, nib, color, brushSize, outline, inkOnly } = state
  const pen = tool === 'pen'
  const ink = pen || tool === 'highlighter'
  const shape = tool === 'rectangle' || tool === 'ellipse'
  const text = tool === 'text'
  if (tool === 'select') return null

  return <div className="card-tool-bar card-settings" role="group" aria-label="工具选项">
    {ink && <div className="card-option">
      <select aria-label="笔迹引擎" value={algorithm} onChange={event => editor.setInkAlgorithm(event.target.value)}>
        <option value={goodNotesId}>GoodNotes-Ink</option>
        <option value={perfectFreehand.id}>Perfect Freehand</option>
      </select>
      {pen && algorithm === goodNotesId && <select aria-label="笔型" value={nib}
        onChange={event => editor.setNib(event.target.value as typeof nib)}>
        <option value="fountain">钢笔</option><option value="ballpoint">圆珠笔</option><option value="brush">秀丽笔</option>
      </select>}
    </div>}
    {shape && <div className="card-option card-segment">
      <button aria-pressed={!outline} onClick={() => editor.setOutline(false)}>实心</button>
      <button aria-pressed={outline} onClick={() => editor.setOutline(true)}>描边</button>
    </div>}
    {tool === 'eraser' && <div className="card-option card-segment">
      <button aria-pressed={!inkOnly} onClick={() => editor.setInkOnly(false)}>全部对象</button>
      <button aria-pressed={inkOnly} onClick={() => editor.setInkOnly(true)}>仅笔迹</button>
    </div>}
    {tool === 'pan' && <label className="card-option">
      <input type="checkbox" checked={state.twoFingerPan} onChange={event => editor.setTwoFingerPan(event.target.checked)} />
      仅双指平移
    </label>}
    {(ink || shape || text) && <div className="card-option card-colors">
      {colors.map(([name, value]) => <button key={value} title={name} aria-label={name}
        aria-pressed={color === value} onClick={() => editor.setBrush({ color: value })}>
        <span style={{ background: value }} />
      </button>)}
      <label className="card-custom" title="自定义颜色">
        {!colors.some(([, value]) => value === color) && <span style={{ background: color }} />}
        <input aria-label="自定义颜色" type="color" value={color}
          onChange={event => editor.setBrush({ color: event.target.value })} />
      </label>
    </div>}
    {(ink || text || (shape && outline)) && <label className="card-option card-range">
      {text ? '字号' : '粗细'}
      <input aria-label={text ? '字号' : '粗细'} type="range" min={text ? 8 : 1}
        max={text ? 80 : 20} step={text ? 1 : 0.5} value={brushSize}
        onChange={event => editor.setBrush({ size: Number(event.target.value) })} />
      <output>{brushSize}</output>
    </label>}
    {ink && algorithm === perfectFreehand.id && <label className="card-option card-range">
      平滑
      <input aria-label="平滑" type="range" min="0" max="100" value={Math.round(state.brush.smoothing * 100)}
        onChange={event => editor.setBrush({ smoothing: Number(event.target.value) / 100 })} />
      <output>{Math.round(state.brush.smoothing * 100)}</output>
    </label>}
  </div>
}

type ToolbarProps = { adjust: (id: string, region: PdfRegion) => void; editor: NoteEditor; open: (region: PdfRegion) => void; insert: () => void }

export default function CardToolbar({ editor, open, insert, adjust }: ToolbarProps) {
  const state = useSyncExternalStore(editor.subscribe, editor.getControlsSnapshot)
  const object = state.selection.length === 1 ? editor.committedDocument.objects.find(o => o.id === state.selection[0]) : null
  const region = object && regionIn(object)
  return <>
    <div className="card-tool-dock">
      {object && <TransformOptions editor={editor} object={object} lock={state.lockRatio} />}
      {(state.selection.length > 1 || region || object?.type === 'text') && <div className="card-tool-bar">
        {region && object && <button className="text-button" onClick={() => adjust(object.id, region)}>调整选区</button>}
        {region && <button className="text-button" onClick={() => open(region)}>跳转到 PDF 来源</button>}
        {object?.type === 'text' && <button className="text-button" onClick={() => editor.editObject(object.id)}>编辑文字</button>}
        {!object && <button className="tool-button" aria-label="删除所选" onClick={() => editor.removeObjects(state.selection)}><WorkspaceIcon name="trash" /></button>}
      </div>}
      {!state.selection.length && <ToolOptions editor={editor} state={state} />}
      <div className="card-tool-bar card-main-tools" role="toolbar" aria-label="Card 工具">
        {tools.map(([tool, title, path]) => <button key={tool} title={title} aria-label={title} className="tool-button"
          aria-pressed={state.tool === tool} onClick={() => editor.setTool(tool)}>
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor"
            strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path} /></svg>
        </button>)}
        <button className="tool-button" title="插入 PDF 选区" aria-label="插入 PDF 选区" onClick={insert}>
          <WorkspaceIcon name="insert" />
        </button>
        <div className="card-history">
          <span className="card-divider" />
          <button className="tool-button" title="撤销" aria-label="撤销" disabled={!state.canUndo} onClick={() => editor.undo()}>↶</button>
          <button className="tool-button" title="重做" aria-label="重做" disabled={!state.canRedo} onClick={() => editor.redo()}>↷</button>
        </div>
      </div>
    </div>
  </>
}
