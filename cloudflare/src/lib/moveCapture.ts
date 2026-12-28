// Change capture of the database move: every write of a captured table adds (table, row number) to _move_log in the same
// transaction, and a database that may not be written refuses with `database_moved`. Nothing in the Worker calls this yet.
//
// The move's tables are made here, not by a migration. They are created first and dropped last: a trigger whose tables are
// missing would fail every write.

import { CopyRefusal, MOVE_GEN_KEY_PREFIX, planSchema, quoteIdent, ridColumnFor, type MasterRow } from './dbCopyCore'
import { stmt, type SqlDriver, type StmtResult } from './sql/driver'
import { SqlError } from './sql/errors'

export const MOVE_ROUTE_TABLE = '_move_route'
export const MOVE_LOG_TABLE = '_move_log'
/** Which row holds each unique key of a replaced table. */
const MOVE_KEY_TABLE = '_move_key'
/** Tables whose writes may be missing from the log. */
export const MOVE_GAP_TABLE = '_move_gap'
const MOVE_KEY_INDEX = '_move_key_k'

export type MovePhase = 'live' | 'holding' | 'left' | 'returning' | 'follower' | 'ready'

/** Not copied between the databases, so neither logged nor refused. */
export const NOT_CAPTURED: readonly string[] = ['quota_usage']

/**
 * Tables the code writes with INSERT OR REPLACE. The row it replaces goes without its delete trigger (recursive_triggers is
 * off), so the triggers keep each unique key's row number in _move_key and log the old number from there. A before-insert
 * trigger would also write when the insert is ignored, D1 counts trigger writes in meta.changes, and the lock claims read
 * that. The two import tables are here because db.staging is the main database when there is no IMPORT_DB.
 */
export const REPLACE_TABLES: readonly string[] = [
  'settings', 'system_flags', 'product_conflict_marks', 'import_job_image_matches', 'import_job_image_renames',
  'import_job_rows', 'import_job_source_rows',
]

/** A unique key as its columns. */
export type ReplaceKey = string[]

export interface CaptureTrigger { name: string; table: string; sql: string }

/** A database serves one request at a time, so a group is one table by default and never more than three. */
const MAX_TABLES_PER_GROUP = 3

export interface GroupOptions {
  tablesPerGroup?: number
  /** Time between groups, for the shop's own requests. */
  pauseMs?: number
}

function tablesPerGroupOf({ tablesPerGroup = 1 }: GroupOptions): number {
  if (!Number.isInteger(tablesPerGroup) || tablesPerGroup < 1 || tablesPerGroup > MAX_TABLES_PER_GROUP) throw new CopyRefusal('move_group_size')
  return tablesPerGroup
}

async function inGroups(driver: SqlDriver, groups: string[][], pauseMs = 0): Promise<void> {
  for (const [i, group] of groups.entries()) {
    if (i && pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs))
    await driver.atomic(group.map((sql) => stmt(sql)))
  }
}

const PHASES = "'live','holding','left','returning','follower','ready'"

const CREATE_TABLES = [
  `CREATE TABLE IF NOT EXISTS ${MOVE_ROUTE_TABLE}(
  id INTEGER PRIMARY KEY CHECK(id=1),
  phase TEXT NOT NULL CHECK(phase IN (${PHASES})),
  gen INTEGER NOT NULL,
  hold_until REAL,
  apply_pass INTEGER NOT NULL DEFAULT 0 CHECK(apply_pass IN (0,1)),
  position INTEGER NOT NULL DEFAULT 0,
  clean_upto INTEGER NOT NULL DEFAULT 0,
  pruned_upto INTEGER NOT NULL DEFAULT 0,
  unmapped TEXT NOT NULL DEFAULT '',
  captured INTEGER NOT NULL DEFAULT 0,
  CHECK(phase<>'holding' OR hold_until IS NOT NULL))`,
  // No AUTOINCREMENT: it made every writing statement scan sqlite_sequence. A plain key is "newest + 1", so numbers stay
  // strictly rising as long as the newest entry is never deleted, which _move_keep_log refuses.
  // `at` tells two histories apart: a database set back writes the same numbers, tables and rows again.
  `CREATE TABLE IF NOT EXISTS ${MOVE_LOG_TABLE}(seq INTEGER PRIMARY KEY, tbl TEXT NOT NULL, rid INTEGER NOT NULL, at REAL NOT NULL DEFAULT (unixepoch('now','subsec')))`,
  `CREATE TABLE IF NOT EXISTS ${MOVE_KEY_TABLE}(tbl TEXT NOT NULL, keyno INTEGER NOT NULL, rid INTEGER NOT NULL, k TEXT, PRIMARY KEY(tbl,keyno,rid))`,
  `CREATE INDEX IF NOT EXISTS ${MOVE_KEY_INDEX} ON ${MOVE_KEY_TABLE}(tbl,keyno,k)`,
  `CREATE TABLE IF NOT EXISTS ${MOVE_GAP_TABLE}(tbl TEXT PRIMARY KEY)`,
]

const MOVE_TABLES = [MOVE_ROUTE_TABLE, MOVE_LOG_TABLE, MOVE_KEY_TABLE, MOVE_GAP_TABLE]
const dropTables = [...MOVE_TABLES].reverse().map((table) => `DROP TABLE IF EXISTS ${table}`)

/** Triggers on the move's own tables: not part of any table's capture, and they go with their table. */
const GUARDS: readonly CaptureTrigger[] = [
  {
    name: '_move_keep_route', table: MOVE_ROUTE_TABLE,
    sql: `CREATE TRIGGER "_move_keep_route" BEFORE DELETE ON ${MOVE_ROUTE_TABLE} BEGIN SELECT RAISE(ABORT,'move_route_kept'); END`,
  },
  {
    name: '_move_keep_log', table: MOVE_LOG_TABLE,
    sql: `CREATE TRIGGER "_move_keep_log" BEFORE DELETE ON ${MOVE_LOG_TABLE} WHEN OLD.seq=(SELECT max(seq) FROM ${MOVE_LOG_TABLE}) BEGIN SELECT RAISE(ABORT,'move_log_newest'); END`,
  },
]
const isGuard = (name: string): boolean => GUARDS.some((guard) => guard.name === name)

const WRITABLE = `phase IN ('live','ready') OR (phase='holding' AND hold_until<=unixepoch('now','subsec'))`

/** Also the gate in front of a shop trigger's own condition (moveTriggers.ts). */
export const NOT_APPLYING = `COALESCE((SELECT apply_pass FROM ${MOVE_ROUTE_TABLE} WHERE id=1),0)=0`

// The log line also refuses, so the route row is read once per line. It logs nothing without that row, which
// _move_keep_route therefore protects.
const logRow = (table: string, rid: string, when?: string): string =>
  `  INSERT INTO ${MOVE_LOG_TABLE}(tbl,rid) SELECT '${table}', CASE WHEN ${WRITABLE} THEN ${rid} ELSE RAISE(ABORT,'database_moved') END FROM ${MOVE_ROUTE_TABLE} WHERE id=1 AND apply_pass=0${when ? ` AND ${when}` : ''};`

/** A key's value as one text; NULL when any part is NULL, which conflicts with nothing. */
function keyText(row: '' | 'NEW.' | 'OLD.', key: ReplaceKey): string {
  const columns = key.map((column) => `${row}${quoteIdent(column)}`)
  return `CASE WHEN ${columns.map((column) => `${column} IS NULL`).join(' OR ')} THEN NULL ELSE ${columns.map((column) => `quote(${column})`).join("||','||")} END`
}

/**
 * The _move_key upkeep of one key. It runs under apply_pass too; only the log line does not. A row that takes over a key
 * logs the number that held it. An update that keeps key and row number writes nothing.
 */
function keyLines(table: string, rid: string, key: ReplaceKey, keyno: number, event: 'insert' | 'update' | 'delete'): string[] {
  const own = `tbl='${table}' AND keyno=${keyno}`
  const forget = (match: string) => `  DELETE FROM ${MOVE_KEY_TABLE} WHERE ${own} AND ${match};`
  if (event === 'delete') return [forget(`rid=OLD.${rid}`)]
  const next = keyText('NEW.', key)
  const moved = event === 'update' ? `(NEW.${rid}<>OLD.${rid} OR (${next}) IS NOT (${keyText('OLD.', key)}))` : '1'
  return [
    ...(event === 'insert' ? [`  INSERT INTO ${MOVE_LOG_TABLE}(tbl,rid) SELECT '${table}', rid FROM ${MOVE_KEY_TABLE} WHERE ${own} AND k=(${next}) AND rid<>NEW.${rid} AND ${NOT_APPLYING};`] : []),
    ...(event === 'update' ? [forget(`rid=OLD.${rid} AND ${moved}`)] : []),
    forget(`rid=NEW.${rid} AND ${moved}`),
    forget(`k=(${next}) AND ${moved}`),
    `  INSERT INTO ${MOVE_KEY_TABLE}(tbl,keyno,rid,k) SELECT '${table}', ${keyno}, NEW.${rid}, ${next} WHERE ${moved};`,
  ]
}

/** The triggers of one table, LF only. `replaceKeys` (a replaced table only) adds the key upkeep. */
export function triggerSql(table: string, rid: string, replaceKeys?: ReplaceKey[]): CaptureTrigger[] {
  const on = quoteIdent(table)
  const trigger = (letter: string, when: string, lines: string[]): CaptureTrigger => {
    const name = `_move_${letter}_${table}`
    return { name, table, sql: [`CREATE TRIGGER ${quoteIdent(name)} ${when} ON ${on} BEGIN`, ...lines, 'END'].join('\n') }
  }
  const keys = (event: 'insert' | 'update' | 'delete') => (replaceKeys ?? []).flatMap((key, keyno) => keyLines(table, rid, key, keyno, event))
  return [
    trigger('i', 'AFTER INSERT', [logRow(table, `NEW.${rid}`), ...keys('insert')]),
    trigger('u', 'AFTER UPDATE', [logRow(table, `OLD.${rid}`), logRow(table, `NEW.${rid}`, `NEW.${rid}<>OLD.${rid}`), ...keys('update')]),
    trigger('d', 'AFTER DELETE', [logRow(table, `OLD.${rid}`), ...keys('delete')]),
  ]
}

/** Fills _move_key from the rows a replaced table holds; runs in the transaction that creates its triggers. */
function keySeed(table: string, rid: string, replaceKeys: ReplaceKey[]): string[] {
  return [
    `DELETE FROM ${MOVE_KEY_TABLE} WHERE tbl='${table}'`,
    ...replaceKeys.map((key, keyno) => `INSERT INTO ${MOVE_KEY_TABLE}(tbl,keyno,rid,k) SELECT '${table}', ${keyno}, ${rid}, ${keyText('', key)} FROM ${quoteIdent(table)}`),
  ]
}

async function rowsOf<R>(driver: SqlDriver, sql: string): Promise<R[]> {
  const [result] = await driver.independent([stmt(sql)])
  if (result instanceof SqlError) throw result
  return result.rows as R[]
}

const masterRows = (driver: SqlDriver) => rowsOf<MasterRow>(driver, 'SELECT type, name, tbl_name, sql FROM sqlite_master')

const read = async (driver: SqlDriver, sqls: string[]): Promise<StmtResult[]> => (sqls.length ? driver.atomic(sqls.map((sql) => stmt(sql)), { readOnly: true }) : [])

async function replaceKeysOf(driver: SqlDriver, table: string): Promise<ReplaceKey[]> {
  const indexes = (await rowsOf<{ name: string; unique: number; partial: number }>(driver, `PRAGMA index_list(${quoteIdent(table)})`)).filter((index) => Number(index.unique) === 1)
  const keys: ReplaceKey[] = []
  for (const index of indexes.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    // A condition means two rows may share the key: _move_key would forget one and miss its replacement.
    if (Number(index.partial) !== 0) throw new CopyRefusal('replace_key_unsupported', table)
    const columns = (await rowsOf<{ seqno: number; cid: number; name: string | null; coll: string; key: number }>(driver, `PRAGMA index_xinfo(${quoteIdent(index.name)})`))
      .filter((column) => Number(column.key) === 1)
    // Another collation or an expression would make _move_key miss a conflict.
    if (columns.some((column) => column.name === null || column.coll !== 'BINARY')) throw new CopyRefusal('replace_key_unsupported', table)
    keys.push(columns.sort((a, b) => Number(a.seqno) - Number(b.seqno)).map((column) => column.name as string))
  }
  return keys
}

interface TableCapture { table: string; rid: string; keys?: ReplaceKey[]; triggers: CaptureTrigger[]; seed: string[] }

/** What the database should have, for the tables it has now, in table order. */
async function expectedCapture(driver: SqlDriver, master: MasterRow[], unmapped: readonly string[]): Promise<TableCapture[]> {
  const tables = planSchema(master).tables.filter((table) => !table.virtual && !NOT_CAPTURED.includes(table.name)).map((table) => table.name)
  const infos = await read(driver, tables.map((table) => `PRAGMA table_info(${quoteIdent(table)})`))
  const capture: TableCapture[] = []
  for (const [i, table] of tables.entries()) {
    const rid = ridColumnFor(infos[i].rows.map((column) => String(column.name)))
    const keys = REPLACE_TABLES.includes(table) && !unmapped.includes(table) ? await replaceKeysOf(driver, table) : undefined
    capture.push({ table, rid, keys, triggers: triggerSql(table, rid, keys), seed: keys ? keySeed(table, rid, keys) : [] })
  }
  return capture
}

const moveTriggers = (master: MasterRow[]) => new Map(master.filter((row) => row.type === 'trigger' && row.name.startsWith('_move_')).map((row) => [row.name, row]))

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size))
  return chunks
}

const tableNames = (master: MasterRow[]) => new Set(master.filter((row) => row.type === 'table').map((row) => row.name))

/** The route row, if capture has begun; `unmapped` as a list. */
async function routeRow(driver: SqlDriver, tables: Set<string>): Promise<{ gen: number; unmapped: string[] } | undefined> {
  if (!tables.has(MOVE_ROUTE_TABLE)) return undefined
  const [row] = await rowsOf<{ gen: number; unmapped: string }>(driver, `SELECT gen, unmapped FROM ${MOVE_ROUTE_TABLE} WHERE id=1`)
  return row && { gen: Number(row.gen), unmapped: row.unmapped ? row.unmapped.split(',') : [] }
}

/** The replaced tables to leave without a key map, sorted; refused for a table that is not replaced. */
function keyMapChoice(tables: readonly string[]): string[] {
  const other = tables.find((table) => !REPLACE_TABLES.includes(table))
  if (other !== undefined) throw new CopyRefusal('move_table_not_replaced', other)
  return [...new Set(tables)].sort()
}

/** Whether _move_key holds exactly one entry, with the row's own key text, for every row of a replaced table. */
async function keyMapMatches(driver: SqlDriver, { table, rid, keys }: TableCapture): Promise<boolean> {
  for (const [keyno, key] of (keys ?? []).entries()) {
    const own = `m.tbl='${table}' AND m.keyno=${keyno}`
    const [counts] = await rowsOf<{ held: number; entries: number; stray: number }>(driver, `SELECT (SELECT count(*) FROM ${quoteIdent(table)}) AS held,
  (SELECT count(*) FROM ${MOVE_KEY_TABLE} m WHERE ${own}) AS entries,
  (SELECT count(*) FROM ${MOVE_KEY_TABLE} m WHERE ${own} AND NOT EXISTS(SELECT 1 FROM ${quoteIdent(table)} WHERE ${quoteIdent(table)}.${rid}=m.rid AND (${keyText('', key)}) IS m.k)) AS stray`)
    if (Number(counts.held) !== Number(counts.entries) || Number(counts.stray) !== 0) return false
  }
  return true
}

/**
 * Creates the route row (kept when there is one) and the log, then the missing or different triggers, a group of tables per
 * transaction. Calling it again finishes an install that was cut off.
 *
 * With a route row already there, a table that lacked capture may have been written without being logged. Those tables are
 * stored in _move_gap before any repair and returned; captureComplete says no until clearCaptureGap has named each.
 *
 * `withoutKeyMap` names replaced tables whose replaced rows need not be logged, because nothing writes them in this
 * database. It is kept in the route row; a later run uses that and refuses another choice.
 *
 * While capture is there, only its own `gen` is taken. A `gen` starts one log here: once that log is removed, the same
 * `gen` is refused, because the new log starts at 1 again and a follower of the old one would skip changes. The mark stays
 * in system_flags after removal. It is this database's own: the copy leaves it out, and its negative row number is one D1
 * never gives a new row.
 */
export async function installCapture(driver: SqlDriver, options: GroupOptions & { phase: MovePhase; gen: number; withoutKeyMap?: readonly string[] }): Promise<{ gapTables: string[] }> {
  const tablesPerGroup = tablesPerGroupOf(options)
  const master = await masterRows(driver)
  const present = moveTriggers(master)
  const tables = tableNames(master)
  const route = await routeRow(driver, tables)
  const begun = route !== undefined
  if (route && route.gen !== options.gen) throw new CopyRefusal('move_gen_differs')
  const unmapped = keyMapChoice(options.withoutKeyMap ?? route?.unmapped ?? [])
  if (route && unmapped.join() !== route.unmapped.join()) throw new CopyRefusal('move_key_map_choice_differs')
  const genMark = `${MOVE_GEN_KEY_PREFIX}${options.gen}`
  if (!begun) {
    const [marked] = await driver.atomic([stmt('SELECT 1 AS used FROM system_flags WHERE key=?', [genMark])], { readOnly: true })
    if (marked.rows.length) throw new CopyRefusal('move_gen_used')
  }
  // Without its log or its gap list, what any table's writes left behind is unknown.
  const lost = begun && ![MOVE_LOG_TABLE, MOVE_GAP_TABLE].every((table) => tables.has(table))
  const wanted: TableCapture[] = []
  const expected = await expectedCapture(driver, master, unmapped)
  for (const one of expected) {
    let triggers = lost ? one.triggers : one.triggers.filter((trigger) => present.get(trigger.name)?.sql !== trigger.sql)
    if (begun && !triggers.length && one.keys && !(tables.has(MOVE_KEY_TABLE) && await keyMapMatches(driver, one))) triggers = one.triggers
    if (triggers.length) wanted.push({ ...one, triggers })
  }
  await driver.atomic([
    ...CREATE_TABLES.map((sql) => stmt(sql)),
    ...GUARDS.filter((guard) => present.get(guard.name)?.sql !== guard.sql)
      .flatMap((guard) => [...(present.has(guard.name) ? [stmt(`DROP TRIGGER ${quoteIdent(guard.name)}`)] : []), stmt(guard.sql)]),
    ...(begun ? [] : [stmt('INSERT INTO system_flags(rowid, key, value) SELECT min(coalesce(min(rowid), 0) - 1, -1), ?, ? FROM system_flags', [genMark, '1'])]),
    stmt(`INSERT INTO ${MOVE_ROUTE_TABLE}(id, phase, gen, unmapped) SELECT 1, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM ${MOVE_ROUTE_TABLE} WHERE id=1)`, [options.phase, options.gen, unmapped.join()]),
    // How many capture triggers there must be; the cheap check at every apply compares it (CAPTURE_COUNT_SQL).
    stmt('UPDATE _move_route SET captured=? WHERE id=1', [expected.reduce((n, one) => n + one.triggers.length, GUARDS.length)]),
    ...(begun ? wanted.map((one) => stmt(`INSERT OR IGNORE INTO ${MOVE_GAP_TABLE}(tbl) VALUES(?)`, [one.table])) : []),
  ])
  await inGroups(driver, chunk(wanted, tablesPerGroup).map((group) => group.flatMap(({ triggers, seed }) => [
    ...triggers.flatMap((one) => [...(present.has(one.name) ? [`DROP TRIGGER ${quoteIdent(one.name)}`] : []), one.sql]),
    ...seed,
  ])), options.pauseMs)
  return { gapTables: await gapTablesOf(driver) }
}

const gapTablesOf = async (driver: SqlDriver): Promise<string[]> => (await rowsOf<{ tbl: string }>(driver, `SELECT tbl FROM ${MOVE_GAP_TABLE} ORDER BY tbl`)).map((row) => row.tbl)

/** For the caller that has copied a gap table again. */
export async function clearCaptureGap(driver: SqlDriver, table: string): Promise<void> {
  await driver.atomic([stmt(`DELETE FROM ${MOVE_GAP_TABLE} WHERE tbl=?`, [table])])
}

/** Phases that do not end by themselves: an expired hold writes again, so `holding` is not among them. */
const STAYS_SHUT: readonly MovePhase[] = ['left', 'returning', 'follower']

/**
 * Drops the triggers and then the move's tables. Only a `live` database may be opened like this; any other phase has to be
 * named in `confirmPhase`. Each batch fails if the phase has changed since it was read.
 *
 * A database that has left, is coming back or is held is opened only when the caller has read the other side's route row
 * and it takes no saves: two databases must never both take them.
 *
 * A confirmed removal opens the database at once: its first transaction sets the phase to `live`. The tables then go a
 * group at a time (a table's three triggers together); a removal cut off after that is finished without a confirmation.
 *
 * Refused while a shop trigger holds the gate: it reads _move_route, so every write of its table would fail without it.
 */
export async function removeCapture(driver: SqlDriver, options: GroupOptions & { confirmPhase?: MovePhase; otherRoute?: { phase: MovePhase } | null } = {}): Promise<void> {
  const tablesPerGroup = tablesPerGroupOf(options)
  const master = await masterRows(driver)
  const present = moveTriggers(master)
  const tables = tableNames(master)
  if (!present.size && !MOVE_TABLES.some((table) => tables.has(table))) return
  const gated = master.find((row) => row.type === 'trigger' && !row.name.startsWith('_move_') && row.sql?.includes(NOT_APPLYING))
  if (gated) throw new CopyRefusal('move_gates_left', gated.tbl_name)
  const phase = tables.has(MOVE_ROUTE_TABLE) ? (await rowsOf<{ phase: MovePhase }>(driver, `SELECT phase FROM ${MOVE_ROUTE_TABLE} WHERE id=1`))[0]?.phase : undefined
  if (!phase || (phase !== 'live' && phase !== options.confirmPhase)) throw new CopyRefusal('move_remove_needs_confirm')
  if (['left', 'returning', 'holding'].includes(phase) && !STAYS_SHUT.includes(options.otherRoute?.phase as MovePhase)) throw new CopyRefusal('move_remove_needs_other_side')
  const phaseIs = (expected: MovePhase) => `SELECT CASE WHEN EXISTS(SELECT 1 FROM ${MOVE_ROUTE_TABLE} WHERE id=1 AND phase='${expected}') THEN 1 ELSE json_extract('[1]','$[move_phase_changed]') END`
  // The table name is written out: the daily-totals write scan reads an interpolated one as a write to any table.
  if (phase !== 'live') await driver.atomic([stmt(phaseIs(phase)), stmt("UPDATE _move_route SET phase='live', hold_until=NULL, apply_pass=0 WHERE id=1")])
  const stillLive = phaseIs('live')
  const byTable = new Map<string, string[]>()
  for (const { name, tbl_name } of present.values()) {
    if (!isGuard(name)) byTable.set(tbl_name, [...(byTable.get(tbl_name) ?? []), `DROP TRIGGER IF EXISTS ${quoteIdent(name)}`])
  }
  const groups = chunk([...byTable.keys()].sort(), tablesPerGroup).map((group) => group.flatMap((table) => byTable.get(table) as string[]))
  const last = groups.pop() ?? []
  await inGroups(driver, [...groups, [...last, ...dropTables]].map((group) => [stillLive, ...group]), options.pauseMs)
}

/**
 * The cheap form of captureComplete, for every apply: how many capture triggers there must be and how many there are. A
 * trigger whose text was changed is only seen by captureComplete.
 */
export const CAPTURE_COUNT_SQL = `SELECT captured, (SELECT count(*) FROM sqlite_master WHERE type='trigger' AND substr(name,1,6)='_move_') AS present FROM ${MOVE_ROUTE_TABLE} WHERE id=1`

/** `problems` names what is wrong, as `kind:object`. */
export interface CaptureStatus { complete: boolean; problems: string[] }

/**
 * Complete means: the route row, the move's tables, the key index, every trigger with the text this code writes, a key map
 * that matches its tables, and no uncleared gap.
 */
export async function captureComplete(driver: SqlDriver): Promise<CaptureStatus> {
  const master = await masterRows(driver)
  const tables = tableNames(master)
  const status = (problems: string[]): CaptureStatus => ({ complete: !problems.length, problems })
  const missing = MOVE_TABLES.filter((table) => !tables.has(table))
  if (missing.length) return status(missing.map((table) => `missing_table:${table}`))
  const problems: string[] = []
  const route = await routeRow(driver, tables)
  if (!route) problems.push('no_route_row')
  if (!master.some((row) => row.type === 'index' && row.name === MOVE_KEY_INDEX && row.tbl_name === MOVE_KEY_TABLE)) problems.push(`missing_index:${MOVE_KEY_INDEX}`)
  const present = moveTriggers(master)
  for (const guard of GUARDS) if (present.get(guard.name)?.sql !== guard.sql) problems.push(`guard:${guard.name}`)
  for (const one of await expectedCapture(driver, master, route?.unmapped ?? [])) {
    if (!one.triggers.every((trigger) => present.get(trigger.name)?.sql === trigger.sql)) problems.push(`trigger:${one.table}`)
    else if (!(await keyMapMatches(driver, one))) problems.push(`key_map:${one.table}`)
  }
  return status([...problems, ...(await gapTablesOf(driver)).map((table) => `gap:${table}`)])
}
