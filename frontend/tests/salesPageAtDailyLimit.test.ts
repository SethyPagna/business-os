// Near the daily limit the totals of the Sales page pause while its list goes on: the page says until when, and nothing looks broken.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHarness, MemoryNode } from './mountedComponentHarness.ts'

MemoryNode.prototype.getClientRects = function (): unknown[] { return (this as MemoryNode).isConnected ? [{}] : [] }
const packs = Object.fromEntries(['en', 'km'].map((name) => [name, JSON.parse(fs.readFileSync(new URL(`../src/lang/${name}.json`, import.meta.url), 'utf8')) as Record<string, string>]))
const SALE = {
  id: 1, receipt_number: 'R-1', sale_status: 'awaiting_payment', money_precision_version: 0, exchange_rate: 4100, cashier_name: 'A', branch_name: 'Shop', branch_id: 1,
  subtotal_usd: 2, total_usd: 2, total_khr: 8200, discount_usd: 0, amount_paid_usd: 0, amount_paid_khr: 0, created_at: '2027-01-01 03:00:00',
  items: [{ id: 10, sale_id: 1, product_id: 7, product_name: 'Soap', quantity: 1, applied_price_usd: 2, applied_price_khr: 8200, total_usd: 2, total_khr: 8200 }],
}
const TOTALS = ['/api/sales/stats', '/api/sales/stats-strip', '/api/fees/report']
const harness = await createHarness({})
let refusal: [number, Record<string, unknown>] = [429, {}]
;(globalThis as unknown as Record<string, unknown>).fetch = async (input: unknown) => {
  const { pathname } = new URL(String((input as { url?: string })?.url ?? input), 'http://localhost')
  const [status, body] = TOTALS.includes(pathname) ? refusal : [200, {}]
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...(status === 429 ? { 'retry-after': '600' } : {}) } })
}
async function shown(language: string): Promise<string> {
  const words = packs[language]
  const surface = await harness.mount({
    component: 'components/sales/Sales.tsx', props: {}, app: {
      user: { id: 1, role_code: 'admin', permissions: { all: true } }, authReady: true, language, settings: { language }, page: 'sales',
      t: (key: string) => words[key] || key, can: () => true, hasPermission: () => true, hasFeature: () => true, canAccessPage: () => true, getPermissionTier: () => 'full',
      notify() {}, navigateTo() {}, fmtUSD: (v: unknown) => String(v), fmtKHR: (v: unknown) => String(v), exchangeRate: 4100,
      usdToKhr: (v: unknown) => Number(v || 0) * 4100, khrToUsd: (v: unknown) => Number(v || 0) / 4100, formatDateTime: (v: unknown) => String(v), displayTimezone: 'Asia/Phnom_Penh',
    },
    doubles: { 'api/salesTransport.ts': { getSales: async () => [SALE] } },
  })
  await surface.settle()
  const text = surface.text()
  await surface.unmount()
  return text
}

try {
  // First, for after a pause the page does not ask the same again.
  refusal = [400, { success: false, error: 'synthetic' }]
  const failed = await shown('en')
  for (const word of [packs.en.sales_load_failed, packs.en.sales_strip_failed, packs.en.sales_strip_retry]) assert.ok(failed.includes(word), `a real failure still says "${word}"`)
  for (const language of ['en', 'km']) {
    const words = packs[language], broken = [words.sales_load_failed, words.sales_strip_failed, words.sales_strip_retry]
    refusal = [429, { success: false, code: 'read_budget_reserved', error: 'paused', resetsAt: '2099-01-01T00:00:00.000Z' }]
    const paused = await shown(language)
    assert.ok(paused.includes('R-1'), `${language}: the unpaid sale is there to be paid`)
    assert.ok(paused.includes(words.read_budget_paused.split('{time}')[0]), `${language}: the totals say that they are paused`)
    for (const word of broken) assert.ok(word && !paused.includes(word), `${language}: "${word}" is not said`)
  }
  console.log('PASS salesPageAtDailyLimit')
} finally { await harness.close() }
