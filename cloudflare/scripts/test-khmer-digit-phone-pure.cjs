// A phone typed on a Khmer keyboard is the same number as the one typed in 0-9, and is stored in 0-9.
'use strict'
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const ts = require('typescript')

function load(rel, stubs = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', rel), 'utf8')
  const out = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', out)(mod.exports, (id) => stubs[id] || {}, mod)
  return mod.exports
}

const phone = load('lib/phone.ts')
const { formatPhoneP8 } = load('lib/contactDuplicates.ts', { './phone': phone })
assert.equal(phone.canonicalizePhone('០១២ ៣៤៥ ៦៧៨'), '012345678')
assert.equal(phone.canonicalizePhone('+៨៥៥ 12 345 678'), '012345678')
assert.equal(phone.samePhone('០១២៣៤៥៦៧៨', '012 345 678'), true)
assert.equal(formatPhoneP8('០១២៣៤៥៦៧៨'), '012 345 678')
assert.equal(formatPhoneP8('ផ្ទះ ១២'), 'ផ្ទះ ១២')
console.log('PASS Khmer digits are the same phone number')
