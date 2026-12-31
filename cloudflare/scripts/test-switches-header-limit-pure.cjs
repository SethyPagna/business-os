'use strict'
// The X-BOS-Switches header (lib/readSwitches.ts) has one name per known read switch. The frontend (frontend/src/api/serverSignals.ts parseSwitchesHeader)
// throws the WHOLE header away when it is longer than its limit or any part does not parse: every switch then reads as off in the browser and the epoch
// signal is lost, with nothing logged. This test builds the header for every known switch in its longest state (all on, a 15-digit epoch) and fails when
// it exceeds the limit the frontend source states, or when a switch name could not be parsed there, so the next switch cannot break it silently.
// Run (from cloudflare/): node scripts/test-switches-header-limit-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

function load(relative, requireFor = require, transform = (text) => text) {
  const filename = path.join(__dirname, '..', 'src', relative)
  const { outputText } = ts.transpileModule(transform(fs.readFileSync(filename, 'utf8')), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: filename })
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(mod.exports, requireFor, mod, filename, path.dirname(filename))
  return mod.exports
}

const planTier = load('lib/planTier.ts')
const requireFor = (id) => (id === './db' ? { getDb() { throw new Error('no database here') } } : id === './analytics' ? { recordAnalytics() {} } : id === './planTier' ? planTier : require(id))
const sw = load('lib/readSwitches.ts', requireFor)
const frontend = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'api', 'serverSignals.ts'), 'utf8')
const limitMatch = /export function parseSwitchesHeader[\s\S]*?value\.length > ([\d_]+)/.exec(frontend)
const nameMatch = /const pair = \/\^\(\[a-z\]\[a-z0-9_\]\{0,(\d+)\}\)=\(\\d\{1,(\d+)\}\)\$\/\.exec/.exec(frontend)
assert.ok(limitMatch && nameMatch, 'the frontend parser changed shape: update this test to read its limits')
const PAGE_LIMIT = Number(limitMatch[1].replace(/_/g, ''))
// Release 45, live since 28 Dec 2026, takes 1,000; a page of an older release drops a header above 400 and then reads every switch as off, which is the older way of asking, never a wrong answer.
const LIMIT = PAGE_LIMIT
assert.equal(PAGE_LIMIT, 1000, 'the page takes a header of up to 1,000 characters')
const NAME_MAX = Number(nameMatch[1]) + 1
const EPOCH_DIGITS = Number(nameMatch[2])

function longestHeader(module_) {
  const switches = Object.fromEntries(module_.KNOWN_READ_SWITCHES.map((name) => [name, 'on']))
  const epoch = Number('9'.repeat(EPOCH_DIGITS))
  const env = { PLAN_TIER: 'free' }
  const store = module_.createReadSwitchStore({ now: () => 1_000_000 })
  store.prime(env, module_.parseReadSwitches(JSON.stringify({ epoch, switches })))
  return store.header()
}

let passed = 0
function check(name, fn) {
  try { fn(); passed += 1; console.log(`PASS ${name}`) } catch (error) { process.exitCode = 1; console.error(`FAIL ${name}\n  ${error.message}`) }
}

check(`the header for every known switch, all on, a ${EPOCH_DIGITS}-digit epoch, stays within the ${LIMIT} characters that open pages take (headroom reported)`, () => {
  const header = longestHeader(sw)
  assert.ok(header && header.startsWith('e='), 'the header is built')
  console.log(`  ${sw.KNOWN_READ_SWITCHES.length} switches, ${header.length} of ${LIMIT} characters, ${LIMIT - header.length} left`)
  assert.ok(header.length <= LIMIT, `X-BOS-Switches is ${header.length} characters; a page that is open drops the whole header above ${LIMIT}. Shorten the names.`)
})

check('every known switch name parses in the frontend (lower case, digits and underscore, within the name length)', () => {
  for (const name of sw.KNOWN_READ_SWITCHES) {
    assert.ok(new RegExp(`^[a-z][a-z0-9_]{0,${NAME_MAX - 1}}$`).test(name), `${name} would make the frontend drop the whole header`)
  }
})

check('positive control: one more switch than the limit allows is caught', () => {
  const extra = Array.from({ length: 60 }, (_, i) => `'extra_switch_number_${i}'`).join(', ')
  const grown = load('lib/readSwitches.ts', requireFor, (text) => text.replace(/('[a-z0-9_]+')\] as const/, `$1, ${extra}] as const`))
  assert.ok(grown.KNOWN_READ_SWITCHES.length === sw.KNOWN_READ_SWITCHES.length + 60, 'the control really added sixty switches')
  assert.ok(longestHeader(grown).length > LIMIT, 'sixty long names must exceed the limit, so the first check can fail')
})

console.log(`${passed} checks passed`)
