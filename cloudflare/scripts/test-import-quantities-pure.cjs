'use strict'
// The one quantity reader of every file import (src/lib/importQuantities.ts): what a cell says, what it never says, and
// that the page carries the same text. An empty cell is no count; a cell that is not a number is refused, never 0.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const server = path.join(__dirname, '..', 'src', 'lib', 'importQuantities.ts')
const page = path.join(__dirname, '..', '..', 'frontend', 'src', 'utils', 'importQuantities.ts')
const text = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
assert.equal(text(page), text(server), 'the page and the server read a quantity with the same text')

const loaded = { exports: {} }
new Function('exports', 'module', ts.transpileModule(text(server), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(loaded.exports, loaded)
const { readImportQuantity, quantityColumnForm, addRowQuantityEvidence, settleQuantityRow, importQuantityRefusal } = loaded.exports
const read = (value, options) => { const cell = readImportQuantity(value, options); return cell.kind === 'number' ? cell.value : cell.kind === 'blank' ? null : cell.reason }

for (const blank of [undefined, null, '', '   ', '\u00a0']) assert.equal(read(blank), null, `${JSON.stringify(blank)} says nothing`)
for (const [cell, value] of [['0', 0], [0, 0], ['0.0', 0], ['12', 12], [' 12 ', 12], ['+12', 12], ['12.5', 12.5], ['.5', 0.5], ['១២០០', 1200], ["'12", 12], [12.25, 12.25]]) assert.equal(read(cell), value, `${cell}`)
for (const cell of ['abc', '12 pcs', '12 or 13', '1,200', '1,20', '1 200', '1.234.567', '1e3', '8809612345678', 'n/a', '-', '#N/A', '12-13', Number.NaN]) assert.equal(read(cell), 'unreadable', `${cell} is refused`)
// A point and three digits ending in 0 is as unclear as "1,200"; a fraction that needs its three digits is clear.
for (const cell of ['1.200', '1.000', '12.500', '+1.200', '១.២០០']) assert.equal(read(cell), 'unreadable', `${cell} can be thousands or a fraction`)
assert.equal(read('-1.200', { allowNegative: true }), 'unreadable')
for (const [cell, value] of [['1.125', 1.125], ['0.500', 0.5], ['1200.000', 1200], ['1.2', 1.2], ['1.20', 1.2], [1.2, 1.2]]) assert.equal(read(cell), value, `${cell} is clear`)
for (const cell of ['-5', '- 5', '(5)', -5, "'-2", '-1,200']) assert.equal(read(cell), 'negative', `${cell} is below zero`)
assert.equal(read('-5', { allowNegative: true }), -5)
assert.equal(read('(5)', { allowNegative: true }), -5)

// "1,200" is 1200 only with proof from its own column and nothing against it.
assert.equal(quantityColumnForm(['1,200', '12']), 'unknown', 'nothing proves it')
assert.equal(quantityColumnForm(['1,200', '1,234,567']), 'thousands', 'two groups can only be thousands')
assert.equal(quantityColumnForm(['1,200', '2,500.50']), 'thousands', 'a comma before a decimal point can only be thousands')
assert.equal(quantityColumnForm(['1,200', '12.5']), 'thousands', 'the point is the decimal sign of this column')
assert.equal(quantityColumnForm(['1,200', '1,234,567', '12,5']), 'unknown', 'one cell against it is enough')
assert.equal(quantityColumnForm(['1,200', '1,234,567', '0,500']), 'unknown', '0,500 is no thousands form')
assert.equal(read('1,200', { form: 'thousands' }), 1200)
assert.equal(read('1,20', { form: 'thousands' }), 'unreadable')

const file = [{ quantity: '1,200', shop: '1,200' }, { quantity: '1,234,567', shop: '3' }]
const evidence = file.reduce(addRowQuantityEvidence, {})
assert.deepEqual(settleQuantityRow(file[0], evidence), { quantity: '1200', shop: '1,200' }, 'each column speaks for itself only')

assert.deepEqual(importQuantityRefusal(readImportQuantity('abc')), {
  code: 'import_quantity_unreadable', message: 'Quantity "abc" is not a clear number. Type digits only, for example 1200.', params: { value: 'abc' },
})
const packs = ['en', 'km'].map((language) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'lang', `${language}.json`), 'utf8')))
for (const [cell, code] of [['abc', 'import_quantity_unreadable'], ['-5', 'import_quantity_negative']]) {
  const refusal = importQuantityRefusal(readImportQuantity(cell))
  assert.equal(refusal.code, code)
  assert.equal(packs[0][code].replace('{value}', cell), refusal.message, 'the English pack says the same sentence')
  assert.ok(packs[1][code].includes('{value}') && /[\u1780-\u17ff]/.test(packs[1][code]), 'the Khmer pack names the cell')
}
console.log('PASS import quantities: one reader, page and server alike')
