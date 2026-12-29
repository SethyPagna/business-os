// Safety of the Turso rehearsal: who can start .github/workflows/turso-rehearsal.yml, and what harness/turso_rehearsal.cjs
// holds back: only a database of its own is emptied, nothing runs past the row caps, and neither the address nor the key
// reaches the caller, a log or a file.
// Run: node scripts/test-turso-rehearsal-workflow-pure.cjs
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { createFakeHranaServer } = require('./harness/fake_hrana_server.cjs')
const { openRehearsal, capsFor, MADE_UP_URL, MADE_UP_ACCESS, MARK, WORST_CASE } = require('./harness/turso_rehearsal.cjs')

const ROOT = path.join(__dirname, '../..')
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n')
const WORKFLOW = read('.github', 'workflows', 'turso-rehearsal.yml')
const SECRETS = ['TURSO_TEST_DB_URL', 'TURSO_TEST_AUTH_TOKEN']

let passed = 0
async function check(name, fn) {
  await fn()
  passed += 1
  console.log(`PASS ${name}`)
}

const topBlock = (text, key) => new RegExp(`^${key}:\\n((?:(?: .*)?\\n)+)`, 'm').exec(text)?.[1] ?? ''
const code = WORKFLOW.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n')

/** Lines of a workflow that could put a secret into a log. */
const leakingLines = (text) => text.split('\n').filter((line) => {
  if (/^\s*#/.test(line)) return false
  if (/secrets\./.test(line)) return !/^\s+(TURSO_TEST_DB_URL|TURSO_TEST_AUTH_TOKEN): \$\{\{ secrets\.\1 \}\}$/.test(line)
  if (/\$\{?env:TURSO|\$TURSO|%TURSO/i.test(line)) return !/^\s+if \(\[string\]::IsNullOrWhiteSpace\(\$env:TURSO_TEST_(?:DB_URL|AUTH_TOKEN)\)\) \{ \$missing \+= '[A-Z_]+' \}$/.test(line)
  return /printenv|(?:Get-ChildItem|gci|ls|dir)\s+env:|\bset -x\b|ACTIONS_(?:STEP|RUNNER)_DEBUG|toJSON\(\s*(?:secrets|env)/i.test(line)
})

const planted = { url: 'libsql://planted-rehearsal-someorg.turso.io', token: 'eyJwbGFudGVk.eyJrZXkiOjF9.cGxhbnRlZA' }
const HOST = 'planted-rehearsal-someorg.turso.io'
const REAL_ENV = { COPY_TARGET: 'real', TURSO_TEST_DB_URL: planted.url, TURSO_TEST_AUTH_TOKEN: planted.token, REHEARSAL_MAX_ROWS_READ: '1000000', REHEARSAL_MAX_ROWS_WRITTEN: '1000000' }

const pipeline = (rehearsal, sql, headers = {}) => rehearsal.transport(`${MADE_UP_URL.replace('libsql:', 'https:')}/v3/pipeline`, {
  method: 'POST', headers: { authorization: `Bearer ${MADE_UP_ACCESS}`, ...headers },
  body: JSON.stringify({ baton: null, requests: [{ type: 'execute', stmt: { sql, args: [], want_rows: true } }, { type: 'close' }] }),
})
const opened = (env = {}, extra = {}) => {
  const server = createFakeHranaServer({ token: MADE_UP_ACCESS })
  return { server, rehearsal: openRehearsal({ env: { COPY_TARGET: 'rehearse', ...env }, standIn: server, ...extra }) }
}
const tables = (server) => server.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name)

async function main() {
  await check('only a push to the four rehearsal branches starts it', () => {
    const on = topBlock(WORKFLOW, 'on')
    assert.deepEqual([...on.matchAll(/^ {2}([a-z_]+):/gm)].map((found) => found[1]), ['push'])
    assert.deepEqual([...on.matchAll(/^ {6}- '([^']+)'$/gm)].map((found) => found[1]), [0, 1, 2, 3, 5].map((n) => `lane/turso-go-r${n}-**`))
    assert.doesNotMatch(code, /workflow_dispatch|pull_request|schedule:|workflow_run|repository_dispatch|workflow_call|tags:/)
  })

  await check('read-only token, one run at a time, windows-latest, Node 24.22.2, 150 minutes, one job', () => {
    assert.equal(topBlock(WORKFLOW, 'permissions').trim(), 'contents: read')
    assert.equal((WORKFLOW.match(/permissions:/g) || []).length, 1)
    assert.match(topBlock(WORKFLOW, 'concurrency'), /^ {2}group: turso-rehearsal\n {2}cancel-in-progress: false\n/)
    assert.deepEqual([...topBlock(WORKFLOW, 'jobs').matchAll(/^ {2}([\w-]+):/gm)].map((found) => found[1]), ['rehearsal'])
    assert.match(WORKFLOW, /^ {4}runs-on: windows-latest\n {4}timeout-minutes: 150$/m)
    assert.match(WORKFLOW, /node-version: 24\.22\.2\n/)
    assert.match(WORKFLOW, /persist-credentials: false/)
    assert.match(WORKFLOW, /COPY_MINUTES: (?:[1-9]\d?|1[0-2]\d)\n/, 'the step stops itself before the job is stopped')
    assert.doesNotMatch(code, /continue-on-error|environment:|write-all|id-token|wrangler|CLOUDFLARE/)
    for (const found of WORKFLOW.matchAll(/uses: ([^\s]+)/g)) assert.match(found[1], /^actions\/[\w/-]+@v\d+$/)
  })

  await check('the two test secrets only, as env of two steps, and no line can print them', () => {
    assert.deepEqual([...new Set([...code.matchAll(/secrets\.(\w+)/g)].map((found) => found[1]))].sort(), [...SECRETS].sort())
    assert.doesNotMatch(code, /^ {0,4}env:/m, 'no workflow or job env: npm ci must not see the secrets')
    const steps = WORKFLOW.split(/\n {6}- name: /).slice(1).filter((step) => /secrets\./.test(step)).map((step) => step.split('\n')[0])
    assert.deepEqual(steps, ['Check that both secrets are set', 'Run the step'])
    assert.deepEqual(leakingLines(WORKFLOW), [])
    const bad = ['          echo $env:TURSO_TEST_DB_URL', '          Write-Output "${{ secrets.TURSO_TEST_AUTH_TOKEN }}"', '          Get-ChildItem env:', '          X: ${{ secrets.TURSO_MIGRATE_TOKEN }}']
    assert.deepEqual(leakingLines(bad.join('\n')), bad, 'control: planted prints are found')
  })

  await check('the caps of each step are those of the plan', () => {
    for (const line of ['r0 = 1000000, 60000', 'r1 = 25000000, 3200000', 'r2 = 10000000, 20000', 'r3 = 1000000, 60000', 'r5 = 12000000, 500']) assert.ok(WORKFLOW.includes(line), line)
  })

  await check('a real run without caps or without the secrets stops before any request', () => {
    for (const bad of ['', '0', '-1', 'lots', 'Infinity']) assert.throws(() => capsFor(true, { REHEARSAL_MAX_ROWS_READ: bad, REHEARSAL_MAX_ROWS_WRITTEN: '5' }), /caps_missing/, bad)
    assert.throws(() => capsFor(false, { REHEARSAL_MAX_ROWS_READ: 'lots' }), /caps_missing/)
    assert.throws(() => openRehearsal({ env: { ...REAL_ENV, TURSO_TEST_DB_URL: '' } }), /missing_secret TURSO_TEST_DB_URL$/)
    assert.throws(() => openRehearsal({ env: { ...REAL_ENV, TURSO_TEST_DB_URL: 'libsql://planted.example.org' } }), /not_a_turso_address/)
    const run = spawnSync(process.execPath, [path.join(__dirname, 'test-db-copy-native.cjs')], { env: { ...process.env, ...REAL_ENV, COPY_RUN: 'r0', TURSO_TEST_DB_URL: '' }, encoding: 'utf8' })
    assert.equal(run.status, 1)
    assert.equal(`${run.stdout}${run.stderr}`.trim(), 'stopped: missing_secret TURSO_TEST_DB_URL')
  })

  await check('the address and the key stay inside: not to the caller, not to a printed line, not to the report', async () => {
    const server = createFakeHranaServer({ token: planted.token })
    const asked = []
    let failing = false
    const network = async (url, init) => {
      asked.push({ url, headers: init.headers })
      if (failing) throw new TypeError(`getaddrinfo ENOTFOUND ${HOST} ${url}`)
      const answer = await server.fetch(url, init)
      const body = await answer.json()
      return new Response(JSON.stringify({ ...body, base_url: `https://other-${HOST}`, note: `${planted.url} ${planted.token}` }), { status: answer.status })
    }
    const rehearsal = openRehearsal({ env: REAL_ENV, fetch: network })
    const text = await (await pipeline(rehearsal, 'SELECT 1', { 'x-copy-phase': 'rows', host: 'fake' })).text()
    assert.equal(asked[0].url, `https://${HOST}/v3/pipeline`)
    assert.deepEqual(asked[0].headers, { authorization: `Bearer ${planted.token}`, 'content-type': 'application/json' })
    failing = true
    const lost = await pipeline(rehearsal, 'SELECT 2')
    assert.equal(lost.status, 503)
    const all = [text, await lost.text(), rehearsal.report().text, JSON.stringify(rehearsal.report()),
      rehearsal.safe(`${planted.url} https://${HOST}/v3 ${HOST} planted-rehearsal-someorg Bearer ${planted.token} ${planted.token}`)].join('\n')
    for (const secret of [HOST, 'planted-rehearsal-someorg', planted.token, planted.url]) assert.ok(!all.includes(secret), 'an address or key got through')
    assert.equal(rehearsal.report().lines.find((line) => line.phase === 'rows').requests, 1)
    server.close()
  })

  await check('nothing is sent once a cap is reached', async () => {
    const { server, rehearsal } = opened({ REHEARSAL_MAX_ROWS_WRITTEN: '1' })
    assert.equal((await pipeline(rehearsal, 'CREATE TABLE t(a)')).status, 200)
    assert.equal((await pipeline(rehearsal, 'INSERT INTO t VALUES (1)')).status, 200)
    const sent = server.stats.pipelines
    const refused = await pipeline(rehearsal, 'INSERT INTO t VALUES (2)')
    assert.equal(refused.status, 403)
    assert.equal(rehearsal.capped, true)
    assert.equal(server.stats.pipelines, sent, 'the request never left')
    assert.equal(server.db.prepare('SELECT count(*) AS n FROM t').get().n, 1)
    server.close()
    const reading = opened({ REHEARSAL_MAX_ROWS_READ: '1' })
    await pipeline(reading.rehearsal, 'SELECT 1')
    assert.equal((await pipeline(reading.rehearsal, 'SELECT 1')).status, 403)
    reading.server.close()
  })

  await check('an answer without row numbers, or none, counts as the largest request', async () => {
    const { server, rehearsal } = opened()
    for (const fault of [{ drop: 'after' }, { malformed: true }, { status: 502 }]) {
      server.next(fault)
      await pipeline(rehearsal, 'SELECT 1')
    }
    assert.equal(rehearsal.totals().chargedRequests, 3)
    assert.equal(rehearsal.spent().read, 3 * WORST_CASE.read)
    server.next({ status: 401 })
    await pipeline(rehearsal, 'SELECT 1')
    assert.equal(rehearsal.totals().chargedRequests, 3, 'a refused key ran nothing')
    server.close()
  })

  await check('a database that is not ours is left alone', async () => {
    const { server, rehearsal } = opened()
    server.db.exec('CREATE TABLE somebody(a); INSERT INTO somebody VALUES (1)')
    await assert.rejects(rehearsal.empty(), /database_not_ours/)
    assert.deepEqual(tables(server), ['somebody'])
    await rehearsal.mark()
    await assert.rejects(rehearsal.empty(), /database_not_ours/, 'a mark does not cover a table we never make')
    assert.deepEqual(tables(server), [MARK, 'somebody'])
    server.db.exec('DROP TABLE somebody; DROP TABLE ' + MARK)
    server.db.exec('CREATE TABLE products(id)')
    await assert.rejects(rehearsal.empty(), /database_not_ours/, 'our names without the mark are not ours either')
    server.close()
  })

  await check('a marked database of our own objects is emptied', async () => {
    const { server, rehearsal } = opened()
    await rehearsal.mark()
    server.db.exec(`CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT); CREATE VIRTUAL TABLE products_fts USING fts5(name, content='products', content_rowid='id'); CREATE TABLE zz_r3(id INTEGER, name TEXT); CREATE INDEX zz_r3_name ON zz_r3(name); CREATE TRIGGER zz_r3_touch AFTER UPDATE ON zz_r3 BEGIN SELECT 1; END`)
    const cost = await rehearsal.empty()
    assert.ok(cost.dropped >= 4)
    assert.deepEqual(await rehearsal.listObjects(), [])
    server.close()
  })

  await check('what each statement costs is measured on tables with no, one and three indexes, which are dropped again', async () => {
    const { server, rehearsal } = opened()
    const probe = await rehearsal.probe()
    assert.deepEqual([...new Set(probe.results.map((one) => one.indexes))], [0, 1, 3])
    assert.equal(probe.insert100.noIndex, 100)
    assert.equal(probe.indexEntriesCharged, false, 'the stand-in counts rows only; real Turso decides this')
    assert.deepEqual(tables(server), [])
    server.close()
  })

  await check('the harness prints only through safe()', () => {
    const harness = read('cloudflare', 'scripts', 'harness', 'turso_rehearsal.cjs')
    assert.deepEqual(harness.split('\n').filter((line) => /console\.|process\.(?:stdout|stderr)/.test(line)), ['  const say = (line) => console.log(safe(line))'])
  })

  console.log(`\n${passed} checks passed`)
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
