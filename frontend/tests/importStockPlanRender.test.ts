import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { importUnusedCount, type ImportPlan } from '../src/components/imports/importPlan.ts'

// The step before an import is applied, drawn for real: also for a person who may not see suppliers or costs, for whom the server
// replaces such a field by its bare name.
const packs = Object.fromEntries(['en', 'km'].map((language) => [language, JSON.parse(fs.readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')) as Record<string, string>]))
const load = async (path: string, answer?: string): Promise<any> => {
  // `answer`: what the server says to every question about the step, as source text.
  const plugins = answer === undefined ? [] : [{ name: 'server', setup(run: any) {
    run.onResolve({ filter: /api\/importJobsTransport$/ }, () => ({ path: 'server', namespace: 'server' }))
    run.onLoad({ filter: /.*/, namespace: 'server' }, () => ({ contents: `export const getImportJobStockPlan = async () => { ${answer} }; export const approveImportJob = async () => ({})` }))
  } }]
  const bundle = await build({ entryPoints: [fileURLToPath(new URL(path, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], logLevel: 'error', plugins })
  const module = { exports: {} as any }
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
}
const { default: ImportStockPlan, ImportLeftOut, ImportRefusedRows } = await load('../src/components/imports/ImportStockPlan.tsx')
const { default: ImportEmptyCells, emptyCellsSentence } = await load('../src/components/imports/ImportEmptyCells.tsx')
const { projectSupplier } = await load('../../cloudflare/src/lib/acquisitionCostAccess.ts')

const plan: ImportPlan = {
  lines: [{ productId: 1, name: 'Night Cream', branch: 'Shop', from: 12, to: 22 }], lineCount: 1, totals: { from: 12, to: 22 }, zero: { count: 0, key: '', lines: [] }, refused: { count: 0, rows: [] }, created: 0,
  fields: [{ field: 'supplier', count: 2, examples: [{ name: 'Night Cream', from: 'Supplier One', to: 'Supplier Two' }] }, { field: 'category', count: 1, examples: [{ name: 'Night Cream', from: 'Skin', to: 'Hair' }] }],
  unused: [{ field: 'supplier', count: 1, examples: [{ name: 'Clay Mask', from: 'Supplier One', to: 'Supplier Three' }] }],
}
const draw = (shown: ImportPlan, language: 'en' | 'km') => renderToStaticMarkup(React.createElement(ImportStockPlan, { plan: shown, t: (key: string) => packs[language][key], zeroConfirmed: false, onZeroConfirmed: () => {} }))

for (const language of ['en', 'km'] as const) {
  const open = draw(plan, language)
  for (const value of ['Supplier One', 'Supplier Two', 'Supplier Three', 'Skin', 'Hair']) assert.ok(open.includes(value), `${language}: ${value}`)
  // The very answer the server gives without "View supplier".
  const hidden = projectSupplier({ plan }, { id: 5, role: 'staff', permissions: { products: true } }) as { plan: ImportPlan }
  assert.deepEqual(hidden.plan.fields?.[0], { field: 'supplier', redacted: true }, 'what the server sends')
  const closed = draw(hidden.plan, language)
  assert.ok(!/Supplier (One|Two|Three)/.test(closed), `${language}: no supplier value`)
  assert.equal(closed.split(packs[language].supplier).length - 1, 2, `${language}: the field is still named in both lists`)
  assert.ok(closed.includes('Skin') && closed.includes('Hair'), `${language}: the other fields keep their values`)
}
// Rows that are left out and dates that are not used, by row and in words (the contact window draws the same list); goods without a date are received today.
for (const language of ['en', 'km'] as const) {
  const words = (key: string, values: Record<string, string>) => packs[language][key].replace(/\{(\w+)\}/g, (_token: string, name: string) => values[name]).replaceAll('"', '&quot;')
  const refused = { count: 60, rows: [{ rowNumber: 4, identifier: 'Mina', code: 'import_date_unreadable', params: { value: 'soon' }, message: 'server words' }] }
  for (const drawn of [draw({ ...plan, refused }, language), renderToStaticMarkup(React.createElement(ImportRefusedRows, { refused, t: (key: string) => packs[language][key] }))]) {
    const text = drawn.replace(/<!-- -->/g, '')
    assert.ok(text.includes(words('import_plan_refused', { count: '60' })) && text.includes(`4 · Mina: ${words('import_date_unreadable', { value: 'soon' })}`) && text.includes(words('import_plan_more', { count: '59' })), text.slice(0, 900))
  }
  const unused = renderToStaticMarkup(React.createElement(ImportRefusedRows, { unused: true, t: (key: string) => packs[language][key], refused: { count: 1, rows: [{ rowNumber: 2, identifier: 'Mina', code: 'contact_date_not_used', params: { value: 'soon' } }] } })).replace(/<!-- -->/g, '')
  assert.ok(unused.includes(words('import_plan_unused', { count: '1' })) && unused.includes(`2 · Mina: ${words('contact_date_not_used', { value: 'soon' })}`) && !unused.includes('ui-error'), unused)
  for (const none of [undefined, null, { count: 0, rows: [] }]) assert.equal(renderToStaticMarkup(React.createElement(ImportRefusedRows, { refused: none })), '')
  assert.ok(draw({ ...plan, receivedToday: { count: 3 } }, language).includes(words('import_plan_received_today', { count: '3' })))
  assert.ok(!draw(plan, language).includes(packs[language].import_plan_received_today.replace('{count}', '').trim().slice(-12)))
  assert.ok(draw({ ...plan, unused: [{ field: 'received_date', count: 1, examples: [{ name: 'Night Cream', from: null, to: 'soon' }] }] }, language).includes(packs[language].import_unused_received))
}
// A stock sheet: what is booked as a sale and what is only corrected; an older server sends neither.
for (const language of ['en', 'km'] as const) {
  const words = (key: string, values: Record<string, string>) => packs[language][key].replace(/\{(\w+)\}/g, (_token: string, name: string) => values[name])
  const sheet = draw({ ...plan, sold: { count: 1200, usd: 12345.5 }, lowered: { count: 3 } }, language)
  assert.ok(sheet.includes(words('import_plan_sold', { count: '1,200', usd: '12,345.50' })) && sheet.includes(words('import_plan_lowered', { count: '3' })), language)
  for (const none of [plan, { ...plan, sold: { count: 0, usd: 0 }, lowered: { count: 0 } }]) {
    const text = draw(none, language)
    for (const key of ['import_plan_sold', 'import_plan_lowered']) assert.ok(!text.includes(packs[language][key].split('{count}').sort((a: string, b: string) => b.length - a.length)[0].split('$')[0]), `${language}: ${key}`)
  }
}
// The same file again: the date in Cambodia and the person, and what a yes does; without an earlier import no word of it.
for (const language of ['en', 'km'] as const) {
  const again = draw({ ...plan, sameFile: { id: 'job-1', at: '2026-12-27T17:30:00.000Z', by: 'Dara' } }, language)
  assert.ok(again.includes('Dara') && /28/.test(again.slice(0, 500)) && /0?0:30/.test(again), again.slice(0, 500))
  assert.ok(again.includes(packs[language].import_plan_same_file_again))
  assert.ok(!draw(plan, language).includes(packs[language].import_plan_same_file_again))
  // A counted sheet writes nothing twice; sales without a number would be booked again; receipts the shop has are listed.
  for (const [kind, key] of [['counted', 'import_plan_same_file_counted'], ['sales', 'import_plan_same_file_sales']] as const) {
    const drawn = draw({ ...plan, sameFile: { id: 'job-1', at: '2026-12-27T17:30:00.000Z', by: 'Dara', [kind]: true } }, language)
    assert.ok(drawn.includes(packs[language][key]) && !drawn.includes(packs[language].import_plan_same_file_again), key)
  }
  const known = draw({ ...plan, known: { count: 3, imports: [{ id: 'a', at: '2026-12-27T03:00:00.000Z', by: 'Dara', count: 2 }, { id: 'b', at: '2026-12-26T03:00:00.000Z', by: 'Sok', count: 1 }], rows: [{ rowNumber: 2, name: 'Night Cream', id: 'a' }, { rowNumber: 3, name: 'Oat Soap', id: 'a' }, { rowNumber: 4, name: 'Clay Mask', id: 'b' }] } }, language).replace(/<!-- -->/g, '')
  assert.ok(known.includes(packs[language].import_plan_known.replace('{count}', '3')), known.slice(0, 800))
  assert.ok(known.indexOf('Dara') < known.indexOf('3 · Oat Soap') && known.indexOf('3 · Oat Soap') < known.indexOf('Sok') && known.indexOf('Sok') < known.indexOf('4 · Clay Mask'), 'each row under the import that wrote it')
  assert.ok(!known.includes(packs[language].import_plan_known_again), 'no button where nobody handles it')
  // "Set exact count": what the earlier import set and what is there now.
  const set = draw({ ...plan, known: { count: 1, imports: [{ id: 'a', at: '2026-12-27T03:00:00.000Z', by: 'Dara', count: 1 }], rows: [{ rowNumber: 2, name: 'Night Cream', id: 'a', set: 50, now: 47 }] } }, language).replace(/<!-- -->/g, '')
  assert.ok(set.includes(`2 · Night Cream · ${packs[language].import_plan_known_set.replace('{set}', '50').replace('{now}', '47')}`) && !known.includes('undefined'), set.slice(0, 900))
  // A contact file: saved values its empty cells would empty, by row and field, and the two answers.
  const words = (key: string, values: Record<string, string>) => packs[language][key].replace(/\{(\w+)\}/g, (_token: string, name: string) => values[name])
  const drawEmpty = (answer: string) => renderToStaticMarkup(React.createElement(ImportEmptyCells, {
    emptied: { values: 75, contacts: 60, list: 'a', rows: [{ row: 3, name: 'Mina', fields: ['email', 'address', 'contact_options', 'contact_options'] }] }, answer, onAnswer: () => {}, t: (key: string) => packs[language][key],
  })).replace(/<!-- -->/g, '')
  const empties = drawEmpty('keep')
  assert.ok(empties.includes(words('import_empty_cells_title', { values: '75', contacts: '60' })) && empties.includes(`3 · Mina · ${['email', 'address', 'resolve_contact_options'].map((key) => packs[language][key]).join(', ')}`), empties)
  assert.ok(empties.includes(words('import_plan_more', { count: '59' })))
  const sentence = (values: number, contacts: number) => emptyCellsSentence({ values, contacts }, (key: string) => packs[language][key])
  assert.deepEqual([sentence(1, 1), sentence(3, 1), sentence(1200, 12)], [packs[language].import_empty_cells_title_one, words('import_empty_cells_title_one_contact', { values: '3' }), words('import_empty_cells_title', { values: '1,200', contacts: '12' })])
  for (const [answer, on, off] of [['keep', 'import_empty_cells_keep', 'import_empty_cells_empty'], ['empty', 'import_empty_cells_empty', 'import_empty_cells_keep']]) {
    const buttons = drawEmpty(answer).split('<button').slice(1)
    assert.ok(buttons.find((button) => button.includes(packs[language][on]))?.includes('aria-pressed="true"') && buttons.find((button) => button.includes(packs[language][off]))?.includes('aria-pressed="false"'), answer)
  }
  // The result of an import: rows another import wrote after the step was shown.
  const drawLeftOut = (leftOut: unknown) => renderToStaticMarkup(React.createElement(ImportLeftOut, { leftOut, t: (key: string) => packs[language][key] })).replace(/<!-- -->/g, '')
  const leftOut = drawLeftOut({ count: 60, skipped: 60, rows: [{ row: 2, name: 'Night Cream', at: '2026-12-27T17:30:00.000Z', by: 'Dara' }] })
  assert.ok(leftOut.includes(packs[language].import_left_out_since.replace('{count}', '60')) && leftOut.includes('2 · Night Cream') && leftOut.includes('Dara') && leftOut.includes(packs[language].import_plan_more.replace('{count}', '59')), leftOut)
  for (const none of [undefined, null, { count: 0, skipped: 0, rows: [] }]) assert.equal(drawLeftOut(none), '')
  const attached = draw({ ...plan, attached: { count: 1, rows: [{ rowNumber: 6, name: 'Night Cream', receipt: '20261105-100000' }] } }, language)
  assert.ok(attached.includes(packs[language].import_plan_attached.replace('{count}', '1')) && /6 · Night Cream → 20261105-100000/.test(attached.replace(/<!-- -->/g, '')), attached.slice(0, 800))
  const present = draw({ ...plan, present: { count: 60, rows: [{ rowNumber: 2, receipt: '20261105-100000' }] } }, language)
  assert.ok(present.includes(packs[language].import_plan_present.replace('{count}', '60')) && present.includes('20261105-100000') && present.includes(packs[language].import_plan_more.replace('{count}', '59')), present.slice(0, 600))
}
assert.equal(importUnusedCount([{ field: 'supplier', redacted: true }, { field: 'category', count: 3, examples: [] }]), 4)

// A file that applies by itself: it waits only for something to say yes to. Read before an update of the app, it goes to the
// server, which reads it again; when the step cannot be read, nobody says yes.
const quiet = { ...plan, unused: [] }
for (const [answer, waits] of [[`return ${JSON.stringify({ plan: quiet })}`, false], [`return ${JSON.stringify({ plan })}`, true], ['return { success: true, plan: null }', false]] as const) {
  const { importJobNeedsAYes } = await load('../src/components/imports/ImportWaiting.tsx', answer)
  assert.equal(await importJobNeedsAYes('job'), waits, answer.slice(0, 80))
}
for (const answer of ['throw new Error("no line")', 'return {}', 'return null']) {
  const { importJobNeedsAYes } = await load('../src/components/imports/ImportWaiting.tsx', answer)
  await assert.rejects(importJobNeedsAYes('job'), /no line|could not be read/, answer)
}
const tracker = fs.readFileSync(new URL('../src/components/shared/BackgroundImportTracker.tsx', import.meta.url), 'utf8')
assert.match(tracker, /code === 'import_read_again'\) \{\s*notify\([^\n]+\n\s*autoApprovedJobIdsRef\.current\.delete\(jobId\)[^\n]*\n\s*await loadJobs\(\)/, 'the new reading is approved by itself again')
console.log('PASS the step before an import, with and without the right to see suppliers')
