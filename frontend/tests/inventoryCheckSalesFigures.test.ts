// The optional sales columns of the Inventory page list (owner, 3 and 4 Dec 2026): off by default, no request unless one is shown,
// figures for this page only, a dash for anything not loaded, never another period's or page's answer.
// Run: node tests/inventoryCheckSalesFigures.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { buildQueryString } from '../src/api/query.ts'
import {
  DEFAULT_SALES_DAYS, SALES_COLUMNS, SALES_DAYS, parseSalesDays, salesChooserColumns, salesColumnsFor, salesColumnsStorageKey, shownSalesColumns,
} from '../src/components/inventory/config/inventoryCheckSalesColumns.ts'
import { defaultVisibleColumns } from '../src/components/shared/columnPreferences.ts'
import { inventoryColumnsStorageKey } from '../src/components/inventory/config/inventoryTableColumns.ts'
import {
  NO_FIGURE, SALES_IDS_MAX, SALES_STALE_MS, indexSalesFigures, isCurrentAnswer, salesCellText, salesFiguresAsk, salesFiguresFresh, salesFiguresQuery, salesIdsOf,
} from '../src/components/inventory/inventoryCheckSalesFigures.ts'

const money = (usd: unknown, khr?: unknown) => `$${Number(usd).toFixed(2)}${khr === undefined ? '' : `/${khr}`}`
const keys = (list: readonly { key: string }[]) => list.map(column => column.key)

// ---- config
assert.deepEqual(keys(SALES_COLUMNS), ['netSold', 'revenue', 'cogs', 'profit'])
assert.deepEqual([...defaultVisibleColumns(SALES_COLUMNS as never)], [], 'every sales column is off by default')
assert.deepEqual(keys(salesColumnsFor({ canViewCosts: true })), ['netSold', 'revenue', 'cogs', 'profit'])
assert.deepEqual(keys(salesColumnsFor({ canViewCosts: false })), ['netSold', 'revenue'], 'no COGS or Profit without the cost grant')
assert.notEqual(salesColumnsStorageKey(7), inventoryColumnsStorageKey(7), 'a key of its own, not the old Inventory screen key')
assert.notEqual(salesColumnsStorageKey(7), salesColumnsStorageKey(8), 'per user')
assert.deepEqual(SALES_DAYS, [30, 90, 365])
assert.equal(DEFAULT_SALES_DAYS, 30)
assert.deepEqual(['90', 90, '365', '7', 'x', null, undefined, 0].map(parseSalesDays), [90, 90, 365, 30, 30, 30, 30, 30])
const allowedNoCost = salesColumnsFor({ canViewCosts: false })
assert.deepEqual(keys(shownSalesColumns(allowedNoCost, key => key === 'cogs' || key === 'revenue')), ['revenue'], 'a saved cost key is dropped for a viewer without cost')
assert.deepEqual(salesChooserColumns(allowedNoCost, key => key + '!').map(column => column.label), ['inventory_check_col_net_sold!', 'revenue!'], 'labels come from the pack')
assert.equal(salesChooserColumns(allowedNoCost, () => '').map(column => column.label).join(), 'Net sold,Revenue', 'a missing translation falls back to English')

// ---- the request
const revenue = SALES_COLUMNS.filter(column => column.key === 'revenue')
assert.equal(salesFiguresAsk({ shown: [], branchId: '3', days: 30, ids: [1, 2] }), null, 'no sales column shown: nothing is asked')
assert.equal(salesFiguresAsk({ shown: revenue, branchId: '', days: 30, ids: [1] }), null, 'no branch: nothing is asked')
assert.equal(salesFiguresAsk({ shown: revenue, branchId: '3', days: 30, ids: [] }), null, 'no product on the page: nothing is asked')
const ask = salesFiguresAsk({ shown: revenue, branchId: '3', days: 90, ids: [12, 5, 9] })!
assert.deepEqual(salesFiguresQuery(ask), { branchId: '3', days: 90, ids: '12,5,9' }, 'ids keep the page order')
assert.equal(decodeURIComponent(buildQueryString(salesFiguresQuery(ask))), 'branchId=3&days=90&ids=12,5,9', 'the exact query, nothing else')
const sameSet = salesFiguresAsk({ shown: revenue, branchId: '3', days: 90, ids: [9, 12, 5] })!
assert.equal(sameSet.key, ask.key, 'the same products in another order are the same question')
assert.notEqual(salesFiguresAsk({ shown: revenue, branchId: '3', days: 30, ids: [12, 5, 9] })!.key, ask.key, 'another period is another question')
assert.notEqual(salesFiguresAsk({ shown: revenue, branchId: '4', days: 90, ids: [12, 5, 9] })!.key, ask.key, 'another branch is another question')
assert.notEqual(salesFiguresAsk({ shown: revenue, branchId: '3', days: 90, ids: [12, 5] })!.key, ask.key, 'another page is another question')
assert.equal(salesFiguresAsk({ shown: SALES_COLUMNS.slice(0, 1), branchId: '3', days: 90, ids: [12, 5, 9] })!.key, ask.key, 'which column is shown is not part of the question: no second request')
const many = Array.from({ length: 150 }, (_, index) => ({ id: index + 1 }))
assert.equal(SALES_IDS_MAX, 100)
assert.equal(salesIdsOf(many).length, 100, 'at most 100 ids')
assert.equal(salesFiguresAsk({ shown: revenue, branchId: '3', days: 30, ids: many.map(item => item.id) })!.ids.length, 100)
assert.deepEqual(salesIdsOf([{ id: 4 }, { id: '4' }, { id: 5, is_group: true }, { id: 'x' }, { id: 0 }, { id: -2 }, { id: 1.5 }, { id: 6 }]), [4, 6], 'family rows, duplicates and non-ids are not asked for')

// ---- stale answers and freshness
assert.equal(isCurrentAnswer(ask.key, ask.key), true)
assert.equal(isCurrentAnswer(ask.key, sameSet.key), true)
assert.equal(isCurrentAnswer(ask.key, null), false, 'the columns were all turned off while it was in flight')
assert.equal(isCurrentAnswer(ask.key, salesFiguresAsk({ shown: revenue, branchId: '3', days: 365, ids: [12, 5, 9] })!.key), false, 'the period changed while it was in flight')
assert.equal(salesFiguresFresh({ key: ask.key, at: 1000 }, ask.key, 1000 + SALES_STALE_MS - 1), true, 'held figures are used: no request')
assert.equal(salesFiguresFresh({ key: ask.key, at: 1000 }, ask.key, 1000 + SALES_STALE_MS), false, 'after 5 minutes they are asked again')
assert.equal(salesFiguresFresh({ key: ask.key, at: 1000 }, 'other', 1001), false, 'figures of another question are never used')
assert.equal(salesFiguresFresh(null, ask.key, 1), false)

// ---- the dash rule
const figure = { id: 5, qty_sold: 0, revenue_usd: 0, revenue_khr: 0, cogs_usd: 0, cogs_khr: 0, cogs_unknown_lines: 0, profit_usd: 0 }
assert.deepEqual((['netSold', 'revenue', 'cogs', 'profit'] as const).map(key => salesCellText(undefined, key, money)), [NO_FIGURE, NO_FIGURE, NO_FIGURE, NO_FIGURE], 'not loaded or not listed: a dash')
assert.equal(NO_FIGURE, '—')
assert.equal(salesCellText(figure, 'netSold', money), '0', 'a real zero from the Worker is a real zero')
assert.equal(salesCellText(figure, 'revenue', money), '$0.00/0')
assert.equal(salesCellText({ id: 5, qty_sold: 12.5, revenue_usd: 30.456, revenue_khr: 124000, cogs_usd: 10, cogs_khr: 41000, profit_usd: 20.456 }, 'netSold', money), '12.5')
assert.equal(salesCellText({ id: 5, qty_sold: 12, revenue_usd: 30, revenue_khr: 124000, cogs_usd: 10, cogs_khr: 41000, profit_usd: 20 }, 'cogs', money), '$10.00/41000')
assert.equal(salesCellText({ id: 5, qty_sold: 12, revenue_usd: 30, profit_usd: 20 }, 'revenue', money), '$30.00', 'riel absent: the dollar figure only')
assert.deepEqual((['netSold', 'revenue', 'cogs', 'profit'] as const).map(key => salesCellText({ id: 5 }, key, money)), [NO_FIGURE, NO_FIGURE, NO_FIGURE, NO_FIGURE], 'a key the Worker did not send (no cost grant) is a dash, never 0')
assert.equal(salesCellText({ id: 5, qty_sold: Number.NaN, revenue_usd: Number.NaN }, 'netSold', money), NO_FIGURE)
assert.equal(salesCellText({ id: 5, qty_sold: '3' as never }, 'netSold', money), NO_FIGURE, 'a string is not a figure')
const partialCost = { id: 5, qty_sold: 3, revenue_usd: 9, cogs_usd: 4, cogs_khr: 16000, cogs_unknown_lines: 1, profit_usd: 5 }
assert.equal(salesCellText(partialCost, 'cogs', money), NO_FIGURE, 'COGS of a row with an unknown-cost line would be partial: a dash')
assert.equal(salesCellText(partialCost, 'profit', money), NO_FIGURE)
assert.equal(salesCellText(partialCost, 'revenue', money), '$9.00', 'revenue is not affected by an unknown cost')

assert.deepEqual(indexSalesFigures({ items: [{ id: 1, qty_sold: 2 }, { id: 'x' }, null, { id: 3 }] }) && Object.keys(indexSalesFigures({ items: [{ id: 1, qty_sold: 2 }, { id: 'x' }, null, { id: 3 }] })!), ['1', '3'])
assert.equal(indexSalesFigures({}), null)
assert.equal(indexSalesFigures(null), null)

// ---- the wiring (source pins: what the screen does with the above)
const page = fs.readFileSync(new URL('../src/components/inventory/InventoryChecksPage.tsx', import.meta.url), 'utf8')
const hook = fs.readFileSync(new URL('../src/components/inventory/useInventorySalesFigures.ts', import.meta.url), 'utf8')
const transport = fs.readFileSync(new URL('../src/api/inventoryChecksTransport.ts', import.meta.url), 'utf8')
assert.match(page, /access\.fields\.sales \? salesColumnsFor\(/, 'sales columns exist only for a viewer with the sales field')
assert.match(page, /useColumnPreferences\(salesColumnsSurfaceKey\(user\?\.id\), SALES_COLUMNS/, 'the shared column storage under the list\'s own key')
assert.match(page, /failed=\{salesFigures\.failed && !salesFigures\.denied\}/, 'a refused field shows dashes and no Retry')
assert.match(page, /salesIdsOf\(listMode \? visibleProducts : \[\]\)/, 'only the products of the page on screen')
assert.doesNotMatch(page, /salesFigures=1|salesFiguresParam/, 'the list request is untouched')
assert.match(transport, /\$\{base\}\/sales-figures/)
assert.match(hook, /controller\.abort\(\)/, 'an older answer is aborted')
assert.match(hook, /isCurrentAnswer\(current\.key, keyRef\.current\)/, 'an older answer never overwrites a newer one')
assert.match(hook, /Number\(answer\.days\) !== current\.days/, 'another period\'s answer is refused')
assert.match(hook, /inventory_check_field_hidden/)

const en = JSON.parse(fs.readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const km = JSON.parse(fs.readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>
for (const key of ['inventory_check_col_profit', 'inventory_check_sales_days_short', 'inventory_check_sales_period_30', 'inventory_check_sales_period_90', 'inventory_check_sales_period_365', 'inventory_check_sales_failed', 'inventory_check_col_net_sold', 'revenue', 'cogs', 'columns', 'reset', 'period', 'retry']) {
  assert.ok(en[key] && km[key], `${key} exists in both packs`)
}
assert.match(en.inventory_check_sales_days_short, /\{days\}/)
assert.match(km.inventory_check_sales_days_short, /\{days\}/)

console.log('PASS inventory check sales columns: config, request, stale rule, dash rule, wiring pins')
