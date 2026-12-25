// Products -> Conflicts -> no brand / no category (owner A196): what starts ticked, what colour says how sure, what is written and in what
// parts; the row is rendered for real and the wiring with no DOM here is pinned in source. Brands are invented.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { fillBlurred, fillChoice,fillChunks, fillCounts, fillItems, fillSure, fillTyped } from '../src/utils/productFillDetails.ts'

const read = (rel: string) => fs.readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8')
const en = JSON.parse(read('lang/en.json')) as Record<string, string>
const km = JSON.parse(read('lang/km.json')) as Record<string, string>

async function loadCard(): Promise<React.ComponentType<any>> {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/components/products/ProductFillDetailsList.tsx', import.meta.url))],
    bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], logLevel: 'silent', jsx: 'automatic',
    loader: { '.css': 'empty' },
  })
  const module = { exports: {} as { ProductFillRowCard: React.ComponentType<any> } }
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports.ProductFillRowCard
}

let failures = 0
async function runTest(name: string, fn: () => void | Promise<void>) {
  try { await fn(); console.log(`PASS ${name}`) } catch (error) { failures++; console.error(`FAIL ${name}`); console.error(String((error as Error).stack || error)) }
}

const row = (id: number, over: Record<string, unknown> = {}) => ({
  id, name: `Item ${id}`, sku: null, image_path: null, updated_at: `t${id}`, need: ['brand'] as Array<'brand' | 'category'>,
  brand: null as null | { value: string; source: 'start' | 'learned' }, category: null as null | { value: string; source: 'start' | 'learned' }, ...over,
})
const rows = [
  row(1, { brand: { value: 'Velta', source: 'start' } }),
  row(2, { brand: { value: 'Velta', source: 'learned' } }),
  row(3),
  row(4, { need: ['category'], category: { value: 'Balm', source: 'learned' } }),
  row(5, { brand: { value: 'Orrin', source: 'start' } }),
]

await runTest('suggested rows start ticked, unclear rows start unticked with an empty select', () => {
  assert.deepEqual(fillChoice(rows[0], 'brand'), { value: 'Velta', ticked: true })
  assert.deepEqual(fillChoice(rows[2], 'brand'), { value: '', ticked: false })
  assert.equal(fillSure(rows[0], 'brand', 'Velta'), 'start')
  assert.equal(fillSure(rows[1], 'brand', 'Velta'), 'learned')
  assert.equal(fillSure(rows[0], 'brand', 'Orrin'), '', 'a value the person changed is not the suggestion')
})

await runTest('only ticked rows of that field are written, with their updated_at and the chosen value', () => {
  const items = fillItems(rows, 'brand', new Map([[2, { value: 'Velta', ticked: false }], [3, { value: 'Orrin', ticked: true }]]), ['Orrin', 'Velta'])
  assert.deepEqual(items, [
    { id: 1, updated_at: 't1', brand: 'Velta' }, { id: 3, updated_at: 't3', brand: 'Orrin' }, { id: 5, updated_at: 't5', brand: 'Orrin' },
  ])
  assert.deepEqual(fillItems(rows, 'category', new Map(), ['Balm']), [{ id: 4, updated_at: 't4', category: 'Balm' }])
  assert.deepEqual(fillCounts(items, 'brand'), [{ value: 'Orrin', count: 2 }, { value: 'Velta', count: 1 }])
  assert.deepEqual(fillChunks(Array.from({ length: 123 }, (_, i) => i)).map((part) => part.length), [50, 50, 23])
})

await runTest('typing: only a name from the list is ticked; unfinished text is never filled in', () => {
  assert.deepEqual(fillTyped(['MAC', 'Velta'], 'mac'), { value: 'MAC', ticked: true })
  let box = ''
  for (const key of 'some by mi') box = fillTyped(['Some', 'Some By Mi'], box + key).value
  assert.equal(box, 'Some By Mi', 'a brand that begins with another brand can be typed key by key')
  assert.deepEqual(fillTyped(['Some', 'Some By Mi'], 'Some '), { value: 'Some ', ticked: false }, 'still typing')
  assert.deepEqual(fillTyped(['MAC', 'Velta'], 'Vel'), { value: 'Vel', ticked: false })
  assert.deepEqual(fillTyped(['MAC'], ''), { value: '', ticked: false })
  assert.deepEqual(fillItems([rows[0]], 'brand', new Map([[rows[0].id, fillTyped(['Velta'], 'Vel')]]), ['Velta']), [])
  assert.deepEqual(fillItems([rows[0]], 'brand', new Map([[rows[0].id, { value: 'Kiko', ticked: true }]]), ['KIKO']), [], 'a spelling merged away meanwhile is not written back')
  assert.deepEqual(fillBlurred(['Some', 'Some By Mi'], fillTyped(['Some', 'Some By Mi'], 'some ')), { value: 'Some', ticked: true }, 'a space left at the end counts once the box is left')
  const picked = { value: 'Some By Mi', ticked: true }, unticked = { value: 'Some', ticked: false }
  assert.equal(fillBlurred(['Some', 'Some By Mi'], picked), picked, 'a name picked from the list is not touched')
  assert.equal(fillBlurred(['Some'], unticked), unticked, 'a row unticked by the person stays unticked')
  assert.equal(fillBlurred(['Some'], undefined), undefined)
  assert.match(read('components/products/ProductFillDetailsList.tsx'), /onBlurCapture=\{\(\) => onLeave\(row\.id\)\}/)
})

await runTest('the row shows the suggestion, the edge colour of how sure it is and no words for it on screen', async () => {
  const Card = await loadCard()
  const render = (index: number, canFill = true) => renderToStaticMarkup(React.createElement(Card, {
    row: rows[index], field: 'brand', options: ['Orrin', 'Velta'], canFill, onChange: () => {}, t: (key: string) => en[key],
  }))
  assert.match(render(0), /border-l-emerald-500/)
  assert.match(render(0), /<input[^>]*role="combobox"[^>]*value="Velta"/, 'the shared box that finds a brand by typing')
  assert.match(render(0), /checked=""/)
  assert.match(render(0), /class="sr-only">Name starts with it</)
  assert.match(render(1), /border-l-blue-500/)
  assert.match(render(2), /border-l-transparent/)
  assert.doesNotMatch(render(2), /checked=""/)
  assert.doesNotMatch(render(0, false), /type="checkbox"/)
})

await runTest('the section offers both new chips with counts from one read, and gates the fill on manage_lookups', () => {
  const section = read('components/products/ProductDataGapsSection.tsx')
  assert.match(section, /conflict_type_no_brand/)
  assert.match(section, /conflict_type_no_category/)
  assert.match(section, /can\?\.\('products', 'manage_lookups'\)\) && !queuesForReview/)
  assert.match(section, /\{fillField \? \(\s*<ProductFillDetailsList/)
  assert.equal(section.match(/getProductMissingDetails\(\)/g)?.length, 1)
  const list = read('components/products/ProductFillDetailsList.tsx')
  assert.doesNotMatch(list, /getProductMissingDetails/, 'the list does not read a second time')
  assert.match(list, /ConfirmDialog/, 'the fill goes through the shared review dialog')
})

await runTest('both language packs carry every new string', () => {
  const keys = ['conflict_type_no_brand', 'conflict_type_no_category', 'product_data_gaps_none_no_brand', 'product_data_gaps_none_no_category',
    'product_fill_button', 'product_fill_title_brand', 'product_fill_title_category', 'product_fill_choose_brand', 'product_fill_choose_category',
    'product_fill_from_name', 'product_fill_learned', 'product_fill_note', 'product_fill_done', 'product_fill_skipped', 'product_fill_failed']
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

await runTest('two spellings: a group with a clear target starts ticked, a tie waits for a choice', async () => {
  const { mergeChoice, mergePlan } = await import('../src/utils/productFillDetails.ts')
  const clear = { target: 'Velta', spellings: [{ value: 'Velta', count: 3 }, { value: 'VELTA', count: 1 }] }
  const tie = { target: null, spellings: [{ value: 'Orrin', count: 2 }, { value: 'ORRIN', count: 2 }] }
  assert.deepEqual(mergeChoice(clear), { target: 'Velta', ticked: true })
  assert.deepEqual(mergeChoice(tie), { target: '', ticked: false })
  assert.deepEqual(mergePlan([clear, tie], new Map()), [{ to: 'Velta', from: ['VELTA'], moved: 1 }])
  assert.deepEqual(mergePlan([clear, tie], new Map([[1, { target: 'ORRIN', ticked: true }]])),
    [{ to: 'Velta', from: ['VELTA'], moved: 1 }, { to: 'ORRIN', from: ['Orrin'], moved: 2 }])
})

await runTest('both language packs carry the merge strings', () => {
  for (const key of ['product_merge_heading', 'product_merge_button', 'product_merge_title', 'product_merge_note', 'product_merge_done', 'product_merge_failed', 'product_merge_keep']) {
    assert.ok(en[key], `en ${key}`)
    assert.ok(km[key] && km[key] !== en[key], `km ${key}`)
  }
})

if (failures) process.exit(1)
