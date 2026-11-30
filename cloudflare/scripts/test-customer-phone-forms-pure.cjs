// Owner 10 Nov 2026 (R5): "some search of customers wasn't able to search even though certain that they existed".
// A customer's phone is stored in whatever shape it was saved: "12 345 678" (no leading 0), "012345678", "+855 12 345 678".
// Typing any one of those shapes, or the +855 / 855 / 00855 form, or the local form with spaces, must find all of them, and a
// fragment of the digits must keep finding them. The customers Contacts list and the Sales/POS picker build the same clause
// (buildContactMatchClause), and the clause reads the trigram digits index (migration 0302), so the search stays one indexed read.
//
// Drives the REAL lib/contactSearch.ts + lib/phoneSearchGuard.ts against the migrated schema (node:sqlite, FTS5 trigram).
// Run: node scripts/test-customer-phone-forms-pure.cjs

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const cache = new Map()
function load(rel) {
  if (cache.has(rel)) return cache.get(rel).exports
  const sourcePath = path.join(__dirname, '..', 'src', rel)
  const output = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText
  const mod = { exports: {} }
  cache.set(rel, mod)
  const localRequire = (request) => {
    if (!request.startsWith('.')) return require(request)
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), request))
    return load(resolved.endsWith('.ts') ? resolved : `${resolved}.ts`)
  }
  new Function('require', 'module', 'exports', output)(localRequire, mod, mod.exports)
  return mod.exports
}

const { buildContactMatchClause } = load('lib/contactSearch.ts')
const { buildSalesCustomerMatchClause } = load('lib/salesCustomerSearch.ts')
const { canonicalizePhone } = load('lib/phone.ts')
const raw = openDb(loadAll())

const CUSTOMERS = [
  [1, 'Stored without zero', '12 345 678'],
  [2, 'Stored local', '012345678'],
  [3, 'Stored international', '+855 12 345 678'],
  [4, 'Other number', '099 888 777'],
  [5, 'Near miss', '012 345 679'],
  [6, 'Stored 855 no plus', '855 12 345 680'],
]
for (const [id, name, phone] of CUSTOMERS) {
  raw.prepare('INSERT INTO customers (id, name, phone, phone_normalized) VALUES (@id, @name, @phone, @key)').run({ id, name, phone, key: canonicalizePhone(phone) })
}

function find(buildClause, search) {
  const clause = buildClause(search)
  assert.ok(clause, `a clause for ${JSON.stringify(search)}`)
  return raw.prepare(`SELECT id FROM customers WHERE ${clause.sql} ORDER BY id`).all(clause.params).map((row) => row.id)
}
const builders = [
  ['contacts directory', (search) => buildContactMatchClause('customers', search, 'search')],
  ['sales picker', (search) => buildSalesCustomerMatchClause(search)],
]

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`PASS ${name}`)
}

check('the stored shapes are what the owner reported', () => {
  assert.deepEqual(raw.prepare('SELECT id, phone_normalized AS key FROM customers ORDER BY id').all().map((row) => [row.id, row.key]),
    [[1, '12345678'], [2, '012345678'], [3, '012345678'], [4, '099888777'], [5, '012345679'], [6, '012345680']])
})

const SAME_NUMBER = [1, 2, 3]
for (const [label, build] of builders) {
  for (const typed of ['012 345 678', '012345678', '012-345-678', '(012) 345 678', '+855 12 345 678', '+85512345678', '855 12 345 678', '00855 12 345 678', '12 345 678', '12345678']) {
    check(`${label}: typed ${JSON.stringify(typed)} finds the number stored with or without its leading 0 or +855`, () => {
      assert.deepEqual(find(build, typed), SAME_NUMBER)
    })
  }
  check(`${label}: a different full number finds only its own customer`, () => {
    assert.deepEqual(find(build, '012 345 679'), [5])
    assert.deepEqual(find(build, '+855 12 345 679'), [5])
    assert.deepEqual(find(build, '012 345 680'), [6])
    assert.deepEqual(find(build, '099 888 777'), [4])
    assert.deepEqual(find(build, '+855 99 888 777'), [4])
    assert.deepEqual(find(build, '012 345 000'), [])
  })
  check(`${label}: partial digits keep finding every stored shape`, () => {
    assert.deepEqual(find(build, '345 678'), SAME_NUMBER)
    assert.deepEqual(find(build, '5678'), SAME_NUMBER)
    assert.deepEqual(find(build, '345'), [1, 2, 3, 5, 6])
    assert.deepEqual(find(build, '99 888'), [4])
    assert.deepEqual(find(build, '012 345'), [1, 2, 3, 5, 6])
  })
  check(`${label}: a country-code fragment finds the local and the international shapes`, () => {
    assert.deepEqual(find(build, '+855 12 345'), [1, 2, 3, 5, 6])
    assert.deepEqual(find(build, '+855 99 888'), [4])
    assert.deepEqual(find(build, '855 12 345 6'), [1, 2, 3, 5, 6])
  })
}

for (const [label, build] of builders) {
  check(`${label}: a whole number typed with commas or slashes finds every stored shape`, () => {
    for (const typed of ['012,345,678', '012/345/678', '+855,12,345,678']) assert.deepEqual(find(build, typed), SAME_NUMBER, typed)
    // Known limit, kept on purpose: the extra whole-number forms apply only to a typed number that starts with 0 or +855. A number typed
    // with commas or slashes and WITHOUT its leading 0 does not find a customer stored as 012345678 (customer 2 here, absent from the result). The 6.0.3149
    // commit message said "every form"; that was wrong for this one input. test-phone-search-guard-pure.cjs pins the exact comparison.
    assert.deepEqual(find(build, '12,345,678'), [1, 3], 'a number typed without its 0 and with punctuation finds the numbers whose words it holds, as before, and no 0-form')
    assert.deepEqual(find(build, '012,345,679'), [5])
    assert.deepEqual(find(build, '012,345,000'), [])
  })
}

check('the no-0 form is only added for a number long enough to be one', () => {
  const guard = load('lib/phoneSearchGuard.ts')
  assert.deepEqual(guard.nationalDigitForms('012345678'), ['12345678'])
  assert.deepEqual(guard.nationalDigitForms('85512345678'), ['012345678', '12345678'])
  assert.deepEqual(guard.nationalDigitForms('0085512345678'), ['012345678', '12345678'])
  assert.deepEqual(guard.nationalDigitForms('01234'), [], 'four digits after the 0 is a fragment')
  assert.deepEqual(guard.nationalDigitForms('012345'), ['12345'])
  assert.deepEqual(guard.nationalDigitForms('12345678'), [])
  assert.deepEqual(guard.nationalDigitForms('345'), [])
  assert.deepEqual(guard.typedPhoneDigitForms('+855 12 345 678').sort(), ['012345678', '12345678', '85512345678'])
})

check('the clause reads the digits index, not the table', () => {
  const clause = buildContactMatchClause('customers', '+855 12 345 678', 'search')
  assert.match(clause.sql, /customers_phone_digits_fts/)
  assert.ok(!clause.scansRows, 'no row-by-row comparison')
})

// The no-0 form is DERIVED from what was typed, so it must find a stored number whole (primary or Contact Option) and must not read or return a longer
// number that merely ends in it: on the read-budget seed (phones 0000000123, 0000001230 ...) it read and returned eleven customers for one typed number.
raw.prepare('INSERT INTO customers (id, name, phone, phone_normalized, address) VALUES (7, \'Option without zero\', \'011 000 000\', \'011000000\', @address)')
  .run({ address: '[{"label":"Work","phone":"12 345 678"},{"label":"Home","phone":"098 111 222"}]' })
raw.prepare('INSERT INTO customers (id, name, phone, phone_normalized) VALUES (8, \'Longer number ending in it\', \'112345678\', \'112345678\')').run()

for (const [label, build] of builders) {
  for (const typed of ['012 345 678', '012345678', '+855 12 345 678', '855 12 345 678']) {
    check(`${label}: typed ${JSON.stringify(typed)} finds a Contact Option stored without its 0 and not a longer number ending in the same digits`, () => {
      assert.deepEqual(find(build, typed), [1, 2, 3, 7])
    })
  }
  check(`${label}: a typed fragment without the 0 still finds the longer number that holds it`, () => {
    assert.deepEqual(find(build, '12345678'), [1, 2, 3, 7, 8])
    assert.deepEqual(find(build, '345 678'), [1, 2, 3, 7, 8])
  })
  check(`${label}: a whole number typed with commas keeps the same split`, () => {
    assert.deepEqual(find(build, '012,345,678'), [1, 2, 3, 7])
  })
}

check('the derived no-0 form is matched as a whole stored number in the digits and exactly in the key', () => {
  const clause = buildContactMatchClause('customers', '012345678', 'search')
  const param = Object.values(clause.params).find((value) => String(value).startsWith('{digits}'))
  assert.equal(param, '{digits} : ("012345678" OR "85512345678" OR ^"12345678 " OR " 12345678") OR {key} : ("=012345678=" OR "=85512345678=" OR "=12345678=")')
})

console.log(`test-customer-phone-forms-pure.cjs: ${passed} checks passed`)
