'use strict'
// Once the config names Turso, a script that reaches the main database goes there (deploy-kit/libsql.cjs) and fails without
// the Turso settings. Every step of ops.yml, deploy.yml and consistency-watch.yml that runs a script of ops/scripts must
// be listed here with what it does to that database, and must be given the settings for it.
// Run: node scripts/test-workflow-turso-settings-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..', '..')
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n')

const READ = ['TURSO_DB_URL', 'TURSO_CHECK_TOKEN']
const WRITE = [...READ, 'TURSO_MIGRATE_TOKEN']
const D1_ONLY = 'd1-only'
const NONE = []
const STEPS = {
  'ops-d1-export': READ,
  'ops-consistency': READ,
  'ops-d1-physical-export': READ,
  'ops-settings-upsert': WRITE,
  'ops-read-switch': WRITE,
  'ops-month-start': WRITE,
  'ops-admin-way-back': WRITE,
  // Time Travel bookmark only, which Turso does not have: refused there.
  'ops-branch-cutover': D1_ONLY,
  // open-old writes the old D1 database, and only under a config that names D1.
  'ops-database-copy': D1_ONLY,
  // Loads a backup into an empty Turso: the shop's pair or the rehearsal's own, the other one empty.
  'ops-backup-load': ['TURSO_DB_URL', 'TURSO_MIGRATE_TOKEN', 'TURSO_TEST_DB_URL', 'TURSO_TEST_AUTH_TOKEN'],
  'ops-r2': NONE,
  'ops-r2-inventory': NONE,
  'ops-r2-retire': NONE,
  'ops-secret-names': NONE,
  'export-records': NONE,
  'release prepare': NONE,
  'release gates': NONE,
  'release snapshot': READ,
  'release migrations': WRITE,
  'release deploy': NONE,
  'release live': READ,
}
// What an ops script holds when it sends the database anything.
const REACHES = /'d1',\s*'(execute|migrations|time-travel|export)'|\bwranglerArgs\(/

function stepsOf(file) {
  const out = []
  for (const step of read('.github', 'workflows', file).split(/\n      - /).slice(1)) {
    for (const [, script, argument] of step.matchAll(/\bnode (?:kit\/)?ops\/scripts\/(?:deploy-kit\/)?([\w-]+)\.[mc]js(?: +([\w@-]+))?/g)) {
      let name = script
      if (script === 'release') name = `release ${argument.startsWith('@') ? /\$kitArgs = @\('([a-z]+)'/.exec(step)[1] : argument}`
      out.push({ file, name, env: new Set([...step.matchAll(/^ {10}([A-Z_]+): /gm)].map((match) => match[1])) })
    }
  }
  return out
}

const steps = ['ops.yml', 'deploy.yml', 'consistency-watch.yml'].flatMap(stepsOf)
assert.ok(steps.length >= 20, `only ${steps.length} script steps were seen`)
const seen = new Set()
for (const step of steps) {
  const needs = STEPS[step.name]
  assert.ok(needs, `${step.file}: ${step.name} is not listed with what it does to the main database`)
  seen.add(step.name)
  if (needs !== D1_ONLY) for (const setting of needs) assert.ok(step.env.has(setting), `${step.file}: ${step.name} runs without ${setting}`)
  if (needs === READ) assert.ok(!step.env.has('TURSO_MIGRATE_TOKEN'), `${step.file}: ${step.name} reads and holds the key that can write`)
  if (step.name.startsWith('ops-') && REACHES.test(read('ops', 'scripts', `${step.name}.mjs`))) {
    assert.ok(needs === D1_ONLY || needs.length, `${step.name} reaches the main database but is listed as not doing so`)
  }
}
assert.deepEqual(Object.keys(STEPS).filter((name) => !seen.has(name)), [], 'listed but run by no step')
console.log(`test-workflow-turso-settings-pure: ${steps.length} script steps have the settings their database work needs`)
