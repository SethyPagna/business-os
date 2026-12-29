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
// Words the rebuilt search indexes are asked on both databases, at most ten: products in English and Khmer, a part of a word, the start of barcodes,
// common family names and the start of phone numbers. A list in which none is found was not tested by searching: the end of the run names it.
export const SEARCH_TERMS = Object.freeze(['cream', 'serum', 'ក្រែម', 'សាប៊ូ', 'rea', '885', 'sok', 'chan', '012', '096'])
export const POLL_MS = 20_000
export const WAIT_MINUTES = 100
// `unlock` takes a comparison that began 16 minutes after the lock; `begin` asks for one a minute later.
const SETTLE_MINUTES = 16
const DEVICE_TABLES = ['trusted_devices', 'shop_devices']
const JOB_ID = /^[A-Za-z0-9_-]{8,64}$/
const ENDED = new Set(['verified', 'failed', 'aborted', 'stalled'])

// Every run ends with whether the shop is open and with one step that works from there (nextStep).
export const SHOP = Object.freeze({ open: 'the shop is open', locked: 'the shop is locked', unknown: 'not known whether the shop is open' })
export const NEXT = Object.freeze({
  nothing: 'next step: nothing more is needed',
  nothingToBegin: 'next step: nothing more is needed; only to leave this database on purpose, run begin with the other direction',
  status: 'next step: run status with this job id',
  noAnswer: 'next step: run status; if it says this again, look whether the shop saves a sale; only if not, publish the version before the switch and run abort',
  noAnswerBack: 'next step: run status again when Turso answers; if it is gone for good, stop and restore Turso first',
  resume: 'next step: run resume with this job id; if it stalls again at the same table, run abort',
  resumeFailed: 'next step: run resume with this job id; if it fails with the same code again, run abort',
  abort: 'next step: run abort with this job id',
  verify: 'next step: run verify with this job id, 16 minutes after the lock or later',
  unlock: 'next step: with the switch release published, run unlock with this job id',
  unlockAgain: 'next step: run unlock with this job id again; if the old database is gone for good, run open-old',
  toOld: 'next step: publish the version before the switch, then run status with this job id',
  toOldAbort: 'next step: publish the version before the switch, then run abort; to go on with the move, run unlock',
  toSwitch: 'next step: publish the switch release again; the shop is open there',
  oldOpen: 'next step: publish the version before the switch; the shop is open there',
  unreadable: 'next step: run abort again when Turso answers; if it is gone for good, run open-old',
  unreadableBack: 'next step: run abort again when the new database answers',
  again: 'next step: run begin again',
  emptyFirst: 'next step: when you try again, run begin on an empty database',
  jobId: 'next step: type the job id that begin printed',
  actor: 'next step: type the id of an administrator who may restore backups',
  shift: 'next step: close every shift, then run begin again',
  people: 'next step: everybody signs out; wait 25 minutes, then run begin again',
  work: 'next step: wait until the running import or restore ends, then run begin again',
  key: 'next step: put the same key on GitHub and on the Worker',
  older: 'next step: nothing more is needed if the shop saves a sale; only if Turso is gone for good, publish the version before the switch, then run open-old',
  revert: 'next step: bring main to the version that is live, then run open-old',
  apply: 'next step: tick apply to open the old database',
  applyMarked: 'next step: tick apply only if nobody has sold on the new database or it is gone for good; else publish the switch again',
  stop: 'next step: stop and give the encrypted report to the builder',
})
// On the way back the same steps go to other releases.
const onTheWayBack = (text) => text.replace('the switch release', 'the way-back release').replace('the version before the switch', 'the release that is on Turso')
// Refusals that say what to type or to wait for, whatever the job and the lock.
const REFUSAL_NEXT = {
  unauthorized: NEXT.key, not_enabled: NEXT.key, bad_job_id: NEXT.jobId, actor_not_permitted: NEXT.actor, shift_open: NEXT.shift,
  people_active: NEXT.people, maintenance_active: NEXT.work, work_in_progress: NEXT.work, lock_left: NEXT.abort,
  old_database_unlocked: NEXT.oldOpen, target_is_live: NEXT.toSwitch, turso_settings: NEXT.stop, table_not_planned: NEXT.stop,
  search_terms_missing: NEXT.stop, queue_missing: NEXT.stop, target_not_allowed: NEXT.stop, no_target_database: NEXT.stop,
}
// The new database is the one in use, which these cannot work on.
const ON_THE_NEW = new Set(['source_not_d1', 'source_not_turso'])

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

// Only the Worker's fixed words.
const sayCode = (answer) => {
  if (/^[a-z_]{1,40}$/.test(answer.json?.code || '')) say('the Worker answered: {code}', { code: word(answer.json.code) })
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
      if (missed % 5 === 1) {
        say('no answer to status, asking again; minutes {minutes}', { minutes })
        sayCode(answer)
      }
    } else if (!answer.ok) {
      return refused(out, answer)
    } else {
      missed = 0
      const job = answer.json
      out.answer = job
      out.job = job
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
      out.silent = missed > 0
      out.ok = false
      return out
    }
    await pause(POLL_MS)
  }
}

function refused(out, answer) {
  const code = answer.refusal
  out.answer = answer.json
  out.code = code
  out.lines.push(['refused: {code}', { code: word(code) }])
  if (answer.json?.jobId) {
    out.jobId = String(answer.json.jobId)
    out.lines.push(['job id {jobId}', { jobId: word(out.jobId) }])
  }
  if (answer.json?.count !== undefined) out.lines.push(['number: {count}', { count: count(answer.json.count) }])
  for (const name of answer.json?.tables || []) out.lines.push(['table: {name}', { name: word(name) }])
  out.ok = false
  return out
}

function differing(job) {
  const names = new Set([...tableResults(job).filter((table) => table.result === 'differs').map((table) => table.name), ...(job.figures || []).filter((figure) => !figure.same).map((figure) => figure.name)])
  if (job.failure?.table) names.add(job.failure.table)
  return names
}

function ended(out, job, minutes) {
  out.lines.push(['state: {state}', { state: word(job.state) }])
  const tables = tableResults(job)
  out.tables = tables
  if (job.failure) out.lines.push(['failed: code {code} in phase {phase}', { code: word(job.failure.code), phase: word(job.failure.phase) }])
  for (const name of differing(job)) out.lines.push(['differs: {name}', { name: word(name) }])
  for (const name of DEVICE_TABLES) {
    const table = tables.find((one) => one.name === name)
    out.lines.push(['table {name}: {result}', { name: word(name), result: table ? RESULT_WORD[table.result] : 'absent' }])
  }
  for (const warning of job.warnings || []) {
    const [code, name] = String(warning).split(':')
    if (name) out.lines.push(['note {code}: {name}', { code: word(code), name: word(name) }])
    else out.lines.push(['note {code}', { code: word(code) }])
  }
  out.ok = job.state === 'verified'
  if (!out.ok) return out
  if (job.lockMinutes !== undefined) out.lines.push(['minutes since the lock: {minutes}', { minutes: count(job.lockMinutes) }])
  // A version that does not say: the person counts.
  if (job.comparisonLateEnough === undefined) out.lines.push(['minutes of this run: {minutes}', { minutes }])
  else if (job.lockMinutes !== undefined) out.lines.push(['unlock will accept this comparison: {answer}', { answer: job.comparisonLateEnough === true }])
  return out
}

/** Whether a move holds the database in use, and how the job stands, where the run does not say. Reads only. */
async function look({ send, direction, out }) {
  if (out.job?.lockMinutes !== undefined) return { lock: 'locked', job: out.job }
  let job = out.job
  let lock = 'unknown'
  let holder = null
  let silent = out.silent === true
  if (out.jobId) {
    const answer = await ask(send, 'status', { jobId: out.jobId }, direction)
    silent = !answer.answered
    if (answer.ok) job = answer.json
    if (answer.json?.lockMinutes !== undefined) lock = 'locked'
    else if (answer.refusal === 'unknown_job') holder = answer.json.jobId ?? null
  }
  if (lock === 'unknown' && !holder) {
    const answer = await call(send, 'status', {})
    if (answer.refusal === 'unknown_job') holder = answer.json.jobId ?? null
    else if (answer.refusal === 'bad_job_id') lock = 'open'
  }
  if (holder) lock = 'locked'
  if (holder && holder !== out.jobId) {
    out.jobId = String(holder)
    out.lines.push(['job id {jobId}', { jobId: word(holder) }])
    return { lock, job: null }
  }
  // The job that holds the lock and is nowhere: a start that stopped between the two.
  return { lock, job, noJob: holder !== null && !job, silent }
}

/** The one place that says what to do. */
function nextStep(found) {
  const back = (found.job?.direction || found.direction) === 'to-d1'
  const text = stepFor({ ...found, back })
  return back ? onTheWayBack(text) : text
}

function stepFor({ mode, code, back, lock, job, noJob, silent }) {
  if (code === 'target_not_empty') return NEXT.emptyFirst
  if (code === 'old_database_unreachable') return NEXT.unlockAgain
  if (code === 'target_unreadable') return back ? NEXT.unreadableBack : NEXT.unreadable
  if (REFUSAL_NEXT[code]) return REFUSAL_NEXT[code]
  if (lock === 'open') {
    if (mode === 'begin') return ON_THE_NEW.has(code) ? NEXT.nothingToBegin : NEXT.again
    return (mode === 'abort' && !code) || job?.state === 'aborted' ? NEXT.emptyFirst : NEXT.nothing
  }
  if (lock === 'unknown' || silent) return back ? NEXT.noAnswerBack : NEXT.noAnswer
  const ready = job?.state === 'verified' && job.comparisonLateEnough !== false
  if (code === 'not_the_old_database') return NEXT.toOldAbort
  if (ON_THE_NEW.has(code)) return ready ? NEXT.unlock : NEXT.toOld
  if (code === 'verify_again' || code === 'not_verified') return NEXT.toOld
  if (noJob) return NEXT.abort
  if (!job) return NEXT.status
  if (job.state === 'aborted') return NEXT.abort
  if (job.state === 'stalled') return NEXT.resume
  if (job.state === 'running') return NEXT.status
  if (job.state === 'failed') {
    // A used up month does not pass tonight, and a difference needs an empty database.
    const over = job.failure?.code === 'quota_blocked' || verdictCodes().has(job.failure?.code) || differing(job).size > 0
    return over ? NEXT.abort : NEXT.resumeFailed
  }
  // An older Worker does not say: one more comparison, then unlock refuses one that was still too early.
  if (job.comparisonLateEnough === false || (job.comparisonLateEnough === undefined && mode !== 'verify')) return NEXT.verify
  return NEXT.unlock
}

async function act({ mode, typed, direction, actorUserId, send, now, pause, waitMinutes, out }) {
  let jobId = String(typed || '').trim()
  const badJobId = () => refused(out, { refusal: 'bad_job_id', json: null })
  if (jobId && !JOB_ID.test(jobId)) return badJobId()
  // Nothing is sent without somebody to answer for it.
  if (['begin', 'abort', 'unlock'].includes(mode) && !(Number.isSafeInteger(actorUserId) && actorUserId > 0)) return refused(out, { refusal: 'actor_not_permitted', json: null })
  const named = () => { out.jobId = jobId; say('job id {jobId}', { jobId: word(jobId) }) }
  const watching = (finish) => watch({ send, jobId, direction, now, pause, waitMinutes, out, finish })
  const lost = (answer) => {
    out.ok = false
    out.lines.push(['no answer to {mode}', { mode: word(mode) }])
    sayCode(answer)
    return out
  }

  if (mode === 'begin') {
    const answer = await call(send, 'begin', { direction, actorId: actorUserId, pageRows: PAGE_ROWS, searchTerms: SEARCH_TERMS })
    if (answer.answered && !answer.ok) return refused(out, answer)
    // Never repeated: whether it locked anything is looked up at the end.
    if (!answer.answered) return lost(answer)
    jobId = String(answer.json.jobId)
    named()
    return watching(true)
  }
  if (!jobId) {
    if (mode !== 'status') return badJobId()
    const state = await call(send, 'status', {})
    if (state.refusal === 'bad_job_id') {
      out.lines.push(['no move holds the database in use'])
      out.lock = 'open'
      return out
    }
    if (state.refusal !== 'unknown_job' || !state.json.jobId) return state.answered ? refused(out, state) : lost(state)
    jobId = String(state.json.jobId)
  }
  named()
  if (mode === 'status') return watching()

  const body = mode === 'abort' || mode === 'unlock' ? { jobId, actorId: actorUserId } : { jobId }
  const answer = await ask(send, mode, body, direction)
  if (!answer.answered) return lost(answer)
  if (!answer.ok) return refused(out, answer)
  out.answer = answer.json
  if (mode === 'verify') return watching()
  if (mode === 'resume') return out
  out.lock = 'open'
  out.lines.push(['unlocked: {answer}', { answer: answer.json.unlocked === true }])
  if (mode === 'abort') out.lines.push(['copy job stopped: {answer}', { answer: answer.json.jobStopped === true }])
  return out
}

/** Every mode but open-old. */
export async function runCopy({ mode, jobId, direction, actorUserId, send, now = Date.now, pause = sleep, waitMinutes = WAIT_MINUTES }) {
  if (!DIRECTIONS.includes(direction)) throw new OpsError('bad-direction', 'The direction is to-turso or to-d1.')
  const out = { ok: true, lines: [], answer: null, tables: [], jobId: null, job: null, code: null, lock: null }
  await act({ mode, typed: jobId, direction, actorUserId, send, now, pause, waitMinutes, out })
  // A restore or import holds writing too, and the status of a move does not show it.
  if (out.code === 'maintenance_active') out.lock = 'unknown'
  const found = out.lock ? { lock: out.lock, job: out.job } : await look({ send, direction, out })
  out.shop = SHOP[found.lock]
  out.next = nextStep({ ...found, mode, code: out.code, direction })
  return out
}

// ---------------------------------------------------------------- open-old

const HOLDS = (jobId) => `key = 'maintenance' AND CASE WHEN json_valid(value) THEN json_extract(value, '$.mode') END = 'database-move' AND CASE WHEN json_valid(value) THEN json_extract(value, '$.jobId') END = '${jobId}'`
const MARKED = (jobId) => `key = 'database_move_live' AND value = '${jobId}'`
export const oldStateSql = (jobId) => `SELECT EXISTS (SELECT 1 FROM system_flags WHERE ${HOLDS(jobId)}) AS locked, EXISTS (SELECT 1 FROM system_flags WHERE ${MARKED(jobId)}) AS marked, (SELECT value FROM system_flags WHERE key = 'data_epoch') AS epoch, EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance') AS held, (SELECT MAX(created_at) FROM sales) AS newest`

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

/**
 * configBackend: what the checked-out config names. liveNamesTurso: whether a version with traffic does.
 * d1(sql) -> { code, stdout, stderr, timedOut } (runWrangler in production).
 */
export async function openOld({ jobId, apply, configBackend, liveNamesTurso, d1, context }) {
  const out = { ok: true, lines: [], shop: SHOP.unknown, next: null, jobId: null, before: null, write: null, after: null }
  const end = (ok, next) => Object.assign(out, { ok, next })
  if (!JOB_ID.test(String(jobId))) return end(false, NEXT.jobId)
  out.jobId = jobId
  out.lines.push(['job id {jobId}', { jobId: word(jobId) }], ['apply: {answer}', { answer: apply === true }])
  out.lines.push(['config on main names Turso: {answer}', { answer: configBackend === 'libsql' }], ['live version names Turso: {answer}', { answer: liveNamesTurso === true }])
  // Under a config that says Turso, runWrangler sends a D1 command there instead: nothing is sent.
  if (liveNamesTurso !== false) return end(false, NEXT.older)
  if (configBackend !== 'd1') return end(false, NEXT.revert)

  const read = async () => {
    const r = await d1(oldStateSql(jobId))
    const v = r.code === 0 && !r.timedOut ? interpretD1Output(r.stdout, { minRows: 1, maxRows: 1, expectZero: null }) : null
    if (!v?.ok) throw new OpsError('d1-read-failed', 'The old database could not be read.', { stdout: truncate(r.stdout, 4000), stderr: truncate(r.stderr, 4000) })
    return v.rows[0]
  }
  out.before = await read()
  out.lines.push(['lock of this job on D1: {answer}', { answer: out.before.locked === 1 }], ['mark of this job on D1: {answer}', { answer: out.before.marked === 1 }])
  if (out.before.held !== 1) {
    out.shop = SHOP.open
    out.lines.push(['no move holds D1: it is open'])
    return end(true, NEXT.nothing)
  }
  out.shop = SHOP.locked
  if (out.before.locked !== 1) return end(false, NEXT.jobId)
  const marked = out.before.marked === 1
  if (marked) out.lines.push(['the new database was opened; what was sold there is NOT on D1'])
  if (apply !== true) {
    out.lines.push(['nothing was written'])
    return end(true, marked ? NEXT.applyMarked : NEXT.apply)
  }
  const r = await d1(openOldBatch({ jobId, context }))
  out.write = { exitCode: r.code, timedOut: r.timedOut, stdout: truncate(r.stdout, 4000), stderr: truncate(r.stderr, 4000) }
  // Read back whatever the command said: a lost answer can follow a saved batch.
  out.after = await read()
  const opened = out.after.locked === 0 && out.after.marked === 0 && out.after.epoch !== out.before.epoch
  out.lines.push(['old database opened: {answer}', { answer: opened }])
  if (!opened) return end(false, NEXT.stop)
  out.shop = SHOP.open
  if (marked) out.lines.push(['never publish the switch again with this Turso database; the next try needs an empty one'])
  return end(true, NEXT.nothing)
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
  const end = out.lines.concat([[out.shop], [out.next]], [['database-copy {mode} verdict: {verdict}', { mode: word(mode), verdict: out.ok ? 'PASS' : 'FAIL' }]])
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
    out = { ok: false, lines: [['stopped: {code}', { code: err instanceof OpsError ? err : 'unknown' }]], shop: SHOP.unknown, next: NEXT.stop }
  }
  const id = runId()
  const { lines, ...result } = out
  const payload = { kind: TASK, mode, commit: commitId(), runId: id, startedAt, finishedAt: new Date().toISOString(), stop: failure ? errorRecord(failure) : null, ...result }
  const report = writeEncryptedReport(outDir, `database-copy-${mode}-${id}`, payload, { kind: TASK, name: mode, commit: commitId(), runId: id, createdAt: payload.finishedAt })
  lines.push(['encrypted file: {bytes} bytes', { bytes: report.bytes }])
  return publish(mode, { ...out, lines })
}

if (isMain(import.meta.url)) runMain(main)
