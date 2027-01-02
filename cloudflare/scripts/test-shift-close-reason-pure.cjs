// A normal End shift is recorded with its true reason; old records keep theirs.
// Run: node scripts/test-shift-close-reason-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')

const source = readFileSync(join(__dirname, '..', 'src', 'routes', 'shifts.ts'), 'utf8')
const written = source.match(/reason: (reason \? lateAmendmentReason\(reason\) : '[^']+'), request/)[1]
const recorded = new Function('reason', 'lateAmendmentReason', `return ${written}`)
assert.equal(recorded(null, (text) => `Late: ${text}`), 'Manual shift close')
assert.equal(recorded('forgot', (text) => `Late: ${text}`), 'Late: forgot')
assert.ok(!source.includes('Historic manual close'))
console.log('PASS test-shift-close-reason-pure')
