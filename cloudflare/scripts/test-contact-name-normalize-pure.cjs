'use strict'
// M10: one table of name pairs, run through the Worker rule, its SQL twin (the database lookups) and the browser copy.
// Stored names are never rewritten; this is the comparison rule only.
// Run (from cloudflare/): node scripts/test-contact-name-normalize-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const Database = require('better-sqlite3')

function load(file, deps = {}) {
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: file })
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', outputText)(mod.exports, (specifier) => deps[specifier] || require(specifier), mod)
  return mod.exports
}

const lib = path.join(__dirname, '..', 'src', 'lib')
const worker = load(path.join(lib, 'contactDuplicates.ts'), {
  './contactOptions': load(path.join(lib, 'contactOptions.ts')),
  './phone': load(path.join(lib, 'phone.ts')),
  './sqlBinding': load(path.join(lib, 'sqlBinding.ts')),
})

const ZWSP = '\u200B'
const ZWNJ = '\u200C'
const ZWJ = '\u200D'
const COENG = '\u17D2'
const SOK = '\u179F\u17BB\u1781' // sok
const DARA = '\u178A\u17B6\u179A\u17B6' // dara

const same = [
  ['zero-width space in Khmer', SOK + DARA, SOK + ZWSP + DARA],
  ['zero-width space at both ends', SOK, ZWSP + SOK + ZWSP],
  ['zero-width non-joiner before a register shifter', '\u1794\u17C9\u17B8', '\u1794' + ZWNJ + '\u17C9\u17B8'],
  ['zero-width joiner', SOK + DARA, SOK + ZWJ + DARA],
  ['word joiner', SOK + DARA, SOK + '\u2060' + DARA],
  ['byte-order mark', SOK, '\uFEFF' + SOK],
  ['soft hyphen', 'Sokdara', 'Sok\u00ADdara'],
  ['no-break space', SOK + ' ' + DARA, SOK + '\u00A0' + DARA],
  ['ideographic and thin spaces', 'Sok Dara', 'Sok\u3000Dara\u2009'],
  ['double and triple spaces', 'Sok Dara', '  Sok   Dara '],
  ['eight spaces', 'Sok Dara', 'Sok        Dara'],
  ['tab', 'Sok Dara', 'Sok\tDara'],
  ['spaces around a zero-width space', 'Sok Dara', 'Sok ' + ZWSP + ' Dara'],
  ['Latin case', 'Sok Dara', 'sOK dARA'],
  ['NFC and NFD', 'Ren\u00E9 Sok', 'Rene\u0301 Sok'],
]
const different = [
  ['a different Khmer consonant', SOK, '\u179F\u17BB\u1782'],
  ['a different vowel sign', '\u1780\u17B6', '\u1780\u17B7'],
  ['coeng kept: a subscript is not a second full consonant', '\u1780' + COENG + '\u179A', '\u1780\u179A'],
  ['a register shifter kept', '\u1794\u17C9\u17B8', '\u1794\u17B8'],
  ['bantoc kept', '\u1780\u1780\u17CB', '\u1780\u1780'],
  ['a real space kept', SOK + ' ' + DARA, SOK + DARA],
  ['an accent kept', 'Ren\u00E9', 'Rene'],
  ['different Latin names', 'Sok Dara', 'Sok Darah'],
]

;(async () => {
  const browser = await import(require('node:url').pathToFileURL(path.join(__dirname, '..', '..', 'frontend', 'src', 'utils', 'contactName.ts')).href)
  const db = new Database(':memory:')
  // The database lookup: one stored name against the key forms the Worker binds.
  const sqlFinds = (stored, typed) => {
    const keys = worker.contactNameKeys(typed)
    const bound = Object.keys(keys).map((name) => '@' + name).join(', ')
    return db.prepare(`SELECT ${worker.contactNameSql('@stored')} IN (${bound}) AS hit`).get({ stored, ...keys }).hit === 1
  }
  let checked = 0
  // SQLite leaves a non-ASCII capital as it is, so the very same name must still be found.
  for (const [label, name] of [
    ['French capital', 'REN\u00C9 SOK'],
    ['an accented brand', "L'OR\u00C9AL"],
    ['Vietnamese D with stroke', '\u0110\u1EB7ng Th\u1ECB'],
    ['Cyrillic capitals', '\u0418\u0412\u0410\u041D'],
    ['full-width Latin', '\uFF33\uFF2F\uFF2B'],
    ['accented capital with hidden characters', 'REN\u00C9' + ZWSP + '  SOK'],
    ['mixed composition', 'Ren\u00E9 Rene\u0301'],
  ]) {
    assert.ok(sqlFinds(name, name), `SQL finds the identical name: ${label}`)
    checked += 1
  }
  assert.ok(sqlFinds('REN\u00C9  SOK', 'REN\u00C9' + ZWSP + ' SOK'), 'SQL finds the same capitals spaced differently')
  for (const [label, a, b] of same) {
    assert.equal(worker.normalizeContactName(a), worker.normalizeContactName(b), `Worker must match: ${label}`)
    assert.equal(browser.normalizeContactName(a), worker.normalizeContactName(a), `browser and Worker agree: ${label}`)
    assert.equal(browser.normalizeContactName(b), worker.normalizeContactName(b), `browser and Worker agree: ${label}`)
    // SQLite lowers ASCII only and cannot compose, so these two directions are the ones it is asked for.
    assert.ok(sqlFinds(b, a), `SQL finds the stored variant: ${label}`)
    const classified = worker.classifyContactDuplicates({ name: a, phones: [] }, [{ id: 1, name: b, phone: null, address: null }])
    assert.equal(classified[0]?.severity, 'name_only', `classifier: ${label}`)
    assert.equal(classified[0].name, b, `the stored name is shown as typed: ${label}`)
    checked += 1
  }
  for (const [label, a, b] of different) {
    assert.notEqual(worker.normalizeContactName(a), worker.normalizeContactName(b), `Worker must not match: ${label}`)
    assert.notEqual(browser.normalizeContactName(a), browser.normalizeContactName(b), `browser must not match: ${label}`)
    assert.ok(!sqlFinds(b, a), `SQL must not match: ${label}`)
    checked += 1
  }
  console.log(`${checked} name pairs passed (Worker, SQL, browser)`)
})().catch((error) => { console.error(error); process.exit(1) })
