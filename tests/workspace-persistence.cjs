const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const os = require('node:os')
const { chromium, expect } = require('@playwright/test')

const target = path.resolve(__dirname, '..')
const tempRoot = fs.realpathSync(os.tmpdir())
const scratch = fs.mkdtempSync(path.join(tempRoot, 'cardinal-reference-fixtures-'))
const newDist = path.join(target, 'dist')
const cachePrefix = 'cardinal-notes:pdf-reference-index:v4:'
const marker = (page) => page.locator('.pdf-history-mark')
const timeout = { timeout: 12_000 }
const tabs = page => page.locator('.document-pane .pane-tabs')
const pdfButton = (page, name) => tabs(page).getByRole('button', { name: name + '.pdf', exact: true })
const cardButton = (page, number) => tabs(page).getByRole('button', { name: 'Card ' + number, exact: true })
const menuButton = (page, side) => page.locator('#document-' + side).getByRole('button', {name:'打开资源'})
const picker = page => page.locator('.resource-picker')
async function pick(page, side, title) {
  await menuButton(page, side).click()
  await picker(page).getByRole('searchbox').fill(title)
  await picker(page).locator('.picker-entries button').filter({hasText:title}).first().click()
}
async function createCard(page) {
  await menuButton(page, 'right').click()
  await picker(page).getByText('快速新建 Card').click()
}
async function selectPdf(page, name) {
  if (await pdfButton(page, name).count()) await pdfButton(page, name).click()
  else await pick(page, 'left', name + '.pdf')
}

function makePdf(label, pageCount = 1, withOutline = false, media = '[0 0 612 792]') {
  const children = [3, ...Array.from({ length: pageCount - 1 }, (_, index) => index + 6)]
  const stream = '0.0 0.4 0.7 rg 40 650 110 110 re f\nBT /F1 18 Tf 100 600 Td (' + label + ') Tj ET'
  const parts = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count ' + pageCount + ' /Kids [' + children.map(id => id + ' 0 R').join(' ') + '] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox ' + media + ' /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + '\nendstream',
  ]
  for (let page = 2; page <= pageCount; page++) parts.push(parts[2])
  if (withOutline) {
    parts[0] = '<< /Type /Catalog /Pages 2 0 R /Outlines 7 0 R >>'
    parts[5] = parts[5].replace('/MediaBox', '/Rotate 90 /MediaBox')
    parts.push('<< /Type /Outlines /First 8 0 R /Last 8 0 R /Count 1 >>',
      '<< /Title (Second chapter) /Parent 7 0 R /Dest [6 0 R /Fit] >>')
  }
  const offsets = []
  let pdf = '%PDF-1.4\n'
  for (const [index, part] of parts.entries()) {
    offsets.push(Buffer.byteLength(pdf))
    pdf += (index + 1) + ' 0 obj\n' + part + '\nendobj\n'
  }
  const xref = Buffer.byteLength(pdf)
  pdf += 'xref\n0 ' + (parts.length + 1) + '\n0000000000 65535 f \n' + offsets.map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('')
  return Buffer.from(pdf + 'trailer\n<< /Size ' + (parts.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n')
}

async function waitEditor(page, key) {
  await page.waitForFunction(expected => {
    const host = document.querySelector('.card-surface')
    return host?.noteEditor && (!expected || host.dataset.key === expected)
  }, key ?? null)
}

// A navigation can cancel a pending IndexedDB transaction. Verify the actual
// stored object before testing reconstruction in a fresh editor.
async function waitForObjectSave(page, id) {
  const surface = page.locator('.card-surface')
  const expected = await surface.evaluate(({ noteEditor:e },id) => e.committedDocument.objects.find(o => o.id === id),id)
  expect(expected).toBeDefined()
  await expect.poll(() => surface.evaluate((host,{type,id}) => new Promise((resolve,reject) => {
    const req = indexedDB.open('cardinal-notes:canvas')
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      const db = req.result
      const get = db.transaction('objects').objectStore('objects').get([host.dataset.key,type,id])
      get.onsuccess = () => resolve(get.result)
      get.onerror = () => reject(get.error)
      db.close()
    }
  }),{type:expected.type,id})).toEqual(expected)
}

async function cardState(page) {
  return page.evaluate(() => {
    const dataset = localStorage.getItem('cardinal-notes:active-dataset')
    const prefix = dataset ? 'cardinal-notes:restore:' + dataset + ':' : 'cardinal-notes:'
    return JSON.parse(localStorage.getItem(prefix + 'cards:v2'))
  })
}

async function getPdfs(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const dataset = localStorage.getItem('cardinal-notes:active-dataset')
    const req = indexedDB.open(dataset ? 'cardinal-notes:restore:' + dataset + ':pdfs' : 'cardinal-notes:pdfs')
    req.onsuccess = () => {
      const db = req.result
      const get = db.transaction('metadata').objectStore('metadata').getAll()
      get.onsuccess = () => { db.close(); resolve(Object.fromEntries(get.result.map(p => [p.name, p.id]))) }
      get.onerror = () => reject(get.error)
    }
    req.onerror = () => reject(req.error)
  }))
}

async function putShapes(page, pdf, shapes, addImage = false) {
  await page.evaluate(({ pdf, shapes, addImage }) => {
    const editor = document.querySelector('.card-surface').noteEditor
    const doc = editor.getDocument()
    const transform = { x: 80, y: 75, scaleX: 1, scaleY: 1, rotation: 0, skewX: 0, skewY: 0 }
    for (const { id, regionX, x } of shapes) {
      doc.objects.push({
        id, type: 'pdf-region', transform: { ...transform, x: x ?? 80 },
        data: { pdfId: pdf, pageNumber: 1, rotation: 0, xMin: regionX, xMax: regionX + 65, yMin: 655, yMax: 720 },
      })
    }
    if (addImage) {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 16
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#ff00bb'
      ctx.fillRect(0, 0, 16, 16)
      doc.objects.push({ id: 'photo', type: 'image', transform: { ...transform, x: 365 },
        data: { width: 40, height: 40, url: canvas.toDataURL() } })
    }
    editor.importDocument(doc)
  }, { pdf, shapes, addImage })
}

async function expectImage(page) {
  await expect.poll(() => page.evaluate(async () => {
    const localUrl = document.querySelector('.card-surface')?.noteEditor?.committedDocument.objects.find(o => o.id === 'photo')?.data.url
    if (!localUrl) return null
    const bitmap = await createImageBitmap(await (await fetch(localUrl)).blob())
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const ctx = canvas.getContext('2d')
    ctx.drawImage(bitmap, 0, 0)
    bitmap.close()
    return [...ctx.getImageData(0, 0, 1, 1).data]
  }), timeout).toEqual([255, 0, 187, 255])
}

async function download(page, file) {
  const event = page.waitForEvent('download', timeout)
  const more = page.getByRole('button', { name: '更多操作', exact: true })
  if (await more.count()) await more.click()
  await page.getByRole('button', { name: '导出备份', exact: true }).click()
  await (await event).saveAs(file)
  await expect(page.getByText('备份已生成，下载已开始。')).toBeVisible()
  await waitEditor(page)
}

async function restore(page, file) {
  page.once('dialog', dialog => dialog.accept())
  await page.getByLabel('选择 ZIP 备份').setInputFiles(file)
  await expect(page.getByText('备份恢复成功。')).toBeVisible(timeout)
  await waitEditor(page)
}

async function expectCentered(locator, page) {
  await expect(locator).toBeVisible()
  const bounds = await locator.boundingBox()
  const width = await page.evaluate(() => document.documentElement.clientWidth)
  expect(Math.abs(bounds.x + bounds.width / 2 - width / 2)).toBeLessThan(1)
}

async function verifyLayout(page, browser, origin) {
  const workspace = page.locator('.split-workspace')
  const separator = page.getByRole('separator')
  const modeButton = (name) => page.getByRole('button', { name, exact: true })
  const ratio = (percent) => expect(separator).toHaveAttribute('aria-valuenow', String(percent))
  const mode = (value) => expect(workspace).toHaveAttribute('data-mode', value)
  await expect(page.locator('.pdfViewer .page').first()).toBeVisible(timeout)
  await page.evaluate(() => {
    window.layoutFixture = {
      editor: document.querySelector('.card-surface'),
      store: document.querySelector('.card-surface').noteEditor,
      viewer: document.querySelector('.pdfViewer'),
      page: document.querySelector('.pdfViewer .page'),
    }
    window.addEventListener('error', event => {
      if (event.message?.includes('ResizeObserver')) window.layoutError = event.message
    })
  })
  const stillMounted = () => expect(page.evaluate(() => {
    const original = window.layoutFixture
    return (document.querySelector('.card-surface')) === original.editor &&
      document.querySelector('.card-surface').noteEditor === original.store && document.querySelector('.pdfViewer') === original.viewer &&
      document.querySelector('.pdfViewer .page') === original.page
  })).resolves.toBe(true)

  async function dragTo(fraction) {
    const start = await separator.boundingBox()
    const area = await workspace.boundingBox()
    const y = start.y + start.height / 2
    await page.mouse.move(start.x + start.width / 2, y)
    await page.mouse.down()
    await page.mouse.move(area.x + (area.width - start.width) * fraction + start.width / 2, y, { steps: 18 })
    await page.mouse.up()
  }

  await expect(page.getByRole('group', { name: '工作区模式', exact: true })).toHaveCount(0)
  await expectCentered(workspaceName(page, 'General'), page)
  await expectCentered(await manage(page), page)
  await workspaceName(page, 'General').press('Escape')
  await ratio(50)
  await expect(workspace.locator('.workspace-edge')).toHaveCount(0)
  await dragTo(0.65)
  await ratio(65)
  await dragTo(0.08)
  await mode('right')
  await expect(page.locator('#document-left')).toHaveAttribute('inert', '')
  await expect(page.locator('#document-left')).toBeHidden()
  await expect(workspace.locator('.workspace-edge')).toHaveCount(1)
  await stillMounted()
  const expandPdf = modeButton('展开 左侧文档，恢复双栏')
  await expect(expandPdf).toBeFocused()
  await expandPdf.press('Enter')
  await mode('split')
  await ratio(65)
  await dragTo(0.94)
  await mode('left')
  await expect(page.locator('#document-right')).toHaveAttribute('inert', '')
  await expect(page.locator('#document-right')).toBeHidden()
  await expect(workspace.locator('.workspace-edge')).toHaveCount(1)
  await stillMounted()
  await modeButton('展开 右侧文档，恢复双栏').click()
  await ratio(65)
  await separator.dblclick()
  await ratio(50)
  await separator.press('ArrowRight')
  await ratio(55)
  await separator.press('End')
  await mode('left')
  await modeButton('展开 右侧文档，恢复双栏').click()
  await separator.press('Home')
  await mode('right')
  await modeButton('插入').click()
  await expect(modeButton('添加 PDF 选区')).toBeDisabled()
  await expect(page.getByText('请先打开 PDF', { exact: true })).toBeVisible()
  await expect(modeButton('导入图片')).toBeEnabled()
  await mode('right')
  await modeButton('展开 左侧文档，恢复双栏').click()
  await modeButton('插入').click()
  await modeButton('添加 PDF 选区').click()
  await mode('split')
  await expect(page.getByRole('button', { name: '取消选区' })).toBeVisible()
  await page.getByRole('button', { name: '取消选区' }).click()
  await stillMounted()
  await separator.press('End')
  await mode('left')
  expect(await page.evaluate(() => window.layoutError)).toBeUndefined()
  await page.reload()
  await mode('left')
  await modeButton('展开 右侧文档，恢复双栏').click()
  await ratio(55)
  await separator.press('Enter')
  await ratio(50)

  const touch = await browser.newContext({ viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true })
  try {
    const tablet = await touch.newPage()
    await tablet.goto(origin)
    await tablet.getByRole('button', { name: 'Home', exact: true }).tap()
    await tablet.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Workspaces', exact: true }).tap()
    await workspacesPage(tablet).getByRole('button', { name: 'General', exact: true }).tap()
    await expect(workspaceName(tablet, 'General')).toHaveAttribute('aria-current', 'page')
    await waitEditor(tablet)
    const divider = tablet.getByRole('separator')
    await expectCentered(workspaceName(tablet, 'General'), tablet)
    await expect(divider).toBeVisible()
    const box = await divider.boundingBox()
    const start = box.x + box.width / 2
    const y = box.y + box.height / 2
    const session = await touch.newCDPSession(tablet)
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: start, y }] })
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 70, y }] })
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(tablet.locator('.split-workspace')).toHaveAttribute('data-mode', 'right')
    const handle = tablet.getByRole('button', { name: '展开 左侧文档，恢复双栏' })
    await expect(handle).toBeVisible()
    const edge = await handle.boundingBox()
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{
      x: edge.x + edge.width / 2, y: edge.y + edge.height / 2,
    }] })
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(divider).toHaveAttribute('aria-valuenow', '50')
    await tablet.getByRole('button', { name: 'Home', exact: true }).tap()
    const library = libraryPage(tablet)
    await library.getByRole('button', { name: '新建文件夹' }).tap()
    await saveFolderName(library, 'Notes')
    const folder = library.locator('#folder-pane')
    await folder.getByRole('button', { name: 'Notes', exact: true }).tap()
    await library.getByRole('button', { name: '新建 Card' }).tap()
    await library.getByLabel('Card 名称').fill('Card 2')
    await library.getByRole('button', { name: '保存', exact: true }).tap()
    await expect(folder.getByText('Card 2')).toBeVisible()
    await library.getByRole('button', { name: '导入 PDF' }).tap()
    await tablet.getByLabel('选择 PDF 文件').setInputFiles({
      name: 'Notes.pdf', mimeType: 'application/pdf', buffer: makePdf('Notes'),
    })
    await expect(folder.getByText('Notes.pdf')).toBeVisible()
    const split = await library.getByRole('separator').boundingBox()
    const x = split.x + split.width / 2
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + 85, y }] })
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(library.getByRole('separator')).not.toHaveAttribute('aria-valuenow', '25')
    await tablet.getByRole('button', { name: '返回 General' }).tap()
    await expect(library).toBeHidden()
    await expect(divider).toHaveAttribute('aria-valuenow', '50')
    await expect(tablet.locator('#document-right .pane-tab')).toHaveCount(1)
    await expect(tablet.locator('#document-left .pane-tab')).toHaveCount(0)
    await tablet.setViewportSize({ width: 390, height: 844 })
    await expect(divider).toBeVisible()
    await expectCentered(workspaceName(tablet, 'General'), tablet)
    await expectCentered(await manage(tablet), tablet)
    await workspaceName(tablet, 'General').press('Escape')
    expect(await tablet.locator('.app-shell').evaluate(node => node.scrollWidth)).toBeLessThanOrEqual(390)
  } finally {
    await touch.close()
  }
  console.log('Workspace snapping, expansion, keyboard, touch and persisted layout passed without remounting the editor or PDF.')
}

async function verifyIpadFields(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 1024, height: 768 }, isMobile: true, hasTouch: true })
  try {
    await page.addInitScript(() => {
      window.framesForTap = []
      window.webkit = { messageHandlers: { bridge: {}, cardinalFields: {
        postMessage(frames) { window.framesForTap = frames }
      } } }
    })
    await page.goto(origin)
    await openGeneral(page)
    await menuButton(page, 'right').click()
    const search = picker(page).getByRole('searchbox')
    const frame = field => field.evaluate(el => window.framesForTap.find(([, x, y, w, h]) =>
      document.elementFromPoint((x+w/2)*visualViewport.width, (y+h/2)*visualViewport.width) === el))
    const activate = rect => page.evaluate(([id,x,y,w,h]) => window.cardinalFocusField(id,x+w/2,y+h/2), rect)
    await expect.poll(() => frame(search)).toBeTruthy()
    const first = await frame(search)
    await activate(first)
    await expect(search).toBeFocused()
    await expect.poll(() => frame(search)).toBeFalsy()
    await page.keyboard.type('abc')
    await expect(search).toHaveValue('abc')
    await search.blur()
    await expect.poll(() => frame(search)).toBeTruthy()
    await picker(page).getByText('新建 Card…').click()
    const name = picker(page).getByLabel('Card 名称')
    await expect.poll(() => frame(name)).toBeTruthy()
    await activate(first)
    await expect(name).not.toBeFocused()
    await page.setViewportSize({ width: 768, height: 1024 })
    await expect.poll(() => frame(name)).toBeTruthy()
    await activate(await frame(name))
    await expect(name).toBeFocused()
    await picker(page).getByLabel('关闭').click()
    await expect.poll(() => page.evaluate(() => window.framesForTap.length)).toBe(0)
    await page.evaluate(() => {
      const box = document.createElement('div')
      box.id = 'scroll-fields'
      box.style.cssText = 'position:fixed;inset:100px auto auto 50px;height:80px;overflow:auto;z-index:9999'
      box.innerHTML = '<div style="height:120px"></div><input type="text"><input type="range"><input readonly><input disabled>'
      document.body.append(box)
    })
    const text = page.locator('#scroll-fields input[type=text]')
    await text.scrollIntoViewIfNeeded()
    await expect.poll(() => frame(text)).toBeTruthy()
    expect(await page.evaluate(() => window.framesForTap.length)).toBe(1)
    await page.evaluate(() => document.getElementById('scroll-fields').scrollTop = 0)
    await expect.poll(() => frame(text)).toBeFalsy()
    await text.scrollIntoViewIfNeeded()
    await expect.poll(() => frame(text)).toBeTruthy()
    await page.evaluate(() => document.body.appendChild(document.createElement('dialog')).showModal())
    await expect.poll(() => page.evaluate(() => window.framesForTap.length)).toBe(0)
    await page.evaluate(() => document.querySelector('body > dialog').close())
    await expect.poll(() => frame(text)).toBeTruthy()
    console.log('iPad bridge passed focus, editing, blur, replacement, rotation, dismissal, scrolling and modal coverage.')
  } finally { await page.close() }
}

async function verifyIosSafeArea(browser, origin) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true })
  try {
    const page = await context.newPage()
    const cdp = await context.newCDPSession(page)
    const insets = (top, left = 0) => cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top, left, right: 0 } })
    const header = page.locator('.app-header')
    const viewport = page.locator('meta[name="viewport"]')
    await insets(24)
    await page.goto(origin)
    await expect(header).toHaveCSS('padding-top', '0px')
    await expect(viewport).not.toHaveAttribute('content', /viewport-fit/)
    await page.addInitScript(() => {
      window.webkit = { messageHandlers: { bridge: {} } }
    })
    await page.reload()
    await expect(viewport).toHaveAttribute('content', /viewport-fit=cover/)
    await openGeneral(page)
    await waitEditor(page)
    await page.getByLabel('选择 PDF 文件').setInputFiles({
      name: 'Safe area.pdf', mimeType: 'application/pdf', buffer: makePdf('Safe area'),
    })
    const pdf = page.locator('.pdfViewer .page').first()
    const card = page.locator('.card-editor .card-surface')
    const toolbar = page.getByRole('toolbar', { name: 'Card 工具' })
    await expect.poll(() => toolbar.evaluate(el => new Set(Array.from(el.querySelectorAll('button'), b => b.offsetTop)).size)).toBe(1)
    await expect(pdf).toBeVisible(timeout)
    await expect(card).toBeVisible()
    await page.evaluate(() => {
      window.safeAreaNodes = [document.querySelector('.pdfViewer .page'), document.querySelector('.card-editor .card-surface')]
    })

    for (const { width, height, top, left } of [
      { width: 1024, height: 768, top: 24, left: 18 },
      { width: 768, height: 1024, top: 32, left: 0 },
      { width: 768, height: 1024, top: 0, left: 0 },
    ]) {
      await page.setViewportSize({ width, height })
      await insets(top, left)
      await expect(header).toHaveCSS('padding-top', top + 'px')
      await expect(header).toHaveCSS('padding-left', (14 + left) + 'px')
      const headerBounds = await header.boundingBox()
      const homeBounds = await header.getByRole('button', { name: 'Home' }).boundingBox()
      const workspace = await page.locator('.app-workspace').boundingBox()
      expect(homeBounds.x).toBeGreaterThanOrEqual(96)
      expect(homeBounds.y).toBeGreaterThanOrEqual(top)
      expect(workspace.y).toBeCloseTo(headerBounds.y + headerBounds.height, 0)
      expect(workspace.y + workspace.height).toBeCloseTo(height, 0)
      const menu = await manage(page)
      expect((await menu.boundingBox()).y).toBeCloseTo(workspace.y, 0)
      await workspaceName(page, 'General').press('Escape')
      const more = header.getByRole('button', { name: '更多操作' })
      await more.tap()
      const actions = page.getByRole('group', { name: '备份操作' })
      await expect(actions).toBeVisible()
      expect((await actions.boundingBox()).y).toBeCloseTo(workspace.y - 4, 0)
      await more.press('Escape')
      expect(await page.evaluate(() =>
        window.safeAreaNodes[0] === document.querySelector('.pdfViewer .page') &&
        window.safeAreaNodes[1] === document.querySelector('.card-editor .card-surface'),
      )).toBe(true)
    }
    await menuButton(page, 'right').tap()
    await picker(page).getByText('新建 Card…').tap()
    const field = picker(page).getByLabel('Card 名称')
    await expect(field).not.toBeFocused()
    await field.tap()
    await expect(field).toBeFocused()
    await page.keyboard.press('Escape')
    const box = await cardButton(page, 1).boundingBox()
    const pen = { pointerType: 'pen', button: 'left', x: box.x + 10, y: box.y + 12 }
    await cdp.send('Input.dispatchMouseEvent', { ...pen, type: 'mousePressed', buttons: 1 })
    const rename = page.getByLabel('资源名称')
    await expect(rename).toBeVisible()
    await cdp.send('Input.dispatchMouseEvent', { ...pen, type: 'mouseReleased', buttons: 0 })
    await expect(rename).not.toBeFocused()
    await rename.tap()
    await expect(rename).toBeFocused()
    await page.keyboard.press('Escape')
    console.log('Native iOS safe-area overrides followed rotation and inset changes; header menus aligned and PDF/Card stayed mounted.')
  } finally {
    await context.close()
  }
}

const libraryPage = (page) => page.getByRole('main', { name: 'Library', exact: true })

async function openLibrary(page) {
  const header = page.getByRole('navigation', { name: '主导航' })
  if (await header.getByRole('button', { name: 'Home' }).isVisible()) await header.getByRole('button', { name: 'Home' }).click()
  await header.getByRole('button', { name: /^Library/ }).click()
  await expect(libraryPage(page)).toBeVisible()
  return libraryPage(page)
}

async function openGeneral(page) {
  if (await page.locator('.app-header:not([data-editor])').count()) await (await openWorkspaces(page)).getByRole('button', { name: 'General', exact: true }).click()
  await expect(workspaceName(page, 'General')).toHaveAttribute('aria-current', 'page')
}

async function saveFolderName(library, name) {
  await library.getByRole('textbox', { name: '文件夹名称' }).fill(name)
  await library.getByRole('button', { name: '保存', exact: true }).click()
  await expect(library.getByRole('textbox', { name: '文件夹名称' })).toBeHidden()
}

async function verifyDocuments(browser, origin) {
  const page = await browser.newPage({ viewport: {width:1024,height:768}, hasTouch:true })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(6000)
  const button = (root,name) => root.getByRole('button',{name,exact:true})
  const left = page.locator('#document-left'), right = page.locator('#document-right')
  const view = pane => pane.locator('.card-surface[data-ready=true]').evaluate(el => el.noteEditor.getSnapshot().viewport)
  const menu = picker(page)
  try {
    await page.goto(origin)
    await waitEditor(page)
    const lib = await openLibrary(page)
    await button(lib,'新建文件夹').tap()
    await saveFolderName(lib,'Desk')
    const manager = await openWorkspaces(page)
    await button(manager,'设置 General').tap()
    await menu.getByText('Desk').tap()
    await button(menu,'设为默认目录').tap()
    await button(manager,'General').tap()
    await menuButton(page,'left').tap()
    const trigger = await menuButton(page,'left').boundingBox()
    expect((await menu.boundingBox()).y).toBeCloseTo(trigger.y + trigger.height + 5, 0)
    await page.touchscreen.tap(12, 400)
    await expect(menu).toHaveCount(0)
    await menuButton(page,'left').tap()
    if (process.env.PAPER_SCREENSHOTS) await page.screenshot({path:path.join(process.env.PAPER_SCREENSHOTS,'picker.png')})
    await button(menu,'快速新建 Card').tap()
    await expect(page.locator('.card-surface[data-ready=true]')).toHaveCount(2)
    const {items:[first, second]} = await cardState(page)
    const {folders:[folder],cardPlacements} = await storedLibrary(page)
    expect(cardPlacements).toEqual([{folderId:folder.id,cardId:second.id}])
    const objects = pane => pane.locator('.card-surface[data-ready=true]').evaluate(el => el.noteEditor.committedDocument.objects.map(o => o.id))
    const ids = await page.locator('.card-surface').evaluateAll(nodes => nodes.map((el, i) => el.noteEditor.addObject({
      type:'rectangle', transform:{x:10+i*20,y:10}, data:{width:50,height:35,color:'#443344'}
    })))
    await download(page,path.join(scratch,'two-canvases.zip'))
    await expect.poll(() => objects(left)).toEqual([ids[0]])
    await expect.poll(() => objects(right)).toEqual([ids[1]])
    await left.locator('.card-surface').evaluate(el => el.noteEditor.setViewport({x:57,y:84,zoom:1.75}))
    const initial = await view(left)
    await button(left,'移到另一栏').tap()
    await expect(right.locator('.card-surface')).toHaveAttribute('data-key',second.persistenceKey)
    expect(await view(right)).toEqual(initial)
    await pick(page,'left','Card 1')
    await expect(button(right,'Card 1')).toHaveAttribute('aria-pressed','true')
    await expect(tabs(page).getByText('Card 1',{exact:true})).toHaveCount(1)
    await button(right,'Card 2').dragTo(left.locator('.pane-tabs'))
    await expect(button(left,'Card 2')).toBeVisible()
    expect(await view(left)).toEqual(initial)
    for (const [side,quick] of [['left',true],['right',false]]) {
      await menuButton(page,side).tap()
      const choose = page.waitForEvent('filechooser')
      if (quick) await button(menu,'快速导入 PDF').tap()
      else {
        await button(menu,'导入 PDF…').tap()
        await button(menu,'返回上级').tap()
        await button(menu,'导入到此处').tap()
      }
      await (await choose).setFiles({name:side+'.pdf',mimeType:'application/pdf',buffer:makePdf(side,3)})
      await expect(pdfButton(page,side)).toBeVisible()
    }
    await expect(page.locator('.pdfViewer .page')).toHaveCount(6,timeout)
    for (const [pane, number] of [[left,'2'],[right,'3']]) {
      const field = pane.getByRole('textbox',{name:'页码'})
      await field.fill(number)
      await field.press('Enter')
      await expect(field).toHaveValue(number)
    }
    await page.reload()
    await expect(left.getByRole('textbox',{name:'页码'})).toHaveValue('2')
    await expect(right.getByRole('textbox',{name:'页码'})).toHaveValue('3')
    await expect(button(page,'适应页面')).toHaveCount(0)
    await expect(button(page,'选区')).toHaveCount(0)
    expect((await storedLibrary(page)).placements).toEqual([{folderId:folder.id,pdfId:(await getPdfs(page))['left.pdf']}])
    await button(left,'放大').click()
    const scale = await left.locator('.zoom-value').textContent()
    await button(left,'移到另一栏').tap()
    await expect(right.locator('.zoom-value')).toHaveText(scale)
    expect(await view(left)).toEqual(initial)
    await openWorkspaces(page)
    await button(manager,'复制 General').tap()
    await button(manager,'General 副本').tap()
    await expect(workspaceName(page,'General 副本')).toBeVisible()
    expect(await view(left)).toEqual(initial)
    await left.locator('.card-surface').evaluate(el => el.noteEditor.setViewport({x:100,y:150,zoom:2}))
    await switchWorkspace(page,'General')
    expect(await view(left)).toEqual(initial)
    await switchWorkspace(page,'General 副本')
    expect((await view(left)).zoom).toBe(2)
    await openWorkspaces(page)
    page.once('dialog',d=>d.accept())
    await button(manager,'删除 General 副本').click()
    await expect(button(manager,'General 副本')).toHaveCount(0)
    expect((await cardState(page)).items).toEqual([first,second])
    expect(Object.keys(await getPdfs(page))).toHaveLength(2)
    await openGeneral(page)
    await menuButton(page,'right').tap()
    await button(menu,'新建 Card…').tap()
    await button(menu,'返回上级').tap()
    await expect(button(menu,'在此新建')).toBeDisabled()
    await menu.getByLabel('Card 名称').fill(' card 1 ')
    await button(menu,'在此新建').tap()
    await expect(menu.getByRole('alert')).toContainText('同名')
    await menu.getByLabel('Card 名称').fill('Reading notes')
    await button(menu,'在此新建').tap()
    await expect(tabs(page).getByText('Reading notes')).toBeVisible()
    await expect(menu).toHaveCount(0)
    expect((await storedLibrary(page)).cardPlacements).toEqual(cardPlacements)
    await openLibrary(page)
    await button(lib.locator('#tree-pane'),'管理 Desk').click()
    page.once('dialog',d=>d.accept())
    await lib.getByRole('menuitem',{name:'删除文件夹，保留内容'}).click()
    await expect.poll(async () => (await storedLibrary(page)).folders.length).toBe(0)
    await openGeneral(page)
    await createCard(page)
    await expect(cardButton(page,4)).toBeVisible()
    expect((await storedLibrary(page)).cardPlacements).toEqual([])
    await page.reload()
    await expect(cardButton(page,4)).toHaveAttribute('aria-pressed','true')
    for (const [tab,name] of [[cardButton(page,4),'Draft'],[pdfButton(page,'left'),'Page']]) {
      if (name === 'Draft') {
        const cdp = await page.context().newCDPSession(page)
        const box = await tab.boundingBox()
        await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:box.x+10,y:box.y+12}]})
        await expect(page.getByLabel('资源名称')).toBeVisible()
        await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
      } else await tab.dblclick()
      await page.getByLabel('资源名称').fill(name)
      await button(page,'保存').tap()
      await expect(tabs(page).getByText(name === 'Draft' ? name : name + '.pdf',{exact:true})).toBeVisible()
    }
    expect(errors).toEqual([])
    console.log('Mixed document panes, tab moves, folder settings, workspace copies and independent views passed.')
  } finally { await page.close() }
}

async function verifyResourceMenu(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 834, height: 800 }, hasTouch: true })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  try {
    await page.goto(origin)
    await waitEditor(page)
    await page.getByLabel('选择 PDF 文件').setInputFiles({
      name:'First.pdf', mimeType:'application/pdf', buffer:makePdf('First'),
    })
    await expect(pdfButton(page,'First')).toBeVisible()
    const original = (await getPdfs(page))['First.pdf']
    const card = (await cardState(page)).items[0]
    const lib = await openLibrary(page)
    const folder = lib.locator('#folder-pane'), tree = lib.locator('#tree-pane')
    const button = (area,name) => area.getByRole('button',{name,exact:true})
    const menu = lib.getByRole('menu')
    const action = name => menu.getByRole('menuitem',{name,exact:true})
    const right = (area,name) => button(area,name).click({ button:'right' })
    const rename = async name => {
      await action('重命名').click()
      await lib.getByRole('textbox',{name:'资源名称'}).fill(name)
      await button(lib,'保存').click()
      await expect(lib.getByRole('textbox',{name:'资源名称'})).toBeHidden()
    }
    await expect(lib.locator('.resource-open[aria-pressed]')).toHaveCount(0)
    await expect(lib.getByRole('toolbar')).toBeHidden()
    await right(folder,'Card 1')
    await expect(action('粘贴')).toHaveCount(0)
    await rename('Ideas')
    expect((await cardState(page)).items[0].id).toBe(card.id)
    await button(tree,'管理 First.pdf').tap()
    await rename('Paper')
    await expect(button(folder,'Paper.pdf')).toBeVisible()
    expect((await getPdfs(page))['Paper.pdf']).toBe(original)
    await button(lib,'新建文件夹').tap()
    await saveFolderName(lib,'Archive')
    const cdp = await page.context().newCDPSession(page)
    const hold = async node => {
      const box = await node.boundingBox()
      await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:box.x+box.width/2,y:box.y+box.height/2}]})
      await expect(menu).toBeVisible()
      await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
      await expect(menu).toBeVisible()
    }
    await hold(button(tree,'Ideas'))
    await action('多选').tap()
    await expect(button(folder,'Ideas')).toHaveAttribute('aria-pressed','true')
    await button(folder,'Paper.pdf').tap()
    await expect(lib.getByText('已选 2 项')).toBeVisible()
    await right(tree,'Archive')
    await expect(action('加入选区')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
    await expect(lib.getByText('已选 2 项')).toBeVisible()
    await hold(button(folder,'Ideas'))
    await expect(action('重命名')).toHaveCount(0)
    await action('复制').tap()
    await right(tree,'Archive')
    await action('粘贴到此文件夹').click()
    await expect(button(tree,'Ideas')).toHaveCount(2)
    await button(folder,'Archive').tap()
    await expect(folder.locator('.resource-row')).toHaveCount(2)
    await button(lib,'多选').tap()
    await button(lib,'全选').tap()
    await expect(lib.getByText('已选 2 项')).toBeVisible()
    await button(lib,'完成').tap()
    await expect(lib.locator('.resource-open[aria-pressed]')).toHaveCount(0)
    await right(tree,'Library')
    await expect(action('粘贴')).toBeVisible()
    await expect(action('永久删除')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.mouse.click(815,775,{button:'right'})
    await expect(menu.getByText('Archive',{exact:true})).toBeVisible()
    const bounds = await menu.boundingBox()
    expect(bounds.x + bounds.width).toBeLessThan(834)
    expect(bounds.y + bounds.height).toBeLessThan(800)
    await page.keyboard.press('End')
    await expect(action('新建文件夹')).toBeFocused()
    await page.keyboard.press('Escape')
    await button(lib,'取消粘贴').tap()
    await expect(lib.getByRole('toolbar')).toBeHidden()
    await button(page,'返回 General').tap()
    await expect(pdfButton(page,'Paper')).toBeVisible()
    await expect(button(page.locator('.pane-tabs'),'Ideas')).toBeVisible()
    expect(errors).toEqual([])
    console.log('Library context menu, long press, rename, scoped selection, paste and exit passed.')
  } finally { await page.context().close() }
}

async function verifyBatch(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 1160, height: 830 }, hasTouch: true })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(6000)
  try {
    await page.goto(origin)
    await waitEditor(page)
    await page.getByLabel('选择 PDF 文件').setInputFiles({
      name: 'Source.pdf', mimeType: 'application/pdf', buffer: makePdf('Source'),
    })
    await expect(pdfButton(page,'Source')).toBeVisible()
    const original = (await getPdfs(page))['Source.pdf']
    await putShapes(page, original, [{ id: 'ref', regionX: 45 }], true)
    await waitForObjectSave(page, 'ref')
    const sourceCard = (await cardState(page)).items[0].id
    const links = await page.evaluate(({sourceCard, original}) => {
      const editor = document.querySelector('.card-surface').noteEditor
      return [{ kind:'card', cardId:sourceCard }, { kind:'page', pdfId:original, pageNumber:1 }].map((link,i) =>
        editor.addObject({ type:'link', transform:{x:120, y:320+i*50},
          data:{text:'Link', color:'#5747ad', fontSize:17, link} }))
    }, {sourceCard, original})
    await waitForObjectSave(page, links[1])
    const library = await openLibrary(page)
    const folder = library.locator('#folder-pane')
    const tree = library.locator('#tree-pane')
    const button = (area, name) => area.getByRole('button', { name, exact: true })
    const ctrl = (area, name) => button(area, name).click({ modifiers: ['Control'] })
    const press = key => page.keyboard.press(key)
    const create = async name => {
      await button(library, '新建文件夹').click()
      await saveFolderName(library, name)
    }
    await create('Notes')
    await create('Archive')
    await ctrl(folder,'Card 1')
    await expect(button(tree,'Card 1')).toHaveAttribute('aria-pressed','true')
    await button(folder,'Source.pdf').click({ modifiers: ['Shift'] })
    await expect(library.getByText('已选 2 项')).toBeVisible()
    await button(folder,'Card 1').dragTo(button(tree,'Notes'))
    await expect(folder.locator('.resource-row')).toHaveCount(2)
    await button(library, '多选').tap()
    await button(tree, 'Card 1').tap()
    await button(tree, 'Source.pdf').tap()
    const cdp = await page.context().newCDPSession(page)
    async function drag(source, target, hold = false) {
      const start = await source.boundingBox(), end = await target.boundingBox()
      const a = { x: start.x + start.width / 2, y: start.y + start.height / 2 }
      const b = { x: end.x + end.width / 2, y: end.y + end.height / 2 }
      await cdp.send('Input.dispatchTouchEvent', { type:'touchStart', touchPoints:[a] })
      if (hold) await expect(library.getByRole('menu')).toBeVisible()
      await cdp.send('Input.dispatchTouchEvent', { type:'touchMove', touchPoints:[b] })
      await expect(library.locator('.resource-drag-preview')).toBeVisible()
      await cdp.send('Input.dispatchTouchEvent', { type:'touchEnd', touchPoints:[] })
      await expect(library.locator('.resource-drag-preview')).toBeHidden()
    }
    await drag(button(tree,'Card 1'), button(folder,'Archive'))
    await expect(button(library,'多选')).toBeVisible()
    await button(library,'多选').tap()
    await button(tree,'Card 1').tap()
    await button(tree,'Source.pdf').tap()
    await drag(button(tree,'Source.pdf'), button(folder,'Notes'))
    await expect(button(library,'多选')).toBeVisible()
    await drag(button(tree,'Card 1'),button(folder,'Archive'),true)
    await expect(library.getByRole('menu')).toBeHidden()
    await expect(button(tree,'Archive').locator('xpath=../..').getByText('Card 1')).toBeVisible()
    await drag(button(tree,'Card 1'),button(folder,'Notes'))
    await expect(button(tree,'Notes').locator('xpath=../..').getByText('Card 1')).toBeVisible()
    const pen = async (type,node) => {
      const box = await node.boundingBox()
      await cdp.send('Input.dispatchMouseEvent',{ type, pointerType:'pen', button:'left',
        buttons:type === 'mouseReleased' ? 0 : 1, x:box.x+box.width/2, y:box.y+box.height/2 })
    }
    await pen('mousePressed',button(tree,'Source.pdf'))
    await expect(library.getByRole('menu')).toBeVisible()
    await pen('mouseMoved',button(folder,'Archive'))
    await pen('mouseReleased',button(folder,'Archive'))
    await expect(library.getByRole('menu')).toBeHidden()
    await expect(button(tree,'Archive').locator('xpath=../..').getByText('Source.pdf')).toBeVisible()
    await drag(button(tree,'Source.pdf'),button(folder,'Notes'))
    await button(tree,'Notes').tap()
    await expect(folder.locator('.resource-row')).toHaveCount(2)
    await create('Child')
    await ctrl(tree,'Notes')
    await ctrl(folder,'Child')
    await ctrl(folder,'Card 1')
    await press('Control+c')
    await press('Control+v')
    await expect(library.getByRole('alert')).toContainText('自身')
    await button(tree,'Library').click()
    await press('Control+v')
    await expect(button(folder,'Notes (2)')).toBeVisible()
    const state = await storedLibrary(page)
    expect(state.folders).toHaveLength(5)
    expect(state.cardPlacements).toHaveLength(2)
    expect(state.placements).toHaveLength(2)
    const clone = state.folders.find(f => f.name === 'Notes (2)').id
    const copyId = state.cardPlacements.find(item => item.folderId === clone).cardId
    const copyPdf = state.placements.find(item => item.folderId === clone).pdfId
    expect(copyPdf).not.toBe(original)
    await button(folder,'Notes (2)').click()
    await button(folder,'Card 1').click()
    const copy = (await cardState(page)).items.find(item => item.id === copyId)
    await waitEditor(page, copy.persistenceKey)
    await expectImage(page)
    expect(await page.evaluate(() => document.querySelector('.card-surface').noteEditor.committedDocument.objects.find(o => o.id === 'ref').data.pdfId)).toBe(copyPdf)
    const targets = await page.evaluate(() => document.querySelector('.card-surface').noteEditor.committedDocument.objects
      .filter(o => o.type === 'link').map(o => o.data.link))
    expect(targets).toEqual([{kind:'card',cardId:copyId},{kind:'page',pdfId:copyPdf,pageNumber:1}])
    const zip = path.join(scratch,'copies.zip')
    await download(page,zip)
    await restore(page,zip)
    await openLibrary(page)
    await button(folder,'Notes (2)').click()
    await button(library,'多选').tap()
    await button(folder,'Card 1').tap()
    await button(folder,'Source.pdf').tap()
    await button(library,'移动到').tap()
    const dialog = page.getByRole('dialog')
    await button(dialog,'返回上级').tap()
    await button(dialog,'Notes').tap()
    await button(dialog,'移动到此处').tap()
    await expect(dialog.getByRole('alert')).toContainText('同名')
    await button(dialog,'返回上级').tap()
    await button(dialog,'Archive').tap()
    await button(dialog,'移动到此处').tap()
    await expect(folder.locator('.resource-row')).toHaveCount(1)
    await button(tree,'Archive').click()
    await button(folder,'Card 1').focus()
    await press('Control+a')
    await expect(library.getByText('已选 2 项')).toBeVisible()
    await press('Control+x')
    await button(tree,'Notes (2)').click()
    await press('Control+v')
    await expect(folder.locator('.resource-row')).toHaveCount(3)
    await ctrl(folder,'Source.pdf')
    page.once('dialog', d => d.accept())
    await press('Delete')
    await expect(page.getByRole('alert')).toContainText('仍被 Card 引用')
    await button(page,'关闭错误').click()
    await expect(folder.locator('.resource-row')).toHaveCount(3)
    await ctrl(tree,'Notes (2)')
    await ctrl(folder,'Source.pdf')
    page.once('dialog', d => d.accept())
    await button(library,'删除').click()
    await expect.poll(async () => (await cardState(page)).items.length).toBe(1)
    await expect.poll(async () => (await storedLibrary(page)).folders.length).toBe(3)
    await expect.poll(async () => (await getPdfs(page))['Source.pdf']).toBe(original)
    await button(tree,'Notes').click()
    await button(folder,'Card 1').click()
    await waitEditor(page, (await cardState(page)).items[0].persistenceKey)
    await expectImage(page)
    expect(await page.evaluate(() => document.querySelector('.card-surface').noteEditor.committedDocument.objects.find(o => o.id === 'ref').data.pdfId)).toBe(original)
    await openLibrary(page)
    await ctrl(folder,'Source.pdf')
    await press('Control+c')
    for (const n of [2,3]) {
      await press('Control+v')
      await expect(button(folder,'Source (' + n + ').pdf')).toBeVisible()
    }
    const names = await getPdfs(page)
    expect(new Set(Object.values(names)).size).toBe(3)
    await button(folder,'Source.pdf').click()
    await expect(pdfButton(page,'Source')).toHaveAttribute('aria-pressed','true')
    await expect(marker(page)).toHaveCount(1, timeout)
    expect(errors).toEqual([])
    console.log('Library keyboard, touch, cross-pane drag, recursive copy, ZIP, guarded deletion and cut passed.')
  } finally { await page.context().close() }
}

async function verifyLibrary(page) {
  await waitEditor(page)
  await page.evaluate(() => {
    window.libraryStore = document.querySelector('.card-surface').noteEditor
    window.libraryPdfPage = document.querySelector('.pdfViewer .page')
  })
  const library = await openLibrary(page)
  expect(await page.evaluate(() => window.libraryStore === document.querySelector('.card-surface').noteEditor &&
    window.libraryPdfPage !== null && document.querySelector('.pdfViewer .page') === window.libraryPdfPage)).toBe(true)
  const tree = library.locator('#tree-pane')
  const folder = library.locator('#folder-pane')
  const click = (area, name) => area.getByRole('button', { name, exact: true }).click()
  const create = async name => {
    await click(library, '新建文件夹')
    await saveFolderName(library, name)
  }
  const dialog = library.getByRole('dialog')
  const menu = library.getByRole('menu')
  const action = name => menu.getByRole('menuitem', { name, exact: true }).click()
  const move = async (name, label) => {
    await click(tree, '管理 ' + name)
    await action('移动到')
    for (const part of label.split(' / ')) await click(dialog, part)
    await click(dialog, '移动到此处')
    await expect(dialog).toBeHidden()
  }
  await expect(folder.locator('canvas')).toHaveCount(4)
  await library.getByRole('separator').press('ArrowRight')
  await expect(library.getByRole('separator')).toHaveAttribute('aria-valuenow','30')
  await click(library, '树状栏')
  await expect(tree).toBeHidden()
  await click(library, '树状栏')
  await click(library, '文件夹栏')
  await expect(folder).toBeHidden()
  await click(library, '文件夹栏')
  await click(library, '列表')
  for (const name of ['Research','Archive','Disposable']) await create(name)
  await click(folder, 'Research')
  await create('Sources')
  await click(tree, '管理 Sources')
  await action('重命名')
  await saveFolderName(library, 'Papers')
  await click(tree, '管理 Research')
  await action('移动到')
  await expect(dialog.getByRole('button', { name: 'Research', exact: true })).toBeDisabled()
  await expect(dialog.getByRole('button', { name: 'Papers', exact: true })).toHaveCount(0)
  await click(dialog, '关闭')
  await move('Alpha.pdf', 'Research / Papers')
  await move('Card 1', 'Research / Papers')
  await click(tree, 'Papers')
  await expect(folder.locator('.resource-row')).toHaveCount(2)
  await click(tree, 'Disposable')
  await create('Retained')
  await move('Beta.pdf','Disposable')
  await move('Card 2','Disposable')
  await click(tree, '管理 Disposable')
  page.once('dialog', d => d.accept())
  await action('删除文件夹，保留内容')
  for (const name of ['Retained','Beta.pdf','Card 2']) await expect(folder.getByRole('button', { name, exact: true })).toBeVisible()
  await move('Beta.pdf', 'Archive')
  await click(tree, '管理 Card 1')
  await expect(menu.getByText('关联 PDF · 2', { exact: true })).toBeVisible(timeout)
  await expect(menu.getByText('Alpha.pdf')).toBeVisible()
  await action('Beta.pdf')
  await expect(pdfButton(page, 'Beta')).toHaveAttribute('aria-pressed', 'true')
  await cardButton(page, 1).click()
  await openLibrary(page)
  await click(library, '新建 Card')
  await library.getByLabel('Card 名称').fill('Card 3')
  await click(library, '保存')
  await click(folder, 'Card 3')
  await expect(cardButton(page, 3)).toHaveAttribute('aria-pressed', 'true')
  await waitEditor(page)
  await openLibrary(page)
  await library.getByRole('searchbox').fill('card 3')
  await expect(folder.locator('.resource-row')).toHaveCount(1)
  await click(folder, '管理 Card 3')
  await expect(menu.getByText('关联 PDF · 0', { exact: true })).toBeVisible(timeout)
  await page.keyboard.press('Escape')
  await library.getByRole('searchbox').fill('ALPHA')
  await expect(folder.locator('.resource-row')).toHaveCount(1)
  await click(folder, '管理 Alpha.pdf')
  await action('Card 1')
  await expect(cardButton(page, 1)).toHaveAttribute('aria-pressed', 'true')
  await waitEditor(page, (await cardState(page)).items[0].persistenceKey)
  await page.reload()
  await openLibrary(page)
  await expect(library.getByRole('separator')).toHaveAttribute('aria-valuenow','30')
  await expect(folder.locator('.resource-list')).toBeVisible()
  await verifyLocations(library)
  await openGeneral(page)
  await waitEditor(page)
  console.log('Library split panes, shared folders, safe removal, search, preview and references passed.')
}

async function verifyLocations(library) {
  for (const [name, path] of [['Alpha.pdf','Research / Papers'],['Card 1','Research / Papers'],['Beta.pdf','Archive']]) {
    await library.locator('#tree-pane').getByRole('button', { name: '管理 ' + name, exact: true }).click()
    await library.getByRole('menuitem', { name: '移动到', exact: true }).click()
    for (const name of path.split(' / ').reverse()) {
      await expect(library.locator('.library-target strong')).toHaveText(name)
      await library.getByRole('button', { name: '返回上级' }).click()
    }
    await expect(library.locator('.library-target strong')).toHaveText('根目录')
    await library.getByRole('button', { name: '关闭', exact: true }).click()
  }
}

async function removeResource(library, name) {
  await library.locator('#tree-pane').getByRole('button', { name: '管理 ' + name, exact: true }).click()
  await library.getByRole('menuitem', { name: '永久删除', exact: true }).click()
}

function storedLibrary(page) {
  return page.evaluate(() => {
    const dataset = localStorage.getItem('cardinal-notes:active-dataset')
    const key = dataset ? 'cardinal-notes:restore:' + dataset + ':library' : 'cardinal-notes:library'
    return JSON.parse(localStorage.getItem(key))
  })
}

async function rewriteBackup(input, output, change) {
  const { BlobReader, BlobWriter, TextReader, ZipReader, ZipWriter } = await import('@zip.js/zip.js')
  const reader = new ZipReader(new BlobReader(new Blob([fs.readFileSync(input)])))
  const writer = new ZipWriter(new BlobWriter(), { level: 0, useWebWorkers: false })
  try {
    for (const entry of await reader.getEntries()) {
      const blob = await entry.getData(new BlobWriter(), { useWebWorkers: false })
      if (entry.filename === 'backup.json') {
        const manifest = JSON.parse(await blob.text())
        expect(manifest.version).toBe(5)
        change(manifest.library, manifest)
        await writer.add(entry.filename, new TextReader(JSON.stringify(manifest)))
      } else await writer.add(entry.filename, new BlobReader(blob))
    }
    fs.writeFileSync(output, Buffer.from(await (await writer.close()).arrayBuffer()))
  } finally {
    await reader.close()
  }
}

const workspacesPage = (page) => page.getByRole('main', { name: 'Workspaces', exact: true })
const workspaceMenu = (page) => page.getByRole('group', { name: '切换工作区' })

async function openWorkspaces(page) {
  const header = page.getByRole('navigation', { name: '主导航' })
  if (await header.getByRole('button', { name: 'Home' }).isVisible()) await header.getByRole('button', { name: 'Home' }).click()
  await header.getByRole('button', { name: /^Workspaces/ }).click()
  const manager = workspacesPage(page)
  await expect(manager).toBeVisible()
  return manager
}
const workspaceName = (page, name) => page.locator('header.app-header .workspace-menu-trigger').and(page.getByRole('button', { name, exact: true }))

async function manage(page) {
  await page.locator('header.app-header .workspace-menu-trigger').click()
  const menu = workspaceMenu(page)
  await expect(menu).toBeVisible()
  return menu
}

async function switchWorkspace(page, name) {
  const menu = await manage(page)
  await menu.getByRole('button', { name, exact: true }).click()
  await expect(workspaceName(page, name)).toHaveAttribute('aria-current', 'page')
}

async function editWorkspace(page, action, name, previous) {
  const manager = await openWorkspaces(page)
  await manager.getByRole('button', { name: previous ? '重命名 ' + previous : action, exact: true }).click()
  await manager.getByRole('textbox', { name: '工作区名称' }).fill(name)
  await manager.getByRole('button', { name: '保存工作区' }).click()
  if (previous) await manager.getByRole('button', { name, exact: true }).click()
  await expect(workspaceName(page, name)).toHaveAttribute('aria-current', 'page')
}

async function sessionsOf(page) {
  return page.evaluate(() => {
    const dataset = localStorage.getItem('cardinal-notes:active-dataset')
    const prefix = dataset ? 'cardinal-notes:restore:' + dataset + ':' : 'cardinal-notes:'
    return JSON.parse(localStorage.getItem(prefix + 'workspaces'))
  })
}

async function activateExistingCard(page, title) {
  await pick(page, 'right', title)
  await expect(tabs(page).getByRole('button', { name: title, exact: true })).toHaveAttribute('aria-pressed', 'true')
}

async function verifySessions(page, scratch) {
  await editWorkspace(page, '新建工作区', 'Reading')
  await expect(page.locator('#document-left .pane-tab')).toHaveCount(0)
  await expect(page.locator('#document-right .pane-tab')).toHaveCount(0)
  await expect(page.locator('.card-surface canvas')).toHaveCount(0)
  await page.getByLabel('选择 PDF 文件').setInputFiles({
    name: 'Study.pdf', mimeType: 'application/pdf', buffer: makePdf('Study', 2),
  })
  await expect(pdfButton(page, 'Study')).toHaveAttribute('aria-pressed', 'true')
  await activateExistingCard(page, 'Card 1')
  await expectImage(page)
  const separator = page.getByRole('separator')
  await separator.press('ArrowRight')
  await expect(separator).toHaveAttribute('aria-valuenow', '55')
  await separator.press('ArrowRight')
  await expect(separator).toHaveAttribute('aria-valuenow', '60')
  await page.getByRole('button', { name: '放大', exact: true }).click()
  const scroll = page.locator('.pdf-scroll')
  await expect(scroll.locator('.page')).toHaveCount(2)
  await scroll.evaluate((node) => { node.scrollTop += node.querySelector('[data-page-number="2"]').offsetTop + 130 })
  const pdfIds = await getPdfs(page)
  const studyId = pdfIds['Study.pdf']
  const reading = async () => (await sessionsOf(page)).items.find(({ name }) => name === 'Reading')
  await expect.poll(async () => (await reading()).reading[studyId]?.page, timeout).toBe(2)
  const atTwo = (await reading()).reading[studyId]
  const zoom = await page.getByLabel('缩放比例').textContent()
  expect(atTwo.scale).not.toBe('page-width')
  await page.evaluate(() => document.querySelector('.card-surface').noteEditor.select(['first-b']))
  const jumpToSource = page.getByText('跳转到 PDF 来源', { exact: true })
  await expect(jumpToSource).toBeVisible()
  await jumpToSource.click()
  await expect(workspaceName(page, 'Reading')).toHaveAttribute('aria-current', 'page')
  await expect(pdfButton(page, 'Beta')).toHaveAttribute('aria-pressed', 'true')
  await selectPdf(page, 'Study')
  await page.evaluate(() => document.querySelector('.card-surface').noteEditor.updateObject('photo', { transform: { y: 82 } }))
  await editWorkspace(page, '新建工作区', 'Review')
  await selectPdf(page, 'Alpha')
  await activateExistingCard(page, 'Card 2')
  await expect(cardButton(page, 2)).toHaveAttribute('aria-pressed', 'true')
  await selectPdf(page, 'Study')
  const review = async () => (await sessionsOf(page)).items.find(({ name }) => name === 'Review')
  await expect.poll(async () => (await review()).reading[studyId]?.page, timeout).toBe(1)
  await expect(page.getByRole('separator')).toHaveAttribute('aria-valuenow', '50')
  await activateExistingCard(page, 'Card 1')
  await expectImage(page)
  expect(await page.evaluate(() => document.querySelector('.card-surface').noteEditor.committedDocument.objects.find(o => o.id === 'photo').transform.y)).toBe(82)
  await page.getByRole('button', { name: '关闭 Card 1', exact: true }).click()
  await expect(cardButton(page, 1)).toHaveCount(0)
  await expect(cardButton(page, 2)).toHaveAttribute('aria-pressed', 'true')
  const menu = await manage(page)
  await menu.getByRole('button', { name: 'Reading', exact: true }).evaluate((button) => {
    document.querySelector('.card-surface').noteEditor.updateObject('second-a', { transform: { y: 86 } })
    button.click()
  })
  await expect(workspaceName(page, 'Reading')).toHaveAttribute('aria-current', 'page')
  await expect(cardButton(page, 1)).toHaveAttribute('aria-pressed', 'true')
  await expect(pdfButton(page, 'Alpha')).toHaveCount(0)
  await expect(pdfButton(page, 'Study')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('separator')).toHaveAttribute('aria-valuenow', '60')
  await expect(page.getByLabel('缩放比例')).toHaveText(zoom)
  await expect.poll(() => scroll.evaluate((node) => node.scrollTop), timeout).toBeGreaterThan(500)
  await page.reload()
  await expect(workspaceName(page, 'General')).toBeVisible()
  await switchWorkspace(page, 'Reading')
  await expect(workspaceName(page, 'Reading')).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('separator')).toHaveAttribute('aria-valuenow', '60')
  await expect(page.getByLabel('缩放比例')).toHaveText(zoom)
  await expect.poll(() => scroll.evaluate((node) => node.scrollTop), timeout).toBeGreaterThan(500)
  await expectImage(page)

  const remembered = (await sessionsOf(page)).activeId
  await page.evaluate(() => { window.beforeHomeStore = document.querySelector('.card-surface').noteEditor })
  const header = page.getByRole('navigation', { name: '主导航' })
  await header.getByRole('button', { name: 'Home', exact: true }).click()
  await expect(libraryPage(page)).toBeVisible()
  expect(await page.evaluate(() => window.beforeHomeStore === document.querySelector('.card-surface').noteEditor)).toBe(true)
  await openLibrary(page)
  expect((await sessionsOf(page)).activeId).toBe(remembered)
  await page.reload()
  await expect(workspaceName(page, 'General')).toBeVisible()
  await switchWorkspace(page, 'Reading')
  await expect(workspaceName(page, 'Reading')).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('separator')).toHaveAttribute('aria-valuenow', '60')

  await switchWorkspace(page, 'Review')
  await waitEditor(page)
  expect(await page.evaluate(() => document.querySelector('.card-surface').noteEditor.committedDocument.objects.find(o => o.id === 'second-a').transform.y)).toBe(86)
  await editWorkspace(page, '重命名工作区', 'Revision', 'Review')
  const library = await openLibrary(page)
  await library.locator('#tree-pane').getByRole('button', { name: 'Beta.pdf', exact: true }).click()
  await expect(workspaceName(page, 'Revision')).toHaveAttribute('aria-current', 'page')
  await expect(pdfButton(page, 'Beta')).toHaveAttribute('aria-pressed', 'true')
  await switchWorkspace(page, 'Revision')
  page.once('dialog', dialog => dialog.accept())
  await (await manage(page)).getByRole('button', { name: '清空打开的标签' }).click()
  await expect(page.locator('#document-left .pane-tab')).toHaveCount(0)
  await expect(page.locator('#document-right .pane-tab')).toHaveCount(0)
  const downloadEvent = page.waitForEvent('download', timeout)
  await page.getByRole('button', { name: '更多操作', exact: true }).click()
  await page.getByRole('button', { name: '导出备份', exact: true }).click()
  await (await downloadEvent).saveAs(path.join(scratch, 'from-empty-workspace.zip'))
  await expect(page.getByText('备份已生成，下载已开始。')).toBeVisible()
  page.once('dialog', async dialog => {
    expect(dialog.message()).toContain('Library 文档会保留')
    await dialog.accept()
  })
  const manager = await openWorkspaces(page)
  await expect(manager.getByRole('button', { name: '删除 General', exact: true })).toHaveCount(0)
  await manager.getByRole('button', { name: '删除 Revision', exact: true }).click()
  await expect(manager.getByRole('button', { name: 'Revision', exact: true })).toHaveCount(0)
  await page.reload()
  await expect(workspaceName(page, 'General')).toBeVisible()
  await openGeneral(page)
  await expectImage(page)
  expect((await sessionsOf(page)).items.map(({ name }) => name)).toEqual(['General', 'Reading'])

  // Put a dispensable PDF and Card in both workspaces for the post-restore cleanup check.
  await page.getByLabel('选择 PDF 文件').setInputFiles({
    name: 'Temporary.pdf', mimeType: 'application/pdf', buffer: makePdf('Temporary'),
  })
  await expect(pdfButton(page, 'Temporary')).toHaveAttribute('aria-pressed', 'true')
  await activateExistingCard(page, 'Card 3')
  await switchWorkspace(page, 'Reading')
  await selectPdf(page, 'Temporary')
  await activateExistingCard(page, 'Card 3')
  await selectPdf(page, 'Study')
  await activateExistingCard(page, 'Card 1')
  await switchWorkspace(page, 'General')
  await selectPdf(page, 'Beta')
  await activateExistingCard(page, 'Card 1')
  console.log('Workspace creation, independent tabs and PDF position, reload, shared canvas, clear, deletion, and empty backup passed.')
}

async function verifyWorkspaceCleanup(page) {
  const library = await openLibrary(page)
  page.once('dialog', dialog => dialog.accept())
  await removeResource(library, 'Beta.pdf')
  await expect(page.getByRole('alert')).toContainText('仍被 Card 引用', timeout)
  await page.getByRole('button', { name: '关闭错误' }).click()
  await expect(library.getByRole('button', { name: 'Beta.pdf', exact: true })).toBeVisible()
  const temporary = (await getPdfs(page))['Temporary.pdf']
  const card = (await cardState(page)).items.find(({ title }) => title === 'Card 3').id
  page.once('dialog', dialog => dialog.accept())
  await removeResource(library, 'Temporary.pdf')
  await expect(library.getByRole('button', { name: 'Temporary.pdf', exact: true })).toHaveCount(0)
  page.once('dialog', dialog => dialog.accept())
  await removeResource(library, 'Card 3')
  await expect(library.getByRole('button', { name: 'Card 3', exact: true })).toHaveCount(0)
  await expect.poll(async () => (await sessionsOf(page)).items.every((session) =>
    [session.left,session.right].every(p => !p.ids.includes('pdf:' + temporary) && !p.ids.includes('card:' + card)) && !(temporary in session.reading)), timeout).toBe(true)
  await openGeneral(page)
  console.log('Permanent Library deletions pruned every workspace and protected referenced PDF sources.')
}

async function verifyDocumentUnits(browser, origin) {
  const page = await browser.newPage({viewport:{width:1376,height:1032}, deviceScaleFactor:2, hasTouch:true})
  try {
    page.setDefaultTimeout(7500)
    await page.addInitScript(() => {
      window.webkit = { messageHandlers: { bridge:{}, cardinalPaperDisplay: { postMessage: async () => 1.375 } } }
    })
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const button = name => page.getByRole('button',{name,exact:true})
    const surface = page.locator('.card-surface')
    const objects = () => surface.evaluate(el => el.noteEditor.getDocument().objects)
    const change = async (label, value) => {
      const field = page.getByLabel(label,{exact:true})
      await field.fill(String(value))
      await field.press('Enter')
    }
    await button('画布设置').tap()
    await page.getByLabel('纸张大小').selectOption('A4')
    await button('画布设置').tap()
    await page.locator('.card-zoom .text-button').tap()
    await page.getByLabel('选择 PDF 文件').setInputFiles({
      name:'A4.pdf',mimeType:'application/pdf',
      buffer:makePdf('A4',1,false,'[0 0 297.6378 420.9449] /UserUnit 2')
    })
    const pdf = page.locator('.pdfViewer .canvasWrapper').first()
    await expect(pdf).toBeVisible(timeout)
    await button('缩放比例').tap()
    await expect(button('缩放比例')).toHaveText('100%')
    const card = await page.locator('.card-paper').boundingBox()
    await expect.poll(async () => Math.abs((await pdf.boundingBox()).width - card.width)).toBeLessThan(2)
    expect(Math.abs((await pdf.boundingBox()).height - card.height)).toBeLessThan(2)
    await button('适应宽度').tap()
    await button('插入').tap()
    await button('添加 PDF 选区').tap()
    const rect = await pdf.boundingBox()
    await page.mouse.move(rect.x+120,rect.y+180)
    await page.mouse.down()
    await page.mouse.move(rect.x+280,rect.y+290,{steps:10})
    await page.mouse.up()
    const original = page.getByRole('checkbox',{name:/保持原始尺寸/})
    await expect(original).not.toBeChecked()
    await original.check()
    await button('插入当前 Card').tap()
    await expect.poll(async () => (await objects()).length).toBe(1)
    const [region] = await objects()
    expect(region.transform.scaleX).toBeCloseTo(2*96/72)
    await button('缩放设置').tap()
    const expected = (region.data.xMax-region.data.xMin)*2*25.4/72
    expect(Number(await page.getByLabel('宽',{exact:true}).inputValue())).toBeCloseTo(expected)
    await change('宽',35)
    const resized = (await objects())[0]
    expect((resized.data.xMax-resized.data.xMin)*resized.transform.scaleX*25.4/96).toBeCloseTo(35)
    expect(resized.transform.scaleY).toBeCloseTo(resized.transform.scaleX)
    await button('恢复缩放').tap()
    expect((await objects())[0].transform.scaleX).toBeCloseTo(2*96/72)
    await button('橡皮擦').tap()
    await change('橡皮擦直径',3)
    expect(await surface.evaluate(el => el.noteEditor.getSnapshot().preferences.eraserDiameter)).toBeCloseTo(3*96/25.4)
    console.log('A4 Card and PDF matched at physical 100%. PDF UserUnit, original placement, millimetre resize/reset and eraser passed.')
  } finally { await page.close() }
}

async function verifyPhysicalScale(browser, origin) {
  const page = await browser.newPage({ viewport: {width: 1376, height: 980}, deviceScaleFactor: 2 })
  try {
    page.setDefaultTimeout(6000)
    await page.addInitScript(() => {
      const ppi = Number(sessionStorage.getItem('mock-ppi'))
      if (ppi) window.webkit = { messageHandlers: { bridge: {}, cardinalPaperDisplay: { postMessage: async () => ppi / 192 } } }
    })
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const surface = page.locator('.card-surface')
    const doc = () => surface.evaluate(el => el.noteEditor.getDocument())
    const zoom = () => surface.evaluate(el => el.noteEditor.getSnapshot().viewport.zoom)
    const button = name => page.getByRole('button', {name, exact:true})
    const percent = page.locator('.card-zoom .text-button')
    await button('画布设置').click()
    await page.getByLabel('纸张大小').selectOption('A4')
    const before = await doc()
    await button('校准屏幕').click()
    const line = await page.locator('.scale-line').boundingBox()
    await page.getByLabel('实测长度').fill('0')
    await button('应用').click()
    await expect(page.getByText('请填写实测的毫米数。')).toBeVisible()
    await page.getByLabel('实测长度').fill(String(line.width * 25.4 / 120))
    await button('应用').click()
    await expect(percent).toHaveText('100%')
    expect(await zoom()).toBeCloseTo(1.25)
    await button('缩小画布').click()
    await expect(percent).toHaveText('80%')
    await page.reload()
    await waitEditor(page)
    await percent.click()
    expect(await zoom()).toBeCloseTo(1.25)
    expect(await doc()).toEqual(before)
    await button('画布设置').click()
    await button('重新校准').click()
    await button('重置').click()
    expect(await zoom()).toBeCloseTo(1)
    for (const ppi of [264,326]) {
      await page.evaluate(ppi => sessionStorage.setItem('mock-ppi',String(ppi)), ppi)
      await page.reload()
      await waitEditor(page)
      await button('画布设置').click()
      await expect(page.getByText('iPad 自动适配')).toBeVisible()
      await button('画布设置').click()
      await percent.click()
      await expect(percent).toHaveText('100%')
      expect(await zoom()).toBeCloseTo(ppi / 192)
      const box = await page.locator('.card-paper').boundingBox()
      expect(Math.abs(box.width * 2 * 25.4 / ppi - 210)).toBeLessThan(0.15)
      expect(Math.abs(box.height * 2 * 25.4 / ppi - 297)).toBeLessThan(0.15)
      expect(await doc()).toEqual(before)
    }
    console.log('Card scale passed ruler calibration, reset, reload and simulated 264/326 PPI A4 sizing.')
  } finally { await page.close() }
}

async function verifySpacing(browser, origin) {
  const page = await browser.newPage({viewport:{width:1376,height:1032}, hasTouch:true, deviceScaleFactor:2})
  try {
    page.setDefaultTimeout(6000)
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const surface = page.locator('.card-surface')
    const button = name => page.getByRole('button',{name,exact:true})
    const paper = () => surface.evaluate(el => el.noteEditor.getDocument().paper)
    await page.evaluate(() => localStorage.setItem('cardinal:snapping', JSON.stringify({grid:true, distance:10})))
    await page.reload()
    await waitEditor(page)
    const prefs = await surface.evaluate(el => el.noteEditor.getSnapshot().snapping)
    expect(prefs.grid).toBeUndefined()
    expect(prefs.distance).toBe(10)
    await button('画布设置').tap()
    await button('吸附').tap()
    await expect(page.getByRole('checkbox',{name:'网格'})).toHaveCount(0)
    await button('纸张').tap()
    await button('网格').tap()
    await expect(page.getByLabel('网格间距')).toHaveValue('5')
    await surface.evaluate(el => {
      el.noteEditor.setViewport({x:0,y:0,zoom:1.375})
    })
    await expect.poll(() => page.locator('.card-pattern').evaluate(canvas => {
      const row = canvas.getContext('2d').getImageData(0, 17, 600, 1).data
      const starts = []
      for (let i=4; i<row.length; i+=4) if (row[i+3] && !row[i-1]) starts.push(i/4)
      return starts[10]-starts[0]
    })).toBeCloseTo(520, -1)
    await button('增大间距').tap()
    await expect(page.getByLabel('网格间距')).toHaveValue('5.5')
    for (const [label,mm] of [['横线',7],['点阵',4.25],['网格',5.5]]) {
      await button(label).tap()
      const input = page.getByLabel(label+'间距')
      if (label !== '网格') {
        await input.fill(String(mm))
        await input.press('Enter')
      }
      await expect(input).toHaveValue(String(mm))
      const step = mm * 96 / 25.4
      const y = step * (label === '点阵' ? 3.5 : 3)
      const point = await surface.evaluate((el,y) =>
        el.noteEditor.beginSnap('mouse')({x:y+1,y:y-1}).point,y)
      expect(point).toEqual({x:y+1,y:y-1})
    }
    await button('减小间距').tap()
    await button('画布设置').tap()
    await button('撤销').tap()
    expect((await paper()).spacingMm).toEqual({grid:5.5,lines:7,dots:4.25})
    await button('重做').tap()
    await expect.poll(() => surface.evaluate(el => new Promise(resolve => {
      const req = indexedDB.open('cardinal-notes:canvas')
      req.onsuccess = () => {
        const db = req.result
        const data = db.transaction('documents').objectStore('documents').get(el.dataset.key)
        data.onsuccess = () => resolve(data.result?.paper.spacingMm)
        db.close()
      }
    }))).toEqual({grid:5,lines:7,dots:4.25})
    await page.reload()
    await waitEditor(page)
    expect((await paper()).spacingMm).toEqual({grid:5,lines:7,dots:4.25})
    console.log('5 mm grid rendering, per-pattern spacing, no grid snapping, undo, redo and reload passed.')
  } finally { await page.close() }
}

async function verifyPaperSizes(browser, origin) {
  const page = await browser.newPage({ viewport: {width: 1376, height: 980}, hasTouch: true, isMobile: true, colorScheme: 'dark' })
  try {
    page.setDefaultTimeout(6000)
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const surface = page.locator('.card-surface')
    const doc = () => surface.evaluate(el => el.noteEditor.getDocument())
    const button = name => page.getByRole('button', {name, exact: true})
    const sizes = page.getByLabel('纸张大小', {exact: true})
    const gear = page.locator('.canvas-settings')
    await expect(gear).toHaveCSS('margin-bottom','0px')
    const gearBox = await gear.boundingBox()
    expect(gearBox.x + gearBox.width).toBeLessThan((await page.locator('.card-main-tools').boundingBox()).x)
    await button('画布设置').tap()
    await sizes.selectOption('A4')
    expect((await doc()).paper).toMatchObject({width:794,height:1123})
    await button('转为横向').tap()
    expect((await doc()).paper).toMatchObject({width:1123,height:794})
    await button('画布设置').tap()
    await button('撤销').tap()
    expect((await doc()).paper).toMatchObject({width:794,height:1123})
    const id = await surface.evaluate(el => el.noteEditor.addObject({ type: 'rectangle',
      transform: { x: 90, y: 900 }, data: {color:'#655ab0', width:650, height:100} }))
    await waitForObjectSave(page,id)
    const previous = await doc()
    await page.reload()
    await waitEditor(page)
    await button('画布设置').tap()
    await expect(sizes).toHaveValue('A4')
    await sizes.selectOption('A5')
    await expect(page.getByText('现有内容超出所选尺寸，纸张未更改。')).toBeVisible()
    expect(await doc()).toEqual(previous)
    await sizes.selectOption('B5')
    expect((await doc()).paper).toMatchObject({width:665,height:945})
    expect((await doc()).objects).toEqual(previous.objects)
    await button('画布设置').tap()
    await page.setViewportSize({width:820,height:980})
    await expect.poll(() => gear.evaluate(node => node.getBoundingClientRect().bottom <=
      document.querySelector('.card-main-tools').getBoundingClientRect().top)).toBe(true)
    await menuButton(page,'right').tap()
    await expect(picker(page).getByRole('searchbox')).toHaveCSS('background-color','rgb(36, 37, 46)')
    await expect(picker(page).getByRole('searchbox')).toHaveCSS('color','rgb(241, 241, 248)')
    await page.emulateMedia({ colorScheme: 'light' })
    await expect(picker(page).getByRole('searchbox')).toHaveCSS('background-color','rgb(255, 255, 255)')
    console.log('Paper presets, orientation, persistence, content protection, toolbar clearance and themed search passed.')
  } finally { await page.close() }
}

async function verifyPaperTouch(browser, origin) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, hasTouch: true, isMobile: true })
  try {
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const surface = page.locator('.card-surface')
    const button = name => page.getByRole('button', { name, exact: true })
    const state = () => surface.evaluate(({ noteEditor: e }) => ({ ...e.getSnapshot(), shape: e.committedDocument.objects[0] }))
    await button('画布设置').tap()
    for (const [label, value] of [['点阵', 'dots'], ['横线', 'lines'], ['空白', 'blank'], ['网格', 'grid']]) {
      await button(label).tap()
      expect((await state()).paper.background).toBe(value)
    }
    const screenshot = async name => {
      if (process.env.PAPER_SCREENSHOTS) await page.locator('.card-editor').screenshot({ path: path.join(process.env.PAPER_SCREENSHOTS, name + '.png') })
    }
    await screenshot('paper')
    await button('适应画布').tap()
    await button('向左扩展纸张').tap()
    expect((await state()).paper).toMatchObject({ x: -300, width: 1200 })
    await button('撤销').tap()
    expect((await state()).paper.x).toBe(0)
    await button('重做').tap()
    const id = await surface.evaluate(({ noteEditor: e }) => {
      e.setViewport({ x: 40, y: 60, zoom: 1 })
      return e.addObject({ type: 'rectangle', transform: { x: 120, y: 130 },
        data: { color: '#655ab0', width: 160, height: 100 } })
    })
    const area = await surface.boundingBox()
    const cdp = await context.newCDPSession(page)
    const touch = (type, ...points) => cdp.send('Input.dispatchTouchEvent', {
      type, touchPoints: points.map(([x, y], i) => ({ id: i + 1, x: area.x + x, y: area.y + y, radiusX: 38, radiusY: 28 })),
    })
    const drag = async (x, y, dx, dy) => {
      await touch('touchStart', [x, y])
      await touch('touchMove', [x + dx, y + dy])
      await touch('touchEnd')
    }
    await drag(240, 240, 24, 20)
    expect((await state()).viewport.x).toBeCloseTo(64)
    expect((await state()).shape.transform.x).toBe(120)
    // A flat thumb must still pan, tap, move and resize.
    await touch('touchStart', [264, 260])
    await touch('touchEnd')
    expect((await state()).selection).toEqual([id])
    for (let i = 0; i < 2; i++) await page.touchscreen.tap(area.x + 264, area.y + 260)
    expect((await state()).selection).toEqual([id])
    expect((await state()).tool).toBe('pen')
    expect(await page.evaluate(() => getSelection().toString())).toBe('')
    await screenshot('touch')
    await drag(264, 260, 20, 20)
    expect((await state()).shape.transform.x).toBeCloseTo(140)
    await drag(364, 330, 40, 25)
    expect((await state()).shape.transform.scaleX).toBe(1)
    expect((await state()).shape.data.width).toBeCloseTo(200)
    expect((await state()).shape.data.height).toBeCloseTo(125)
    const handle = await surface.evaluate(({ noteEditor: e }) => {
      const rect = e.app.editor.editBox.circle.getBounds('box', 'world')
      return [rect.x + rect.width / 2, rect.y + rect.height / 2]
    })
    await drag(...handle, 45, -16)
    expect(Math.abs((await state()).shape.transform.rotation)).toBeGreaterThan(5)
    await button('旋转设置').tap()
    await button('恢复旋转').tap()
    await expect(button('恢复全部')).toHaveCount(0)
    await expect(page.getByLabel('元素缩放')).toHaveCount(0)
    await button('尺寸').tap()
    for (const [label, value] of [['宽', String(160 * 25.4 / 96)], ['高', String(100 * 25.4 / 96)]]) {
      const field = page.getByLabel(label, { exact: true })
      await field.fill(value)
      await field.press('Enter')
    }
    const original = (await state()).shape
    expect(original.transform).toMatchObject({ scaleX: 1, scaleY: 1, rotation: 0 })
    expect(original.data.width).toBeCloseTo(160)
    await button('旋转设置').tap()
    const angleField = page.getByLabel('元素旋转')
    await angleField.fill('90')
    await angleField.press('Enter')
    expect((await state()).shape.transform.rotation).toBeCloseTo(90)
    await button('恢复旋转').tap()
    expect((await state()).shape.transform.x).toBeCloseTo(original.transform.x)
    await touch('touchStart', [280, 280])
    await touch('touchMove', [300, 290])
    await touch('touchStart', [300, 290], [380, 290])
    await touch('touchMove', [280, 290], [410, 290])
    await touch('touchEnd')
    expect((await state()).viewport.zoom).toBeGreaterThan(1)
    expect((await state()).shape).toEqual(original)
    await page.reload()
    await waitEditor(page)
    expect((await state()).paper).toMatchObject({ x: -300, width: 1200, background: 'grid' })
    expect((await state()).shape).toEqual(original)
    await button('画布设置').tap()
    await button('收起留白').tap()
    const trimmed = (await state()).paper
    expect(trimmed.width).toBeCloseTo(240)
    expect(trimmed.height).toBeCloseTo(180)
    const edge = await button('向左扩展纸张').boundingBox()
    await drag(edge.x + 16 - area.x, edge.y + 16 - area.y, 160, 0)
    expect((await state()).paper.x).toBeCloseTo(original.transform.x)
    const text = await surface.evaluate(({ noteEditor: e }) => {
      e.undo()
      e.undo()
      e.setViewport({ x: 40, y: 60, zoom: 1 })
      return e.addObject({ type: 'text', transform: { x: 80, y: 80 },
        data: { color: '#655ab0', text: 'Touch text', fontSize: 24 } })
    })
    for (let i = 0; i < 4; i++) await page.touchscreen.tap(area.x + 150, area.y + 152)
    expect((await state()).selection).toEqual([text])
    await expect(page.locator('.card-text-input')).toHaveCount(0)
    expect(await page.evaluate(() => getSelection().toString())).toBe('')
    for (const [type, dx, force] of [['mousePressed', 0, .3], ['mouseMoved', 40, .65], ['mouseReleased', 80, 0]]) {
      await cdp.send('Input.dispatchMouseEvent', { type, x: area.x + 120 + dx, y: area.y + 340,
        pointerType: 'pen', button: 'left', buttons: force ? 1 : 0, force })
    }
    expect((await state()).selection).toEqual([])
    expect((await state()).objectCount).toBe(3)
    await button('文字').tap()
    await page.touchscreen.tap(area.x + 150, area.y + 152)
    await expect(page.locator('.card-text-input')).toBeFocused()
    const caret = await page.evaluate(() => getSelection().anchorOffset)
    expect(caret).toBeGreaterThan(0)
    expect(caret).toBeLessThan(9)
    const field = page.locator('.card-text-input')
    await field.tap({position:{x:1,y:14}})
    await expect.poll(() => page.evaluate(() => getSelection().anchorOffset)).toBe(0)
    await field.tap({position:{x:55,y:14}})
    await expect.poll(() => page.evaluate(() => getSelection().anchorOffset)).toBeGreaterThan(0)
    await page.keyboard.press('Shift+ArrowLeft')
    expect(await page.evaluate(() => getSelection().toString().length)).toBe(1)
    await page.keyboard.insertText('中文')
    await page.keyboard.press('Escape')
    expect((await state()).objectCount).toBe(3)
    expect(errors).toEqual([])
    console.log('Paper backgrounds, expansion, touch select, pan, move, scale, rotate, reset and pinch passed.')
  } finally { await context.close() }
}

async function verifyLineMarquee(browser, origin) {
  const page = await browser.newPage({ viewport: { width:1480, height:950 } })
  try {
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const surface = page.locator('.card-surface')
    const box = await surface.boundingBox()
    const ids = await surface.evaluate(({noteEditor:e}) => {
      e.setTool('select')
      e.setViewport({ x:40,y:60,zoom:1 })
      const line = (x,y,dx,dy,style={}) => e.addObject({ type:'line',transform:{x,y},
        data:{color:'#242735',strokeWidth:3,dx,dy,bendX:0,bendY:0,...style} })
      return [
        line(100,160,240,0),
        line(460,140,0,180),
        line(100,400,240,0,{bendY:-90,pattern:'dashed',start:'dot',end:'arrow'}),
        e.addObject({ type:'rectangle',transform:{x:420,y:390},data:{color:'#655ab0',width:90,height:70} }),
      ]
    })
    const selection = () => surface.evaluate(({noteEditor:e}) => [...e.getSnapshot().selection])
    async function marquee(x,y,u,v,expected) {
      await page.mouse.click(box.x+70,box.y+120)
      await page.mouse.move(box.x+x,box.y+y)
      await page.mouse.down()
      await page.mouse.move(box.x+u,box.y+v,{steps:18})
      await page.mouse.up()
      expect((await selection()).sort()).toEqual([...expected].sort())
    }
    await marquee(95,170,430,270,[ids[0]])
    await marquee(550,425,450,155,[ids[1]])
    await marquee(95,320,425,510,[ids[2]])
    await expect(page.getByRole('button',{name:'弯曲控制点'})).toBeVisible()
    // Clear the selected object's drag area before checking point picking.
    await page.mouse.click(box.x+70,box.y+120)
    expect(await selection()).toEqual([])
    await page.mouse.click(box.x+235,box.y+442)
    expect(await selection()).toEqual([])
    await marquee(85,145,615,590,ids)
    await page.keyboard.press('Delete')
    expect(await surface.evaluate(({noteEditor:e}) => e.committedDocument.objects.length)).toBe(0)
    await page.keyboard.press('Control+z')
    await marquee(95,170,430,270,[ids[0]])
    console.log('Marquee selection of horizontal, vertical and curved lines, mixed deletion and undo passed.')
  } finally { await page.close() }
}

async function verifyInsertAndNativePaste(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 1024, height: 768 }, isMobile: true, hasTouch: true })
  try {
    page.setDefaultTimeout(6000)
    await page.addInitScript(() => {
      window.pasteFrames = []
      window.reads = 0
      Object.defineProperty(navigator, 'clipboard', { value: { read() { window.reads++; throw Error('unexpected read') } } })
      window.webkit = { messageHandlers: { bridge: {}, cardinalFields: { postMessage() {} },
        cardinalPaste: { async postMessage(value) {
          if (value === 'reset') return true
          if (Array.isArray(value)) { window.pasteFrames = value; return true }
          if (window.denyWrite) throw Error('denied')
          window.saved = value
          return value.token
        } }
      } }
    })
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const button = name => page.getByRole('button', { name, exact: true })
    const surface = page.locator('.card-surface')
    const objects = () => surface.evaluate(el => el.noteEditor.getDocument().objects)
    const paste = async payload => {
      await page.waitForFunction(() => window.pasteFrames.some(f => !f[5]))
      await page.evaluate(data => window.cardinalReceivePaste(window.pasteFrames.find(f => !f[5])[0], data), payload)
    }
    await button('插入').tap()
    await expect(button('添加 PDF 选区')).toBeDisabled()
    await expect(page.getByText('请先打开 PDF', { exact: true })).toBeVisible()
    const png = await page.evaluate(() => {
      const c = document.createElement('canvas')
      c.width = 120; c.height = 75
      c.getContext('2d').fillRect(5,5,100,60)
      return c.toDataURL().split(',')[1]
    })
    const chosen = page.waitForEvent('filechooser')
    await button('导入图片').tap()
    await (await chosen).setFiles({ name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from(png,'base64') })
    await expect.poll(async () => (await objects()).length).toBe(1)
    const [image] = await objects()
    expect(image.type).toBe('image')
    expect(image.data).toMatchObject({width:120, height:75})
    await button('撤销').tap()
    expect(await objects()).toHaveLength(0)
    await button('重做').tap()
    await waitForObjectSave(page, image.id)
    await page.reload()
    await waitEditor(page)
    expect(await objects()).toEqual([image])
    await surface.evaluate((el,id) => el.noteEditor.select([id]),image.id)
    await button('复制所选').tap()
    const saved = await page.evaluate(() => window.saved)
    expect(saved.html).toContain('data-cardinal-notes')
    await createCard(page)
    await expect(cardButton(page,2)).toHaveAttribute('aria-pressed','true')
    await waitEditor(page,(await cardState(page)).items[1].persistenceKey)
    await paste({token:saved.token})
    await expect.poll(async () => (await objects()).length).toBe(1)
    expect((await objects())[0].id).not.toBe(image.id)
    expect((await objects())[0].data).toEqual(image.data)
    await surface.evaluate(el => {
      el.noteEditor.setTool('pen')
      el.noteEditor.setViewport({ x: 20, y: 30, zoom: 2 })
    })
    const area = await surface.boundingBox()
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:[{x:area.x+200,y:area.y+230}]})
    await page.waitForFunction(() => window.pasteFrames.some(f => f[5]))
    await cdp.send('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]})
    await page.evaluate(token => window.cardinalReceivePaste(window.pasteFrames.find(f => f[5])[0], {token}), saved.token)
    await expect.poll(async () => (await objects()).length).toBe(2)
    const center = await surface.evaluate(el => {
      const b = el.noteEditor.copySelection().bounds
      return [b.x+b.width/2,b.y+b.height/2]
    })
    expect(center[0]).toBeCloseTo(90,0)
    expect(center[1]).toBeCloseTo(100,0)
    await expect(page.locator('.paper-paste')).toBeHidden()
    await button('撤销').tap()
    await paste({text:saved.text})
    await paste({image:png})
    await expect.poll(async () => (await objects()).map(o => o.type)).toEqual(['image','text','image'])
    await page.evaluate(() => { window.denyWrite = true })
    await button('剪切所选').tap()
    await expect(page.getByRole('alert')).toContainText('原对象已保留')
    expect(await objects()).toHaveLength(3)
    expect(await page.evaluate(() => window.reads)).toBe(0)
    console.log('Image import, undo, reload and simulated iPad local, external, stale-text and failed-cut paths passed.')
  } finally { await page.close() }
}

async function verifyClipboard(browser, origin) {
  const page = await browser.newPage({ viewport: { width:1280, height:900 }, hasTouch:true })
  try {
    page.setDefaultTimeout(6000)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const surface = page.locator('.card-surface')
    const button = name => page.getByRole('button',{name,exact:true})
    const objects = () => surface.evaluate(h => h.noteEditor.getDocument().objects)
    const count = n => expect.poll(async () => (await objects()).length).toBe(n)
    const first = (await cardState(page)).items[0]
    await page.locator('input[aria-label="选择 PDF 文件"], .pdf-bar input').setInputFiles({
      name:'Clipboard.pdf',mimeType:'application/pdf',buffer:makePdf('Clipboard'),
    })
    await expect(pdfButton(page,'Clipboard')).toBeVisible(timeout)
    const pdf = (await getPdfs(page))['Clipboard.pdf']
    await putShapes(page,pdf,[{id:'region',regionX:45}],true)
    // Keep platform clipboard contents untouched. Use browser ClipboardItems
    // and real DOM clipboard events, with a controllable permission boundary.
    const original = await surface.evaluate((host,{cardId,pdf}) => {
      Object.defineProperty(navigator,'clipboard',{value:{
        async write(items) { window.items = items },
        async read() { return window.items },
      }})
      const e = host.noteEditor
      e.setTool('select')
      const add = (type,data,x=100) => e.addObject({type,data:{color:'#112233',...data},transform:{x,y:200}})
      const rect = add('rectangle',{width:100,height:70})
      add('line',{dx:200,dy:45,bendX:0,bendY:0,startLink:{id:rect,key:'vertex0'}})
      add('link',{text:'Card',fontSize:18,link:{kind:'card',cardId}},265)
      add('link',{text:'PDF',fontSize:18,link:{kind:'position',pdfId:pdf,pageNumber:1,x:40,y:70}},310)
      add('text',{text:'hello <&"中文',fontSize:24},190)
      add('ink',{path:'M 0 0 L 10 20',algorithm:'test',opacity:1,strokeWidth:3},155)
      for (const type of ['circle','ellipse','square','triangle','diamond','parallelogram','trapezoid']) {
        add(type,{width:55,height:55},150)
      }
      const list = e.getDocument().objects
      e.select(list.map(o=>o.id).reverse())
      host.focus()
      return list
    },{cardId:first.id,pdf})
    await page.keyboard.press('Control+x')
    await count(0)
    await createCard(page)
    await expect(cardButton(page,2)).toHaveAttribute('aria-pressed','true')
    const second = (await cardState(page)).items[1]
    await waitEditor(page,second.persistenceKey)
    const paste = () => page.evaluate(async () => {
      const dt = new DataTransfer()
      for (const item of window.items) for (const type of item.types) {
        dt.setData(type,await (await item.getType(type)).text())
      }
      const event = new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:dt})
      document.body.dispatchEvent(event)
      return event.defaultPrevented
    })
    expect(await paste()).toBe(true)
    await count(original.length)
    const pasted = await objects()
    expect(new Set(pasted.map(o=>o.id)).size).toBe(original.length)
    for (const [i,o] of pasted.entries()) {
      expect(original.some(p=>p.id === o.id)).toBe(false)
      const data = structuredClone(original[i].data)
      if (o.type === 'line') data.startLink.id = pasted[2].id
      expect(o).toEqual({...original[i],id:o.id,data})
    }
    await page.keyboard.press('Control+z')
    await count(0)
    await cardButton(page,1).click()
    await waitEditor(page,first.persistenceKey)
    await page.keyboard.press('Control+z')
    expect(await objects()).toEqual(original)
    await cardButton(page,2).click()
    await waitEditor(page,second.persistenceKey)
    await page.keyboard.press('Control+y')
    expect(await objects()).toEqual(pasted)

    // Both an absent file and an invalid page must reject the entire group.
    for (const missing of [true,false]) {
      await page.evaluate(async ({pdf,missing})=>{
        const html = await (await items[0].getType('text/html')).text()
        const text = missing ? html.replaceAll(pdf,'missing-pdf') : html.replaceAll('&quot;pageNumber&quot;:1','&quot;pageNumber&quot;:9')
        window.items = [new ClipboardItem({'text/html':new Blob([text],{type:'text/html'})})]
      },{pdf,missing})
      await button('粘贴').tap()
      await expect(page.getByRole('alert')).toContainText('来源 PDF')
      expect(await objects()).toEqual(pasted)
      await page.evaluate(async pdf=>{
        const html = await (await items[0].getType('text/html')).text()
        window.items = [new ClipboardItem({'text/html':new Blob([html.replaceAll('missing-pdf',pdf)],{type:'text/html'})})]
      },pdf)
    }
    await surface.evaluate(host=>{
      const e = host.noteEditor
      e.setViewport({x:0,y:0,zoom:8})
      const v = e.getViewportBounds()
      const id = e.addObject({type:'rectangle',data:{color:'#123456',width:10,height:10},
        transform:{x:v.x+v.width-16,y:v.y+v.height-16}})
      e.select([id])
    })
    const before = await objects()
    await button('复制所选').tap()
    await button('粘贴').tap()
    await count(before.length+1)
    const inside = await surface.evaluate(h=>{
      const e=h.noteEditor, v=e.getViewportBounds(), b=e.copySelection().bounds
      return b.x>=v.x && b.y>=v.y && b.x+b.width<=v.x+v.width && b.y+b.height<=v.y+v.height
    })
    expect(inside).toBe(true)
    expect((await objects()).at(-1).transform).not.toEqual(before.at(-1).transform)
    await surface.evaluate(h=>h.noteEditor.undo())
    await surface.evaluate(h=>{
      h.noteEditor.select([h.noteEditor.getDocument().objects.at(-1).id])
      navigator.clipboard.write = async () => { throw new Error('test permission denied') }
    })
    await button('剪切所选').tap()
    await expect(page.getByRole('alert')).toContainText('原对象已保留')
    expect(await objects()).toEqual(before)
    await page.evaluate(()=>{
      window.items = [new ClipboardItem({'text/plain':new Blob(['  alpha\r\n  beta  '],{type:'text/plain'})})]
    })
    await button('粘贴').tap()
    await count(before.length+1)
    expect((await objects()).at(-1).data.text).toBe('  alpha\n  beta  ')
    const sendImage = valid => surface.evaluate(async (host,valid)=>{
      host.focus()
      const dt = new DataTransfer()
      const blob = valid ? await new Promise(resolve=>document.createElement('canvas').toBlob(resolve)) : 'invalid'
      dt.items.add(new File([blob],'test.png',{type:'image/png'}))
      host.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:dt}))
    },valid)
    await sendImage(true)
    await count(before.length+2)
    expect((await objects()).at(-1).type).toBe('image')
    await sendImage(false)
    await expect(page.getByRole('alert')).toContainText('无法读取图片')
    await count(before.length+2)
    await surface.evaluate(async host=>{
      const e=host.noteEditor
      const id=e.getDocument().objects.at(-1).id
      e.select([id])
      let release
      navigator.clipboard.write = () => new Promise(resolve=>{ release=resolve })
      const pending=e.copy(true)
      e.updateObject(id,{transform:{x:321}})
      release()
      await pending
    })
    expect((await objects()).at(-1).transform.x).toBe(321)
    await expect(page.getByRole('alert')).toContainText('未删除原对象')
    // A denied read never silently replaces the OS clipboard with old data.
    await page.evaluate(()=>{ navigator.clipboard.read = async () => { throw new Error('test denied') } })
    await button('粘贴').tap()
    await expect(page.getByRole('alert')).toContainText('无法读取剪贴板')
    await count(before.length+2)
    await button('粘贴应用内副本').tap()
    await count(before.length+3)
    // Copying a connector separately detaches it from the original endpoint.
    const detached = await surface.evaluate(async host=>{
      const e=host.noteEditor
      e.select([e.getDocument().objects.find(o=>o.type==='line').id])
      host.focus()
      const dt = new DataTransfer()
      for (const type of ['copy','paste']) {
        const event = new ClipboardEvent(type,{bubbles:true,cancelable:true,clipboardData:dt})
        host.dispatchEvent(event)
        if (!event.defaultPrevented) return false
      }
      return true
    })
    expect(detached).toBe(true)
    await count(before.length+4)
    expect((await objects()).at(-1).data.startLink).toBeNull()
    await button('文字').click()
    await surface.click({position:{x:110,y:190}})
    const field = page.locator('.card-text-input')
    await expect(field).toBeFocused()
    expect(await field.evaluate(node=>{
      const dt = new DataTransfer()
      dt.setData('text/plain','keep in the text editor')
      return node.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:dt}))
    })).toBe(true)
    await page.keyboard.press('Escape')
    await count(before.length+4)
    // Sanitized WebKit clipboard and an empty OS read both retain the drawing.
    await surface.evaluate(async host => {
      const e = host.noteEditor
      e.setTool('pen')
      e.setViewport({ x: 20, y: 30, zoom: 2 })
      e.select([e.getDocument().objects.find(o => o.type === 'rectangle').id])
      navigator.clipboard.write = async ([item]) => {
        window.items = [new ClipboardItem({'text/plain': await item.getType('text/plain')})]
      }
      navigator.clipboard.read = async () => window.items
      await e.copy()
    })
    await button('粘贴').tap()
    await count(before.length+5)
    expect((await objects()).at(-1).type).toBe('rectangle')
    await page.evaluate(() => { window.items = [] })
    const area = await surface.boundingBox()
    const cdp = await page.context().newCDPSession(page)
    const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points })
    const at = { x: area.x + 332, y: area.y + 288 }
    const menu = page.locator('.paper-paste')
    await touch('touchStart', [at])
    await expect(menu).toBeVisible()
    await touch('touchEnd', [])
    await menu.tap()
    await count(before.length+6)
    const center = await surface.evaluate(host => {
      const b = host.noteEditor.copySelection().bounds
      return [b.x+b.width/2,b.y+b.height/2]
    })
    expect(center[0]).toBeCloseTo(156,0)
    expect(center[1]).toBeCloseTo(129,0)
    await expect(menu).toBeHidden()
    await surface.evaluate(host => host.noteEditor.undo())
    await count(before.length+5)
    await touch('touchStart', [at])
    await expect(menu).toBeVisible()
    await touch('touchMove', [{ ...at, x: at.x + 42 }])
    await touch('touchEnd', [])
    await expect(menu).toBeHidden()
    await sendImage(false)
    await button('粘贴').tap()
    await expect(page.getByRole('alert')).toContainText('剪贴板中没有可粘贴的内容')
    await expect(page.getByRole('alert')).toBeHidden({timeout:4500})
    // Simulate another tab committing a newer revision while Card 1 is closed.
    await page.evaluate(key=>new Promise((resolve,reject)=>{
      const req=indexedDB.open('cardinal-notes:canvas')
      req.onerror=()=>reject(req.error)
      req.onsuccess=()=>{
        const db=req.result
        const tx=db.transaction('documents','readwrite')
        const store=tx.objectStore('documents')
        const read=store.get(key)
        read.onsuccess=()=>store.put({...read.result,token:crypto.randomUUID()},key)
        tx.oncomplete=()=>{db.close();resolve()}
        tx.onabort=()=>reject(tx.error)
      }
    }),first.persistenceKey)
    await cardButton(page,1).click()
    await waitEditor(page,first.persistenceKey)
    expect(await surface.evaluate(h=>h.noteEditor.getSnapshot().canRedo)).toBe(false)
    expect(await objects()).toEqual(original)
    expect(errors).toEqual([])
    console.log('Clipboard mixed objects, cross-Card undo/redo, PDF checks, permission denial, pending cut, images, whitespace and 800% placement passed.')
  } finally { await page.context().close() }
}

async function verifyResizeSnap(browser, origin) {
  const page = await browser.newPage({ viewport: { width:1280, height:900 }, hasTouch:true })
  try {
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const surface = page.locator('.card-surface')
    const area = await surface.boundingBox()
    const ids = await surface.evaluate(({noteEditor:e}) => {
      e.setTool('select')
      e.setViewport({x:20,y:30,zoom:1.5})
      const create = (type,x,y,width,height) => e.addObject({ type,transform:{x,y},data:{color:'#655ab0',width,height,strokeWidth:3} })
      return [create('rectangle',60,90,100,80),create('rectangle',310,240,160,120),create('triangle',80,310,100,75)]
    })
    const resize = async (i,dx,dy,touch=false) => {
      const [x,y] = await surface.evaluate(({noteEditor:e},[id,index]) => {
        e.select([id])
        e.app.tree.updateLayout()
        e.app.editor.updateEditBox()
        const r = e.app.editor.editBox.resizePoints[index].getBounds('box','world')
        return [r.x+r.width/2,r.y+r.height/2]
      },[ids[i],i === 2 ? 2 : 4])
      const a = area.x+x, b = area.y+y
      if (touch) {
        const cdp = await page.context().newCDPSession(page)
        const send = (type,x,y) => cdp.send('Input.dispatchTouchEvent',{type,touchPoints:x ? [{x,y,radiusX:40,radiusY:30}] : []})
        await send('touchStart',a,b)
        await send('touchMove',a+dx,b+dy)
        await send('touchEnd')
        await cdp.detach()
      } else {
        await page.mouse.move(a,b)
        await page.mouse.down()
        await page.mouse.move(a+dx,b+dy,{steps:6})
        await page.mouse.up()
      }
      await expect(surface.locator('.snap-guides i')).toHaveCount(0)
      return surface.evaluate(({noteEditor:e},i) => e.getDocument().objects[i].data,i)
    }
    const size = await resize(0,86,63)
    expect(size.width).toBeCloseTo(160)
    expect(size.height).toBeCloseTo(120)
    const aligned = await resize(0,130,50,true)
    expect(aligned.width).toBeCloseTo(250)
    expect(aligned.height).toBeCloseTo(150)
    const triangle = await resize(2,87,-66,true)
    expect(triangle.width).toBeCloseTo(160)
    expect(triangle.height).toBeCloseTo(120)
    await surface.evaluate(({noteEditor:e}) => e.setSnapping({align:false}))
    const free = await resize(0,-130,-50,true)
    expect(free.width).toBeCloseTo(250-130/1.5,0)
    expect(free.height).toBeCloseTo(150-50/1.5,0)
    await surface.evaluate(({noteEditor:e}) => e.setSnapping({align:true}))
    await page.keyboard.down('Shift')
    const locked = await resize(0,127,90)
    await page.keyboard.up('Shift')
    expect(locked.width).toBeCloseTo(250)
    expect(locked.width/locked.height).toBeCloseTo(free.width/free.height,4)
    console.log('Mouse and wide-touch resize passed equal size, edge alignment, aspect lock and disabled snapping.')
  } finally { await page.close() }
}

async function verifyInteractions(browser, origin) {
  const page = await browser.newPage({ viewport: { width:1480, height:950 } })
  try {
    page.setDefaultTimeout(5000)
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const surface = page.locator('.card-surface')
    const button = name => page.getByRole('button',{name,exact:true})
    const objects = () => surface.evaluate(({noteEditor:e}) => e.getDocument().objects)
    const box = await surface.boundingBox()
    const move = (x,y,steps=6) => page.mouse.move(box.x+x,box.y+y,{steps})
    async function drag(x,y,u,v,release=true) {
      await move(x,y)
      await page.mouse.down()
      await move(u,v)
      if (release) await page.mouse.up()
    }
    const ids = await surface.evaluate(({noteEditor:e}) => {
      e.setViewport({x:40,y:60,zoom:1})
      const create = (type,x,y) => e.addObject({ type,transform:{x,y},data:{color:'#655ab0',width:160,height:120,strokeWidth:3} })
      return [create('rectangle',80,240),create('rectangle',400,280),create('triangle',200,470)]
    })
    await button('线条').click()
    await expect(surface.locator('.snap-ports span')).toHaveCount(25)
    await move(280,300)
    await expect(surface.locator('.snap-ports .near span')).toHaveCount(9)
    // An unselected body starts a move, even if the pointer crosses a port.
    await drag(466,370,497,333,false)
    await expect(surface.locator('.snap-guides i')).not.toHaveCount(0)
    await page.mouse.up()
    expect(await objects()).toHaveLength(3)
    expect((await objects())[1].transform).toMatchObject({x:431,y:240})
    await expect(button('圆角控制点')).toHaveCount(0)
    await drag(500,340,520,380)
    expect((await objects())[1].transform).toMatchObject({x:451,y:280})
    await drag(492,342,281,301)
    const line = (await objects())[3]
    expect(line).toMatchObject({ type:'line',transform:{x:451,y:280},data:{dx:-211,dy:-40} })
    await button('撤销').click()
    await button('画布设置').click()
    await button('吸附').click()
    await page.getByLabel('吸附点显示').selectOption('hidden')
    await expect(surface.locator('.snap-ports')).toHaveCount(0)
    await page.getByLabel('吸附点显示').selectOption('near')
    await button('画布设置').click()
    await move(280,300)
    await expect(surface.locator('.snap-ports span:visible')).toHaveCount(9)
    await page.keyboard.down('Alt')
    await expect(surface.locator('.snap-ports')).toHaveCount(0)
    await page.keyboard.up('Alt')
    await button('选择').click()
    await drag(518,366,309,328)
    expect((await objects())[1].transform).toMatchObject({x:240,y:240})
    await button('撤销').click()
    const select = i => surface.evaluate(({noteEditor:e},id) => e.select([id]), ids[i])
    await select(0)
    const circle = () => surface.evaluate(({noteEditor:e}) => {
      const r = e.app.editor.editBox.circle.getBounds('box','world')
      return [r.x+r.width/2,r.y+r.height/2]
    })
    const [x,y] = await circle()
    const turn = async degree => {
      const rad = degree*Math.PI/180
      await move(200-(y-360)*Math.sin(rad),360+(y-360)*Math.cos(rad),1)
    }
    const guides = surface.locator('.snap-guides i')
    // Enter the 45° detent from both directions. The edge and object angles
    // are tied, so floating point noise must not change which guides appear.
    for (const entry of [43,44,46,47]) {
      await move(x,y)
      await page.mouse.down()
      await turn(entry < 45 ? 35 : 55)
      await page.waitForTimeout(70)
      await turn(entry)
      await expect(guides).toHaveCount(4)
      await turn(49)
      await expect(guides).toHaveCount(4)
      const corners = await guides.evaluateAll(lines => lines.map(line => [
        parseFloat(line.style.left),parseFloat(line.style.top),
      ]))
      expect(new Set(corners.map(p => p.join(','))).size).toBe(4)
      for (const [gx,gy] of corners) expect(Math.hypot(gx-200,gy-360)).toBeCloseTo(100,1)
      await page.mouse.up()
      expect((await objects())[0].transform.rotation).toBeCloseTo(45,1)
      await button('撤销').click()
    }
    await select(2)
    const corner = () => surface.evaluate(({noteEditor:e}) => {
      const r = e.app.editor.editBox.resizePoints[2].getBounds('box','world')
      return [r.x+r.width/2,r.y+r.height/2]
    })
    const [cx,cy] = await corner()
    await drag(cx,cy,cx+70,cy-5)
    let d = (await objects())[2].data
    expect(d.width).toBeGreaterThan(160)
    expect(d.width/d.height).toBeCloseTo(4/3)
    await button('尺寸').click()
    const width = page.getByLabel('宽',{ exact:true })
    await width.fill('52.916666666666664')
    await width.press('Enter')
    d = (await objects())[2].data
    expect(d.height).toBeCloseTo(150)
    await button('尺寸').click()
    const vertex = async name => {
      const b = await button('顶点 '+name).boundingBox()
      return [b.x-box.x+b.width/2,b.y-box.y+b.height/2]
    }
    const [ax,ay] = await vertex('A'), [bx,by] = await vertex('B')
    // With BC horizontal, A can snap to either the two diagonals or a
    // vertical and a diagonal. Approach off target to exercise the snap.
    const [baseRight] = await vertex('C')
    const length = baseRight-bx
    for (const [x,y] of [[bx+length/2,by-length/2],[bx,by-length]]) {
      await drag(ax,ay,x+3,y+2,false)
      await expect(guides).toHaveCount(2)
      await page.mouse.up()
      await expect(guides).toHaveCount(0)
      const [px,py] = await vertex('A')
      expect(px).toBeCloseTo(x,1)
      expect(py).toBeCloseTo(y,1)
      expect(await vertex('B')).toEqual([bx,by])
      expect(await vertex('C')).toEqual([baseRight,by])
      await button('撤销').click()
      expect(await vertex('A')).toEqual([ax,ay])
    }
    await drag(ax,ay,bx+1,by-130)
    expect((await vertex('A'))[0]).toBeCloseTo(bx,1)
    await drag(...await vertex('A'),283,301)
    expect((await vertex('A'))[0]).toBeCloseTo(280,1)
    expect((await vertex('A'))[1]).toBeCloseTo(300,1)
    // Align an oblique side, independent of the object's own rotation.
    await surface.evaluate(({noteEditor:e},id) => {
      const o = e.committedDocument.objects.find(item => item.id === id)
      e.updateObject(id,{ transform:{x:240,y:280},data:{color:o.data.color,width:160,height:120} })
    },ids[2])
    const [rx,ry] = await circle()
    const offset = Math.atan2(120,80)-Math.PI/4
    await move(rx,ry)
    await page.mouse.down()
    await move(360+(ry-400)*Math.sin(offset),400+(ry-400)*Math.cos(offset))
    await expect(guides).toHaveCount(1)
    await page.mouse.up()
    expect((await objects())[2].transform.rotation).toBeCloseTo(-offset*180/Math.PI,1)
    await button('线条').click()
    await drag(90,605,240,607)
    expect((await objects()).at(-1).data.dy).toBeCloseTo(0)
    await page.keyboard.down('Alt')
    await drag(90,675,240,677)
    await page.keyboard.up('Alt')
    expect((await objects()).at(-1).data.dy).toBeCloseTo(2)
    console.log('Line-tool routing, visible anchors, move alignment, triangle sizing, vertex and rotation snaps passed.')
  } finally { await page.close() }
}

async function verifyConnections(browser, origin) {
  const page = await browser.newPage({ viewport: { width:1480, height:950 }, acceptDownloads:true })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  try {
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const surface = page.locator('.card-surface')
    const button = name => page.getByRole('button', { name,exact:true })
    const box = await surface.boundingBox()
    const move = (x,y) => page.mouse.move(box.x+x, box.y+y, { steps:8 })
    const drag = async (x,y,u,v,release = true) => {
      await move(x,y)
      await page.mouse.down()
      await move(u,v)
      if (release) await page.mouse.up()
    }
    const objects = () => surface.evaluate(({ noteEditor:e }) => e.getDocument().objects)
    const last = async () => (await objects()).at(-1)
    const [rect,triangle] = await surface.evaluate(({ noteEditor:e }) => {
      e.setViewport({ x:40,y:60,zoom:1 })
      const add = (type,x,y) => e.addObject({ type, transform:{ x,y },
        data:{ color:'#242735', width:120, height:100, strokeWidth:6 } })
      return [add('rectangle',80,240),add('triangle',420,240)]
    })
    await button('线条').click()
    await drag(182,348,524,302)
    expect(await last()).toMatchObject({ type:'line', transform:{x:140,y:290}, data:{ dx:340,dy:-50,startLink:null,endLink:null } })
    await surface.evaluate(({noteEditor:e},id) => e.updateObject(id,{transform:{x:100}}),rect)
    expect((await last()).transform.x).toBe(140)
    await button('撤销').click()
    await button('撤销').click()
    await button('画布设置').click()
    await button('吸附').click()
    await page.getByLabel('保持连接').check()
    await button('画布设置').click()
    await button('线条').click()
    await drag(244,351,521,297,false)
    await expect(page.locator('.snap-hit')).toHaveCount(1)
    await page.mouse.up()
    await expect(page.locator('.snap-guides')).toHaveCount(0)
    expect(await last()).toMatchObject({ transform:{ x:200,y:290 }, data:{ dx:280,dy:-50,
      startLink:{ id:rect,key:'middle1' },endLink:{ id:triangle,key:'vertex0' } } })
    await button('选择').click()
    await surface.click({ position:{x:180,y:350} })
    await drag(240,400,360,450,false)
    // The retained object is unchanged until pointerup. Both axes must already
    // show the six-pixel stroke during the non-uniform drag.
    const widths = () => surface.evaluate(host => {
      const c = host.querySelector('canvas')
      const pixels = c.getContext('2d').getImageData(0,0,c.width,c.height).data
      const count = (x,y,dx,dy) => Array.from({length:31},(_,i) =>
        pixels[((y+i*dy)*c.width+x+i*dx)*4+3]).filter(a => a>128).length
      return [count(105,350,1,0),count(180,285,0,1),count(345,415,1,0),count(230,435,0,1)]
    })
    await expect.poll(widths).toEqual([6,6,6,6])
    expect((await objects())[0].data.width).toBe(120)
    await page.mouse.up()
    await expect.poll(widths).toEqual([6,6,6,6])
    expect(await last()).toMatchObject({ transform:{x:320,y:315},data:{dx:160,dy:-75} })
    await button('撤销').click()
    expect((await last()).transform.x).toBe(200)
    await button('重做').click()
    await surface.click({ position:{x:520,y:350} })
    const vertex = await button('顶点 A').boundingBox()
    await drag(520,vertex.y+vertex.height/2-box.y,545,270)
    expect((await last()).data.dx).toBeCloseTo(185)
    await surface.evaluate(({noteEditor:e}) => e.transformSelection('angle',90))
    const after = await button('顶点 A').boundingBox()
    const line = await last()
    expect(line.transform.x+line.data.dx).toBeCloseTo(after.x+after.width/2-box.x-40,1)
    expect(line.transform.y+line.data.dy).toBeCloseTo(after.y+after.height/2-box.y-60,1)
    const before = await objects()
    await surface.evaluate(({noteEditor:e},id) => e.select([id]),line.id)
    const endpoint = await button('线条终点').boundingBox()
    await drag(endpoint.x+endpoint.width/2-box.x,endpoint.y+endpoint.height/2-box.y,240,376)
    expect((await last()).data.endLink).toEqual({id:rect,key:'center0'})
    await button('撤销').click()
    expect(await objects()).toEqual(before)
    await waitForObjectSave(page,line.id)
    await page.reload()
    await waitEditor(page)
    expect(await objects()).toEqual(before)
    await button('画布设置').click()
    await button('吸附').click()
    await expect(page.getByLabel('保持连接')).toBeChecked()
    await page.getByLabel('保持连接').uncheck()
    await button('画布设置').click()
    await surface.evaluate(({noteEditor:e},id) => e.removeObjects([id]),triangle)
    expect((await last()).data.endLink).toBeNull()
    expect((await last()).data.dx).toBe(line.data.dx)
    await button('撤销').click()
    expect(await objects()).toEqual(before)
    await surface.evaluate(({noteEditor:e},id) => e.select([id]),line.id)
    await button('断开连接').click()
    expect((await last()).data).toMatchObject({ startLink:null,endLink:null })
    await button('撤销').click()
    const zip = path.join(scratch,'connections.zip')
    await download(page,zip)
    await restore(page,zip)
    await waitEditor(page)
    expect(await objects()).toEqual(before)
    await surface.evaluate(({noteEditor:e},id) => e.updateObject(id,{transform:{x:90}}),rect)
    expect((await last()).transform.x).toBeCloseTo(330)
    expect(errors).toEqual([])
    console.log('Position snapping, connected endpoints, live stroke width, undo, reload and ZIP passed.')
  } finally { await page.close() }
}

async function verifyGeometry(browser, origin) {
  const context = await browser.newContext({ viewport: { width: 1480, height: 950 }, acceptDownloads: true })
  try {
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const surface = page.locator('.card-surface')
    const box = await surface.boundingBox()
    const objects = () => surface.evaluate(({ noteEditor: e }) => e.getDocument().objects)
    const last = async () => (await objects()).at(-1)
    const button = name => page.getByRole('button', { name, exact: true })
    const edit = async (label, value) => {
      const field = page.getByLabel(label, { exact: true })
      await field.fill(String(value))
      await field.press('Enter')
    }
    const drag = async (x, y, dx, dy) => {
      await page.mouse.move(box.x+x, box.y+y)
      await page.mouse.down()
      await page.mouse.move(box.x+x+dx, box.y+y+dy, { steps: 6 })
      await page.mouse.up()
    }
    const control = async (name, dx, dy) => {
      const b = await button(name).boundingBox()
      await drag(b.x-box.x+b.width/2, b.y-box.y+b.height/2, dx, dy)
    }
    const shot = async name => {
      if (process.env.PAPER_SCREENSHOTS) await page.locator('.card-editor').screenshot({ path: path.join(process.env.PAPER_SCREENSHOTS, name + '.png') })
    }
    const shapes = ['矩形', '正方形', '椭圆', '正圆', '三角形', '菱形', '平行四边形', '梯形']
    for (const [i, name] of shapes.entries()) {
      await button('图形').click()
      if (i === 0) {
        expect(await page.locator('.shape-picker').innerText()).toBe('')
        await shot('icons')
      }
      await button(name).click()
      if (i === 1) await edit('圆角', 2)
      await drag(83 + 154*(i%4), 170 + 163*Math.floor(i/4), 104, 76)
      const created = await last()
      expect(created.data.width).toBe(104)
      if (i === 1) expect(created.data.radius).toBeCloseTo(2 * 96 / 25.4)
      expect(created.data.height).toBe([1,3].includes(i) ? 104 : 76)
      await expect(page.getByRole('group', { name: '对象属性' })).toBeVisible()
      if (i === 0) {
        await drag(187, 246, 18, 8)
        expect((await last()).transform.scaleX).toBe(1)
        expect((await last()).data.height).toBeCloseTo(84)
        expect((await last()).data).toMatchObject({ width: 122, strokeWidth: 3.5 })
        await button('填充').click()
        await button('绿色').click()
        await edit('填充不透明度', 35)
        await button('描边').click()
        await button('紫色').click()
        await edit('描边不透明度', 85)
        await button('线宽').click()
        await edit('粗细', 1)
        expect((await last()).data).toMatchObject({ fillAlpha: .35, strokeAlpha: .85, color: '#148775', strokeColor: '#655ab0', strokeWidth: 96/25.4 })
        await button('线宽').click()
        await control('圆角控制点', 22, 0)
        expect((await last()).data.radius).toBeGreaterThan(0)
        await button('撤销').click()
        expect((await last()).data.radius).toBeUndefined()
        await button('重做').click()
        await surface.click({ position: { x: 550, y: 180 } })
        await surface.click({ position: { x: 141, y: 210 } })
        expect(await objects()).toHaveLength(1)
        await button('圆角设置').click()
        await expect(page.getByLabel('圆角', { exact: true })).toBeVisible()
      } else if ([1,4,5].includes(i)) {
        await button('圆角设置').click()
        await edit('圆角', 2.5)
        await button('圆角设置').click()
        expect((await last()).data.radius).toBeCloseTo(2.5 * 96 / 25.4)
      }
      if (i === 4) {
        const pos = async name => {
          const {x,y} = await button('顶点 ' + name).boundingBox()
          return [x,y]
        }
        expect((await pos('B'))[1]).toBe((await pos('C'))[1])
        for (const key of ['A','B','C']) {
          const fixed = key === 'A' ? 'C' : 'A'
          const before = await pos(fixed)
          const moving = await pos(key)
          await page.keyboard.down('Alt')
          await control('顶点 ' + key, 10, 4)
          await page.keyboard.up('Alt')
          expect(await pos(fixed)).toEqual(before)
          expect((await pos(key))[0]).toBeCloseTo(moving[0]+10)
        }
        await button('角度设置').click()
        await button('等边').click()
        await button('锁定角 B').click()
        await edit('内角 A', 90)
        expect(await page.getByLabel('内角 C').inputValue()).toBe('30')
        await button('角度设置').click()
      }
      if (i === 7) {
        await control('梯形左上顶点', 10, 0)
        const left = (await last()).data.vertices[0]
        await control('梯形右上顶点', 35, 0)
        const d = (await last()).data
        expect(d.vertices[0].x*d.width).toBeCloseTo(left.x*104)
        expect(d.width).toBeGreaterThan(104)
      }
      if (i === 6) {
        await control('顶点控制点', 10, 0)
        expect((await last()).data.inset).toBeGreaterThan(.2)
      }
    }
    await button('线条').click()
    await drag(160, 530, 380, 50)
    await button('线条样式').click()
    await page.getByLabel('线形').selectOption('dashed')
    await page.getByLabel('起点', { exact: true }).selectOption('dot')
    await page.getByLabel('终点', { exact: true }).selectOption('arrow')
    await button('线条样式').click()
    await control('弯曲控制点', 0, -75)
    expect((await last()).data).toMatchObject({ dy: 50, bendY: -75, start: 'dot', end: 'arrow', pattern: 'dashed' })
    await control('线条终点', 36, 0)
    expect((await last()).data.dx).toBe(416)
    await shot('geometry')
    await button('恢复直线').click()
    expect((await last()).data.bendY).toBe(0)
    await button('撤销').click()
    await button('选择').click()
    await surface.click({ position: { x: 100, y: 600 } })
    await surface.click({ position: { x: 368, y: 480 } })
    await expect(button('恢复直线')).toBeVisible()
    const all = await objects()
    const zip = path.join(scratch, 'new-geometry.zip')
    await download(page, zip)
    await restore(page, zip)
    await waitEditor(page)
    expect(await objects()).toEqual(all)
    await button('文字').click()
    await surface.click({ position: { x: 210, y: 630 } })
    await page.keyboard.press('Escape')
    expect(await objects()).toHaveLength(9)

    // Compare both renderers at object scale, keeping viewport zoom at 100%.
    await createCard(page)
    await expect(cardButton(page, 2)).toHaveAttribute('aria-pressed', 'true')
    await waitEditor(page, (await cardState(page)).items[1].persistenceKey)
    for (const [tool, y] of [['荧光笔', 290], ['画笔', 510]]) {
      await button(tool).click()
      await button('添加粗细').click()
      await page.getByRole('group', { name: '编辑预设' }).locator('input[type=range]').press('End')
      await page.getByRole('group', { name: '编辑预设' }).getByRole('button', { name: '添加' }).click()
      await page.mouse.move(box.x+280, box.y+y)
      await page.mouse.down()
      for (let i=1; i<=80; i++) await page.mouse.move(box.x+280+2*i, box.y+y+5*Math.sin(i/3))
      await page.mouse.up()
      await button('选择').click()
      await surface.click({ position: { x: 280, y } })
      await button('颜色').click()
      await button('紫色').click()
      await button('颜色').click()
      await button('缩放设置').click()
      await edit('元素缩放', 350)
      expect((await last()).data.color).toBe('#655ab0')
      expect((await last()).transform.scaleX).toBeCloseTo(3.5)
      await surface.click({ position: { x: 590, y: 680 } })
    }
    await shot('ink-scale')
    await expect.poll(() => surface.evaluate(host => {
      const c = host.querySelector('canvas')
      const pixels = c.getContext('2d').getImageData(0,0,c.width,c.height).data
      // The interior of each wave must be contiguous down each column.
      for (const y of [290,510]) for (let x=135; x<585; x++) {
        let started = false, ended = false
        for (let row=y-(y===290 ? 168 : 55); row<=y+(y===290 ? 168 : 55); row++) {
          const covered = pixels[(row*c.width+x)*4+3] > 12
          if (covered && ended) return false
          if (covered) started = true
          else if (started) ended = true
        }
        if (!started) return false
      }
      return true
    })).toBe(true)
    expect(errors).toEqual([])
    console.log('Geometry handles, shape styling, line arrows, backup, ink recoloring and 350% object scale passed.')
  } finally { await context.close() }
}

async function penLoop(cdp, area, points) {
  const send = (type,[x,y]) => cdp.send('Input.dispatchMouseEvent', {
    type, x:area.x+x, y:area.y+y, pointerType:'pen', button:'left',
    buttons:type === 'mouseReleased' ? 0 : 1, clickCount:1,
  })
  await send('mousePressed',points[0])
  for (const point of points.slice(1)) await send('mouseMoved',point)
  await send('mouseReleased',points.at(-1))
}

async function verifyTextPresetsAndOverlap(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 1194, height: 834 }, hasTouch: true })
  try {
    page.setDefaultTimeout(5000)
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const surface = page.locator('.card-surface')
    const button = name => page.getByRole('button',{name,exact:true})
    const state = () => surface.evaluate(({noteEditor:e}) => e.getSnapshot())
    const group = name => page.getByRole('group',{name,exact:true})
    await button('文字').click()
    expect((await state()).preferences.text.sizes).toEqual([14,18,24,32,48])
    await button('添加颜色').click()
    await page.getByLabel('预设颜色').fill('#ad4912')
    await group('编辑预设').getByText('添加').click()
    await button('添加字号').click()
    await page.getByLabel('字号数值').fill('19.5')
    await group('编辑预设').getByText('添加').click()
    await button('字号 19.5 pt').press('Alt+ArrowLeft')
    expect((await state()).preferences.text.sizes.slice(-2)).toEqual([26,48])
    await surface.click({position:{x:140,y:200}})
    await page.keyboard.insertText('文字预设测试')
    await page.keyboard.press('Escape')
    await page.reload()
    await waitEditor(page)
    expect(await state()).toMatchObject({color:'#242735',brushSize:3.5})
    await button('文字').click()
    expect(await state()).toMatchObject({color:'#ad4912',brushSize:26})
    await expect(button('字号 19.5 pt')).toHaveAttribute('aria-pressed','true')
    const area = await surface.boundingBox()
    const ids = await surface.evaluate(({noteEditor:e}) => {
      const first = e.getDocument().objects[0]
      return [first.id, e.addObject({ type:'line',transform:{x:90,y:300},
        data:{color:'#242735',strokeWidth:2,dx:340,dy:0,bendX:0,bendY:0} }),
        e.addObject({type:'ellipse',transform:{x:320,y:120},data:{color:'#655ab0',width:100,height:100}})]
    })
    await button('选择').click()
    await button('自由套索').click()
    const cdp = await page.context().newCDPSession(page)
    const loop = async (x,y,w,h,twice=false) => {
      await surface.click({position:{x:68,y:100}})
      const path = [[x+w,y],[x+w,y+h],[x,y+h],[x,y]]
      await penLoop(cdp,area,[[x,y],...path,...(twice ? path : [])])
      return (await state()).selection
    }
    expect(await loop(138,196,10,10)).toEqual([ids[0]])
    await button('文字样式').click()
    await group('常用字号').getByRole('button',{name:'24',exact:true}).click()
    expect(await surface.evaluate(({noteEditor:e})=>e.getDocument().objects[0].data.fontSize)).toBe(32)
    await button('文字样式').click()
    expect(await loop(240,340,8,15)).toEqual([ids[1]])
    expect(await loop(356,165,10,10)).toEqual([])
    expect(await loop(355,209,10,15)).toEqual([ids[2]])
    expect(await loop(398,208,15,12,true)).toEqual([ids[2]])
    await button('文字').click()
    await button('字号 19.5 pt').click()
    await group('编辑预设').getByText('删除').click()
    await expect(button('字号 19.5 pt')).toHaveCount(0)
    console.log('Text presets, existing text resize, partial text/line/ellipse overlap and double-loop lasso passed.')
  } finally { await page.context().close() }
}

async function verifyPenAndLasso(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, hasTouch: true })
  try {
    page.setDefaultTimeout(5000)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const surface = page.locator('.card-surface')
    const button = name => page.getByRole('button', { name, exact: true })
    const group = name => page.getByRole('group', { name, exact: true })
    const state = () => surface.evaluate(({noteEditor:e}) => e.getSnapshot())
    const objects = () => surface.evaluate(({noteEditor:e}) => e.getDocument().objects)
    const draw = async (...points) => {
      const area = await surface.boundingBox()
      for (const [i, [x, y]] of points.entries()) {
        await page.mouse.move(area.x + x, area.y + y, { steps: i ? 10 : 1 })
        if (!i) await page.mouse.down()
      }
      await page.mouse.up()
    }
    await button('添加颜色').tap()
    await page.getByLabel('预设颜色').fill('#ad4912')
    await group('编辑预设').getByText('添加').tap()
    await button('添加粗细').click()
    await page.getByLabel('粗细数值').fill('1.24')
    await group('编辑预设').getByText('添加').click()
    await page.getByLabel('笔型').selectOption('brush')
    expect(await state()).toMatchObject({ color:'#ad4912', brushSize:1.24 * 96 / 25.4 })
    await button('粗细 1.24 mm').click()
    await page.getByLabel('粗细数值').fill('1.27')
    await group('编辑预设').getByText('完成').click()
    const cdp = await page.context().newCDPSession(page)
    const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: x ? [{ x, y, id: 1 }] : [] })
    const from = await button('#ad4912').boundingBox(), to = await button('墨黑').boundingBox()
    await touch('touchStart', from.x+12, from.y+12)
    await page.waitForTimeout(380)
    await touch('touchMove', to.x+8, to.y+12)
    await touch('touchEnd')
    await expect.poll(async () => (await state()).preferences.pen.colors[0]).toBe('#ad4912')
    await button('荧光笔').tap()
    expect(await state()).toMatchObject({ color:'#ffc83d', brushSize:5 })
    await button('画笔').tap()
    await draw([120,170],[320,170])
    await draw([120,230],[320,230])
    await draw([220,290],[480,290])
    await button('线条').click()
    await expect(page.locator('.snap-ports span')).toHaveCount(0)
    await surface.evaluate(({noteEditor:e}) => e.addObject({ type:'rectangle', transform:{x:140,y:150},
      data:{color:'#655ab0',width:80,height:70} }))
    await button('选择').click()
    await page.getByLabel('图形和线条').uncheck()
    await draw([80,130],[400,345])
    expect((await state()).selection).toHaveLength(3)
    await surface.click({position:{x:65,y:90}})
    await button('自由套索').tap()
    // A small loop across the middle of a long stroke, with both ends outside.
    const small = [[260,280],[270,280],[270,300],[260,300],[260,280]]
    const area = await surface.boundingBox()
    await draw(...small)
    expect((await state()).selection).toEqual([])
    await penLoop(cdp,area,small)
    expect((await state()).selection).toEqual([(await objects())[2].id])
    await surface.click({position:{x:65,y:90}})
    const large = [[90,130],[285,130],[285,270],[90,270],[90,130]]
    await penLoop(cdp,area,large)
    expect((await state()).selection).toEqual((await objects()).slice(0,2).map(o=>o.id))
    await group('对象属性').getByRole('button',{name:'蓝色'}).click()
    expect((await objects()).slice(0,3).map(o=>o.data.color)).toEqual(['#3078d4','#3078d4','#ad4912'])
    await button('撤销').click()
    expect((await objects()).slice(0,3).map(o=>o.data.color)).toEqual(Array(3).fill('#ad4912'))
    await page.reload()
    await waitEditor(page)
    expect(await state()).toMatchObject({color:'#ad4912', brushSize:1.27 * 96 / 25.4, preferences:{lasso:true,excluded:['shape']}})
    await button('选择').click()
    const before = (await state()).viewport
    await touch('touchStart', area.x+90, area.y+130)
    await touch('touchMove',area.x+285,area.y+130)
    await expect(surface.locator('.selection-lasso')).toHaveCount(0)
    await expect.poll(async () => (await state()).viewport.x).toBeCloseTo(before.x+195)
    for (const [x,y] of large.slice(2)) await touch('touchMove',area.x+x,area.y+y)
    await touch('touchEnd')
    expect((await state()).selection).toEqual([])
    await penLoop(cdp,area,large)
    await expect.poll(async () => (await state()).selection.length).toBe(2)
    const handleDrag = async (rotate, dx, dy) => {
      const point = await surface.evaluate(({noteEditor:e},rotate) => {
        e.app.tree.updateLayout()
        const box = e.app.editor.editBox
        const handle = rotate ? box.circle : box.resizePoints[4]
        const b = handle.getBounds('box','world')
        return { x:b.x+b.width/2, y:b.y+b.height/2 }
      },rotate)
      await touch('touchStart',area.x+point.x,area.y+point.y)
      await touch('touchMove',area.x+point.x+dx,area.y+point.y+dy)
      await touch('touchEnd')
    }
    await handleDrag(false,40,15)
    for (const o of (await objects()).slice(0,2)) expect(o.transform.scaleX).toBeGreaterThan(1.1)
    await handleDrag(true,35,0)
    for (const o of (await objects()).slice(0,2)) expect(Math.abs(o.transform.rotation)).toBeGreaterThan(1)
    await button('画笔').tap()
    for (const label of ['#ad4912','粗细 1.27 mm']) {
      await button(label).click()
      await group('编辑预设').getByText('删除').click()
      await expect(button(label)).toHaveCount(0)
    }
    expect(errors).toEqual([])
    console.log('Shared pen presets, touch sorting, filtered marquee, pen-only lasso and finger pan, batch color undo and persistence passed.')
  } finally { await page.context().close() }
}

async function verifyCardUi(browser, origin) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, acceptDownloads: true })
  try {
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const surface = page.locator('.card-surface')
    const tool = name => page.getByRole('toolbar', { name: 'Card 工具' }).getByRole('button', { name, exact: true })
    const snapshot = () => surface.evaluate(({ noteEditor: e }) => ({ document: e.getDocument(), viewport: e.getSnapshot().viewport }))
    const draw = async (x, y) => {
      const area = await surface.boundingBox()
      await page.mouse.move(area.x + x, area.y + y)
      await page.mouse.down()
      await page.mouse.move(area.x + x + 120, area.y + y + 75, { steps: 15 })
      await page.mouse.up()
    }
    await expect(tool('画笔')).toHaveAttribute('aria-pressed', 'true')
    await draw(85, 145)
    const options = page.getByRole('group', { name: '工具选项' })
    await expect(tool('插入')).toBeVisible()
    await tool('荧光笔').click()
    await expect(options.getByLabel('笔型')).toHaveCount(0)
    await options.getByRole('button', { name: '绿色' }).click()
    await tool('画笔').click()
    await expect(options.getByLabel('笔型')).toBeVisible()
    await expect(options.getByRole('button', { name: '墨黑' })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByLabel('笔迹引擎')).toHaveCount(0)
    await page.getByLabel('笔型').selectOption('ballpoint')
    await draw(85, 240)
    await tool('图形').click()
    await page.getByRole('button', { name: '矩形', exact: true }).click()
    await options.getByRole('button', { name: '描边' }).click()
    await options.getByRole('button', { name: '紫色' }).click()
    await draw(280, 140)
    expect((await snapshot()).document.objects.at(-1).data).toMatchObject({ strokeColor: '#655ab0', strokeWidth: 3.5 })
    const history = page.getByRole('group', {name:'画布历史'})
    await expect(tool('撤销')).toHaveCount(0)
    await expect(tool('重做')).toHaveCount(0)
    await history.getByRole('button', {name:'撤销'}).click()
    expect((await snapshot()).document.objects.map(o => o.data.nib)).toEqual(['fountain', 'ballpoint'])
    await history.getByRole('button', {name:'重做'}).click()
    await tool('选择').click()
    await expect(options).toHaveCount(0)
    const hover = () => surface.evaluate(({ noteEditor: e }) => e.app.editor.hoverTarget?.tag ?? null)
    await surface.hover({ position: { x: 330, y: 180 } })
    await expect.poll(hover).toBe('Rect')
    await page.mouse.wheel(0, 100)
    await expect.poll(hover).toBeNull()
    await page.mouse.wheel(0, -100)
    await expect.poll(hover).toBe('Rect')
    await surface.click({ position: { x: 330, y: 180 } })
    await expect(page.getByLabel('删除所选')).toBeVisible()
    const previousY = (await snapshot()).viewport.y
    await page.mouse.wheel(0, 80)
    await expect.poll(async () => (await snapshot()).viewport.y).toBe(previousY - 80)
    await expect(page.getByLabel('删除所选')).toBeVisible()
    await page.getByRole('button', { name: '画布设置' }).click()
    await page.getByLabel('平移模式').check()
    await expect(page.getByLabel('仅双指平移')).toBeVisible()
    await page.getByRole('button', { name: '画布设置' }).click()
    await draw(130, 180)
    await page.getByRole('button', { name: '放大画布' }).click()
    const first = await snapshot()
    expect(first.viewport.zoom).toBe(1.25)
    expect(first.document.objects.map(o => o.type)).toEqual(['ink', 'ink', 'rectangle'])
    await createCard(page)
    await expect(cardButton(page, 2)).toHaveAttribute('aria-pressed', 'true')
    const cards = (await cardState(page)).items
    await waitEditor(page, cards[1].persistenceKey)
    expect((await snapshot()).document.objects).toEqual([])
    await tool('图形').click()
    await page.getByRole('button', { name: '椭圆', exact: true }).click()
    await draw(215, 260)
    await tool('文字').click()
    await options.getByRole('button', { name: '字号 18 pt' }).click()
    await options.getByLabel('字号', { exact: true }).press('ArrowRight')
    await options.getByRole('button', { name: '完成' }).click()
    await surface.click({ position: { x: 90, y: 120 } })
    await expect(page.locator('.card-text-input')).toBeFocused()
    await page.keyboard.insertText('Cardinal 笔记')
    await page.keyboard.press('Escape')
    await surface.click({ position: { x: 130, y: 132 } })
    await expect(page.locator('.card-text-input')).toBeFocused()
    const caret = () => page.evaluate(() => getSelection().anchorOffset)
    const selection = () => page.evaluate(() => getSelection().toString())
    const offset = await caret()
    expect(offset).toBeGreaterThan(0)
    const text = page.locator('.card-text-input')
    await text.click({position:{x:1,y:13}})
    expect(await caret()).toBe(0)
    await page.keyboard.press('ArrowRight')
    expect(await caret()).toBe(1)
    await page.keyboard.press('Shift+ArrowRight')
    expect(await selection()).toBe('a')
    const bounds = await text.boundingBox()
    await page.mouse.move(bounds.x+1,bounds.y+13)
    await page.mouse.down()
    await page.mouse.move(bounds.x+60,bounds.y+13,{ steps:8 })
    await page.mouse.up()
    expect(await selection()).toMatch(/^Car/)
    await text.dblclick({position:{x:44,y:13}})
    expect((await selection()).trim()).toBe('Cardinal')
    await page.keyboard.press('Control+a')
    expect(await selection()).toBe('Cardinal 笔记')
    await page.keyboard.press('Escape')
    await tool('选择').click()
    await surface.dblclick({ position: { x: 130, y: 132 } })
    await expect(page.locator('.card-text-input')).toBeFocused()
    await page.keyboard.press('Escape')
    const second = await snapshot()
    expect(second.document.objects.at(-1).data).toMatchObject({ text: 'Cardinal 笔记', fontSize: 18.5 * 96 / 72 })
    await download(page, path.join(scratch, 'new-objects.zip'))
    await cardButton(page, 1).click()
    await waitEditor(page, cards[0].persistenceKey)
    expect(await snapshot()).toEqual(first)
    await page.reload()
    await waitEditor(page, cards[0].persistenceKey)
    expect(await snapshot()).toEqual(first)
    if (process.env.CARDINAL_SCREENSHOT) await page.screenshot({path: process.env.CARDINAL_SCREENSHOT})
    const zip = path.join(scratch, 'ink.zip')
    await download(page, zip)
    await restore(page, zip)
    expect(await snapshot()).toEqual(first)
    await cardButton(page, 2).click()
    await waitEditor(page, (await cardState(page)).items[1].persistenceKey)
    expect(await snapshot()).toEqual(second)
    await tool('橡皮擦').click()
    await options.getByRole('button', { name: '仅笔迹' }).click()
    await surface.click({ position: { x: 280, y: 293 } })
    expect((await snapshot()).document.objects).toHaveLength(2)
    await options.getByRole('button', { name: '全部对象' }).click()
    await surface.click({ position: { x: 280, y: 293 } })
    expect((await snapshot()).document.objects.map(o => o.type)).toEqual(['text'])
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put
      window.objectWrites = 0
      IDBObjectStore.prototype.put = function () {
        if (this.name === 'objects') {
          window.objectWrites++
          if (window.objectWrites === 1) throw new DOMException('Injected quota failure', 'QuotaExceededError')
        }
        return put.apply(this, arguments)
      }
    })
    await tool('画笔').click()
    const { x, y } = await surface.boundingBox()
    const cdp = await context.newCDPSession(page)
    for (const [type, dx, force] of [['mousePressed', 0, .2], ['mouseMoved', 40, .8], ['mouseReleased', 80, 0]]) {
      await cdp.send('Input.dispatchMouseEvent', { type, x: x + 210 + dx, y: y + 170, pointerType: 'pen',
        button: 'left', buttons: force ? 1 : 0, force })
    }
    await cdp.detach()
    expect((await snapshot()).document.objects.at(-1).data.pencil.some(sample => sample[2] > .7)).toBe(true)
    await expect(page.getByRole('alert')).toContainText('画布保存失败')
    await page.getByRole('button', { name: '重试', exact: true }).click()
    await expect(page.getByRole('alert')).toHaveCount(0)
    await page.getByRole('button', { name: '放大画布' }).click()
    const recovered = await snapshot()
    await download(page, path.join(scratch, 'retry.zip'))
    expect(await page.evaluate(() => window.objectWrites)).toBe(2)
    await page.reload()
    await waitEditor(page)
    expect(await snapshot()).toEqual(recovered)
    await page.setViewportSize({ width: 740, height: 680 })
    await expect.poll(() => page.locator('.card-tool-bar').evaluateAll(nodes => nodes.every(node => node.scrollWidth <= node.clientWidth))).toBe(true)
    expect(errors).toEqual([])
    console.log('Pen presets, shapes, history, independent Card documents and views passed switching, reload and ZIP restore.')
  } finally { await context.close() }
}

async function verifyPdfViewer(browser, origin) {
  const context = await browser.newContext({
    viewport: { width: 1480, height: 950 }, deviceScaleFactor: 2, hasTouch: true,
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  try {
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    await page.getByLabel('选择 PDF 文件').setInputFiles([
      { name: 'Other.pdf', mimeType: 'application/pdf', buffer: makePdf('Other', 48) },
      { name: 'Viewer.pdf', mimeType: 'application/pdf', buffer: makePdf('Sample phrase', 2, true) },
    ])
    const button = (name) => page.getByRole('button', { name, exact: true })
    const pageNumber = page.getByRole('textbox', { name: '页码' })
    const scroll = page.locator('.pdf-scroll')
    const second = scroll.locator('.page[data-page-number="2"]')
    const rendered = second.locator('.canvasWrapper canvas').first()
    async function go(number) {
      await pageNumber.fill(String(number))
      await pageNumber.press('Enter')
    }
    await expect(pageNumber).toHaveValue('1', timeout)
    const first = scroll.locator('.page[data-page-number="1"]')
    const text = first.locator('.textLayer').getByText('Sample phrase', { exact: true })
    await expect(text).toBeVisible(timeout)
    const before = await first.boundingBox()
    const x = Math.round(before.x + before.width * .62)
    const y = Math.round(before.y + before.height * .35)
    const wheelSession = await context.newCDPSession(page)
    const ctrlWheel = deltaY => wheelSession.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', modifiers: 2, x, y, deltaX: 0, deltaY,
    })
    await ctrlWheel(-100)
    await expect.poll(async () => (await first.boundingBox()).width).toBeGreaterThan(before.width * 1.1)
    const after = await first.boundingBox()
    expect(Math.abs(after.x + (x - before.x) * after.width / before.width - x)).toBeLessThan(2)
    expect(Math.abs(after.y + (y - before.y) * after.height / before.height - y)).toBeLessThan(2)
    await ctrlWheel(100)
    await expect.poll(async () => (await first.boundingBox()).width).toBeLessThan(before.width * 1.02)
    await wheelSession.detach()
    await button('适应宽度').click()
    await expect(text).toBeVisible(timeout)
    await text.evaluate(node => {
      const range = document.createRange()
      range.selectNodeContents(node)
      getSelection().removeAllRanges()
      getSelection().addRange(range)
    })
    await page.keyboard.press('Control+c')
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), timeout).toBe('Sample phrase')
    await button('查找 PDF 文字').click()
    await page.getByRole('searchbox', { name: 'PDF 搜索内容' }).fill('missing phrase')
    await expect(page.locator('.pdf-find-count')).toHaveText('无匹配', timeout)
    await page.getByRole('searchbox', { name: 'PDF 搜索内容' }).fill('Sample')
    await expect(page.locator('.pdf-find-count')).toHaveText('1 / 2', timeout)
    await expect(first.locator('.textLayer .highlight.selected')).toHaveText('Sample', timeout)
    await button('下一个匹配').click()
    await expect(page.locator('.pdf-find-count')).toHaveText('2 / 2', timeout)
    await expect(second.locator('.textLayer .highlight.selected')).toHaveText('Sample', timeout)
    await expect(pageNumber).toHaveValue('2')
    await button('上一个匹配').click()
    await expect(pageNumber).toHaveValue('1')
    await page.getByRole('searchbox').press('Escape')
    await expect(first.locator('.textLayer .highlight')).toHaveCount(0, timeout)
    await button('缩略图').click()
    const thumb = button('跳至第 2 页')
    await expect(thumb.locator('canvas')).toBeVisible(timeout)
    const thumbnail = await thumb.locator('canvas').evaluate(canvas => ({ width: canvas.width, height: canvas.height }))
    expect(thumbnail.width).toBeGreaterThan(thumbnail.height)
    await thumb.click()
    await expect(pageNumber).toHaveValue('2')
    await button('关闭侧栏').click()
    await go(1)
    await expect(pageNumber).toHaveValue('1')
    await button('大纲').click()
    await button('Second chapter').click()
    await expect(pageNumber).toHaveValue('2')
    await button('关闭侧栏').click()

    await button('顺时针旋转').click()
    await button('适应宽度').click()
    await go(2)
    await expect(rendered).toBeVisible(timeout)
    await expect.poll(() => rendered.evaluate(canvas => canvas.height > canvas.width), timeout).toBe(true)
    const originalWidth = await rendered.evaluate(canvas => canvas.width)
    await button('放大').click()
    await expect.poll(() => rendered.evaluate(canvas => canvas.width), timeout).toBeGreaterThan(originalWidth)
    await button('适应宽度').click()
    await button('适应宽度').click()
    await go(2)
    await expect(pageNumber).toHaveValue('2')
    await button('插入').click()
    await button('添加 PDF 选区').click()
    async function selectArea(from, to) {
      const bounds = await second.locator('.canvasWrapper').boundingBox()
      await page.mouse.move(bounds.x + bounds.width * from[0], bounds.y + bounds.height * from[1])
      await page.mouse.down()
      await page.mouse.move(bounds.x + bounds.width * to[0], bounds.y + bounds.height * to[1], { steps: 8 })
      await page.mouse.up()
    }
    await selectArea([.25, .25], [.55, .42])
    await page.getByRole('checkbox',{name:/保持原始尺寸/}).check()
    await expect(page.locator('.pdf-region-outline')).toBeVisible()
    await button('创建 Card').click()
    await expect(cardButton(page, 2)).toHaveAttribute('aria-pressed', 'true')
    const { items } = await cardState(page)
    const ids = await getPdfs(page)
    const regionShape = () => page.evaluate(() => document.querySelector('.card-surface')?.noteEditor?.committedDocument.objects.filter(({ type }) => type === 'pdf-region') ?? [])
    await expect.poll(async () => (await regionShape()).length, timeout).toBe(1)
    const [selected] = await regionShape()
    expect(selected.transform.scaleX).toBeCloseTo(96/72)
    expect(selected.transform.scaleY).toBeCloseTo(96/72)
    expect(selected.data).toMatchObject({ pdfId: ids['Viewer.pdf'], pageNumber: 2, rotation: 180 })
    for (const [key, value] of Object.entries({ xMin: 275.4, xMax: 459, yMin: 198, yMax: 332.64 })) {
      expect(Math.abs(selected.data[key] - value)).toBeLessThan(4)
    }
    await expect(page.getByText('跳转到 PDF 来源', { exact: true })).toBeVisible(timeout)
    await expect(marker(page)).toHaveCount(1, timeout)
    await button('插入').click()
    await button('添加 PDF 选区').click()
    await selectArea([.42, .45], [.66, .53])
    await button('插入当前 Card').click()
    await expect.poll(async () => (await regionShape()).length, timeout).toBe(2)
    expect((await regionShape())[1].transform.scaleX).toBeCloseTo(96/72)
    await expect(marker(page)).toHaveCount(2, timeout)
    expect((await cardState(page)).items.length).toBe(items.length)

    // Leave while the find controller still has work queued for the previous document.
    await button('查找 PDF 文字').click()
    await page.getByRole('searchbox', { name: 'PDF 搜索内容' }).fill('phrase')
    await selectPdf(page, 'Other')
    await expect(pageNumber).toHaveValue('1', timeout)
    await expect(page.locator('.pdf-find')).toHaveCount(0)
    await go(36)
    await expect(pageNumber).toHaveValue('36', timeout)
    await expect(scroll.locator('.page[data-page-number="36"] .canvasWrapper canvas').first()).toBeVisible(timeout)
    await scroll.hover()
    await page.mouse.wheel(0, 720)
    await expect(pageNumber).toHaveValue('37', timeout)
    expect(await scroll.locator('.canvasWrapper canvas').count()).toBeLessThan(18)
    await button('缩略图').click()
    const thumbnails = page.getByRole('complementary', { name: '页面缩略图' })
    await expect(thumbnails.getByRole('button', { name: '跳至第 37 页' })).toBeAttached()
    await thumbnails.getByRole('button', { name: '上一组页面' }).click()
    await expect(thumbnails.getByRole('button', { name: '跳至第 1 页' })).toBeVisible()
    await button('关闭侧栏').click()
    const inserted = (await regionShape()).find(({ id }) => id !== selected.id)
    await page.evaluate(id => document.querySelector('.card-surface').noteEditor.select([id]), inserted.id)
    await page.getByText('跳转到 PDF 来源', { exact: true }).click()
    await expect(pdfButton(page, 'Viewer')).toHaveAttribute('aria-pressed', 'true')
    await expect(pageNumber).toHaveValue('2', timeout)
    const highlight = page.locator('.pdf-jump-highlight')
    await expect(highlight).toBeVisible(timeout)
    const jumpBounds = await highlight.boundingBox()
    const secondBounds = await second.locator('.canvasWrapper').boundingBox()
    expect(Math.abs((jumpBounds.x - secondBounds.x) / secondBounds.width - .42)).toBeLessThan(.015)
    expect(Math.abs((jumpBounds.y - secondBounds.y) / secondBounds.height - .45)).toBeLessThan(.015)

    await button('调整选区').click()
    const outline = page.locator('.pdf-region-outline')
    await expect(outline.locator('i')).toHaveCount(8)
    // Opening the crop tools resizes the viewer. Wait across its deferred
    // page-width update before aiming at the corner in screen coordinates.
    let oldBox
    await expect.poll(async () => {
      const current = await outline.boundingBox()
      const stable = current && oldBox && ['x','y','width','height'].every(k => current[k] === oldBox[k])
      oldBox = current
      return !!stable
    }, { ...timeout, intervals:[160] }).toBe(true)
    await page.mouse.move(oldBox.x, oldBox.y)
    await page.mouse.down()
    await page.mouse.move(oldBox.x - 26, oldBox.y - 20, { steps: 4 })
    await page.mouse.up()
    await button('确认修改').click()
    const changed = (await regionShape()).find(o => o.id === inserted.id)
    expect(changed.data.xMax).toBeGreaterThan(inserted.data.xMax)
    expect(changed.data.yMin).toBeLessThan(inserted.data.yMin)
    expect(changed.original).toEqual(inserted.original)
    expect(changed.transform.x + (changed.data.xMax - inserted.data.xMax) * inserted.transform.scaleX).toBeCloseTo(inserted.transform.x)
    expect(changed.transform.y + (inserted.data.yMin - changed.data.yMin) * inserted.transform.scaleY).toBeCloseTo(inserted.transform.y)
    await button('撤销').click()
    expect(await regionShape()).toContainEqual(inserted)
    await button('重做').click()
    expect(await regionShape()).toContainEqual(changed)
    await button('调整选区').click()
    await expect(outline).toBeVisible()
    await button('取消选区').click()
    expect(await regionShape()).toContainEqual(changed)

    const reading = async (name) => (await sessionsOf(page)).items.find(item => item.name === name).reading[ids['Viewer.pdf']]
    await expect.poll(async () => (await reading('General'))?.rotation, timeout).toBe(90)
    await expect.poll(async () => (await reading('General'))?.scale, timeout).toBe('page-width')
    await editWorkspace(page, '新建工作区', 'Viewer review')
    await selectPdf(page, 'Viewer')
    await expect(pageNumber).toHaveValue('1', timeout)
    await expect.poll(async () => (await reading('Viewer review'))?.page, timeout).toBe(1)
    expect((await reading('Viewer review')).rotation).toBeUndefined()
    const menu = await manage(page)
    await menu.getByRole('button', { name: 'General', exact: true }).click()
    await expect(pageNumber).toHaveValue('2', timeout)
    await page.reload()
    await expect(pageNumber).toHaveValue('2', timeout)
    await expect.poll(() => rendered.evaluate(canvas => canvas.height > canvas.width), timeout).toBe(true)
    await expect(marker(page)).toHaveCount(2, timeout)
    await expect.poll(async () => (await regionShape()).map(({ data }) => data), timeout).toContainEqual(selected.data)

    const backup = path.join(scratch, 'pdf-viewer.zip')
    await download(page, backup)
    const restoredContext = await browser.newContext({ viewport: { width: 1480, height: 950 } })
    try {
      const restored = await restoredContext.newPage()
      await restored.goto(origin)
      await restore(restored, backup)
      await expect(restored.getByRole('textbox', { name: '页码' })).toHaveValue('2', timeout)
      await expect(marker(restored)).toHaveCount(2, timeout)
      const restoredView = (await sessionsOf(restored)).items.find(item => item.name === 'General').reading[ids['Viewer.pdf']]
      expect(restoredView).toMatchObject({ page: 2, rotation: 90, scale: 'page-width' })
    } finally {
      await restoredContext.close()
    }

    await page.setViewportSize({ width: 390, height: 740 })
    await button('缩略图').tap()
    const pane = await page.locator('#document-left').boundingBox()
    const sidebar = await page.getByRole('complementary', { name: '页面缩略图' }).boundingBox()
    expect(sidebar.x + sidebar.width).toBeLessThanOrEqual(pane.x + pane.width)
    await button('关闭侧栏').tap()
    expect(errors).toEqual([])
    console.log('PDFViewer passed text copy, search, thumbnails, outline, high-DPI zoom, bounded rendering with 48 pages, rotated selection, both Card actions, source jump, independent sessions, ZIP restore and touch.')
  } finally {
    await context.close()
  }
}

async function verifyTextAndLinkHandles(browser, origin) {
  const page = await browser.newPage({ viewport: { width:1480, height:950 }, hasTouch:true })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  try {
    page.setDefaultTimeout(5000)
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const surface = page.locator('.card-surface')
    const box = await surface.boundingBox()
    const button = name => page.getByRole('button', { name, exact:true })
    const ids = await surface.evaluate(({noteEditor:e}) => {
      e.setViewport({x:40,y:60,zoom:1})
      e.setSnapping({connected:true})
      const data = {text:'文本测试 hello world',fontSize:24,color:'#5747ad'}
      return [
        e.addObject({type:'text',transform:{x:110,y:130},data}),
        e.addObject({type:'link',transform:{x:110,y:325},data:{...data, link:{kind:'card',cardId:crypto.randomUUID()}}}),
        e.addObject({type:'rectangle',transform:{x:390,y:470},data:{width:125,height:80,color:'#773333'}}),
      ]
    })
    const objects = () => surface.evaluate(({noteEditor:e}) => e.committedDocument.objects)
    const bounds = i => surface.evaluate(({noteEditor:e}, id) => e.textBounds(id), ids[i])
    const select = i => surface.evaluate(({noteEditor:e}, id) => e.select([id]), ids[i])
    const drag = async (x,y,dx,dy) => {
      await page.mouse.move(x,y)
      await page.mouse.down()
      await page.mouse.move(x+dx,y+dy,{steps:8})
      await page.mouse.up()
    }
    await button('选择').click()
    await drag(box.x+220,box.y+401,283,228)
    expect((await objects())[1].transform).toMatchObject({x:390,y:550})
    await button('撤销').click()
    await button('线条').click()
    await expect(surface.locator('.snap-ports span')).toHaveCount(27)
    const initial = await bounds(1)
    await drag(box.x+151+initial.width,box.y+386,100,-80)
    expect((await objects())[3].data.startLink).toEqual({id:ids[1],key:'vertex1'})
    for (const i of [0,1]) {
      await select(i)
      const before = await bounds(i)
      const right = await button('文本框右边缘').boundingBox()
      await drag(right.x+right.width/2,right.y+right.height/2,-110,0)
      const wrap = await bounds(i)
      expect(wrap.height).toBeGreaterThan(before.height)
      expect(wrap.width).toBeCloseTo(before.width-110,0)
      expect((await objects())[i].data.fontSize).toBe(24)
      const left = await button('文本框左边缘').boundingBox()
      await drag(left.x+left.width/2,left.y+left.height/2,-30,0)
      const narrower = (await objects())[i]
      expect(narrower.transform.x).toBeCloseTo(80,0)
      expect(narrower.data.fontSize).toBe(24)
      const corner = await surface.evaluate(({noteEditor:e}) => {
        const r = e.app.editor.editBox.resizePoints[4].getBounds('box','world')
        return [r.x+r.width/2,r.y+r.height/2]
      })
      await drag(box.x+corner[0],box.y+corner[1],80,45)
      const resized = (await objects())[i]
      expect(resized.data.fontSize).toBeGreaterThan(30)
      expect(resized.data.width / narrower.data.width).toBeCloseTo(resized.data.fontSize / 24,4)
      expect(resized.transform).toMatchObject({scaleX:1,scaleY:1})
      if (i === 1) expect((await objects())[3].transform.x).toBeCloseTo(resized.transform.x+(await bounds(i)).width)
    }
    await page.mouse.dblclick(box.x+215,box.y+410)
    const field = page.locator('.card-text-input')
    await expect(field).toBeFocused()
    await expect(page.getByRole('alert')).toHaveCount(0)
    await field.fill('')
    await field.press('Escape')
    const empty = (await objects())[1]
    expect(empty.data.text).toBe('')
    const size = empty.data.fontSize*1.4
    expect((await bounds(1)).height).toBeCloseTo(size)
    expect((await bounds(1)).width).toBeCloseTo(size)
    const cdp = await page.context().newCDPSession(page)
    await surface.evaluate(({noteEditor:e}) => e.setSnapping({enabled:false}))
    const center = { x:box.x+120+size/2, y:box.y+385+size/2 }
    await cdp.send('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[center]})
    await cdp.send('Input.dispatchTouchEvent', {type:'touchMove',touchPoints:[{...center,x:center.x+80}]})
    await cdp.send('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]})
    await expect(button('编辑链接')).toBeVisible()
    await expect(page.getByRole('alert')).toHaveCount(0)
    expect((await objects())[1].transform.x).toBeCloseTo(empty.transform.x+80,0)
    // Ensure the pre-move record cannot satisfy the subsequent undo check.
    await waitForObjectSave(page,empty.id)
    await button('撤销').click()
    await page.touchscreen.tap(center.x,center.y)
    await expect(page.getByRole('alert')).toContainText('链接的 Card 已被删除')
    expect((await objects())[1]).toEqual(empty)
    await waitForObjectSave(page,empty.id)
    await page.reload()
    await waitEditor(page)
    expect((await objects())[1]).toEqual(empty)
    await surface.evaluate(({noteEditor:e}, obj) => {
      e.updateObject(obj.id, {data:{...obj.data,fontSize:17}})
      e.select([obj.id])
    }, empty)
    const small = { x:box.x+132,y:box.y+397 }
    await cdp.send('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[small]})
    await cdp.send('Input.dispatchTouchEvent', {type:'touchMove',touchPoints:[{...small,y:small.y+45}]})
    await cdp.send('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]})
    const moved = (await objects())[1]
    expect(moved.data.fontSize).toBe(17)
    expect(moved.transform.y).toBeCloseTo(empty.transform.y+45,0)
    expect(errors).toEqual([])
    console.log('Text and Link wrap, corner scaling, snapping, connected lines and empty arrow activation passed.')
  } finally { await page.context().close() }
}

async function verifyLinksAndPinch(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 1480, height: 950 }, hasTouch: true })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  try {
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const button = name => page.getByRole('button', { name, exact: true })
    const dock = page.getByRole('toolbar', { name: 'Card 工具' })
    const add = dock.getByRole('button', { name: '插入链接' })
    const surface = page.locator('.card-surface')
    const objects = () => surface.evaluate(({ noteEditor: e }) => e.committedDocument.objects)
    const first = (await cardState(page)).items[0]
    const view = { x: -145, y: -70, zoom: 1.6 }
    await surface.evaluate(({noteEditor: e}, v) => e.setViewport(v), view)
    await createCard(page)
    await expect(cardButton(page, 2)).toHaveAttribute('aria-pressed', 'true')
    const second = (await cardState(page)).items.find(c => c.id !== first.id)
    await waitEditor(page, second.persistenceKey)
    await menuButton(page, 'right').click()
    await expect(picker(page).getByText('关联资源')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(picker(page)).toHaveCount(0)

    await add.click()
    await page.getByLabel('链接到 Card').selectOption(first.id)
    const field = page.locator('.card-text-input')
    await button('编辑文字').click()
    await field.fill('参阅第一张')
    await field.press('Escape')
    await expect.poll(async () => (await objects())[0]?.data.text).toBe('参阅第一张')

    const arrow = await surface.evaluate(({noteEditor:e}) => {
      const {x,y,zoom} = e.getSnapshot().viewport
      const t = e.committedDocument.objects[0].transform
      return { x:x+(t.x+12)*zoom, y:y+(t.y+12)*zoom }
    })
    await surface.click({ position: arrow })
    await waitEditor(page, first.persistenceKey)
    expect(await surface.evaluate(({noteEditor:e}) => e.getSnapshot().viewport)).toEqual(view)

    await cardButton(page, 2).click()
    await waitEditor(page, second.persistenceKey)
    expect((await objects())[0].data.link.cardId).toBe(first.id)
    const select = id => surface.evaluate(({noteEditor:e}, id) => e.select([id]), id)
    const rect = await surface.evaluate(({noteEditor:e}) => e.addObject({ type:'rectangle',
      transform:{x:105,y:100}, data:{width:125,height:80,color:'#773333'} }))
    await select(rect)
    await expect(button('添加链接')).toHaveCount(0)
    await expect(button('编辑链接')).toHaveCount(0)
    await button('删除所选').click()
    await add.click()
    await page.getByLabel('链接到 Card').selectOption(first.id)
    const secondLink = (await objects())[1].id
    await select((await objects())[0].id)
    await button('删除所选').click()

    await select(secondLink)
    await button('删除所选').click()
    expect(await objects()).toHaveLength(0)

    await button('撤销').click()
    expect((await objects())[0].data.link.cardId).toBe(first.id)

    await page.getByLabel('选择 PDF 文件').setInputFiles([
      { name: 'Sample.pdf', mimeType: 'application/pdf', buffer: makePdf('Sample', 4) },
    ])
    const scroll = page.locator('.pdf-scroll')
    const wrapper = scroll.locator('.page[data-page-number="1"] .canvasWrapper')
    await expect(wrapper.locator('canvas').first()).toBeVisible(timeout)
    await add.click()
    await button('链接到 PDF 位置').click()
    await expect(page.getByText('点选 PDF 上的位置')).toBeVisible()
    const bounds = await wrapper.boundingBox()
    const hint = page.getByText('点选 PDF 上的位置')
    const outline = page.locator('.pdf-region-outline')
    await page.mouse.move(bounds.x + 130, bounds.y + 150)
    await page.mouse.down()
    await page.mouse.move(bounds.x + 190, bounds.y + 180, { steps:4 })
    await expect(outline).toHaveCount(0)
    await page.mouse.up()
    await expect(hint).toBeVisible()
    expect(await objects()).toHaveLength(1)

    // A click near the page edge must not be shifted by clipping a tiny crop.
    await page.mouse.click(bounds.x + 1, bounds.y + 150)
    await expect(hint).toBeHidden()
    const original = (await objects())[1]
    expect(original.data.link.x).toBeLessThan(2)
    await button('编辑链接').click()
    await button('链接到 PDF 位置').click()
    await page.touchscreen.tap(bounds.x + bounds.width * .42, bounds.y + 265)
    await expect(hint).toBeHidden()
    await expect(outline).toHaveCount(0)
    expect(await objects()).toHaveLength(2)
    await expect(marker(page)).toHaveCount(0)
    const point = (await objects())[1]
    expect(point.id).toBe(original.id)
    expect(point.data.link.kind).toBe('position')
    expect(Math.abs(point.data.link.x - 612*.42)).toBeLessThan(2)
    expect(point.data.text).toContain('Sample')

    await button('插入').click()
    await button('添加 PDF 选区').click()
    await page.mouse.move(bounds.x + bounds.width*.36, bounds.y + 240)
    await page.mouse.down()
    await page.mouse.move(bounds.x + bounds.width*.48, bounds.y + 290, { steps:4 })
    await page.mouse.up()
    await button('插入当前 Card').click()
    await expect(marker(page)).toHaveCount(1)
    await select(point.id)
    const drift = await marker(page).evaluate(mark => {
      const area = mark.closest('.pdf-scroll')
      const top = mark.getBoundingClientRect().top
      const before = area.scrollTop
      area.scrollTop += 185
      const moved = area.scrollTop - before
      const error = mark.getBoundingClientRect().top - top + moved
      area.scrollTop = before
      return { moved, error }
    })
    expect(drift.moved).toBeGreaterThan(100)
    expect(Math.abs(drift.error)).toBeLessThan(1)
    const zoom = () => page.locator('.zoom-value').evaluate(el => parseInt(el.textContent))
    const initial = await zoom()
    const cdp = await page.context().newCDPSession(page)
    const mid = await marker(page).evaluate(m => {
      const r = m.getBoundingClientRect()
      return { x: r.left + r.width/2, y: r.top + r.height/2 }
    })
    const touch = (type, gap) => cdp.send('Input.dispatchTouchEvent', {
      type, touchPoints: gap ? [-1,1].map((sign,id) => ({ id, x:mid.x + gap*sign, y:mid.y })) : [],
    })
    await button('编辑链接').click()
    await button('链接到 PDF 位置').click()
    await touch('touchStart', 60)
    await touch('touchMove', 80)
    await touch('touchMove', 105)
    await touch('touchEnd')
    await expect.poll(zoom, timeout).toBeGreaterThan(initial * 1.6)
    await expect(hint).toBeVisible()
    await expect(outline).toHaveCount(0)
    await button('取消链接').click()
    expect((await objects())[1]).toEqual(point)
    const after = await marker(page).boundingBox()
    expect(Math.abs(after.y + after.height/2 - mid.y)).toBeLessThan(10)
    expect(Math.abs(after.x + after.width/2 - mid.x)).toBeLessThan(10)
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight })
    await button('打开链接').click()
    await expect(page.locator('.pdf-jump-highlight')).toBeInViewport(timeout)
    await expect(marker(page)).toBeInViewport(timeout)
    await button('插入').click()
    await button('添加 PDF 选区').click()
    await touch('touchStart', 90)
    await touch('touchMove', 60)
    await touch('touchEnd')
    await expect.poll(zoom, timeout).toBeLessThan(initial * 1.35)
    await expect(page.locator('.pdf-region-outline')).toHaveCount(0)
    await button('取消选区').click()
    const go = async number => {
      const field = page.getByRole('textbox', { name: '页码' })
      await field.fill(String(number))
      await field.press('Enter')
      await expect(field).toHaveValue(String(number))
    }
    await select(secondLink)
    await button('编辑链接').click()
    await button('链接到 PDF 页面').click()
    await go(3)
    await button('链接第 3 页').click()
    expect((await objects())[0].data.link).toMatchObject({kind:'page',pageNumber:3})
    await go(1)
    await button('打开链接').click()
    await expect(page.getByRole('textbox', { name:'页码' })).toHaveValue('3')

    await add.click()
    await page.getByLabel('链接到 Card').selectOption(first.id)
    const zip = path.join(scratch, 'links.zip')
    await download(page, zip)
    await page.reload()
    await waitEditor(page, second.persistenceKey)
    const saved = await objects()
    expect(saved).toHaveLength(4)
    const restored = await browser.newPage()
    try {
      await restored.goto(origin)
      await restore(restored, zip)
      await waitEditor(restored)
      expect(await restored.locator('.card-surface').evaluate(({noteEditor:e}) => e.committedDocument.objects)).toEqual(saved)
      expect(saved[3].data.link.cardId).toBe(first.id)
      await restored.locator('.card-surface').evaluate(({noteEditor:e}, id) => e.removeObjects([id]), saved[3].id)
      await expect(marker(restored)).toHaveCount(1, timeout)

    } finally { await restored.close() }
    expect(errors).toEqual([])
    console.log('Card links, PDF point links, scroll alignment, anchored pinch and ZIP restore passed.')
  } finally { await page.context().close() }
}

async function verifyProductionInk(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 1024, height: 768 } })
  try {
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const surface = page.locator('.card-surface')
    await page.getByRole('button', {name:'画笔', exact:true}).click()
    const box = await surface.boundingBox()
    await page.mouse.move(box.x+80,box.y+120)
    await page.mouse.down()
    for (let i=1;i<=55;i++) await page.mouse.move(box.x+80+i*4,box.y+120+Math.sin(i/5)*32)
    // The fountain preview must settle behind the tip before pointerup.
    await expect.poll(() => surface.evaluate(host => ['ink-preview','ink-tip'].map(name => {
      const canvas = host.querySelector('[data-'+name+']')
      if (!canvas || canvas.hidden) return false
      return canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data.some(value => value > 0)
    }))).toEqual([true,true])
    // Compare settled coverage only, outside the live tip and release cap.
    await surface.evaluate(async host => {
      await new Promise(requestAnimationFrame)
      const c = host.querySelector('[data-ink-preview]')
      window.previewAlpha = c.getContext('2d').getImageData(65,70,165,100).data
    })
    await page.mouse.up()
    await expect(surface.locator('[data-ink-tip]')).toBeHidden()
    const previewError = await surface.evaluate(({noteEditor:e}) => {
      const after = e.app.tree.canvas.view.getContext('2d').getImageData(65,70,165,100).data
      let coverage = 0, difference = 0
      for (let i=3;i<after.length;i+=4) {
        coverage += after[i]
        difference += Math.abs(after[i]-window.previewAlpha[i])
      }
      delete window.previewAlpha
      return difference / coverage
    })
    console.log('Live-to-committed fountain alpha difference', previewError)
    expect(previewError).toBeLessThan(.12)
    await expect(page.getByRole('button',{name:'笔迹实验'})).toHaveCount(0)
    const capture = () => surface.evaluate(({noteEditor:e}) => ({
      doc:e.getDocument(), revision:e.getSnapshot().revision,
    }))
    const base = await capture()
    expect(base.doc.objects[0].data.algorithm).toBe('goodnotes-ink-1.2')
    const zoomCheck = await surface.evaluate(async ({noteEditor:e}) => {
      const doc = e.getDocument()
      const frame = () => new Promise(requestAnimationFrame)
      const {x,y} = doc.objects[0].transform
      let resolves = 0
      const resolve = e.tiles.resolve.bind(e.tiles)
      e.tiles.resolve = (...args) => { resolves++; return resolve(...args) }
      e.content.forceRender()
      await frame(); await frame(); await frame()
      resolves = 0
      for (const zoom of [1.25,1.1,0.8,0.6,0.5]) {
        e.setViewport({zoom,x:90-x*zoom,y:120-y*zoom})
        await frame()
      }
      const during = resolves
      const waitStable = async () => {
        for(let i=0;i<120 && (e.tiles.settling!==undefined || e.tiles.refining);i++) await frame()
        if (e.tiles.refining) throw Error('Refinement did not converge')
      }
      await waitStable()
      await frame(); await frame()
      const settled = resolves
      const view = e.app.tree.canvas.view
      const sample = () => view.getContext('2d').getImageData(0,0,view.width,view.height).data
      const a = sample()
      const levels=new Set([...e.tiles.cache.values()].map(t=>t.level.scale)).size
      const before=resolves
      for(const zoom of [1,0.5]){
        e.setViewport({zoom,x:90-x*zoom,y:120-y*zoom})
        await waitStable()
        await frame()
      }
      const repeat=resolves-before
      const again=sample()
      // Canvas readback can round RGB differently for low-alpha pixels.
      // Require identical coverage and at most one premultiplied RGB step.
      if (!a.every((v,i)=>i%4===3 ? v===again[i] : Math.abs(v-again[i])*a[i|3]<=255))
        throw Error('Zoom round trip changed ink')
      const scratchWidth=e.tiles.scratch.view.width
      const tileWidth=e.tiles.cache.values().next().value.surface.view.width
      const editing=e.tiles.editing
      e.tiles.editing=()=>true
      e.content.forceRender()
      await frame(); await frame(); await frame()
      const b = sample()
      e.tiles.editing=editing
      let area=0, ref=0, delta=0
      for(let i=3;i<a.length;i+=4) {area+=a[i];ref+=b[i];delta+=Math.abs(a[i]-b[i])}
      return {during,settled,levels,repeat,area,ref,delta,scale:scratchWidth/tileWidth}
    })
    expect(zoomCheck.during).toBeLessThanOrEqual(6)
    expect(zoomCheck.levels).toBeGreaterThan(1)
    expect(zoomCheck.repeat).toBe(0)
    expect(zoomCheck.settled).toBeGreaterThan(0)
    expect(zoomCheck.area).toBeGreaterThan(0)
    expect(zoomCheck.delta).toBeGreaterThan(0)
    expect(zoomCheck.delta/zoomCheck.ref).toBeLessThan(0.65)
    console.log('4x zoom check',zoomCheck)
    expect(zoomCheck.scale).toBe(4)
    expect(await capture()).toEqual(base)
    await surface.evaluate(({noteEditor:e}) => {
      const first=e.content.children[0]
      const draw=first.__draw
      e.content.forceRender()
      first.__draw=function(...args){window.oldInkDraws++;return draw.apply(this,args)}
      window.oldInkDraws=0
    })
    await page.mouse.move(box.x+120,box.y+145)
    await page.mouse.down()
    await page.mouse.move(box.x+210,box.y+155,{steps:10})
    await expect(surface.locator('[data-ink-preview]')).toBeVisible()
    await page.mouse.up()
    await expect(surface.locator('[data-ink-preview]')).toBeHidden()
    expect(await page.evaluate(()=>window.oldInkDraws)).toBe(0)
    expect((await capture()).doc.objects).toHaveLength(2)
    await page.mouse.move(box.x+155,box.y+185)
    await surface.evaluate(({noteEditor:e}) => {
      const resolve=e.tiles.resolve.bind(e.tiles)
      window.upgradesDuringWriting=0
      e.tiles.resolve=(...args)=>{
        if(e.tiles.writing) window.upgradesDuringWriting++
        return resolve(...args)
      }
      e.setViewport({zoom:1.75,x:0,y:0})
    })
    await page.mouse.down()
    await page.mouse.move(box.x+235,box.y+215,{steps:15})
    await expect(surface.locator('[data-ink-preview]')).toBeVisible()
    expect(await surface.evaluate(({noteEditor:e})=>e.tiles.writing)).toBe(true)
    await page.mouse.up()
    await page.waitForFunction(()=>!document.querySelector('.card-surface').noteEditor.tiles.refining)
    expect(await page.evaluate(()=>window.upgradesDuringWriting)).toBe(0)
    expect((await capture()).doc.objects).toHaveLength(3)
    if(process.env.INK_ZOOM_CAPTURE) await surface.screenshot({path:process.env.INK_ZOOM_CAPTURE})
  } finally { await page.context().close() }
}

async function verifyInkZoom(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, hasTouch: true, deviceScaleFactor: 2 })
  try {
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const surface = page.locator('.card-surface')
    const bounds = await surface.boundingBox()
    await page.getByRole('button', { name: '画笔', exact: true }).click()
    // Two strokes recorded at different scales, one grid interval apart.
    for (const zoom of [1, 2]) {
      await surface.evaluate(({ noteEditor: e }, zoom) => {
        e.setViewport({ x: 240 - 120 * zoom, y: 240 - 120 * zoom, zoom })
      }, zoom)
      const y = bounds.y + (zoom === 1 ? 240 : 288)
      await page.mouse.move(bounds.x + 240 - 40 * zoom, y)
      await page.mouse.down()
      await page.mouse.move(bounds.x + 240 + 40 * zoom, y, { steps: 20 })
      await page.mouse.up()
    }
    const samples = await surface.evaluate(async host => {
      const e = host.noteEditor
      const doc = e.getDocument()
      const [first, second] = doc.objects
      // Exercise the tiled path as well as native rendering.
      for (let i = 0; i < 16; i++) doc.objects.push({ ...first, id: 'extra'+i,
        transform: { ...first.transform, y: 500 + i * 5 } })
      e.importDocument(doc)
      e.setViewport({ x: 120, y: 120, zoom: 1 })
      const frame = () => new Promise(requestAnimationFrame)
      const rect = host.getBoundingClientRect()
      const pinch = (type, scale) => {
        const touches = scale ? [-1, 1].map((sign, identifier) => ({
          identifier, clientX: rect.left + 240 + sign * 24 * scale, clientY: rect.top + 240,
        })) : []
        host.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { touches, changedTouches: touches }))
      }
      const center = (canvas, x, y) => {
        const ratio = canvas.width / host.clientWidth
        const top = Math.round(y * ratio) - 36
        const pixels = canvas.getContext('2d').getImageData(Math.floor(x * ratio), top, 1, 72).data
        let weight = 0, sum = 0
        for (let i = 0; i < 72; i++) {
          const a = pixels[4*i+3]
          sum += (top + i + .5) * a
          weight += a
        }
        return sum / weight / ratio
      }
      const errors = []
      for (const background of ['grid', 'lines', 'dots']) {
        // These reference strokes were drawn 24 document pixels (6.35 mm) apart.
        e.setPaperSize({ ...doc.paper, background, spacingMm: { [background]: 6.35 } })
        await frame()
        await frame()
        pinch('touchstart', 1)
        for (const zoom of [1.357, 2.71, 5.131, 7.99, 8, 3.125, 1]) {
          pinch('touchmove', zoom)
          await frame()
          await frame()
          const ink = e.app.tree.canvas.view
          const pattern = host.parentElement.querySelector('.card-pattern')
          const offset = (background === 'dots' ? 12 : 0) * zoom
          const a = center(ink, 240, 240)
          const b = center(ink, 240, 240 + 24 * zoom)
          const line = center(pattern, 240 + (offset || 8), 240 + offset)
          errors.push(Math.abs(a - 240), Math.abs(b - a - 24 * zoom), Math.abs(line - 240 - offset))
          const actual = e.getSnapshot().viewport.zoom
          if (Math.abs(actual - zoom) > 1e-6) throw Error('Pinch missed target zoom')
          if (e.tiles.settling === undefined && e.tiles.resolution !== e.app.tree.canvas.pixelRatio * actual) throw Error('Stale tile scale')
        }
        pinch('touchend', 0)
        for(let i=0;i<120 && e.tiles.refining;i++) await frame()
        await frame()
        if (e.tiles.resolution !== e.app.tree.canvas.pixelRatio * e.getSnapshot().viewport.zoom) throw Error('Stale final tile scale')
      }
      return { recorded: [first.data.zoom, second.data.zoom], maxError: Math.max(...errors) }
    })
    expect(samples.recorded).toEqual([1, 2])
    expect(samples.maxError).toBeLessThan(.6)
    console.log('Ink and paper pinch zoom passed', samples)
  } finally { await page.context().close() }
}

async function verifyMixedInk(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 1480, height: 950 } })
  try {
    await page.goto(origin)
    await openGeneral(page)
    await waitEditor(page)
    const surface = page.locator('.card-surface')
    const bounds = await surface.boundingBox()
    for (const name of ['画笔', '荧光笔']) {
      await page.getByRole('button', { name, exact: true }).click()
      await page.mouse.move(bounds.x + 140, bounds.y + 80)
      await page.mouse.down()
      for (let i=1; i<=38; i++) await page.mouse.move(bounds.x + 140 + i*2, bounds.y + 80 + Math.sin(i/4)*9)
      await page.mouse.up()
    }
    // Panning a stroke beyond either axis must only crop it. A drawImage
    // source outside its backing store can stretch the visible part on iPad.
    const clipped = await surface.evaluate(async ({ noteEditor: e }) => {
      const { transform } = e.getDocument().objects[0]
      const canvas = e.app.tree.canvas.view
      const context = canvas.getContext('2d')
      const { width, height } = canvas
      const draw = CanvasRenderingContext2D.prototype.drawImage
      let outOfBounds = 0, differences = 0, visible = 0
      CanvasRenderingContext2D.prototype.drawImage = function (src, ...args) {
        const [x, y, w, h] = args
        if (src instanceof HTMLCanvasElement && args.length === 8 &&
            (x < 0 || y < 0 || x + w > src.width || y + h > src.height)) outOfBounds++
        return draw.call(this, src, ...args)
      }
      try {
        const frame = () => new Promise(requestAnimationFrame)
        const render = async (x, y) => {
          const zoom = 3.125
          e.setViewport({ zoom, x: x - transform.x * zoom, y: y - transform.y * zoom })
          for(let i=0;i<120 && (e.tiles.settling!==undefined || e.tiles.refining);i++) await frame()
          await frame()
          await frame()
          return context.getImageData(0, 0, width, height).data
        }
        const full = await render(100, 150)
        for (const [x, y] of [[-110, 150], [width-110, 150], [100, 1], [100, height-1], [width-110, height-1]]) {
          const crop = await render(x, y)
          for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
            const u = i - x + 100, v = j - y + 150
            if (u < 0 || u >= width || v < 0 || v >= height) continue
            const alpha = full[4*(v*width+u)+3]
            if (alpha) visible++
            if (Math.abs(alpha - crop[4*(j*width+i)+3]) > 12) differences++
          }
        }
      } finally { CanvasRenderingContext2D.prototype.drawImage = draw }
      return { outOfBounds, differences, visible }
    })
    expect(clipped.outOfBounds).toBe(0)
    expect(clipped.visible).toBeGreaterThan(1000)
    expect(clipped.differences).toBeLessThan(clipped.visible * .01)
    const result = await surface.evaluate(async ({ noteEditor: e }) => {
      const doc = e.getDocument()
      const [pen, marker] = doc.objects
      doc.objects = Array.from({ length: 800 }, (_, i) => {
        const sample = i%4 ? pen : marker
        return { ...sample, id: 's'+i, transform: { ...sample.transform, x: 15 + i*83%480, y: 45 + i*137%540 } }
      })
      const tick = () => new Promise(requestAnimationFrame)
      const paint = async () => { e.content.forceRender(); await tick(); await tick(); await tick() }
      // Read both frames through the same CPU canvas. Repeated readback
      // on the live canvas can change its rendering backend mid-comparison.
      const canvas = e.app.tree.canvas.view
      const snapshot = document.createElement('canvas')
      snapshot.width = canvas.width
      snapshot.height = canvas.height
      const reader = snapshot.getContext('2d', { willReadFrequently: true })
      reader.globalCompositeOperation = 'copy'
      const pixels = () => {
        reader.drawImage(canvas,0,0)
        return reader.getImageData(0,0,canvas.width,canvas.height).data
      }
      e.importDocument(doc)
      e.setViewport({ x:20, y:10, zoom:1 })
      await paint()
      for(let i=0;i<120 && (e.tiles.settling!==undefined || e.tiles.refining);i++) await tick()
      if (e.tiles.settling!==undefined || e.tiles.refining) throw Error('Mixed page did not converge')
      await paint()
      const quality = pixels()
      for (const tile of e.tiles.cache.values()) tile.versions=[]
      await paint()
      const rebuilt = pixels()
      if (!quality.every((v,i)=>v===rebuilt[i])) throw Error('4x tile rebuild changed pixels')
      // Compare native blending at matching sample densities.
      const isFountain = e.tiles.isFountain
      e.tiles.isFountain = () => false
      for (const tile of e.tiles.cache.values()) tile.versions=[]
      await paint()
      const cached = pixels()
      const editing = e.tiles.editing
      e.tiles.editing = () => true
      await paint()
      const native = pixels()
      e.tiles.editing = editing
      let differences = 0, visible = 0
      for (let i=0; i<native.length; i+=4) {
        if (native[i+3]) visible++
        for (let c=0; c<4; c++) {
          const alpha = c === 3
          const a = cached[i+c] * (alpha ? 1 : cached[i+3]/255)
          const b = native[i+c] * (alpha ? 1 : native[i+3]/255)
          if (Math.abs(a-b) > 5) { differences++; break }
        }
      }
      e.tiles.isFountain = isFountain
      for (const tile of e.tiles.cache.values()) tile.versions=[]
      // A warmed tile should not replay every highlighter during a pan.
      let draws = 0
      for (const node of e.content.children) {
        const draw = node.__draw
        node.__draw = function (...args) { draws++; return draw.apply(this, args) }
      }
      await paint()
      draws = 0
      e.setViewport({ x:24, y:12, zoom:1 })
      await paint()
      const panDraws = draws
      // Reuse a warm level, then cross several levels with a dense page.
      // Count actual fine-tile builds (a tile may contain many pen runs).
      const getTile = e.tiles.getTile.bind(e.tiles)
      let builds=0, reused=0, maxBuilds=0, peak=0
      e.tiles.getTile = (key,batch,grid,preview) => {
        if (e.tiles.ready(key,batch)) reused++
        else if (!preview) builds++
        const tile=getTile(key,batch,grid,preview)
        peak=Math.max(peak,e.tiles.cache.size)
        return tile
      }
      for (const zoom of [1.05,1.1,1.35,1.6,2,2.4,1.85,1.31,1.17]) {
        builds=0
        e.setViewport({zoom,x:240-216*zoom,y:230-218*zoom},undefined,{x:240,y:230})
        await tick()
        maxBuilds=Math.max(maxBuilds,builds)
        const data = pixels()
        if (!data.some((v,i)=>i%4===3 && v>0)) throw Error('Blank zoom frame')
      }
      for(let i=0;i<120 && (e.tiles.settling!==undefined || e.tiles.refining);i++) await tick()
      if (e.tiles.settling!==undefined || e.tiles.refining || e.tiles.resolution!==1.17) throw Error('Dense zoom stuck on preview')
      return { visible, differences, draws:panDraws, reused, maxBuilds, peak }
    })
    expect(result.visible).toBeGreaterThan(10000)
    expect(result.differences).toBeLessThan(result.visible * .001)
    expect(result.draws).toBeLessThan(10)
    expect(result.reused).toBeGreaterThan(0)
    expect(result.maxBuilds).toBeLessThanOrEqual(1)
    expect(result.peak).toBeLessThanOrEqual(51)
    console.log('Mixed ink tile reuse, blending, pan and progressive zoom passed', result)
  } finally { await page.context().close() }
}

async function run() {
  const dist = newDist
  const mime = { '.html': 'text/html;charset=utf-8', '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' }
  const server = http.createServer((request, response) => {
    const route = new URL(request.url, 'http://localhost').pathname
    const file = path.join(dist, route === '/' ? 'index.html' : route)
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { response.writeHead(404).end(); return }
    response.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream')
    fs.createReadStream(file).pipe(response)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  let browser
  try {
    // Use installed Chrome by default. Pass --chromium to use Playwright's browser.
    browser = await chromium.launch({ channel: process.argv.includes('--chromium') ? undefined : 'chrome' })
    if (process.argv.includes('--viewer')) {
      await verifyPdfViewer(browser, origin)
      await verifyLinksAndPinch(browser, origin)
      return
    }
    await verifyDocumentUnits(browser, origin)
    if (process.argv.includes('--units')) return
    await verifySpacing(browser, origin)
    await verifyPhysicalScale(browser, origin)
    await verifyPaperSizes(browser, origin)
    if (process.argv.includes('--paper')) {
      await verifyInkZoom(browser, origin)
      await verifyPaperTouch(browser, origin)
      return
    }
    await verifyInsertAndNativePaste(browser, origin)
    if (process.argv.includes('--insert')) return
    await verifyIpadFields(browser, origin)
    if (process.argv.includes('--ipad-fields')) return
    await verifyDocuments(browser, origin)
    if (process.argv.includes('--documents')) return
    await verifyResourceMenu(browser, origin)
    await verifyBatch(browser, origin)
    if (process.argv.includes('--batch')) return
    const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1480, height: 950 } })
    const page = await context.newPage()
    const errors = []
    context.on('page', open => open.on('pageerror', error => errors.push(error.message)))
    page.on('pageerror', error => errors.push(error.message))
    await context.addInitScript(() => {
      const getAll = IDBObjectStore.prototype.getAll
      window.shapeReads = []
      IDBObjectStore.prototype.getAll = function (query, count) {
        if (this.name === 'objects' && query?.lower?.[1] === 'pdf-region') {
          const name = query.lower[0]
          window.shapeReads.push(name)
          if (sessionStorage.getItem('test-failed-shape-read') === name) throw new DOMException('test read failure')
        }
        return getAll.apply(this, arguments)
      }
    })
    await page.goto(origin)
    await expect(workspaceName(page, 'General')).toBeVisible()
    await expect(page.locator('.editor-page')).toBeVisible()
    await openGeneral(page)
    await waitEditor(page)
    await expect(workspaceMenu(page).getByText('PencilKit Test', { exact: true })).toHaveCount(0)
    await page.locator('input[aria-label="选择 PDF 文件"], .pdf-bar input').setInputFiles([
      { name: 'Alpha.pdf', mimeType: 'application/pdf', buffer: makePdf('Alpha') },
      { name: 'Beta.pdf', mimeType: 'application/pdf', buffer: makePdf('Beta') },
    ])
    await expect(pdfButton(page, 'Beta')).toBeVisible(timeout)
    const pdfIds = await getPdfs(page)
    const { items: [first] } = await cardState(page)
    await putShapes(page, pdfIds['Alpha.pdf'], [{ id: 'first-a', regionX: 45, index: 'a1' }], true)
    await putShapes(page, pdfIds['Beta.pdf'], [{ id: 'first-b', regionX: 135, index: 'a2', x: 230 }])
    // Alpha's first crop is solid blue. Confirm the editor paints the source, not a placeholder.
    await expect.poll(() => page.locator('.card-surface canvas').evaluateAll(layers => layers.some(canvas => {
      const ratio = canvas.width / canvas.clientWidth
      const view = document.querySelector('.card-surface').noteEditor.getSnapshot().viewport
      const pixel = canvas.getContext('2d')?.getImageData((view.x + 110 * view.zoom) * ratio, (view.y + 108 * view.zoom) * ratio, 1, 1).data
      return pixel && pixel[0] < 15 && pixel[1] > 80 && pixel[2] > 150 && pixel[3] === 255
    })), timeout).toBe(true)
    await createCard(page)
    await expect(cardButton(page, 2)).toHaveAttribute('aria-pressed', 'true')
    const { items: [, second] } = await cardState(page)
    await waitEditor(page, second.persistenceKey)
    await putShapes(page, pdfIds['Alpha.pdf'], [{ id: 'second-a', regionX: 210, index: 'a1' }])
    await selectPdf(page, 'Alpha')
    await expect(marker(page)).toHaveCount(2, timeout)
    const oldZip = path.join(scratch, 'old.zip')
    const newZip = path.join(scratch, 'new.zip')
    await download(page, oldZip)
    console.log('Two Cards, two PDFs, three region shapes and an image exported as a workspace backup.')

    await page.reload()
    await waitEditor(page, second.persistenceKey)
    await expect(marker(page)).toHaveCount(2, timeout)
    await expect.poll(() => page.evaluate(key => JSON.parse(localStorage.getItem(key))?.length, cachePrefix + first.persistenceKey), timeout).toBe(2)
    await page.reload()
    await waitEditor(page, second.persistenceKey)
    await expect(marker(page)).toHaveCount(2, timeout)
    expect(await page.evaluate(() => window.shapeReads)).not.toContain(first.persistenceKey)
    await selectPdf(page, 'Beta')
    await expect(marker(page)).toHaveCount(1, timeout)
    await marker(page).getByRole('button').click()
    await waitEditor(page, first.persistenceKey)
    await expectImage(page)
    await cardButton(page, 2).click()
    await waitEditor(page, second.persistenceKey)
    await selectPdf(page, 'Alpha')
    await expect(marker(page)).toHaveCount(2, timeout)
    await expect.poll(() => page.evaluate(key => Boolean(localStorage.getItem(key)), cachePrefix + first.persistenceKey), timeout).toBe(true)
    await page.evaluate(key => localStorage.setItem(key, '{"invalid":true}'), cachePrefix + first.persistenceKey)
    await page.reload()
    await expect(marker(page)).toHaveCount(2, timeout)
    expect(await page.evaluate(() => window.shapeReads)).toContain(first.persistenceKey)
    await page.evaluate(({ key, db }) => {
      sessionStorage.setItem('test-failed-shape-read', db)
      localStorage.removeItem(key)
    }, { key: cachePrefix + first.persistenceKey, db: first.persistenceKey })
    await page.reload()
    await expect(marker(page)).toHaveCount(1, timeout)
    await expect(page.getByText('部分 PDF 引用尚未确认。')).toBeVisible()
    await selectPdf(page, 'Beta')

    const uncertain = await openLibrary(page)
    await uncertain.locator('#tree-pane').getByRole('button', { name: '管理 Beta.pdf' }).click()
    await expect(uncertain.getByRole('menu')).toContainText('部分引用待确认')
    await page.keyboard.press('Escape')
    await openGeneral(page)
    await selectPdf(page, 'Alpha')
    await page.evaluate(() => sessionStorage.removeItem('test-failed-shape-read'))
    await expect(marker(page)).toHaveCount(2, timeout)
    await expect(page.getByText('部分 PDF 引用尚未确认。')).toHaveCount(0)
    console.log('Inactive references work; valid indexes skip reads, and missing or malformed indexes rebuild after errors.')
    await verifyTextPresetsAndOverlap(browser, origin)
    await verifyPenAndLasso(browser, origin)
    await verifyCardUi(browser, origin)
    await verifyPaperTouch(browser, origin)
    await verifyLineMarquee(browser, origin)
    await verifyClipboard(browser, origin)
    await verifyResizeSnap(browser, origin)
    await verifyInteractions(browser, origin)
    await verifyConnections(browser, origin)
    await verifyGeometry(browser, origin)
    await verifyIosSafeArea(browser, origin)
    await verifyLayout(page, browser, origin)

    const peer = await context.newPage()
    await peer.goto(origin)
    await editWorkspace(peer, '新建工作区', 'Peer')
    await activateExistingCard(peer, 'Card 1')
    await waitEditor(peer, first.persistenceKey)
    await expect.poll(() => page.evaluate(key => localStorage.getItem(key), cachePrefix + first.persistenceKey), timeout).toBe(null)
    await putShapes(peer, pdfIds['Alpha.pdf'], [{ id: 'peer-a', regionX: 330, index: 'a4' }])
    await expect(marker(page)).toHaveCount(3, timeout)
    const positions = () => marker(page).evaluateAll(nodes => nodes.map(node => node.style.left).sort().join(','))
    const oldPositions = await positions()
    await peer.evaluate(() => {
      const editor = document.querySelector('.card-surface').noteEditor
      const region = editor.committedDocument.objects.find(o => o.id === 'peer-a')
      editor.updateObject(region.id, { data: { ...region.data, xMin: 405, xMax: 470 } })
    })
    await expect.poll(positions, timeout).not.toBe(oldPositions)
    const pdfLine = await peer.evaluate(() => {
      const editor = document.querySelector('.card-surface').noteEditor
      return editor.addObject({ type:'line', transform:{x:112.5,y:107.5}, data:{
        color:'#655ab0',dx:100,dy:50,bendX:0,bendY:0,startLink:{id:'peer-a',key:'center0'} } })
    })
    await waitForObjectSave(peer,pdfLine)
    await peer.reload()
    await switchWorkspace(peer, 'Peer')
    await waitEditor(peer, first.persistenceKey)
    const linkedPosition = await peer.evaluate(id => {
      const editor = document.querySelector('.card-surface').noteEditor
      const line = () => editor.committedDocument.objects.find(o => o.id === id)
      const before = line().transform.x
      editor.updateObject('peer-a',{ transform:{x:125} })
      const moved = line().transform.x
      editor.removeObjects([id,'peer-a'])
      return [before,moved]
    },pdfLine)
    expect(linkedPosition).toEqual([112.5,157.5])
    await expect(marker(page)).toHaveCount(2, timeout)
    await putShapes(peer, pdfIds['Alpha.pdf'], [{ id: 'crash-a', regionX: 335, index: 'a4' }])
    await expect(marker(page)).toHaveCount(3, timeout)
    const cdp = await context.newCDPSession(peer)
    // Terminate without running React cleanup or delivering the tab's close signal.
    void cdp.send('Page.crash').catch(() => {})
    await expect.poll(() => page.evaluate(key => JSON.parse(localStorage.getItem(key))?.length, cachePrefix + first.persistenceKey), timeout).toBe(3)
    await expect(marker(page)).toHaveCount(3, timeout)
    await peer.close()
    console.log('Peer add/update/delete were reconciled; a crashed peer left no permanent dirty index.')

    const blank = await browser.newContext({ acceptDownloads: true, viewport: { width: 1480, height: 950 } })
    const restored = await blank.newPage()
    restored.on('pageerror', error => errors.push(error.message))
    await restored.goto(origin)
    await expect(workspaceName(restored, 'General')).toBeVisible()
    const legacyZip = path.join(scratch, 'legacy.zip')
    await rewriteBackup(oldZip, legacyZip, (_, manifest) => {
      manifest.version = 4
      manifest.workspaces.items = manifest.workspaces.items.map(({id,name,left,right,reading,layout}) => {
        const tabs = pane => ({ ids:pane.ids.map(key => key.split(':')[1]), activeId:pane.activeId.split(':')[1] ?? '' })
        return {id,name,pdf:tabs(left),card:tabs(right),reading,layout:{mode:'split',pdfWidth:layout.width}}
      })
    })
    await restore(restored, legacyZip)
    await expect(marker(restored)).toHaveCount(2, timeout)
    expect((await cardState(restored)).items.map(c => c.id)).toEqual([first.id, second.id])
    await cardButton(restored, 1).click()
    await waitEditor(restored, (await cardState(restored)).items[0].persistenceKey)
    await expectImage(restored)
    await restored.evaluate(() => {
      const editor = document.querySelector('.card-surface').noteEditor
      editor.updateObject('photo', { transform: { x: 390 } })
      editor.setViewport({ x: 12, y: 0, zoom: 0.95 })
    })
    await selectPdf(restored, 'Beta')
    await expect(marker(restored)).toHaveCount(1, timeout)
    await restored.reload()
    await expect(marker(restored)).toHaveCount(1, timeout)
    await expectImage(restored)
    expect(await restored.evaluate(() => document.querySelector('.card-surface').noteEditor.committedDocument.objects.find(o => o.id === 'photo').transform.x)).toBe(390)
    await verifyLibrary(restored)
    await verifySessions(restored, scratch)
    const savedLibrary = await storedLibrary(restored)
    await restored.getByRole('separator').press('End')
    await expect(restored.locator('#document-right')).toBeHidden()
    await download(restored, newZip)
    const savedSessions = await sessionsOf(restored)
    await expect(restored.locator('.split-workspace')).toHaveAttribute('data-mode', 'left')
    console.log('Backup without folders restored into a blank context; IDs, PDF links, image bytes and reload were verified.')

    const clean = await browser.newContext({ viewport: { width: 1480, height: 950 } })
    const imported = await clean.newPage()
    await imported.goto(origin)
    await expect(workspaceName(imported, 'General')).toBeVisible()
    await restore(imported, newZip)
    const restoredSessions = await sessionsOf(imported)
    const sessionTabs = ({ items }) => items.map(({ id, name, left, right, activePane, layout, folderId, views }) => ({ id, name, left, right, activePane, layout, folderId, views }))
    expect(restoredSessions.activeId).toBe(savedSessions.activeId)
    expect(sessionTabs(restoredSessions)).toEqual(sessionTabs(savedSessions))
    expect(restoredSessions.items.find(({ name }) => name === 'Reading').reading).toEqual(
      savedSessions.items.find(({ name }) => name === 'Reading').reading)
    await switchWorkspace(imported, 'Reading')
    await expect(pdfButton(imported, 'Study')).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(() => imported.locator('.pdf-scroll').evaluate(node => node.scrollTop), timeout).toBeGreaterThan(500)
    await switchWorkspace(imported, 'General')
    await expectImage(imported)
    await expect(marker(imported)).toHaveCount(1, timeout)
    expect(await imported.evaluate(() => ({
      imageX: document.querySelector('.card-surface').noteEditor.committedDocument.objects.find(o => o.id === 'photo').transform.x,
      zoom: document.querySelector('.card-surface').noteEditor.getSnapshot().viewport.zoom,
    }))).toEqual({ imageX: 390, zoom: 0.95 })
    await imported.evaluate(() => {
      const dataset = localStorage.getItem('cardinal-notes:active-dataset')
      const key = 'cardinal-notes:restore:' + dataset + ':workspaces'
      const saved = JSON.parse(localStorage.getItem(key))
      localStorage.setItem(key, JSON.stringify({ ...saved, activeId: 'missing' }))
    })
    await imported.reload()
    await expect(workspaceName(imported, 'General')).toBeVisible()
    const manager = await openWorkspaces(imported)
    await expect(manager.getByRole('button', { name: 'Reading', exact: true })).toBeVisible()
    await manager.getByRole('button', { name: 'General', exact: true }).click()
    await expectImage(imported)
    const pointer = await imported.evaluate(() => localStorage.getItem('cardinal-notes:active-dataset'))
    const library = await openLibrary(imported)
    await verifyLocations(library)
    await expect(library.locator('#tree-pane').getByRole('button', { name: 'Retained', exact: true })).toBeVisible()
    await openGeneral(imported)
    expect(await storedLibrary(imported)).toEqual(savedLibrary)
    const cycleZip = path.join(scratch, 'cycle.zip')
    await rewriteBackup(newZip, cycleZip, (data) => {
      data.folders[0].parentId = data.folders[0].id
    })
    await imported.getByLabel('选择 ZIP 备份').setInputFiles(cycleZip)
    await expect(imported.getByRole('alert')).toContainText('循环嵌套', timeout)
    expect(await imported.evaluate(() => localStorage.getItem('cardinal-notes:active-dataset'))).toBe(pointer)
    const orphanZip = path.join(scratch, 'orphan.zip')
    await rewriteBackup(newZip, orphanZip, (data) => {
      data.placements[0].pdfId = '00000000-0000-0000-0000-000000000000'
    })
    await imported.getByLabel('选择 ZIP 备份').setInputFiles(orphanZip)
    await expect(imported.getByRole('alert')).toContainText('无效的文件夹或 PDF 位置', timeout)
    expect(await imported.evaluate(() => localStorage.getItem('cardinal-notes:active-dataset'))).toBe(pointer)
    await expectImage(imported)
    console.log('ZIP v5 restored folder IDs and placements. Malformed folder hierarchy was rejected before staging.')
    await imported.evaluate(() => {
      const set = Storage.prototype.setItem
      Storage.prototype.setItem = function (key, value) {
        if (key === 'cardinal-notes:active-dataset') throw new DOMException('test disk exhaustion', 'QuotaExceededError')
        return set.call(this, key, value)
      }
    })
    imported.once('dialog', dialog => dialog.accept())
    await imported.getByLabel('选择 ZIP 备份').setInputFiles(oldZip)
    await expect(imported.getByRole('alert')).toContainText('当前数据仍可使用', timeout)
    expect(await imported.evaluate(() => localStorage.getItem('cardinal-notes:active-dataset'))).toBe(pointer)
    await imported.reload()
    await expectImage(imported)
    await expect(marker(imported)).toHaveCount(1, timeout)
    await verifyWorkspaceCleanup(imported)
    await selectPdf(imported, 'Alpha')
    await expect(marker(imported)).toHaveCount(2, timeout)
    imported.once('dialog', dialog => dialog.accept())
    const deletionLibrary = await openLibrary(imported)
    await removeResource(deletionLibrary, 'Card 1')
    await openGeneral(imported)
    await expect(marker(imported)).toHaveCount(1, timeout)
    await imported.reload()
    await expect(marker(imported)).toHaveCount(1, timeout)
    expect(errors).toEqual([])
    console.log('Current ZIP round trip passed; forced activation failure preserved data; Card deletion removed only its own references after reload.')
    await verifyPdfViewer(browser, origin)
    await verifyTextAndLinkHandles(browser, origin)
    await verifyLinksAndPinch(browser, origin)
    await verifyProductionInk(browser, origin)
    await verifyInkZoom(browser, origin)
    await verifyMixedInk(browser, origin)
  } finally {
    await browser?.close()
    server.close()
  }
}

run().catch(error => { console.error(error); process.exitCode = 1 }).finally(() => {
  if (path.dirname(fs.realpathSync(scratch)).toLowerCase() !== tempRoot.toLowerCase() ||
      !path.basename(scratch).startsWith('cardinal-reference-fixtures-')) throw new Error('Unexpected test directory')
  fs.rmSync(scratch, { recursive: true, force: true })
})
