// The real sale window in a real browser: a paid sale of 185.00 gets a price of 205.00. "Paid now" opens its payment with 20.00 filled in, one tap moves that to the bank,
// and "Owes" opens no payment. The rows themselves are saleOwedAfterRaise.test.ts, the server is test-sale-owed-after-raise-pure.cjs.
import assert from 'node:assert/strict'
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
  const sale = (total, status, updated_at) => ({ id: 7, receipt_number: 'R-7', sale_status: status, branch_id: 1, money_precision_version: 0, exchange_rate: 4000, subtotal_usd: total, total_usd: total, total_khr: total * 4000,
    discount_usd: 0, amount_paid_usd: 185, amount_paid_khr: 0, payment_method: 'Cash', payment_details: [{ method: 'Cash', amount_usd: 185, amount_khr: 0 }], created_at: '2026-10-20 03:00:00', updated_at,
    items: [{ id: 70, sale_id: 7, product_id: 100, product_name: 'Product', quantity: 1, applied_price_usd: total, applied_price_khr: total * 4000, total_usd: total, total_khr: total * 4000, branch_id: 1 }] })
  const app = { ...FALLBACK_APP_CONTEXT, t, user: { id: 3, role_code: 'admin', permissions: { all: true } }, authReady: true, can: () => true, hasPermission: () => true, getPermissionTier: () => 'full', settings: {}, notify: () => {} }
  function Fixture() {
    const [shown, setShown] = useState(sale(185, 'completed', '2026-10-20T03:00:00.000Z'))
    return <SaleDetailModal sale={shown} settings={{ pos_payment_methods: JSON.stringify(['Cash', 'ABA']) }} t={t} fmtUSD={value => '$' + Number(value).toFixed(2)} fmtKHR={String} onClose={() => {}} onStatusChange={async () => true} onAddItems={async () => true}
      onAmend={async () => { setShown(sale(205, 'awaiting_payment', '2026-10-20T04:00:00.000Z')); return { committed: true } }} />
  }
  createRoot(document.getElementById('root')).render(<AppContext.Provider value={app}><Fixture /></AppContext.Provider>)
`
const browser = await launchResolveFixture('sale-pay-rest', fixture)
const { evaluate, pause, mouseClick, waitFor } = browser
const press = async (label: string) => {
  await waitFor(`the button ${label}`, async () => await evaluate(`(() => { const node = [...document.querySelectorAll('button')].filter(n => n.textContent.trim() === ${JSON.stringify(label)}).at(-1); if (!node) return false
    document.querySelectorAll('[data-pressed]').forEach(old => old.removeAttribute('data-pressed')); node.setAttribute('data-pressed', ''); return true })()`) || null)
  await mouseClick('[data-pressed]'); await pause(200)
}
const amounts = () => evaluate<string[]>("[...document.querySelectorAll('input')].filter(node => / USD \\d+$/.test(node.getAttribute('aria-label') || '')).map(node => node.getAttribute('aria-label') + '=' + node.value)")
const raise = async (width: number, answer: string) => {
  await openCold(browser, width, `answer=${answer}&w=${width}`, "document.querySelector('[data-sale-line-edit] button')", 844)
  await press('Edit')
  await evaluate("(() => { const node = document.querySelector('[id^=amend-price-]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(node, '205'); node.dispatchEvent(new Event('input', { bubbles: true })); return true })()")
  await pause(150); await press('Apply'); await press(answer)
  await waitFor('the sale is Not Paid, part paid', async () => await evaluate("document.body.innerText.includes('Part paid')") || null)
}

await browser.run('PASS a raised sale: Paid now opens the payment with the rest, one tap pays it by bank, Owes opens no payment', async () => {
  for (const width of [390, 1440]) {
    await raise(width, 'Paid now')
    await waitFor('the payment opens', async () => (await amounts()).length ? true : null)
    assert.deepEqual(await amounts(), ['Cash USD 1=185', 'Cash USD 2=20.00'], `${width}px: the rest, never the whole total`)
    await press('ABA')
    assert.deepEqual(await amounts(), ['Cash USD 1=185', 'ABA USD 2=20.00'], `${width}px: the same rest by bank`)
    await raise(width, 'Owes')
    await pause(500)
    assert.deepEqual(await amounts(), [], `${width}px: nothing asks for money`)
  }
})
