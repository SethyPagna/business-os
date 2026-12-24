// Safety of .github/workflows/libsql-parity.yml, the one job that holds the Turso test database secrets, and of the files
// it runs: who can start it, what its token may do, and that neither the address nor the key can reach a log or a file.
// Run: node scripts/test-libsql-parity-workflow-pure.cjs
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const run = require('./harness/sql_parity_run.cjs')

const SCRIPTS = __dirname
const ROOT = path.join(SCRIPTS, '../..')
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n')
const WORKFLOW = read('.github', 'workflows', 'libsql-parity.yml')
const NAMES = ['TURSO_TEST_DB_URL', 'TURSO_TEST_AUTH_TOKEN']
const TEST_FILES = fs.readdirSync(SCRIPTS).filter((name) => /^test-sql-parity-.*\.cjs$/.test(name))
const HARNESS = 'harness/sql_parity_run.cjs'
const QUIET_FILES = [...TEST_FILES, 'harness/sql_parity_facade.cjs', 'harness/sql_libsql_backend.cjs']

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`PASS ${name}`)
}

const topBlock = (text, key) => new RegExp(`^${key}:\\n((?:(?: .*)?\\n)+)`, 'm').exec(text)?.[1] ?? ''

/** Lines of a workflow that could put a secret into a log. */
function leakingLines(text) {
  return text.split('\n').filter((line) => {
    if (/^\s*#/.test(line)) return false
    if (/secrets\./.test(line)) return !/^\s+(TURSO_TEST_DB_URL|TURSO_TEST_AUTH_TOKEN): \$\{\{ secrets\.\1 \}\}$/.test(line)
    if (/\$\{?env:TURSO|\$TURSO|%TURSO/i.test(line)) return !/^\s+if \(\[string\]::IsNullOrWhiteSpace\(\$env:TURSO_TEST_(?:DB_URL|AUTH_TOKEN)\)\) \{ \$missing \+= '[A-Z_]+' \}$/.test(line)
    return /printenv|(?:Get-ChildItem|gci|ls|dir)\s+env:|\bset -x\b|ACTIONS_(?:STEP|RUNNER)_DEBUG|toJSON\(\s*(?:secrets|env)/i.test(line)
  })
}

/** Lines of a test file that could print a secret: the harness's safe() is the only way out. */
function leakingCode(text, { harness = false } = {}) {
  return text.split('\n').filter((line) => {
    if (/^\s*\/\//.test(line)) return false
    if (/console\.|process\.(?:stdout|stderr)\b/.test(line)) return !(harness && /^\s*console\.log\(safe\(line\)\)$|^const say = \(line\) => console\.log\(safe\(line\)\)$/.test(line))
    if (/process\.env\.TURSO|process\.env\[|JSON\.stringify\(process\.env|\.\.\.process\.env/.test(line)) return !harness
    if (/(?:report\.\w+|say|failNow|new Error)\(.*(?:authToken|target\.url|target\.base|authorization)/.test(line)) return true
    return false
  })
}

check('starts only by hand and on a push to the lane, never for a pull request', () => {
  const on = topBlock(WORKFLOW, 'on')
  assert.deepEqual([...on.matchAll(/^ {2}([a-z_]+):/gm)].map((found) => found[1]), ['workflow_dispatch', 'push'])
  assert.match(on, /^ {2}push:\n {4}branches:\n {6}- 'lane\/turso-b4-\*\*'\n*$/m)
  const code = WORKFLOW.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n')
  assert.doesNotMatch(code, /pull_request|schedule:|workflow_run|repository_dispatch|workflow_call|tags:/)
})

check('the token may only read, one run at a time, with a time limit, and one job', () => {
  assert.equal(topBlock(WORKFLOW, 'permissions').trim(), 'contents: read')
  assert.equal((WORKFLOW.match(/permissions:/g) || []).length, 1)
  assert.match(topBlock(WORKFLOW, 'concurrency'), /^ {2}group: libsql-parity-test-database\n {2}cancel-in-progress: false\n/)
  assert.deepEqual([...topBlock(WORKFLOW, 'jobs').matchAll(/^ {2}([\w-]+):/gm)].map((found) => found[1]), ['parity'])
  assert.match(WORKFLOW, /^ {4}timeout-minutes: \d+$/m)
  assert.match(WORKFLOW, /persist-credentials: false/)
  assert.doesNotMatch(WORKFLOW, /continue-on-error|environment:|write-all|id-token/)
  for (const found of WORKFLOW.matchAll(/uses: ([^\s]+)/g)) assert.match(found[1], /^actions\/[\w-]+@v\d+$/)
})

check('the same Node version and package install as the gate', () => {
  const gate = read('.github', 'workflows', 'gate.yml')
  const node = (text) => /node-version: (\d+)/.exec(text)[1]
  assert.equal(node(WORKFLOW), node(gate))
  assert.ok(gate.includes('npm ci --no-audit --no-fund') && WORKFLOW.includes('npm ci --no-audit --no-fund'))
})

check('only the two test secrets, only as step env, and no line can print them', () => {
  const used = new Set([...WORKFLOW.matchAll(/secrets\.(\w+)/g)].map((found) => found[1]))
  assert.deepEqual([...used].sort(), [...NAMES].sort())
  assert.doesNotMatch(WORKFLOW, /^ {0,4}env:/m, 'no workflow or job env: npm ci must not see the secrets')
  assert.deepEqual(leakingLines(WORKFLOW), [])
  const planted = ['          echo $env:TURSO_TEST_DB_URL', '          Write-Output "${{ secrets.TURSO_TEST_AUTH_TOKEN }}"', '          Get-ChildItem env:', '          X: ${{ secrets.CLOUDFLARE_API_TOKEN }}']
  assert.deepEqual(leakingLines(planted.join('\n')), planted, 'positive control: planted prints are found')
})

check('the first step stops the job when a secret is missing and names only the name', () => {
  const first = /\n {4}steps:\n {6}- name: ([^\n]+)\n([\s\S]*?)\n\n {6}- name:/.exec(WORKFLOW)
  assert.equal(first[1], 'Check that both secrets are set')
  assert.match(first[2], /Write-Output "::error::Missing secret: \$\(\$missing -join ', '\)"\n\s+exit 1/)
})

check('every parity test runs in the job against the real database, and the results are kept', () => {
  assert.ok(TEST_FILES.length >= 3)
  for (const name of TEST_FILES) {
    const step = WORKFLOW.split(/\n {6}- name: /).find((one) => one.includes(`run: node scripts/${name}`))
    assert.ok(step, `${name} is not run`)
    for (const line of ['PARITY_TARGET: real', 'PARITY_RESULTS_DIR: ${{ runner.temp }}/parity', ...NAMES.map((secret) => `${secret}: \${{ secrets.${secret} }}`)]) assert.ok(step.includes(line), `${name}: ${line}`)
  }
  assert.match(WORKFLOW, /uses: actions\/upload-artifact@v4\n {8}with:\n {10}name: libsql-parity-results\n {10}path: \$\{\{ runner\.temp \}\}\/parity\n/)
})

check('the test files print only through safe()', () => {
  for (const name of QUIET_FILES) assert.deepEqual(leakingCode(fs.readFileSync(path.join(SCRIPTS, name), 'utf8').replace(/\r\n/g, '\n')), [], name)
  assert.deepEqual(leakingCode(fs.readFileSync(path.join(SCRIPTS, HARNESS), 'utf8').replace(/\r\n/g, '\n'), { harness: true }), [])
  const planted = ['console.log(target.url)', 'process.stdout.write(token)', 'const u = process.env.TURSO_TEST_DB_URL', "report.measured('x', target.authToken)", 'say(`at ${target.base}`)']
  assert.deepEqual(leakingCode(planted.join('\n')), planted, 'positive control: planted prints are found')
})

check('safe() removes the address, its host and the key from any text', () => {
  const target = run.openTarget()
  const host = new URL(target.base).hostname
  const text = run.safe(`${target.url} ${target.base}/v3/pipeline getaddrinfo ENOTFOUND ${host} authorization: Bearer ${target.authToken} other-db.turso.io https://x.example/y eyJhbGciOi.eyJpZCI6.c2lnbmF0dXJl`)
  target.close()
  for (const secret of [host, host.split('.')[0], target.authToken, 'other-db', 'x.example', 'eyJhbGciOi']) assert.ok(!text.includes(secret), `${secret} is still in the text`)
})

check('a real run without the secrets stops at once, naming the names and no value', () => {
  const env = { ...process.env, PARITY_TARGET: 'real', TURSO_TEST_DB_URL: '', TURSO_TEST_AUTH_TOKEN: 'planted-key-value' }
  const one = spawnSync(process.execPath, [path.join(SCRIPTS, 'test-sql-parity-contract.cjs')], { env, encoding: 'utf8' })
  assert.equal(one.status, 1)
  assert.equal(`${one.stdout}${one.stderr}`.trim(), 'Missing secret: TURSO_TEST_DB_URL')
  const other = spawnSync(process.execPath, [path.join(SCRIPTS, 'test-sql-parity-contract.cjs')], { env: { ...env, TURSO_TEST_DB_URL: 'libsql://planted.example.org', TURSO_TEST_AUTH_TOKEN: 'planted-key-value' }, encoding: 'utf8' })
  assert.equal(other.status, 1)
  assert.equal(`${other.stdout}${other.stderr}`.trim(), 'TURSO_TEST_DB_URL is not a Turso database address')
})

const stepNamed = (name) => WORKFLOW.split(/\n {6}- name: /).find((one) => one.startsWith(`${name}\n`)) ?? ''

check('a push never runs the limits step: only a manual start with the limits input, which is off by default', () => {
  assert.match(topBlock(WORKFLOW, 'on'), /^ {2}workflow_dispatch:\n {4}inputs:\n {6}limits:\n(?: {8}.*\n)*? {8}type: boolean\n {8}default: false\n/m)
  const limits = stepNamed('Turso limits and times')
  assert.match(limits, /\n {8}if: \$\{\{ !cancelled\(\) && steps\.install\.outcome == 'success' && inputs\.limits \}\}\n/)
  assert.equal((WORKFLOW.match(/inputs\.limits/g) || []).length, 1)
})

check('row caps: the defaults cover every step, only the limits step raises them', () => {
  for (const name of ['Driver contract (v3 and v2)', 'D1 against Turso', 'Error shapes (v3 and v2)']) assert.doesNotMatch(stepNamed(name), /PARITY_MAX_ROWS/, name)
  assert.match(stepNamed('Turso limits and times'), /\n {10}PARITY_MAX_ROWS_READ: 100000\n {10}PARITY_MAX_ROWS_WRITTEN: 15000\n/)
  assert.deepEqual(run.capsFor(true, {}), { read: 20000, written: 4000 })
  assert.deepEqual(run.capsFor(true, { PARITY_MAX_ROWS_READ: 'lots', PARITY_MAX_ROWS_WRITTEN: '0' }), { read: 20000, written: 4000 }, 'a value that is not a number never lifts a cap')
  assert.deepEqual(run.capsFor(false, {}), { read: Infinity, written: Infinity })
  assert.deepEqual(run.capsFor(false, { PARITY_MAX_ROWS_WRITTEN: '7' }), { read: Infinity, written: 7 })
})

check('the run ends with its row totals in the job summary', () => {
  const totals = stepNamed('Rows this run used')
  assert.match(totals, /\n {8}if: \$\{\{ !cancelled\(\) \}\}\n/)
  assert.match(totals, /run-totals\.json/)
  assert.match(totals, /rows read \$\(\$totals\.rowsRead\), rows written \$\(\$totals\.rowsWritten\)/)
  assert.match(totals, /\$env:GITHUB_STEP_SUMMARY/)
  assert.doesNotMatch(totals, /secrets|TURSO/)
})

/** Runs the error-shapes file on the stand-in with its own results folder and job summary. */
function standInRun(folder, extra = {}) {
  const summary = path.join(folder, 'summary.md')
  const env = { ...process.env, PARITY_TARGET: '', PARITY_RESULTS_DIR: folder, GITHUB_STEP_SUMMARY: summary, ...extra }
  const one = spawnSync(process.execPath, [path.join(SCRIPTS, 'test-sql-parity-errors.cjs')], { env, encoding: 'utf8' })
  const results = JSON.parse(fs.readFileSync(path.join(folder, 'sql-parity-errors.json'), 'utf8'))
  return { status: one.status, out: one.stdout, results, summary: fs.readFileSync(summary, 'utf8') }
}

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-caps-'))
try {
  check('a run that reaches its row cap stops as failed, says so, drops its tables and still writes its results', () => {
    const capped = standInRun(folder, { PARITY_MAX_ROWS_READ: '5' })
    assert.equal(capped.status, 1)
    assert.match(capped.out, /^stopped: this run reached its row cap$/m)
    assert.equal(capped.results.entries.find((one) => one.id === 'cleanup')?.note, 'no _parity_ object is left')
    assert.ok(capped.results.entries.some((one) => one.id === 'row-cap' && one.status === 'ERROR'))
    assert.ok(!capped.results.entries.some((one) => one.id === 'table'), 'nothing runs after the cap')
    assert.match(capped.out, /^sql-parity-errors: rows read \d+, rows written \d+$/m)
    assert.match(capped.summary, /^sql-parity-errors: rows read \d+, rows written \d+$/m)
    for (const text of [capped.out, capped.summary]) assert.doesNotMatch(text, /turso\.io|libsql:\/\/|fake-hrana-token/)
  })

  check('the cap counts the whole run: the next file starts from what the earlier ones used', () => {
    const used = JSON.parse(fs.readFileSync(path.join(folder, 'run-totals.json'), 'utf8'))
    assert.ok(used.rowsRead >= 5)
    const next = standInRun(folder, { PARITY_MAX_ROWS_READ: String(used.rowsRead) })
    assert.equal(next.status, 1)
    assert.ok(!next.results.entries.some((one) => /\(v[23]\)$/.test(one.id)), 'not one check ran')
    assert.equal(next.results.entries.find((one) => one.id === 'cleanup')?.note, 'no _parity_ object is left')
  })

  check('an error nobody caught also drops the run tables and still writes the results', () => {
    const code = `const { runSuite } = require(${JSON.stringify(path.join(SCRIPTS, HARNESS))})
runSuite('sql-parity-broken', async ({ target, prefix }) => {
  await target.raw('CREATE TABLE ' + prefix + 't(a)')
  Promise.reject(new Error('nobody waits for this'))
  await new Promise((resolve) => setTimeout(resolve, 2000))
})`
    const broken = fs.mkdtempSync(path.join(folder, 'broken-'))
    const one = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, PARITY_TARGET: '', PARITY_RESULTS_DIR: broken, GITHUB_STEP_SUMMARY: '' }, encoding: 'utf8' })
    assert.equal(one.status, 1)
    const results = JSON.parse(fs.readFileSync(path.join(broken, 'sql-parity-broken.json'), 'utf8'))
    assert.equal(results.entries.find((entry) => entry.id === 'cleanup')?.note, 'no _parity_ object is left')
  })

  /** A one-request suite on the stand-in, in a results folder that already holds `totals`. */
  const oneRequest = (totals, extra = {}) => {
    const at = fs.mkdtempSync(path.join(folder, 'totals-'))
    if (totals !== null) fs.writeFileSync(path.join(at, 'run-totals.json'), totals)
    const code = `const { runSuite } = require(${JSON.stringify(path.join(SCRIPTS, HARNESS))})
runSuite('sql-parity-one', async ({ target }) => { console.log('body reached'); await target.raw('SELECT 1') })`
    const one = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, PARITY_TARGET: '', PARITY_RESULTS_DIR: at, GITHUB_STEP_SUMMARY: '', ...extra }, encoding: 'utf8' })
    return { status: one.status, out: `${one.stdout}${one.stderr}`, wrote: fs.existsSync(path.join(at, 'sql-parity-one.json')) }
  }

  check('a totals file that does not hold both counts stops the run before its first request', () => {
    const bad = ['{}', '{"rowsRead":1}', '{"rowsWritten":1}', '{"rowsRead":null,"rowsWritten":0}', '{"rowsRead":"5","rowsWritten":0}', '{"rowsRead":-1,"rowsWritten":0}', '{"rowsRead":0,"rowsWritten":1e999}', '[]', 'null', 'not json', '']
    for (const totals of bad) {
      const one = oneRequest(totals, { PARITY_MAX_ROWS_READ: '5' })
      assert.equal(one.status, 1, totals)
      assert.equal(one.out.trim(), 'stopped: run-totals.json does not hold the rows this run used, so the row cap cannot be applied', totals)
      assert.equal(one.wrote, false, totals)
    }
    const first = oneRequest(null)
    assert.equal(first.status, 0, 'no file yet: the first file of a run starts from zero')
    assert.match(first.out, /body reached/)
  })

  check('a cap that is not a finite number above zero never means no cap on a real target', () => {
    for (const value of ['NaN', '-1', 'null', 'lots', '', '0', 'Infinity', '-Infinity', '1e999']) {
      assert.deepEqual(run.capsFor(true, { PARITY_MAX_ROWS_READ: value, PARITY_MAX_ROWS_WRITTEN: value }), { read: 20000, written: 4000 }, JSON.stringify(value))
    }
  })

  /** Runs `body` as a suite on the stand-in and returns what its meter and its results file say at the end. */
  const meterAfter = (body, extra = {}) => {
    const at = fs.mkdtempSync(path.join(folder, 'meter-'))
    const code = `const { runSuite } = require(${JSON.stringify(path.join(SCRIPTS, HARNESS))})
runSuite('sql-parity-meter', async ({ target, prefix }) => {
  const q = (sql) => ({ sql, args: [] })
  await target.raw('CREATE TABLE ' + prefix + 't(a)')
  const insert = q('INSERT INTO ' + prefix + 't VALUES (1)')
  const before = { ...target.meter }
  ${body}
  const spent = Object.fromEntries(['chargedRequests', 'chargedRead', 'chargedWritten'].map((key) => [key, target.meter[key] - before[key]]))
  console.log('spent ' + JSON.stringify(spent))
})`
    const one = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, PARITY_TARGET: '', PARITY_RESULTS_DIR: at, GITHUB_STEP_SUMMARY: '', ...extra }, encoding: 'utf8' })
    const results = JSON.parse(fs.readFileSync(path.join(at, 'sql-parity-meter.json'), 'utf8'))
    const spent = /^spent (.*)$/m.exec(one.stdout)
    return { status: one.status, out: one.stdout, results, totals: JSON.parse(fs.readFileSync(path.join(at, 'run-totals.json'), 'utf8')), spent: spent ? JSON.parse(spent[1]) : null }
  }
  const charged = (requests) => ({ chargedRequests: requests, chargedRead: requests * 10_000, chargedWritten: requests * 5_000 })

  check('a request that timed out, was cut, or answered without row numbers is charged the worst case', () => {
    const noNumbers = JSON.stringify({ baton: null, base_url: null, results: [{ type: 'ok', response: { type: 'execute', result: { cols: [], rows: [], affected_row_count: 0 } } }] })
    const faults = {
      'timed out': '{ hang: true }',
      'connection lost after it ran': "{ drop: 'after' }",
      'not JSON': '{ malformed: true }',
      'server failure': "{ status: 502, body: 'Bad Gateway' }",
      'an answer with no row numbers': `{ status: 200, body: ${JSON.stringify(noNumbers)} }`,
    }
    for (const [name, fault] of Object.entries(faults)) {
      const one = meterAfter(`target.server.next(${fault})\n  await target.driver({ timeoutMs: 40 }).independent([insert])`)
      assert.deepEqual(one.spent, charged(1), name)
      assert.equal(one.results.totals.chargedRequests, 1, name)
      assert.equal(one.totals.chargedRead, 10_000, `${name}: the next file starts from it`)
      assert.match(one.out, /1 requests with no row numbers, charged as 10000 rows read and 5000 written/, name)
    }
    const clean = meterAfter('await target.driver().independent([insert])')
    assert.deepEqual(clean.spent, charged(0), 'an answered request is not charged')
    const unsent = meterAfter("target.server.next({ status: 401 })\n  await target.driver().independent([insert])\n  const one = target.stream()\n  await one.exec('SELECT 1')\n  await one.close()")
    assert.deepEqual(unsent.spent, charged(0), 'a rejected key ran nothing, and closing a stream holds no statement')
  })

  check('a charged request counts toward the cap, and a caller that knows its size can say so', () => {
    const capped = meterAfter("target.server.next({ drop: 'after' })\n  await target.driver().independent([insert])\n  await target.raw('SELECT 1')\n  console.log('went on')", { PARITY_MAX_ROWS_WRITTEN: '5000' })
    assert.equal(capped.status, 1)
    assert.match(capped.out, /^stopped: this run reached its row cap$/m)
    assert.doesNotMatch(capped.out, /went on/)
    const known = meterAfter("target.server.next({ drop: 'after' })\n  await target.sized({ read: 10, written: 2 }, () => target.driver().independent([insert]))\n  target.server.next({ drop: 'after' })\n  await target.driver().independent([insert])")
    assert.deepEqual(known.spent, { chargedRequests: 2, chargedRead: 10_010, chargedWritten: 5_002 }, 'the stated size holds only inside its own call')
  })

  check('a run that cannot write its results at the row cap still stops there', () => {
    const at = fs.mkdtempSync(path.join(folder, 'unwritable-'))
    // A folder where the results file belongs: the write fails.
    fs.mkdirSync(path.join(at, 'sql-parity-stuck.json'))
    const code = `const { runSuite } = require(${JSON.stringify(path.join(SCRIPTS, HARNESS))})
runSuite('sql-parity-stuck', async ({ target }) => {
  for (let i = 0; i < 3; i += 1) await target.driver().independent([{ sql: 'SELECT 1', args: [] }])
  console.log('went on')
})`
    const one = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, PARITY_TARGET: '', PARITY_RESULTS_DIR: at, GITHUB_STEP_SUMMARY: '', PARITY_MAX_ROWS_READ: '2' }, encoding: 'utf8' })
    assert.equal(one.status, 1)
    assert.match(one.stdout, /^stopped: this run reached its row cap$/m)
    assert.doesNotMatch(one.stdout, /went on/)
  })

  check('every answer in the result file says what it cost', () => {
    const roomy = fs.mkdtempSync(path.join(folder, 'roomy-'))
    const whole = standInRun(roomy)
    assert.equal(whole.status, 0)
    for (const one of whole.results.entries) assert.ok(Number.isInteger(one.rowsRead) && Number.isInteger(one.rowsWritten), one.id)
    assert.equal(whole.results.entries.reduce((sum, one) => sum + one.rowsRead, 0), whole.results.totals.rowsRead)
  })
} finally {
  fs.rmSync(folder, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)
