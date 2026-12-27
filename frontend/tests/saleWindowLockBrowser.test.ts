// The real sale window in a real browser with a change of its items that waits for its answer (27 Dec 2026). What the request itself does is saleLineNeverLocked.test.ts;
// here is what the person can still do meanwhile, and that a refused Retry gives the window back.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { launchResolveFixture, openCold } from './resolveBrowserFixture.ts'

// Sales draws the windows of a sale (Cancel sale, Edit customer, a new status) above the sale window: each of them tells it so, or its Escape closes the sale
// window underneath (review of release 45). Records and Return close the sale window first; the two of the list's selection are never open with it.
const sales = readFileSync(new URL('../src/components/sales/Sales.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const drawnAfter = [...sales.slice(sales.indexOf('<SaleDetailModal')).matchAll(/\n      \{(\w+) \? \(/g)].map(([, state]) => state)
const covered = /covered=\{Boolean\(([^)]*)\)\}/.exec(sales)?.[1].split(' || ') || []
assert.deepEqual(covered.sort(), drawnAfter.filter((state) => !['recordsSale', 'returnForSale'].includes(state)).sort(), 'every window drawn over the sale window covers it')

const fixture = String.raw`
  import React, { useState } from 'react'
  import { createRoot } from 'react-dom/client'
  import { AppContext, FALLBACK_APP_CONTEXT } from '/src/app/AppContextCore.tsx'
  import { directMutationStorageKey, savePendingDirectMutation } from '/src/utils/directMutationRequest.ts'
  import en from '/src/lang/en.json'
  import '/src/styles/main.css'
  const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
  window.fetch = async (input) => {
    const url = String(input && input.url || input)
    if (url.includes('line-receipt')) return json({ committed: false })
    if (url.includes('money-precision-capability')) return json({ money_precision_version: 1, schema_ready: true, historical_edit_ready: true })
    return json({ items: [], rows: [], total: 0 })
  }
  const actor = location.origin + '|' + location.origin + '/|3'
  const body = { client_request_id: 'waits', money_precision_version: 1, expected_updated_at: '2026-10-20T03:00:00.000Z', expected_exchange_rate: 4000, items: [{ product_id: 9, quantity: 3, client_line_key: 'k', pricing_source: 'selling', pricing_quote: { total_usd: 1 } }], expected_header_quote: { total_usd: 1 }, notes: '' }
  const how = new URL(location.href).searchParams.get('saved')
  localStorage.clear()
  if (how === 'waits') savePendingDirectMutation('sale-add-items', actor, 5, body, localStorage, null, Date.now() - 11 * 60000)
  if (how === 'unreadable') localStorage.setItem(directMutationStorageKey('sale-add-items', actor, 5, localStorage), '{"broken')
  const { default: SaleDetailModal } = await import('/src/components/sales/SaleDetailModal.tsx')
  const { default: CancelSaleModal } = await import('/src/components/sales/CancelSaleModal.tsx')
  const { default: SaleCustomerNameModal } = await import('/src/components/sales/SaleCustomerNameModal.tsx')
  const t = key => en[key] || key
  const line = n => ({ id: 10 + n, sale_id: 5, product_id: 100 + n, product_name: 'Product ' + n, quantity: 1, applied_price_usd: 2, applied_price_khr: 8000, total_usd: 2, total_khr: 8000, branch_id: 1 })
  const sale = { id: 5, receipt_number: 'R-5', sale_status: 'completed', branch_id: 1, money_precision_version: 0, exchange_rate: 4000, subtotal_usd: 28, total_usd: 28, total_khr: 112000,
    discount_usd: 0, amount_paid_usd: 28, amount_paid_khr: 0, created_at: '2026-10-20 03:00:00', updated_at: '2026-10-20T03:00:00.000Z', items: Array.from({ length: 14 }, (_, n) => line(n)) }
  window.__did = []; window.__said = []; window.__answer = null
  const app = { ...FALLBACK_APP_CONTEXT, t, user: { id: 3, role_code: 'admin', permissions: { all: true } }, authReady: true, can: () => true, hasPermission: () => true, getPermissionTier: () => 'full', settings: {}, notify: text => { window.__said.push(text) } }
  const did = name => () => { window.__did.push(name) }
  function Fixture() {
    const [open, setOpen] = useState(true)
    const [above, setAbove] = useState('')
    window.__reopen = () => setOpen(true); window.__above = setAbove
    const gone = () => { window.__did.push('above closed'); setAbove('') }
    return <>{above === 'cancel' ? <CancelSaleModal label="R-5" t={t} onConfirm={() => {}} onClose={gone} /> : null}
      {above === 'name' ? <SaleCustomerNameModal currentName="A" currentPhone="1" saving={false} pendingOutcome={false} translate={(key, fallback) => fallback} onSave={() => {}} onClose={gone} /> : null}
      {open ? <SaleDetailModal covered={!!above} sale={sale} settings={{}} t={t} fmtUSD={value => '$' + value} fmtKHR={value => String(value)} onClose={() => { window.__did.push('close'); setOpen(false) }}
      onOpenRecords={did('records')} onPrint={did('print')} onReturn={did('return')} onStatusChange={async () => true}
      onAddItems={async () => { window.__did.push('sent'); return window.__answer }} onAmend={async () => { window.__did.push('sent'); return window.__answer }} /> : null}</>
  }
  createRoot(document.getElementById('root')).render(<AppContext.Provider value={app}><Fixture /></AppContext.Provider>)
`
const browser = await launchResolveFixture('sale-window-lock', fixture)
const { evaluate, pause, press, mouseClick } = browser
const button = (label: string) => `Array.from(document.querySelectorAll('button')).filter(node => node.textContent.trim() === ${JSON.stringify(label)}).at(-1)`
/** A real press at the middle of the button; whatever lies there gets it. */
const pressButton = async (label: string) => {
  assert.ok(await evaluate(`(() => { const node = ${button(label)}; if (!node) return false; document.querySelectorAll('[data-pressed]').forEach(old => old.removeAttribute('data-pressed')); node.setAttribute('data-pressed', ''); return true })()`), `there is a button ${label}`)
  await mouseClick('[data-pressed]'); await pause(150)
}
const did = () => evaluate<string[]>('window.__did.splice(0)')
const present = (selector: string) => evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)
const lockedPart = "document.querySelector('#sale-add-item-search').closest('[inert]')"
const scroller = "document.querySelector('#sale-add-item-search').closest('.modal-scroll')"

await browser.run('PASS the sale window while a change waits: reading, records and close stay, a refused Retry opens it, an unreadable record locks nothing', async () => {
  await openCold(browser, 390, 'saved=none', "document.querySelector('#sale-add-item-search')", 844)
  for (const [width, height] of [[390, 844], [1280, 800]]) {
    await browser.open(width, `saved=none&w=${width}`, "document.querySelector('#sale-add-item-search')", height)
    assert.equal(await evaluate(`Boolean(${lockedPart})`), false, 'control: nothing waits, nothing is locked')
    await pressButton('Print')
    assert.deepEqual(await did(), ['close', 'print'], 'control: Print works in an open window')

    await browser.open(width, `saved=waits&w=${width}`, "document.querySelector('[data-sale-line-pending]')", height)
    assert.equal(await evaluate(`Boolean(${lockedPart})`), true, 'a change without an answer locks the part that changes the sale')
    // Read on: with the wheel, and with the keyboard alone.
    const point = await evaluate<{ x: number; y: number }>(`(() => { const box = ${scroller}.getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 } })()`)
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY: 300 }); await pause(300)
    const wheeled = await evaluate<number>(`${scroller}.scrollTop`)
    assert.ok(wheeled > 100, `${width}px: the locked part scrolls (${wheeled})`)
    await evaluate(`(${scroller}.focus(), true)`)
    for (let n = 0; n < 4; n += 1) await press('ArrowDown')
    // The scroll glides, and on a busy machine it starts late.
    await browser.waitFor(`${width}px: and with the arrow keys`, async () => await evaluate<number>(`${scroller}.scrollTop`) > wheeled ? true : null)
    let last = -1
    await browser.waitFor('the scroll comes to rest', async () => { const now = await evaluate<number>(`${scroller}.scrollTop`), still = now === last; last = now; if (!still) await pause(100); return still ? true : null })
    await pressButton(await evaluate<string>("document.querySelector('[data-sale-records-action]').textContent.trim()"))
    assert.deepEqual(await did(), ['records'], 'Records opens')
    for (const label of ['Print', 'Return']) {
      await pressButton(label)
      assert.deepEqual(await did(), [], `${label} waits`)
      assert.ok(await evaluate(`${button(label)}.disabled && ${button(label)}.title.length > 10 || ${button(label)}.disabled`), `${label} is shown as not available`)
    }
    assert.ok((await evaluate<string>(`${button('Print')}.title`)).includes('no answer yet'), 'and says why')

    // The reviewer's case: 3 asked, 2 left.
    await evaluate("(window.__answer = { mutationError: 'Not enough stock', code: 'insufficient_stock_for_item', params: { product: 'Powder', requested: 3, available: 2 }, proven_uncommitted: true }, window.__said.length = 0, true)")
    await pressButton('Retry')
    await browser.waitFor('the refusal opens the window', async () => await present('[data-sale-line-pending]') ? null : true)
    assert.deepEqual(await did(), ['sent'])
    assert.equal(await evaluate(`Boolean(${lockedPart})`), false, 'the window is open again')
    assert.match((await evaluate<string[]>('window.__said')).join(' '), /Powder/, 'and the reason was said')
    await pressButton('Print')
    assert.deepEqual(await did(), ['close', 'print'])
    await evaluate('(window.__reopen(), true)'); await pause(300)
    assert.equal(await present('[data-sale-line-pending]'), false, 'opened again: nothing waits any more')

    await browser.open(width, `saved=unreadable&w=${width}`, "document.querySelector('[data-sale-line-unreadable]')", height)
    assert.equal(await evaluate(`Boolean(${lockedPart})`), false, 'a saved record that cannot be read locks nothing')
    await pressButton('Discard'); await press('Escape'); await pause(200)
    assert.deepEqual([await did(), await present('[data-sale-line-unreadable]')], [[], true], 'Escape answers the question with no and leaves the window')
    await pressButton('Discard'); await pressButton('Discard'); await pause(200)
    assert.deepEqual([await did(), await present('[data-sale-line-unreadable]')], [[], false], 'and there is a way out')
  }

  // Escape with another window of the sale above it: that window's, never the sale window's.
  await browser.open(1280, 'saved=none&w=above', "document.querySelector('#sale-add-item-search')", 800)
  await evaluate("(window.__above('name'), true)"); await pause(300)
  await press('Escape'); await pause(250)
  assert.ok(!(await did()).includes('close'), 'Edit customer is open: the sale window stays')
  // In its note, as a person who cancels a sale: right after opening, the open hint in its head takes the first Escape.
  await evaluate("(window.__above('cancel'), true)"); await pause(300)
  assert.equal(await evaluate("(() => { const field = Array.from(document.querySelectorAll('[role=dialog]')).find(dialog => dialog.textContent.includes('Cancel sale')).querySelector('textarea, input'); field.focus(); return document.activeElement === field })()"), true)
  await browser.waitFor('the hint in its head has closed', async () => await present('[aria-expanded=true]') ? null : true)
  await press('Escape'); await pause(250)
  assert.deepEqual(await did(), ['above closed'], 'Escape closes Cancel sale and nothing else')
  await press('Escape'); await pause(250)
  assert.deepEqual(await did(), ['close'], 'control: the next Escape is the sale window\'s')
})
