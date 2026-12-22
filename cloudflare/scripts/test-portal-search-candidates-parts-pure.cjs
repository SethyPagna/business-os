'use strict'
// The portal search candidates proof runs as parts (scripts/harness/portal-search-candidates.cjs). Together they must hold every portal setting and every mutant exactly once, each part has its
// file (the gate picks up scripts/test-*.cjs by name), and the old single file is gone so nothing runs the whole proof twice.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { PARTS, SETTING_PARTS, SETTINGS, MUTANTS, mutantSlice } = require('./harness/portal-search-candidates.cjs')

for (const part of PARTS) assert.ok(fs.existsSync(path.join(__dirname, `test-portal-search-candidates-${part}-pure.cjs`)), `part ${part} has its test file`)
assert.equal(fs.existsSync(path.join(__dirname, 'test-portal-search-candidates-pure.cjs')), false, 'the whole proof is not also one file')

assert.deepEqual(Object.values(SETTING_PARTS).sort(), Object.keys(SETTINGS).sort(), 'every portal setting has exactly one differential part')

const sliced = PARTS.filter((part) => part.startsWith('mutants-')).flatMap((part) => mutantSlice(Number(part.slice('mutants-'.length))))
assert.equal(sliced.length, Object.keys(MUTANTS).length, 'no mutant is in two parts or in none')
assert.deepEqual([...sliced].sort(), Object.keys(MUTANTS).sort(), 'every mutant is in a part')
assert.equal(Object.keys(MUTANTS).length, 16, 'the proof has 16 mutants')

for (const part of PARTS.filter((name) => name.startsWith('mutants-'))) assert.ok(mutantSlice(Number(part.slice('mutants-'.length))).length > 0, `${part} runs at least one mutant`)

console.log(`portal search candidates parts: ${Object.keys(SETTINGS).length} settings, ${Object.keys(MUTANTS).length} mutants in ${PARTS.length} parts, each exactly once`)
