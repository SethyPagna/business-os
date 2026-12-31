#!/usr/bin/env node
// backup-load job of .github/workflows/ops.yml: a backup the app made goes into an EMPTY Turso database. The way back
// after Turso's own day of history: the app refuses to restore a set of the shop's size in one Worker run.
//
// On the runner, in Miniflare: a local D1 with every migration. The app's own restore puts the file into it and the app's
// own copy takes that to Turso, compares it and leaves it locked; the lock is lifted here (cloudflare/src/lib/backupLoad.ts).
// The file stays in this process's memory and is never written to disk; the local D1's folder is deleted at the end.
//
//   OPS_BACKUP_FILE  business-os-cloudflare-<YYYYMMDD>-<HHMMSS>Z, with or without .json
//   OPS_APPLY        'true' loads; anything else is a dry run that reads the file and writes nothing
//   OPS_LOAD_INTO    'test' (a rehearsal's own database) or 'shop'
//   OPS_OUT_DIR      where backup-load-<run>.enc.json goes
//   CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID  to read the file from R2 (GET only)
//   TURSO_TEST_DB_URL / TURSO_TEST_AUTH_TOKEN     the new, empty database for 'test'
//   TURSO_DB_URL / TURSO_MIGRATE_TOKEN            the new, empty database for 'shop'
//
// Public log: fixed words, numbers, table names and PASS/FAIL. Never a row, a name, an amount, an address or a server's words.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import {
  API_BASE, CLOUDFLARE_DIR, OpsError, commitId, errorRecord, isMain, publicToken, requireEnv, runId, runMain, say, sleep, summary, writeEncryptedReport,
} from './ops-common.mjs'
import { PAGE_ROWS, SEARCH_TERMS } from './ops-database-copy.mjs'
import { planMonth } from './ops-month-start.mjs'
import { parseApplyFlag } from './ops-settings-upsert.mjs'

export const TASK = 'backup-load'
export const BUCKET = 'business-os-assets-apac'
const FILE_NAME = /^(business-os-cloudflare-\d{8}-\d{6}Z)(\.json)?$/
const ACCOUNT_ID = /^[0-9a-f]{32}$/
// The fixed codes after which the same step may be asked again (lib/dbCopy.ts TRANSIENT).
const TRANSIENT = new Set(['busy', 'network', 'outcome_unknown', 'overloaded'])
const RETRIES = 30
const STEP_BUDGET = 100
const PROGRESS_MS = 60_000
const CAMBODIA_MS = 7 * 3600_000
// Measured: 457,209 records of a set took 2.75 million written rows on Turso.
const WRITTEN_PER_RECORD = 6.1

/** The address and key of the chosen database; never the other pair. */
export function tursoFor(into) {
  if (into === 'test') return { url: requireEnv('TURSO_TEST_DB_URL'), token: requireEnv('TURSO_TEST_AUTH_TOKEN') }
  if (into === 'shop') return { url: requireEnv('TURSO_DB_URL'), token: requireEnv('TURSO_MIGRATE_TOKEN') }
  throw new OpsError('bad-target', 'The target is test or shop.')
}

const load = createRequire(path.join(CLOUDFLARE_DIR, 'package.json'))

export function backupKeyOf(name) {
  const found = FILE_NAME.exec(String(name || '').trim())
  if (!found) throw new OpsError('bad-file-name', 'The file name is business-os-cloudflare-<date>-<time>Z.')
  return `backups/cloudflare/${found[1]}.json`
}

/** The object's bytes, by GET only. */
export async function downloadBackup({ accountId, token, key, fetchImpl = fetch, pause = sleep }) {
  if (!ACCOUNT_ID.test(String(accountId))) throw new OpsError('bad-account-id', 'CLOUDFLARE_ACCOUNT_ID is not a 32-character hex id.')
  const url = `${API_BASE}/accounts/${accountId}/r2/buckets/${BUCKET}/objects/${encodeURIComponent(key)}`
  for (let attempt = 1; ; attempt += 1) {
    let status = 0
    try {
      const response = await fetchImpl(url, { method: 'GET', headers: { authorization: `Bearer ${token}`, 'user-agent': 'business-os-ops' } })
      status = response.status
      if (response.ok) return new Uint8Array(await response.arrayBuffer())
    } catch { status = 0 }
    if (status === 404) throw new OpsError('backup-not-found', 'There is no backup with this name.')
    if (attempt >= 3 || (status > 0 && status < 500 && status !== 429)) throw new OpsError('backup-not-read', 'The file could not be read from R2.', { status })
    await pause(1000 * attempt * attempt)
  }
}

/** Every migration and wrangler's ledger of them, which tells a set of a newer version from an older one. */
async function migrate(db, split) {
  const directory = path.join(CLOUDFLARE_DIR, 'migrations')
  const names = fs.readdirSync(directory).filter((name) => name.endsWith('.sql')).sort()
  for (const name of names) {
    // 0098's one insert names accounts that a new database does not have, and D1 does not let OR IGNORE pass a foreign key.
    const statements = split(fs.readFileSync(path.join(directory, name), 'utf8')).filter((sql) => sql.trim())
      .filter((sql) => !(name === '0098_user_aliases.sql' && /^INSERT OR IGNORE INTO user_aliases/i.test(sql.trim())))
    try {
      await db.batch(statements.map((sql) => db.prepare(sql)))
    } catch {
      for (const sql of statements) await db.prepare(sql).run().catch((error) => { throw new OpsError('migration-failed', `Migration ${name}: ${error.message}`) })
    }
  }
  await db.prepare('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)').run()
  await db.batch(names.map((name) => db.prepare('INSERT INTO d1_migrations(name) VALUES(?)').bind(name)))
}

/**
 * The local Worker. `put` gives it the file, which stays in this process. `outbound` answers the Worker's requests instead
 * of the network (tests). What the Worker prints is thrown away: a database message can hold a row's values.
 * `dispose` deletes the folder of the local D1; `parent` is where that folder is made.
 */
export async function bootWorld({ turso, outbound, parent = os.tmpdir(), entry = path.join(CLOUDFLARE_DIR, 'src', 'lib', 'backupLoad.ts') }) {
  const { Miniflare, Log, LogLevel, Response } = load('miniflare')
  const { build } = load('esbuild')
  const { unstable_splitSqlQuery: split } = load('wrangler')
  const out = await build({ entryPoints: [entry], bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', external: ['node:*', 'cloudflare:*'], logLevel: 'silent' })
  const folder = fs.mkdtempSync(path.join(parent, 'backup-load-'))
  let file = new Uint8Array(0)
  const mf = new Miniflare({
    modules: true, script: out.outputFiles[0].text, compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: { DB: 'backup-load' }, d1Persist: folder,
    bindings: { TURSO_DB_URL: turso.url, TURSO_AUTH_TOKEN: turso.token },
    serviceBindings: { FILE: () => new Response(file, { headers: { 'x-size': String(file.length) } }) },
    log: new Log(LogLevel.NONE),
    handleRuntimeStdio: (stdout, stderr) => { stdout.resume(); stderr.resume() },
    ...(outbound ? { outboundService: outbound } : {}),
  })
  const dispose = async () => {
    try { await mf.dispose() } finally { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }) }
  }
  try {
    await migrate(await mf.getD1Database('DB'), split)
  } catch (error) {
    await dispose().catch(() => {})
    throw error
  }
  const send = async (body) => mf.dispatchFetch('http://backup-load.local/', { method: 'POST', body: JSON.stringify(body) })
  return {
    mf,
    folder,
    put(bytes) { file = bytes },
    async ask(action, more = {}) {
      const response = await send({ action, ...more })
      const json = await response.json()
      return response.status === 200 ? json : { ...json, failed: true }
    },
    dispose,
  }
}

// The Worker's table names and codes are fixed words; anything else is not printed.
const tableName = (value) => {
  const text = String(value).replace(/^_/, '')
  const shown = /^[a-z][a-z0-9_]{0,60}$/.test(text) ? text : 'unknown'
  return publicToken(shown)
}
const codeWord = (value) => {
  const shown = /^[a-z][a-z_]{0,60}$/.test(String(value)) ? String(value) : 'internal'
  return publicToken(shown)
}

/** Cambodia's date of the set, as 2026-12-29. */
export const dayOf = (createdAt) => {
  const at = Date.parse(createdAt)
  return Number.isFinite(at) ? new Date(at + CAMBODIA_MS).toISOString().slice(0, 10) : 'unknown'
}

/** The rows of the file against the local copy and the new database, table by table; the ones that differ. */
export function differingTables(read, local, job) {
  const copied = new Map(job.tables.map((table) => [table.name, table.rows]))
  return Object.keys(local).filter((table) => read.tables[table] !== local[table] || read.tables[table] !== copied.get(table))
    .map((name) => ({ name, file: read.tables[name], local: local[name], turso: copied.get(name) ?? -1 }))
}

/**
 * The whole run against a world (bootWorld). `readFile` answers the file's bytes. `out.lines` are [template, values] pairs
 * for the public log, `out.detail` goes into the encrypted report only.
 */
export async function loadBackup({ world, readFile, apply, now = Date.now, pause = sleep, say: progress = () => {} }) {
  const out = { ok: false, lines: [], detail: {} }
  const refuse = (answer) => {
    out.detail.refusal = { code: answer.error, detail: answer.detail }
    out.lines.push(['refused: {code}', { code: codeWord(answer.error) }])
    return out
  }
  // Asked before the file is read, and again right before the first write.
  const notEmpty = async () => {
    const target = await world.ask('target')
    if (target.failed) return target
    return target.empty ? null : { error: 'target_not_empty' }
  }
  if (apply) {
    const refusal = await notEmpty()
    if (refusal) return refuse(refusal)
    out.lines.push(['the new database is empty: {answer}', { answer: true }])
  }
  const bytes = await readFile()
  world.put(bytes)
  out.lines.push(['the file was read: {bytes} bytes', { bytes: bytes.length }])
  const read = await world.ask('read')
  if (read.failed) return refuse(read)
  out.detail.read = read
  const names = Object.keys(read.tables).sort()
  out.lines.push(['date of the backup, in Cambodia: {date}', { date: publicToken(dayOf(read.createdAt)) }])
  for (const name of names) out.lines.push(['table {name}: {rows} rows', { name: tableName(name), rows: read.tables[name] }])
  const records = names.reduce((sum, name) => sum + read.tables[name], 0)
  out.lines.push(['tables {tables}, rows {rows}', { tables: names.length, rows: records }])
  for (const name of read.lacking || []) out.lines.push(['the file lacks table {name}', { name: tableName(name) }])
  if (read.refusal) return refuse(read.refusal)
  if (read.marks) {
    out.lines.push(['the file carries {count} marks', { count: read.marks.count }])
    for (const name of read.marks.names) out.lines.push(['carries the mark {name}', { name: tableName(name) }])
    const perSale = read.marks.count - read.marks.names.length
    if (perSale) out.lines.push(['and {count} marks of single sales', { count: perSale }])
  } else {
    out.lines.push(['the file carries no marks: turn the read switches on again (task read-switch)'])
  }
  if (read.organizations.length > 1 || read.organizationGroups.length > 1) return refuse({ error: 'organization_ids_differ' })
  if (!apply) {
    out.ok = true
    out.lines.push(['a load writes about {rows} rows on Turso; the free month holds {month}', { rows: Math.round(records * WRITTEN_PER_RECORD), month: planMonth().written }])
    out.lines.push(['dry run: nothing was written'])
    return out
  }

  const started = now()
  const loaded = await world.ask('load')
  if (loaded.failed) return refuse(loaded)
  out.detail.load = loaded
  progress('the file is in the local database, minutes {minutes}', { minutes: Math.round((now() - started) / 60000) })

  const late = await notEmpty()
  if (late) return refuse(late)
  const jobId = crypto.randomUUID()
  const retried = async (action, more) => {
    for (let attempt = 1; ; attempt += 1) {
      const answer = await world.ask(action, more)
      if (!answer.failed || !TRANSIENT.has(answer.error) || attempt >= RETRIES) return answer
      progress('asked again after {code}, attempt {attempt}', { code: codeWord(answer.error), attempt })
      await pause(Math.min(60_000, 2000 * attempt))
    }
  }
  const created = await retried('create', { jobId, searchTerms: SEARCH_TERMS, pageRows: PAGE_ROWS })
  if (created.failed) return refuse(created)
  let outcome = 'more'
  let stale = 0
  let told = now()
  while (outcome === 'more') {
    const step = await retried('step', { jobId, budget: STEP_BUDGET })
    if (step.failed) return refuse(step)
    outcome = step.outcome
    // A write whose answer was given up can land before the next one. The app's runner looks again a minute later (lib/dbCopy.ts).
    if (outcome === 'stale' && stale < RETRIES) {
      stale += 1
      progress('asked again after {code}, attempt {attempt}', { code: codeWord(outcome), attempt: stale })
      await pause(60_000)
      outcome = 'more'
    }
    if (now() - told >= PROGRESS_MS && outcome === 'more') {
      told = now()
      const job = await world.ask('job', { jobId })
      if (!job.failed) progress('copy: {done} of {total} tables, minutes {minutes}', { done: job.tables.filter((table) => table.verified).length, total: job.tables.length, minutes: Math.round((now() - started) / 60000) })
    }
  }
  const job = await retried('job', { jobId })
  if (job.failed) return refuse(job)
  out.detail.job = job
  const differing = differingTables(read, loaded.local, job)
  for (const one of differing) out.lines.push(['differs: {name}, file {file}, local {local}, new {turso}', { name: tableName(one.name), file: one.file, local: one.local, turso: one.turso }])
  if (outcome !== 'verified') return refuse({ error: job.failure?.code || outcome, detail: job.failure })
  const unequal = job.figures.filter((figure) => !figure.same)
  out.lines.push(['tables with the same rows in the file, the local and the new database: {count} of {total}', { count: Object.keys(loaded.local).length - differing.length, total: Object.keys(loaded.local).length }])
  out.lines.push(['figures equal: {count} of {total}', { count: job.figures.length - unequal.length, total: job.figures.length }])
  if (differing.length || unequal.length) return refuse({ error: 'rows_differ', detail: differing })
  // Only now: the new database stays locked over everything that did not come out right.
  const lifted = await retried('lift', { jobId })
  if (lifted.failed) return refuse(lifted)
  out.lines.push(['the lock on the new database is lifted, minutes {minutes}', { minutes: Math.round((now() - started) / 60000) }])
  out.ok = true
  return out
}

/** Boots the world, runs, and deletes the local database's folder; a failed deletion is one line and changes no result. */
export async function runInWorld(boot, run) {
  let world = null
  let out
  let failure = null
  try {
    world = await boot()
    out = await run(world)
  } catch (err) {
    failure = err
    out = { ok: false, lines: [['stopped: {code}', { code: err instanceof OpsError ? err : 'unknown' }]], detail: {} }
  }
  try {
    await world?.dispose()
  } catch {
    out.lines.push(['the folder of the local database was not deleted'])
  }
  return { out, failure }
}

/** Prints the end of a run and answers its exit code. */
export function publish(out) {
  const end = out.lines.concat([['backup-load verdict: {verdict}', { verdict: out.ok ? 'PASS' : 'FAIL' }]])
  for (const [template, values] of end) { say(template, values); summary(template, values) }
  return out.ok ? 0 : 1
}

async function main() {
  if (process.env.GITHUB_REF !== 'refs/heads/main') throw new OpsError('not-main', 'Runs only from refs/heads/main.')
  const key = backupKeyOf(requireEnv('OPS_BACKUP_FILE'))
  const apply = parseApplyFlag(requireEnv('OPS_APPLY'))
  const outDir = requireEnv('OPS_OUT_DIR')
  const token = requireEnv('CLOUDFLARE_API_TOKEN')
  const accountId = requireEnv('CLOUDFLARE_ACCOUNT_ID')
  const into = requireEnv('OPS_LOAD_INTO')
  const turso = tursoFor(into)
  const target = into === 'shop' ? 'into the database of the shop' : 'into the test database'
  const startedAt = new Date().toISOString()
  if (into === 'shop') say('backup-load: apply {apply}, into the database of the shop', { apply })
  else say('backup-load: apply {apply}, into the test database', { apply })
  const { out, failure } = await runInWorld(() => bootWorld({ turso }), (world) => loadBackup({ world, readFile: () => downloadBackup({ accountId, token, key }), apply, say }))
  out.lines.unshift([target])
  const id = runId()
  const payload = { kind: TASK, apply, into, commit: commitId(), runId: id, startedAt, finishedAt: new Date().toISOString(), ok: out.ok, stop: failure ? errorRecord(failure) : null, ...out.detail }
  const report = writeEncryptedReport(outDir, `backup-load-${id}`, payload, { kind: TASK, name: apply ? 'load' : 'dry-run', commit: commitId(), runId: id, createdAt: payload.finishedAt })
  out.lines.push(['encrypted file: {bytes} bytes', { bytes: report.bytes }])
  return publish(out)
}

if (isMain(import.meta.url)) runMain(main)
