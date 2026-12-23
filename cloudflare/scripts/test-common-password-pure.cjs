// A password everyone guesses first (password123 and the like) cannot be chosen, on every path that sets one. Someone who
// already has one still signs in: it is not forced to change, so the till is not stopped.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', 'src', rel), 'utf8').replace(/\r\n/g, '\n')
const mod = { exports: {} }
new Function('require', 'module', 'exports', ts.transpileModule(read('lib/passwordPolicy.ts'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(require, mod, mod.exports)
const { passwordKnownLeaked } = mod.exports

async function main() {
  for (const password of ['password123', 'PassWord123', 'password123 ', '1234567890', 'qwertyuiop', '1111111111']) {
    assert.equal(await passwordKnownLeaked(password, {}), true, `${password} is refused as a new password`)
  }
  for (const password of ['new-cashier-pass', 'correct-horse-battery', 'rice field 2026', 'password123-and-more']) {
    assert.equal(await passwordKnownLeaked(password, {}), false, `${password} is accepted`)
  }
  assert.equal(await passwordKnownLeaked('password123', {}, 'sign-in'), false, 'an existing common password is not forced to change at sign-in')
  console.log('ok - common passwords are refused when chosen, not at sign-in')

  const auth = read('routes/auth.ts')
  assert.match(auth, /passwordKnownLeaked\(body\.password, c\.env, 'sign-in'\)/, 'sign-in asks only about the leaked list')
  assert.match(read('lib/portalAccounts.ts'), /passwordKnownLeaked\(password, env, 'new'\)|passwordKnownLeaked\(password, env\)/, 'storefront sign-up refuses them too')
  console.log('ok - the set and sign-in call sites ask the right question')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
