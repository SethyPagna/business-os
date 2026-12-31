// Products -> Conflicts -> missing details and category names (owner A196, A277): what starts ticked, how sure a value looks, what is
// written and in what parts; the line is rendered for real and the wiring with no DOM here is pinned in source. Names are invented.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  blurredValue, boxValue, carriedUndo,fieldCounts, fillChunks, itemMoves, keptSentence, mergeChoice, mergePlan, missingItems, nameGroups, nameItems, namesLeave, promoWarning, rowTicked, saveInChunks,
  shownFields, typedValue, undoRecords, validValue, type RowEdit,
} from '../src/utils/productFillDetails.ts'
import { buildAuditFieldDiff } from '../src/utils/auditLogFieldDiff.ts'
import { entityFieldLabel } from '../src/utils/entityRecords.ts'
import type { ProductFillItem, ProductMissingRow, ProductNameChange } from '../src/api/productWriteTransport.ts'

const read = (rel: string) => fs.readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8')
const en = JSON.parse(read('lang/en.json')) as Record<string, string>
const km = JSON.parse(read('lang/km.json')) as Record<string, string>

async function loadRow(): Promise<React.ComponentType<any>> {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/components/products/ProductFillDetailsList.tsx', import.meta.url))],
    bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], logLevel: 'silent', jsx: 'automatic',
    loader: { '.css': 'empty' },
  })
  const module = { exports: {} as { ProductFillRow: React.ComponentType<any> } }
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports.ProductFillRow
}

let failures = 0
async function runTest(name: string, fn: () => void | Promise<void>) {
  try { await fn(); console.log(`PASS ${name}`) } catch (error) { failures++; console.error(`FAIL ${name}`); console.error(String((error as Error).stack || error)) }
}

const row = (id: number, need: ProductMissingRow['need'], over: Partial<ProductMissingRow> = {}): ProductMissingRow => ({
  id, name: `Item ${id}`, sku: null, image_path: null, updated_at: `t${id}`, need, brand: null, category: null, unit: null, ...over,
})
const options = { brand: ['Orrin', 'Velta'], category: ['Balm'], unit: ['pcs', 'tube'] }
const rows = [
  row(1, ['brand'], { brand: { value: 'Velta', source: 'start' } }),
  row(2, ['category'], { category: { value: 'Balm', source: 'learned' } }),
  row(3, ['barcode']),
  row(4, ['brand', 'category'], { brand: { value: 'Kestrel', source: 'stored', sure: true, is_new: true }, category: { value: 'Balm', source: 'stored', sure: false } }),
  row(5, ['unit', 'barcode'], { unit: { value: 'tube', source: 'stored', sure: true } }),
]
const all = new Set<'brand'>()

await runTest('only sure lines start ticked; the rule is sure for a brand only; a barcode is never proposed', () => {
  assert.equal(rowTicked(rows[0], ['brand']), true)
  assert.equal(rowTicked(rows[1], ['category']), false, 'the category rule is not ticked beforehand')
  assert.equal(rowTicked(rows[3], ['brand', 'category']), false, 'one unsure value keeps the line unticked')
  assert.equal(rowTicked(rows[4], ['unit', 'barcode']), true)
  assert.equal(rowTicked(rows[2], ['barcode']), false)
  assert.equal(boxValue(rows[2], 'barcode'), '')
})

await runTest('the chips choose which boxes a line has', () => {
  assert.deepEqual(shownFields(rows[3], new Set()), ['brand', 'category'])
  assert.deepEqual(shownFields(rows[3], new Set(['category'])), ['category'])
  assert.deepEqual(shownFields(rows[0], new Set(['unit'])), [])
})

await runTest('only ticked lines are written, each with every box that holds a savable value', () => {
  assert.deepEqual(missingItems(rows, all, new Map(), options), [
    { id: 1, updated_at: 't1', brand: 'Velta' }, { id: 5, updated_at: 't5', unit: 'tube' },
  ])
  const edits = new Map<number, RowEdit>([
    [1, { ticked: false }], [3, { values: { barcode: ' 8850001 ' } }], [4, { ticked: true }], [5, { values: { unit: 'jar', barcode: '000' } }],
  ])
  assert.deepEqual(missingItems(rows, all, edits, options), [
    { id: 3, updated_at: 't3', barcode: '8850001' }, { id: 4, updated_at: 't4', brand: 'Kestrel', category: 'Balm' },
  ])
  assert.deepEqual(fieldCounts(missingItems(rows, all, edits, options)), [{ field: 'brand', count: 1 }, { field: 'category', count: 1 }, { field: 'barcode', count: 1 }])
})

await runTest('a value off the list is never filled in, a barcode of zeros neither', () => {
  assert.equal(validValue(rows[0], 'brand', 'Vel', options), false)
  assert.equal(validValue(rows[3], 'brand', 'Kestrel', options), true, 'a proposed new brand is allowed')
  assert.equal(validValue(rows[2], 'barcode', '0000', options), false)
  assert.equal(validValue(rows[2], 'barcode', '0012', options), true)
})

await runTest('typing picks a listed name, unfinished text stays unfinished', () => {
  assert.equal(typedValue(['MAC', 'Velta'], 'mac'), 'MAC')
  assert.equal(typedValue(['Some', 'Some By Mi'], 'Some '), 'Some ')
  assert.equal(blurredValue(['Some', 'Some By Mi'], 'some '), 'Some')
  assert.equal(blurredValue(['Some'], 'Vel '), 'Vel ')
})

const change = (id: number, from: string, to: string, sure = true): ProductNameChange => ({ id, name: `Item ${id}`, from, to, sure, note: sure ? '' : 'not clear' })
const names = [change(1, 'Creams', 'Skin'), change(2, 'Creams', 'Skin', false), change(3, 'Care', 'Body'), change(4, 'Care', 'Skin', false), change(5, 'Gels', 'Body')]
const counts = { Creams: 2, Care: 2, Gels: 3 }

await runTest('a whole name that moves is one line; the others stand under their new name, unsure first', () => {
  const groups = nameGroups(names, counts)
  assert.deepEqual(groups.map((g) => [g.from, g.to, g.changes.map((c) => c.id)]), [
    ['Creams', 'Skin', [1, 2]], [null, 'Body', [3, 5]], [null, 'Skin', [4]],
  ])
})

await runTest('unsure ones are not ticked; an untick, a new target and the old name are what is sent', () => {
  const edits = { ticks: new Map<number, boolean>(), targets: new Map<number, string>() }
  assert.deepEqual(nameItems(names, edits, ['Skin', 'Body']), [
    { id: 1, category: 'Skin', from: 'Creams' }, { id: 3, category: 'Body', from: 'Care' }, { id: 5, category: 'Body', from: 'Gels' },
  ])
  const changed = { ticks: new Map([[2, true], [3, false]]), targets: new Map([[5, 'Skin'], [1, 'Creams'], [2, 'Sk']]) }
  assert.deepEqual(nameItems(names, changed, ['Skin', 'Body', 'Creams']), [{ id: 5, category: 'Skin', from: 'Gels' }], 'the same name and unfinished text are not sent')
})

await runTest('one press goes in batches of 50 into one undo record; a cut counts the whole batches', async () => {
  const items: ProductFillItem[] = Array.from({ length: 123 }, (_, i) => ({ id: i + 1, brand: 'Velta' }))
  assert.deepEqual(fillChunks(items).map((part) => part.length), [50, 50, 23])
  const sent: Array<number | null> = []
  const progress: number[] = []
  const done = await saveInChunks(items, async (chunk, stepId) => { sent.push(stepId); return { filled: chunk.length, skipped: [], action_history_id: 9 } }, (n) => progress.push(n))
  assert.deepEqual([done.saved, done.historyIds, done.error, sent, progress], [123, [9], null, [null, 9, 9], [50, 100, 123]])
  let call = 0
  const cut = await saveInChunks(items, async (chunk) => { if (++call === 2) throw new Error('offline'); return { filled: chunk.length, skipped: [], action_history_id: 4 } }, () => {})
  assert.deepEqual([cut.saved, cut.historyIds, (cut.error as Error).message], [50, [4], 'offline'])
})

await runTest('a line: only its missing boxes, proposals tinted by how sure, no boxes without the right to edit', async () => {
  const Row = await loadRow()
  const render = (index: number, over: Record<string, unknown> = {}) => renderToStaticMarkup(React.createElement(Row, {
    row: rows[index], fields: rows[index].need, options, canFill: true, canBarcode: true, onEdit: () => {}, t: (key: string) => en[key], ...over,
  }))
  const first = render(0)
  assert.match(first, /data-product-fill-box="brand" data-proposed="sure"/)
  assert.match(first, /<input[^>]*role="combobox"[^>]*value="Velta"/)
  assert.doesNotMatch(first, /data-product-fill-box="(category|unit|barcode)"/)
  assert.match(first, /checked=""/)
  assert.match(render(3), /data-product-fill-box="category" data-proposed="unsure"/)
  assert.match(render(3), />new</)
  assert.match(render(2), /data-product-fill-box="barcode"/)
  assert.match(render(2), /aria-label="Scan Barcode"/)
  assert.doesNotMatch(render(2, { canBarcode: false }), /data-product-fill-box="barcode"/)
  assert.doesNotMatch(render(0, { canFill: false }), /<input/)
  assert.match(render(0, { onDismiss: () => {} }), /data-product-fill-dismiss/)
})

await runTest('the section: one read, the fill gated on manage_lookups, proposals for an administrator, one confirmation and Undo', () => {
  const section = read('components/products/ProductDataGapsSection.tsx')
  assert.match(section, /can\?\.\('products', 'manage_lookups'\)\) && !queuesForReview/)
  assert.match(section, /const admin = isAdminControlUser\(user\)/)
  assert.match(section, /\{admin \? \(/)
  assert.equal(section.match(/getProductMissingDetails\(\)/g)?.length, 1)
  assert.match(section, /!busy\.current && syncChannel\?\.channel === 'products'/, 'a long save does not read the list after every batch')
  const step = read('components/products/ProductFillStep.tsx')
  assert.match(step, /ConfirmDialog/)
  assert.match(step, /undoActionHistory/)
  for (const file of ['ProductFillDetailsList.tsx', 'ProductCategoryNames.tsx']) assert.doesNotMatch(read(`components/products/${file}`), /getProductMissingDetails|fillProductDetails\(/)
})

await runTest('load and remove proposals sit in one menu with words, for administrators only, and no bin that reads as deleting products', () => {
  const section = read('components/products/ProductDataGapsSection.tsx')
  assert.doesNotMatch(section, /trash/i)
  const menu = section.slice(section.indexOf('{admin ? ('), section.indexOf('{step.view}'))
  assert.match(menu, /<PortalMenu/)
  assert.match(menu, /label: t\('product_proposals_load'\) \|\| 'Load proposals', onClick: \(\) => fileInput\.current\?\.click\(\)/)
  assert.match(menu, /missing\?\.proposals \? \{ label: t\('product_proposals_remove'\) \|\| 'Remove proposals', onClick: \(\) => void removeFile\(\) \}/)
  assert.match(menu, />\{t\('product_proposals_menu'\) \|\| 'Proposals'\}</)
  assert.ok(en.product_proposals_menu && km.product_proposals_menu !== en.product_proposals_menu)
})

await runTest('both language packs carry every string', () => {
  const keys = ['conflict_type_no_unit', 'product_data_gaps_none_missing', 'product_fill_save', 'product_fill_confirm_title', 'product_fill_new', 'product_fill_unsure',
    'product_fill_keep', 'product_fill_keep_message', 'product_fill_saved', 'product_fill_stopped', 'product_fill_progress', 'product_fill_undone',
    'product_names_chip', 'product_names_none', 'product_names_confirm_title', 'product_names_note', 'product_proposals_load', 'product_proposals_remove',
    'product_proposals_loaded', 'product_proposals_invalid', 'product_proposals_too_many', 'product_proposals_unknown']
  for (const key of keys) {
    assert.ok(en[key], `en ${key}`)
    assert.ok(km[key] && km[key] !== en[key], `km ${key}`)
  }
})

await runTest('a brand typed in Manage brands keeps its letters: trimmed, never re-capitalised', () => {
  const modal = read('components/products/lookups/ManageBrandsModal.tsx')
  assert.doesNotMatch(modal, /toTitleCase|toUpperCase/)
  assert.match(modal, /const clean = cleanName\(newBrand\)/)
  assert.match(modal, /const to = cleanName\(toNameRaw\)/)
  assert.match(modal, /\.map\(\(entry\) => cleanName\(entry\)\)/)
})

await runTest('the confirm window names the promotions that hold an old or a new name', () => {
  const promos = [{ title: 'Creams −20%', field: 'category' as const, name: 'creams' }, { title: 'Velta week', field: 'brand' as const, name: 'Velta' }]
  const t = (key: string) => en[key]
  assert.equal(promoWarning(promos, itemMoves([{ id: 1, category: 'Skin', from: 'Creams' }]), t), "Prices change: 'Creams −20%' uses this name.")
  assert.equal(promoWarning(promos, itemMoves([{ id: 2, brand: 'Velta', category: 'Creams', updated_at: null }]), t), "Prices change: 'Creams −20%', 'Velta week' use this name.")
  assert.equal(promoWarning(promos, [{ field: 'brand', from: 'VELTA', to: 'Velta' }], t), '', 'prices match names without case')
  assert.equal(promoWarning(promos, [{ field: 'brand', from: 'Vélta', to: 'Velta' }], t), "Prices change: 'Velta week' uses this name.")
  assert.equal(promoWarning(promos, itemMoves([{ id: 3, unit: 'pcs', updated_at: null }]), t), '')
  for (const key of ['product_fill_promo', 'product_fill_promos']) assert.ok(en[key] && km[key] && km[key] !== en[key], key)
  assert.match(read('components/products/ProductFillStep.tsx'), /promoWarning\(promotions, itemMoves\(asking\.items\), t\)/)
  assert.match(read('components/products/ProductBrandDoubles.tsx'), /promoWarning\(promotions, plan\.flatMap/)
})

await runTest('an Undo that leaves some products says how many and which, on the page and in History', () => {
  const t = (key: string) => en[key]
  assert.equal(keptSentence(['Hair gel'], t), '1 was changed meanwhile and stays: Hair gel')
  assert.equal(keptSentence(['A', 'B', 'C'], t), '3 were changed meanwhile and stay: A, B, C')
  assert.match(keptSentence(['A', 'B', 'C', 'D', 'E', 'F'], t), /^6 .*: A, B, C, D, E …$/)
  // Activity names every one of them, in the line of that Undo.
  const six = JSON.stringify({ status: 'undone', kept: ['A', 'B', 'C', 'D', 'E', 'F'] })
  for (const pack of [en, km]) assert.deepEqual(buildAuditFieldDiff(null, six, (key) => entityFieldLabel(key, (name, fallback) => pack[name] || fallback || name)).filter((row) => row.key === 'kept').map((row) => [row.label, row.after]), [[pack.audit_field_kept, 'A, B, C, D, E, F']])
  for (const key of ['product_fill_kept', 'product_fill_kept_one', 'audit_field_kept']) assert.ok(en[key] && km[key] && km[key] !== en[key], key)
  assert.match(read('components/products/ProductFillStep.tsx'), /keptSentence\(kept, t\)/)
  assert.equal(read('utils/actionHistory.ts').match(/api\.keptNotice\(kept\)/g)?.length, 2)
})

await runTest('Undo of many records: each leaves the list once undone, so pressing again goes on after a cut', async () => {
  const sent: number[] = []
  let left = [1, 2, 3]
  const send = (fail: number) => async (id: number) => {
    if (id === fail) throw new Error('the connection is gone')
    sent.push(id)
    if (id === 3) throw Object.assign(new Error('already undone in History'), { code: 'undo_history_stale' })
    return { kept: id === 2 ? ['Gel'] : undefined }
  }
  await assert.rejects(undoRecords(left, send(1), (next) => { left = next }))
  assert.deepEqual([sent, left], [[3, 2], [1]])
  assert.deepEqual(await undoRecords(left, send(0), (next) => { left = next }), [])
  assert.deepEqual([sent, left], [[3, 2, 1], []])
  assert.deepEqual(await undoRecords([2], send(0), () => {}), ['Gel'])
  assert.match(read('components/products/ProductFillStep.tsx'), /undoRecords\(done\.historyIds, undoActionHistory,/)
})

await runTest('a record that a late save added to is undone again, not counted as done', async () => {
  const sent: number[] = []
  let grown = 2
  const send = async (id: number) => {
    sent.push(id)
    if (grown-- > 0) throw Object.assign(new Error('a save added products'), { code: 'undo_record_grew' })
    return {}
  }
  let left = [7]
  await undoRecords(left, send, (next) => { left = next })
  assert.deepEqual([sent, left], [[7, 7, 7], []])
  sent.length = 0
  grown = 99
  await assert.rejects(undoRecords([8], send, () => assert.fail('the record stays')))
  assert.equal(sent.length, 3)
})

await runTest('after a cut the page Undo covers the earlier presses too, and the message sends to History', () => {
  const press = (historyIds: number[], saved: number, error: unknown = null) => ({ historyIds, saved, error, skipped: [] })
  const cut = carriedUndo(null, press([1, 2], 500, new Error('gone')))
  assert.deepEqual(cut, { historyIds: [1, 2], saved: 500, cut: true })
  const again = carriedUndo(cut, press([], 0, new Error('gone')))
  assert.deepEqual(again, { historyIds: [1, 2], saved: 500, cut: true })
  assert.deepEqual(carriedUndo(again, press([3], 100)), { historyIds: [1, 2, 3], saved: 600, cut: false })
  assert.deepEqual(carriedUndo({ historyIds: [3], saved: 100, cut: false }, press([4], 5)), { historyIds: [4], saved: 5, cut: false }, 'a new press after a whole one stands alone')
  assert.equal(carriedUndo(null, press([], 0)), null)
  assert.match(en.product_fill_stopped, /See History\.$/)
  assert.match(read('components/products/ProductFillStep.tsx'), /carriedUndo\(before, result\)/)
})

await runTest('a barcode in Khmer digits is read as plain digits, so only zeros stay unsent', () => {
  const lines = [row(1, ['barcode']), row(2, ['barcode'])]
  const typed = new Map<number, RowEdit>([[1, { values: { barcode: '០០០' } }], [2, { values: { barcode: '៨៨៥០១២៣' } }]])
  assert.deepEqual(missingItems(lines, new Set(), typed, options), [{ id: 2, updated_at: 't2', barcode: '8850123' }])
})

await runTest('a scanned barcode ticks its line but saves only the barcode, not an unsure value beside it', () => {
  const unsure = row(1, ['brand', 'unit', 'barcode'], { brand: { value: 'Orrin', source: 'stored', sure: false }, unit: { value: 'pcs', source: 'stored', sure: true } })
  const scanned: RowEdit = { values: { barcode: '8850009' } }
  assert.deepEqual(missingItems([unsure], new Set(), new Map([[1, scanned]]), options), [{ id: 1, updated_at: 't1', unit: 'pcs', barcode: '8850009' }])
  assert.deepEqual(missingItems([unsure], new Set(), new Map([[1, { ...scanned, ticked: true }]]), options),
    [{ id: 1, updated_at: 't1', brand: 'Orrin', unit: 'pcs', barcode: '8850009' }], 'a tick by hand accepts the line')
})

await runTest('the confirm window says the old names leave the list, for a whole move only', () => {
  const counts = { Creams: 2, Care: 3 }
  const move = (id: number, from: string): ProductFillItem => ({ id, from, category: 'New' })
  assert.equal(namesLeave([move(1, 'Creams'), move(2, 'Creams')], counts, []), true)
  assert.equal(namesLeave([move(1, 'Creams'), move(3, 'Care')], counts, []), false, 'both names still have products')
  assert.equal(namesLeave([move(1, 'Creams'), move(2, 'Creams')], counts, ['Creams']), false, 'another product holds it')
  assert.equal(namesLeave([{ id: 9, category: 'New', updated_at: null }], counts, []), false)
  assert.equal(en.product_names_leave, 'The old names leave the category list.')
  assert.ok(km.product_names_leave && km.product_names_leave !== en.product_names_leave)
  assert.match(read('components/products/ProductCategoryNames.tsx'), /namesLeave\(items, data\.name_counts, data\.held_names\)/)
})

await runTest('two spellings: a group with a clear target starts ticked, a tie waits for a choice', () => {
  const clear = { target: 'Velta', spellings: [{ value: 'Velta', count: 3 }, { value: 'VELTA', count: 1 }] }
  const tie = { target: null, spellings: [{ value: 'Orrin', count: 2 }, { value: 'ORRIN', count: 2 }] }
  assert.deepEqual(mergeChoice(clear), { target: 'Velta', ticked: true })
  assert.deepEqual(mergeChoice(tie), { target: '', ticked: false })
  assert.deepEqual(mergePlan([clear, tie], new Map()), [{ to: 'Velta', from: ['VELTA'], moved: 1 }])
  assert.deepEqual(mergePlan([clear, tie], new Map([[1, { target: 'ORRIN', ticked: true }]])),
    [{ to: 'Velta', from: ['VELTA'], moved: 1 }, { to: 'ORRIN', from: ['Orrin'], moved: 2 }])
  for (const key of ['product_merge_heading', 'product_merge_button', 'product_merge_title', 'product_merge_note', 'product_merge_done', 'product_merge_failed', 'product_merge_keep']) {
    assert.ok(en[key] && km[key] && km[key] !== en[key], key)
  }
})

if (failures) process.exit(1)
