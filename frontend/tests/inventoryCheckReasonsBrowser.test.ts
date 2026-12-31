// Reason and Note of a count, as a person sees them on the real page: the counting window and the approval of a submitted count, in both languages at 320, 390, 820 and 1280 px
// (owner, A186 and A263). What they do is in inventoryChecksLotsPage, inventoryCheckCountPopover and inventoryCheckApprovalCause.
// Run: node tests/inventoryCheckReasonsBrowser.test.ts        with pictures: SHOTS=<folder> node tests/inventoryCheckReasonsBrowser.test.ts
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { launchResolveFixture, openCold } from './resolveBrowserFixture.ts'

const fixture = String.raw`
  import React from 'react'
  import { createRoot } from 'react-dom/client'
  import { AppContext, FALLBACK_APP_CONTEXT } from '/src/app/AppContextCore.tsx'
  import InventoryChecksPage from '/src/components/inventory/InventoryChecksPage.tsx'
  import { useSetCausesDialog } from '/src/components/inventory/useSetCausesDialog.tsx'
  import { APP_NAVIGATION_EVENT } from '/src/app/pathRouting.ts'
  import en from '/src/lang/en.json'
  import km from '/src/lang/km.json'
  import { setSyncServerUrl } from '/src/api/http.ts'
  import '@fontsource/noto-sans-khmer/400.css'
  import '@fontsource/noto-sans-khmer/600.css'
  import '/src/styles/main.css'
  const params = new URLSearchParams(location.search), language = params.get('lang') || 'en', khmer = language === 'km', pack = khmer ? km : en
  if (khmer) { document.documentElement.lang = 'km'; document.body.classList.add('lang-km') }
  window.__sent = []
  const NOW = '2026-12-28T03:00:00.000Z', branch = { id: 1, name: 'Main' }
  const names = khmer ? ['ទឹកអប់ម្លិះ ១០០មីលីលីត្រ', 'ក្រែមលាបមុខពេលយប់សម្រាប់ស្បែកស្ងួត ៥០មីលីលីត្រ', 'សាប៊ូ', 'សេរ៉ូមផ្តល់សំណើម ៣០មីលីលីត្រ'] : ['Jasmine perfume 100ml', 'Night face cream for dry and sensitive skin 50ml', 'Soap', 'Hydrating serum 30ml']
  const product = (id, quantity) => ({ id, name: names[id - 1], unit: 'pcs', barcode: '885000100' + id, stock_quantity: quantity, branch_stock: [{ branch_id: 1, branch_name: 'Main', quantity }], lots: [{ id: id * 10, received_at: '2026-10-01', branches: [{ branch_id: 1, quantity }] }] })
  const products = [product(1, 8), product(2, 8), product(3, 4), product(4, 6)]
  const line = (id, counted, seen, stock_reason, note) => ({ product_id: id, state: 'issue', counted_quantity: counted, baseline_quantity: seen, current_quantity: seen, reason: [stock_reason, note].filter(Boolean).join(': ') || null, stock_reason, note, revision: 1, product_snapshot: { id, name: names[id - 1] } })
  const items = [line(1, 6, 8, 'Broken', khmer ? 'ប្រអប់រហែក' : 'Box torn'), line(2, 5, 8, null, null), line(3, 6, 4, null, khmer ? 'រកឃើញនៅធ្នើក្រោយ' : 'Found on the back shelf'), line(4, 5, 6, null, null)]
  const session = { id: 'count-1', branch_id: 1, created_by: 7, title: '', status: 'closed', revision: 1, started_at: NOW, updated_at: NOW, closed_at: NOW, scope: { membership: 'submission' }, branch_name: 'Main', creator_name: 'sok',
    progress: { total: 4, done: 0, issue: 4, unstarted: 0 }, review: { state: 'waiting', waiting_at: NOW, approved_at: null, can_approve: true }, can_edit: false }
  const approval = { status: 'pending', lines: 4, applied: 0, submitted_at: NOW, can_approve: true, line_ids: [1, 2, 3, 4] }
  const respond = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const nativeFetch = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    const url = new URL(String(input && input.url || input), location.href), p = url.pathname, method = (init && init.method) || 'GET'
    if (!p.startsWith('/api/')) return nativeFetch(input, init)
    if (p === '/api/branches') return respond([{ ...branch, is_active: 1 }])
    if (p === '/api/inventory/reasons') return respond({ items: [['Broken', 'broken'], ['Correction', 'count'], ['Expired', 'broken'], ['Missing', 'lost'], ['Return damaged', 'broken']].filter(([label]) => label !== 'Broken' || !window.__sent.length).map(([label, counts_as]) => ({ type: 'adjust', label, counts_as })) })
    if (p === '/api/inventory-checks/list' || p === '/api/inventory-checks/products') return respond({ wired: true, projected: false, items: products, total: 4, page: 1, pageSize: 20, totalPages: 1, summary: { ok: 0, issue: 0, waiting: 0, not_checked: 4, total: 4 },
      facets: { brands: [], categories: [] }, branches: [branch], capabilities: { fixStock: true, approveCounts: true, lotCounts: true, directSet: true, lotLinesPerSubmission: 400, productsPerSubmission: 40 } })
    if (p === '/api/inventory-checks/overlay') return respond({ wired: true, branchId: 1, items: [] })
    if (p === '/api/inventory-checks/tasks') return respond({ branchId: 1, version: 'k1', items: [], capabilities: { issue: true, work: true, maxProducts: 100, maxOpenTasks: 10 } })
    if (p === '/api/inventory-checks/sessions') return respond(url.searchParams.get('view') === 'outside' ? { view: 'outside', active: [session], items: [], total: 0, page: 1, pageSize: 20 } : { items: [session], total: 1, page: 1, pageSize: 20, totalPages: 1, count_approval: true })
    if (p === '/api/inventory-checks/sessions/count-1/approval' && method === 'POST') { window.__sent.push(JSON.parse(String(init.body))); return respond({ approval, applied: 0, remaining: 4, done: false, refused: [{ productId: 1, code: 'stock_reason_required' }] }) }
    if (p === '/api/inventory-checks/sessions/count-1') return respond({ item: session, items, approval })
    if (p === '/api/batches') return respond({ batches: [{ id: 29, received_at: '2026-09-02', expiry_date: null, quantity: 0 }, { id: 30, received_at: '2026-10-01', expiry_date: null, quantity: 4 }] })
    return respond({})
  }
  const scene = params.get('scene')
  window.history.replaceState(null, '', '/inventory#hub:inventory:' + (scene === 'approval' ? 'tasks' : 'products'))
  const FIELDS = { inventory_check_show_barcode: true, inventory_check_show_category: true, inventory_check_show_brand: true, inventory_check_show_stock: true, inventory_check_show_received: true }
  const app = { ...FALLBACK_APP_CONTEXT, t: key => pack[key] || key, language, page: 'inventory', authReady: true, canWriteToServer: true, settings: { navigation_mode: 'sections' }, AccessDenied: () => null,
    user: { id: 1, username: 'boss', role_code: 'admin', permissions: { inventory: true, inventory_checks: true, ...FIELDS } }, getPermissionTier: () => 'full', can: () => true, notify: () => {},
    navigateTo: (page, anchor) => { window.history.pushState(null, '', '/inventory#' + (anchor || '')); window.dispatchEvent(new CustomEvent(APP_NAVIGATION_EVENT, { detail: { page, path: '/inventory', anchor } })) } }
  localStorage.clear(); sessionStorage.clear()
  setSyncServerUrl(location.origin)
  function SetWindow() {
    const { askSetCauses, setCausesDialog } = useSetCausesDialog((key, fallback) => pack[key] ?? fallback ?? key)
    const rows = (id, value) => [{ label: names[id - 1] + ' · ' + pack.inventory_check_branch_total, value }]
    React.useEffect(() => { void askSetCauses([{ id: 1, rows: rows(1, '8 → 6'), says: { reason: '', note: '' }, refusals: 0 }, { id: 2, rows: rows(2, '8 → 5'), says: { reason: '', note: khmer ? 'កេសទទេ' : 'Empty box' }, refusals: 0 }, { id: 4, rows: rows(4, '6 → 5'), says: { reason: '', note: '' }, refusals: 0 }]).then(answer => { window.__answer = answer && [...answer] }) }, [])
    return setCausesDialog
  }
  createRoot(document.getElementById('root')).render(<AppContext.Provider value={app}><div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>{scene === 'set' ? <SetWindow /> : <InventoryChecksPage />}</div></AppContext.Provider>)
`
const packs = Object.fromEntries(['en', 'km'].map(name => [name, JSON.parse(readFileSync(new URL(`../src/lang/${name}.json`, import.meta.url), 'utf8')) as Record<string, string>]))
const browser = await launchResolveFixture('inventory-check-reasons', fixture)
const shots = process.env.SHOTS
const picture = async (label: string) => {
  if (!shots) return
  mkdirSync(shots, { recursive: true })
  const { data } = await browser.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(path.join(shots, `count-${label.replaceAll(' ', '-')}.png`), Buffer.from(data, 'base64'))
}
const q = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
const waitFor = async (what: string, expression: string) => {
  try { await browser.waitFor(what, async () => (await browser.evaluate<boolean>(`!!(${expression})`)) ? true : null, 45000) } catch (error) {
    console.error(`on the screen: ${await browser.evaluate<string>('location.hash + " " + document.body.innerText.slice(0, 900)')}`)
    throw error
  }
}
const press = async (selector: string) => {
  // In the middle: at an edge the page's own bar can lie over it.
  await browser.evaluate(`(${q(selector)}.scrollIntoView({ block: 'center' }), true)`); await browser.pause(80)
  await browser.mouseClick(selector); await browser.pause(150)
}
const write = async (selector: string, text: string) => {
  await browser.evaluate(`(() => { const el = ${q(selector)}; el.scrollIntoView({ block: 'nearest' }); el.focus(); el.select(); return true })()`)
  await browser.send('Input.insertText', { text }); await browser.pause(120)
}
const textOf = (selector: string) => browser.evaluate<string>(`${q(selector)}.textContent`)
const valueOf = (selector: string) => browser.evaluate<string>(`${q(selector)}.value`)
const count = (selector: string) => browser.evaluate<number>(`document.querySelectorAll(${JSON.stringify(selector)}).length`)
const focusIn = (selector: string) => browser.evaluate<boolean>(`!!document.activeElement && !!document.activeElement.closest(${JSON.stringify(selector)})`)
const choose = async (within: string, label: string) => {
  await waitFor('the saved reasons', q(`${within} [data-app-select-button]:not([disabled])`))
  await press(`${within} [data-app-select-button]`)
  const menu = await browser.evaluate<{ left: number; right: number; top: number; bottom: number; wide: number; high: number }>(`(() => { const r = ${q('[data-app-select-menu]')}.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, wide: innerWidth, high: innerHeight } })()`)
  assert.ok(menu.left >= 0 && menu.top >= 0 && menu.right <= menu.wide && menu.bottom <= menu.high, `the list is inside the screen ${JSON.stringify(menu)}`)
  await press(`[data-app-select-option="${label}"]`)
}
/** Nothing in the part is wider than its place or outside the screen, and nothing that is pressed there is small. */
const fits = async (label: string, scope: string) => {
  const faults = await browser.evaluate<string[]>(`(() => {
    const out = [], seen = node => { const r = node.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(node).visibility !== 'hidden' }
    if (document.scrollingElement.scrollWidth > innerWidth + 1) out.push('the page scrolls sideways')
    for (const node of ${q(scope)}.querySelectorAll('*')) {
      if (!seen(node) || node.closest('.sr-only')) continue
      const r = node.getBoundingClientRect(), what = node.tagName + ' ' + node.textContent.slice(0, 30)
      if (r.left < -0.5 || r.right > innerWidth + 0.5) out.push('outside: ' + what)
      if (node.scrollWidth > node.clientWidth + 1 && node.clientWidth > 0 && !node.matches('input, select, .truncate, .product-name-rail, .product-name-rail *')) out.push('too wide: ' + what)
    }
    for (const node of ${q(scope)}.querySelectorAll('[data-stock-kind-note] button, [data-stock-kind-note] input, [data-approval-cause] button')) if (seen(node) && node.getBoundingClientRect().height < (innerWidth < 1024 ? 43.5 : 31.5)) out.push('small: ' + node.tagName + ' ' + node.getBoundingClientRect().height)
    return [...new Set(out)]
  })()`)
  assert.deepEqual(faults, [], label)
}
/** From 640 px on Reason and Note stand in one row, equally wide; on a phone, and in the narrower window beside the list, the Note is below. */
const placed = async (label: string, scope: string, width: number) => {
  const [reason, note] = await browser.evaluate<Array<{ top: number; bottom: number; left: number; right: number }>>(`[...document.querySelectorAll(${JSON.stringify(`${scope} [data-app-select-button], ${scope} input[type=text]`)})].slice(0, 2).map(node => { const r = node.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right } })`)
  const beside = width >= 1024 && await browser.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(scope)})?.closest('.window-beside'))`)
  if (width < 640 || beside) assert.ok(note.top > reason.bottom && Math.abs(note.left - reason.left) < 1, `${label}: the note is below the reason ${JSON.stringify([reason, note])}`)
  else assert.ok(Math.abs(note.top - reason.top) < 1 && note.left > reason.right && Math.abs((note.right - note.left) - (reason.right - reason.left)) < 1, `${label}: both in one row ${JSON.stringify([reason, note])}`)
}
const SIZES =[[320, 568], [390, 844], [820, 1180], [1280, 800]] as const
/** SCENE=sheet, approval or set runs that one alone. */
const languages = (scene: string) => !process.env.SCENE || process.env.SCENE === scene ? ['en', 'km'] : []
const WINDOW = '[data-inventory-check-popover]', CAUSE = `${WINDOW} [data-check-cause]`

await browser.run('PASS the reason and the note of a count on the real page: the counting window and the approval, 320 to 1280 px, both languages', async () => {
  for (const lang of languages('sheet')) for (const [width, height] of SIZES) {
    const words = packs[lang], label = `sheet ${lang} ${width}`
    await openCold(browser, width, `scene=sheet&lang=${lang}`, q('[data-inventory-check-row="1"]'), height)
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
    await press('[data-inventory-check-row="1"] [data-check-count]')
    await waitFor(`${label}: the counting window`, q(`${WINDOW} [data-popover-total]`))
    assert.equal(await count(CAUSE), 0, `${label}: nothing is asked before a count`)
    await write(`${WINDOW} [data-popover-total]`, '8')
    assert.equal(await count(CAUSE), 0, `${label}: the same count asks nothing`)

    await write(`${WINDOW} [data-popover-total]`, '6')
    await waitFor(`${label}: the reasons`, q(`${CAUSE} [data-app-select-button]:not([disabled])`))
    assert.equal(await count(`${CAUSE} [data-stock-gap]`), 0, `${label}: nothing is red before a press`)
    assert.equal(await count(`${CAUSE} [data-required-mark]`), 2, `${label}: both are marked as needed`)
    assert.equal(await count(`${WINDOW} input[type=radio]`), 0, `${label}: Count, Broken and Lost are gone`)
    await fits(label, WINDOW)
    await placed(label, CAUSE, width)
    await picture(`${label} below`)

    await press(`${WINDOW} [data-popover-action="set"]`)
    await waitFor(`${label}: both are red`, `document.querySelectorAll(${JSON.stringify(`${CAUSE} [data-stock-gap]`)}).length === 2`)
    await browser.pause(120)
    assert.ok(await focusIn(`${CAUSE} [data-stock-gap]`), `${label}: the cursor is in the first gap`)
    const said = await textOf(CAUSE)
    assert.ok(said.includes(words.stock_reason_required) && said.includes(words.stock_note_required), `${label}: ${said}`)
    await fits(`${label} red`, WINDOW)
    if (lang === 'km') await browser.khmerRoom(label, WINDOW, 5)
    await picture(`${label} missing`)

    await choose(CAUSE, 'Broken')
    await write(`${CAUSE} input[type=text]`, lang === 'km' ? 'គម្របបែក' : 'Lid broken')
    assert.equal(await count(`${CAUSE} [data-stock-gap]`), 0, `${label}: given, so nothing is red`)
    assert.equal(await textOf(`${CAUSE} [data-app-select-button]`), words.stock_kind_broken, `${label}: in the person's language`)
    await picture(`${label} given`)

    await write(`${WINDOW} [data-popover-total]`, '10')
    assert.equal(await count(`${CAUSE} [data-app-select-button]`), 0, `${label}: more than before asks no reason`)
    assert.equal(await count(`${CAUSE} input[type=text]`), 1, `${label}: only the note`)
    assert.equal(await count(`${WINDOW} [data-check-new-delivery]`), 1, `${label}: and says where a new delivery goes`)
    await fits(`${label} above`, WINDOW)
    await picture(`${label} above`)
  }

  const LINE = (id: number) => `[data-approval-cause="${id}"]`, LINES = '[data-approval-lines]', APPROVE = '[data-approval-action="approve"]'
  for (const lang of languages('approval')) for (const [width, height] of SIZES) {
    const words = packs[lang], label = `approval ${lang} ${width}`
    await openCold(browser, width, `scene=approval&lang=${lang}`, q('[data-inventory-check-count="count-1"] [data-task-action="more"]'), height)
    await press('[data-inventory-check-count="count-1"] [data-task-action="more"]')
    await waitFor(`${label}: the sheet of the count`, q('[data-count-details="count-1"] [data-task-action="details"]'))
    await press('[data-count-details="count-1"] [data-task-action="details"]')
    await waitFor(`${label}: the lines`, q(LINE(2)))
    await waitFor(`${label}: the reasons`, q(`${LINE(2)} [data-app-select-button]:not([disabled])`))
    await waitFor(`${label}: the dates`, q(`${LINE(3)} [data-app-select-button]:not([disabled])`))
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
    assert.equal(await textOf(`${LINE(1)} [data-approval-said]`), `${words.stock_kind_broken}: ${lang === 'km' ? 'ប្រអប់រហែក' : 'Box torn'}`, `${label}: what the counter said stands on the line`)
    assert.equal(await count(`${LINES} [data-stock-gap]`), 0, `${label}: nothing is red before a press`)
    await fits(label, LINES)
    await browser.evaluate(`(${q(LINES)}.scrollIntoView({ block: 'start' }), true)`); await browser.pause(80)
    await picture(label)

    await press(APPROVE)
    assert.equal(await browser.evaluate('window.__sent.length'), 0, `${label}: nothing is sent with a line unexplained`)
    assert.equal(await count(`${LINES} [data-stock-gap]`), 5, `${label}: two reasons, two notes and one date are red`)
    await browser.pause(120)
    assert.ok(await focusIn(LINE(2)), `${label}: the cursor is on the first line that lacks something`)
    assert.equal(await browser.evaluate("(() => { const el = document.activeElement, r = el.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!hit && (el === hit || el.contains(hit)) })()"), true, `${label}: and nothing lies over it`)
    await fits(`${label} red`, LINES)
    await placed(label, LINE(2), width)
    if (lang === 'km') await browser.khmerRoom(label, LINES, 8)
    await browser.evaluate(`(${q(LINE(2))}.scrollIntoView({ block: 'center' }), true)`); await browser.pause(80)
    await picture(`${label} missing`)

    await choose(LINE(2), 'Missing')
    await write(`${LINE(2)} input[type=text]`, lang === 'km' ? 'រកមិនឃើញនៅធ្នើ' : 'Not on the shelf')
    assert.equal(await textOf('[data-approval-use-for-others]'), words.stock_reason_use_for_others, label)
    await browser.evaluate(`(${q(LINE(2))}.scrollIntoView({ block: 'center' }), true)`); await browser.pause(80)
    await fits(`${label} chosen`, LINES)
    await picture(`${label} chosen`)
    await press('[data-approval-use-for-others]')
    assert.equal(await textOf(`${LINE(4)} [data-app-select-button]`), await textOf(`${LINE(2)} [data-app-select-button]`), `${label}: one press gives it to the other line`)
    await choose(LINE(3), '30')
    assert.equal(await count(`${LINES} [data-stock-gap]`), 0, `${label}: nothing is missing now`)

    // The server refuses the reason of the first line (it left the list since): red on that line, everything else as it was.
    await press(APPROVE)
    await waitFor(`${label}: the review`, q('[role=dialog] dl'))
    await browser.pause(150)
    await fits(`${label} review`, '[role=dialog] dl')
    await picture(`${label} review`)
    await press('[role=dialog] .bg-blue-600')
    await waitFor(`${label}: sent`, 'window.__sent.length === 1')
    const note = lang === 'km' ? 'រកមិនឃើញនៅធ្នើ' : 'Not on the shelf'
    assert.deepEqual(await browser.evaluate('window.__sent[0].choices'), [{ productId: 2, stock_reason: 'Missing', note }, { productId: 3, found_batch_id: 30 }, { productId: 4, stock_reason: 'Missing', note }], label)
    await waitFor(`${label}: the refused reason is red`, `document.querySelectorAll(${JSON.stringify(`${LINE(1)} [data-stock-gap] [data-app-select-button]`)}).length === 1 && document.querySelectorAll(${JSON.stringify(`${LINES} [data-stock-gap]`)}).length === 1`)
    assert.equal(await valueOf(`${LINE(1)} input[type=text]`), lang === 'km' ? 'ប្រអប់រហែក' : 'Box torn', `${label}: the refused line keeps its note`)
    assert.equal(await valueOf(`${LINE(4)} input[type=text]`), note, `${label}: and so do the others`)
    await browser.evaluate(`(${q(LINE(1))}.scrollIntoView({ block: 'center' }), true)`); await browser.pause(80)
    await picture(`${label} refused`)
  }

  const SET = '[data-set-causes]', PRODUCT = (id: number) => `[data-set-cause="${id}"]`, OK = '[role=dialog] .bg-blue-600'
  for (const lang of languages('set')) for (const [width, height] of SIZES) {
    const label = `set ${lang} ${width}`
    await openCold(browser, width, `scene=set&lang=${lang}`, q(`${PRODUCT(4)} [data-app-select-button]:not([disabled])`), height)
    assert.equal(await count(`${SET} [data-stock-gap]`), 0, `${label}: nothing is red before a press`)
    await fits(label, SET)
    await press(OK)
    assert.equal(await count(`${SET} [data-stock-gap]`), 5, `${label}: three reasons and two notes`)
    await browser.pause(120)
    assert.ok(await focusIn(PRODUCT(1)), `${label}: the cursor is on the first line`)
    await fits(`${label} red`, SET)
    await placed(label, PRODUCT(1), width)
    if (lang === 'km') await browser.khmerRoom(label, SET, 9)
    await picture(`${label} missing`)
    await choose(PRODUCT(1), 'Broken')
    await write(`${PRODUCT(1)} input[type=text]`, lang === 'km' ? 'គម្របបែក' : 'Lid broken')
    await picture(`${label} chosen`)
    await press('[data-set-cause-use-for-others]')
    await press(OK)
    await waitFor(`${label}: answered`, 'window.__answer')
    assert.deepEqual(await browser.evaluate('window.__answer.map(([id, says]) => [id, says.reason, says.note])'), [[1, 'Broken', lang === 'km' ? 'គម្របបែក' : 'Lid broken'], [2, 'Broken', lang === 'km' ? 'កេសទទេ' : 'Empty box'], [4, 'Broken', lang === 'km' ? 'គម្របបែក' : 'Lid broken']], label)
  }
})
