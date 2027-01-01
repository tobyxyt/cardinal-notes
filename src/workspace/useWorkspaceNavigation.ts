import { useEffect, useRef, useState } from 'react'
import type { LibraryDocument } from '../library/Library'
import type { useWorkspaceSessions } from './useWorkspaceSessions'
import { changeSession, FLUSH_VIEWS, GENERAL_WORKSPACE, newWorkspace, activate, type WorkspaceData, type WorkspaceSession } from './workspaceStorage'

export type Page = 'library' | 'workspaces' | 'editor'

export function useWorkspaceNavigation({ active, commit, update }: ReturnType<typeof useWorkspaceSessions>) {
  const [page, setPage] = useState<Page>(() => {
    const saved = sessionStorage.getItem('cardinal-notes:sync-page')
    return saved === 'library' || saved === 'workspaces' ? saved : 'editor'
  })
  useEffect(() => {
    sessionStorage.removeItem('cardinal-notes:sync-page')
    function remember() {
      sessionStorage.setItem('cardinal-notes:sync-page', page)
      sessionStorage.setItem('cardinal-notes:sync-workspace', active.id)
    }
    window.addEventListener('sync-reload', remember)
    return () => window.removeEventListener('sync-reload', remember)
  }, [page, active.id])
  const navigation = useRef(0)

  function goTo(page: Page) {
    window.dispatchEvent(new Event(FLUSH_VIEWS))
    navigation.current += 1
    setPage(page)
  }

  async function enterEditor(change: (data: WorkspaceData) => WorkspaceData) {
    window.dispatchEvent(new Event(FLUSH_VIEWS))
    const request = ++navigation.current
    const saved = await commit(change, true)
    if (saved && request === navigation.current) setPage('editor')
    return saved
  }

  function selectWorkspace(id: string) {
    return enterEditor((data) => {
      if (!data.items.some((item) => item.id === id)) throw new Error('该工作区已不存在。')
      return { ...data, activeId: id }
    })
  }

  function createWorkspace(name: string) {
    const session = newWorkspace(crypto.randomUUID(), name)
    return enterEditor((data) => ({ activeId: session.id, items: [...data.items, session] }))
  }

  function renameWorkspace(id: string, name: string) {
    if (id === GENERAL_WORKSPACE) return Promise.resolve(false)
    return update(id, (session) => ({ ...session, name }))
  }

  function copyWorkspace(id: string) {
    window.dispatchEvent(new Event(FLUSH_VIEWS))
    return commit(data => {
      const current = data.items.find(item => item.id === id)
      if (!current) throw new Error('该工作区已不存在。')
      const base = current.name + ' 副本'
      let name = base
      for (let n = 2; data.items.some(item => item.name === name); n++) name = base + ' ' + n
      return { ...data, items: [...data.items, { ...current, id: crypto.randomUUID(), name }] }
    })
  }

  function deleteWorkspace({ id, name }: WorkspaceSession) {
    if (id === GENERAL_WORKSPACE ||
        !window.confirm('删除工作区「' + name + '」？只删除工作区配置，Library 文档会保留。')) return
    void commit((data) => ({
      activeId: data.activeId === id ? GENERAL_WORKSPACE : data.activeId,
      items: data.items.filter((item) => item.id !== id),
    }))
  }

  function openLibraryDocument({ id, kind }: LibraryDocument) {
    void enterEditor((data) => ({
      ...changeSession(data, active.id, (session) => activate(session, kind + ':' + id)),
      activeId: active.id,
    }))
  }

  return { page, goTo, selectWorkspace, createWorkspace, renameWorkspace, copyWorkspace, deleteWorkspace, openLibraryDocument }
}
