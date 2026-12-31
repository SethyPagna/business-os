#!/usr/bin/env node
// month-start job of .github/workflows/ops.yml: the starting figures of the month's guard of a shop on Turso, the one row
// system_flags `database_month` (cloudflare/src/lib/readBudget.ts monthAllowanceOf). It writes through the runner the other
// jobs use, so to D1 or to Turso as the config on main says.
//
//   GITHUB_EVENT_PATH  the run's event payload; month_from (YYYY-MM-DD, the UTC day the shop starts on Turso), month_read
//                      and month_written (rows already used in that month) are read from it
//   OPS_APPLY          'true' or 'false'; anything but 'true' is a dry run
//   OPS_OUT_DIR        where month-start-<run>.enc.json goes
//
// One batch: a compare-and-swap of the row, its audit row, and a guard that aborts when the swap matched nothing (as
// read-switch). Refused while writes are held. Then the row is read back. The day and the numbers are public.

import fs from 'node:fs'
import path from 'node:path'
import {
  CLOUDFLARE_DIR, OpsError, commitId, errorRecord, isMain, publicToken, requireEnv, runId, runMain, runWrangler, say, summary, writeEncryptedReport,
} from './ops-common.mjs'
import { interpretD1Output, wranglerArgs } from './ops-d1-export.mjs'
import { parseApplyFlag } from './ops-read-switch.mjs'
import libsql from './deploy-kit/libsql.cjs'

export const TASK = 'month-start'
export const ACTOR = 'ops:month-start'
const KEY = 'database_month'
const MARGIN_PERCENT = 15
// Rows read past the app each month that no counter in it can see.
const EACH_MONTH = { read: 25_000_000, written: 0 }
const DAY_MS = 86_400_000
const PLAN_TIER = path.join(CLOUDFLARE_DIR, 'src', 'lib', 'planTier.ts')

/** The smallest month either plan allows, read from the app's own source. */
export function planMonth(source = fs.readFileSync(PLAN_TIER, 'utf8')) {
  const least = (name) => {
    const found = [...source.matchAll(new RegExp(`^\\s*${name}: ([\\d_]+),`, 'gm'))].map((match) => Number(match[1].replaceAll('_', '')))
    if (!found.length) throw new OpsError('plan-month-unreadable', 'planTier.ts holds no month figure.')
    return Math.min(...found)
  }
  return { read: least('monthRowsRead'), written: least('monthRowsWritten') }
}

/** The three inputs, or the fixed word that refuses them. */
export function parseMonthInput({ month_from: from, month_read: read, month_written: written }, now, plan) {
  const at = Date.parse(`${from}T00:00:00Z`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== from) return { refused: new OpsError('bad-day') }
  // Monday of this week (UTC) to the Sunday of the next.
  const today = Math.floor(now / DAY_MS) * DAY_MS
  const monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY_MS
  if (at < monday || at >= monday + 14 * DAY_MS) return { refused: new OpsError('day-outside-weeks') }
  const number = (text) => (/^(0|[1-9]\d{0,14})$/.test(text) ? Number(text) : null)
  const [r, w] = [number(read), number(written)]
  if (r === null) return { refused: new OpsError('bad-month-read') }
  if (w === null) return { refused: new OpsError('bad-month-written') }
  if (r > plan.read) return { refused: new OpsError('month-read-above-plan') }
  if (w > plan.written) return { refused: new OpsError('month-written-above-plan') }
  return { from, read: r, written: w }
}

/** The new row; `kept` is what the stored one holds besides the start, and it wins over the job's own figures. */
export const monthValue = (start, kept = {}) => JSON.stringify({ marginPercent: MARGIN_PERCENT, start: { from: start.from, read: start.read, written: start.written }, eachMonth: EACH_MONTH, ...kept })

function keptOf(stored) {
  try {
    const row = JSON.parse(stored)
    if (!row || typeof row !== 'object' || Array.isArray(row)) return {}
    const { start, ...kept } = row
    return kept
  } catch { return {} }
}

/** One line with the names of the kept fields that differ from the job's own. */
function keptLine(kept) {
  const own = { marginPercent: MARGIN_PERCENT, eachMonth: EACH_MONTH }
  const names = Object.keys(kept).filter((name) => JSON.stringify(kept[name]) !== JSON.stringify(own[name])).slice(0, 8)
  if (!names.length) return null
  const values = Object.fromEntries(names.map((name, at) => [`n${at}`, publicToken(/^[A-Za-z]{1,20}$/.test(name) ? name : 'unknown')]))
  return [`kept from the row: ${names.map((_, at) => `{n${at}}`).join(', ')}`, values]
}

const sqlText = (value) => `'${String(value).replace(/'/g, "''")}'`
export const READ_SQL = `SELECT value FROM system_flags WHERE key = '${KEY}'`

export function buildBatch({ stored, value, context }) {
  const details = sqlText(JSON.stringify({ source: 'ops', task: TASK, run_id: context.runId, commit: context.commit }))
  const open = "NOT EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance')"
  return [
    `INSERT INTO system_flags (key, value, updated_at) SELECT '${KEY}', ${sqlText(value)}, CURRENT_TIMESTAMP WHERE ${open} ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP WHERE system_flags.value = ${stored === null ? 'NULL' : sqlText(stored)}`,
    `INSERT INTO audit_logs (user_id, user_name, action, entity, entity_id, details, table_name, record_id, old_value, new_value, device_name, device_tz) SELECT NULL, ${sqlText(ACTOR)}, 'database_month_set', '${KEY}', '${KEY}', ${details}, '${KEY}', '${KEY}', ${stored === null ? 'NULL' : sqlText(stored)}, ${sqlText(value)}, NULL, NULL WHERE changes() = 1`,
    "SELECT CASE WHEN changes() = 1 THEN 1 ELSE json_extract('[1]', '$[month_start_conflict]') END",
  ].map((statement) => `${statement};`).join('\n')
}

/** The day and numbers a stored row holds, for the public log; null when it holds none that can be read. */
function startOf(stored) {
  try {
    const { from, read, written } = JSON.parse(stored).start
    return /^\d{4}-\d{2}-\d{2}$/.test(from) && Number.isFinite(read) && Number.isFinite(written) ? { from, read, written } : null
  } catch { return null }
}

const day = (from) => publicToken(from)

/** d1(sql) -> { code, stdout, stderr, timedOut } (runWrangler in production). */
export async function runTask({ apply, inputs, d1, context, now = Date.now(), plan = planMonth(), backend }) {
  const lines = []
  if (backend === 'libsql') lines.push(['database: Turso (the config on main names it)'])
  else lines.push(['database: D1 (the config on main names it)'])
  lines.push(['apply: {apply}', { apply }])
  const report = { kind: TASK, apply, backend, inputs, stored: null, value: null, write: null }
  const end = (ok) => ({ ok, lines, report })
  const start = parseMonthInput(inputs, now, plan)
  if (start.refused) {
    lines.push(['refused: {code}', { code: start.refused }])
    return end(false)
  }
  const read = async () => {
    const r = await d1(READ_SQL)
    const v = r.code === 0 && !r.timedOut ? interpretD1Output(r.stdout, { minRows: 0, maxRows: 1, expectZero: null }) : null
    if (!v?.ok) throw new OpsError('month-read-failed', 'The row could not be read.')
    return v.rows[0]?.value ?? null
  }
  report.stored = await read()
  const kept = keptOf(report.stored)
  report.value = monthValue(start, kept)
  const old = startOf(report.stored)
  if (old) lines.push(['before: from {from}, read {read}, written {written}', { from: day(old.from), read: old.read, written: old.written }])
  else if (report.stored === null) lines.push(['before: no figures'])
  else lines.push(['before: figures that cannot be read'])
  lines.push(['asked: from {from}, read {read}, written {written}', { from: day(start.from), read: start.read, written: start.written }])
  const keeping = keptLine(kept)
  if (keeping) lines.push(keeping)
  if (report.stored === report.value) {
    lines.push(['nothing changed: these figures are already there'])
    return end(true)
  }
  if (!apply) {
    lines.push(['dry run: nothing was written'])
    return end(true)
  }
  const w = await d1(buildBatch({ stored: report.stored, value: report.value, context }))
  report.write = { exitCode: w.code, timedOut: w.timedOut }
  // Read back whatever the command said: it is never sent again.
  const after = await read()
  const written = after === report.value
  lines.push(['written and read back: {result}', { result: written ? 'PASS' : 'FAIL' }])
  return end(written)
}

export function readInputs(eventPath) {
  let event
  try { event = JSON.parse(fs.readFileSync(eventPath, 'utf8')) } catch { throw new OpsError('month-input-missing', 'The event payload is unreadable.') }
  const text = (name) => String(event?.inputs?.[name] ?? '').trim()
  return { month_from: text('month_from'), month_read: text('month_read'), month_written: text('month_written') }
}

async function main() {
  if (process.env.GITHUB_REF !== 'refs/heads/main') throw new OpsError('not-main', 'Runs only from refs/heads/main.')
  const outDir = requireEnv('OPS_OUT_DIR')
  requireEnv('CLOUDFLARE_API_TOKEN')
  requireEnv('CLOUDFLARE_ACCOUNT_ID')
  const apply = parseApplyFlag(requireEnv('OPS_APPLY'))
  const context = { runId: runId(), commit: commitId() }
  const startedAt = new Date().toISOString()
  let result
  try {
    const d1 = (sql) => runWrangler(wranglerArgs(sql), { cwd: CLOUDFLARE_DIR, timeoutMs: 5 * 60 * 1000 })
    result = await runTask({ apply, inputs: readInputs(process.env.GITHUB_EVENT_PATH), d1, context, backend: libsql.readBackend(CLOUDFLARE_DIR) })
  } catch (err) {
    result = { ok: false, lines: [['stopped: {code}', { code: err instanceof OpsError ? err : new OpsError('internal-error') }]], report: { stop: errorRecord(err) } }
  }
  const finishedAt = new Date().toISOString()
  const written = writeEncryptedReport(outDir, `${TASK}-${context.runId}`, { ...result.report, ok: result.ok, startedAt, finishedAt }, { kind: TASK, name: apply ? 'apply' : 'dry-run', commit: context.commit, runId: context.runId, createdAt: finishedAt })
  const lines = result.lines.concat([['encrypted file: {bytes} bytes', { bytes: written.bytes }], ['month-start verdict: {verdict}', { verdict: result.ok ? 'PASS' : 'FAIL' }]])
  for (const [template, values] of lines) {
    say(template, values)
    summary(template, values)
  }
  return result.ok ? 0 : 1
}

if (isMain(import.meta.url)) runMain(main)
