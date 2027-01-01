import { useEffect, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import type { CardWorkspaceActions } from './cards/useCards'
import { verifySavedCanvas, waitForCanvasSaves } from './cards/canvasPersistence'
import BackupControls from './backup/BackupControls'
import { ACTIVE_DATASET_KEY, readActiveDataset, WORKSPACE_LOCK, workspaceDataset } from './dataset'
import WorkspaceIcon from './WorkspaceIcon'
import Editor from './workspace/Editor'
import WorkspaceMenu from './workspace/WorkspaceMenu'
import { Workspaces } from './workspace/WorkspacePages'
import { useWorkspaceSessions } from './workspace/useWorkspaceSessions'
import { useWorkspaceNavigation } from './workspace/useWorkspaceNavigation'
import { clearTabs, readWorkspaces } from './workspace/workspaceStorage'
import './App.css'

function WorkspaceLease({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    let cancelled = false
    let release: (() => void) | undefined
    const controller = new AbortController()
    void navigator.locks.request(WORKSPACE_LOCK, { mode: 'shared', signal: controller.signal }, async () => {
      if (cancelled) return
      if (readActiveDataset() !== workspaceDataset) {
        window.location.reload()
        return
      }
      await new Promise<void>((resolve) => {
        release = resolve
        setReady(true)
      })
    }).catch((error) => {
      if (!cancelled) console.error('Could not open workspace', error)
    })
    return () => {
      cancelled = true
      controller.abort()
      release?.()
    }
  }, [])
  return ready ? children : <p role="status">正在打开本地工作区…</p>
}

export default function App() {
  const cards = useRef<CardWorkspaceActions>(null)
  const [busy, setBusy] = useState(false)
  const [paused, setPaused] = useState(false)
  const [importingPdf, setImportingPdf] = useState(false)
  const sessions = useWorkspaceSessions()
  const { active, commit, update } = sessions
  const [operationError, setOperationError] = useState('')
  const navigation = useWorkspaceNavigation(sessions)
  const { page, goTo, selectWorkspace } = navigation

  function clearWorkspace() {
    if (window.confirm('清空当前工作区打开的标签？Library 文档会保留。')) void update(active.id, clearTabs)
  }

  async function deleteDocuments(keys: string[]) {
    setOperationError('')
    setBusy(true)
    try {
      const live = cards.current?.captureCanvases()
      if (live === undefined) throw new Error('当前画布还未准备好，请稍后重试。')
      await Promise.all(live.map(verifySavedCanvas))
      const { deleteResources } = await import('./library/batch')
      flushSync(() => setPaused(true))
      await waitForCanvasSaves()
      await navigator.locks.request(WORKSPACE_LOCK, { ifAvailable: true }, async (lock) => {
        if (!lock) throw new Error('请关闭 Cardinal Notes 的其他标签页后重试。')
        if (readActiveDataset() !== workspaceDataset) throw new Error('当前数据已切换，请刷新后重试。')
        await deleteResources(keys)
      })
      await commit(() => readWorkspaces())
    } catch (cause) {
      setOperationError(cause instanceof Error ? cause.message : '无法删除资源。')
    } finally {
      setPaused(false)
      setBusy(false)
    }
  }

  useEffect(() => {
    function reloadDataset(event: StorageEvent) {
      if (event.key === ACTIVE_DATASET_KEY && readActiveDataset() !== workspaceDataset) window.location.reload()
    }
    window.addEventListener('storage', reloadDataset)
    return () => window.removeEventListener('storage', reloadDataset)
  }, [])

  return (
    <div className="app-shell">
      <header className="app-header" data-editor={page === 'editor' ? '' : undefined}>
        <nav className="app-header-start app-pages" aria-label="主导航">
          <button type="button" className="tool-button home-button" aria-label="Home" title="Home"
            hidden={page !== 'editor'} disabled={busy} onClick={() => goTo('library')}>
            <WorkspaceIcon name="home" />
          </button>
          {page !== 'editor' && (
            <>
              <button type="button" className="text-button" aria-current={page === 'library' ? 'page' : undefined}
                disabled={busy} onClick={() => goTo('library')}>Library</button>
              <button type="button" className="text-button" aria-current={page === 'workspaces' ? 'page' : undefined}
                disabled={busy} onClick={() => goTo('workspaces')}>Workspaces</button>
            </>
          )}
        </nav>
        {page === 'editor' && (
          <WorkspaceMenu active={active} items={sessions.items} disabled={busy || importingPdf}
            onSelect={selectWorkspace} onClear={clearWorkspace} />
        )}
        {page !== 'editor' && (
          <button className="text-button workspace-menu-trigger" aria-label={'返回 ' + active.name} title={'返回 ' + active.name}
            disabled={busy} onClick={() => goTo('editor')}>
            <WorkspaceIcon name="split" /><span>{active.name}</span><WorkspaceIcon name="right" />
          </button>
        )}
        <BackupControls
          disabled={busy || importingPdf}
          captureCanvases={() => cards.current?.captureCanvases()}
          setBusy={setBusy}
          setPaused={setPaused}
        />
      </header>
      {(operationError || sessions.error) && <div className="workspace-error" role="alert">
        <span>{operationError || sessions.error}</span>
        {operationError && <button type="button" className="tool-button" aria-label="关闭错误"
          onClick={() => setOperationError('')}><WorkspaceIcon name="close" /></button>}
      </div>}
      <div className="app-workspace" inert={busy}>
        {page === 'workspaces' && <Workspaces items={sessions.items} disabled={importingPdf}
          onSelect={selectWorkspace} onCreate={navigation.createWorkspace} onRename={navigation.renameWorkspace}
          onCopy={navigation.copyWorkspace} onFolder={(id, folderId) => update(id, session => ({ ...session, folderId }))}
          onDelete={navigation.deleteWorkspace} />}
        {!paused && (
          <WorkspaceLease>
            <Editor key={active.id}
              cards={cards}
              onPdfImportingChange={setImportingPdf}
              sessions={sessions}
              page={page}
              onOpenDocument={navigation.openLibraryDocument}
              onDelete={deleteDocuments}
            />
          </WorkspaceLease>
        )}
      </div>
    </div>
  )
}
