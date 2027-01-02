import { chromium, expect } from '@playwright/test'
import { testPort, testTransport } from './sync-fixture.mjs'
import { createServer } from 'vite'
import { serve } from '../scripts/sync-server.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
const dir = mkdtempSync(join(tmpdir(), 'live-notes-'))
const web = await createServer({ plugins: [testTransport], mode: 'test', server: { host: '127.0.0.1', port: 4173, strictPort: true } })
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
  server = await serve(dir, testPort, 0)
  const a = await open()
  server.close()
  server = await serve(dir, testPort, 0)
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
  await a.keyboard.press('Escape')
  const startText = (page, id) => page.evaluate((id) => {
    const editor = window.originalEditor
    editor.startText({ x: 220, y: 180 }, editor.committedDocument.objects.find(o => o.id === id))
  }, id)
  const field = a.locator('.card-text-input')
  const textOn = page => page.evaluate(() => window.originalEditor.committedDocument.objects
    .filter(o => o.type === 'text').map(o => o.data.text))
  await startText(a)
  await field.fill('开始')
  await expect.poll(() => textOn(b)).toEqual(['开始'])
  const textId = (await ids(b)).at(-1)
  await expect(b.locator('.card-text-lock')).toHaveCount(1)
  await startText(b, textId)
  await expect(b.locator('.card-text-input')).toHaveCount(0)
  await b.evaluate(id => window.originalEditor.removeObjects([id]), textId)
  assert.ok((await ids(b)).includes(textId))
  await field.dispatchEvent('compositionstart')
  await field.fill('开始pin')
  const before = await a.evaluate(() => getSelection().focusOffset)
  const times = []
  for (let i = 0; i < 5; i++) {
    const time = Date.now()
    const stroke = await draw(b)
    await a.waitForFunction(id => window.originalEditor.committedDocument.objects.some(o => o.id === id), stroke,
      { timeout: 2000, polling: 5 })
    times.push(Date.now() - time)
  }
  console.log('Ink during composition (ms)', times)
  await a.waitForTimeout(550)
  assert.deepEqual(await textOn(b), ['开始'])
  await expect(field).toBeFocused()
  assert.equal(await a.evaluate(() => getSelection().focusOffset), before)
  await field.fill('开始拼')
  await field.dispatchEvent('compositionend')
  await expect.poll(() => textOn(b)).toEqual(['开始拼'])
  await field.fill('开始拼写')
  await field.press('Escape')
  await expect.poll(() => textOn(b)).toEqual(['开始拼写'])
  await expect(b.locator('.card-text-lock')).toHaveCount(0)
  await a.evaluate(() => window.originalEditor.undo())
  await expect.poll(() => textOn(b)).toEqual([])
  assert.equal((await ids(a)).length, 7)
  await a.evaluate(() => window.originalEditor.redo())
  await expect.poll(() => textOn(b)).toEqual(['开始拼写'])
  await startText(b, textId)
  await b.locator('.card-text-input').fill('接手')
  await expect.poll(() => textOn(a)).toEqual(['接手'])
  await startText(a)
  await field.fill('独立输入')
  await expect.poll(() => textOn(b)).toEqual(['接手', '独立输入'])
  await b.locator('.card-text-input').press('Escape')
  await field.press('Escape')
  console.log('Typing, lease, IME, independent edits, grouped undo and handoff passed')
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
