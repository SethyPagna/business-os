import assert from 'node:assert/strict'
import { launchResolveFixture } from './resolveBrowserFixture.ts'
import { shown } from '../e2e/support/shown.ts'

// A text of two or more sentences is drawn as numbered rows, with line breaks in innerText: either form counts, white space aside.
// A not-there check that knew only the plain form would pass with the text on the screen.
const onScreen = (page: string, text: string) => [text, shown(text)].some((form) => page.replace(/\s+/g, '').includes(form.replace(/\s+/g, '')))
assert.ok(onScreen('1.\nCheck not saved.\n2.\nTry again.', 'Check not saved. Try again.') && !onScreen('Try again.', 'Check not saved. Try again.'), 'control: the numbered form is seen, one shared sentence is not')

// Release browser check, 25 Dec 2026: on a phone the count window (a PortalMenu, z 9999) lay over the question its own Set button asks (a dialog, z 1070).
// The question's buttons could not be tapped, and with the product low in the list a tap on the hidden "Set" landed on "Clear this count" and wiped the typed figure.
// Here: the real page at 390 and 360 px, Khmer and English, the product in row 1 and in row 6, real touch taps.
const fixture = String.raw`
  import React from 'react'
  import { createRoot } from 'react-dom/client'
  import { AppContext, FALLBACK_APP_CONTEXT } from '/src/app/AppContextCore.tsx'
  import InventoryChecksPage from '/src/components/inventory/InventoryChecksPage.tsx'
  import en from '/src/lang/en.json'
  import km from '/src/lang/km.json'
  import { setSyncServerUrl } from '/src/api/http.ts'
  import '/src/styles/main.css'
  import '@fontsource/noto-sans-khmer/400.css'
  const params = new URLSearchParams(location.search)
  const language = params.get('lang') || 'en'
  const pack = language === 'km' ? km : en
  const t = key => pack[key] || key
  document.body.className = language === 'km' ? 'lang-km' : ''
  window.__adjusts = []
  // net=once: the Set lands and the answer is lost the first time. net=down: it lands and no answer ever arrives.
  const net = params.get('net')
  const db = window.__db = { a: 6, b: 10 }
  const row = (id, name, quantity, extra) => ({ id, name, unit: 'pcs', barcode: '885000' + (1000 + id), stock_quantity: quantity, branch_stock: [{ branch_id: 1, branch_name: 'Main', quantity }], ...extra })
  const items = () => {
    const main = row(12, 'Jasmine perfume 100ml', db.a + db.b, { lots: [{ id: 7, received_at: '2026-10-01', branches: [{ branch_id: 1, quantity: db.a }] }, { id: 9, received_at: '2026-10-09', branches: [{ branch_id: 1, quantity: db.b }] }] })
    const other = id => row(id, 'Test face cream ' + id, 4)
    return params.get('pos') === 'low' ? [other(1), other(2), other(3), other(4), other(5), main, other(13)] : [main, other(13)]
  }
  const respond = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const nativeFetch = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    const url = new URL(String(input && input.url || input), location.href)
    if (!url.pathname.startsWith('/api/')) return nativeFetch(input, init)
    const body = init && init.body ? JSON.parse(String(init.body)) : null
    const p = url.pathname
    if (p === '/api/branches') return respond([{ id: 1, name: 'Main', is_active: 1 }])
    if (p === '/api/inventory/reasons') return respond({ items: [] })
    if (p === '/api/inventory/adjust') {
      window.__adjusts.push(body)
      const before = { lotQuantity: db.a, branchQuantity: db.a + db.b }
      if (body.lots) for (const line of body.lots) db[line.batchId === 7 ? 'a' : 'b'] = line.quantity
      else db.a = body.quantity
      if (net === 'down' || (net === 'once' && window.__adjusts.length === 1)) throw new TypeError('Failed to fetch')
      return respond({ productId: 12, branchId: 1, batchId: body.batchId, before, after: { lotQuantity: db.a, branchQuantity: db.a + db.b } })
    }
    if (p === '/api/inventory-checks/list' || p === '/api/inventory-checks/products') {
      const rows = items()
      return respond({ wired: true, projected: false, items: rows, total: rows.length, page: 1, pageSize: 20, totalPages: 1, summary: { ok: 0, issue: 0, not_checked: rows.length, total: rows.length }, facets: { brands: [], categories: [] },
        branches: [{ id: 1, name: 'Main' }], capabilities: { fixStock: true, approveCounts: false, lotCounts: true, directSet: true, lotLinesPerSubmission: 400, productsPerSubmission: 40 } })
    }
    if (p === '/api/inventory-checks/overlay') return respond({ wired: true, branchId: 1, items: [] })
    return respond({})
  }
  window.history.replaceState(null, '', '/inventory-check-set-question?' + params.toString() + '#hub:inventory:products')
  const FIELDS = { inventory_check_show_price: true, inventory_check_show_barcode: true, inventory_check_show_category: true, inventory_check_show_brand: true, inventory_check_show_stock: true, inventory_check_show_received: true }
  const user = { id: 1, username: 'boss', role_code: 'admin', permissions: { inventory: true, inventory_checks: true, ...FIELDS } }
  const app = { ...FALLBACK_APP_CONTEXT, t, language, page: 'inventory', authReady: true, canWriteToServer: true, settings: { navigation_mode: 'sections' }, AccessDenied: () => null, user, getPermissionTier: () => 'full', can: () => true, notify: () => {}, navigateTo: () => {} }
  localStorage.clear(); sessionStorage.clear()
  setSyncServerUrl(location.origin)
  createRoot(document.getElementById('root')).render(<AppContext.Provider value={app}><div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}><InventoryChecksPage /></div></AppContext.Provider>)
`

const browser = await launchResolveFixture('inventory-check-set-question', fixture)
type Point = { x: number; y: number }
const q = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
const WINDOW = q('[data-inventory-check-popover]')
const SHOWN = `(() => { const node = ${WINDOW}; return !!node && getComputedStyle(node).visibility !== 'hidden' })()`
// The window itself holds a list of facts: the question is the dialog that is not the window.
const QUESTION = `[...document.querySelectorAll('[role="dialog"] dl')].map(node => node.closest('[role="dialog"]')).find(node => !node.querySelector('[data-inventory-check-popover]'))`
const TYPED = `${q('[data-popover-lot-count="7"]')}?.value ?? null`
const waitFor = async (label: string, expression: string) => { await browser.waitFor(label, async () => (await browser.evaluate<boolean>(`!!(${expression})`)) ? true : null, 8000) }
const centre = async (expression: string): Promise<Point> => {
  const point = await browser.evaluate<Point | null>(`(() => { const el = ${expression}; if (!el) return null; el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
  assert.ok(point, `on the page: ${expression}`)
  return point
}
const tapAt = async (point: Point) => {
  await browser.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
  await browser.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await browser.pause(400)
}
const tap = async (expression: string) => tapAt(await centre(expression))
const button = (label: string) => `[...(${QUESTION})?.querySelectorAll('button') ?? []].find(node => node.textContent.trim() === ${JSON.stringify(label)})`
const hits = (expression: string, point: Point) => browser.evaluate<boolean>(`(() => { const el = ${expression}; const hit = document.elementFromPoint(${point.x}, ${point.y}); return !!el && !!hit && (el === hit || el.contains(hit)) })()`)
// Nine points on each line of the question that carries a figure: any point that belongs to something else is something drawn over it.
const coveredLines = (labels: string[]) => browser.evaluate<string[]>(`(() => {
  const labels = ${JSON.stringify(labels)}
  const lines = [...(${QUESTION}).querySelectorAll('dl > *')].filter(node => labels.some(label => node.textContent.includes(label)))
  if (lines.length !== labels.length) return ['lines found: ' + lines.length]
  return lines.filter(node => { const r = node.getBoundingClientRect(); return [0.05, 0.5, 0.95].some(fx => [0.2, 0.5, 0.8].some(fy => { const hit = document.elementFromPoint(r.left + r.width * fx, r.top + r.height * fy); return !hit || !(node === hit || node.contains(hit)) })) }).map(node => node.textContent)
})()`)
const pack = async (lang: string) => (await import(`../src/lang/${lang}.json`, { with: { type: 'json' } })).default as Record<string, string>

const openDates = async (label: string) => {
  await waitFor(label, q('[data-inventory-check-popover] [data-popover-total]'))
  await waitFor(label + ' dates', q('[data-popover-action="toggle-dates"]'))
  if (!await browser.evaluate<boolean>(`!!${q('[data-popover-lot-count="7"]')}`)) await tap(q('[data-popover-action="toggle-dates"]'))
  await waitFor(label, q('[data-popover-lot-count="7"]'))
}

/** A count of 25: 15 on the first date (holding 6), 10 on the second. */
const typeCount = async () => {
  for (const [field, text] of [['[data-popover-total]', '25'], ['[data-popover-lot-count="9"]', '10'], ['[data-popover-lot-count="7"]', '15']]) {
    await browser.evaluate(`(() => { const el = ${q(field)}; el.focus(); el.select(); return true })()`)
    await browser.send('Input.insertText', { text })
    await browser.pause(100)
  }
  // A Set of a count that differs asks only with its Operation (below stock) and Note, which stand under the count.
  await browser.evaluate(`(() => { ${q('[data-inventory-check-popover] [data-check-cause] input[type="radio"]')}?.click(); const el = ${q('[data-inventory-check-popover] [data-check-cause] input[type="text"]')}; el.focus(); el.select(); return true })()`)
  await browser.send('Input.insertText', { text: 'Counted again' })
  await browser.pause(200)
}

/** A fresh page with that count typed and the Set question open. */
const openAsked = async (width: number, height: number, query: string) => {
  await browser.open(width, query, q('[data-inventory-check-row="12"]'), height)
  await browser.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
  await tap(q('[data-inventory-check-row="12"] [data-count-box]'))
  await openDates('count window')
  await typeCount()
  await tap(q('[data-popover-action="set"]'))
  await waitFor('the question', QUESTION)
  await browser.pause(300)
}

await browser.run('PASS count window: the question asked from it is on top and tappable at 390 and 360 px, in both languages, rows 1 and 6', async () => {
  const failures: string[] = []
  for (const [width, height] of [[390, 844], [360, 740]]) for (const lang of ['en', 'km']) for (const pos of ['top', 'low']) {
    const tag = `${width} ${lang} ${pos}`
    const words = await pack(lang)
    try {
      await browser.open(width, `lang=${lang}&pos=${pos}`, q('[data-inventory-check-row="12"]'), height)
      await browser.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
      await tap(q('[data-inventory-check-row="12"] [data-count-box]'))
      await openDates('count window')
      await typeCount()
      const ask = async () => { await tap(q('[data-popover-action="set"]')); await waitFor('the question', QUESTION); await browser.pause(300) }

      await ask()
      const confirm = await centre(button(words.inventory_check_set))
      const cancel = await centre(button(words.cancel))
      assert.ok(await hits(button(words.inventory_check_set), confirm), 'the point at the centre of Set is Set')
      assert.ok(await hits(button(words.cancel), cancel), 'the point at the centre of Cancel is Cancel')
      assert.deepEqual(await coveredLines(['6 → 15', '10 → 10', '16 → 25']), [], 'nothing lies over the figures')

      await tapAt(cancel)
      await waitFor('the question closed by Cancel', `!(${QUESTION})`)
      await waitFor('the count window back', SHOWN)
      assert.equal(await browser.evaluate(TYPED), '15', 'Cancel: the typed figure is still there')
      assert.equal(await browser.evaluate('window.__adjusts.length'), 0, 'Cancel sends nothing')

      // Escape answers the question first; the window comes back; the next Escape closes the window.
      await ask()
      await browser.press('Escape'); await browser.pause(300)
      assert.equal(await browser.evaluate(`!!(${QUESTION})`), false, 'Escape 1 closes the question')
      assert.equal(await browser.evaluate(SHOWN), true, 'Escape 1 leaves the count window')
      assert.equal(await browser.evaluate(TYPED), '15')
      await browser.press('Escape'); await browser.pause(300)
      assert.equal(await browser.evaluate(`!!${WINDOW}`), false, 'Escape 2 closes the count window')
      await tap(q('[data-inventory-check-row="12"] [data-count-box]'))
      await openDates('count window again')
      assert.equal(await browser.evaluate(TYPED), '15', 'reopened: the typed figure is still there')

      await ask()
      await tapAt(await centre(button(words.inventory_check_set)))
      await waitFor('one Set sent', 'window.__adjusts.length === 1')
      await browser.pause(600)
      assert.equal(await browser.evaluate('window.__adjusts.length'), 1, 'exactly one Set')
      assert.equal(await browser.evaluate('window.__db.a'), 15)
      console.log(`ok ${tag}`)
    } catch (error) {
      failures.push(`${tag}: ${(error as Error).message.split('\n')[0]}`)
    }
  }
  // A second fast tap on the question's Set does nothing: no detail opens, the count window is as it was.
  for (const [width, height] of [[390, 844], [360, 740]]) for (const pos of ['top', 'low']) {
    const tag = `double tap ${width} ${pos}`
    try {
      const words = await pack('en')
      await openAsked(width, height, `lang=en&pos=${pos}`)
      const confirm = await centre(button(words.inventory_check_set))
      const touch = async () => { await browser.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [confirm] }); await browser.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await browser.pause(60) }
      await touch()
      // Whatever the second tap reaches is recorded: the row, or a button of the count window that came back under the finger.
      await browser.evaluate(`(() => { window.__late = []; document.addEventListener('click', event => window.__late.push((event.target.closest('button,[data-inventory-check-row],[data-inventory-check-popover]') || event.target).outerHTML.slice(0, 90)), true); return true })()`)
      await touch()
      await browser.pause(900)
      assert.equal(await browser.evaluate('window.__late.join(" | ")'), '', 'the second tap reaches nothing')
      assert.equal(await browser.evaluate('window.__adjusts.length'), 1, 'one Set')
      assert.equal(await browser.evaluate(`!!${WINDOW}`), false, 'the Set closes the count window')
      assert.equal(await browser.evaluate('document.querySelectorAll(\'[role="dialog"]\').length'), 0, 'nothing else opened')
      console.log(`ok ${tag}`)
    } catch (error) {
      failures.push(`${tag}: ${(error as Error).message.split('\n')[0]}`)
    }
  }
  // The connection drops during the row's Set: sent once more under the same id; with still no answer the page says the result is unknown.
  for (const lang of ['en', 'km']) for (const net of ['once', 'down']) {
    const tag = `net ${net} ${lang}`
    try {
      const words = await pack(lang)
      await openAsked(390, 844, `lang=${lang}&pos=top&net=${net}`)
      await tap(button(words.inventory_check_set))
      await browser.pause(1500)
      assert.equal(await browser.evaluate('window.__adjusts.length'), 2, 'sent once more')
      assert.equal(await browser.evaluate('window.__adjusts[0].client_request_id === window.__adjusts[1].client_request_id'), true, 'under the same id')
      const text = await browser.evaluate<string>('document.body.innerText')
      assert.equal(onScreen(text, words.inventory_check_save_failed), false, 'never "not saved"')
      assert.equal(onScreen(text, words.inventory_check_set_unknown || 'missing key'), net === 'down', 'the unknown sentence, only when there is still no answer')
      console.log(`ok ${tag}`)
    } catch (error) {
      failures.push(`${tag}: ${(error as Error).message.split('\n')[0]}`)
    }
  }
  assert.deepEqual(failures, [])
})
