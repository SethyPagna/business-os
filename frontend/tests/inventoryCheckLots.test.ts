import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'
import { parseCountDraft, serializeCountDraft } from '../src/components/inventory/inventoryCheckCountDrafts.ts'
import { countCheck, countDiffers, countsByTotal, incompleteLotAnswers, lotsSeenNow,lotCountOf, lotLines, lotTotals, splitSubmission, staleLotFigures, stockedDatesOf, submissionLineCost, uncountedDates, type LotDraft } from '../src/components/inventory/inventoryCheckLots.ts'
import { patchWiredLots, patchWiredRaw, setToAmount, wiredListParams, wiredResult, type WiredList } from '../src/components/inventory/inventoryWired.ts'
import type { InventoryCheckProduct } from '../src/types/inventoryChecks.ts'

// INV-B S5: counts typed per received date and the direct Set from a row (INVENTORY-REPLAN rev. 2 sections 2.6, 2.7).
// Pure rules first (the 05a red case among them), then the wired page's patch (a Set reads no page), then the mounted row.

// ---- a count by date that skips a stocked date (review finding 4): found on the screen, before any request ----
{
  const rows = [{ batchId: 7, receivedAt: '2026-10-01', expiry: null, quantity: 5 }, { batchId: 9, receivedAt: '2026-10-09', expiry: null, quantity: 3 }, { batchId: 11, receivedAt: '2026-08-01', expiry: null, quantity: 0 }]
  const stocked = stockedDatesOf({ lot_rows: rows })
  assert.deepEqual(stocked, [{ batchId: 7, receivedAt: '2026-10-01' }, { batchId: 9, receivedAt: '2026-10-09' }], 'only dates that hold stock count (the server counts quantity above 0)')
  assert.equal(stockedDatesOf({}), undefined, 'a row whose dates are not loaded cannot say')
  assert.equal(stockedDatesOf({ lot_rows: rows, lots_more: true }), undefined, 'a product with more dates than one count carries is exempt, as on the server')
  assert.equal(stockedDatesOf({ lot_rows: rows, lots_stale: true }), undefined, 'dates that may be out of date are left to the server')
  assert.deepEqual(uncountedDates(stocked, { '7': { count: '4', seen: 5 } }).map(date => date.batchId), [9], 'one date typed, one skipped')
  assert.deepEqual(uncountedDates(stocked, { '7': { count: '4', seen: 5 }, '9': { count: '3', seen: 3 } }), [], 'every stocked date named')
  assert.deepEqual(uncountedDates(stocked, { '7': { count: '4', seen: 5 }, '9': { count: '', seen: 3 } }).map(date => date.batchId), [9], 'a blank is not a count')
  assert.deepEqual(uncountedDates(stocked, { '7': { count: 'x', seen: 5 }, '9': { count: '3', seen: 3 } }).map(date => date.batchId), [7], 'a mistyped figure is not a count')
  assert.deepEqual(uncountedDates(stocked, { '7': { count: '0', seen: 5 }, '9': { count: '0', seen: 3 } }), [], 'a typed 0 is a count')
  assert.deepEqual(uncountedDates(undefined, { '7': { count: '4', seen: 5 } }), [], 'nothing known, nothing missing: the server stays the backstop')
}

// ---- the list never shows a difference against part of the stock (owner, 24 Dec) ----
{
  const dateRow = (batchId: number, quantity: number) => ({ batchId, receivedAt: '2026-10-01', expiry: null, quantity })
  const product = { quantity: 16, lot_rows: [dateRow(1, 6), dateRow(2, 10)] }
  const typed = (first?: string, second?: string, seen: [number, number] = [6, 10]): LotDraft => ({ ...(first === undefined ? {} : { '1': { count: first, seen: seen[0] } }), ...(second === undefined ? {} : { '2': { count: second, seen: seen[1] } }) })
  const at = (count: string, lots?: LotDraft, row: Parameters<typeof countCheck>[0] = product) => countCheck(row, { count, lots })
  assert.deepEqual(at('15'), { kind: 'done', difference: -1, datesDiffer: false }, 'one total, no dates')
  assert.deepEqual(at('', typed('15')), { kind: 'no_total' }, 'the total is never the sum of the dates')
  assert.deepEqual(at('15', typed('15')), { kind: 'left', left: 1 }, 'adds up, but a stocked date was not looked at')
  assert.deepEqual(at('15', typed('15', '0')), { kind: 'done', difference: -1, datesDiffer: true })
  assert.deepEqual(at('15', typed('6', '1')), { kind: 'missing', by: 8 })
  assert.deepEqual(at('15', typed('6')), { kind: 'missing', by: 9 }, 'too few is said before the blank date')
  assert.deepEqual(at('15', typed('8', '8')), { kind: 'too_many', by: 1 })
  assert.deepEqual(at('16', typed('7', '9')), { kind: 'done', difference: 0, datesDiffer: true }, 'equal totals, different dates')
  assert.deepEqual(at('16', typed('6', '10')), { kind: 'done', difference: 0, datesDiffer: false })
  assert.deepEqual(at('16', typed('x', '10')), { kind: 'invalid' }, 'a mistyped figure gives no number')
  assert.deepEqual(at('25', typed('15', '10'), { quantity: 26, lot_rows: [dateRow(1, 16), dateRow(2, 10)] }), { kind: 'moved' }, 'shown 6, the date holds 16 now')
  assert.deepEqual(at('25', typed('15', '10'), { quantity: 20, lot_rows: product.lot_rows }), { kind: 'moved' }, 'the dates no longer add up to Now')
  assert.deepEqual(at('15', typed('15'), { quantity: 16 }), { kind: 'unknown' }, 'dates not loaded')
  assert.deepEqual(at('15', typed('15'), { ...product, lots_stale: true }), { kind: 'unknown' }, 'dates that may be out of date')
  assert.deepEqual(at('15', typed('6'), { ...product, lots_more: true }), { kind: 'missing', by: 9 }, 'the dates must add up even when the row cannot list them all')
  assert.deepEqual(at('25', typed('15', '10'), { ...product, quantity: null }), { kind: 'unknown' }, 'no Now to compare with')
  assert.equal(at('0.3', typed('0.1', '0.2', [0.1, 0.2]), { quantity: 0.3, lot_rows: [dateRow(1, 0.1), dateRow(2, 0.2)] }).kind, 'done', 'decimal noise is not a gap')
  // A figure typed on an empty date counts into the sum; the dates to count are still the stocked ones.
  const withEmpty = { quantity: 16, lot_rows: product.lot_rows, empty_lot_rows: [dateRow(3, 0)] }
  assert.deepEqual(at('8', { ...typed('6'), '3': { count: '2', seen: 0 } }, withEmpty), { kind: 'left', left: 1 })
  assert.deepEqual(at('18', { ...typed('6', '10'), '3': { count: '2', seen: 0 } }, withEmpty), { kind: 'done', difference: 2, datesDiffer: true })
  assert.equal(countDiffers({ count: '16', seen: 16, lots: typed('7', '9') }), true)
  assert.equal(countDiffers({ count: '16', seen: 16, lots: typed('6', '10') }), false)
  assert.equal(countDiffers({ count: '15', seen: 16 }), true)

  // A draft stored before this version wrote the sum of the dates as the count: the dates are kept, the total is asked for.
  const old = parseCountDraft({ v: 1, entries: { '5': { selected: true, count: '16', checked: false, note: '', name: 'A', seen: 16, lots: typed('6', '10') }, '6': { selected: true, count: '3', checked: false, note: '', name: 'B', seen: 4 } } })!
  assert.deepEqual([old.v, old.entries['5'].count, old.entries['5'].lots, old.entries['6'].count], [1, '', typed('6', '10'), '3'])
  assert.equal(parseCountDraft({ v: 1, totals: true, entries: { '5': { selected: true, count: '16', checked: false, note: '', name: 'A', seen: 16, lots: typed('6', '10') } } })!.entries['5'].count, '16', 'a typed total stays')

  assert.equal(countsByTotal(product), false, 'dates that add up are counted by date')
  assert.equal(countsByTotal({ quantity: 11, lot_rows: [dateRow(1, 5), dateRow(2, 3)] }), true, 'units on no date')
  assert.equal(countsByTotal({ quantity: 16, lot_rows: [dateRow(1, 6), dateRow(2, 14)] }), true, 'dates above the branch')
  assert.equal(countsByTotal({ quantity: 0.3, lot_rows: [dateRow(1, 0.1), dateRow(2, 0.2)] }), false, 'decimal noise is not a gap')
  assert.equal(countsByTotal({ ...product, lots_more: true }), true, 'more dates than the row carries')
  assert.equal(countsByTotal(product, { totalOnly: true }), true, 'the server said so')
  assert.equal(countsByTotal({ quantity: 11, lot_rows: [dateRow(1, 5)], lots_stale: true }), false, 'a stale row is read before it is judged')
  assert.equal(countsByTotal({ quantity: 11 }), false, 'dates not loaded: nothing to judge')

  assert.deepEqual(lotsSeenNow(product, typed('15', '10', [4, 10])), typed('15', '10'), '"Count is right" takes the figures the dates hold now; the counts stay')
  assert.deepEqual(lotsSeenNow({ ...withEmpty, quantity: 6, lot_rows: [dateRow(1, 6)], empty_lot_rows: [dateRow(2, 0)] }, typed('6', '1')), typed('6', '1', [6, 0]), 'a date that holds nothing now was shown 0')
  assert.equal(lotsSeenNow({ quantity: 16 }, typed('15')), undefined, 'a row that cannot say leaves them')
}

// ---- no refusal tells the counter to press "Matches stock": that replaces the figures they typed ----
{
  const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
  const packs = { en: JSON.parse(source('lang/en.json')), km: JSON.parse(source('lang/km.json')) } as Record<string, Record<string, string>>
  for (const key of ['inventory_check_error_lots_incomplete', 'inventory_check_lots_uncounted']) {
    for (const [name, pack] of Object.entries(packs)) assert.ok(!/Matches stock|ត្រូវនឹងស្តុក/i.test(pack[key]), `${name} ${key}: ${pack[key]}`)
    const file = key === 'inventory_check_lots_uncounted' ? 'components/inventory/InventoryChecksPage.tsx' : 'components/inventory/inventoryCheckRefusals.ts'
    assert.ok(source(file).includes(`'${packs.en[key]}'`), `the fallback of ${key} is the English pack's text`)
  }
}

// ---- typed text and totals ----------------------------------------------------------------------------------------------------------------------------------
assert.deepEqual(lotCountOf(''), { kind: 'empty' })
assert.deepEqual(lotCountOf(' 4.5 '), { kind: 'valid', value: 4.5 })
assert.deepEqual(lotCountOf('0'), { kind: 'valid', value: 0 }, 'zero is a count a person makes')
assert.deepEqual(lotCountOf('-1'), { kind: 'invalid' })
assert.deepEqual(lotCountOf('1e3'), { kind: 'invalid' })
const typed: LotDraft = { '7': { count: '4', seen: 5 }, '8': { count: '', seen: 3 }, '9': { count: '2', seen: 2 } }
assert.deepEqual(lotTotals(typed), { dates: 2, counted: 6, seen: 7, valid: true }, 'a blank date is not counted; the others add up with what they showed')
assert.equal(lotTotals({ '7': { count: 'x', seen: 5 } }).valid, false)
assert.equal(lotTotals({ '1': { count: '0.1', seen: 0.2 }, '2': { count: '0.2', seen: 0.1 } }).counted, 0.3, 'sums are rounded to four decimals, not 0.30000000000000004')

// ---- the dates of a submission line: only typed ones, each with the figure it showed --------------------------------------------------------------------------
assert.deepEqual(lotLines(typed), [{ batchId: 7, scope: 'lot', counted: 4, seen: 5 }, { batchId: 9, scope: 'lot', counted: 2, seen: 2 }])
assert.deepEqual(lotLines({ '8': { count: '', seen: 3 } }), [], 'nothing typed: no date')
assert.deepEqual(lotLines({ '0': { count: '1', seen: 3 } }), [], 'batch 0 is the branch total, never a date line from this screen')

// ---- the Set-to rule, and the 05a red case ----------------------------------------------------------------------------------------------------------------------
// 05a wrote the counted figure as it was (10). The count of 10 was typed against a screen that showed 11 and one sale has since taken stock to 10:
// the Set-to keeps that sale, so it is 9, not 10.
assert.equal(setToAmount(10, 11, 10), 9, '05a red case: now 10, counted 10 against a seen 11 -> Set to 9')
assert.notEqual(setToAmount(10, 11, 10), 10)
assert.equal(setToAmount(10, 11, 11), 10, 'nothing sold since: the counted figure')
assert.equal(setToAmount(2, 11, 3), 0, 'never below zero')

// ---- a refused count carries the figures it found: the rows take them, nothing is read -------------------------------------------------------------------------
const product = { id: 5, name: 'Serum', quantity: 8, lot_rows: [{ batchId: 7, receivedAt: '2026-10-01', expiry: null, quantity: 5 }, { batchId: 9, receivedAt: '2026-10-09', expiry: null, quantity: 3 }] }
const stale = staleLotFigures({ status: 409, code: 'inventory_check_stock_changed', productIds: [5], current: [{ productId: 5, batchId: 7, scope: 'lot', quantity: 4 }] }, [product], 1)
assert.ok(stale)
assert.deepEqual(stale.conflicts, [{ productId: 5, branchId: 1, batchId: 7, current: { lotQuantity: 4, branchQuantity: 7 } }], 'the branch total moves by what the date moved')
assert.deepEqual(stale.changed, [{ productId: 5, name: 'Serum', batchId: 7, receivedAt: '2026-10-01', was: 5, now: 4 }], 'the message can say was and now')
assert.equal(staleLotFigures({ status: 409, code: 'inventory_check_stock_changed', productIds: [5] }, [product], 1), null, 'an older server sends no figures: the page reloads as before')
assert.equal(staleLotFigures({ body: { current: [{ productId: 77, batchId: 7, scope: 'lot', quantity: 1 }] } }, [product], 1), null, 'a product not on this page is not patched')
const twoDates = staleLotFigures({ current: [{ productId: 5, batchId: 7, scope: 'lot', quantity: 4 }, { productId: 5, batchId: 9, scope: 'lot', quantity: 6 }] }, [product], 1)
assert.deepEqual(twoDates?.conflicts.map(entry => entry.current.branchQuantity), [7, 10], 'two dates of one product move the total one after the other')

// ---- F1: one submission carries at most the plan's line cap; the rest waits (the server counts a plain line as 1, a dated line as one per date) ----
const dated = (productId: number, dates: number) => ({ productId, lots: Array.from({ length: dates }, (_, n) => ({ batchId: n + 1 })) })
assert.equal(submissionLineCost(dated(1, 3)), 3); assert.equal(submissionLineCost({}), 1, 'a plain line is one'); assert.equal(submissionLineCost({ lots: [] }), 1, 'and never zero')
const plan = [dated(1, 3), { productId: 2 }, dated(3, 2), dated(4, 1)]
assert.deepEqual(splitSubmission(plan, 6).send.map(line => line.productId), [1, 2, 3], '3 + 1 + 2 = 6 fits, the next would be 7')
assert.deepEqual(splitSubmission(plan, 6).left.map(line => line.productId), [4], 'the rest waits, in order')
assert.deepEqual(splitSubmission(plan, 5).send.map(line => line.productId), [1, 2], 'a whole product or none: 3 + 1 + 2 = 6 is over 5')
assert.deepEqual(splitSubmission(plan, 100), { send: plan, left: [] }, 'under the cap everything goes')
assert.deepEqual(splitSubmission(plan, undefined), { send: plan, left: [] }, 'a cap the page was not told sends everything (the server decides)')
assert.deepEqual(splitSubmission(plan, 2).send.map(line => line.productId), [], 'a first product over the cap alone sends nothing: the page explains instead of sending')
// N5: the product cap (the JavaScript time of one request grows with its products). Both caps hold at once; either alone limits; plain lines (cost 1 each) are limited by products too.
assert.deepEqual(splitSubmission(plan, 100, 2).send.map(line => line.productId), [1, 2], 'two products fit the product cap although the line cap has room')
assert.deepEqual(splitSubmission(plan, 100, 2).left.map(line => line.productId), [3, 4])
assert.deepEqual(splitSubmission(plan, 4, 3).send.map(line => line.productId), [1, 2], 'the line cap (3 + 1 = 4) bites first: both caps are honoured')
assert.deepEqual(splitSubmission(plan, undefined, 3).send.map(line => line.productId), [1, 2, 3], 'the product cap alone limits when no line cap is known')
assert.deepEqual(splitSubmission(plan, undefined, undefined), { send: plan, left: [] })
const plainLines = Array.from({ length: 401 }, (_, index) => ({ productId: index + 1, countedQuantity: 1, seenQuantity: 1, checked: true }))
assert.equal(splitSubmission(plainLines, 400, 40).send.length, 40, 'wired only, 401 plain products: 40 go')
assert.equal(splitSubmission(plainLines, 400, 40).left.length, 361)
assert.equal(splitSubmission(plainLines, 400, undefined).send.length, 400, 'with only the line cap, 400 of 401 plain products go (a plain line costs 1)')
assert.equal(splitSubmission(plainLines, 400, 500).send.length, 400)

// ---- the wired page: a Set patches the row from the answer (the mounted page test counts the requests: none) ------------------------------------------------------------------------------
const list: WiredList = {
  items: [{ id: 5, name: 'Serum', stock_quantity: 8, branch_stock: [{ branch_id: 1, branch_name: 'Main', quantity: 8 }],
    lots: [{ id: 7, received_at: '2026-10-01', branches: [{ branch_id: 1, quantity: 5 }] }, { id: 9, received_at: '2026-10-09', branches: [{ branch_id: 1, quantity: 3 }] }, { id: 11, received_at: '2026-09-01', branches: [{ branch_id: 2, quantity: 4 }] }, { id: 12, received_at: '2026-08-01', branches: [{ branch_id: 1, quantity: 0 }] }] }],
  total: 1, page: 1, pageSize: 20, wired: true,
}
const raw = { list, overlay: new Map(), lots: new Map(), branches: [{ id: 1, name: 'Main' }], branchId: 1, extras: {} }
const before = wiredResult(raw)
assert.deepEqual(before.items[0].lot_rows?.map(row => [row.batchId, row.quantity]), [[7, 5], [9, 3]], 'the rows list the dates this branch holds STOCK on (the empty date 12 is not listed: owner, 14 Nov), not another branch\'s lot')
const patched = patchWiredRaw(raw, { productId: 5, branchId: 1, batchId: 7, after: { lotQuantity: 4, branchQuantity: 7 } })
const after = wiredResult(patched)
assert.equal(after.items[0].quantity, 7, 'the branch figure takes the answer')
assert.deepEqual(after.items[0].lot_rows?.map(row => [row.batchId, row.quantity]), [[7, 4], [9, 3]], 'and so does the date')
assert.equal(wiredResult(raw).items[0].quantity, 8, 'the earlier raw is untouched')
const conflicted = patchWiredRaw(raw, { productId: 5, branchId: 1, batchId: 7, current: { lotQuantity: 2, branchQuantity: 5 } })
assert.deepEqual(wiredResult(conflicted).items[0].lot_rows?.map(row => row.quantity), [2, 3], 'a refusal shows the figures the writer found')
assert.equal(patchWiredRaw(raw, { productId: 99, branchId: 1, batchId: 7, after: { lotQuantity: 0, branchQuantity: 0 } }).list.items[0], raw.list.items[0], 'another product is not touched')

// ---- N4: the row's received dates replaced by the server's word of now (patchWiredLots) --------------------------------------------------------------------------------------------------------
const lotRow = (batchId: number, quantity: number, receivedAt = '2026-11-10') => ({ batchId, receivedAt, expiry: null, quantity })
const arrived = wiredResult(patchWiredLots(raw, 5, { lots: [lotRow(7, 5, '2026-10-01'), lotRow(9, 3, '2026-10-09'), lotRow(21, 4)] })).items[0]
assert.deepEqual(arrived.lot_rows?.map(row => [row.batchId, row.quantity]), [[7, 5], [9, 3], [21, 4]], 'a date that arrived on another device is a row')
assert.equal(arrived.quantity, 12, 'and the branch total moved by what it holds (8 + 4)')
assert.equal(wiredResult(raw).items[0].quantity, 8, 'the earlier raw is untouched')
const gone = wiredResult(patchWiredLots(raw, 5, { lots: [lotRow(7, 5, '2026-10-01')] })).items[0]
assert.deepEqual(gone.lot_rows?.map(row => [row.batchId, row.quantity]), [[7, 5]], 'a date the server no longer lists holds no stock here')
assert.deepEqual(gone.empty_lot_rows?.map(row => row.batchId).sort((a, b) => a - b), [9, 12], 'it moves to the empty dates (beside the one that was already empty), never to the counted ones')
assert.equal(gone.quantity, 5, 'and the total drops by what it held (8 - 3)')
assert.ok(!gone.empty_lot_rows?.some(row => row.batchId === 11), 'a date this branch never held (another branch\'s) does not become an empty date here')
const cut = wiredResult(patchWiredLots(raw, 5, { lots: [lotRow(21, 4)], more: true })).items[0]
assert.equal(cut.lots_more, true, 'a cut answer keeps the row marked as cut'); assert.equal(cut.quantity, 8, 'and cannot say what the total did: left as it is')
assert.deepEqual(cut.lot_rows?.map(row => row.batchId).sort((a, b) => a - b), [7, 9, 21], 'the dates it does not list keep their figures')
const bare = { ...raw, list: { ...list, items: [{ id: 5, name: 'Serum', stock_quantity: 11, branch_stock: [{ branch_id: 1, branch_name: 'Main', quantity: 11 }] }] } }
assert.equal(wiredResult(patchWiredLots(bare, 5, { lots: [lotRow(7, 5), lotRow(9, 3)] })).items[0].quantity, 11, 'a row that carried no dates keeps its total (the dates are what is new)')
assert.equal(patchWiredLots(raw, 99, { lots: [] }), raw, 'a product not on the page is not touched')
// the refusal's list is read defensively (the page must never act on a malformed one)
assert.equal(incompleteLotAnswers({ code: 'inventory_check_lots_incomplete' }), null, 'a refusal with no list')
assert.equal(incompleteLotAnswers({ lots: [{ productId: 'x', lots: [] }, { lots: [] }] }), null, 'entries without a product id are dropped')
assert.deepEqual(incompleteLotAnswers({ lots: [{ productId: 5, lots: [{ batchId: 7, receivedAt: '2026-10-01', expiry: null, quantity: 5 }, { batchId: 'x', quantity: 1 }, { batchId: 9, quantity: 'many' }] }] }),
  [{ productId: 5, lots: [{ batchId: 7, receivedAt: '2026-10-01', expiry: null, quantity: 5, lotCode: null, batchNumber: null }] }], 'rows without a batch id or a number are dropped')

// ---- audit G5, G10, G11, G4b, owner sort: what a row is made of ---------------------------------------------------------------------------------------------------
{
  const tagged = [{ product_id: 5, branch_id: 1, condition_tag: 'expired', quantity: 2 }, { product_id: 5, branch_id: 1, condition_tag: 'damaged', quantity: 1 }, { product_id: 5, branch_id: 2, condition_tag: 'broken', quantity: 9 }]
  const held = wiredResult({ ...raw, list: { ...list, tagged_lots: tagged } }).items[0]
  assert.equal(held.damaged_quantity, 3, 'G5: expired 2 + damaged 1 at the branch are 3 held units (another branch broken units are not)')
  const family = wiredResult({ ...raw, list: { ...list, items: [{ id: 30, name: 'Family', is_group: 1, stock_quantity: 4, branch_stock: [{ branch_id: 1, quantity: 4 }] }, { id: 31, name: 'Child', parent_id: 30, stock_quantity: 4, branch_stock: [{ branch_id: 1, quantity: 4 }] }] } })
  assert.deepEqual(family.items.map(item => [item.id, item.is_group === true, item.checkable]), [[30, true, false], [31, false, true]], 'G11: a family header is not countable, its child is')
  const overlay = new Map([[5, { product_id: 5, last_change_at: null, check: { state: 'ok' as const, counted_quantity: 5, seen_quantity: 5, note: null, at: '2026-11-02T01:00:00.000Z', session_id: 's1', revision: 1, lots: [{ batch_id: 7, scope: 'lot' as const, counted: 5, seen: 5 }] } }]])
  const partly = wiredResult({ ...raw, overlay }).items[0]
  assert.equal(partly.check_difference, 0, 'G4b: one date counted at its own figure is a difference of 0, not -3 against the whole branch')
  assert.equal(wiredResult({ ...raw, overlay: new Map([[5, { ...overlay.get(5)!, check: { ...overlay.get(5)!.check!, lots: undefined } }]]) }).items[0].check_difference, -3, 'without the lines the old comparison stands (5 against 8)')
  assert.deepEqual(partly.check_lines, [{ batch_id: 7, scope: 'lot', counted: 5, seen: 5 }], 'the lines are on the row, so a reload still shows what was typed per date')
  const loose = wiredResult({ ...raw, list: { ...list, items: [{ ...list.items[0], stock_quantity: 11, branch_stock: [{ branch_id: 1, quantity: 11 }] }] } }).items[0]
  assert.equal(loose.unlotted_quantity, 3, 'G10: branch 11 with dates 5 + 3 + 0 leaves 3 units on no received date')
  assert.equal(before.items[0].unlotted_quantity, undefined, 'and a row whose dates add up shows none')
  const cut = wiredResult({ ...raw, list: { ...list, items: [{ ...list.items[0], lots_more: true }] } }).items[0]
  assert.equal(cut.lots_more, true, 'G10: a row whose dates were cut at the plan limit says so'); assert.equal(cut.unlotted_quantity, undefined, 'and claims no unlotted remainder it cannot know')
  // The date order of the checks is the grouping Last checked, never a sort: sortBy=checked is never sent, whatever the status, search or filter beside it.
  for (const extra of [{ checkState: 'issue' }, { checkState: 'ok', query: 'serum' }, { checkState: 'ok', brand: 'A' }, { checkState: '' }, { checkState: 'not_checked' }]) assert.equal(wiredListParams({ sortBy: 'checked', ...extra }).sortBy, 'created', JSON.stringify(extra))
}

// ---- the mounted row: the page never lists received dates by itself; they live in the product's window (read on demand, see inventoryCheckCountPopover.test.ts) -------------------------
const rowProduct: InventoryCheckProduct = { id: 5, name: 'Serum', quantity: 8, check_status: 'not_checked', lot_rows: product.lot_rows }
const harness = await createHarness({})
const live: MountedSurface[] = []
const loadLots = async () => ({ productId: 5, branchId: 1, lots: [{ batchId: 7, receivedAt: '2026-10-01', expiry: null, quantity: 5 }, { batchId: 9, receivedAt: '2026-10-09', expiry: null, quantity: 3 }] })
const base = {
  products: [rowProduct], drafts: { '5': { selected: true, count: '', checked: false, note: '', lots: {} } }, selecting: true, canViewStock: true, canViewCounts: true, t: (key: string) => key,
  onOpenProduct: () => {}, onCount: () => {}, onCause: () => {}, lotCounts: true, loadLots, onLotCount: () => {}, onClear: () => {},
}
const mount = async (props: Record<string, unknown> = {}) => { for (const old of live.splice(0)) await old.unmount(); const s = await harness.mount({ component: '../tests/CountWindowHost.tsx', props: { ...base, ...props }, app: { user: { id: 1, role_code: 'admin', permissions: {} }, getPermissionTier: () => 'full', can: () => true }, doubles: {} }); live.push(s); return s }
const lots = (s: MountedSurface) => s.findAll(node => node.getAttribute('data-check-lot') !== null || node.getAttribute('data-popover-lot') !== null)
const readOnly = (node: MemoryNode) => ['readOnly', 'readonly'].some(name => { const value = node.getAttribute(name); return value !== null && value !== 'false' })
const openPopover = async (s: MountedSurface) => {
  await s.click(s.find(node => node.getAttribute('data-count-box') !== null, 'count box'))
  const fold = s.findAll(node => node.getAttribute('data-popover-action') === 'toggle-dates' && node.getAttribute('aria-expanded') === 'false')[0]
  if (fold) await s.click(fold)
}
const failures: string[] = []
const cases: Array<[string, () => Promise<void>]> = [
  ['a picked row is one line: the received dates it holds (even when the page already carries them) are not drawn until its window opens', async () => {
    const s = await mount()
    assert.equal(lots(s).length, 0, 'no date list on the row')
    await openPopover(s)
    assert.deepEqual(lots(s).map(node => node.getAttribute('data-popover-lot')), ['7', '9'], 'the window lists them, a count box on each')
  }],
  ['after a reload each batch still shows what the latest count typed on it (counted per date comes back from the overlay); a viewer who may not read counts sees none', async () => {
    const withLines = { ...rowProduct, check_status: 'issue', check_approval: 'waiting', check_lines: [{ batch_id: 7, scope: 'lot', counted: 4, seen: 5 }, { batch_id: 9, scope: 'lot', counted: 3, seen: 3 }] } as InventoryCheckProduct
    const s = await mount({ products: [withLines] })
    await openPopover(s)
    const recorded = s.findAll(node => node.getAttribute('data-popover-lot-recorded') !== null).map(node => node.textContent.replace(/\s+/g, ' ').trim())
    assert.equal(recorded.length, 2, 'both batches show their counted figure')
    assert.deepEqual(recorded.map(text => text.split(' ').pop()), ['4', '3'])
    const checked = await mount({ products: [{ ...withLines, check_approval: 'approved' } as InventoryCheckProduct] })
    await openPopover(checked)
    assert.equal(checked.findAll(node => node.getAttribute('data-popover-lot-recorded') !== null).length, 0, 'once the count is checked the per-date hints are gone: only a waiting count shows them')
    const blind = await mount({ products: [withLines], canViewCounts: false })
    await openPopover(blind)
    assert.equal(lots(blind).length, 2)
    assert.equal(blind.findAll(node => node.getAttribute('data-popover-lot-recorded') !== null).length, 0, 'no counted figure without the right to read counts')
  }],
  ['with the dates typed the row count is still the typed total; with the switch off the row is exactly the older row (no batch list, a plain count box)', async () => {
    const typed = await mount({ drafts: { '5': { selected: true, count: '4', checked: false, note: '', lots: { '7': { count: '4', seen: 5 } } } } })
    assert.equal(readOnly(typed.find(node => node.getAttribute('data-check-count') !== null, 'row count')), false, 'the total is typed over, dates or not')
    const off = await mount({ lotCounts: false, loadLots: undefined, onLotCount: undefined, onSetCount: undefined })
    assert.equal(readOnly(off.find(node => node.getAttribute('data-check-count') !== null, 'row count')), false, 'the count box is typed in as before')
    await openPopover(off)
    assert.equal(lots(off).length, 0, 'no batch list')
  }],
]
try {
  for (const [name, run] of cases) {
    try { await run() } catch (cause) { failures.push(`${name}\n    ${(cause instanceof Error ? cause.message : String(cause)).split('\n')[0]}`) } finally { for (const surface of live.splice(0)) await surface.unmount() }
  }
} finally { await harness.close() }
if (failures.length) throw new Error(`${failures.length} of ${cases.length} lot-count cases failed:\n  - ${failures.join('\n  - ')}`)
console.log(`PASS inventoryCheckLots: rules, 05a red case, stale figures, Set patch with no page read, ${cases.length} mounted row cases`)

// ---- review P1-3: a page rolled back to before this change reads what this one writes, or its autosave erases every count -------------------------------------
{
  // The parser of the page at 86b8be62a, as far as it decides whether a record is read at all.
  const oldPageReads = (raw: { v?: unknown; entries?: Record<string, { count: string; lots?: unknown }> }) => raw.v === 1 && raw.entries ? raw.entries : null
  const written = serializeCountDraft({ '5': { selected: true, count: '16', checked: false, note: '', name: 'A', seen: 16, lots: { '7': { count: '6', seen: 6 }, '9': { count: '10', seen: 10 } } } }, null)!
  const read = oldPageReads(JSON.parse(JSON.stringify(written)))
  assert.ok(read, 'the old page reads the record')
  assert.deepEqual([read['5'].count, read['5'].lots], ['16', { '7': { count: '6', seen: 6 }, '9': { count: '10', seen: 10 } }], 'total and dates')
  assert.equal(parseCountDraft(written)!.entries['5'].count, '16', 'this page keeps a typed total')
}
