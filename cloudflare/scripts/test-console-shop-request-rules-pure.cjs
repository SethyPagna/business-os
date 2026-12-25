// The rules a request for a shop must pass: address, names, phone, plan and the exact set of fields.
// Run: node scripts/test-console-shop-request-rules-pure.cjs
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
  contact_name: 'Sample Person', phone: '+855 000 111 222', plan: 'basic', language: 'km', ...over,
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
    ['fl3x-os', 'address_reserved'], ['sh0p', null], ['shop', 'address_reserved'], ['assets', 'address_reserved'],
    ['1og1n', 'address_rule'], ['l0gin', 'address_reserved'], ['ap1', null], ['rna1l', null], ['khshop', 'address_reserved'],
    ['shop-mart', null],
  ]
  for (const [value, want] of cases) assert.equal(reasonOf('address', value), want, value)
})

const LOOKALIKES = ['bm-adm1n', 'bm-admln', 'bmadmin', 'bm-adrnin', 'adm1n-shop', 'fl3xos-shop', 'flex-os-shop', 'khshop-support',
  'khsh0p-help', 'business-os', 'businessos', 'bus1ness-os-help']

check('staff and platform look-alikes are reserved, ordinary names are not', () => {
  for (const value of LOOKALIKES) assert.equal(reasonOf('address', value), 'address_reserved', value)
  for (const value of ['admiral-tea', 'sokha-mart', 'lotus-beauty', 'my-business', 'flex-gym']) assert.equal(reasonOf('address', value), null, value)
})

const REFUSED = [
  // Staff words: any part, neighbouring parts, with a number or an "s", look-alikes.
  'bm-admins', 'bm-admin1', 'bm-admin-1', 'bm-admin-login', 'my-admin-shop', 'bm-4dmin', 'bm-aclmin', 'bm-adnnin', 'login-help',
  'support-team', 'bm-a-d-m-i-n', 'sysadmin-tools', 'signin-kh', 'my-supports', 'log-in-help', 'shop-sign-in', 'kh-l0gin-99',
  'administrative-help', 'zz-admin', 'adminzz', 'bm-ad-min', 'l0gin', 'ad-min', 'sign-in', 'sup-port', 'khmer-admin',
  'badmin-club', 'adminton', 'login-cafe', 'support-local', 'sign-in-print', 'signin-print', 'login24', 'bmadmin24',
  // A doubled letter reads as one, and "nn" also stays two n's.
  'adminn', 'adminn2', 'adminn-kh', 'adminnet', 'adminnews', 'bm-adminn', 'admiin', 'bm-admiin', 'addmin', 'bm-addmin',
  'loginn', 'llogin', 'signiin', 'signlnn', 'suport', 'supportt',
  // Our names: in one part, or across hyphens at the start.
  'my-flexos', 'the-khshop', 'khshop2', 'flexos-store', 'khshopping', 'flexoshop', 'kh-shop', 'kh-shop-dara', 'flex-os',
  'flex-os-store', 'k-h-shop', 'fl3xos', 'khshop', 'businessos', 'business-os', 'beauty-khshop-168', 'khshop88',
  'flexosport', 'businessoslo',
  // Our names joined at the start, with a number or an "s".
  'kh-shop2', 'kh-shops', 'kh-shop88', 'kh-shop168', 'kh-shop-168', 'business-os2', 'flex-os2', 'flex-oss', 'flexo-5',
  'flexo-5-star', 'flexo-s', 'kh-shopp', 'kh-sshop', 'khhshop', 'flexxos', 'fllexos', 'bussinessos', 'businesos',
  // Other reserved words, only as the whole address, spelled as they are.
  'shop', 'shops', 'sh-op', 's-h-o-p', 'mail', 'test', 'demo', 'home', 'market', 'market-place', 'pay', 'www', 'api', 'assets',
  'status', 'staff', 'owner', 'official', 'verify', 'helpdesk', 'help-desk', 'payment', 'payments',
]
const ACCEPTED = [
  // A reserved word with a number or an "s", or beside other words.
  'shop2', 'shop168', 'home88', 'market24', 'demo2', 'tests', 'homes', 'apps', 'pays', 'city-mall', 'shop-mart', 'demo-kitchen',
  'home-decor', 'help-u', 'coffee-shop-24', 'bm-shop', 'sunrise-shop2', 'phone-shop', 'shop-99', 'mart-168', 'test-kitchen',
  'pay-less-mart', 'mail-boxes', 'status-fashion', 'api-cafe', 'sport88-cafe',
  // "KH shop" away from the start is a shop's name.
  'dara-kh-shop', 'beauty-kh-shop-168', 'my-flex-os', 'sokha-kh-shop', 'phone-kh-shop-24', 'bm-business-os',
  // A word only inside a longer word.
  'badminton-shop', 'badminton-club2', 'paypoint-kh', 'contest-gifts', 'supporters-club', 'supportive-care', 'bloginn-cafe',
  'loginova-style', 'catalogin-books', 'workshops-kh', 'bishop-tea', 'shophouse', 'papaya-juice', 'testimony-books',
  'admiral-tea', 'flexo-shop', 'flexo-sports', 'flex-gym',
  // Ordinary names.
  'sunrise-mart', 'sokha-mart', 'lotus-beauty', 'my-business', 'mobile-phones', 'bags-and-shoes', 'glasses-house', 'rice-4u',
  'sunnys-nails', 'kids-books2', 'clinic-care', 'kh-mart', 'kh-phone', 'khmer-store', 'phnom-penh-mart', 'siem-reap-cafe',
  'battambang-rice', 'kampot-pepper', 'takeo-market', 'kandal-fruits', 'orussey-beauty', 'toul-kork-phones', 'bkk-coffee',
  'olympic-sports', 'russian-market-bags', 'central-market-88', 'angkor-silk-99', 'mekong-fish', 'srey-neang-beauty',
  'vanna-store', 'dara-phone-168', 'chenda-cosmetics', 'lucky-mart-24', 'green-mango-cafe', 'happy-baby-store',
  'golden-rice-mill', 'sreyleak-fashion', 'heng-heng-99', 'rithy-electronics', 'kimly-pharmacy', 'bopha-flowers',
  // A general word only reads as itself.
  'shop5', 'shop-5', 'mall', 'honne', 'horne', 'sh0p', 'ma1l', 'rna1l', 'ap1',
  // Parts that only join into something longer than a staff word.
  'ahmad-min', 'mohammad-min', 'road-min', 'nomad-min', 'sad-min', 'vlad-mins', 'bmad-min',
  // Close to a staff word or one of our names, and left to the owner.
  'admim', 'loqin', 'slqnin', 'mylogin', 'loginpage', 'login2s', 'bmlogin', 'securelogin', 'mysignin', 'signinpage',
  'mysupport', 'supportteam', 'bmsupport', 'kshop', 'khshob', 'khsnop', 'mykhshop', 'bestkhshop', 'the-kh-shop',
  'official-kh-shop', 'theflexos', 'myflexos', 'getflexos', 'flecos', 'flexoz', 'flexus', 'mybusinessos', 'my-business-os',
  'adm', 'bm-adm', 'admn', 'webmaster', 'root', 'sysop', 'superuser', 'moderator', 'bm-staff', 'bm-owner', 'manager',
  'log-on', 'logon', 'sign-on', 'signon', 'customer-service', 'helpcenter', 'pay-now', 'flexo-store', 'kh-shopping-center',
  // A reserved word with something added.
  'sign-up-kh', 'signup2', 'help2', 'account2', 'my-account', 'accounts-kh', 'billing2', 'billing-kh', 'security2',
  'security-team', 'status-kh', 'console-kh', 'console2', 'platform2', 'api2', 'app2', 'www2', 'www-kh',
]

check('a staff or reserved word is refused as a whole part, not inside a longer word', () => {
  assert.ok(ACCEPTED.length >= 110 && REFUSED.length >= 70)
  const wrong = [...REFUSED.filter((value) => reasonOf('address', value) !== 'address_reserved'),
    ...ACCEPTED.filter((value) => reasonOf('address', value) !== null)]
  assert.deepEqual(wrong, [])
})

// A rule taken out lets these through.
const without = (name, find, replace, values) => check(`red when ${name}`, () => {
  const broken = load(RULES, { file: RULES, find, replace })
  for (const value of values) {
    assert.equal(reasonOf('address', value), 'address_reserved', value)
    assert.equal(broken.checkAddress(value).reason, null, value)
  }
})
without('staff and platform patterns test the typed text', '[wordKey(text), wordKey(squeeze(text))].map(squeeze)', '[text]', ['bm-adm1n', 'fl3xos'])
without('a doubled letter is read as two', 'text.replace(/(.)\\1+/g, \'$1\')', 'text', ['adminn', 'addmin', 'khhshop', 'suport'])
without('final digits are not dropped', 'text.replace(/[0-9]+$/, \'\')', 'text', ['login24', 'bmadmin24'])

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
  assert.equal(reasonOf('shop_name', '\u{1D400}'.repeat(60)), null)
  for (const field of ['shop_name', 'contact_name']) {
    assert.equal(reasonOf(field, 'x'.repeat(61)), 'too_long', field)
    assert.equal(reasonOf(field, '   '), 'required', field)
    for (const good of ['7', 'ក', '៧', 'A & B']) assert.equal(reasonOf(field, good), null, good)
    for (const blank of ['\u200b', '\u2060', '\u00ad', '\u3164', '\u115f', '\u2800', '\u0301', '---', '!!', '\u{1F600}']) {
      assert.equal(reasonOf(field, blank), 'required', `${field} ${blank.codePointAt(0).toString(16)}`)
    }
  }
  for (const bad of ['\u061c', '\u200e', '\u200f', '\u202a', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069', '\u0000', '\u0007', '\u009f', '\ud800',
    '\u{e0000}', '\u{e0041}', '\u{e007f}']) {
    assert.equal(reasonOf('shop_name', `a${bad}b`), 'invalid_characters', bad.codePointAt(0).toString(16))
    assert.equal(reasonOf('contact_name', `a${bad}b`), 'invalid_characters')
  }
})

check('phones', () => {
  const stored = (phone) => parse({ phone }).values?.phone
  // One number, one stored spelling: a leading 0 or a bare 855 is Cambodia.
  for (const same of ['+855 000 111 222', '855000111222', '0000111222', '(0000) 111-2.22', '០០០០ ១១១ ២២២', '00855000111222']) {
    assert.equal(stored(same), '+855000111222', same)
  }
  assert.equal(stored('000 111 222'), '+85500111222')
  // Another country's prefix, or no prefix at all, is kept: the country is not guessed.
  assert.equal(stored('001000111222'), '001000111222')
  assert.equal(stored('+85500011'), '+85500011')
  assert.equal(stored('85500011'), '85500011')
  assert.equal(stored('+855000111222333'), '+855000111222333')
  for (const bad of ['+8550001', '+8550001112223334', '000011122233344', '++855000111222', '855+000111222', '000111222a', '', '+']) {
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

without('the general words are not looked for', 'RESERVED.has(parts.join(\'\'))', 'false', ['shop', 's-h-o-p', 'payments'])

process.stdout.write(`${count - failed}/${count} passed\n`)
process.exitCode = failed ? 1 : 0
