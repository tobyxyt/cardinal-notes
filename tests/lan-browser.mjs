import { chromium, expect } from '@playwright/test'
import { testPort, testTransport } from './sync-fixture.mjs'
import { createServer } from 'vite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { serve } from '../scripts/sync-server.mjs'
import assert from 'node:assert/strict'
import { PDF } from './sync-fixture.mjs'

const dir = mkdtempSync(join(tmpdir(), 'cardinal-lan-'))
const vite = await createServer({ plugins: [testTransport], server: { port: 4173, host: '127.0.0.1', strictPort: true } })
const browser = await chromium.launch({ channel: 'chrome' })
let server
const open = async () => {
  const page = await browser.newPage()
  // Hold automatic delivery while creating offline forks and injecting HTTP faults.
  await page.addInitScript(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => !window.live })
  })
  page.on('pageerror', (err) => console.error(err.message))
  await page.goto('http://127.0.0.1:4173')
  await page.waitForSelector('.card-surface')
  return page
}
const button = (page, name) => page.getByRole('button', { name, exact: true })
async function panel(page) {
  if (!(await page.locator('.lan-dialog').isVisible())) await button(page, '局域网同步').click()
}
async function pair(page) {
  await panel(page)
  await page.getByLabel('配对码').fill(server.localCode)
  await button(page, '配对并同步').click()
  await expect(page.locator('.lan-dialog')).not.toBeVisible()
  await panel(page)
  await expect(button(page, '立即同步')).toBeEnabled()
}
async function send(page, reload = false) {
  await panel(page)
  const ready = reload ? page.waitForEvent('load', { timeout: 15000 }) : null
  await button(page, '立即同步').click()
  try {
    if (ready) {
      await ready
      await page.waitForSelector('.lan-trigger')
    } else await expect(page.locator('.lan-dialog p').first()).toContainText('已同步', { timeout: 15000 })
  } catch (e) {
    console.error(await page.locator('.lan-dialog').innerText())
    throw e
  }
}
async function inspect(page) {
  return page.evaluate(async () => {
    const { loadCards } = await import('/src/cards/cardStorage.ts')
    const { readCanvas } = await import('/src/cards/canvasPersistence.ts')
    const { listPdfs } = await import('/src/pdf/pdfStorage.ts')
    const { readLibrary } = await import('/src/library/libraryStorage.ts')
    const cards = loadCards().items
    return {
      titles: cards.map((c) => c.title).sort(),
      docs: await Promise.all(cards.map((c) => readCanvas(c.persistenceKey))),
      pdfs: await listPdfs(),
      library: readLibrary(),
    }
  })
}
async function rename(page, name) {
  await page.evaluate(async (name) => {
    const { loadCards, saveCards } = await import('/src/cards/cardStorage.ts')
    const cards = loadCards()
    cards.items.find((c) => c.title === 'Shared').title = name
    saveCards(cards)
  }, name)
}
try {
  await vite.listen()
  server = await serve(dir, testPort, 0)
  const a = await open(),
    b = await open()
  await a.evaluate(async (pdf) => {
    const { makeCard, saveCards, loadCards } = await import('/src/cards/cardStorage.ts')
    const { writeCanvas } = await import('/src/cards/canvasPersistence.ts')
    const { identity, emptyDocument } = await import('/src/editor/document.ts')
    const { updateLibrary } = await import('/src/library/libraryStorage.ts')
    const { importPdf } = await import('/src/pdf/pdfDocument.ts')
    const state = loadCards(),
      card = makeCard(state.items)
    card.title = 'Shared'
    const doc = emptyDocument()
    const canvas = document.createElement('canvas')
    doc.objects = [
      {
        type: 'ink',
        id: 'ink',
        transform: identity,
        data: { path: 'M0 0 L2 2', opacity: 1, algorithm: 'pen', color: '#123456', strokeWidth: 1 },
      },
      {
        type: 'image',
        id: 'image',
        transform: identity,
        data: { url: canvas.toDataURL(), width: 300, height: 150 },
      },
    ]
    await writeCanvas(card.persistenceKey, { document: doc, viewport: { x: 0, y: 0, zoom: 1 } })
    state.items.push(card)
    state.connections = [[card.id, state.items[0].id]]
    saveCards(state)
    const { file } = await importPdf(
      new File([Uint8Array.from(atob(pdf), (c) => c.charCodeAt(0))], 'Shared.pdf', { type: 'application/pdf' }),
    )
    const id = crypto.randomUUID()
    await updateLibrary(() => ({
      folders: [{ id, name: 'LAN', parentId: null }],
      placements: [{ folderId: id, pdfId: file.id }],
      cardPlacements: [{ folderId: id, cardId: card.id }],
    }))
  }, PDF)
  await pair(a)
  await send(a)
  await button(a, '配对 iPad').click()
  await expect(a.locator('.lan-dialog img')).toBeVisible()
  server.close()
  server = await serve(dir, testPort, 0)
  await pair(b)
  let resumed = false
  await b.route('**/v1', async (route) => {
    const body = route.request().postDataJSON()
    if (body.action !== 'read') return route.continue()
    if (body.pos === 524288 && !resumed) {
      resumed = true
      return route.abort()
    }
    if (resumed && body.pos === 0) throw new Error('partial bytes were discarded')
    return route.continue()
  })
  await button(b, '立即同步').click()
  await expect(b.locator('.lan-dialog p').first()).toContainText('连接失败', { timeout: 15000 })
  assert.ok(resumed)
  await b.evaluate(() => {
    const write = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key === 'cardinal-notes:active-dataset') {
        Storage.prototype.setItem = write
        throw new DOMException('simulated quota', 'QuotaExceededError')
      }
      return write.call(this, key, value)
    }
  })
  await button(b, '立即同步').click()
  await expect(b.locator('.lan-dialog p').first()).toContainText('存储空间不足', { timeout: 15000 })
  await b.unroute('**/v1')
  assert.deepEqual((await inspect(b)).titles, ['Card 1'])
  await send(b, true)
  const initial = await inspect(b)
  assert.deepEqual(initial.titles, ['Card 1', 'Card 1', 'Shared'])
  assert.equal(initial.pdfs[0].name, 'Shared.pdf')
  assert.equal(initial.docs.find((d) => d?.document.objects.length).document.objects.length, 2)
  await send(a)
  assert.deepEqual((await inspect(a)).library, initial.library)
  console.log('Initial union, PDF, ink, image, folders and restart passed')
  // Use the real canvas writer for two independent offline edits to a closed Card.
  async function addInk(page, id) {
    await panel(page)
    await page.evaluate(async (id) => {
      const { loadCards } = await import('/src/cards/cardStorage.ts')
      const { openCanvas, waitForCanvasSaves } = await import('/src/cards/canvasPersistence.ts')
      const key = loadCards().items.find((c) => c.title === 'Shared').persistenceKey
      const canvas = await openCanvas(key)
      const doc = canvas.data.document
      let notify
      const editor = {
        committedDocument: doc,
        getSnapshot: () => canvas.data,
        subscribe(callback) {
          notify = callback
          return () => {}
        },
        complete() {},
      }
      const writer = canvas.watch(editor, (msg) => {
        if (msg) throw new Error(msg)
      })
      editor.committedDocument = { ...doc, objects: [...doc.objects, { ...doc.objects[0], id }] }
      notify()
      writer.close()
      await waitForCanvasSaves(key)
    }, id)
    assert.ok((await inspect(page)).docs.some((d) => d?.document.objects.some((o) => o.id === id)))
  }
  await addInk(a, 'left')
  await addInk(b, 'right')
  const writes = []
  const observe = (req) => {
    if (!req.url().endsWith('/v1') || req.method() !== 'POST') return
    const body = req.postDataJSON()
    if (body.action === 'batchWrite') writes.push(body.items.length)
    if (body.action === 'write') writes.push(-1)
  }
  a.on('request', observe)
  b.on('request', observe)
  await send(a)
  await send(b)
  await send(a)
  a.off('request', observe)
  b.off('request', observe)
  assert.deepEqual(writes, [1, 1])
  for (const page of [a, b]) {
    const shared = (await inspect(page)).docs.find((d) => d?.document.objects.length)
    assert.deepEqual(
      shared.document.objects.map((o) => o.id),
      ['ink', 'image', 'left', 'right'],
    )
  }
  console.log('Concurrent strokes converged with only one new object uploaded per side')
  await panel(a)
  await panel(b)
  await rename(a, 'Windows')
  await rename(b, 'Tablet')
  await send(a)
  await button(b, '立即同步').click()
  await expect(b.getByLabel('处理冲突')).toBeVisible()
  await b.getByLabel('处理冲突').selectOption('both')
  b.once('dialog', (d) => d.accept())
  await Promise.all([b.waitForEvent('load', { timeout: 15000 }), button(b, '应用选择并同步').click()])
  await send(a)
  const result = await inspect(a)
  assert.deepEqual(result.titles, ['Card 1', 'Card 1', 'Tablet', 'Windows (副本)'])
  await send(a)
  await button(b, 'Home').click()
  await b.locator('#tree-pane').getByRole('button', { name: 'LAN', exact: true }).click()
  await button(b, '管理 Windows (副本)').first().click()
  b.once('dialog', (d) => d.accept())
  await b.getByRole('menuitem', { name: '永久删除' }).click()
  await expect.poll(async () => (await inspect(b)).titles.length).toBe(3)
  await send(b)
  await send(a)
  assert.deepEqual((await inspect(a)).titles, ['Card 1', 'Card 1', 'Tablet'])
  console.log('Concurrent offline renames, both copies, replay and deletion passed')
  await panel(a)
  await a.route('**/v1', async (route) => {
    if (route.request().postDataJSON().action !== 'publish') return route.continue()
    await route.fetch()
    await route.abort()
  })
  const change = async (name) =>
    a.evaluate(async (title) => {
      const { saveCards, loadCards } = await import('/src/cards/cardStorage.ts')
      const state = loadCards()
      state.items.find((c) => c.title !== 'Card 1').title = title
      saveCards(state)
    }, name)
  await change('No ACK')
  await button(a, '立即同步').click()
  await expect(a.locator('.lan-dialog p').first()).toContainText('连接失败')
  await a.unroute('**/v1')
  await change('Recovered')
  await button(a, '关闭').click()
  await a.evaluate(() => {
    window.live = true
    window.dispatchEvent(new Event('online'))
  })
  await expect(a.locator('.lan-trigger i')).toHaveAttribute('data-state', 'ok', { timeout: 20000 })
  await button(b, '关闭').click()
  await b.evaluate(() => {
    window.live = true
    window.dispatchEvent(new Event('online'))
  })
  await expect.poll(async () => (await inspect(b)).titles).toContain('Recovered')
  await b.waitForSelector('.lan-trigger')
  assert.ok((await inspect(b)).titles.includes('Recovered'))
  await expect(b.locator('#tree-pane')).toBeVisible()
  console.log('Quota failure, lost ACK, automatic recovery and Library position passed')
} finally {
  await browser.close()
  server?.close()
  await vite.close()
  rmSync(dir, { recursive: true, force: true })
}
