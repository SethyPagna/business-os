import assert from 'node:assert/strict'
import fs from 'node:fs'
import { INVENTORY_COLUMNS } from '../src/components/inventory/config/inventoryTableColumns.ts'

// Consistency sweep, 27 Dec 2026: the Inventory lists read like Products. One shared heading look, price before cost, and no branch choice for a shop with one branch.
const source = (name: string) => fs.readFileSync(new URL(`../src/components/inventory/${name}`, import.meta.url), 'utf8')

const keys = INVENTORY_COLUMNS.map(column => column.key)
assert.ok(keys.indexOf('price') < keys.indexOf('cost'), `price, then cost (${keys.join(' ')})`)

for (const name of ['InventoryProductsSurface.tsx', 'InventoryMovementsSurface.tsx']) {
  const code = source(name)
  for (const table of code.match(/<table [^>]*>/g) ?? []) assert.ok(/table-bordered|list-table/.test(table), `${name}: a table takes the shared look (${table})`)
  for (const head of code.match(/<thead[^>]*>\s*<tr[^>]*>/g) ?? []) assert.ok(!/bg-/.test(head), `${name}: no heading paints its own band (${head.replace(/\s+/g, ' ')})`)
}

const page = source('Inventory.tsx')
assert.equal(page.match(/branches\.length > 0 /g), null, 'a branch choice only when there is more than one branch')

assert.ok(!/>Activity<|>Activity<\/th>/.test(source('InventoryMovementsSurface.tsx')), 'the movements heading is said in the viewer\'s language')
assert.ok(!page.includes('ariaLabel="Inventory search"'), 'and so is the search box name')

console.log('inventoryListLook passed: shared heading, price before cost, branch choice only for several branches')
