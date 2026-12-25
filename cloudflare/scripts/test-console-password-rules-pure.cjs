// The rules for the console owner's password. Run: node scripts/test-console-password-rules-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const ROOT = path.join(__dirname, '..')

function load(rel) {
  const source = fs.readFileSync(path.join(ROOT, rel), 'utf8')
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const mod = { exports: {} }
  new Function('module', 'exports', output)(mod, mod.exports)
  return mod.exports
}

const { consolePasswordProblem } = load('console/src/passwordRules.ts')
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
const answers = (passwords, expected, username = 'owner') => {
  for (const password of passwords) assert.equal(consolePasswordProblem(password, username), expected, password)
}

check('a few characters repeated is refused', () => {
  answers(['abababababababab', 'abcabcabcabcabc', '1212121212121212', 'aAaAaAaAbBbBbB'], 'password_known_leaked')
})
check('five different characters are refused, six are accepted', () => {
  answers(['kvzjqkvzjqkvzj', 'kKvVzZjJqQkvzj'], 'password_known_leaked')
  answers(['kvzjqmkvzjqmkv'], null)
})
// Five emoji are ten UTF-16 units, six of them different.
check('characters are counted by code point', () => {
  answers(['😀😁😂😃😄😀😁'], 'password_known_leaked')
})
check('long passphrases of made-up words are accepted', () => {
  answers(['brimvot quandle zephik', 'tuvira-olkem-dasquin-42', 'marnoo.plivet.gastorn', 'ភ្នំ-ទន្លេ-ផ្កា-មេឃ-៧៣'], null)
})
check('the earlier rules answer as before', () => {
  answers(['short1'], 'password_too_short')
  answers(['river-aaaa-ticket-92', 'my-flexos-ticket-92', '12345678901234'], 'password_known_leaked')
  answers(['Sokha-shop-4471-x'], 'password_known_leaked', 'sokha')
})

process.stdout.write(`${count - failed}/${count} passed\n`)
process.exitCode = failed ? 1 : 0
