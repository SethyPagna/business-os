'use strict'
// Cross-package pin (contract section 11): the Set body the count-task screen builds after an approval must name the received date and the expected figure the writer honours for each scope.
// POST /api/inventory/adjust refuses a scoped Set without batchId (400 batch_required), and a stale Set is caught only by expectedLotQuantity (scope 'lot') or expectedBranchQuantity (scope 'branch').
// Reads the screen's source; it fails until the screen builds the body from the Set units of section 11.
//
// Run: node scripts/test-task-set-body-names-batch-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const file = path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'inventory', 'inventoryCheckTaskApproval.ts')
const text = fs.readFileSync(file, 'utf8')
const start = text.indexOf('export function stockSetBody')
assert.ok(start >= 0, 'stockSetBody exists')
const body = text.slice(start, text.indexOf('\n}', start) + 2)
assert.match(body, /\bbatchId\b/, 'the Set body names batchId (the received date of the unit)')
assert.match(body, /\bexpectedLotQuantity\b/, 'a lot unit sends expectedLotQuantity')
assert.match(body, /\bexpectedBranchQuantity\b/, 'a branch unit sends expectedBranchQuantity')
assert.match(body, /\bsetScope\b/, 'the Set body names its scope')
console.log('OK task Set body names batchId, expectedLotQuantity and expectedBranchQuantity')
