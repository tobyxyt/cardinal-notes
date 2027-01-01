import { useCallback, useEffect, useState } from 'react'
import {
  changeSession, GENERAL_WORKSPACE, readCheckpoints, readLegacyWorkspace, readWorkspaces, READING_CHECKPOINT, restoreViews, updateWorkspaces, WORKSPACES_KEY,
  type WorkspaceData, type WorkspaceSession,
} from './workspaceStorage'

export function useWorkspaceSessions() {
  const [data, setData] = useState(() => {
    try {
      const stored = readWorkspaces()
      const pending = readCheckpoints()
      return restoreViews(stored, pending)
    } catch {
      return readLegacyWorkspace()
    }
  })
  const [selectedId, setSelectedId] = useState<string | null>(() =>
    sessionStorage.getItem('cardinal-notes:sync-workspace') ?? GENERAL_WORKSPACE)
  const [error, setError] = useState('')
  const active = data.items.find(({ id }) => id === selectedId) ?? data.items.find(({ id }) => id === (data.activeId ?? GENERAL_WORKSPACE))!

  const commit = useCallback(async (change: (data: WorkspaceData) => WorkspaceData | Promise<WorkspaceData>, select = false) => {
    try {
      const next = await updateWorkspaces(change)
      setData(next)
      setSelectedId((id) => select || !next.items.some((item) => item.id === id) ? next.activeId : id)
      setError('')
      return true
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法保存工作区。')
      return false
    }
  }, [])

  const update = useCallback((id: string, change: (session: WorkspaceSession) => WorkspaceSession) =>
    commit((current) => changeSession(current, id, change)), [commit])

  useEffect(() => {
    sessionStorage.removeItem('cardinal-notes:sync-workspace')
    const pending = readCheckpoints()
    void commit((current) => {
      const initial = { ...current, activeId: GENERAL_WORKSPACE }
      return restoreViews(initial, pending)
    }).then((saved) => {
      if (saved && pending.length && JSON.stringify(readCheckpoints()) === JSON.stringify(pending)) {
        try { sessionStorage.removeItem(READING_CHECKPOINT) } catch { /* optional checkpoint */ }
      }
    })
    function sync(event: StorageEvent) {
      if (event.key !== WORKSPACES_KEY || event.newValue === null) return
      try {
        const latest = readWorkspaces()
        setData(latest)
        setSelectedId((id) => latest.items.some((item) => item.id === id) ? id : latest.activeId)
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '无法读取工作区。')
      }
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [commit])

  return { active, items: data.items, commit, update, error }
}
