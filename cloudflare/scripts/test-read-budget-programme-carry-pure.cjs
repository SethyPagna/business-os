#!/usr/bin/env node
// A re-measure (`measure.cjs --init`) must carry the programme record already in budgets.json, including its "moved" record, instead of
// writing the first date again (d20 review N5: it hard-coded by '2026-11-30' after the date had moved to 2026-12-20).
// Pure: no Miniflare; measure.cjs itself is never run (it needs the native world), only read as text.
// Mutants: the record always reset -> "carries"; the moved record dropped -> "carries"; measure.cjs back to a literal date -> "measure.cjs".
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')

const DIR = path.join(__dirname, 'read-budget')
const PROGRAMME_SOURCE = fs.readFileSync(path.join(DIR, 'programme.cjs'), 'utf8')
const MEASURE_SOURCE = fs.readFileSync(path.join(DIR, 'measure.cjs'), 'utf8')
const BUDGETS = JSON.parse(fs.readFileSync(path.join(DIR, 'budgets.json'), 'utf8'))

function load(text) {
  const mod = new Module(path.join(DIR, 'programme.cjs'))
  mod._compile(text, path.join(DIR, 'programme.cjs'))
  return mod.exports
}

const MOVED = { rows_ceiling: 100000, by: '2026-12-20', moved: { from: '2026-11-30', on: '2026-11-30', reason: 'MISSED' } }

function carries(source) {
  const { carryProgramme } = load(source)
  assert.deepEqual(carryProgramme({ programme: MOVED }), MOVED, 'a moved date and its moved record are carried through')
  assert.deepEqual(carryProgramme(BUDGETS), BUDGETS.programme, 'the programme on file in budgets.json is carried as it is')
  assert.notEqual(carryProgramme(BUDGETS).by, '2026-11-30', 'not reset to the first date')
}

function measureReadsIt(text) {
  const normalised = text.replace(/\r\n/g, '\n')
  assert.match(normalised, /programme: carryProgramme\(/, 'measure.cjs writes the carried programme')
  assert.doesNotMatch(normalised, /programme: \{ rows_ceiling/, 'measure.cjs does not hold a literal programme')
  assert.match(normalised, /const \{ carryProgramme \} = require\('\.\/programme\.cjs'\)/)
}

let passed = 0
function check(name, fn) { fn(); passed += 1; console.log(`PASS ${name}`) }

check('carries: the programme on file (date and moved record) survives a re-measure', () => carries(PROGRAMME_SOURCE))
check('a first run, or an unusable record, gets the original programme', () => {
  const { carryProgramme, FIRST_PROGRAMME } = load(PROGRAMME_SOURCE)
  assert.deepEqual(FIRST_PROGRAMME, { rows_ceiling: 100000, by: '2026-11-30' })
  for (const empty of [null, undefined, {}, { programme: null }, { programme: 'x' }, { programme: { rows_ceiling: 100000 } }, { programme: { rows_ceiling: 100000, by: 'soon' } }, { programme: { by: '2026-12-20' } }]) {
    assert.deepEqual(carryProgramme(empty), FIRST_PROGRAMME, JSON.stringify(empty))
  }
  const first = carryProgramme(null); first.by = 'changed'
  assert.equal(carryProgramme(null).by, '2026-11-30', 'the default is a fresh copy, not shared')
})
check('measure.cjs: the written programme comes from the file on record', () => measureReadsIt(MEASURE_SOURCE))
check('MUTANTS: each break turns a check red', () => {
  const mutants = [
    ['the record always reset to the first date', 'carries', () => carries(PROGRAMME_SOURCE.replace('return usable ? old : { ...FIRST_PROGRAMME }', 'return { ...FIRST_PROGRAMME }'))],
    ['the moved record dropped', 'carries', () => carries(PROGRAMME_SOURCE.replace('return usable ? old :', 'return usable ? { rows_ceiling: old.rows_ceiling, by: old.by } :'))],
    ['measure.cjs back to a literal date', 'measure.cjs', () => measureReadsIt(MEASURE_SOURCE.replace(/programme: carryProgramme\([^\n]*?\), passes/, "programme: { rows_ceiling: 100000, by: '2026-11-30' }, passes"))],
  ]
  for (const [name, , run] of mutants) {
    assert.ok(PROGRAMME_SOURCE.includes('return usable ? old') && /programme: carryProgramme\(/.test(MEASURE_SOURCE.replace(/\r\n/g, '\n')), 'mutant anchors present')
    let red = false
    try { run() } catch { red = true }
    assert.ok(red, `mutant survived: ${name}`)
  }
})
console.log(`PASS ${passed} programme-carry checks`)
