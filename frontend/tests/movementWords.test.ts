// Stored movement text shown in plain words (owner's picture of 27 Dec 2026).
//
// Run: node tests/movementWords.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { movementImportId, movementReasonWords } from '../src/utils/movementWords.ts'
import { signedMovementQuantity, translateMovementRowType } from '../src/components/inventory/movementGroups.ts'

const pack = (lang: string) => JSON.parse(fs.readFileSync(new URL(`../src/lang/${lang}.json`, import.meta.url), 'utf8')) as Record<string, string>
const en = pack('en')
const km = pack('km')
const t = (key: string) => en[key]

assert.equal(movementReasonWords('Sale status changed from awaiting_payment to completed', t), 'Status Not Paid → Completed')
assert.equal(movementReasonWords('Sale status changed from awaiting_payment to completed', (key) => km[key]), `${km.reason_sale_status.split('{')[0]}${km.status_awaiting_payment.replace(/^[^\p{L}]+/u, '')} → ${km.status_completed}`)
assert.equal(movementReasonWords('Sale cancellation reverted (back to awaiting_delivery)', t), 'Cancellation undone (Awaiting Delivery)')
const job = '6dae0fc3-5448-4a22-a939-0123456789ab'
for (const stored of [`Unified stock import ${job}, row 4`, `Unified stock import ${job}, group A-1, row 12`, `Unified stock import ${job}, group 20260901`]) {
  assert.equal(movementReasonWords(stored, t), 'Imported from a file', stored)
  assert.equal(movementImportId(stored), job)
}
assert.equal(movementReasonWords(`Unified stock import ${job}, row 4 · free goods`, t), 'Imported from a file · free goods', 'a note after the row stays')
assert.equal(movementReasonWords('Authoritative Item Export reconciliation 2026-09-02', t), "Matched with the old system's list")
for (const own of ['Damaged box', 'Sale cancelled (Customer changed mind)', '', 'status changed from a to b']) {
  assert.equal(movementReasonWords(own, t), own, 'a person\'s own words are left alone')
  assert.equal(movementImportId(own), '')
}
console.log('PASS stored reasons read as words in both packs')

assert.equal(translateMovementRowType({ movement_type: 'reconciliation_add' }, t), en.add_stock)
assert.equal(translateMovementRowType({ movement_type: 'reconciliation_remove' }, t), en.remove_stock)
console.log('PASS the reconciliation types use the add and remove words')

// The page's words and figures agree with the server's one rule for which way a row moved stock (movementIsOutSql).
const server = fs.readFileSync(new URL('../../cloudflare/src/lib/stockLedgerQuery.ts', import.meta.url), 'utf8')
const outTypes = [...server.match(/export const LEDGER_OUT_TYPES = \[([\s\S]*?)\] as const/)![1].matchAll(/'([a-z_]+)'/g)].map((match) => match[1])
const belowZero = [...server.match(/export function movementIsOutSql[\s\S]*?movement_type IN \(('[a-z_', ]+')\) AND COALESCE\(\$\{movement\}\.quantity, 0\) < 0/)![1].matchAll(/'([a-z_]+)'/g)].map((match) => match[1])
assert.ok(outTypes.includes('reconciliation_remove') && outTypes.includes('delete') && belowZero.includes('adjustment') && belowZero.includes('damage_reversal'))
const serverOut = (type: string, quantity: number) => outTypes.includes(type) || (belowZero.includes(type) && quantity < 0)
const types = [...outTypes, ...belowZero, 'add', 'purchase', 'return', 'set', 'transfer_in', 'row_move_in', 'move_in', 'reconciliation_add', 'csv_import', 'in']
for (const type of types) for (const quantity of [5, -5]) {
  assert.equal(signedMovementQuantity(type, quantity), serverOut(type, quantity) ? -5 : 5, `${type} ${quantity}: the page's sign is the server's`)
  const label = translateMovementRowType({ movement_type: type }, t)
  if (label === en.add_stock) assert.ok(!serverOut(type, quantity), `${type} ${quantity} says Add Stock but moves stock out`)
  if (label === en.remove_stock && quantity > 0) assert.ok(serverOut(type, quantity), `${type} says Remove Stock but moves stock in`)
}
console.log('PASS words and signs agree with the server\'s Out rule')
