// Safety of .github/workflows/turso-speed.yml and what it runs (scripts/speed/): who can start it, that the throw-away
// Worker shares nothing with any shop, that it is always removed, and that no key or address is printed.
// Run: node scripts/test-turso-speed-workflow-pure.cjs
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { configOf, publishArgs, wrangler, leftovers, NAME, NAMES } = require('./speed/deploy.cjs')
const { compare } = require('./speed/measure.cjs')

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
  assert.ok(WORKFLOW.indexOf('name: Remove the Worker') > WORKFLOW.indexOf('name: Publish on Turso'))
  assert.match(step('Measure or only remove'), /lane\/turso-go-r4-clean-\*/)
  for (const one of steps.filter((text) => /deploy\.cjs (?:make|deploy)|COPY_RUN: fill|measure\.cjs/.test(text))) assert.match(one, /if: \$\{\{ env\.MEASURE == 'yes' \}\}/)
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

check('the ids are filled in; only the Turso publish names a database, no config does', () => {
  const ids = { db: 'ID-A', importDb: 'ID-B', kv: 'ID-C' }
  const filled = configOf(CONFIG, ids)
  for (const id of Object.values(ids)) assert.ok(filled.includes(`"${id}"`))
  assert.doesNotMatch(filled, /__\w+__|DB_BACKEND/)
  assert.ok(publishArgs('turso').join(' ').endsWith('--var DB_BACKEND:libsql'))
  assert.ok(!publishArgs('d1').join(' ').includes('DB_BACKEND'))
})

check('the Worker answers 404 without this run\'s key, before the app', () => {
  const entry = read('cloudflare', 'scripts', 'speed', 'entry.ts')
  const handler = entry.slice(entry.indexOf('async fetch('))
  assert.ok(handler.indexOf("status: 404") > 0 && handler.indexOf("status: 404") < handler.indexOf('app.fetch('))
  assert.match(handler, /!env\.SPEED_KEY \|\| !sameText\(/)
  assert.doesNotMatch(entry, /console\./)
})

check('the deploy tool passes secrets on standard input and prints no answer of wrangler', () => {
  const tool = read('cloudflare', 'scripts', 'speed', 'deploy.cjs')
  assert.match(tool, /\['secret', 'bulk', '-c', CONFIG\], JSON\.stringify\(secrets\)/)
  assert.doesNotMatch(tool, /console\.log\([^)]*(?:\.out\b|secrets|SPEED_KEY|TOKEN)/)
  const run = spawnSync(process.execPath, [path.join(__dirname, 'speed', 'deploy.cjs'), 'nothing'], { encoding: 'utf8' })
  assert.equal(run.status, 1)
  assert.match(run.stdout, /^::error::make, deploy d1\|turso, or remove$/m)
})

check('a wrangler run never starts inside the repository, and its folder is removed', () => {
  let cwd
  wrangler(['d1', 'list'], undefined, (command, args, options) => {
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
  assert.deepEqual(leftovers(account([`${NAME}-x`])), [`database ${NAME}-x`, `cache ${NAME}-x`, `file bucket ${NAME}-x`])
  assert.equal(leftovers(() => ({ ok: false, stdout: '', out: 'Authentication error [code: 10000]' })).length, 5)
  assert.equal(leftovers(() => ({ ok: true, stdout: 'something else', out: '' })).filter((one) => one.endsWith('(list not read)')).length, 3)
})

check('Turso is shown beside D1, request by request', () => {
  const one = (ms) => ({ requests: [{ label: 'sale, 3 lines', ms: { median: ms, p95: ms * 2 } }] })
  assert.match(compare(one(300), one(100)), /^sale, 3 lines \| 300 \/ 600 \| 100 \/ 200 \| 3, 3$/m)
})

console.log(`\n${passed} checks passed`)
