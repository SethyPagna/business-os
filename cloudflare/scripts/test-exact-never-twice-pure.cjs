'use strict'
// Nothing is counted twice and nothing is left out: the pages 1 to n of a list hold every row once, in one order, whatever the size of a page; an export holds every row of its
// filter once; and the parts of a figure (days, branches, cashiers, ways to pay, hours, customers) add up to the whole. On the large made-up shop (8,652 products, 15,850 sales),
// where many rows share a date, a total or a name. Synthetic data only.
//   node scripts/test-exact-never-twice-pure.cjs [part of an address]
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createExactWorld } = require('./harness/exact-world.cjs')
const { largeShop, LIVE } = require('./same-answers/shops.cjs')
const { ADMIN } = require('./read-budget/seed.cjs')

const only = process.argv[2]
const WEEK = 'startDate=2026-12-25&endDate=2026-12-31', DAYS = 'startDate=2026-12-29&endDate=2026-12-31', MONTH = 'startDate=2026-12-02&endDate=2026-12-31'
const each = (list, make) => list.flatMap(make)
const both = (names) => each(names, (name) => [`${name}_asc`, `${name}_desc`])

// ---------------------------------------------------------------- the lists: address, name of the page size, two sizes, what the rows are called, filters
const LISTS = [
  { url: '/api/sales', size: 'limit', sizes: [40, 170], total: (world, q) => world.get(`/api/sales/stats?${q}`).then((a) => a.total_count),
    asks: each(['date', 'total', 'customer', 'cashier', 'status', 'receipt'], (s) => ['asc', 'desc'].map((d) => `${DAYS}&sortBy=${s}&sortDir=${d}`)).concat([`${WEEK}&status=awaiting_payment`, `${WEEK}&branchId=1`, `${DAYS}&search=product`]) },
  { url: '/api/customers', size: 'pageSize', sizes: [90, 200], asks: each(['created', 'name'], (s) => ['asc', 'desc'].map((d) => `sort=${s}&dir=${d}`)).concat(['sort=created&dir=desc&includePoints=1', 'sort=name&dir=asc&search=customer+1']) },
  { url: '/api/suppliers', size: 'pageSize', sizes: [7, 50], asks: ['sort=created&dir=desc', 'sort=name&dir=asc'] },
  { url: '/api/delivery-contacts', size: 'pageSize', sizes: [3, 50], asks: ['sort=created&dir=desc', 'sort=name&dir=asc'] },
  { url: '/api/products/search', size: 'pageSize', sizes: [60, 100], most: 25, asks: [...both(['name', 'created']).map((s) => `sort=${s}`), 'stockState=low', 'stockState=out', 'search=serum&searchMode=AND', 'surface=pos&sort=name_asc'] },
  { url: '/api/inventory-checks/list', size: 'pageSize', sizes: [60, 100], most: 25, asks: ['groupBy=checked', 'groupBy=category', 'sortBy=name'] },
  { url: '/api/inventory/products/search', size: 'pageSize', sizes: [60, 100], most: 25, asks: ['', 'search=serum'] },
  { url: '/api/branches/1/stock', size: 'pageSize', sizes: [60, 100], most: 25, asks: ['', 'stockState=low'] },
  { url: '/api/portal/catalog/products/search', size: 'pageSize', sizes: [24, 50], most: 25, asks: ['initial=all', 'sort=name_desc', 'sort=price_asc', 'sort=price_desc', 'view=brand', 'view=category'] },
  { url: '/api/products/stock-ledger', size: 'pageSize', sizes: [45, 100], most: 25, asks: ['', DAYS, `${WEEK}&view=in`, `${WEEK}&view=out`, `${WEEK}&branchId=1`, 'supplierId=45'] },
  { url: '/api/inventory/movements', size: 'pageSize', sizes: [45, 100], most: 25, asks: ['', DAYS] },
  { url: '/api/fees', size: 'limit', sizes: [40, 200], offset: true, rows: (a) => a.fees, key: (r) => `${r.source ?? ''}${r.id}${r.sale_id ?? ''}`, asks: ['source=all&from=2026-12-02&to=2026-12-31', 'source=all&from=2026-12-02&to=2026-12-31&branch_id=1', 'source=fees'] },
  { url: '/api/files', size: 'pageSize', sizes: [20, 50], asks: ['mediaType=all'] },
  { url: '/api/inventory-checks/sessions', size: 'pageSize', sizes: [2, 50], asks: [''] },
  { url: '/api/system/audit-logs', size: 'pageSize', sizes: [40, 100], most: 25, next: (a) => (a.hasMore ? `cursor=${encodeURIComponent(a.nextCursor)}` : null), asks: ['', DAYS] },
]
// ---------------------------------------------------------------- the exports: how the next part is asked, and the rows the database holds for the filter
const day = (column) => `date(datetime(${column}),'+7 hours')`
const after = (a) => (a.has_more ? `snapshotMaxId=${a.snapshot_max_id}&afterCreatedAt=${encodeURIComponent(a.next_cursor.created_at)}&afterId=${a.next_cursor.id}` : null)
const inMonth = (column) => `${column} BETWEEN '2026-12-02' AND '2026-12-31'`
const EXPORTS = [
  { url: `/api/sales/export?${WEEK}&pageSize=90`, rows: (a) => a.sales.filter((r) => r.receipt_number), key: (r) => r.receipt_number, next: after, total: (a) => a.total_matching, count: `SELECT COUNT(*) AS n FROM sales WHERE ${day('created_at')} BETWEEN '2026-12-25' AND '2026-12-31'` },
  { url: `/api/reports/business-summary/sales?${MONTH}&pageSize=300`, rows: (a) => a.rows, next: after, count: `SELECT COUNT(*) AS n FROM sales WHERE sale_status<>'cancelled' AND ${inMonth(day('created_at'))}` },
  { url: `/api/reports/business-summary/returns?${MONTH}&pageSize=20`, rows: (a) => a.rows, next: after, count: `SELECT COUNT(*) AS n FROM returns WHERE COALESCE(status,'completed')<>'cancelled' AND ${inMonth(day('created_at'))}` },
  { url: `/api/reports/business-summary/expenses?${MONTH}&pageSize=40`, rows: (a) => a.rows, next: after, count: `SELECT COUNT(*) AS n FROM fees WHERE ${inMonth('fee_date')}` },
  { url: `/api/returns/export?${MONTH}&limit=20`, rows: (a) => a.rows, next: (a) => (a.nextCursor ? `cursor=${encodeURIComponent(a.nextCursor)}&snapshotToken=${a.snapshotToken}&total=${a.total}` : null), total: (a) => a.total, count: `SELECT COUNT(*) AS n FROM returns WHERE ${inMonth(day('created_at'))}` },
  { url: '/api/customers/export?limit=300', rows: (a) => a.items, next: (a) => (a.next_after ? `after=${a.next_after}` : null), count: 'SELECT COUNT(*) AS n FROM customers' },
  { url: '/api/suppliers/export?limit=20', rows: (a) => a.items, next: (a) => (a.next_after ? `after=${a.next_after}` : null), count: 'SELECT COUNT(*) AS n FROM suppliers' },
  { url: '/api/delivery-contacts/export?limit=5', rows: (a) => a.items, next: (a) => (a.next_after ? `after=${a.next_after}` : null), count: 'SELECT COUNT(*) AS n FROM delivery_contacts' },
]
// ---------------------------------------------------------------- the parts of a figure (couriers and products hold a part of the sales only)
const SUMS = ['tx_count', 'gross_sales_usd', 'store_discount_usd', 'membership_discount_usd', 'item_discount_usd', 'net_sales_usd', 'tax_usd', 'delivery_usd', 'refund_usd', 'revenue_usd', 'pending_revenue_usd', 'not_paid_owed_usd', 'collected_total_usd', 'cost_usd', 'profit_usd']
const PARTS = ['branch', 'cashier', 'customer', 'payment_method', 'hour', 'weekday'].map((by) => `/api/reports/grouped?limit=1000&by=${by}`).concat(['day', 'week', 'month'].map((g) => `/api/reports/periods?granularity=${g}`))

const said = [], problem = (text) => said.push(text)
const repeated = (list) => { const seen = new Set(), twice = new Set(); for (const one of list) { if (seen.has(one)) twice.add(one); seen.add(one) } return [...twice] }
/** All pages of one list, one after the other. */
async function pages(world, list, ask, size, plant) {
  const rows = list.rows ?? ((a) => (Array.isArray(a) ? a : a.items)), key = list.key ?? ((r) => r.id), out = []
  let total = null, extra = ''
  for (let page = 1; page <= (list.most ?? 60); page += 1) {
    const answer = await world.get(`${list.url}?${ask}${ask ? '&' : ''}${list.size}=${size}${list.offset ? `&offset=${(page - 1) * size}` : list.next ? extra : `&page=${page}`}`)
    const got = rows(answer)
    out.push(...got.map(key)); if (answer.total != null) total = answer.total
    if (list.next) { const next = list.next(answer); if (!next) return { out, total, whole: true }; extra = `&${next}` } else if (!got.length || (list.offset || Array.isArray(answer) ? got.length < size : page >= (answer.totalPages ?? Math.ceil(total / size)))) return { out: plant ? plant(out) : out, total, whole: true }
  }
  return { out: plant ? plant(out) : out, total, whole: false }
}
async function list(world, one, plant) {
  for (const ask of one.asks) {
    const [small, large] = [await pages(world, one, ask, one.sizes[0], plant), await pages(world, one, ask, one.sizes[1])]
    const name = `${one.url}?${ask}`, twice = repeated(small.out).concat(repeated(large.out))
    if (twice.length) problem(`${name}: ${twice.length} rows stand on two pages, for example ${twice.slice(0, 3).join(', ')}`)
    const length = Math.min(small.out.length, large.out.length), at = small.out.slice(0, length).findIndex((id, i) => id !== large.out[i])
    if (at >= 0) problem(`${name}: with ${one.sizes[0]} rows a page, row ${at + 1} is ${small.out[at]}, with ${one.sizes[1]} it is ${large.out[at]}`)
    if (small.whole && large.whole && small.out.length !== large.out.length) problem(`${name}: ${small.out.length} rows with ${one.sizes[0]} a page, ${large.out.length} with ${one.sizes[1]}`)
    const total = one.total ? await one.total(world, ask) : null
    if (total != null && small.whole && total !== small.out.length) problem(`${name}: the header says ${total}, the pages hold ${small.out.length}`)
    counts.lists += 1; counts.rows += small.out.length + large.out.length
    if (!small.out.length) counts.empty.push(name)
  }
}
async function exported(world, one) {
  const keys = []; let extra = '', total = null
  for (let part = 0; part < 200; part += 1) {
    const answer = await world.get(one.url + extra); keys.push(...one.rows(answer).map(one.key ?? ((r) => r.id))); if (one.total) total = one.total(answer)
    const next = one.next(answer); if (!next) break
    extra = `&${next}`
  }
  const wanted = world.row(one.count).n, different = new Set(keys).size
  if (different !== keys.length) problem(`${one.url}: ${keys.length - different} rows are written twice, for example ${repeated(keys).slice(0, 3).join(', ')}`)
  if (different !== wanted) problem(`${one.url}: ${different} rows in the file, ${wanted} in the shop`)
  if (total != null && total !== wanted) problem(`${one.url}: the file says ${total}, ${wanted} in the shop`)
  counts.exports += 1; counts.rows += keys.length
}
async function parts(world) {
  const units = (value) => Math.round(Number(value ?? 0) * 1e4)
  for (const [name, range] of [['one day', 'startDate=2026-12-30&endDate=2026-12-30'], ['a month', MONTH], ['a month, one branch', `${MONTH}&branchId=1`]]) {
    const whole = (await world.get(`/api/reports/overview?${range}`)).sales.totals
    for (const url of PARTS) {
      const { rows, total_groups: groups, truncated, totals } = await world.get(`${url}&${range}`)
      if (groups > rows.length && !truncated) problem(`${url}, ${name}: ${rows.length} of ${groups} parts, and it is not said`)
      for (const field of SUMS) {
        if (!rows.length || !(field in rows[0])) continue
        const sum = truncated ? units(totals[field]) : rows.reduce((all, row) => all + units(row[field]), 0) // a list that is cut short tells the whole beside it
        if (Math.abs(sum - units(whole[field])) > 50) problem(`${url}, ${name}: the parts of ${field} add up to ${sum / 1e4}, the whole is ${whole[field]}`)
        counts.sums += 1
      }
    }
  }
}

const counts = { lists: 0, exports: 0, sums: 0, rows: 0, empty: [] }
async function main() {
  const folder = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'never-twice-'))
  const { database } = await largeShop(path.resolve(__dirname, '..'), path.join(folder, 'shop.sqlite'))
  const world = await createExactWorld({ database, bindings: { PLAN_TIER: 'paid' } })
  try {
    world.setSwitches([...LIVE, 'expense_reads']); world.fresh()
    world.get = async (url) => { const answer = await world.send('GET', url, undefined, { as: ADMIN.username }); if (answer.status !== 200) throw new Error(`${url}: ${answer.status} ${answer.text.slice(0, 200)}`); return answer.json }
    const failed = async (what, work) => { try { await work() } catch (error) { problem(`${what}: ${error.message}`) } }
    for (const one of LISTS) if (!only || one.url.includes(only)) await failed(one.url, () => list(world, one))
    for (const one of EXPORTS) if (!only || one.url.includes(only)) await failed(one.url, () => exported(world, one))
    if (!only || 'parts'.includes(only)) await failed('parts', () => parts(world))
    const found = said.splice(0)
    if (!only) { // planted: a row twice, a row missing and two rows changed in order are each reported
      const one = { ...LISTS[2], asks: LISTS[2].asks.slice(0, 1) }
      for (const [name, plant, words] of [['a row twice', (l) => [...l, l[0]], /two pages/], ['a row missing', (l) => l.slice(0, -1), /rows with/], ['another order', (l) => [l[1], l[0], ...l.slice(2)], /row 1 is/]]) {
        await list(world, one, plant); assert.ok(said.splice(0).some((text) => words.test(text)), `the check does not see ${name}`)
      }
    }
    console.log(`${counts.lists} lists walked page by page, ${counts.exports} exports, ${counts.sums} sums of parts, ${counts.rows} rows${counts.empty.length ? `; without a row: ${counts.empty.join(' ; ')}` : ''}`)
    for (const text of found) console.log(`NOT RIGHT  ${text}`)
    assert.equal(found.length, 0)
    console.log('PASS every row once, every part once')
  } finally { world.dispose(); fs.rmSync(folder, { recursive: true, force: true }) }
}
main().catch((error) => { console.error(error.code === 'ERR_ASSERTION' ? error.message : error); process.exit(1) })
