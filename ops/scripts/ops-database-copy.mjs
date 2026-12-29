#!/usr/bin/env node
// database-copy job of .github/workflows/ops.yml: the button for the database move. Every mode but open-old drives the
// Worker's token-gated endpoint (cloudflare/src/routes/dbCopyOperator.ts) and never touches a database itself. open-old
// opens the old D1 database again by hand, when the old version is live and Turso cannot be reached.
//
//   OPS_COPY_MODE       status | begin | resume | verify | abort | unlock | open-old
//   OPS_COPY_DIRECTION  to-turso | to-d1 (begin; sent otherwise only when the Worker cannot tell from the lock)
//   OPS_COPY_JOB_ID     the job id printed by begin. status may leave it empty while a move holds the lock
//   OPS_ACTOR_USER_ID   an administrator who may restore backups (begin, abort, unlock)
//   OPS_APPLY           'true' or 'false', open-old only; false only reads
//   OPS_OUT_DIR         where database-copy-<mode>-<run>.enc.json goes
//   DATABASE_COPY_OPERATOR_TOKEN  the shared secret the Worker also holds; sent in the header only
//   CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID  (open-old only)
//
// Public log: mode, job id, phase, numbers, PASS or FAIL, the Worker's fixed codes and the names of tables. Never a search
// word, a person or an amount; the Worker's whole answer goes only into the encrypted report.

import fs from 'node:fs'
import path from 'node:path'
import {
  CLOUDFLARE_DIR, OpsError, PRODUCTION_WORKER, cfApi, commitId, errorRecord, isMain, liveVersionBindings, publicToken,
  requireEnv, runId, runMain, runWrangler, say, sleep, summary, truncate, writeEncryptedReport,
} from './ops-common.mjs'
import { baseUrl, makeSend } from './ops-branch-cutover.mjs'
import { interpretD1Output, wranglerArgs } from './ops-d1-export.mjs'
import { parseApplyFlag } from './ops-settings-upsert.mjs'
import libsql from './deploy-kit/libsql.cjs'

export const TASK = 'database-copy'
export const ACTOR = 'ops:database-copy'
export const MODES = Object.freeze(['status', 'begin', 'resume', 'verify', 'abort', 'unlock', 'open-old'])
export const DIRECTIONS = Object.freeze(['to-turso', 'to-d1'])
export const PAGE_ROWS = 500
// Words the rebuilt search indexes are asked on both databases: English, Khmer, and parts of words.
export const SEARCH_TERMS = Object.freeze(['cream', 'serum', 'lotion', 'ក្រែម', 'សាប៊ូ', 'rea', 'oti'])
export const POLL_MS = 20_000
export const WAIT_MINUTES = 100
// `unlock` takes a comparison that began 16 minutes after the lock; `begin` asks for one a minute later.
const SETTLE_MINUTES = 16
const DEVICE_TABLES = ['trusted_devices', 'shop_devices']
const JOB_ID = /^[A-Za-z0-9_-]{8,64}$/
const ENDED = new Set(['verified', 'failed', 'aborted', 'stalled'])

// The one next step of a run that has one.
export const NEXT = Object.freeze({
  status: 'next step: run status with this job id',
  statusAny: 'next step: run status and leave the job id empty',
  resume: 'next step: run resume with this job id',
  abort: 'next step: run abort with this job id',
  again: 'next step: run begin again',
  jobId: 'next step: type the job id that begin printed',
  actor: 'next step: type the id of an administrator who may restore backups',
  shift: 'next step: close every shift, then run begin again',
  people: 'next step: everybody signs out; wait 25 minutes, then run begin again',
  work: 'next step: wait until the running import or restore ends, then run begin again',
  verify: 'next step: run verify with this job id',
  later: 'next step: run verify 16 minutes after the lock',
  switchFirst: 'next step: publish the switch release first, then run unlock',
  live: 'next step: the new database is open; do not use the old one',
  unreadable: 'next step: run abort again when Turso answers',
  key: 'next step: put the same key on GitHub and on the Worker',
  older: 'next step: publish the old version first, then run open-old',
  apply: 'next step: tick apply to open the old database',
  beforeSwitch: 'next step: publish the version before the switch, run verify, then publish the switch again',
  abortTurso: 'next step: run abort; the next try needs an empty Turso database',
  abortD1: 'next step: run abort; the next try needs an empty D1 database',
  againTurso: 'next step: run begin again on an empty Turso database',
  againD1: 'next step: run begin again on an empty D1 database',
  stop: 'next step: stop and give the encrypted report to the builder',
})
const REFUSAL_NEXT = {
  move_already_started: NEXT.status, unknown_job: NEXT.status, bad_job_id: NEXT.jobId, actor_not_permitted: NEXT.actor,
  shift_open: NEXT.shift, people_active: NEXT.people, maintenance_active: NEXT.work, work_in_progress: NEXT.work,
  lock_left: NEXT.abort, verify_again: NEXT.beforeSwitch, source_not_d1: NEXT.beforeSwitch, source_not_turso: NEXT.beforeSwitch, not_verified: NEXT.status,
  not_the_new_database: NEXT.switchFirst, not_the_old_database: NEXT.live, target_is_live: NEXT.live, target_unreadable: NEXT.unreadable, job_needs_new_target: NEXT.abortTurso,
}

/** The failures a job cannot be resumed from, read from the app's own list so that there is one copy. */
export function verdictCodes(source = fs.readFileSync(path.join(CLOUDFLARE_DIR, 'src', 'lib', 'dbCopy.ts'), 'utf8')) {
  const found = /const VERDICTS = new Set\(\[([^\]]*)\]\)/.exec(source)
  if (!found) throw new OpsError('verdict-list-missing', 'The list of verdicts in dbCopy.ts was not found.')
  return new Set([...found[1].matchAll(/'([a-z_]+)'/g)].map((match) => match[1]))
}

// The Worker's ids, codes, phases and table names are fixed words; anything else is not printed.
function word(value) {
  const text = String(value)
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(text)) return 'unknown'
  const shown = text.replace(/^[_-]+/, '') || 'unknown'
  return publicToken(shown)
}
const count = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0)

/** One call, never repeated. `answered` false: the Worker may or may not have acted. */
async function call(send, action, body) {
  let response
  try { response = await send(action, JSON.stringify(body)) } catch { return { answered: false, json: null } }
  const { status, json } = response
  if (status === 200 && json?.ok === true) return { answered: true, ok: true, json }
  if (status === 409 && json?.refusal) return { answered: true, ok: false, json, refusal: String(json.refusal) }
  if (status === 401) return { answered: true, ok: false, json, refusal: 'unauthorized' }
  if (status === 404 && json?.code === 'not_found') return { answered: true, ok: false, json, refusal: 'not_enabled' }
  return { answered: false, json }
}

/** The direction is sent only when the Worker cannot tell it from the lock. */
async function ask(send, action, body, direction) {
  const first = await call(send, action, body)
  return first.refusal === 'direction' ? call(send, action, { ...body, direction }) : first
}

/** What each table came to. `copy` tables are compared row by row, rebuilt search tables by searching, the rest are not copied. */
export function tableResults(answer) {
  const figures = new Map((answer.figures || []).map((figure) => [figure.name, figure.same]))
  return (answer.tables || []).map((table) => {
    let result = 'not compared yet'
    if (table.class === 'skip') result = 'not copied'
    else if (figures.get(table.name) === false || answer.failure?.table === table.name || (answer.search || []).some((one) => one.table === table.name && !one.same)) result = 'differs'
    else if (table.class === 'rebuild') result = answer.state === 'verified' ? 'same' : result
    else if (table.verified && figures.get(table.name) === true) result = 'same'
    return { name: table.name, rows: table.rows, result }
  })
}

const RESULT_WORD = { same: 'PASS', differs: 'FAIL', 'not copied': 'SKIPPED', 'not compared yet': 'unknown' }

/**
 * Asks until the job ends or the time is up; the last answer, and the lines of the end. With `finish` (begin), a comparison
 * that began too early for `unlock` is asked for once more, within the same time.
 */
async function watch({ send, jobId, direction, now, pause, waitMinutes, out, finish = false }) {
  const begun = now()
  let printed = ''
  let missed = 0
  say('cancelling this run does not stop the copy; cancel it before you start another task')
  for (;;) {
    const answer = await ask(send, 'status', { jobId }, direction)
    const minutes = Math.floor((now() - begun) / 60000)
    if (!answer.answered) {
      missed += 1
      if (missed % 5 === 1) say('no answer to status, asking again; minutes {minutes}', { minutes })
    } else if (!answer.ok) {
      return refused(out, answer)
    } else {
      const job = answer.json
      out.answer = job
      const done = job.tablesDone ?? (job.tables || []).filter((table) => table.verified).length
      const total = job.tablesTotal ?? (job.tables || []).length
      const line = `${job.state} ${job.phase} ${done} ${Math.floor(minutes / 5)}`
      if (line !== printed) {
        printed = line
        say('phase {phase}, tables done {done} of {total}, minutes {minutes}', { phase: word(job.phase), done: count(done), total: count(total), minutes: count(job.lockMinutes ?? minutes) })
      }
      if (finish && job.state === 'verified' && job.comparisonLateEnough === false && job.lockMinutes !== undefined) {
        finish = false
        say('the comparison began too early; verify runs once, at minute {minute} after the lock', { minute: SETTLE_MINUTES + 1 })
        const at = now() + (SETTLE_MINUTES + 1 - job.lockMinutes) * 60000
        while (now() < at && now() - begun < waitMinutes * 60000) await pause(POLL_MS)
        if (now() >= at) {
          const sent = await ask(send, 'verify', { jobId }, direction)
          if (sent.answered && !sent.ok) return refused(out, sent)
          if (!sent.answered) say('no answer to verify; asking status, verify is not sent again')
        }
        continue
      }
      if (ENDED.has(job.state)) return ended(out, job, minutes)
    }
    if (now() - begun >= waitMinutes * 60000) {
      out.lines.push(['the time is up after {minutes} minutes; the copy is not stopped', { minutes: waitMinutes }])
      return fail(out, NEXT.status)
    }
    await pause(POLL_MS)
  }
}

function fail(out, next) {
  out.ok = false
  out.next = next
  return out
}

function refused(out, answer) {
  const code = answer.refusal
  out.answer = answer.json
  out.lines.push(['refused: {code}', { code: word(code) }])
  if (answer.json?.jobId) out.lines.push(['job id {jobId}', { jobId: word(answer.json.jobId) }])
  if (answer.json?.count !== undefined) out.lines.push(['number: {count}', { count: count(answer.json.count) }])
  for (const name of answer.json?.tables || []) out.lines.push(['table: {name}', { name: word(name) }])
  return fail(out, code === 'unauthorized' || code === 'not_enabled' ? NEXT.key : REFUSAL_NEXT[code] || NEXT.stop)
}

function ended(out, job, minutes) {
  out.lines.push(['state: {state}', { state: word(job.state) }])
  const tables = tableResults(job)
  out.tables = tables
  const differing = new Set([...tables.filter((table) => table.result === 'differs').map((table) => table.name), ...(job.figures || []).filter((figure) => !figure.same).map((figure) => figure.name)])
  if (job.failure) {
    out.lines.push(['failed: code {code} in phase {phase}', { code: word(job.failure.code), phase: word(job.failure.phase) }])
    if (job.failure.table) differing.add(job.failure.table)
  }
  for (const name of differing) out.lines.push(['differs: {name}', { name: word(name) }])
  for (const name of DEVICE_TABLES) {
    const table = tables.find((one) => one.name === name)
    out.lines.push(['table {name}: {result}', { name: word(name), result: table ? RESULT_WORD[table.result] : 'absent' }])
  }
  const back = job.direction === 'to-d1'
  if (job.state === 'stalled') return fail(out, NEXT.resume)
  if (job.state === 'aborted') return fail(out, back ? NEXT.againD1 : NEXT.againTurso)
  if (job.state === 'failed') {
    const differs = differing.size > 0 || verdictCodes().has(job.failure?.code)
    return fail(out, differs ? (back ? NEXT.abortD1 : NEXT.abortTurso) : NEXT.resume)
  }
  out.ok = true
  if (job.lockMinutes !== undefined) out.lines.push(['minutes since the lock: {minutes}', { minutes: count(job.lockMinutes) }])
  if (job.comparisonLateEnough === undefined) {
    // A version that does not say: the person counts.
    out.lines.push(['minutes of this run: {minutes}', { minutes }])
    out.next = NEXT.later
  } else if (job.lockMinutes !== undefined) {
    out.lines.push(['unlock will accept this comparison: {answer}', { answer: job.comparisonLateEnough === true }])
    if (!job.comparisonLateEnough) out.next = job.lockMinutes < SETTLE_MINUTES ? NEXT.later : NEXT.verify
  } else {
    out.lines.push(['no lock of this job: the shop is open on the database in use'])
  }
  return out
}

/** Every mode but open-old. */
export async function runCopy({ mode, jobId: typed, direction, actorUserId, send, now = Date.now, pause = sleep, waitMinutes = WAIT_MINUTES }) {
  if (!DIRECTIONS.includes(direction)) throw new OpsError('bad-direction', 'The direction is to-turso or to-d1.')
  const out = { ok: true, lines: [], answer: null, tables: [], next: null, jobId: null }
  const needActor = () => {
    if (!Number.isSafeInteger(actorUserId) || actorUserId < 1) throw new OpsError('actor-user-missing', 'OPS_ACTOR_USER_ID must be a user id.')
    return actorUserId
  }
  let jobId = String(typed || '').trim()
  if (jobId && !JOB_ID.test(jobId)) return fail(out, NEXT.jobId)
  const named = () => { out.jobId = jobId; say('job id {jobId}', { jobId: word(jobId) }) }
  const watching = (finish) => watch({ send, jobId, direction, now, pause, waitMinutes, out, finish })

  if (mode === 'begin') {
    const answer = await call(send, 'begin', { direction, actorId: needActor(), pageRows: PAGE_ROWS, searchTerms: SEARCH_TERMS })
    if (answer.answered && !answer.ok) return refused(out, answer)
    if (!answer.answered) {
      // Never repeated: the Worker is asked what holds the lock.
      say('no answer to begin; asking which job holds the lock')
      const state = await call(send, 'status', {})
      if (state.refusal === 'unknown_job' && state.json.jobId) return refused(out, { ...state, refusal: 'move_already_started' })
      return fail(out, state.refusal === 'bad_job_id' ? NEXT.again : NEXT.statusAny)
    }
    jobId = String(answer.json.jobId)
    named()
    return watching(true)
  }
  if (!jobId) {
    if (mode !== 'status') return fail(out, NEXT.jobId)
    const state = await call(send, 'status', {})
    if (state.refusal !== 'unknown_job' || !state.json.jobId) return state.answered ? refused(out, state) : fail(out, NEXT.statusAny)
    jobId = String(state.json.jobId)
  }
  named()
  if (mode === 'status') return watching()

  const body = mode === 'abort' || mode === 'unlock' ? { jobId, actorId: needActor() } : { jobId }
  const answer = await ask(send, mode, body, direction)
  if (!answer.answered) return fail(out, NEXT.status)
  if (!answer.ok) return refused(out, answer)
  out.answer = answer.json
  if (mode === 'verify') return watching()
  if (mode === 'resume') out.next = NEXT.status
  else out.lines.push(['unlocked: {answer}', { answer: answer.json.unlocked === true }])
  if (mode === 'abort') out.lines.push(['copy job stopped: {answer}', { answer: answer.json.jobStopped === true }])
  return out
}

// ---------------------------------------------------------------- open-old

const HOLDS = (jobId) => `key = 'maintenance' AND CASE WHEN json_valid(value) THEN json_extract(value, '$.mode') END = 'database-move' AND CASE WHEN json_valid(value) THEN json_extract(value, '$.jobId') END = '${jobId}'`
const MARKED = (jobId) => `key = 'database_move_live' AND value = '${jobId}'`
export const oldStateSql = (jobId) => `SELECT EXISTS (SELECT 1 FROM system_flags WHERE ${HOLDS(jobId)}) AS locked, EXISTS (SELECT 1 FROM system_flags WHERE ${MARKED(jobId)}) AS marked, (SELECT value FROM system_flags WHERE key = 'data_epoch') AS epoch, (SELECT json_extract(value, '$.startedAt') FROM system_flags WHERE ${HOLDS(jobId)}) AS started, (SELECT MAX(created_at) FROM sales) AS newest, (SELECT created_at FROM sales ORDER BY id DESC LIMIT 1) AS last`

/** The app's own statements that change the cache marker, read from its source so that there is one copy. */
export function epochStatements(source = fs.readFileSync(path.join(CLOUDFLARE_DIR, 'src', 'lib', 'dataEpochSql.ts'), 'utf8')) {
  return ['ROTATE_DATA_EPOCH_SQL', 'ROTATE_POPULATION_TOKEN_SQL'].map((name) => {
    const found = new RegExp(`export const ${name} = [\`']([^\`]*?)[\`']\\r?\\n`).exec(source)
    if (!found) throw new OpsError('epoch-statement-missing', 'The statements in dataEpochSql.ts were not found.')
    return found[1].replace(/\r?\n/g, '\n')
  })
}

/** All or nothing: D1 runs one command as one transaction, and the second statement aborts it unless the first removed this job's lock. */
export function openOldBatch({ jobId, context }) {
  if (!JOB_ID.test(jobId) || !/^(\d{1,20}|local)$/.test(String(context.runId)) || !/^([0-9a-f]{7,40}|unknown)$/.test(String(context.commit))) {
    throw new OpsError('batch-input-invalid', 'The job id, run id or commit is not in its expected shape.')
  }
  const details = `'${JSON.stringify({ source: 'ops', task: TASK, run_id: context.runId, commit: context.commit })}'`
  const statements = [
    `DELETE FROM system_flags WHERE ${HOLDS(jobId)}`,
    "SELECT CASE WHEN changes() = 1 THEN 1 ELSE json_extract('[1]', '$[open_old_refused]') END",
    `DELETE FROM system_flags WHERE ${MARKED(jobId)}`,
    ...epochStatements(),
    `INSERT INTO audit_logs (user_id, user_name, action, entity, entity_id, details, table_name, record_id, new_value) VALUES (NULL, '${ACTOR}', 'database_move_open_old', 'system', '${jobId}', ${details}, 'system', '${jobId}', ${details})`,
  ]
  return statements.map((statement) => `${statement};`).join('\n')
}

// Stored times are UTC, written with or without the T and the Z.
function utcTime(stored) {
  const text = String(stored).trim().replace(' ', 'T')
  return Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/.test(text) ? text : `${text}Z`)
}

/**
 * 'yes', 'no' or 'unknown'. `sales` are the stored times of the newest sale by time and by number, so that one written
 * in another form cannot hide another. The times themselves never reach the public log.
 */
export function saleAfterLock(started, sales) {
  const stored = sales.filter((value) => value !== null && value !== undefined)
  if (!stored.length) return 'no'
  const lock = utcTime(started)
  const times = stored.map(utcTime)
  if (times.some((time) => time > lock)) return 'yes'
  return Number.isFinite(lock) && times.every(Number.isFinite) ? 'no' : 'unknown'
}

/**
 * configBackend: what the checked-out config names. liveNamesTurso: whether a version with traffic does.
 * d1(sql) -> { code, stdout, stderr, timedOut } (runWrangler in production).
 */
export async function openOld({ jobId, apply, configBackend, liveNamesTurso, d1, context }) {
  const out = { ok: true, lines: [], next: null, jobId: null, before: null, write: null, after: null }
  if (!JOB_ID.test(String(jobId))) return fail(out, NEXT.jobId)
  out.jobId = jobId
  out.lines.push(['job id {jobId}', { jobId: word(jobId) }], ['apply: {answer}', { answer: apply === true }])
  out.lines.push(['config on main names Turso: {answer}', { answer: configBackend === 'libsql' }], ['live version names Turso: {answer}', { answer: liveNamesTurso === true }])
  // Under a config that says Turso, runWrangler sends a D1 command there instead: nothing is sent.
  if (configBackend !== 'd1' || liveNamesTurso !== false) return fail(out, NEXT.older)

  const read = async () => {
    const r = await d1(oldStateSql(jobId))
    const v = r.code === 0 && !r.timedOut ? interpretD1Output(r.stdout, { minRows: 1, maxRows: 1, expectZero: null }) : null
    if (!v?.ok) throw new OpsError('d1-read-failed', 'The old database could not be read.', { stdout: truncate(r.stdout, 4000), stderr: truncate(r.stderr, 4000) })
    return v.rows[0]
  }
  out.before = await read()
  out.lines.push(['lock of this job on D1: {answer}', { answer: out.before.locked === 1 }], ['mark of this job on D1: {answer}', { answer: out.before.marked === 1 }])
  if (out.before.locked !== 1) return fail(out, NEXT.jobId)
  // A locked database takes no sale: one that is there, or cannot be ruled out, is looked at by a person first.
  const after = saleAfterLock(out.before.started, [out.before.newest, out.before.last])
  out.lines.push(['a sale on D1 after the lock: {answer}', { answer: after }])
  if (after !== 'no') {
    out.lines.push(['nothing was written'])
    return fail(out, NEXT.stop)
  }
  if (apply !== true) {
    out.lines.push(['nothing was written'])
    out.next = NEXT.apply
    return out
  }
  const r = await d1(openOldBatch({ jobId, context }))
  out.write = { exitCode: r.code, timedOut: r.timedOut, stdout: truncate(r.stdout, 4000), stderr: truncate(r.stderr, 4000) }
  // Read back whatever the command said: a lost answer can follow a saved batch.
  out.after = await read()
  const opened = out.after.locked === 0 && out.after.marked === 0 && out.after.epoch !== out.before.epoch
  out.lines.push(['old database opened: {answer}', { answer: opened }])
  return opened ? out : fail(out, NEXT.stop)
}

/** Whether any version that carries traffic has DB_BACKEND set to Turso. */
export async function liveNamesTurso({ api, accountId }) {
  const live = await liveVersionBindings(api, accountId, PRODUCTION_WORKER)
  if (!live.ok) throw new OpsError('live-version-unreadable', live.reason, live.detail)
  return live.versions.some((version) => version.bindings.some((binding) => binding.name === 'DB_BACKEND' && binding.text !== ''))
}

// ------------------------------------------------------------------ main

export async function run({ mode, env, deps = {} }) {
  if (mode === 'open-old') {
    const api = deps.api || cfApi
    return openOld({
      jobId: String(env.OPS_COPY_JOB_ID || '').trim(), apply: parseApplyFlag(env.OPS_APPLY),
      configBackend: (deps.backend || (() => libsql.readBackend(CLOUDFLARE_DIR)))(),
      liveNamesTurso: await liveNamesTurso({ api, accountId: env.CLOUDFLARE_ACCOUNT_ID }),
      d1: deps.d1 || ((sql) => runWrangler(wranglerArgs(sql), { cwd: CLOUDFLARE_DIR })),
      context: { runId: runId(), commit: commitId() },
    })
  }
  return runCopy({
    mode, jobId: env.OPS_COPY_JOB_ID, direction: String(env.OPS_COPY_DIRECTION || '').trim(), actorUserId: Number(env.OPS_ACTOR_USER_ID),
    send: deps.send || makeSend({ token: env.DATABASE_COPY_OPERATOR_TOKEN, header: 'x-database-copy-token', endpoint: (action) => `${baseUrl()}/api/internal/database-copy/${action}` }),
    now: deps.now, pause: deps.pause,
  })
}

/** Prints the end of a run and answers its exit code. */
export function publish(mode, out) {
  const end = out.lines.concat(out.next ? [[out.next]] : [], [['database-copy {mode} verdict: {verdict}', { mode: word(mode), verdict: out.ok ? 'PASS' : 'FAIL' }]])
  for (const [template, values] of end) { say(template, values); summary(template, values) }
  return out.ok ? 0 : 1
}

async function main() {
  if (process.env.GITHUB_REF !== 'refs/heads/main') throw new OpsError('not-main', 'Runs only from refs/heads/main.')
  const mode = requireEnv('OPS_COPY_MODE').trim()
  if (!MODES.includes(mode)) throw new OpsError('unknown-mode', 'Unknown mode.')
  const outDir = requireEnv('OPS_OUT_DIR')
  if (mode === 'open-old') { requireEnv('CLOUDFLARE_API_TOKEN'); requireEnv('CLOUDFLARE_ACCOUNT_ID') }
  else requireEnv('DATABASE_COPY_OPERATOR_TOKEN')
  const startedAt = new Date().toISOString()
  say('database-copy: mode {mode}', { mode: word(mode) })
  let out
  let failure = null
  try {
    out = await run({ mode, env: process.env })
  } catch (err) {
    failure = err
    out = { ok: false, lines: [['stopped: {code}', { code: err instanceof OpsError ? err : 'unknown' }]], next: NEXT.stop }
  }
  const id = runId()
  const { lines, ...result } = out
  const payload = { kind: TASK, mode, commit: commitId(), runId: id, startedAt, finishedAt: new Date().toISOString(), stop: failure ? errorRecord(failure) : null, ...result }
  const report = writeEncryptedReport(outDir, `database-copy-${mode}-${id}`, payload, { kind: TASK, name: mode, commit: commitId(), runId: id, createdAt: payload.finishedAt })
  lines.push(['encrypted file: {bytes} bytes', { bytes: report.bytes }])
  return publish(mode, { ...out, lines })
}

if (isMain(import.meta.url)) runMain(main)
