'use strict'
// The Inventory Check one-statement proof runs as parts (scripts/harness/ic-simple-one-statement.cjs). Together they must run every check, every slice of every matrix and every mutant exactly once,
// each part has its file (the gate picks up scripts/test-*.cjs by name), no part is empty, and the old single file is gone so nothing runs the whole proof twice.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { PARTS, UNITS, CHECK_NAMES } = require('./harness/ic-simple-one-statement.cjs')

// Written out from the proof as it stood before the split: M1-M28 (M9, M10 and M24 never existed) with T1-T3, S1-S2, P1-P5, G1-G8.
const EXPECTED_MUTANTS = [
  'M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8', 'M11', 'M12', 'M13', 'M14', 'M15', 'M16', 'M17', 'M18', 'M19', 'M20', 'M21', 'M22', 'M23', 'M25', 'M26', 'M27', 'M28',
  'T1', 'T2', 'T3', 'S1', 'S2', 'P1', 'P2', 'P3', 'P4', 'P5', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7', 'G8',
]
// The responses the old file compared: 4,878 on the plain lists, 558 on the one-branch world, 14,400 in sessions, 648 for the plain-stock rule.
const EXPECTED_RESPONSES = { matrix: 4878, sole: 558, inSession: 14400, plainRule: 648 }

function coverage(parts, units) {
  const run = Object.values(parts).flat()
  assert.equal(new Set(run).size, run.length, `a unit is in two parts: ${run.filter((id, index) => run.indexOf(id) !== index).join(', ')}`)
  assert.deepEqual([...run].sort(), Object.keys(units).sort(), 'every unit is in a part')
  for (const [name, ids] of Object.entries(parts)) assert.ok(ids.length > 0, `part ${name} is empty`)
}
coverage(PARTS, UNITS)

for (const part of Object.keys(PARTS)) {
  const file = path.join(__dirname, `test-ic-simple-one-statement-${part}-native.cjs`)
  assert.ok(fs.existsSync(file), `part ${part} has its test file`)
  assert.ok(fs.readFileSync(file, 'utf8').includes(`.main('${part}')`), `the file of part ${part} runs part ${part}`)
}
const partFiles = fs.readdirSync(__dirname).filter(name => /^test-ic-simple-one-statement-.+-native\.cjs$/.test(name))
assert.deepEqual(partFiles.sort(), Object.keys(PARTS).map(part => `test-ic-simple-one-statement-${part}-native.cjs`).sort(), 'every part file is a part and every part a file')
assert.equal(fs.existsSync(path.join(__dirname, 'test-ic-simple-one-statement-native.cjs')), false, 'the whole proof is not also one file')

const mutants = Object.keys(UNITS).filter(id => UNITS[id].mutant)
assert.deepEqual([...mutants].sort(), [...EXPECTED_MUTANTS].sort(), 'every mutant of the old proof is a unit, and no other is')
assert.equal(EXPECTED_MUTANTS.length, 43, 'the proof has 43 mutants')

assert.deepEqual([...new Set(Object.values(UNITS).map(unit => unit.check))].sort(), Object.values(CHECK_NAMES).sort(), 'every one of the 10 checks has units, and no other check exists')
assert.equal(Object.keys(CHECK_NAMES).length, 10)
const responses = check => Object.values(UNITS).filter(unit => unit.check === CHECK_NAMES[check]).reduce((sum, unit) => sum + unit.responses, 0)
for (const [check, expected] of Object.entries(EXPECTED_RESPONSES)) assert.equal(responses(check), expected, `${check} compares ${expected} responses in total`)
assert.equal(Object.keys(UNITS).filter(id => id.startsWith('matrix-')).length, 21, 'the matrix is cut along 3 worlds x 7 user-and-branch slices')

// The proof of the proof: a part that drops a mutant, a unit listed twice and an empty part must each be refused.
const without = id => Object.fromEntries(Object.entries(PARTS).map(([name, ids]) => [name, ids.filter(unit => unit !== id)]))
assert.throws(() => coverage(without('M7'), UNITS), /every unit is in a part/)
assert.throws(() => coverage({ ...PARTS, extra: [PARTS.basics[0]] }, UNITS), /two parts/)
assert.throws(() => coverage({ ...PARTS, extra: [] }, UNITS), /is empty/)

console.log(`Inventory Check one-statement parts: ${Object.keys(UNITS).length} units (${mutants.length} mutants) in ${Object.keys(PARTS).length} parts, each exactly once`)
