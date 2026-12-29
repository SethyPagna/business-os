// Safety of .github/workflows/turso-speed.yml and what it runs (scripts/speed/): who can start it, that the throw-away
// Worker shares nothing with any shop, that it is always removed, and that no key or address is printed.
// Run: node scripts/test-turso-speed-workflow-pure.cjs
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { configOf, publishArgs, wrangler, leftovers, reasonOf, NAME, NAMES } = require('./speed/deploy.cjs')
const { started } = require('./speed/measure.cjs')

const ROOT = path.join(__dirname, '../..')
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n')
const WORKFLOW = read('.github', 'workflows', 'turso-speed.yml')
const CONFIG = read('cloudflare', 'scripts', 'speed', 'wrangler.speed.toml')
const SECRETS = ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'TURSO_TEST_AUTH_TOKEN', 'TURSO_TEST_DB_URL']

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`PASS ${name}`)
}

const topBlock = (text, key) => new RegExp(`^${key}:\\n((?:(?: .*)?\\n)+)`, 'm').exec(text)?.[1] ?? ''
const code = (text) => text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n')
const steps = WORKFLOW.split(/\n {6}- name: /).slice(1)
const step = (name) => steps.find((one) => one.startsWith(`${name}\n`)) ?? ''

check('only a push to an r4 branch or a run by hand starts it, one at a time with the rehearsal', () => {
  const on = topBlock(WORKFLOW, 'on')
  assert.deepEqual([...on.matchAll(/^ {2}([a-z_]+):/gm)].map((found) => found[1]), ['push', 'workflow_dispatch'])
  assert.deepEqual([...on.matchAll(/^ {6}- '([^']+)'$/gm)].map((found) => found[1]), ['lane/turso-go-r4-**'])
  assert.equal(topBlock(WORKFLOW, 'permissions').trim(), 'contents: read')
  assert.match(topBlock(WORKFLOW, 'concurrency'), /^ {2}group: turso-rehearsal\n {2}cancel-in-progress: false\n/)
  assert.match(WORKFLOW, /^ {4}environment: production$/m)
  assert.match(WORKFLOW, /node-version: 24\.22\.2\n/)
  for (const found of WORKFLOW.matchAll(/uses: ([^\s]+)/g)) assert.match(found[1], /^actions\/[\w/-]+@v\d+$/)
})

check('four secrets, only as env of a step; keys of the run are masked before they are kept', () => {
  assert.deepEqual([...new Set([...code(WORKFLOW).matchAll(/secrets\.(\w+)/g)].map((found) => found[1]))].sort(), SECRETS)
  assert.doesNotMatch(code(WORKFLOW), /^ {0,4}env:/m)
  for (const line of code(WORKFLOW).split('\n').filter((one) => one.includes('secrets.'))) assert.match(line, /^ {10}(\w+): \$\{\{ secrets\.\1 \}\}$/)
  assert.doesNotMatch(step('Install packages (cloudflare)'), /secrets\./)
  assert.match(step('Make this run\'s key and password'), /::add-mask::\$value"\n\s+"\$name=\$value" >> \$env:GITHUB_ENV/)
  assert.doesNotMatch(code(WORKFLOW), /echo \$env:|Write-Output \$env:|Get-ChildItem env:|toJSON\(/)
})

check('the Worker is removed and the test database emptied whatever happened', () => {
  assert.match(step('Remove the Worker and everything it made'), /\n {8}if: \$\{\{ always\(\) \}\}\n/)
  assert.match(step('Empty the test database'), /\n {8}if: \$\{\{ always\(\) && env\.MEASURE == 'yes' \}\}\n/)
  assert.match(step('Measure or only remove'), /lane\/turso-go-r4-clean-\*/)
  for (const one of steps.filter((text) => /deploy\.cjs (?:make|deploy)|COPY_RUN: fill|measure\.cjs/.test(text))) assert.match(one, /if: \$\{\{ env\.MEASURE == 'yes' \}\}/)
})

check('nothing is written to Turso before the Worker stands and reaches it', () => {
  const order = ['Make the Worker and see it reach the empty test database', 'Fill the test database with the made-up shop', 'Measure', 'Remove the Worker and everything it made', 'Empty the test database']
  assert.deepEqual(steps.map((one) => one.split('\n')[0]).filter((name) => order.includes(name)), order)
  assert.match(step(order[0]), /deploy\.cjs make\n[\s\S]*deploy\.cjs deploy\n[\s\S]*measure\.cjs start\n/)
  assert.equal(step(order[0]).split('if ($LASTEXITCODE) { exit 1 }').length, 3)
})

check('the two copy steps have row caps of their own', () => {
  for (const name of ['Fill the test database with the made-up shop', 'Empty the test database']) {
    assert.match(step(name), /REHEARSAL_MAX_ROWS_READ: 1500000\n {10}REHEARSAL_MAX_ROWS_WRITTEN: 30000\n/)
    assert.match(step(name), /COPY_TARGET: real\n/)
  }
})

check('the config shares nothing with a shop: own names, no domain, no crons, no queues, no outside service', () => {
  const settings = code(CONFIG)
  assert.match(settings, new RegExp(`^name = "${NAME}"$`, 'm'))
  assert.doesNotMatch(settings, /account_id|routes|custom_domain|\[triggers\]|crons|queues|analytics|images|TELEGRAM|RESEND|GOOGLE|SENTRY|BUSINESS_OS_PUBLIC_URL|assets\]/i)
  assert.match(settings, /^region = "aws:ap-southeast-1"$/m)
  assert.ok(read('cloudflare', 'wrangler.toml').includes('region = "aws:ap-southeast-1"'), 'the shop is placed there')
  const resources = (text) => [...text.matchAll(/^\s*(?:database_id|id|database_name|bucket_name|queue)\s*=\s*"([^"]+)"/gm)].map((found) => found[1])
  const production = resources(read('cloudflare', 'wrangler.toml'))
  assert.ok(production.length >= 5)
  assert.deepEqual(resources(settings).filter((value) => production.includes(value)), [], 'a shop id or name is in the speed config')
  for (const name of Object.values(NAMES)) assert.ok(name.startsWith(`${NAME}-`))
})

check('the cache id is filled in; there is no D1, and only the publish names a database', () => {
  const filled = configOf(CONFIG, 'ID-C')
  assert.ok(filled.includes('id = "ID-C"'))
  assert.doesNotMatch(filled, /__\w+__|DB_BACKEND|d1_databases/)
  assert.ok(publishArgs().join(' ').endsWith('--var DB_BACKEND:libsql'))
})

check('the Worker answers 404 without this run\'s key, before the app', () => {
  const entry = read('cloudflare', 'scripts', 'speed', 'entry.ts')
  const handler = entry.slice(entry.indexOf('async fetch('))
  assert.ok(handler.indexOf("status: 404") > 0 && handler.indexOf("status: 404") < handler.indexOf('app.fetch('))
  assert.match(handler, /!env\.SPEED_KEY \|\| !sameText\(/)
  assert.doesNotMatch(entry, /console\./)
})

check('the deploy tool passes secrets on standard input and prints of wrangler only the masked reason', () => {
  const tool = read('cloudflare', 'scripts', 'speed', 'deploy.cjs').replaceAll('reasonOf(result.out)', 'the reason')
  assert.match(tool, /\['secret', 'bulk', '-c', CONFIG\], JSON\.stringify\(secrets\)/)
  assert.doesNotMatch(tool, /console\.log\([^)]*(?:\.out\b|secrets|SPEED_KEY|TOKEN)/)
  assert.doesNotMatch(tool, /new Error\([^)]*\.out\b/)
  const run = spawnSync(process.execPath, [path.join(__dirname, 'speed', 'deploy.cjs'), 'nothing'], { encoding: 'utf8' })
  assert.equal(run.status, 1)
  assert.match(run.stdout, /^::error::make, deploy or remove$/m)
})

check('a failure says why, with addresses, ids, names and keys masked', () => {
  const id = 'ab'.repeat(16)
  const why = reasonOf(`
 wrangler 4.116.0
 ---------------
 In account "Somebody's Account" (${id})
\x1b[31mX \x1b[41;31m[\x1b[41;97mERROR\x1b[41;31m]\x1b[0m A request to the Cloudflare API (/accounts/${id}/r2/buckets) failed.

  Please enable R2 for somebody@example.com at https://dash.cloudflare.com/${id} or on x-y.workers.dev, "Somebody's Account" [code: 10042]

  If you think this is a bug, open an issue`)
  assert.match(why, /^X \[ERROR\] A request to the Cloudflare API .* failed\. Please enable R2 for \[mail\] at \[address\] or on \[address\], \[account\] \[code: 10042\]$/)
  assert.equal(reasonOf('Migration 0064_x.sql failed: no such table: products'), 'Migration 0064_x.sql failed: no such table: products')
  assert.equal(reasonOf(''), 'no answer')
  process.env.SPEED_KEY = 'short-key'
  try { assert.equal(reasonOf('error: short-key refused'), 'error: [secret] refused') } finally { delete process.env.SPEED_KEY }
})

check('a wrangler run never starts inside the repository, and its folder is removed', () => {
  let cwd
  wrangler(['kv', 'namespace', 'list'], undefined, (command, args, options) => {
    cwd = options.cwd
    assert.deepEqual(fs.readdirSync(cwd), [], 'the folder is empty')
    return { status: 0 }
  })
  for (let folder = cwd; ; folder = path.dirname(folder)) {
    assert.ok(!['.git', 'wrangler.toml', 'wrangler.json', 'wrangler.jsonc'].some((name) => fs.existsSync(path.join(folder, name))), 'a repository or a config is above the folder')
    if (path.dirname(folder) === folder) break
  }
  assert.ok(path.relative(ROOT, cwd).startsWith('..') || path.isAbsolute(path.relative(ROOT, cwd)))
  assert.ok(!fs.existsSync(cwd))
  assert.equal(read('cloudflare', 'scripts', 'speed', 'deploy.cjs').split('spawn(').length, 2, 'one place starts wrangler')
})

check('what is left is read from the account; an unreadable list is red', () => {
  const absent = (args) => ({ ok: false, stdout: '', out: args[0] === 'r2' ? 'no [code: 10006]' : 'no [code: 10007]' })
  const account = (names) => (args) => {
    if (args.includes('info') || args[0] === 'deployments') return absent(args)
    if (args[0] === 'r2') return { ok: true, stdout: `Listing buckets...\n${names.map((name) => `name:           ${name}`).join('\n')}`, out: '' }
    return { ok: true, stdout: JSON.stringify(names.map((name) => ({ name, title: name }))), out: '' }
  }
  assert.deepEqual(leftovers(account(['a-shop-of-its-own'])), [])
  assert.deepEqual(leftovers(account([`${NAME}-x`])), [`cache ${NAME}-x`, `file bucket ${NAME}-x`])
  assert.equal(leftovers(() => ({ ok: false, stdout: '', out: 'Authentication error [code: 10000]' })).length, 4)
  assert.equal(leftovers(() => ({ ok: true, stdout: 'something else', out: '' })).filter((one) => one.endsWith('(list not read)')).length, 2)
})

/** started() waits, so it is checked after the others. */
async function start() {
  const good = { status: 200, speed: [1, 1, 0, 0, 3], metered: true }
  const closed = { status: 404, speed: [0, 0, 0, 0, 0] }
  const answers = (first, wrong = []) => { const left = [...first], others = [...wrong]; return async (key) => (key === 'right' ? left.shift() ?? good : others.shift() ?? closed) }
  await started(answers([closed, { ...good, speed: [0, 0, 0, 0, 1] }]), 'right', { tries: 3, pause: 0 })
  await assert.rejects(started(async () => ({ status: 500, json: { code: 'database_unavailable' }, speed: [1, 0, 0, 0, 1], metered: true }), 'right', { tries: 2, pause: 0 }), /does not reach the database: 500 database_unavailable$/)
  await assert.rejects(started(async () => good, 'right', { tries: 3, pause: 0 }), /answers without the key of this run: 200/)
  // Run 52490758403: a place that did not know the new address yet is not an open door.
  const notYet = { status: 503, json: null, words: 'error code: 1042 at abc.someone.workers.dev', speed: [0, 0, 0, 0, 0], metered: false }
  await started(answers([], [{ ...notYet, status: 0 }, notYet]), 'right', { tries: 3, pause: 0 })
  await assert.rejects(started(answers([], [notYet, notYet]), 'right', { tries: 2, pause: 0 }), /a wrong key is not answered with 404 but: 503 "error code: 1042 at \[address\]"$/)
  passed += 1
  console.log('PASS the start waits for the address, says why it fails, and refuses an open door')
}

start().then(() => console.log(`\n${passed} checks passed`), (error) => { console.error(error); process.exitCode = 1 })
