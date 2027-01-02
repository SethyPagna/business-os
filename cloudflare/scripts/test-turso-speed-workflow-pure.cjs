// Safety of .github/workflows/turso-speed.yml and what it runs (scripts/speed/): who can start it, that the throw-away
// Workers share nothing with any shop, that they and the D1 of the run are always removed and no other D1 ever is, and that no
// key or address is printed.
// Run: node scripts/test-turso-speed-workflow-pure.cjs
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { configOf, publishArgs, onceMore, wrangler, leftovers, makeD1, deleteD1, shopDatabases, reasonOf, NAME, NAMES, WORKERS, MADE_D1 } = require('./speed/deploy.cjs')
const { started, copyResult } = require('./speed/measure.cjs')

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
  assert.match(step('Remove the Workers and everything the run made'), /\n {8}if: \$\{\{ always\(\) \}\}\n/)
  assert.match(step('Empty the test database'), /\n {8}if: \$\{\{ always\(\) && env\.MEASURE == 'yes' \}\}\n/)
  assert.match(step('Measure or only remove'), /lane\/turso-go-r4-clean-\*/)
  for (const one of steps.filter((text) => /deploy\.cjs (?:make|deploy)|COPY_RUN: fill|measure\.cjs/.test(text))) assert.match(one, /if: \$\{\{ env\.MEASURE == 'yes'( && env\.WAY_ONLY != 'yes')? \}\}/)
})

check('nothing is written to Turso before both Workers stand and reach their databases', () => {
  const order = ['Make the Workers and see them reach their empty databases', 'Fill the test database with the made-up shop', 'Bring the made-up shop to the D1', 'Measure', 'Remove the Workers and everything the run made', 'Empty the test database']
  assert.deepEqual(steps.map((one) => one.split('\n')[0]).filter((name) => order.includes(name)), order)
  assert.match(step(order[0]), /deploy\.cjs make\n[\s\S]*deploy\.cjs deploy\n[\s\S]*measure\.cjs start\n/)
  assert.equal(step(order[0]).split('if ($LASTEXITCODE) { exit 1 }').length, 3)
})

check('the two copy steps have row caps of their own', () => {
  for (const name of ['Fill the test database with the made-up shop', 'Empty the test database']) {
    assert.match(step(name), /REHEARSAL_MAX_ROWS_READ: 600000\n {10}REHEARSAL_MAX_ROWS_WRITTEN: 30000\n/)
    assert.match(step(name), /COPY_TARGET: real\n/)
  }
})

check('the config shares nothing with a shop: own names, no domain, no crons, no queues, no outside service', () => {
  const settings = code(CONFIG)
  assert.match(settings, /^name = "__NAME__"$/m)
  assert.deepEqual(WORKERS, { turso: NAME, d1: `${NAME}-d1`, free: `${NAME}-free` })
  assert.doesNotMatch(settings, /account_id|routes|custom_domain|\[triggers\]|crons|queues|analytics|images|TELEGRAM|RESEND|GOOGLE|SENTRY|BUSINESS_OS_PUBLIC_URL|assets\]/i)
  assert.match(settings, /^region = "aws:ap-southeast-1"$/m)
  assert.ok(read('cloudflare', 'wrangler.toml').includes('region = "aws:ap-southeast-1"'), 'the shop is placed there')
  const resources = (text) => [...text.matchAll(/^\s*(?:database_id|id|database_name|bucket_name|queue)\s*=\s*"([^"]+)"/gm)].map((found) => found[1])
  const production = resources(read('cloudflare', 'wrangler.toml'))
  assert.ok(production.length >= 5)
  assert.deepEqual(resources(settings).filter((value) => production.includes(value)), [], 'a shop id or name is in the speed config')
  for (const name of [NAMES.bucket, ...Object.values(NAMES.kv)]) assert.ok(name.startsWith(`${NAME}-`))
  assert.deepEqual(Object.keys(NAMES.kv), Object.keys(WORKERS), 'each Worker keeps its own answers')
})

check('each Worker gets its own cache and this run\'s D1; only the publish of the first names Turso', () => {
  const d1 = { id: 'ID-D', name: 'NAME-D' }
  const [turso, onD1] = ['turso', 'd1'].map((side) => configOf(CONFIG, side, `ID-${side}`, d1))
  for (const [side, filled] of Object.entries({ turso, d1: onD1 })) {
    assert.ok(filled.includes(`name = "${WORKERS[side]}"`) && filled.includes(`id = "ID-${side}"`))
    assert.doesNotMatch(filled, /__\w+__|DB_BACKEND/)
    assert.equal(filled.split('[[d1_databases]]').length, 2)
  }
  assert.match(turso, /binding = "DB_COPY_TARGET"\ndatabase_name = "NAME-D"\ndatabase_id = "ID-D"/)
  assert.match(onD1, /binding = "DB"\ndatabase_name = "NAME-D"\ndatabase_id = "ID-D"/)
  const free = configOf(CONFIG, 'free', 'ID-free', d1)
  assert.ok(free.includes(`name = "${WORKERS.free}"`) && free.includes('id = "ID-free"') && free.includes('PLAN_TIER = "free"'))
  assert.match(free, /\n\[limits\]\ncpu_ms = 10\nsubrequests = 50\n$/)
  assert.doesNotMatch(free, /__\w+__|DB_BACKEND|d1_databases|"paid"/)
  assert.doesNotMatch(turso + onD1, /\[limits\]|"free"/)
  for (const side of ['turso', 'free']) assert.ok(publishArgs(side).join(' ').endsWith('--var DB_BACKEND:libsql'))
  assert.doesNotMatch(publishArgs('d1').join(' '), /DB_BACKEND|--var/)
})

check('the Worker answers 404 without this run\'s key, before the app', () => {
  const entry = read('cloudflare', 'scripts', 'speed', 'entry.ts')
  const handler = entry.slice(entry.indexOf('async fetch('))
  assert.ok(handler.indexOf("status: 404") > 0 && handler.indexOf("status: 404") < handler.indexOf('app.fetch('))
  assert.match(handler, /!bindings\.SPEED_KEY \|\| !sameText\(/)
  assert.doesNotMatch(entry, /console\./)
})

check('the deploy tool passes secrets on standard input and prints of wrangler only the masked reason', () => {
  const tool = read('cloudflare', 'scripts', 'speed', 'deploy.cjs').replaceAll('reasonOf(result.out)', 'the reason')
  assert.match(tool, /\['secret', 'bulk', '-c', CONFIGS\[side\]\], JSON\.stringify\(secrets\[side\]\)/)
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

const later = []
const checkLater = (name, fn) => later.push(async () => { await fn(); passed += 1; console.log(`PASS ${name}`) })
const quiet = async (run) => { const said = [], log = console.log; console.log = (line) => said.push(line); try { await run() } finally { console.log = log } return said }
/** Cloudflare's D1 address, made up: `has` is what the account holds; every call is kept. */
const d1Account = (has, calls = []) => Object.assign(async (url, init) => {
  const rest = String(url).split('/d1/database')[1]
  calls.push(`${init.method} ${rest}`)
  const say = (status, result) => ({ status, ok: status < 300, json: async () => ({ success: status < 300, result, errors: [{ message: 'no' }] }) })
  if (init.method === 'POST') { const made = { uuid: has.next, name: JSON.parse(init.body).name }; has.list.push(made); return say(200, made) }
  if (rest.startsWith('?')) return say(200, has.list)
  const at = has.list.findIndex((one) => `/${one.uuid}` === rest)
  if (at < 0) return say(404)
  if (init.method === 'DELETE') { has.list.splice(at, 1); return say(200, null) }
  return say(200, has.list[at])
}, { calls })
const RUN_ID = '0a1b2c3d-0000-4000-8000-00000000000a', OTHER_ID = '0a1b2c3d-0000-4000-8000-00000000000b'

checkLater('what is left is read from the account; an unreadable list is red', async () => {
  const absent = (args) => ({ ok: false, stdout: '', out: args[0] === 'r2' ? 'no [code: 10006]' : 'no [code: 10007]' })
  const account = (names) => (args) => {
    if (args.includes('info') || args[0] === 'deployments') return absent(args)
    if (args[0] === 'r2') return { ok: true, stdout: `Listing buckets...\n${names.map((name) => `name:           ${name}`).join('\n')}`, out: '' }
    return { ok: true, stdout: JSON.stringify(names.map((name) => ({ name, title: name }))), out: '' }
  }
  const noD1 = d1Account({ list: [{ uuid: OTHER_ID, name: 'a-shop-of-its-own' }] })
  assert.deepEqual(await leftovers(account(['a-shop-of-its-own']), noD1), [])
  assert.deepEqual(await leftovers(account([`${NAME}-x`]), noD1), [`cache ${NAME}-x`, `file bucket ${NAME}-x`])
  assert.deepEqual(await leftovers(account([]), d1Account({ list: [{ uuid: RUN_ID, name: `${NAME}-d1-7` }] })), [`D1 ${NAME}-d1-7, id ${RUN_ID}`])
  const refused = async () => ({ status: 403, ok: false, json: async () => ({ success: false }) })
  assert.equal((await leftovers(() => ({ ok: false, stdout: '', out: 'Authentication error [code: 10000]' }), refused)).length, 7)
  assert.equal((await leftovers(() => ({ ok: true, stdout: 'something else', out: '' }), refused)).filter((one) => one.endsWith('(list not read)')).length, 3)
})

checkLater('the D1 of a run is made under the number of the run, its id is said and kept', async () => {
  const has = { next: RUN_ID, list: [] }
  const said = await quiet(() => makeD1('123', d1Account(has)))
  assert.deepEqual(said, [`D1 made: ${NAME}-d1-123, id ${RUN_ID}`])
  assert.deepEqual(JSON.parse(fs.readFileSync(MADE_D1, 'utf8')), { id: RUN_ID, name: `${NAME}-d1-123` })
  fs.rmSync(MADE_D1)
  await assert.rejects(makeD1('', d1Account(has)), /named with the number of the run/)
})

checkLater('a shop database is refused before Cloudflare is asked anything, and any D1 that is not of a speed run is left alone', async () => {
  const production = [...read('cloudflare', 'wrangler.toml').matchAll(/^database_id = "([^"]+)"$/gm)].map((found) => found[1])
  assert.equal(production.length, 2)
  for (const id of production) {
    assert.ok(shopDatabases().has(id))
    const account = d1Account({ list: [{ uuid: id, name: `${NAME}-d1-1` }] })
    await assert.rejects(deleteD1(id, account), /belongs to a shop: nothing is done/)
    assert.deepEqual(account.calls, [], 'not even asked')
    await assert.rejects(makeD1('5', d1Account({ next: id, list: [] })), /belongs to a shop/)
    assert.ok(!fs.existsSync(MADE_D1), 'an id of a shop is never kept')
  }
  for (const id of ['', 'x', `${NAME}-d1-1`, `${RUN_ID}/..`, RUN_ID.toUpperCase()]) await assert.rejects(deleteD1(id, d1Account({ list: [] })), /not the id of a D1/)
  for (const name of ['business-os', `${NAME}-d1`, `${NAME}-d1-7-x`, `x-${NAME}-d1-7`]) {
    const account = d1Account({ list: [{ uuid: RUN_ID, name }] })
    await assert.rejects(deleteD1(RUN_ID, account), /not of a speed run: it is left alone/)
    assert.deepEqual(account.calls, [`GET /${RUN_ID}`])
  }
})

checkLater('a D1 is deleted by its id alone, and looked for afterwards', async () => {
  const has = { list: [{ uuid: OTHER_ID, name: `${NAME}-d1-8` }, { uuid: RUN_ID, name: `${NAME}-d1-7` }] }
  const account = d1Account(has)
  assert.deepEqual(await quiet(() => deleteD1(RUN_ID, account)), [`removed: D1 ${NAME}-d1-7`])
  assert.deepEqual(account.calls, [`GET /${RUN_ID}`, `DELETE /${RUN_ID}`, `GET /${RUN_ID}`])
  assert.deepEqual(has.list.map((one) => one.uuid), [OTHER_ID], 'the D1 of another run stays')
  assert.deepEqual(await quiet(() => deleteD1(RUN_ID, account)), ['D1: not there'])
  const tool = read('cloudflare', 'scripts', 'speed', 'deploy.cjs')
  assert.equal(tool.split("'DELETE'").length, 2, 'one place deletes a D1')
  assert.doesNotMatch(tool, /'d1', '(?:delete|execute|create)'/)
})

checkLater('a publish is sent once more only when Cloudflare does not know the new Worker yet', async () => {
  const publishing = (...answers) => { const left = [...answers]; let rests = 0; return { run: () => onceMore(() => { const next = left.shift(); if (next instanceof Error) throw next; return next }, () => { rests += 1 }), rests: () => rests } }
  const notYet = new Error('publish failed: This Worker does not exist on your account. [code: 10007]')
  const second = publishing(notYet, 'published')
  await quiet(() => assert.equal(second.run(), 'published'))
  assert.equal(second.rests(), 1)
  await quiet(() => assert.throws(publishing(notYet, notYet, 'published').run, /10007/))
  const other = publishing(new Error('publish failed: limits refused [code: 10021]'), 'published')
  assert.throws(other.run, /10021/)
  assert.equal(other.rests(), 0)
})

checkLater('a copy that fails says where and why, opens the shop again and keeps its rows; Turso is measured without the D1', async () => {
  const asked = []
  const answers = { create: [{ ok: true }], step: [{ outcome: 'more' }, { outcome: 'failed', said: 'D1 said: no at https://a.turso.io/x for someone@shop.test; at: SELECT 1' }],
    job: [{ phase: 'verify', failure: { code: 'unknown', phase: 'verify', table: 'sales', page: 3 } }], open: [{ ok: true }] }
  const send = async (_method, url) => { const action = url.split('/').pop(); asked.push(action); return { status: 200, speed: [1, 10, 1, 0, 1], json: answers[action].shift() } }
  assert.deepEqual(await copyResult(send), { read: 50, written: 5, failed: 'the copy to D1 ended as failed: unknown, phase verify, table sales, page 3. D1 said: no at [address] for [mail] at: SELECT 1' })
  assert.deepEqual(asked, ['create', 'step', 'step', 'job', 'open'])
  const tool = read('cloudflare', 'scripts', 'speed', 'measure.cjs')
  assert.match(tool, /measure\(\{ sides: copyRows\.failed \? \[turso\] : sides,/)
  assert.match(tool, /result\.notMeasured\.push\(`the D1, because \$\{copyRows\.failed\}`\)\n    process\.exitCode = 1/)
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

later.reduce((before, run) => before.then(run), start()).then(() => console.log(`\n${passed} checks passed`), (error) => { console.error(error); process.exitCode = 1 })
