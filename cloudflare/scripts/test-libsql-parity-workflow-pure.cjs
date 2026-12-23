// Safety of .github/workflows/libsql-parity.yml, the one job that holds the Turso test database secrets, and of the files
// it runs: who can start it, what its token may do, and that neither the address nor the key can reach a log or a file.
// Run: node scripts/test-libsql-parity-workflow-pure.cjs
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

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
  const run = require('./harness/sql_parity_run.cjs')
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

console.log(`\n${passed} checks passed`)
