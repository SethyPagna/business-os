'use strict'
// The retired authenticator reset must not promise a code: an administrator sets a new password instead.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'auth.ts'), 'utf8')
const start = source.indexOf("app.post('/password-reset/otp'")
const answer = source.slice(start, source.indexOf('}, 410)', start))
assert.ok(start > 0 && answer, 'the retired route is read')
assert.doesNotMatch(answer, /reset code/i)
assert.match(answer, /Ask an administrator to set a new password/)
console.log('test-retired-reset-answer-pure: ok')
