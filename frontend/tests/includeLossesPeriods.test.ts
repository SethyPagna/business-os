// Reports, "By period", mounted: the switch "Include losses" changes the Revenue and Profit columns, their total, the margin and the line above the table, and
// Broken, Lost and all losses are columns of a range that has any. The figures arrive after the table is first drawn, and a person may have chosen columns before.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, propsOf } from './mountedComponentHarness.ts'

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const day = (period: string, revenue: number, cost: number, broken: number, lost: number) => ({
  period, date_from: period, date_to: period, days: 1, tx_count: revenue ? 1 : 0, revenue_usd: revenue, gross_sales_usd: revenue, net_sales_usd: revenue, refund_usd: 0, cost_usd: cost, profit_usd: revenue - cost,
  removal_loss_usd: broken + lost, removal_loss_qty: 2, removal_loss_unvalued_rows: 0, removal_loss_broken_usd: broken, removal_loss_lost_usd: lost, removal_loss_unsorted_usd: 0,
  revenue_after_losses_usd: revenue - broken - lost, profit_after_losses_usd: revenue - cost - broken - lost,
})
const ROWS = [day('2026-12-01', 100, 60, 0, 0), day('2026-12-02', 50, 30, 12, 3), day('2026-12-03', 0, 0, 5, 0)]
const LOSS_KEYS = /^(cost|profit|removal_loss)|_after_losses/
const withoutCost = ROWS.slice(0, 2).map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !LOSS_KEYS.test(key))))

async function open(rows: unknown[], stored: Record<string, string> = {}) {
  const harness = await createHarness({ localStorage: stored })
  const tr = (key: string, fallback: string) => en[key] ?? fallback
  const props = {
    view: { id: 'periods', area: 'sales', group: 'sales', labelKey: 'rpt_periods', fallback: 'By period', supportsTime: true }, filters: { startDate: '2026-12-01', endDate: '2026-12-03' }, search: '',
    options: { granularity: 'day', basis: 'revenue', profitMode: 'gross', compare: false }, style: 'excel', fmtMoney: (value: number) => `$${Number(value).toFixed(2)}`, khrToUsd: () => 0, tr, t: (key: string) => en[key] ?? key,
    perms: {}, canExport: () => false, onOptionsChange: () => {},
  }
  const screen = await harness.mount({ component: 'components/sales/reports/PeriodReport.tsx', props, app: { t: (key: string) => en[key] ?? key, settings: {}, user: {} }, doubles: { 'api/reportsTransport.ts': { getReportPeriods: async () => ({ rows }) } } })
  const cells = (tag: string) => screen.findAll((node) => node.tagName === tag).map((node) => node.textContent)
  const total = () => screen.findAll((node) => node.tagName === 'TR').map((node) => node.childNodes.map((cell) => cell.textContent)).find((row) => row[0] === en.total)
  const table = () => { const sums = total() ?? []; return Object.fromEntries(cells('TH').map((head, index) => [head, sums[index]])) }
  const control = () => screen.findAll((node) => propsOf(node).role === 'switch')[0]
  const line = () => screen.findAll((node) => 'data-report-summary' in propsOf(node)).map((node) => node.textContent).join('')
  return { table, line, control, press: () => screen.click(control()), close: () => harness.close() }
}

const page = await open(ROWS)
const off = page.table()
assert.deepEqual([off.Revenue, off.Broken, off.Lost, off['Losses (stock removed)']], ['$150.00', '$17.00', '$3.00', '$20.00'], JSON.stringify(off))
assert.ok(Object.values(off).includes('$60.00') && !('Revenue incl. losses' in off), JSON.stringify(off))
assert.match(page.line(), /Revenue \$150\.00.*\$60\.00 \(40/)
await page.press()
const on = page.table()
assert.deepEqual([on['Revenue incl. losses'], on['Profit incl. losses'], on.Revenue, on.Broken, on.Lost], ['$130.00', '$40.00', undefined, '$17.00', '$3.00'], JSON.stringify(on))
assert.ok(Object.values(on).some((value) => /^30\.8/.test(String(value))), 'the margin is the one of the figures beside it')
assert.match(page.line(), /Revenue incl\. losses \$130\.00.*Profit incl\. losses \$40\.00 \(30\.8/)
await page.press()
assert.deepEqual(page.table(), off, 'off again: as it was')
await page.close()

// A day with nothing but goods that came back broken and have no recorded cost: the column names them, although it can only say $0.
const uncosted = await open([ROWS[0], { ...day('2026-12-04', 0, 0, 0, 0), removal_loss_returned_usd: 0, removal_loss_returned_qty: 1, removal_loss_returned_unvalued_rows: 1 }])
assert.ok(en.loss_returned in uncosted.table(), JSON.stringify(uncosted.table()))
await uncosted.close()

// A person who once chose only Sales and Revenue keeps that choice, and the switch still works on it.
const chosen = await open(ROWS, { 'bos_table_columns_reports-periods-day-revenue': JSON.stringify(['tx_count', 'revenue_usd']), 'bos:ui:include-losses': '1' })
assert.deepEqual(Object.keys(chosen.table()), ['Period', 'Sales', 'Revenue incl. losses'])
await chosen.press()
assert.deepEqual(Object.keys(chosen.table()), ['Period', 'Sales', 'Revenue'])
await chosen.close()

// Without the cost right: no switch and no loss, also on a device where somebody else left it on.
const seller = await open(withoutCost, { 'bos:ui:include-losses': '1' })
assert.equal(seller.control(), undefined)
assert.ok(!/loss|Broken|Lost|Profit/i.test(Object.keys(seller.table()).join() + seller.line()), seller.line())
assert.equal(seller.table().Revenue, '$150.00')
await seller.close()
// The file and the print, in both languages: whatever the switch says, the figures as sold and incl. losses are both there under their own names, each name once,
// (the margin follows the switch, as on the page), and goods a customer brought back broken explain a day that has nothing else.
type Files = { exportCsv: () => void; exportPrint: () => void }
const files = globalThis as unknown as { __csv: (name: string, rows: Array<Record<string, unknown>>) => void; __print: (doc: { headers: string[] }) => void; __files: Files }
for (const lang of ['en', 'km']) {
  const pack = JSON.parse(readFileSync(new URL(`../src/lang/${lang}.json`, import.meta.url), 'utf8')) as Record<string, string>
  const harness = await createHarness({ mutateSource: (key: string, code: string) => key !== 'components/sales/reports/PeriodReport.tsx' ? code
    : code.replace('=> downloadCSV(', '=> (globalThis as any).__csv(').replace('=> openPrintExport(', '=> (globalThis as any).__print(').replace('const openStatement = openRow', ';(globalThis as any).__files = { exportCsv, exportPrint }\n  const openStatement = openRow') })
  const tr = (key: string, fallback: string) => pack[key] ?? fallback
  const props = {
    view: { id: 'periods', area: 'sales', group: 'sales', labelKey: 'rpt_periods', fallback: 'By period', supportsTime: true }, filters: { startDate: '2026-12-01', endDate: '2026-12-04' }, search: '',
    options: { granularity: 'day', basis: 'revenue', profitMode: 'gross', compare: false }, style: 'excel', fmtMoney: (value: number) => `$${Number(value).toFixed(2)}`, khrToUsd: () => 0, tr, t: (key: string) => pack[key] ?? key,
    perms: {}, canExport: () => true, onOptionsChange: () => {},
  }
  const rows = [...ROWS, { ...day('2026-12-04', 0, 0, 0, 0), removal_loss_returned_usd: 7.5, removal_loss_returned_qty: 1 }]
  const screen = await harness.mount({ component: 'components/sales/reports/PeriodReport.tsx', props, app: { t: (key: string) => pack[key] ?? key, settings: {}, user: {} }, doubles: { 'api/reportsTransport.ts': { getReportPeriods: async () => ({ rows }) } } })
  let csv: Array<Record<string, unknown>> = [], headers: string[] = []
  files.__csv = (_name, list) => { csv = list }; files.__print = (doc) => { headers = doc.headers }
  const take = () => { files.__files.exportCsv(); files.__files.exportPrint(); return csv }
  const plain = take()
  await screen.click(screen.findAll((node) => propsOf(node).role === 'switch')[0])
  const pressed = take()
  assert.equal(new Set(headers).size, headers.length, `${lang}: a name twice in ${headers.join(' | ')}`)
  assert.deepEqual(Object.keys(pressed[1]).sort(), Object.keys(plain[1]).sort(), `${lang}: the switch takes no column out of the file`)
  for (const [index, row] of plain.entries()) for (const [name, value] of Object.entries(row)) if (name !== pack.rpt_margin) assert.equal(pressed[index][name], value, `${lang}: ${name} means the same with the switch on`)
  for (const [name, want] of [[pack.revenue, 50], [pack.rpt_revenue_after_losses, 35], [pack.rpt_profit_after_losses, 5]] as const) assert.equal(Number(pressed[1][name]), want, `${lang}: ${name}`)
  assert.equal(Number(pressed[3][pack.loss_returned]), 7.5, `${lang}: the day with only returned goods says so`)
  await harness.close()
}

console.log('PASS includeLossesPeriods')
process.exit(0)
