// The calls sign-in waits on (Google's token and user lookups, the reset email) end after a set time instead of hanging.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

for (const [file, calls] of [['lib/googleOauth.ts', 2], ['lib/verification.ts', 1]]) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8')
  const found = source.split('await fetch(').slice(1)
  assert.equal(found.length, calls, `${file}: outbound calls`)
  for (const call of found) {
    assert.match(call.slice(0, 700), /signal: AbortSignal\.timeout\(OUTBOUND_TIMEOUT_MS\)/, `${file}: ${call.slice(0, 60)}`)
  }
  assert.match(source, /const OUTBOUND_TIMEOUT_MS = 8000\b/, `${file}: the limit`)
}
console.log('ok - sign-in outbound calls have a time limit')
