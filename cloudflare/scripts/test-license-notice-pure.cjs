const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..', '..')
const licensePath = path.join(root, 'LICENSE')
assert.ok(fs.existsSync(licensePath), 'LICENSE exists at the repository root')

const text = fs.readFileSync(licensePath, 'utf8').replace(/\r\n/g, '\n')
assert.ok(
  text.split('\n').includes('Copyright (c) 2026 Leang Cosmetics. All rights reserved.'),
  'LICENSE carries the exact copyright line',
)
assert.ok(text.includes('THIRD_PARTY_NOTICES.txt'), 'LICENSE points at the third-party notices')
assert.ok(
  fs.existsSync(path.join(root, 'frontend', 'public', 'THIRD_PARTY_NOTICES.txt')),
  'the third-party notices file the LICENSE names exists',
)
for (const hedge of [/\bmay\b/i, /\bmight\b/i, /\babout\b/i]) {
  assert.ok(!hedge.test(text), `LICENSE has no hedge word ${hedge}`)
}

for (const pkg of ['frontend', 'cloudflare']) {
  const json = JSON.parse(fs.readFileSync(path.join(root, pkg, 'package.json'), 'utf8'))
  assert.equal(json.license, 'UNLICENSED', `${pkg}/package.json license is UNLICENSED`)
  assert.equal(json.private, true, `${pkg}/package.json is private`)
}

console.log('license notice pure test passed')
