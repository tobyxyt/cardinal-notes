import { chromium, expect } from '@playwright/test'
import { createServer } from 'vite'
import { serve } from '../scripts/sync-server.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
const dir = mkdtempSync(join(tmpdir(), 'live-notes-'))
const web = await createServer({ mode: 'test', server: { host: '127.0.0.1', port: 4173, strictPort: true } })
const browser = await chromium.launch({ channel: 'chrome' })
let server
const id = randomUUID()
let packets = 0
async function open() {
  const page = await browser.newPage()
  page.on('pageerror', (e) => console.log(e.message))
  page.on('websocket', (s) => {
    if (s.url().endsWith('/live'))
      s.on('framesent', (e) => {
        if (JSON.parse(e.payload).action === 'publish') packets++
      })
  })
  await page.addInitScript((id) => {
    if (!localStorage.getItem('cardinal-notes:cards:v2'))
      localStorage.setItem(
        'cardinal-notes:cards:v2',
        JSON.stringify({
          activeId: id,
          items: [{ id, title: 'Shared', persistenceKey: 'cardinal-notes:card:' + id }],
          pendingDeletes: [],
        }),
      )
  }, id)
  await page.goto('http://127.0.0.1:4173/#lan=' + server.localCode)
  await page.waitForFunction(() => document.querySelector('.card-surface')?.noteEditor)
  await expect(page.locator('.lan-trigger i')).toHaveAttribute('data-state', 'ok', { timeout: 15000 })
  await page.evaluate(() => (window.originalEditor = document.querySelector('.card-surface').noteEditor))
  return page
}
const ids = (p) => p.evaluate(() => window.originalEditor.committedDocument.objects.map((o) => o.id))
const draw = (p) =>
  p.evaluate(() =>
    window.originalEditor.addObject({
      type: 'ink',
      transform: { x: 120, y: 100 },
      data: { path: 'M0 0 L2 2', opacity: 1, algorithm: 'pen', color: '#123456', strokeWidth: 1 },
    }),
  )
try {
  await web.listen()
  server = await serve(dir, 47831, 0)
  const a = await open()
  server.close()
  server = await serve(dir, 47831, 0)
  const b = await open()
  await expect(a.locator('.lan-trigger i')).toHaveAttribute('data-state', 'ok', { timeout: 10000 })
  await a.locator('.lan-trigger').click()
  const t = Date.now(),
    first = await draw(a)
  await b.waitForFunction((id) => window.originalEditor.committedDocument.objects.some((o) => o.id === id), first, {
    timeout: 3500,
  })
  console.log('Committed ink to mounted peer', Date.now() - t, 'ms')
  const second = await draw(b)
  await expect.poll(() => ids(a)).toEqual([first, second])
  await a.evaluate(() => window.originalEditor.undo())
  await expect.poll(() => ids(b)).toEqual([second])
  await a.evaluate(() => window.originalEditor.redo())
  await expect.poll(() => ids(b)).toEqual([first, second])
  await a.evaluate(async () => {
    const { loadCards, saveCards } = await import('/src/cards/cardStorage.ts')
    const c = loadCards()
    c.items[0].title = 'Renamed'
    saveCards(c)
  })
  await expect
    .poll(() => b.evaluate(() => JSON.parse(localStorage.getItem('cardinal-notes:cards:v2')).items[0].title))
    .toEqual('Renamed')
  for (const p of [a, b])
    assert.ok(await p.evaluate(() => document.querySelector('.card-surface').noteEditor === window.originalEditor))
  await a.evaluate(
    async (pdf) => {
      const { createLibraryCard } = await import('/src/library/batch.ts')
      const { updateLibrary } = await import('/src/library/libraryStorage.ts')
      const { importPdf } = await import('/src/pdf/pdfDocument.ts')
      const folder = crypto.randomUUID()
      await updateLibrary((d) => ({ ...d, folders: [{ id: folder, name: 'New folder', parentId: null }] }))
      await createLibraryCard(folder, 'New card')
      await importPdf(
        new File([Uint8Array.from(atob(pdf), (c) => c.charCodeAt(0))], 'Notes.pdf', { type: 'application/pdf' }),
      )
    },
    (await import('./sync-fixture.mjs')).PDF,
  )
  await expect
    .poll(
      () =>
        b.evaluate(async () => {
          const { loadCards } = await import('/src/cards/cardStorage.ts')
          const { readLibrary } = await import('/src/library/libraryStorage.ts')
          const { listPdfs } = await import('/src/pdf/pdfStorage.ts')
          return [
            loadCards().items.length,
            readLibrary().folders.length,
            (await listPdfs()).length,
            window.originalEditor === document.querySelector('.card-surface').noteEditor,
          ]
        }),
      { timeout: 12000 },
    )
    .toEqual([2, 1, 1, true])
  assert.ok(packets >= 4)
  console.log('WebSocket, no reload, remote-safe undo and redo, catalog updates passed', packets)
} finally {
  await browser.close()
  server?.close()
  await web.close()
  rmSync(dir, { recursive: true, force: true })
}
