// The rules a request for a shop must pass: address, names, phone, plan and the exact set of fields.
// Run: node scripts/test-shop-request-rules-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const ROOT = path.join(__dirname, '..')

function load(rel, mutate, cache = new Map()) {
  if (cache.has(rel)) return cache.get(rel).exports
  let source = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n')
  if (mutate && mutate.file === rel) {
    assert.ok(source.includes(mutate.find), `mutant text not found: ${mutate.find}`)
    source = source.split(mutate.find).join(mutate.replace)
  }
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const mod = { exports: {} }
  cache.set(rel, mod)
  new Function('require', 'module', 'exports', output)((request) => load(`${path.posix.join(path.posix.dirname(rel), request)}.ts`, mutate, cache), mod, mod.exports)
  return mod.exports
}

const RULES = 'console/src/shopRequestRules.ts'
let failed = 0
let count = 0
function check(name, fn) {
  count += 1
  try {
    fn()
    process.stdout.write(`ok   ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`FAIL ${name}\n${error && error.stack}\n`)
  }
}
const rules = () => load(RULES)

const body = (over = {}) => ({
  request_key: '3f2b9c4e-7a1d-4c8e-9b2f-5d6e7a8b9c0d', shop_name: 'Sunrise Mart', address: 'sunrise-mart',
  contact_name: 'Sample Person', phone: '+855 12 345 678', plan: 'basic', language: 'km', ...over,
})
const parse = (over) => rules().parseShopRequest(body(over))
const reasonOf = (field, value) => {
  const result = parse({ [field]: value })
  return result.code === 'ok' ? null : result.fields?.[field] ?? result.code
}

check('address cases', () => {
  const cases = [
    ['sunrise-mart', null], ['  Sunrise-Mart ', null], ['abc', null], ['a'.repeat(30), null], ['shop2', null],
    ['b-m', null], ['ab', 'address_rule'], ['bm', 'address_rule'], ['a'.repeat(31), 'address_rule'], ['1shop', 'address_rule'],
    ['two--hyphens', 'address_rule'], ['xn--abc', 'address_rule'], ['trailing-', 'address_rule'], ['-leading', 'address_rule'],
    ['has space', 'address_rule'], ['ហាង', 'address_rule'], ['under_score', 'address_rule'],
    ['zz-admin', 'address_reserved'], ['adminzz', 'address_reserved'], ['flexos-mart', 'address_reserved'], ['fl3xos', 'address_reserved'],
    ['fl3x-os', 'address_reserved'], ['sh0p', 'address_reserved'], ['shop', 'address_reserved'], ['assets', 'address_reserved'],
    ['1og1n', 'address_rule'], ['l0gin', 'address_reserved'], ['ap1', 'address_reserved'], ['rna1l', 'address_reserved'], ['khshop', 'address_reserved'],
    ['shop-mart', null],
  ]
  for (const [value, want] of cases) assert.equal(reasonOf('address', value), want, value)
})

check('the look-alike key', () => {
  const { addressKey } = rules()
  assert.equal(addressKey('b-m'), 'bm')
  assert.equal(addressKey('0135-8i'), 'olesbl')
  assert.equal(addressKey('corn-vvax'), 'comwax')
  assert.equal(addressKey('sunrise-mart'), addressKey('sunr1se-rnart'))
})

check('names', () => {
  const clean = (value) => parse({ shop_name: value, contact_name: value })
  assert.equal(clean('  Cafe\u0301 \t  One  ').values.shop_name, 'Caf\u00e9 One')
  assert.equal(clean('a\u200db\u200cc\u200bd').values.contact_name, 'a\u200db\u200cc\u200bd')
  assert.equal(reasonOf('shop_name', 'x'.repeat(60)), null)
  assert.equal(reasonOf('shop_name', '\u{1F600}'.repeat(60)), null)
  assert.equal(reasonOf('shop_name', 'x'.repeat(61)), 'too_long')
  assert.equal(reasonOf('contact_name', '   '), 'required')
  for (const bad of ['\u200e', '\u200f', '\u202a', '\u202e', '\u2066', '\u2069', '\u0000', '\u0007', '\u009f', '\ud800']) {
    assert.equal(reasonOf('shop_name', `a${bad}b`), 'invalid_characters', bad.charCodeAt(0).toString(16))
    assert.equal(reasonOf('contact_name', `a${bad}b`), 'invalid_characters')
  }
})

check('phones', () => {
  const stored = (phone) => parse({ phone }).values?.phone
  assert.equal(stored('+855 12 345 678'), '+85512345678')
  assert.equal(stored('០១២ ៣៤៥ ៦៧៨'), '012345678')
  assert.equal(stored('(012) 345-6.78'), '012345678')
  assert.equal(stored('12345678'), '12345678')
  assert.equal(stored('123456789012345'), '123456789012345')
  for (const bad of ['1234567', '1234567890123456', '++85512345678', '855+12345678', '01234567a', '', '+']) {
    assert.equal(reasonOf('phone', bad), 'phone_rule', bad)
  }
})

check('plan and language', () => {
  for (const key of ['basic', 'pro', 'max', 'ultra']) assert.equal(reasonOf('plan', key), null)
  assert.equal(reasonOf('plan', 'free'), 'plan_unknown')
  assert.equal(reasonOf('language', 'fr'), 'language_unknown')
  assert.equal(reasonOf('language', 'en'), null)
})

check('every wrong field is named at once', () => {
  const result = parse({ address: 'x', phone: '1', plan: 'free' })
  assert.deepEqual(result, { code: 'invalid', fields: { address: 'address_rule', phone: 'phone_rule', plan: 'plan_unknown' } })
})

check('only the seven fields, all present, all text; the request key is a lower-case UUID', () => {
  const bad = (raw) => assert.deepEqual(rules().parseShopRequest(raw), { code: 'bad_request' }, JSON.stringify(raw))
  for (const extra of [{ state: 'approved' }, { revision: 2 }, { approved_at: 'now' }, { extra: '' }]) bad(body(extra))
  bad(JSON.parse(`{"__proto__": 1, ${JSON.stringify(body()).slice(1)}`))
  for (const field of Object.keys(body())) {
    const missing = body()
    delete missing[field]
    bad(missing)
    bad(body({ [field]: 5 }))
    bad(body({ [field]: null }))
  }
  for (const key of ['3F2B9C4E-7A1D-4C8E-9B2F-5D6E7A8B9C0D', 'abc', '', '3f2b9c4e7a1d4c8e9b2f5d6e7a8b9c0d']) bad(body({ request_key: key }))
  for (const raw of [null, undefined, [], 'text', 5]) bad(raw)
})

check('red when the reserved words lose the look-alike key', () => {
  const broken = load(RULES, { file: RULES, find: 'RESERVED_KEYS.has(addressKey(address))', replace: 'false' })
  assert.equal(broken.parseShopRequest(body({ address: 'sh0p' })).code, 'ok')
  assert.equal(parse({ address: 'sh0p' }).code, 'invalid')
})

process.stdout.write(`${count - failed}/${count} passed\n`)
process.exitCode = failed ? 1 : 0
