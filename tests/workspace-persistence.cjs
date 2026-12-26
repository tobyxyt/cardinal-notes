const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const os = require('node:os')
const { chromium, expect } = require('@playwright/test')

const target = path.resolve(__dirname, '..')
const tempRoot = fs.realpathSync(os.tmpdir())
const scratch = fs.mkdtempSync(path.join(tempRoot, 'cardinal-reference-fixtures-'))
const newDist = path.join(target, 'dist')
const cachePrefix = 'cardinal-notes:pdf-reference-index:v2:'
const marker = (page) => page.locator('.pdf-history-mark')
const timeout = { timeout: 12_000 }
const pdfButton = (page, name) => page.locator('.pdf-file-list').getByRole('button', { name: name + '.pdf', exact: true })
const pdfHandle = (page) => page.getByRole('button', { name: 'PDF 导航', exact: true })
const cardsHandle = (page) => page.getByRole('button', { name: 'Linked Cards', exact: true })
const pdfPanel = (page) => page.getByRole('region', { name: 'PDF 导航', exact: true })
const cardsPanel = (page) => page.getByRole('region', { name: 'Linked Cards', exact: true })

async function selectPdf(page, name) {
  if (await pdfButton(page, name).count()) {
    await pdfButton(page, name).click()
    return
  }
  await pdfHandle(page).click()
  await pdfPanel(page).getByRole('button', { name: new RegExp('^' + name + '[.]pdf') }).click()
  await pdfHandle(page).press('Escape')
}
const cardButton = (page, number) => page.getByRole('group', { name: 'Card 列表' })
  .getByRole('button', { name: 'Card ' + number, exact: true })

function makePdf(label, pageCount = 1, withOutline = false) {
  const children = [3, ...Array.from({ length: pageCount - 1 }, (_, index) => index + 6)]
  const stream = '0.0 0.4 0.7 rg 40 650 110 110 re f\nBT /F1 18 Tf 100 600 Td (' + label + ') Tj ET'
  const parts = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count ' + pageCount + ' /Kids [' + children.map(id => id + ' 0 R').join(' ') + '] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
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
  await expect(pdfHandle(page)).toBeVisible()
  await expect(cardsHandle(page)).toBeVisible()
  await expect(workspace.locator('.workspace-edge')).toHaveCount(0)
  await dragTo(0.65)
  await ratio(65)
  await dragTo(0.08)
  await mode('card')
  await expect(page.locator('#pdf-pane')).toHaveAttribute('inert', '')
  await expect(page.locator('#pdf-pane')).toBeHidden()
  await expect(pdfHandle(page)).toHaveCount(0)
  await expect(cardsHandle(page)).toBeVisible()
  await expect(workspace.locator('.workspace-edge')).toHaveCount(1)
  await stillMounted()
  const expandPdf = modeButton('展开 PDF，恢复双栏')
  await expect(expandPdf).toBeFocused()
  await expandPdf.press('Enter')
  await mode('split')
  await ratio(65)
  await dragTo(0.94)
  await mode('pdf')
  await expect(page.locator('#card-pane')).toHaveAttribute('inert', '')
  await expect(page.locator('#card-pane')).toBeHidden()
  await expect(cardsHandle(page)).toHaveCount(0)
  await expect(pdfHandle(page)).toBeVisible()
  await expect(workspace.locator('.workspace-edge')).toHaveCount(1)
  await stillMounted()
  await modeButton('展开 Card，恢复双栏').click()
  await ratio(65)
  await separator.dblclick()
  await ratio(50)
  await separator.press('ArrowRight')
  await ratio(55)
  await separator.press('End')
  await mode('pdf')
  await modeButton('展开 Card，恢复双栏').click()
  await separator.press('Home')
  await mode('card')
  await modeButton('插入 PDF 选区').click()
  await mode('split')
  await expect(page.getByRole('button', { name: '取消选区' })).toBeVisible()
  await page.getByRole('button', { name: '取消选区' }).click()
  await stillMounted()
  await separator.press('End')
  await mode('pdf')
  expect(await page.evaluate(() => window.layoutError)).toBeUndefined()
  await page.reload()
  await mode('pdf')
  await modeButton('展开 Card，恢复双栏').click()
  await ratio(55)
  await separator.press('Enter')
  await ratio(50)

  const touch = await browser.newContext({ viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true })
  try {
    const tablet = await touch.newPage()
    await tablet.goto(origin)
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
    await expect(tablet.locator('.split-workspace')).toHaveAttribute('data-mode', 'card')
    const handle = tablet.getByRole('button', { name: '展开 PDF，恢复双栏' })
    await expect(handle).toBeVisible()
    const edge = await handle.boundingBox()
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{
      x: edge.x + edge.width / 2, y: edge.y + edge.height / 2,
    }] })
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(divider).toHaveAttribute('aria-valuenow', '50')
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
    console.log('Native iOS safe-area overrides followed rotation and inset changes; header menus aligned and PDF/Card stayed mounted.')
  } finally {
    await context.close()
  }
}

async function verifyNavigation(page, browser, origin) {
  const left = pdfHandle(page)
  const right = cardsHandle(page)
  const library = pdfPanel(page)
  const linked = cardsPanel(page)
  const workspace = page.locator('.split-workspace')
  const panes = () => workspace.locator('.workspace-pane').evaluateAll(nodes => nodes.map(node => node.clientWidth))
  const before = await panes()
  await left.hover()
  await expect(library).toBeVisible()
  await library.getByRole('searchbox', { name: '搜索 PDF' }).hover()
  await expect(library).toBeVisible()
  expect(await panes()).toEqual(before)
  await page.mouse.move(725, 65)
  await expect(library).toBeHidden()

  await left.press('Enter')
  await expect(library).toBeVisible()
  const search = library.getByRole('searchbox', { name: '搜索 PDF' })
  await search.fill('BETA')
  await expect(library.getByRole('button', { name: /^Alpha[.]pdf/ })).toHaveCount(0)
  await library.getByRole('button', { name: /^Beta[.]pdf/ }).press('Enter')
  await expect(pdfButton(page, 'Beta')).toHaveAttribute('aria-pressed', 'true')
  await expect(library).toBeVisible()
  await expect(library.getByRole('button', { name: /^Beta[.]pdf/ })).toHaveAttribute('aria-current', 'true')
  await search.press('Escape')
  await expect(library).toBeHidden()
  await expect(left).toBeFocused()
  await selectPdf(page, 'Alpha')
  await expect(page.locator('.pdf-file-list .pane-tab')).toHaveCount(2)

  await right.hover()
  await expect(linked).toBeVisible()
  await right.click()
  await page.mouse.move(730, 65)
  await expect(linked).toBeVisible()
  const groups = linked.getByRole('heading', { level: 3 })
  await expect(groups).toHaveCount(2)
  await expect(groups.first()).toContainText('Alpha.pdf')
  const alpha = linked.locator('.linked-card-group').filter({ hasText: 'Alpha.pdf' })
  const beta = linked.locator('.linked-card-group').filter({ hasText: 'Beta.pdf' })
  await expect(alpha.getByRole('button', { name: 'Card 1' })).toBeVisible()
  await expect(alpha.getByRole('button', { name: 'Card 2' })).toBeVisible()
  await beta.getByRole('button', { name: /^Beta[.]pdf/ }).click()
  await expect(beta.getByRole('button', { name: 'Card 1' })).toBeVisible()
  await expect(beta.getByRole('button', { name: 'Card 2' })).toHaveCount(0)
  expect(await panes()).toEqual(before)

  await page.getByRole('separator').press('End')
  await expect(workspace).toHaveAttribute('data-mode', 'pdf')
  await expect(linked).toHaveCount(0)
  await workspace.locator('.card-pane').evaluate((node) => { window.previousCanvas = node.querySelector('.card-surface') })
  await page.getByRole('button', { name: '展开 Card，恢复双栏' }).click()
  await expect(workspace).toHaveAttribute('data-mode', 'split')
  await expect(linked).toBeHidden()
  await right.click()
  await beta.getByRole('button', { name: /^Beta[.]pdf/ }).click()
  await alpha.getByRole('button', { name: 'Card 2' }).click()
  expect(await workspace.locator('.card-pane').evaluate(node => node.querySelector('.card-surface') === window.previousCanvas)).toBe(true)
  const beforeCardIds = (await cardState(page)).items.map(({ id }) => id)
  await beta.getByRole('button', { name: 'Card 1' }).click()
  await expect(cardButton(page, 1)).toHaveAttribute('aria-pressed', 'true')
  await alpha.getByRole('button', { name: 'Card 2' }).click()
  await expect(cardButton(page, 2)).toHaveAttribute('aria-pressed', 'true')
  expect((await cardState(page)).items.map(({ id }) => id)).toEqual(beforeCardIds)
  await right.click()
  await expect(linked).toBeHidden()
  await page.getByRole('button', { name: '关闭 Beta.pdf', exact: true }).click()
  await expect(pdfButton(page, 'Beta')).toHaveCount(0)
  await right.click()
  await expect(linked.getByRole('heading', { name: /Beta/ })).toHaveCount(0)
  await right.press('Escape')
  await page.getByRole('separator').press('Home')
  await expect(workspace).toHaveAttribute('data-mode', 'card')
  await expect(left).toHaveCount(0)
  await page.getByRole('button', { name: '展开 PDF，恢复双栏' }).click()
  await selectPdf(page, 'Beta')
  await expect(workspace).toHaveAttribute('data-mode', 'split')
  await selectPdf(page, 'Alpha')
  await expect(page.locator('.pdf-file-list .pane-tab')).toHaveCount(2)

  const touch = await browser.newContext({ viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true })
  try {
    const tablet = await touch.newPage()
    await tablet.goto(origin)
    await tablet.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Workspaces', exact: true }).tap()
    await workspacesPage(tablet).getByRole('button', { name: 'General', exact: true }).tap()
    await expect(workspaceName(tablet, 'General')).toHaveAttribute('aria-current', 'page')
    await pdfHandle(tablet).tap()
    const chooser = tablet.waitForEvent('filechooser')
    await pdfPanel(tablet).getByRole('button', { name: '导入 PDF', exact: true }).tap()
    await (await chooser).setFiles({ name: 'Journal - A deliberately long title for the narrow workspace.pdf',
      mimeType: 'application/pdf', buffer: makePdf('Journal') })
    await expect(pdfPanel(tablet).getByRole('button', { name: /Journal/ })).toHaveAttribute('aria-current', 'true', timeout)
    await pdfHandle(tablet).tap()
    await expect(pdfPanel(tablet)).toBeHidden()
    await cardsHandle(tablet).tap()
    await expect(cardsPanel(tablet).getByText('暂无关联 Card')).toBeVisible(timeout)
    await tablet.setViewportSize({ width: 390, height: 844 })
    const box = await cardsPanel(tablet).boundingBox()
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(390)
    await cardsPanel(tablet).getByRole('button', { name: '关闭 Linked Cards' }).tap()
    await expect(cardsPanel(tablet)).toBeHidden()
  } finally {
    await touch.close()
  }
  console.log('Floating navigation passed hover, pin, Escape, search, linked grouping, tab reuse, touch and narrow viewport checks.')
}

const libraryPage = (page) => page.getByRole('main', { name: 'Library', exact: true })

async function openLibrary(page) {
  const header = page.getByRole('navigation', { name: '主导航' })
  await header.getByRole('button', { name: 'Home', exact: true }).click()
  await homePage(page).getByRole('button', { name: /^Library/ }).click()
  await expect(libraryPage(page)).toBeVisible()
  return libraryPage(page)
}

async function openGeneral(page) {
  await (await openWorkspaces(page)).getByRole('button', { name: 'General', exact: true }).click()
  await expect(workspaceName(page, 'General')).toHaveAttribute('aria-current', 'page')
}

async function saveFolderName(library, name) {
  await library.getByRole('textbox', { name: '文件夹名称' }).fill(name)
  await library.getByRole('button', { name: '保存', exact: true }).click()
  await expect(library.getByRole('textbox', { name: '文件夹名称' })).toBeHidden()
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
  const rootTree = library.getByRole('region', { name: 'PDF 文件树' }).locator('.library-tree').first()
  const create = library.getByRole('button', { name: '新建文件夹', exact: true })
  const option = (name) => ({ label: name })
  const movePdf = (name) => library.getByRole('combobox', { name: '移动 PDF ' + name, exact: true })
  const moveFolder = (name) => library.getByRole('combobox', { name: '移动文件夹 ' + name, exact: true })

  await expect(rootTree.locator(':scope > li.library-document')).toHaveCount(2)
  for (const name of ['Research', 'Archive', 'Disposable']) {
    await create.click()
    await saveFolderName(library, name)
  }
  await library.getByRole('button', { name: '新建子文件夹 Research', exact: true }).click()
  await saveFolderName(library, 'Sources')
  await library.getByRole('button', { name: '重命名 Sources', exact: true }).click()
  await saveFolderName(library, 'Papers')
  await expect(moveFolder('Research').getByRole('option', { name: 'Research / Papers', exact: true })).toHaveCount(0)
  await moveFolder('Papers').selectOption(option('Archive'))
  await expect(moveFolder('Archive').getByRole('option', { name: 'Archive / Papers', exact: true })).toHaveCount(0)
  await moveFolder('Papers').selectOption(option('Research'))
  await expect(movePdf('Alpha.pdf').getByRole('option', { name: 'Research / Papers', exact: true })).toHaveCount(1)
  await movePdf('Alpha.pdf').selectOption(option('Research / Papers'))
  await library.getByRole('button', { name: '新建子文件夹 Disposable', exact: true }).click()
  await saveFolderName(library, 'Retained')
  await movePdf('Beta.pdf').selectOption(option('Disposable'))
  page.once('dialog', dialog => dialog.accept())
  await library.getByRole('button', { name: '删除文件夹 Disposable', exact: true }).click()
  await expect(rootTree.locator(':scope > li.library-document').getByRole('button', { name: 'Beta.pdf', exact: true })).toBeVisible()
  await expect(rootTree.locator(':scope > li.library-folder').getByRole('button', { name: 'Retained', exact: true })).toBeVisible()
  await expect(movePdf('Beta.pdf')).toHaveValue('')
  await movePdf('Beta.pdf').selectOption(option('Archive'))

  await library.getByRole('button', { name: 'All Cards', exact: true }).click()
  const results = library.getByRole('region', { name: 'All Cards', exact: true })
  const filter = library.getByRole('combobox', { name: '按 PDF 文件夹筛选 Card' })
  await filter.selectOption(option('Research'))
  await expect(results.locator('.library-document')).toHaveCount(2)
  await filter.selectOption(option('Archive'))
  await expect(results.locator('.library-document')).toHaveCount(1)
  const card = results.locator('.library-document')
  await expect(card.getByRole('button', { name: 'Card 1', exact: true })).toBeVisible()
  await expect(card.locator('.library-count')).toHaveText('2', timeout)
  await card.locator('summary').click()
  await expect(card.getByRole('button', { name: 'Alpha.pdf', exact: true })).toBeVisible()
  await card.getByRole('button', { name: 'Beta.pdf', exact: true }).click()
  await expect(pdfButton(page, 'Beta')).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: '新建 Card', exact: true }).click()
  await expect(cardButton(page, 3)).toHaveAttribute('aria-pressed', 'true')
  await waitEditor(page)
  await openLibrary(page)
  await library.getByRole('button', { name: 'All Cards', exact: true }).click()
  await library.getByRole('searchbox', { name: '搜索 Card' }).fill('card 3')
  await expect(results.locator('.library-document')).toHaveCount(1)
  await expect(results.locator('.library-count')).toHaveText('0', timeout)
  await library.getByRole('button', { name: 'PDF', exact: true }).click()
  await library.getByRole('searchbox', { name: '搜索 Library PDF' }).fill('ALPHA')
  const pdf = library.locator('.library-document')
  await expect(pdf).toHaveCount(1)
  await expect(pdf.getByText('Research / Papers', { exact: true }).first()).toBeVisible()
  await pdf.locator('summary').click()
  await pdf.getByRole('button', { name: 'Card 1', exact: true }).click()
  await expect(cardButton(page, 1)).toHaveAttribute('aria-pressed', 'true')
  await waitEditor(page, (await cardState(page)).items[0].persistenceKey)
  await page.reload()
  await openLibrary(page)
  await expect(movePdf('Alpha.pdf').locator('option:checked')).toHaveText('Research / Papers')
  await expect(movePdf('Beta.pdf').locator('option:checked')).toHaveText('Archive')
  await openGeneral(page)
  await waitEditor(page)
  console.log('Library nested folders, moving, safe deletion, virtual Card filters, independent Cards and document opening passed.')
}

function storedLibrary(page) {
  return page.evaluate(() => {
    const dataset = localStorage.getItem('cardinal-notes:active-dataset')
    const key = dataset ? 'cardinal-notes:restore:' + dataset + ':library' : 'cardinal-notes:library'
    return JSON.parse(localStorage.getItem(key))
  })
}

async function writeInvalidLibraryBackup(input, output, change) {
  const { BlobReader, BlobWriter, TextReader, ZipReader, ZipWriter } = await import('@zip.js/zip.js')
  const reader = new ZipReader(new BlobReader(new Blob([fs.readFileSync(input)])))
  const writer = new ZipWriter(new BlobWriter(), { level: 0, useWebWorkers: false })
  try {
    for (const entry of await reader.getEntries()) {
      const blob = await entry.getData(new BlobWriter(), { useWebWorkers: false })
      if (entry.filename === 'backup.json') {
        const manifest = JSON.parse(await blob.text())
        expect(manifest.version).toBe(4)
        change(manifest.library)
        await writer.add(entry.filename, new TextReader(JSON.stringify(manifest)))
      } else await writer.add(entry.filename, new BlobReader(blob))
    }
    fs.writeFileSync(output, Buffer.from(await (await writer.close()).arrayBuffer()))
  } finally {
    await reader.close()
  }
}

const homePage = (page) => page.getByRole('main', { name: 'Home', exact: true })
const workspacesPage = (page) => page.getByRole('main', { name: 'Workspaces', exact: true })
const workspaceMenu = (page) => page.getByRole('group', { name: '切换工作区' })

async function openWorkspaces(page) {
  const header = page.getByRole('navigation', { name: '主导航' })
  await header.getByRole('button', { name: 'Home', exact: true }).click()
  await homePage(page).getByRole('button', { name: /^Workspaces/ }).click()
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
  await page.getByRole('combobox', { name: '打开已有 Card' }).selectOption({ label: title })
  await expect(page.getByRole('group', { name: 'Card 列表' }).getByRole('button', { name: title, exact: true }))
    .toHaveAttribute('aria-pressed', 'true')
}

async function verifySessions(page, scratch) {
  await editWorkspace(page, '新建工作区', 'Reading')
  await expect(page.locator('.pdf-file-list .pane-tab')).toHaveCount(0)
  await expect(page.locator('.card-tabs .pane-tab')).toHaveCount(0)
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
  await cardsHandle(page).click()
  await cardsPanel(page).getByRole('button', { name: 'Card 2', exact: true }).click()
  await cardsHandle(page).press('Escape')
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
  await expect(workspaceName(page, 'Reading')).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('separator')).toHaveAttribute('aria-valuenow', '60')
  await expect(page.getByLabel('缩放比例')).toHaveText(zoom)
  await expect.poll(() => scroll.evaluate((node) => node.scrollTop), timeout).toBeGreaterThan(500)
  await expectImage(page)

  const remembered = (await sessionsOf(page)).activeId
  await page.evaluate(() => { window.beforeHomeStore = document.querySelector('.card-surface').noteEditor })
  const header = page.getByRole('navigation', { name: '主导航' })
  await header.getByRole('button', { name: 'Home', exact: true }).click()
  await expect(homePage(page)).toBeVisible()
  expect(await page.evaluate(() => window.beforeHomeStore === document.querySelector('.card-surface').noteEditor)).toBe(true)
  await openLibrary(page)
  expect((await sessionsOf(page)).activeId).toBe(remembered)
  await page.reload()
  await expect(workspaceName(page, 'Reading')).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('separator')).toHaveAttribute('aria-valuenow', '60')

  await switchWorkspace(page, 'Review')
  await waitEditor(page)
  expect(await page.evaluate(() => document.querySelector('.card-surface').noteEditor.committedDocument.objects.find(o => o.id === 'second-a').transform.y)).toBe(86)
  await editWorkspace(page, '重命名工作区', 'Revision', 'Review')
  const library = await openLibrary(page)
  await library.getByRole('button', { name: 'Beta.pdf', exact: true }).click()
  await expect(workspaceName(page, 'General')).toHaveAttribute('aria-current', 'page')
  await expect(pdfButton(page, 'Beta')).toHaveAttribute('aria-pressed', 'true')
  await switchWorkspace(page, 'Revision')
  page.once('dialog', dialog => dialog.accept())
  await (await manage(page)).getByRole('button', { name: '清空打开的标签' }).click()
  await expect(page.locator('.pdf-file-list .pane-tab')).toHaveCount(0)
  await expect(page.locator('.card-tabs .pane-tab')).toHaveCount(0)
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
  await expect(homePage(page)).toBeVisible()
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
  await library.getByRole('button', { name: '永久删除 Beta.pdf', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('仍被 Card 引用', timeout)
  await page.getByRole('button', { name: '关闭错误' }).click()
  await expect(library.getByRole('button', { name: 'Beta.pdf', exact: true })).toBeVisible()
  const temporary = (await getPdfs(page))['Temporary.pdf']
  const card = (await cardState(page)).items.find(({ title }) => title === 'Card 3').id
  page.once('dialog', dialog => dialog.accept())
  await library.getByRole('button', { name: '永久删除 Temporary.pdf', exact: true }).click()
  await expect(library.getByRole('button', { name: 'Temporary.pdf', exact: true })).toHaveCount(0)
  await library.getByRole('button', { name: 'All Cards', exact: true }).click()
  page.once('dialog', dialog => dialog.accept())
  await library.getByRole('button', { name: '永久删除 Card 3', exact: true }).click()
  await expect(library.getByRole('button', { name: 'Card 3', exact: true })).toHaveCount(0)
  await expect.poll(async () => (await sessionsOf(page)).items.every((session) =>
    !session.pdf.ids.includes(temporary) && !session.card.ids.includes(card) && !(temporary in session.reading)), timeout).toBe(true)
  await openGeneral(page)
  console.log('Permanent Library deletions pruned every workspace and protected referenced PDF sources.')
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
    await button('纸张设置').tap()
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
      type, touchPoints: points.map(([x, y], i) => ({ id: i + 1, x: area.x + x, y: area.y + y })),
    })
    const drag = async (x, y, dx, dy) => {
      await touch('touchStart', [x, y])
      await touch('touchMove', [x + dx, y + dy])
      await touch('touchEnd')
    }
    await drag(240, 240, 24, 20)
    expect((await state()).viewport.x).toBeCloseTo(64)
    expect((await state()).shape.transform.x).toBe(120)
    for (let i = 0; i < 3; i++) await page.touchscreen.tap(area.x + 264, area.y + 260)
    expect((await state()).selection).toEqual([id])
    expect((await state()).tool).toBe('pen')
    expect(await page.evaluate(() => getSelection().toString())).toBe('')
    await screenshot('touch')
    await drag(264, 260, 20, 20)
    expect((await state()).shape.transform.x).toBeCloseTo(140)
    await drag(364, 330, 40, 25)
    expect((await state()).shape.transform.scaleX).toBeCloseTo(1.25)
    const handle = await surface.evaluate(({ noteEditor: e }) => {
      const rect = e.app.editor.editBox.circle.getBounds('box', 'world')
      return [rect.x + rect.width / 2, rect.y + rect.height / 2]
    })
    await drag(...handle, 45, -16)
    expect(Math.abs((await state()).shape.transform.rotation)).toBeGreaterThan(5)
    await button('恢复全部').tap()
    expect((await state()).shape.transform).toMatchObject({ scaleX: 1, scaleY: 1, rotation: 0 })
    expect((await state()).shape.transform.x).toBeCloseTo(160)
    const original = (await state()).shape
    const scaleField = page.getByLabel('元素缩放')
    await scaleField.fill('150')
    await scaleField.press('Enter')
    expect((await state()).shape.transform.scaleY).toBeCloseTo(1.5)
    const angleField = page.getByLabel('元素旋转')
    await angleField.fill('90')
    await angleField.press('Enter')
    expect((await state()).shape.transform.rotation).toBeCloseTo(90)
    await button('恢复旋转').tap()
    await button('恢复缩放').tap()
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
    await button('纸张设置').tap()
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
    await expect(page.locator('.leafer-text-editor')).toHaveCount(0)
    expect(await page.evaluate(() => getSelection().toString())).toBe('')
    for (const [type, dx, force] of [['mousePressed', 0, .3], ['mouseMoved', 40, .65], ['mouseReleased', 80, 0]]) {
      await cdp.send('Input.dispatchMouseEvent', { type, x: area.x + 120 + dx, y: area.y + 340,
        pointerType: 'pen', button: 'left', buttons: force ? 1 : 0, force })
    }
    expect((await state()).selection).toEqual([])
    expect((await state()).objectCount).toBe(3)
    expect(errors).toEqual([])
    console.log('Paper backgrounds, expansion, touch select, pan, move, scale, rotate, reset and pinch passed.')
  } finally { await context.close() }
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
    await expect(tool('插入 PDF 选区')).toBeVisible()
    await tool('荧光笔').click()
    await expect(options.getByLabel('笔型')).toHaveCount(0)
    await options.getByRole('button', { name: '绿色' }).click()
    await tool('画笔').click()
    await expect(options.getByLabel('笔型')).toBeVisible()
    await expect(options.getByRole('button', { name: '墨黑' })).toHaveAttribute('aria-pressed', 'true')
    await page.getByLabel('笔迹引擎').selectOption('perfect-freehand')
    await expect(options.getByLabel('平滑')).toBeVisible()
    await draw(85, 240)
    await tool('矩形').click()
    await options.getByRole('button', { name: '描边' }).click()
    await options.getByRole('button', { name: '紫色' }).click()
    await draw(280, 140)
    expect((await snapshot()).document.objects.at(-1).data).toMatchObject({ color: '#655ab0', strokeWidth: 3.5 })
    await tool('撤销').click()
    expect((await snapshot()).document.objects.map(o => o.data.algorithm)).toEqual(['goodnotes-ink-1.2', 'perfect-freehand'])
    await tool('重做').click()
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
    await tool('平移').click()
    await expect(options.getByLabel('仅双指平移')).toBeVisible()
    await draw(130, 180)
    await page.getByRole('button', { name: '放大画布' }).click()
    const first = await snapshot()
    expect(first.viewport.zoom).toBe(1.25)
    expect(first.document.objects.map(o => o.type)).toEqual(['ink', 'ink', 'rectangle'])
    await page.getByRole('button', { name: '新建 Card', exact: true }).click()
    await expect(cardButton(page, 2)).toHaveAttribute('aria-pressed', 'true')
    const cards = (await cardState(page)).items
    await waitEditor(page, cards[1].persistenceKey)
    expect((await snapshot()).document.objects).toEqual([])
    await tool('椭圆').click()
    await draw(215, 260)
    await tool('文字').click()
    await options.getByLabel('字号').press('ArrowRight')
    await surface.click({ position: { x: 90, y: 120 } })
    await tool('选择').click()
    await surface.dblclick({ position: { x: 130, y: 132 } })
    await page.locator('.leafer-text-editor').fill('Cardinal 笔记')
    await page.keyboard.press('Escape')
    const second = await snapshot()
    expect(second.document.objects.at(-1).data).toMatchObject({ text: 'Cardinal 笔记', fontSize: 25 })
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
    console.log('Both ink engines, shapes, history, independent Card documents and views passed switching, reload and ZIP restore.')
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
    await button('适应页面').click()
    await go(2)
    await expect(rendered).toBeVisible(timeout)
    await expect.poll(() => rendered.evaluate(canvas => canvas.height > canvas.width), timeout).toBe(true)
    const originalWidth = await rendered.evaluate(canvas => canvas.width)
    await button('放大').click()
    await expect.poll(() => rendered.evaluate(canvas => canvas.width), timeout).toBeGreaterThan(originalWidth)
    await button('适应宽度').click()
    await button('适应页面').click()
    await go(2)
    await expect(pageNumber).toHaveValue('2')
    await button('选区').click()
    async function selectArea(from, to) {
      const bounds = await second.locator('.canvasWrapper').boundingBox()
      await page.mouse.move(bounds.x + bounds.width * from[0], bounds.y + bounds.height * from[1])
      await page.mouse.down()
      await page.mouse.move(bounds.x + bounds.width * to[0], bounds.y + bounds.height * to[1], { steps: 8 })
      await page.mouse.up()
    }
    await selectArea([.25, .25], [.55, .42])
    await expect(page.locator('.pdf-region-outline')).toBeVisible()
    await button('创建 Card').click()
    await expect(cardButton(page, 2)).toHaveAttribute('aria-pressed', 'true')
    const { items } = await cardState(page)
    const ids = await getPdfs(page)
    const regionShape = () => page.evaluate(() => document.querySelector('.card-surface')?.noteEditor?.committedDocument.objects.filter(({ type }) => type === 'pdf-region') ?? [])
    await expect.poll(async () => (await regionShape()).length, timeout).toBe(1)
    const [selected] = await regionShape()
    expect(selected.data).toMatchObject({ pdfId: ids['Viewer.pdf'], pageNumber: 2, rotation: 180 })
    for (const [key, value] of Object.entries({ xMin: 275.4, xMax: 459, yMin: 198, yMax: 332.64 })) {
      expect(Math.abs(selected.data[key] - value)).toBeLessThan(4)
    }
    await expect(page.getByText('跳转到 PDF 来源', { exact: true })).toBeVisible(timeout)
    await expect(marker(page)).toHaveCount(1, timeout)
    await button('插入 PDF 选区').click()
    await selectArea([.42, .45], [.66, .53])
    await button('插入当前 Card').click()
    await expect.poll(async () => (await regionShape()).length, timeout).toBe(2)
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
    const oldBox = await outline.boundingBox()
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
    await expect.poll(async () => (await reading('General'))?.scale, timeout).toBe('page-fit')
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
      expect(restoredView).toMatchObject({ page: 2, rotation: 90, scale: 'page-fit' })
    } finally {
      await restoredContext.close()
    }

    await page.setViewportSize({ width: 390, height: 740 })
    await button('缩略图').tap()
    const pane = await page.locator('#pdf-pane').boundingBox()
    const sidebar = await page.getByRole('complementary', { name: '页面缩略图' }).boundingBox()
    expect(sidebar.x + sidebar.width).toBeLessThanOrEqual(pane.x + pane.width)
    await button('关闭侧栏').tap()
    expect(errors).toEqual([])
    console.log('PDFViewer passed text copy, search, thumbnails, outline, high-DPI zoom, bounded rendering with 48 pages, rotated selection, both Card actions, source jump, independent sessions, ZIP restore and touch.')
  } finally {
    await context.close()
  }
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
    await expect(homePage(page)).toBeVisible()
    await expect(page.locator('.editor-page')).toBeHidden()
    expect((await sessionsOf(page))?.activeId ?? null).toBeNull()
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
    await page.getByRole('button', { name: '新建 Card', exact: true }).click()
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
    await cardsHandle(page).click()
    await expect(cardsPanel(page).getByText('部分 PDF 引用尚未确认。')).toBeVisible()
    await expect(cardsPanel(page).getByText('等待确认关联…')).toBeVisible()
    await expect(cardsPanel(page).getByText('暂无关联 Card')).toHaveCount(0)
    await cardsHandle(page).press('Escape')
    const uncertain = await openLibrary(page)
    await expect(uncertain.getByRole('status').filter({ hasText: '关联结果可能不完整' })).toBeVisible()
    const beta = uncertain.locator('.library-document').filter({ has: page.getByRole('button', { name: 'Beta.pdf', exact: true }) })
    await beta.locator('summary').click()
    await expect(beta.getByText('关联尚未确认。', { exact: true })).toBeVisible()
    await expect(beta.getByText('暂无关联 Card。', { exact: true })).toHaveCount(0)
    await openGeneral(page)
    await selectPdf(page, 'Alpha')
    await page.evaluate(() => sessionStorage.removeItem('test-failed-shape-read'))
    await expect(marker(page)).toHaveCount(2, timeout)
    await expect(page.getByText('部分 PDF 引用尚未确认。')).toHaveCount(0)
    console.log('Inactive references work; valid indexes skip reads, and missing or malformed indexes rebuild after errors.')
    await verifyCardUi(browser, origin)
    await verifyPaperTouch(browser, origin)
    await verifyIosSafeArea(browser, origin)
    await verifyLayout(page, browser, origin)
    await verifyNavigation(page, browser, origin)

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
    await peer.evaluate(() => document.querySelector('.card-surface').noteEditor.removeObjects(['peer-a']))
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
    await expect(homePage(restored)).toBeVisible()
    await restore(restored, oldZip)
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
    await expect(restored.locator('#card-pane')).toBeHidden()
    await download(restored, newZip)
    const savedSessions = await sessionsOf(restored)
    await expect(restored.locator('.split-workspace')).toHaveAttribute('data-mode', 'pdf')
    console.log('Backup without folders restored into a blank context; IDs, PDF links, image bytes and reload were verified.')

    const clean = await browser.newContext({ viewport: { width: 1480, height: 950 } })
    const imported = await clean.newPage()
    await imported.goto(origin)
    await expect(homePage(imported)).toBeVisible()
    await restore(imported, newZip)
    const restoredSessions = await sessionsOf(imported)
    const sessionTabs = ({ items }) => items.map(({ id, name, pdf, card, layout }) => ({ id, name, pdf, card, layout }))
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
    await expect(homePage(imported)).toBeVisible()
    const manager = await openWorkspaces(imported)
    await expect(manager.getByRole('button', { name: 'Reading', exact: true })).toBeVisible()
    await manager.getByRole('button', { name: 'General', exact: true }).click()
    await expectImage(imported)
    const pointer = await imported.evaluate(() => localStorage.getItem('cardinal-notes:active-dataset'))
    const library = await openLibrary(imported)
    await expect(library.getByRole('combobox', { name: '移动 PDF Alpha.pdf' }).locator('option:checked')).toHaveText('Research / Papers')
    await expect(library.getByRole('combobox', { name: '移动 PDF Beta.pdf' }).locator('option:checked')).toHaveText('Archive')
    await expect(library.getByRole('button', { name: 'Retained', exact: true })).toBeVisible()
    await openGeneral(imported)
    expect(await storedLibrary(imported)).toEqual(savedLibrary)
    const cycleZip = path.join(scratch, 'cycle.zip')
    await writeInvalidLibraryBackup(newZip, cycleZip, (data) => {
      data.folders[0].parentId = data.folders[0].id
    })
    await imported.getByLabel('选择 ZIP 备份').setInputFiles(cycleZip)
    await expect(imported.getByRole('alert')).toContainText('循环嵌套', timeout)
    expect(await imported.evaluate(() => localStorage.getItem('cardinal-notes:active-dataset'))).toBe(pointer)
    const orphanZip = path.join(scratch, 'orphan.zip')
    await writeInvalidLibraryBackup(newZip, orphanZip, (data) => {
      data.placements[0].pdfId = '00000000-0000-0000-0000-000000000000'
    })
    await imported.getByLabel('选择 ZIP 备份').setInputFiles(orphanZip)
    await expect(imported.getByRole('alert')).toContainText('无效的文件夹或 PDF 位置', timeout)
    expect(await imported.evaluate(() => localStorage.getItem('cardinal-notes:active-dataset'))).toBe(pointer)
    await expectImage(imported)
    console.log('ZIP v4 restored folder IDs and placements. Malformed folder hierarchy was rejected before staging.')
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
    await deletionLibrary.getByRole('button', { name: 'All Cards', exact: true }).click()
    await deletionLibrary.getByRole('button', { name: '永久删除 Card 1', exact: true }).click()
    await openGeneral(imported)
    await expect(marker(imported)).toHaveCount(1, timeout)
    await imported.reload()
    await expect(marker(imported)).toHaveCount(1, timeout)
    expect(errors).toEqual([])
    console.log('Current ZIP round trip passed; forced activation failure preserved data; Card deletion removed only its own references after reload.')
    await verifyPdfViewer(browser, origin)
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
