// The real sale window in a real browser. A paid sale of 185.00 gets a price of 205.00: "Paid now" opens its payment with 20.00 filled in, one tap moves that to the bank,
// the whole total typed there by mistake is asked about before it is saved, and "Owes" opens no payment. A sale of 25.00 with 30.00 handed over and 5.00 typed as change,
// raised to 37.50, asks for 12.50. The rows themselves are saleOwedAfterRaise.test.ts, the server is test-sale-owed-after-raise-pure.cjs.
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { launchResolveFixture, openCold } from './resolveBrowserFixture.ts'

const fixture = String.raw`
  import React, { useState } from 'react'
  import { createRoot } from 'react-dom/client'
  import { AppContext, FALLBACK_APP_CONTEXT } from '/src/app/AppContextCore.tsx'
  import en from '/src/lang/en.json'
  import '/src/styles/main.css'
  window.fetch = async (input) => {
    const url = String(input && input.url || input)
    return new Response(JSON.stringify(url.includes('money-precision-capability') ? { money_precision_version: 1, schema_ready: true, historical_edit_ready: true }
      : url.includes('/api/settings') ? { pos_payment_methods: JSON.stringify(['Cash', 'ABA']), exchange_rate: '4000' } : { items: [], rows: [], total: 0 }), { headers: { 'content-type': 'application/json' } })
  }
  localStorage.clear()
  const { default: SaleDetailModal } = await import('/src/components/sales/SaleDetailModal.tsx')
  const t = key => en[key] || key
  const typed = new URL(location.href).searchParams.get('typed'), [first, paid, raised] = typed ? [25, 30, 37.5] : [185, 185, 205]
  const sale = (total, status, updated_at) => ({ id: 7, receipt_number: 'R-7', sale_status: status, branch_id: 1, money_precision_version: 0, exchange_rate: 4000, subtotal_usd: total, total_usd: total, total_khr: total * 4000,
    discount_usd: 0, amount_paid_usd: paid, amount_paid_khr: 0, change_usd: paid - first, change_khr: 0, change_is_actual: typed ? 1 : 0, payment_method: 'Cash', payment_details: [{ method: 'Cash', amount_usd: paid, amount_khr: 0 }],
    created_at: '2026-10-20 03:00:00', updated_at,
    items: [{ id: 70, sale_id: 7, product_id: 100, product_name: 'Product', quantity: 1, applied_price_usd: total, applied_price_khr: total * 4000, total_usd: total, total_khr: total * 4000, branch_id: 1 }] })
  const app = { ...FALLBACK_APP_CONTEXT, t, user: { id: 3, role_code: 'admin', permissions: { all: true } }, authReady: true, can: () => true, hasPermission: () => true, getPermissionTier: () => 'full', settings: {}, notify: () => {} }
  window.__paid = []
  function Fixture() {
    const [shown, setShown] = useState(sale(first, 'completed', '2026-10-20T03:00:00.000Z'))
    return <SaleDetailModal sale={shown} settings={{ pos_payment_methods: JSON.stringify(['Cash', 'ABA']) }} t={t} fmtUSD={value => '$' + Number(value).toFixed(2)} fmtKHR={String} onClose={() => {}} onAddItems={async () => true}
      onStatusChange={async (...args) => { window.__paid.push(args[4].payment_details); return true }}
      onAmend={async () => { setShown(sale(raised, 'awaiting_payment', '2026-10-20T04:00:00.000Z')); return { committed: true } }} />
  }
  createRoot(document.getElementById('root')).render(<AppContext.Provider value={app}><Fixture /></AppContext.Provider>)
`
const browser = await launchResolveFixture('sale-pay-rest', fixture)
const { evaluate, pause, mouseClick, waitFor } = browser
const press = async (label: string) => {
  await waitFor(`the button ${label}`, async () => await evaluate(`(() => { const node = [...document.querySelectorAll('button')].filter(n => n.textContent.trim() === ${JSON.stringify(label)}).at(-1); if (!node) return false
    document.querySelectorAll('[data-pressed]').forEach(old => old.removeAttribute('data-pressed')); node.setAttribute('data-pressed', ''); node.scrollIntoView({ block: 'nearest' }); return true })()`) || null)
  // The window scrolls to the payment: a click aimed at a button on the move lands beside it.
  let last = ''
  await waitFor(`${label} stands still`, async () => {
    const now = await evaluate<string>("(() => { const node = document.querySelector('[data-pressed]'), r = node.getBoundingClientRect(); return node.disabled ? 'disabled' : r.left + ',' + r.top })()")
    await pause(120)
    return now === last && now !== 'disabled' ? true : (last = now, null)
  })
  await mouseClick('[data-pressed]'); await pause(200)
}
const becomes = async (read: () => Promise<unknown>, expected: unknown, why: string) => {
  let seen = await read()
  for (let tries = 0; tries < 40 && !isDeepStrictEqual(seen, expected); tries += 1) { await pause(100); seen = await read() }
  assert.deepEqual(seen, expected, why)
}
const paid = () => evaluate('window.__paid.map(rows => rows.map(row => row.amount_usd))')
const type = async (selector: string, value: string) => {
  await evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(node, ${JSON.stringify(value)}); node.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await pause(150)
}
const amounts = () => evaluate<string[]>("[...document.querySelectorAll('input')].filter(node => / USD \\d+$/.test(node.getAttribute('aria-label') || '')).map(node => node.getAttribute('aria-label') + '=' + node.value)")
const shows = (text: string) => waitFor(text, async () => await evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`) || null)
const raise = async (width: number, answer: string, typed = '') => {
  await openCold(browser, width, `answer=${answer}&typed=${typed}&w=${width}`, "document.querySelector('[data-sale-line-edit] button')", 844)
  await press('Edit')
  await type('[id^=amend-price-]', typed ? '37.5' : '205')
  await press('Apply')
  if (typed) await shows('$12.50')
  await press(answer)
  await shows('Part paid')
}

await browser.run('PASS a raised sale: Paid now opens the payment with the rest, one tap pays it by bank, a wrong bank amount is asked about, Owes opens no payment', async () => {
  for (const width of [390, 1440]) {
    await raise(width, 'Paid now')
    await becomes(amounts, ['Cash USD 1=185', 'Cash USD 2=20.00'], `${width}px: the rest, never the whole total`)
    await press('ABA')
    await becomes(amounts, ['Cash USD 1=185', 'ABA USD 2=20.00'], `${width}px: the same rest by bank`)
    await type('[aria-label="ABA USD 2"]', '205')
    await press('Apply')
    await shows('Paid $205.00 for $20.00: was $185.00 given back in cash?')
    await press('Correct it')
    assert.deepEqual([await paid(), await amounts()], [[], ['Cash USD 1=185', 'ABA USD 2=205']], `${width}px: nothing is saved, the amounts stay to be corrected`)
    await press('Apply'); await press('Yes, given back')
    await becomes(paid, [[185, 205]], `${width}px: a question, not a refusal`)

    await raise(width, 'Paid now', 'typed')
    await becomes(amounts, ['Cash USD 1=30', 'Cash USD 2=12.50'], `${width}px: the 5.00 that went back is asked for too`)
    assert.match(await evaluate<string>("document.querySelector('[data-change-given]').textContent"), /Change given−\$5\.00/)
    await press('ABA'); await type('[aria-label="ABA USD 2"]', '37.5'); await press('Apply')
    await shows('Paid $37.50 for $12.50: was $25.00 given back in cash?')
    await press('Correct it'); await type('[aria-label="ABA USD 2"]', '12.5'); await press('Apply')
    await becomes(paid, [[30, 12.5]], `${width}px: the right rest is not asked about`)

    await raise(width, 'Owes')
    await pause(500)
    assert.deepEqual(await amounts(), [], `${width}px: nothing asks for money`)
  }
})
