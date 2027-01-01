import { pasteTarget } from '../ipadFields'
import PenPresets from './PenPresets'
import { categories, type Category } from '../editor/toolPreferences'
import type { Card } from './cardStorage'
import { setLink } from './CanvasLink'
import { linkOf, type LinkTarget, type PickPdf } from './links'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { EditorSnapshot, NoteEditor } from '../editor'
import { isGeometry, rounded, shapes } from '../editor/geometry'
import { Numeric, StyleControls } from './StyleControls'
import ObjectToolbar from './ObjectToolbar'
import type { PdfRegion } from '../pdf/pdfRegion'
import WorkspaceIcon from '../WorkspaceIcon'

const tools = [
  ['select', '选择', 'M4 2l12 9-6 1-3 6z'],
  ['pen', '画笔', 'M3 17l2-8 7-5 4 4-5 7z M12 4l2-2 4 4-2 2 M3 17l5-5 M9 11h.1'],
  ['highlighter', '荧光笔', 'M3 15l4-4 3 3-4 3H3z M6 10l8-8 4 4-8 8z M10 18h7'],
  ['eraser', '橡皮擦', 'M3 12l9-10 6 6-8 9H7z M7 8l6 6 M10 17h7'],
  ['text', '文字', 'M4 6V3h12v3 M10 3v14 M7 17h6'],
  ['shapes', '图形', ''],
  ['line', '线条', 'M3 16L17 4M10 4h7v7'],
] as const

const names = ['矩形', '正方形', '椭圆', '正圆', '三角形', '菱形', '平行四边形', '梯形']
const icons = [
  'M2 6h20v12H2z', 'M4 4h16v16H4z', 'M2 12a10 6 0 1 0 20 0a10 6 0 1 0 -20 0',
  'M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0', 'M12 3L22 20H2Z', 'M12 2L22 12L12 22L2 12Z',
  'M7 5H22L17 19H2Z', 'M7 5H17L22 19H2Z',
]

type Controls = Omit<EditorSnapshot, 'viewport'>

function ToolOptions({ editor, state }: { editor: NoteEditor; state: Controls }) {
  const { tool, nib, color, brushSize, inkOnly } = state
  const pen = tool === 'pen'
  const shape = isGeometry(tool)
  const text = tool === 'text'
  const { lasso, excluded } = state.preferences
  if (tool === 'pan') return <div className="card-tool-bar card-settings">
    <button onClick={() => editor.setTool('pen')}>退出平移</button>
  </div>
  if (tool === 'select') return <div className="card-tool-bar card-settings selection-options" role="group" aria-label="选择选项">
    <div className="card-option card-segment">
      <button aria-pressed={!lasso} onClick={() => editor.setPreferences({ lasso: false })}>矩形框选</button>
      <button title="仅限触控笔，鼠标仍使用矩形框选" aria-pressed={lasso} onClick={() => editor.setPreferences({ lasso: true })}>自由套索</button>
    </div>
    <div className="card-option selection-filters">
      {(Object.keys(categories) as Category[]).map(key => <label key={key}>
        <input type="checkbox" checked={!excluded.includes(key)} onChange={event => editor.setPreferences({
          excluded: event.target.checked ? excluded.filter(k => k !== key) : [...excluded, key],
        })} />{categories[key]}
      </label>)}
    </div>
  </div>

  return <div className="card-tool-bar card-settings" role="group" aria-label="工具选项">
    {pen && <select aria-label="笔型" value={nib}
      onChange={event => editor.setNib(event.target.value as typeof nib)}>
      <option value="fountain">钢笔</option><option value="ballpoint">圆珠笔</option><option value="brush">秀丽笔</option>
    </select>}
    {shape && <StyleControls key={tool} mode={tool === 'line' ? 'line' : 'shape'}
      data={{ color, ...state.shapeStyle, strokeWidth: brushSize }}
      change={({ color, strokeWidth, ...rest }) => {
        if (typeof color === 'string') editor.setBrush({ color })
        if (typeof strokeWidth === 'number') editor.setBrush({ size: strokeWidth })
        editor.setShapeStyle(rest)
      }} />}
    {rounded(tool) && <Numeric name="圆角" value={Number(state.shapeStyle.radius ?? 0)}
      change={radius => editor.setShapeStyle({ radius })} />}
    {tool === 'eraser' && <Numeric name="橡皮擦直径" label="直径" value={state.preferences.eraserDiameter}
      min={.5} max={80} change={eraserDiameter => editor.setPreferences({ eraserDiameter })} />}
    {tool === 'eraser' && <div className="card-option card-segment">
      <button aria-pressed={!inkOnly} onClick={() => editor.setInkOnly(false)}>全部对象</button>
      <button aria-pressed={inkOnly} onClick={() => editor.setInkOnly(true)}>仅笔迹</button>
    </div>}
    {(pen || text || tool === 'highlighter') &&
      <PenPresets key={tool} marker={tool === 'highlighter'} editor={editor} presets={state.preferences[tool]} text={text} />}
  </div>
}

type ToolbarProps = { canInsertPdf: boolean; adjust: (id: string, region: PdfRegion) => void; editor: NoteEditor; open: (region: PdfRegion) => void; cards: Card[]; insert: PickPdf; follow: (link: LinkTarget) => void }

export default function CardToolbar({ editor, open, canInsertPdf, insert, adjust, cards, follow }: ToolbarProps) {
  const state = useSyncExternalStore(editor.subscribe, editor.getControlsSnapshot)
  const touchRelease = useRef({ tool: '', time: -Infinity })
  const imageInput = useRef<HTMLInputElement>(null)
  const [inserting, setInserting] = useState(false)
  const [choosing, setChoosing] = useState(false)
  // Empty id inserts a standalone link. Otherwise edit the selected object.
  const [linkId, setLinkId] = useState<string | null>(null)
  const linking = linkId !== null && (!linkId || state.selection[0] === linkId)
  const target = linking && linkId ? editor.committedDocument.objects.find(o => o.id === linkId) : undefined
  const currentLink = target && linkOf(target)
  function pickPdf(mode: 'page' | 'link') {
    setLinkId(null)
    insert(mode, target?.id)
  }
  const dock = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!linking && !inserting) return
    const controller = new AbortController()
    const { signal } = controller
    function close() { setLinkId(null); setInserting(false) }
    document.addEventListener('keydown', event => { if (event.key === 'Escape') close() }, { signal })
    document.addEventListener('pointerdown', event => {
      if (!dock.current?.contains(event.target as Node)) close()
      else if (inserting && !(event.target as Element).closest('.insert-picker,[aria-label="插入"]')) setInserting(false)
    }, { signal })
    return () => controller.abort()
  }, [linking, inserting])
  const [last, setLast] = useState('rectangle')
  const active = shapes.includes(state.tool)
  const current = active ? state.tool : last
  function selectTool(tool: string) {
    setInserting(false)
    setLinkId(null)
    if (tool === 'shapes') {
      editor.setTool(current)
      setChoosing(!choosing || !!state.selection.length)
    } else {
      setChoosing(false)
      if (tool === 'select' && state.tool === 'select' && state.selection.length) editor.select([])
      if (shapes.includes(tool)) setLast(tool)
      editor.setTool(tool)
    }
  }
  return <>
    {!!state.selection.length && <ObjectToolbar editor={editor} open={open} adjust={adjust} follow={follow}
      editLink={id => { setChoosing(false); setLinkId(id) }} />}
    <div ref={dock} className="card-tool-dock">
      <input ref={imageInput} type="file" accept="image/*" hidden aria-label="选择图片"
        onChange={event => {
          const image = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (image) void editor.importImage(image)
        }} />
      {inserting && <div className="card-tool-bar insert-picker" role="group" aria-label="插入选项">
        <button className="text-button" aria-label="添加 PDF 选区" disabled={!canInsertPdf}
          title={canInsertPdf ? undefined : '请先打开 PDF'} onClick={() => { setInserting(false); insert('insert') }}>
          添加 PDF 选区
          {!canInsertPdf && <span>请先打开 PDF</span>}
        </button>
        <button className="text-button" onClick={() => { setInserting(false); imageInput.current?.click() }}>导入图片</button>
      </div>}
      {linking && <div className="card-tool-bar card-settings link-picker" role="group" aria-label="链接目标">
        <select aria-label="链接到 Card" value={currentLink?.kind === 'card' ? currentLink.cardId : ''} disabled={!cards.length} onChange={event => {
          const card = cards.find(c => c.id === event.target.value)
          if (card) setLink(editor, { kind: 'card', cardId: card.id }, card.title, target?.id)
          setLinkId(null)
        }}>
          <option value="" disabled>{cards.length ? '链接到 Card…' : '暂无其他 Card'}</option>
          {cards.map(card => <option key={card.id} value={card.id}>{card.title}</option>)}
        </select>
        <button className="text-button" aria-pressed={currentLink?.kind === 'page'} onClick={() => pickPdf('page')}>链接到 PDF 页面</button>
        <button className="text-button" aria-pressed={currentLink?.kind === 'position'} onClick={() => pickPdf('link')}>链接到 PDF 位置</button>
        <button className="tool-button" aria-label="关闭链接选项" onClick={() => setLinkId(null)}><WorkspaceIcon name="close" /></button>
      </div>}
      {choosing && active && !state.selection.length && <div className="card-tool-bar shape-picker" role="group" aria-label="选择图形">
        {shapes.map((kind, i) => <button key={kind} title={names[i]} aria-label={names[i]} aria-pressed={kind === current} onClick={() => selectTool(kind)}>
          <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
            strokeLinejoin="round" aria-hidden="true"><path d={icons[i]} /></svg>
        </button>)}
      </div>}
      {!inserting && !linking && !state.selection.length && <ToolOptions editor={editor} state={state} />}
      <div className="card-tool-bar card-main-tools" role="toolbar" aria-label="Card 工具">
        {tools.map(([tool, title, path]) => <button key={tool} title={title} aria-label={title} className="tool-button"
          aria-pressed={tool === 'shapes' ? active : state.tool === tool}
          onPointerUp={event => {
            if (event.pointerType !== 'touch' || !event.isPrimary) return
            const box = event.currentTarget.getBoundingClientRect()
            if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) return
            touchRelease.current = { tool, time: performance.now() }
            selectTool(tool)
          }} onClick={event => {
            const last = touchRelease.current
            if (!event.detail || last.tool !== tool || performance.now() - last.time > 500) selectTool(tool)
          }}>
          <svg width="20" height="20" viewBox={tool === 'shapes' ? '0 0 24 24' : '0 0 20 20'} fill="none" stroke="currentColor"
            strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d={tool === 'shapes' ? icons[shapes.indexOf(current)] :
              tool === 'select' && state.preferences.lasso ? 'M6 13C-1 10 2 3 10 3S21 12 12 14Q6 16 6 13Q7 10 9 13Q12 17 5 18' : path} />
          </svg>
        </button>)}
        <button className="tool-button" title="插入链接" aria-label="插入链接" aria-expanded={linkId === ''}
          onClick={() => { setInserting(false); setChoosing(false); setLinkId(linkId === '' ? null : '') }}>
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor"
            strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
            <path d="M8 6l3-3a4.25 4.25 0 0 1 6 6l-3 3M6 8l-3 3a4.25 4.25 0 0 0 6 6l3-3M7 13l6-6" />
          </svg>
        </button>
        <button className="tool-button" title="插入" aria-label="插入" aria-expanded={inserting}
          onClick={() => { setChoosing(false); setLinkId(null); setInserting(value => !value) }}>
          <WorkspaceIcon name="insert" />
        </button>
        <div className="card-history">
          <span className="card-divider" />
          <button className="tool-button" title="撤销" aria-label="撤销" disabled={!state.canUndo} onClick={() => editor.undo()}>↶</button>
          <button className="tool-button" title="重做" aria-label="重做" disabled={!state.canRedo} onClick={() => editor.redo()}>↷</button>
          <button className="tool-button" title="粘贴 (Ctrl+V)" aria-label="粘贴" data-paste="icon"
            ref={pasteTarget(payload => void editor.pasteFromClipboard(undefined, payload))} onClick={() => void editor.pasteFromClipboard()}>
            <WorkspaceIcon name="paste" />
          </button>
        </div>
      </div>
    </div>
  </>
}
