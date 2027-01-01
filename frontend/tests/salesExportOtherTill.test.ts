// A sale on another till neither stops the whole export nor makes its file vanish; a file that cannot be saved is said in the page's language.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHarness, propsOf, MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

MemoryNode.prototype.getClientRects = function (): unknown[] { return (this as MemoryNode).isConnected ? [{}] : [] }
const words = JSON.parse(fs.readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>
const g = globalThis as unknown as Record<string, any>

const harness = await createHarness({
  observe: ['utils/xlsxExport.ts'],
  mutateSource: (key, code) => (key === 'api/http.ts'
    ? `${code}\n;(globalThis as any).__otherTill = () => cacheInvalidateWithDerived('sales')\n`
    : key === 'api/actorReadScope.ts'
      ? `${code}\n;(globalThis as any).__otherAccount = () => resetActorReadSession()\n`
      : code),
})

const sale = (id: number) => ({
  id, receipt_number: `R-${id}`, sale_status: 'completed', money_precision_version: 0, exchange_rate: 4100, cashier_name: 'A', branch_name: 'Shop', branch_id: 1,
  subtotal_usd: 2, total_usd: 2, total_khr: 8200, discount_usd: 0, amount_paid_usd: 2, amount_paid_khr: 0,
  created_at: `2026-12-${String(1 + (id % 28)).padStart(2, '0')} 03:00:${String(id % 60).padStart(2, '0')}`,
  items: [{ id: id * 10, sale_id: id, product_id: 7, product_name: 'Soap', quantity: 1, applied_price_usd: 2, applied_price_khr: 8200, total_usd: 2, total_khr: 8200 }],
})
const all = Array.from({ length: 250 }, (_, i) => sale(i + 1))
let onStep: (after: number) => void = () => {}
let refuse = 0
g.fetch = async (input: unknown) => {
  const url = new URL(String((input as { url?: string })?.url ?? input), 'http://localhost')
  const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  if (url.pathname === '/api/sales') {
    const after = url.searchParams.get('afterId')
    if (after === null) return reply([...all].reverse().slice(0, 20))
    onStep(Number(after))
    if (refuse && Number(after) === 100) return new Response(JSON.stringify({ error: 'Forbidden' }), { status: refuse, headers: { 'content-type': 'application/json' } })
    return reply(all.filter((s) => s.id > Number(after)).slice(0, Number(url.searchParams.get('limit'))))
  }
  if (url.pathname === '/api/sales/stats') return reply({ total_count: all.length, revenue_count: all.length, revenue_usd: 500, truncated_in_list: true })
  return reply({})
}

const panelText = (surface: MountedSurface) => surface.findAll((n) => Boolean(propsOf(n)['data-export-panel'])).map((n) => n.textContent).join(' ')

/** The Sales page with its export window open on the check step. `between` runs while the second step is read, `before` just before Export. */
async function run({ between, before }: { between?: () => void; before?: () => void }) {
  const notices: string[] = []
  const saved: unknown[][] = []
  const app = {
    user: { id: 1, role_code: 'admin', permissions: { all: true } }, authReady: true, language: 'km', settings: { language: 'km' }, page: 'sales',
    t: (key: string) => words[key] || key, can: () => true, hasPermission: () => true, hasFeature: () => true, canAccessPage: () => true, getPermissionTier: () => 'full',
    notify: (message: string) => { notices.push(message) }, navigateTo() {}, fmtUSD: (v: unknown) => String(v), fmtKHR: (v: unknown) => String(v), exchangeRate: 4100,
    usdToKhr: (v: unknown) => Number(v || 0) * 4100, khrToUsd: (v: unknown) => Number(v || 0) / 4100, formatDateTime: (v: unknown) => String(v), displayTimezone: 'Asia/Phnom_Penh',
  }
  const surface = await harness.mount({
    component: 'components/sales/Sales.tsx', props: {}, app,
    doubles: { 'utils/xlsxExport.ts': { downloadXLSX: (_name: string, rows: unknown[]) => { saved.push(rows) } } } as never,
  })
  await surface.click(surface.find((n) => n.tagName === 'BUTTON' && String(propsOf(n)['aria-label'] || '') === words.export, 'export menu'))
  await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.textContent.includes(words.export_filtered_time_range), 'time range item'))
  await surface.settle()
  onStep = (after) => { if (after === 100) between?.() }
  await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.parentNode !== null && propsOf(n.parentNode)['data-export-step'] === 'check', 'check step'))
  await surface.settle()
  onStep = () => {}
  const check = panelText(surface)
  before?.()
  const save = surface.findAll((n) => n.tagName === 'BUTTON' && n.textContent.trim() === words.export && n.className.includes('btn-primary'))[0]
  if (save && !propsOf(save).disabled) await surface.click(save)
  await surface.settle()
  await surface.unmount()
  return { rows: saved[0]?.length ?? 0, notices, check }
}

try {
  assert.equal((await run({})).rows, 250, 'a quiet shop saves every sale')
  assert.equal((await run({ between: () => g.__otherTill() })).rows, 250, 'a sale made while it reads does not stop the reading')
  assert.equal((await run({ before: () => g.__otherTill() })).rows, 250, 'a sale made before Export does not drop the file')
  const gone = await run({ before: () => g.__otherAccount() })
  assert.equal(gone.rows, 0, 'another sign-in saves nothing')
  assert.ok(gone.notices.includes(words.export_stopped), 'and says so')
  const stopped = await run({ between: () => g.__otherAccount() })
  assert.ok(stopped.check.includes(words.export_stopped) && !/[A-Za-z]{4}/.test(stopped.check.split(words.export_stopped)[0]), `no English sentence: ${stopped.check}`)
  for (const [status, key] of [[403, 'permission_denied'], [429, 'request_rate_limited']] as const) {
    refuse = status
    const refused = await run({})
    assert.ok(refused.rows === 0 && refused.check.includes(words[key]), `a ${status} says why in the page's language: ${refused.check}`)
  }
  console.log('salesExportOtherTill: ok')
} finally { await harness.close() }
