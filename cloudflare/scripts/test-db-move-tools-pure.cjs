// The release kit and the ops tasks follow the database switch (ops/scripts/deploy-kit/libsql.cjs): with DB_BACKEND = "libsql" in
// the config, nothing may run a wrangler command against the old D1 database `business-os`. Turso is the fake Hrana server.
//
// Checks, and the wrong implementation each rejects:
//  1. Which database: no setting is D1; only "libsql" in [vars] is Turso; a typo, or the two plan configs disagreeing, stops.
//  2. An ops task's wrangler command is answered by Turso in wrangler's own shape; time travel and other commands are refused;
//     with no setting wrangler (a stand-in here) is started as before.
//  3. A read never runs with a key that can write; a write batch is all or nothing.
//  4. A database update whose third statement fails leaves no ledger row and no partial schema, and no later file runs.
//  5. The release kit's production commands reach Turso or are refused, never `wrangler d1 ... business-os`; restores are refused.
// Run: node scripts/test-db-move-tools-pure.cjs
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
// Before the kit is loaded: a fault in it must not reach a real wrangler, npm or another machine from a laptop.
const guard = require('./harness/no_real_tools_guard.cjs')
const { createFakeHranaServer } = require('./harness/fake_hrana_server.cjs')

const REPO = path.resolve(__dirname, '..', '..')
const libsql = require(path.join(REPO, 'ops/scripts/deploy-kit/libsql.cjs'))
const lib = require(path.join(REPO, 'ops/scripts/deploy-kit/lib.cjs'))
const ex = require(path.join(REPO, 'ops/scripts/deploy-kit/exec.cjs'))

const jwt = (access) => ['h', Buffer.from(JSON.stringify({ a: access })).toString('base64url'), 's'].join('.')
const CHECK = jwt('ro')
const WRITE = jwt('rw')
const URL_ = 'libsql://fake-database-fake-org.turso.io'
const ENV = { TURSO_DB_URL: URL_, TURSO_CHECK_TOKEN: CHECK, TURSO_MIGRATE_TOKEN: WRITE }

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'db-move-tools-'))
function configDir(name, paid, free = paid) {
  const dir = path.join(temp, name, 'cloudflare')
  fs.mkdirSync(path.join(dir, 'migrations'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'wrangler.toml'), paid)
  fs.writeFileSync(path.join(dir, 'wrangler.free.toml'), free)
  return dir
}
const TURSO_TOML = 'name = "business-os"\n[vars]\nPLAN_TIER = "paid"\nDB_BACKEND = "libsql"\n'
const D1_TOML = 'name = "business-os"\n[vars]\nPLAN_TIER = "paid"\n# DB_BACKEND = "libsql"\n'

/** Two fake servers would not share data, so one server accepts either key: the client's own refusal is what is under test. */
function turso() {
  const server = createFakeHranaServer({ token: WRITE })
  const used = []
  const fetchImpl = (url, init) => {
    used.push(init.headers.authorization.slice('Bearer '.length))
    return server.fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${WRITE}` } })
  }
  server.db.exec("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE); INSERT INTO d1_migrations(name) VALUES ('0001_base.sql'); CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)")
  const all = (sql) => server.db.prepare(sql).all().map((row) => ({ ...row }))
  return { server, used, fetchImpl, all }
}

function which() {
  assert.equal(libsql.backendOfToml(D1_TOML), 'd1')
  assert.equal(libsql.backendOfToml(TURSO_TOML), 'libsql')
  assert.equal(libsql.backendOfToml('[vars]\nDB_BACKEND = ""'), 'd1')
  for (const bad of ['[vars]\nDB_BACKEND = "Libsql"', '[vars]\nDB_BACKEND = libsql', '[other]\nDB_BACKEND = "libsql"', 'DB_BACKEND = "libsql"']) assert.throws(() => libsql.backendOfToml(bad), /DB_BACKEND/, bad)
  assert.throws(() => libsql.readBackend(configDir('split', TURSO_TOML, D1_TOML)), /different databases/)
  for (const name of ['wrangler.toml', 'wrangler.free.toml']) assert.equal(libsql.backendOfToml(fs.readFileSync(path.join(REPO, 'cloudflare', name), 'utf8')), 'd1', `${name} is on D1 today`)
}

const exportArgs = (sql) => ['d1', 'execute', 'business-os', '--remote', '--json', '--command', sql]

async function opsRunner() {
  const common = await import(pathToFileURL(path.join(REPO, 'ops/scripts/ops-common.mjs')).href)
  const exporter = await import(pathToFileURL(path.join(REPO, 'ops/scripts/ops-d1-export.mjs')).href)
  const dir = configDir('turso', TURSO_TOML)
  const db = turso()
  db.server.db.exec("INSERT INTO t(v) VALUES ('a'), ('b')")
  // The real wrangler is never started here: a stand-in prints what it was given, so a command that falls through reaches nothing.
  const wranglerJs = path.join(temp, 'fake-wrangler.cjs')
  fs.writeFileSync(wranglerJs, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
  const options = { backendDir: dir, databaseEnv: ENV, fetchImpl: db.fetchImpl, wranglerJs }

  const onD1 = await common.runWrangler(exportArgs('SELECT 1'), { ...options, backendDir: configDir('d1', D1_TOML) })
  assert.deepEqual(JSON.parse(onD1.stdout), exportArgs('SELECT 1'), 'with no setting wrangler is started as before')
  assert.equal(db.used.length, 0)

  const read = await common.runWrangler(exportArgs('SELECT id, v FROM t ORDER BY id'), options)
  assert.equal(read.code, 0, read.stderr)
  const verdict = exporter.interpretD1Output(read.stdout, { minRows: 2, maxRows: 2, expectZero: null })
  assert.equal(verdict.ok, true, verdict.problems.join())
  assert.deepEqual(verdict.rows, [{ id: 1, v: 'a' }, { id: 2, v: 'b' }])
  assert.equal(verdict.meta.rows_read, 2)
  assert.ok(verdict.meta.size_after > 0, 'the storage alarm still gets a size')
  assert.deepEqual(db.used, [CHECK], 'a read uses the read-only key')

  for (const args of [['d1', 'time-travel', 'info', 'business-os', '--json'], ['d1', 'export', 'business-os', '--remote'], ['d1', 'migrations', 'apply', 'business-os', '--remote']]) {
    const refused = await common.runWrangler(args, options)
    assert.equal(refused.code, 1, args.join(' '))
    assert.match(refused.stderr, /old database/)
  }
  assert.equal(db.used.length, 1, 'a refused command reaches no database')

  for (const args of [['d1', 'execute', 'business-os-import', '--remote'], ['deploy']]) assert.equal(libsql.touchesMainDatabase(args), false, 'only the main database moved')

  const writable = await common.runWrangler(exportArgs('SELECT 1'), { ...options, databaseEnv: { ...ENV, TURSO_CHECK_TOKEN: WRITE } })
  assert.equal(writable.code, 1)
  assert.match(writable.stderr, /not a read-only key/)
  const missing = await common.runWrangler(exportArgs('SELECT 1'), { ...options, databaseEnv: { TURSO_DB_URL: URL_ } })
  assert.match(missing.stderr, /TURSO_CHECK_TOKEN is not set/)
  const elsewhere = await common.runWrangler(exportArgs('SELECT 1'), { ...options, databaseEnv: { ...ENV, TURSO_DB_URL: 'https://turso.io.evil.example' } })
  assert.match(elsewhere.stderr, /not a Turso address/)
  assert.equal(db.used.length, 1)

  // A guarded write batch: all or nothing, as `wrangler d1 execute --command` is.
  const batch = "INSERT INTO t(v) VALUES ('c;d');\nUPDATE t SET v = 'z' WHERE id = 1;\nSELECT CASE WHEN changes() = 2 THEN 1 ELSE json_extract('[1]', '$[conflict]') END;"
  const failed = await common.runWrangler(exportArgs(batch), options)
  assert.equal(failed.code, 1)
  assert.deepEqual(db.all('SELECT v FROM t ORDER BY id').map((r) => r.v), ['a', 'b'], 'nothing of a failed batch is kept')
  const saved = await common.runWrangler(exportArgs(batch.replace('changes() = 2', 'changes() = 1')), options)
  assert.equal(saved.code, 0, saved.stderr)
  assert.equal(JSON.parse(saved.stdout).length, 3, 'one result set per statement')
  assert.deepEqual(db.all('SELECT v FROM t ORDER BY id').map((r) => r.v), ['z', 'b', 'c;d'])
  assert.equal(db.used.at(-1), WRITE)
  db.server.close()
}

async function updates() {
  const dir = path.join(temp, 'updates')
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, '0001_base.sql'), 'CREATE TABLE never (id);')
  fs.writeFileSync(path.join(dir, '0002_ok.sql'), 'CREATE TABLE two (id);\nCREATE TRIGGER two_t AFTER INSERT ON two BEGIN SELECT 1; SELECT 2; END;\n-- the last line is a comment')
  fs.writeFileSync(path.join(dir, '0003_bad.sql'), 'CREATE TABLE three (id);\nALTER TABLE two ADD COLUMN v TEXT;\nINSERT INTO nowhere VALUES (1);\n')
  fs.writeFileSync(path.join(dir, '0004_later.sql'), 'CREATE TABLE four (id);')
  const db = turso()
  const options = { dir, env: ENV, fetchImpl: db.fetchImpl }
  assert.deepEqual(await libsql.pendingMigrations(options), ['0002_ok.sql', '0003_bad.sql', '0004_later.sql'])
  const error = await libsql.applyMigrations(options).then(() => null, (e) => e)
  assert.match(error.message, /0003_bad\.sql failed/)
  assert.deepEqual(error.applied, ['0002_ok.sql'])
  assert.deepEqual(db.all('SELECT name FROM d1_migrations ORDER BY name').map((r) => r.name), ['0001_base.sql', '0002_ok.sql'], 'no ledger row for the failed file')
  const names = db.all("SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger')").map((r) => r.name)
  assert.ok(names.includes('two') && names.includes('two_t'))
  assert.ok(!names.includes('three') && !names.includes('four') && !names.includes('never'), 'no partial schema')
  assert.ok(!db.all('PRAGMA table_info(two)').some((c) => c.name === 'v'))

  db.server.db.exec('DELETE FROM d1_migrations')
  await assert.rejects(libsql.applyMigrations(options), /ledger on Turso is empty/)
  db.server.close()
}

const UNKNOWN = /[Ww]hether it was saved is unknown; read the ledger first\./
const NEVER_SAID = /refused|not saved|not applied/i

/** Answers the requests whose first request is of `type` with `answer(send)`; every other goes through. */
function faulty(db, type, answer) {
  const sent = []
  const fetchImpl = (url, init) => {
    const first = JSON.parse(init.body).requests[0]
    const send = () => db.fetchImpl(url, init)
    if (first.type !== type) return send()
    sent.push(first)
    return answer(send)
  }
  return { fetchImpl, sent }
}

const step = (value) => ({ type: 'batch', result: value })
/** A batch answer over `count` statements, with the given errors at the given slots (-1 counts from the end: ROLLBACK). */
function batchAnswer(count, errors = {}, skipped = []) {
  const total = count + 4
  const stepErrors = Array.from({ length: total }, (_, i) => errors[i] ?? null)
  const results = Array.from({ length: total }, (_, i) => (errors[i] || skipped.includes(i) ? null : { cols: [], rows: [], affected_row_count: 0 }))
  return () => Promise.resolve(new Response(JSON.stringify({ results: [{ type: 'ok', response: step({ step_results: results, step_errors: stepErrors }) }, { type: 'ok', response: { type: 'close' } }] })))
}

async function unknownResults() {
  const planted = 'Sok Dara 012345678'
  const lost = () => Promise.reject(new TypeError('fetch failed'))
  const after = (status) => async (send) => { await send(); return new Response('', { status }) }
  const failure = (code, message = planted) => () => Promise.resolve(new Response(JSON.stringify({ results: [{ type: 'error', error: { code, message } }, { type: 'ok', response: { type: 'close' } }] })))
  const write = "INSERT INTO t(v) VALUES ('x')"
  const db = turso()
  const result = async (answer, sql = write) => libsql.executeAsWrangler(exportArgs(sql), { env: ENV, fetchImpl: faulty(db, sql === write ? 'batch' : 'execute', answer).fetchImpl })

  // A write whose result is unknown says so, and never that it failed.
  const unknown = {
    'lost answer': lost,
    'HTTP 502': after(502),
    'HTTP 408': after(408),
    'a redirect': after(307),
    'an unreadable answer': async (send) => { await send(); return new Response('<html>bad gateway</html>') },
    'a short answer': async () => new Response(JSON.stringify({ results: [] })),
    'no first result': async () => new Response(JSON.stringify({ results: [null, null] })),
    'a first result that is not an object': async () => new Response(JSON.stringify({ results: [0, { type: 'ok', response: { type: 'close' } }] })),
    'an error answer with no code': failure(null),
    'busy': failure('SQLITE_BUSY'),
    'COMMIT failed, nothing to roll back': batchAnswer(1, { 3: { code: 'SQLITE_BUSY', message: planted }, 4: { code: 'SQLITE_ERROR', message: 'no transaction' } }),
    'the commit step did not run': batchAnswer(1, {}, [3, 4]),
    'a batch answer of the wrong size': batchAnswer(3),
  }
  for (const [name, answer] of Object.entries(unknown)) {
    const r = await result(answer)
    assert.equal(r.code, 1, name)
    assert.equal(r.unknown, true, name)
    assert.match(r.stderr, UNKNOWN, name)
    assert.doesNotMatch(r.stderr, NEVER_SAID, name)
    assert.ok(!r.stderr.includes(planted), `${name}: database text reaches the message`)
  }
  // What certainly did not run stays a plain failure, with the code only.
  const definite = {
    'HTTP 401': after(401),
    'HTTP 413': after(413),
    'HTTP 429': after(429),
    'a rejected statement': failure('SQLITE_CONSTRAINT'),
    'blocked': failure('BLOCKED'),
    'a failed statement, rolled back': batchAnswer(1, { 2: { code: 'SQLITE_CONSTRAINT', message: `CHECK failed: ${planted}` } }, [3]),
    'COMMIT failed and rolled back': batchAnswer(1, { 3: { code: 'SQLITE_CONSTRAINT', message: planted } }),
    'BEGIN failed': batchAnswer(1, { 1: { code: 'SQLITE_BUSY', message: planted }, 4: { code: 'SQLITE_ERROR', message: 'no transaction' } }, [2, 3]),
  }
  for (const [name, answer] of Object.entries(definite)) {
    const r = await result(answer)
    assert.equal(r.code, 1, name)
    assert.equal(r.unknown, false, name)
    assert.doesNotMatch(r.stderr, /unknown/, name)
    assert.ok(!r.stderr.includes(planted), `${name}: database text reaches the message`)
  }
  assert.match((await result(definite['a failed statement, rolled back'])).stderr, /SQLITE_CONSTRAINT/)
  const odd = await result(failure(`SQLITE_X ${planted}`))
  assert.ok(!odd.stderr.includes(planted), 'a code that is not a plain code is not printed')
  // A read that failed is not a write: nothing about saving or the ledger.
  for (const answer of [lost, after(502), async () => new Response('x')]) {
    const r = await result(answer, 'SELECT 1')
    assert.equal(r.unknown, false)
    assert.doesNotMatch(r.stderr, /saved|ledger/)
  }
  // The tools and the Worker's driver agree on which codes say a statement did not run.
  const rule = (file) => /REJECTED_CODE = (\/\S+\/)/.exec(fs.readFileSync(path.join(REPO, file), 'utf8'))?.[1]
  assert.ok(rule('cloudflare/src/lib/sql/libsqlDriver.ts'))
  assert.equal(rule('ops/scripts/deploy-kit/libsql.cjs'), rule('cloudflare/src/lib/sql/libsqlDriver.ts'))
  db.server.close()
}

/** A database update whose result is unknown: the release stops, nothing is published, and a second run repeats nothing. */
async function unknownUpdate() {
  const dir = path.join(temp, 'unknown-update')
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, '0002_two.sql'), 'CREATE TABLE two (id);')
  fs.writeFileSync(path.join(dir, '0003_three.sql'), 'CREATE TABLE three (id);')
  const rows = (db) => db.all('SELECT name FROM d1_migrations ORDER BY name').map((r) => r.name)
  for (const [name, answer] of Object.entries({
    'the answer is lost after it ran': async (send) => { await send(); throw new TypeError('fetch failed') },
    'HTTP 500 after it ran': async (send) => { await send(); return new Response('', { status: 500 }) },
    'an unreadable answer': async (send) => { await send(); return new Response('x') },
    'an ok answer with no response': async (send) => { await send(); return new Response(JSON.stringify({ results: [{ type: 'ok' }, { type: 'ok', response: { type: 'close' } }] })) },
    'an ok answer for something else': async (send) => { await send(); return new Response(JSON.stringify({ results: [{ type: 'ok', response: { type: 'close' } }, { type: 'ok', response: { type: 'close' } }] })) },
    'no first result': async (send) => { await send(); return new Response(JSON.stringify({ results: [null, null] })) },
    'an error answer with no code': async (send) => { await send(); return new Response(JSON.stringify({ results: [{ type: 'error', error: { message: 'x', code: null } }, { type: 'ok', response: { type: 'close' } }] })) },
  })) {
    const db = turso()
    const bad = faulty(db, 'sequence', answer)
    const error = await libsql.applyMigrations({ dir, env: ENV, fetchImpl: bad.fetchImpl }).then(() => null, (e) => e)
    assert.ok(error, `${name}: the update is not counted as applied`)
    assert.equal(error.unknown, true, name)
    assert.match(error.message, /0002_two\.sql/, name)
    assert.match(error.message, UNKNOWN, name)
    assert.doesNotMatch(error.message, NEVER_SAID, name)
    assert.equal(bad.sent.length, 1, `${name}: no later file, no second try`)
    assert.deepEqual(rows(db), ['0001_base.sql', '0002_two.sql'])
    assert.deepEqual(await libsql.applyMigrations({ dir, env: ENV, fetchImpl: db.fetchImpl }), ['0003_three.sql'], `${name}: the ledger row stops a second run of the file`)
    db.server.close()
  }

  const { COMMANDS } = require(path.join(REPO, 'ops/scripts/deploy-kit/release.cjs'))
  const releaseDir = path.join(temp, 'unknown-release')
  const cf = path.join(releaseDir, 'cloudflare')
  fs.mkdirSync(cf, { recursive: true })
  const exitCode = process.exitCode
  const run = async (name, ctx) => {
    const lines = []
    const write = process.stdout.write.bind(process.stdout)
    process.stdout.write = (text) => { lines.push(String(text)); return true }
    try {
      return { ok: await COMMANDS[name](ctx), text: lines.join('') }
    } finally {
      process.stdout.write = write
    }
  }
  // A release that ended with an unknown update refuses to publish, before anything else is looked at.
  const stopped = await run('deploy', { args: {}, dryRun: false, ci: true, sha: '0'.repeat(40), subject: 's', releaseDir, repoRoot: REPO, worktrees: [], records: temp, recordDir: '', state: { migrations: { failed: 'business-os', unknown: true } } })
  assert.equal(stopped.ok, false)
  assert.match(stopped.text, /STOP: whether the last database update was saved is unknown; read the ledger first/)
  assert.equal(process.exitCode, exitCode)

  await updateStepSaysUnknown(run)
  await publishStopsInANewProcess(run)
}

/** A git folder with one commit, as the release folder is; the tracked tree stays clean. */
function releaseRepo(name) {
  const dir = path.join(temp, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n')
  const git = (...args) => execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('add', 'a.txt')
  git('commit', '-q', '-m', 'x', '--', 'a.txt')
  return { dir, sha: git('rev-parse', 'HEAD') }
}

/** The release's update step, not only the call under it, says "unknown" when the answer to an update is lost. */
async function updateStepSaysUnknown(run) {
  const { dir: releaseDir, sha } = releaseRepo('unknown-step')
  const cf = path.join(releaseDir, 'cloudflare')
  fs.mkdirSync(path.join(cf, 'migrations'), { recursive: true })
  fs.mkdirSync(path.join(cf, 'node_modules', 'wrangler'), { recursive: true })
  const config = fs.readFileSync(path.join(REPO, 'cloudflare', 'wrangler.toml'), 'utf8').replace(/^\[vars\][^\S\n]*\r?$/m, '[vars]\nDB_BACKEND = "libsql"')
  for (const name of ['wrangler.toml', 'wrangler.free.toml']) fs.writeFileSync(path.join(cf, name), config)
  fs.writeFileSync(path.join(cf, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/wrangler': { version: '4.116.0' } } }))
  fs.writeFileSync(path.join(cf, 'node_modules', 'wrangler', 'package.json'), JSON.stringify({ version: '4.116.0' }))
  for (const file of lib.GUARD_MIGRATIONS) fs.copyFileSync(path.join(REPO, 'cloudflare', 'migrations', file.name), path.join(cf, 'migrations', file.name))
  fs.writeFileSync(path.join(cf, 'migrations', '0001_base.sql'), '-- already in the ledger: a release without it would be an older version\n')
  fs.writeFileSync(path.join(cf, 'migrations', '0300_next.sql'), 'CREATE TABLE next (id);')

  const db = turso()
  db.server.db.exec('CREATE TABLE system_flags (key TEXT PRIMARY KEY, value TEXT)')
  for (const file of lib.GUARD_MIGRATIONS) db.server.db.prepare('INSERT INTO d1_migrations(name) VALUES (?)').run(file.name)
  const lost = () => faulty(db, 'sequence', async (send) => { await send(); throw new TypeError('fetch failed') })

  const bad = lost()
  const direct = await ex.runSpec(lib.commandCatalog.migrationsApply('business-os'), { releaseDir, repoRoot: REPO, authWrapper: '', ci: true, dryRun: false, databaseEnv: ENV, databaseFetch: bad.fetchImpl }, { ok: true, gate: 'double' }, { capture: true })
  assert.equal(bad.sent.length, 1)
  assert.equal(direct.code, 1)
  assert.equal(direct.unknown, true, 'the unknown mark travels through runSpec')
  db.server.db.exec("DROP TABLE next; DELETE FROM d1_migrations WHERE name = '0300_next.sql'")

  // Only the main database, and no real guard triggers: what is under test is what the step says after the update.
  const others = lib.DATABASES.splice(1)
  const validate = lib.validateGuardState
  lib.validateGuardState = () => ({ first: true, second: true })
  const confirmWord = process.env.RELEASE_CONFIRM
  process.env.RELEASE_CONFIRM = 'DEPLOY'
  const records = path.join(temp, 'unknown-step-records')
  const recordDir = path.join(records, 'one')
  fs.mkdirSync(recordDir, { recursive: true })
  const ctx = { args: {}, dryRun: false, ci: true, sha, subject: 'x', releaseDir, repoRoot: REPO, worktrees: [], records, recordDir, state: {}, databaseEnv: ENV, databaseFetch: lost().fetchImpl }
  // The step also asks the site which version is live (test-deploy-kit-pure.cjs): nobody answers here.
  const { httpGet } = ex
  ex.httpGet = async () => ({ status: 0, headers: {}, body: '' })
  try {
    const stepped = await run('migrations', ctx)
    assert.equal(stepped.ok, false, stepped.text)
    assert.match(stepped.text, /Database update on business-os at \S+: whether it was saved is UNKNOWN\./, stepped.text)
    assert.doesNotMatch(stepped.text, /are not\.|Database update FAILED/)
    assert.equal(ctx.state.migrations.unknown, true)
    assert.equal(JSON.parse(fs.readFileSync(path.join(recordDir, 'state.json'), 'utf8')).migrations.unknown, true)

    // Opening the update list again is not the same as having checked it: only a yes to that question ends the stop.
    ctx.databaseFetch = db.fetchImpl
    const confirm = ex.confirm
    const asked = []
    let checked = false
    ex.confirm = async (_ctx, gate, message) => { asked.push(message); return { ok: /stop on Publish/.test(message) ? checked : true, gate } }
    try {
      const unread = await run('migrations', ctx)
      assert.equal(unread.ok, false, unread.text)
      assert.equal(ctx.state.migrations.unknown, true, 'the mark stays until the operator has checked the list')
      assert.equal(asked.filter((message) => /stop on Publish/.test(message)).length, 1)
      assert.match((await run('deploy', ctx)).text, /STOP: whether the last database update was saved is unknown/)
      checked = true
      const read = await run('migrations', ctx)
      assert.equal(read.ok, true, read.text)
      assert.equal(ctx.state.migrations.unknown, undefined)
      assert.equal(JSON.parse(fs.readFileSync(path.join(recordDir, 'state.json'), 'utf8')).migrations.unknown, undefined)
    } finally {
      ex.confirm = confirm
    }
  } finally {
    lib.DATABASES.push(...others)
    lib.validateGuardState = validate
    ex.httpGet = httpGet
    if (confirmWord === undefined) delete process.env.RELEASE_CONFIRM
    else process.env.RELEASE_CONFIRM = confirmWord
    db.server.close()
  }
}

/** The kit opened again: nothing is loaded, and the stop must come from the saved state. No confirmation word is given. */
async function publishStopsInANewProcess(run) {
  const { dir: releaseDir, sha } = releaseRepo('unknown-reopened')
  fs.mkdirSync(path.join(releaseDir, 'frontend', 'dist'), { recursive: true })
  const records = path.join(temp, 'unknown-reopened-records')
  const recordDir = path.join(records, 'Deploys', `2026-01-01-${sha.slice(0, 12)}`)
  fs.mkdirSync(recordDir, { recursive: true })
  fs.writeFileSync(path.join(recordDir, 'state.json'), JSON.stringify({ sha, frontendBuiltFor: sha, migrations: { failed: 'business-os', unknown: true } }))
  const confirmWord = process.env.RELEASE_CONFIRM
  delete process.env.RELEASE_CONFIRM
  try {
    const stopped = await run('deploy', { args: {}, dryRun: false, ci: true, plan: 'paid', releaseDir, repoRoot: REPO, worktrees: [], records, recordDir: '', state: {} })
    assert.equal(stopped.ok, false)
    assert.match(stopped.text, /STOP: whether the last database update was saved is unknown; read the ledger first/, stopped.text)
    assert.doesNotMatch(stopped.text, /to PRODUCTION/)
  } finally {
    if (confirmWord !== undefined) process.env.RELEASE_CONFIRM = confirmWord
  }
}

/** One config names Turso and the other is missing: the kit stops, as the ops tasks and the wrapper do. */
function oneConfigMissing() {
  const release = (name, files) => {
    const dir = path.join(temp, name, 'cloudflare')
    fs.mkdirSync(dir, { recursive: true })
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text)
    return { releaseDir: path.dirname(dir) }
  }
  for (const [name, files] of Object.entries({ 'paid-only-turso': { 'wrangler.toml': TURSO_TOML }, 'free-only-turso': { 'wrangler.free.toml': TURSO_TOML } })) {
    assert.throws(() => ex.releaseBackend(release(name, files)), { name: 'Error', message: /^One Worker config is missing and the other names Turso; both must be there and agree\.$/ }, name)
  }
  assert.equal(ex.releaseBackend(release('paid-only-d1', { 'wrangler.toml': D1_TOML })), 'd1')
  assert.equal(ex.releaseBackend(release('free-only-d1', { 'wrangler.free.toml': D1_TOML })), 'd1')
  assert.equal(ex.releaseBackend(release('neither', {})), 'd1')
}

async function releaseKit() {
  oneConfigMissing()
  const dir = configDir('release', TURSO_TOML)
  const releaseDir = path.dirname(dir)
  fs.writeFileSync(path.join(dir, 'migrations', '0002_next.sql'), 'CREATE TABLE next (id);')
  const db = turso()
  const ctx = { releaseDir, repoRoot: REPO, authWrapper: '', ci: true, dryRun: false, databaseEnv: ENV, databaseFetch: db.fetchImpl }
  const approval = { ok: true, gate: 'double' }
  const run = (spec) => ex.runSpec(spec, ctx, approval, { capture: true })
  assert.equal(ex.releaseBackend(ctx), 'libsql')

  const list = await run(lib.commandCatalog.migrationsList('business-os'))
  assert.deepEqual(lib.parseMigrationNames(list.out), ['0002_next.sql'])
  const names = await run(lib.commandCatalog.migrationNames())
  assert.deepEqual(lib.findKey(lib.parseWranglerJson(names.out), 'results'), [{ name: '0001_base.sql' }])
  const counts = await run(lib.commandCatalog.counts('rowid'))
  assert.equal(counts.code, 1, 'the fake database lacks the key tables, and the failure is reported, not invented')
  assert.equal((await run(lib.commandCatalog.guardStageApply('unused.toml'))).code, 1, 'a ledger without the guard updates stops')
  assert.equal((await run(lib.commandCatalog.migrationsApply('business-os'))).code, 0)
  assert.deepEqual(lib.parseMigrationNames((await run(lib.commandCatalog.migrationsList('business-os'))).out), [])
  for (const spec of [lib.commandCatalog.restoreDatabase('business-os', 'bookmark'), lib.commandCatalog.timeTravelInfo('business-os')]) {
    const refused = await run(spec)
    assert.equal(refused.code, 1, spec.id)
    assert.match(refused.out, /old D1 database/)
  }
  db.server.close()

  // Every production command of the catalogue, printed by a dry run: none hands the main database to wrangler.
  const lines = []
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = (text) => { lines.push(String(text)); return true }
  try {
    for (const spec of lib.sampleCatalog()) await ex.runSpec(spec, { ...ctx, dryRun: true }, approval)
  } finally {
    process.stdout.write = write
  }
  const oldDatabase = (line) => /wrangler(?:\.js)? d1 .*business-os(?![-\w])/.test(line) || /migrate:remote/.test(line)
  assert.deepEqual(lines.filter(oldDatabase), [])
  assert.ok(lines.some((line) => /on Turso: restore:business-os\b/.test(line)) && lines.some((line) => /d1 .*business-os-import/.test(line)), 'the import database stays on D1')

  const before = []
  process.stdout.write = (text) => { before.push(String(text)); return true }
  try {
    for (const spec of lib.sampleCatalog()) await ex.runSpec(spec, { ...ctx, databaseBackend: 'd1', dryRun: true }, approval)
  } finally {
    process.stdout.write = write
  }
  assert.ok(before.filter(oldDatabase).length > 5, 'control: on D1 the same commands go to wrangler')
}

/** The snapshot and rollback steps of release.cjs on a Turso release: no D1 time travel, no D1 restore. */
async function releaseSteps() {
  const { COMMANDS } = require(path.join(REPO, 'ops/scripts/deploy-kit/release.cjs'))
  const run = async (name, extra = {}) => {
    const lines = []
    const write = process.stdout.write.bind(process.stdout)
    process.stdout.write = (text) => { lines.push(String(text)); return true }
    let ok
    try {
      ok = await COMMANDS[name]({ args: {}, dryRun: true, ci: false, sha: '0'.repeat(40), subject: 's', releaseDir: path.join(temp, 'none'), repoRoot: REPO, worktrees: [], records: temp, recordDir: '', state: {}, databaseBackend: 'libsql', ...extra })
    } finally {
      process.stdout.write = write
    }
    return { ok, text: lines.join('') }
  }
  const snapshot = await run('snapshot')
  assert.equal(snapshot.ok, true)
  assert.match(snapshot.text, /restore point business-os \(Turso\): \d{4}-/)
  const summaryFile = path.join(temp, 'summary.md')
  const before = process.env.GITHUB_STEP_SUMMARY
  process.env.GITHUB_STEP_SUMMARY = summaryFile
  try {
    const state = {}
    const printed = /restore point business-os \(Turso\): (\S+)/.exec((await run('snapshot', { state, ci: true })).text)[1]
    const line = /- Restore point `business-os`: `([^`]*)`/.exec(fs.readFileSync(summaryFile, 'utf8'))[1]
    assert.equal(line, printed, 'the release summary shows the Turso restore time')
    assert.equal(state.snapshot.tursoRestorePoint, printed)
  } finally {
    if (before === undefined) delete process.env.GITHUB_STEP_SUMMARY
    else process.env.GITHUB_STEP_SUMMARY = before
  }
  assert.doesNotMatch(snapshot.text, /time-travel (?:info|restore) business-os(?!-)/)
  assert.match(snapshot.text, /time-travel restore business-os-import/)
  const restore = await run('rollback', { args: { target: 'database', db: 'business-os', bookmark: 'b'.repeat(20) } })
  assert.equal(restore.ok, false)
  assert.match(restore.text, /STOP: business-os is on Turso/)
  const d1 = await run('snapshot', { databaseBackend: 'd1' })
  assert.match(d1.text, /time-travel restore business-os /, 'control: on D1 the restore command is printed')
}

function workflows() {
  const read = (name) => fs.readFileSync(path.join(REPO, '.github', 'workflows', name), 'utf8')
  const steps = (name) => read(name).split(/\n      - /)
  const scripts = /node (?:kit\/)?ops\/scripts\/(?:ops-d1-export|ops-consistency|ops-d1-physical-export|ops-read-switch|ops-settings-upsert)\.mjs|release\.cjs (?:snapshot|live)\b|release\.cjs @kitArgs/
  const database = [...steps('ops.yml'), ...steps('consistency-watch.yml'), ...steps('deploy.yml')].filter((step) => scripts.test(step))
  assert.equal(database.length, 9)
  for (const step of database) assert.ok(/TURSO_DB_URL: \$\{\{ secrets\.TURSO_DB_URL \}\}/.test(step) && /TURSO_CHECK_TOKEN/.test(step), step.split('\n')[0])
  const checks = database.filter((step) => /ops-d1-export|ops-consistency|ops-d1-physical-export|release\.cjs (?:snapshot|live)\b/.test(step))
  for (const step of checks) assert.ok(!/TURSO_MIGRATE_TOKEN/.test(step), `a check task is given no key that can write: ${step.split('\n')[0]}`)
}

async function main() {
  which()
  console.log('PASS D1 without the setting; Turso only for "libsql"; anything unclear stops')
  await opsRunner()
  console.log('PASS ops tasks reach Turso in wrangler\'s shape, refuse other D1 commands, read with a read-only key only')
  await updates()
  console.log('PASS a failed database update leaves no ledger row and no partial schema')
  await unknownResults()
  console.log('PASS a write with no sure answer is called unknown, never failed; no database text is printed')
  await unknownUpdate()
  console.log('PASS an unknown database update stops the release and is not run twice')
  await releaseKit()
  console.log('PASS no release command hands the old database to wrangler once on Turso')
  await releaseSteps()
  console.log('PASS the snapshot records a Turso restore point and a D1 restore is refused')
  workflows()
  console.log('PASS each database step gets the Turso keys, check steps only the read-only one')
  assert.deepEqual(guard.blocked, [], 'nothing tried to start a real tool or reach another machine')
  console.log('\nall checks passed')
}

main().then(() => fs.rmSync(temp, { recursive: true, force: true }), (error) => { console.error(error); process.exitCode = 1 })
