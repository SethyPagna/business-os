#!/usr/bin/env node
// admin-way-back job of .github/workflows/ops.yml: puts the fingerprint of a one-time link (made by admin-way-back.mjs on
// the owner's computer) into production D1 as a password reset link of one administrator. The Worker's own
// POST /password-reset/complete then accepts the link; the token itself never reaches GitHub or this runner.
//
//   GITHUB_EVENT_PATH  the run's event payload. fingerprint, admin_id and two_step are read from it, never from a step env
//   OPS_APPLY          'true' or 'false' (the workflow's boolean apply input); false is a dry run
//   OPS_OUT_DIR        where admin-way-back-<dry-run|apply>-<run>.enc.json goes
//   CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID  (wrangler reads them)
//
// With apply, ONE `wrangler d1 execute --remote --command` sends ONE batch, which D1 runs as one transaction. It inserts
// the link only if the account is still the same active administrator the run read, no database move is running and the
// fingerprint is new; otherwise it aborts and nothing changes.
//
// Public log: the number of administrators, PASS/FAIL, problem codes. Never an id, a name, an e-mail or the fingerprint.

import fs from 'node:fs'
import {
  CLOUDFLARE_DIR, OpsError, cloudflareErrorCodes, commitId, errorRecord, isMain,
  requireEnv, runId, runMain, runWrangler, say, summary, truncate, writeEncryptedReport,
} from './ops-common.mjs'
import { DATABASE, interpretD1Output, wranglerArgs } from './ops-d1-export.mjs'
import { parseApplyFlag } from './ops-settings-upsert.mjs'
import { guardSql } from './ops-sql-guard.mjs'

export { DATABASE }

export const TASK = 'admin-way-back'
export const ACTOR = 'ops:admin-way-back'
export const PURPOSE = 'password_reset_link'
export const TARGET = 'ops'
export const LINK_TTL_MS = 60 * 60 * 1000
// The job runs on Windows, where one command line holds at most 32767 characters.
export const MAX_BATCH_CHARS = 24000

// The insert of lib/verification.ts issuePasswordResetLink (held to it by the test).
export const LINK_COLUMNS = 'user_id, purpose, code_hash, target, max_attempts, expires_at, requester_ip, created_at'
const AUDIT_COLUMNS = 'user_id, user_name, action, entity, entity_id, details, table_name, record_id, old_value, new_value, device_name, device_tz'
const MOVE_RUNNING = "SELECT 1 FROM system_flags WHERE key = 'maintenance' AND CASE WHEN json_valid(value) THEN json_extract(value, '$.mode') END = 'database-move'"

// ---------------------------------------------------------------- input

export function readInputs(eventPath) {
  if (typeof eventPath !== 'string' || !eventPath) throw new OpsError('input-missing', 'No event payload path.')
  let event
  try {
    event = JSON.parse(fs.readFileSync(eventPath, 'utf8'))
  } catch {
    throw new OpsError('input-missing', 'The event payload is unreadable.')
  }
  const inputs = event && typeof event === 'object' && event.inputs && typeof event.inputs === 'object' ? event.inputs : {}
  return { fingerprint: inputs.fingerprint ?? '', adminId: inputs.admin_id ?? '', twoStep: inputs.two_step ?? 'keep' }
}

export function parseInputs(raw) {
  const { fingerprint, adminId, twoStep } = raw || {}
  if (typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint)) {
    throw new OpsError('fingerprint-invalid', 'The fingerprint is not 64 characters of 0-9 and a-f.')
  }
  if (typeof adminId !== 'string' || !/^([1-9][0-9]{0,14})?$/.test(adminId)) throw new OpsError('admin-id-invalid', 'admin_id is not an id.')
  if (twoStep !== 'keep' && twoStep !== 'turn-off') throw new OpsError('two-step-invalid', 'two_step is not keep or turn-off.')
  return { fingerprint, adminId: adminId === '' ? null : Number(adminId), turnOffTwoStep: twoStep === 'turn-off' }
}

// ---------------------------------------------------------------- reads

function canonicalRead(sql) {
  if (guardSql(sql).sql !== sql) throw new OpsError('read-sql-not-canonical', 'A read is not in the guard canonical form.')
  return sql
}

export const ACCOUNTS_SQL = 'SELECT u.id, u.username, u.role_id, u.permissions, r.code AS role_code, r.permissions AS role_permissions FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.is_active = 1 AND u.deleted_at IS NULL ORDER BY u.id'
export const stateSql = (fingerprint) => `SELECT EXISTS (${MOVE_RUNNING}) AS moving, EXISTS (SELECT 1 FROM verification_codes WHERE code_hash = '${fingerprint}') AS used`
const linkSql = (fingerprint) => `SELECT user_id, purpose, target, max_attempts, expires_at, created_at, consumed_at FROM verification_codes WHERE code_hash = '${fingerprint}'`
const twoStepSql = (id) => `SELECT otp_enabled, otp_secret IS NULL AND otp_pending_secret IS NULL AS cleared, (SELECT COUNT(*) FROM user_sessions WHERE user_id = ${id} AND revoked_at IS NULL) AS sessions FROM users WHERE id = ${id}`

function jsonObject(text) {
  try {
    const value = JSON.parse(text || '{}')
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

// The rule of cloudflare/src/lib/permissions.ts isAdminControlUser: own grants over role grants.
export function isAdministrator(row) {
  if (String(row.role_code || '').trim().toLowerCase() === 'admin') return true
  return { ...jsonObject(row.role_permissions), ...jsonObject(row.permissions) }.all === true
}

function wranglerRecord(r) {
  return { exitCode: r.code, timedOut: r.timedOut, stdout: truncate(r.stdout, 20000), stderr: truncate(r.stderr, 20000) }
}

async function read(d1, sql) {
  const r = await d1(canonicalRead(sql))
  if (r.code !== 0 || r.timedOut) {
    return { ok: false, problems: [r.timedOut ? 'd1-read-timed-out' : 'd1-read-exit-nonzero'], rows: [], errorCodes: cloudflareErrorCodes(`${r.stdout}\n${r.stderr}`), wrangler: wranglerRecord(r) }
  }
  const v = interpretD1Output(r.stdout, { minRows: 0, maxRows: null, expectZero: null })
  return { ok: v.ok, problems: v.problems, rows: v.rows, errorCodes: v.errorCodes || [], wrangler: v.ok ? null : wranglerRecord(r) }
}

// ---------------------------------------------------------------- batch

// lib/rateLimit.ts sqliteUtcTimestamp: the format of expires_at and created_at.
export const timestamp = (milliseconds) => new Date(milliseconds).toISOString().replace('T', ' ').replace('Z', '')

function literal(value) {
  if (value === null || value === undefined) return 'NULL'
  if (Number.isSafeInteger(value)) return String(value)
  if (typeof value !== 'string') throw new OpsError('account-row-malformed', 'A stored value is not text, a whole number or null.')
  return `'${value.replace(/'/g, "''")}'`
}

// account: the administrator's row exactly as read; the insert matches nothing if any of it changed since.
export function buildBatch({ account, fingerprint, turnOffTwoStep, context, now }) {
  if (!/^[0-9a-f]{64}$/.test(fingerprint) || !Number.isSafeInteger(account.id) || account.id <= 0) {
    throw new OpsError('batch-input-invalid', 'The fingerprint or the account id is not in its expected shape.')
  }
  if (!/^(\d{1,20}|local)$/.test(String(context.runId)) || !/^([0-9a-f]{7,40}|unknown)$/.test(String(context.commit))) {
    throw new OpsError('context-invalid', 'The run id or commit is not in its expected shape.')
  }
  const id = account.id
  const hash = literal(fingerprint)
  const ofThisAccount = `user_id = ${id} AND purpose = '${PURPOSE}'`
  const details = literal(JSON.stringify({
    action: 'admin_way_back_link', two_step: turnOffTwoStep ? 'turned-off' : 'kept', source: 'ops', task: TASK, run_id: context.runId, commit: context.commit,
  }))
  const statements = [
    `INSERT INTO verification_codes (${LINK_COLUMNS}) SELECT ${id}, '${PURPOSE}', ${hash}, '${TARGET}', 1, '${timestamp(now + LINK_TTL_MS)}', NULL, '${timestamp(now)}' FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = ${id} AND u.is_active = 1 AND u.deleted_at IS NULL AND u.role_id IS ${literal(account.role_id)} AND u.permissions IS ${literal(account.permissions)} AND r.code IS ${literal(account.role_code)} AND r.permissions IS ${literal(account.role_permissions)} AND NOT EXISTS (SELECT 1 FROM verification_codes WHERE code_hash = ${hash}) AND NOT EXISTS (${MOVE_RUNNING})`,
    "SELECT CASE WHEN changes() = 1 THEN 1 ELSE json_extract('[1]', '$[admin_way_back_refused]') END",
    `UPDATE verification_codes SET consumed_at = CURRENT_TIMESTAMP WHERE ${ofThisAccount} AND consumed_at IS NULL AND id < (SELECT id FROM verification_codes WHERE ${ofThisAccount} AND code_hash = ${hash})`,
    `INSERT INTO audit_logs (${AUDIT_COLUMNS}) VALUES (NULL, '${ACTOR}', 'update', 'user', '${id}', ${details}, 'user', '${id}', NULL, ${details}, NULL, NULL)`,
  ]
  // POST /otp/recover (routes/auth.ts) and the revokeUserSessions it calls.
  if (turnOffTwoStep) {
    statements.push(
      `UPDATE users SET otp_enabled = 0, otp_secret = NULL, otp_pending_secret = NULL, otp_pending_created_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ${id}`,
      `UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = ${id} AND revoked_at IS NULL`,
    )
  }
  return { sql: statements.map((statement) => `${statement};`).join('\n'), statements }
}

// ------------------------------------------------------------------ run

export function reportName({ apply, context }) {
  return `${TASK}-${apply === true ? 'apply' : 'dry-run'}-${context.runId}`
}

export function reportMeta({ apply, context, createdAt }) {
  return { kind: TASK, name: apply === true ? 'apply' : 'dry-run', commit: context.commit, runId: context.runId, createdAt }
}

// The whole job, with D1 behind d1(sql) -> { code, stdout, stderr, timedOut } (runWrangler in production, a SQLite-backed
// fake in the tests). Returns { ok, report, lines }: report for the encrypted file, lines for the public log.
export async function runTask({ apply, rawInputs, d1, context, now = Date.now }) {
  const lines = []
  const problems = []
  const errorCodes = []
  const report = {
    kind: TASK, database: DATABASE, apply: apply === true, commit: context.commit, runId: context.runId,
    inputs: null, administrators: null, chosen: null, plannedSql: null, write: null, readBack: null, problems,
  }
  const finish = () => {
    const codes = [...new Set(problems)]
    for (const problem of codes) lines.push(['problem: {code}', { code: new OpsError(problem) }])
    for (const code of [...new Set(errorCodes)].slice(0, 5)) lines.push(['cloudflare error code: {code}', { code }])
    report.problems = codes
    return { ok: codes.length === 0, report, lines }
  }
  const failedRead = (v) => {
    problems.push(...v.problems)
    errorCodes.push(...v.errorCodes)
    report.failedRead = v.wrangler
    lines.push(['state read: {result}', { result: 'FAIL' }])
    return finish()
  }
  lines.push(['apply: {apply}', { apply: apply === true }])
  // "Re-run" sends the old fingerprint again: a link that was used and cleaned away since would open the account once more.
  if (context.attempt > 1) {
    problems.push('rerun-refused-start-a-new-run')
    return finish()
  }

  let inputs
  try {
    inputs = parseInputs(rawInputs)
  } catch (err) {
    if (!(err instanceof OpsError)) throw err
    problems.push(err instanceof OpsError ? err.code : 'internal-error')
    report.inputError = errorRecord(err)
    lines.push(['inputs: {result}', { result: 'FAIL' }])
    return finish()
  }
  report.inputs = inputs
  lines.push(['inputs: {result}', { result: 'PASS' }])

  const accounts = await read(d1, ACCOUNTS_SQL)
  if (!accounts.ok) {
    const v = accounts
    return failedRead(v)
  }
  const administrators = accounts.rows.filter((row) => isAdministrator(row))
  // For the owner only (the encrypted file), to fill in admin_id when there is more than one.
  report.administrators = administrators.map((row) => ({ id: row.id, username: row.username }))
  lines.push(['active administrators found: {count}', { count: administrators.length }])
  if (!administrators.length) {
    problems.push('no-active-administrator')
    return finish()
  }
  const chosen = inputs.adminId === null
    ? (administrators.length === 1 ? administrators[0] : null)
    : administrators.find((row) => row.id === inputs.adminId) || null
  if (!chosen) {
    if (inputs.adminId === null) problems.push('more-than-one-administrator')
    else problems.push('admin-id-not-an-administrator')
    return finish()
  }
  report.chosen = { id: chosen.id, username: chosen.username }
  lines.push(['administrator chosen: {result}', { result: 'PASS' }])

  const state = await read(d1, stateSql(inputs.fingerprint))
  if (!state.ok || state.rows.length !== 1) {
    const v = state.ok ? { ...state, problems: ['state-row-malformed'] } : state
    return failedRead(v)
  }
  if (state.rows[0].moving) problems.push('database-move-running')
  if (state.rows[0].used) problems.push('fingerprint-already-used')
  if (problems.length) return finish()
  lines.push(['no database move and a new fingerprint: {result}', { result: 'PASS' }])

  const at = now()
  const build = buildBatch({ account: chosen, fingerprint: inputs.fingerprint, turnOffTwoStep: inputs.turnOffTwoStep, context, now: at })
  report.plannedSql = build.sql
  if (build.sql.length > MAX_BATCH_CHARS) {
    problems.push('batch-too-long')
    return finish()
  }
  if (inputs.turnOffTwoStep) lines.push(['two-step sign-in: to be turned off and the account signed out everywhere'])
  else lines.push(['two-step sign-in: stays as it is'])
  if (apply !== true) {
    lines.push(['write: {result} (dry run)', { result: 'SKIPPED' }])
    return finish()
  }

  const w = await d1(build.sql)
  const written = w.code === 0 && !w.timedOut
  if (!written) {
    if (w.timedOut) problems.push('write-wrangler-timed-out')
    else problems.push('write-wrangler-exit-nonzero')
    errorCodes.push(...cloudflareErrorCodes(`${w.stdout}\n${w.stderr}`))
  }
  report.write = written ? { ok: true } : { ok: false, wrangler: wranglerRecord(w) }
  lines.push(['write: {result}', { result: written ? 'PASS' : 'FAIL' }])

  // Read back whatever the write reported: a timeout can follow a commit.
  const link = await read(d1, linkSql(inputs.fingerprint))
  if (!link.ok) {
    const v = link
    return failedRead(v)
  }
  const row = link.rows.length === 1 ? link.rows[0] : null
  const inPlace = !!row && row.user_id === chosen.id && row.purpose === PURPOSE && row.target === TARGET && row.max_attempts === 1
    && row.expires_at === timestamp(at + LINK_TTL_MS) && row.created_at === timestamp(at) && row.consumed_at === null
  report.readBack = { link: link.rows }
  if (written && !inPlace) problems.push('readback-link-mismatch')
  if (inputs.turnOffTwoStep && written) {
    const two = await read(d1, twoStepSql(chosen.id))
    if (!two.ok) {
      const v = two
      return failedRead(v)
    }
    report.readBack.twoStep = two.rows
    const t = two.rows[0]
    if (!t || t.otp_enabled !== 0 || t.cleared !== 1 || t.sessions !== 0) problems.push('readback-two-step-mismatch')
  }
  lines.push(['link in place: {answer}', { answer: inPlace ? 'yes' : 'no' }])
  return finish()
}

function runD1(sql) {
  return runWrangler(wranglerArgs(sql), { cwd: CLOUDFLARE_DIR, timeoutMs: 5 * 60 * 1000 })
}

async function main() {
  const outDir = requireEnv('OPS_OUT_DIR')
  requireEnv('CLOUDFLARE_API_TOKEN')
  requireEnv('CLOUDFLARE_ACCOUNT_ID')
  const apply = parseApplyFlag(requireEnv('OPS_APPLY'))
  const context = { runId: runId(), commit: commitId(), attempt: Number(process.env.GITHUB_RUN_ATTEMPT || 1) }
  const startedAt = new Date().toISOString()
  let rawInputs
  try {
    rawInputs = readInputs(process.env.GITHUB_EVENT_PATH)
  } catch (err) {
    if (!(err instanceof OpsError)) throw err
    rawInputs = undefined
  }
  const result = await runTask({ apply, rawInputs, d1: runD1, context })
  const finishedAt = new Date().toISOString()
  const file = writeEncryptedReport(outDir, reportName({ apply, context }), { ...result.report, stage: 'final', ok: result.ok, startedAt, finishedAt }, reportMeta({ apply, context, createdAt: finishedAt }))
  result.lines.push(['encrypted file: {bytes} bytes', { bytes: file.bytes }])
  result.lines.push(['admin-way-back verdict: {verdict}', { verdict: result.ok ? 'PASS' : 'FAIL' }])
  for (const [template, values] of result.lines) {
    say(template, values)
    summary(template, values)
  }
  return result.ok ? 0 : 1
}

if (isMain(import.meta.url)) runMain(main)
