// Read switch website_list_walk on a real local Worker with the read-budget catalogue: what each website list costs with it off and on, first and from the kept order, with the same bytes.
//
// Pinned: the opening and an unfiltered list read less than a third of what they did, a page from the kept order less than a twentieth, a chosen brand, category or letter less than it did.
//
// Run: node scripts/test-website-list-native.cjs
'use strict'
const assert = require('node:assert/strict')
const { bootWorld } = require('./read-budget/world.cjs')

const search = (rest) => `/api/portal/catalog/products/search?pageSize=24${rest}`
// [label, url, taken from an order that an earlier line kept]
const ASKED = [
  ['the opening', '/api/portal/bootstrap', false], ['page 1', search('&page=1'), true], ['page 2', search('&page=2'), true], ['page 200', search('&page=200'), true],
  ['lowest price first', search('&view=all&sort=price_asc'), false], ['by category', search('&view=category'), false],
  ['a brand', search('&brand=Brand%207'), false], ['its page 2', search('&brand=Brand%207&page=2'), true], ['a category', search('&category=Category%203'), false], ['its page 5', search('&category=Category%203&page=5'), true],
  ['a letter', search('&initial=B'), false], ['a branch', search('&branchId=1'), false], ['the menus', '/api/portal/catalog/meta', false], ['a typed word', search('&q=serum'), false],
]

async function main() {
  const off = await bootWorld({ tier: 'paid' }), on = await bootWorld({ tier: 'paid', switches: { website_list_walk: 'on' } })
  const table = []
  try {
    for (const [label, url, kept] of ASKED) {
      const [before, after] = [await off.send('GET', url, undefined, { cookie: null }), await on.send('GET', url, undefined, { cookie: null })]
      assert.deepEqual([before.status, after.status], [200, 200], `${label}: ${after.text.slice(0, 200)}`)
      assert.equal(after.text, before.text, `${label}: same bytes`)
      table.push({ label, off: before.rr, on: after.rr, 'questions off': before.calls, 'questions on': after.calls, kept })
    }
  } finally { await off.dispose(); await on.dispose() }
  console.table(table)
  const of = (label) => table.find((row) => row.label === label)
  for (const label of ['the opening', 'lowest price first', 'by category', 'a branch']) assert.ok(of(label).on * 3 < of(label).off, `${label}: ${of(label).off} -> ${of(label).on}`)
  for (const row of table) {
    if (row.kept) assert.ok(row.on * 20 < of('lowest price first').off, `${row.label} from the kept order: ${row.on}`)
    if (row.label !== 'a typed word') assert.ok(row.on < row.off, `${row.label}: ${row.off} -> ${row.on}`)
    assert.ok(row['questions on'] <= row['questions off'] + 3, `${row.label}: ${row['questions off']} -> ${row['questions on']} questions`)
  }
  console.log('PASS test-website-list-native')
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1) })
