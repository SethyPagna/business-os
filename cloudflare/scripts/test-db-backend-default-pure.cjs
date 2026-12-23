// A deployment with no Turso setting behaves as before the backend switch existed (scripts/harness/db_backend_world.cjs:
// the real Worker over a recording D1).
//
// Checks, and the wrong implementation each rejects:
//  1. guardEnvDatabases(env).DB is the same object guardD1(env.DB) returns, IMPORT_DB too; an empty DB_BACKEND is D1.
//  2. The route set (scripts/harness/db_backend_routes.cjs) sends D1 the same SQL text, bound values and batch boundaries as the
//     Worker without the selection line in lib/db.ts, and no request goes to any /pipeline address. With DB_PARITY_BASE=<sha>
//     the comparison is against that commit's sources instead (run once per change of the seam; the parent of the seam is
//     df8a2bc1b).
//  3. Controls: a mutant that defaults to Turso fails 1 and 2; a mutant that adds one statement fails 2.
//  4. DB_BACKEND appears in no config, template or workflow other than the first client's two wrangler files (today: in none).
// Run: node scripts/test-db-backend-default-pure.cjs
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { bootBackendWorld, ROOT } = require('./harness/db_backend_world.cjs')
const { routeSet, backupRestore } = require('./harness/db_backend_routes.cjs')

const SRC = path.join(ROOT, 'src')
const REPO = path.join(ROOT, '..')
const source = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n')
const mutate = (rel, from, to) => {
  const text = source(rel)
  assert.equal(text.split(from).length, 2, `mutant anchor in ${rel}: ${from}`)
  return { [rel]: text.replace(from, () => to) }
}

const SELECTION = "if (prop === 'DB' && (target as { DB_BACKEND?: unknown }).DB_BACKEND) return guardD1(selectedDatabase(target))"

function dbModule(sources = {}) {
  const mod = { exports: {} }
  const js = ts.transpileModule(sources['lib/db.ts'] ?? source('lib/db.ts'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  new Function('require', 'module', 'exports', js)((id) => (id === './importMaintenanceFence' ? {} : require(id)), mod, mod.exports)
  return mod.exports
}

function sameWrapperCheck(sources) {
  const { guardD1, guardEnvDatabases } = dbModule(sources)
  for (const extra of [{}, { DB_BACKEND: '' }]) {
    const env = { DB: { prepare() {} }, IMPORT_DB: { prepare() {} }, CACHE: {}, ...extra }
    const guarded = guardEnvDatabases(env)
    assert.equal(guarded.DB, guardD1(env.DB), 'DB is the guarded binding itself')
    assert.equal(guarded.IMPORT_DB, guardD1(env.IMPORT_DB))
    assert.equal(guarded.CACHE, env.CACHE)
  }
}

/** Times of day move between two runs (SQLite's own clock), so they are compared as their shape. */
const steady = (log) => JSON.stringify(log).replace(/\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, 'TIME').replace(/\b\d{13}\b/g, 'EPOCH')

async function record(sources, seed = true) {
  const world = await bootBackendWorld({ backend: 'd1', sources, seed })
  try {
    const answers = seed ? await routeSet(world) : [['backup and restore', await backupRestore(world)]]
    return { answers, log: world.log.map(steady), pipelines: world.fetched.filter((url) => url.includes('/pipeline')), errors: world.errors }
  } finally {
    world.close()
  }
}

function sameRecording(left, right) {
  assert.deepEqual(left.answers, right.answers)
  const length = Math.max(left.log.length, right.log.length)
  for (let i = 0; i < length; i += 1) assert.equal(left.log[i], right.log[i], `database call ${i} of ${left.log.length} / ${right.log.length} differs`)
  assert.deepEqual(left.pipelines, [], 'no request went to a pipeline address')
}

function baseSources() {
  const base = process.env.DB_PARITY_BASE
  if (!base) return mutate('lib/db.ts', SELECTION, '')
  const git = (...args) => execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const changed = git('diff', '--name-only', '--diff-filter=M', base, '--', 'cloudflare/src').split('\n').filter((name) => name.endsWith('.ts'))
  assert.ok(changed.includes('cloudflare/src/lib/db.ts'), `${base} differs from the working tree in lib/db.ts`)
  console.log(`comparing with ${base}: ${changed.length} changed source files taken from it`)
  return Object.fromEntries(changed.map((name) => [name.slice('cloudflare/src/'.length), git('show', `${base}:${name}`)]))
}

const SETTING = /\bDB_BACKEND\b/
// No deployment config may set a backend today. The release that moves a client names its file here.
const ALLOWED = new Set([])
const CONFIG = /(?:\.(?:toml|jsonc?|ya?ml|env|vars|bat|cmd|ps1|sh)$)|(?:^|\/)\.(?:env|dev\.vars)[^/]*$|template|example/i
const offenders = (files) => files.filter(([name, text]) => !ALLOWED.has(name) && SETTING.test(text)).map(([name]) => name)

function configSweep() {
  const names = execFileSync('git', ['-C', REPO, 'ls-files', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\n').filter((name) => CONFIG.test(name) && !/(?:^|\/)(?:node_modules|dist)\//.test(name) && fs.existsSync(path.join(REPO, name)))
  assert.ok(names.includes('cloudflare/wrangler.toml') && names.includes('cloudflare/wrangler.free.toml') && names.some((n) => n.startsWith('.github/workflows/')), 'the sweep reads the config files')
  assert.deepEqual(offenders(names.map((name) => [name, fs.readFileSync(path.join(REPO, name), 'utf8')])), [])
  const planted = ['cloudflare/wrangler.toml', 'cloudflare/wrangler.free.toml', 'ops/client.template.toml'].map((name) => [name, 'DB_BACKEND = "libsql"'])
  assert.deepEqual(offenders([...planted, ['ops/other.toml', 'DB = "x"']]), planted.map(([name]) => name), 'positive control: a setting in any config file is found')
}

async function main() {
  sameWrapperCheck()
  console.log('PASS with no setting env.DB and env.IMPORT_DB are the guarded wrappers of the bindings themselves')

  const current = await record({})
  assert.ok(current.log.length > 150, `${current.log.length} database calls recorded`)
  assert.ok(current.log.some((call) => call.startsWith('{"kind":"batch"')))
  assert.deepEqual(current.errors, [])
  const base = await record(baseSources())
  sameRecording(current, base)
  console.log(`PASS ${current.log.length} database calls over ${current.answers.length} routes and a queue job are identical, and none goes to a pipeline`)

  const restored = await record({}, false)
  assert.ok(restored.log.length > 100, `${restored.log.length} database calls in the backup and restore`)
  sameRecording(restored, await record(baseSources(), false))
  console.log(`PASS ${restored.log.length} database calls of a backup export and a restore are identical`)

  const defaultsToTurso = {
    ...mutate('lib/db.ts', SELECTION, SELECTION.replace(' && (target as { DB_BACKEND?: unknown }).DB_BACKEND', '')),
    ...mutate('lib/sql/selectBackend.ts', "if (!env.DB_BACKEND) return { kind: 'd1' }", "if (!env.DB_BACKEND) return { kind: 'libsql', url: 'libsql://fake-database-fake-org.turso.io', authToken: 'fake-hrana-token' }"),
  }
  assert.throws(() => sameWrapperCheck(defaultsToTurso), (error) => error.name === 'AssertionError' || /database backend/.test(error.message))
  const real = { error: console.error, warn: console.warn }
  Object.assign(console, { error: () => {}, warn: () => {} })
  try {
    await assert.rejects(record(defaultsToTurso), (error) => error.name === 'AssertionError')
  } finally {
    Object.assign(console, real)
  }
  console.log('PASS a mutant that defaults to Turso is refused by both checks')

  const oneMore = await record(mutate('lib/db.ts', 'const result = await metered(() => this.bound(params).all<T>(), metaOf)\n    return result.results ?? []', "await this.db.prepare('SELECT 1').all()\n    const result = await metered(() => this.bound(params).all<T>(), metaOf)\n    return result.results ?? []"))
  assert.throws(() => sameRecording(oneMore, base), (error) => error.name === 'AssertionError')
  console.log('PASS a mutant that adds one statement is refused')

  configSweep()
  console.log('PASS DB_BACKEND is in no config, template or workflow today; only the two wrangler files may hold it')
  console.log('\nall checks passed')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
