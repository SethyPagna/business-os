// Change capture of the database move: every write of a captured table adds (table, row number) to _move_log in the same
// transaction, and a database that may not be written refuses with `database_moved`. Nothing in the Worker calls this yet.
//
// The move's tables are made here, not by a migration. They are created first and dropped last: a trigger whose tables are
// missing would fail every write.

import { CopyRefusal, planSchema, quoteIdent, ridColumnFor, type MasterRow } from './dbCopyCore'
import { stmt, type SqlDriver, type StmtResult } from './sql/driver'
import { SqlError } from './sql/errors'

export const MOVE_ROUTE_TABLE = '_move_route'
export const MOVE_LOG_TABLE = '_move_log'

export type MovePhase = 'live' | 'holding' | 'left' | 'returning' | 'follower' | 'ready'

/** Not copied between the databases, so neither logged nor refused. */
export const NOT_CAPTURED: readonly string[] = ['quota_usage']

/**
 * Tables the code writes with INSERT OR REPLACE. The row it replaces goes without its delete trigger (recursive_triggers is
 * off), so its number is logged before the insert. The two import tables are here because db.staging is the main database
 * when there is no IMPORT_DB.
 */
export const REPLACE_TABLES: readonly string[] = [
  'settings', 'system_flags', 'product_conflict_marks', 'import_job_image_matches', 'import_job_image_renames',
  'import_job_rows', 'import_job_source_rows',
]

/** A unique key as its columns and their collations; the row number itself is always one more key. */
export type ReplaceKey = Array<{ column: string; collation: string }>

export interface CaptureTrigger { name: string; table: string; sql: string }

const DEFAULT_TABLES_PER_GROUP = 20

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
  CHECK(phase<>'holding' OR hold_until IS NOT NULL))`,
  `CREATE TABLE IF NOT EXISTS ${MOVE_LOG_TABLE}(seq INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, rid INTEGER NOT NULL)`,
]

const dropTables = [`DROP TABLE IF EXISTS ${MOVE_LOG_TABLE}`, `DROP TABLE IF EXISTS ${MOVE_ROUTE_TABLE}`]

const REFUSE = `  SELECT RAISE(ABORT,'database_moved') WHERE EXISTS(SELECT 1 FROM ${MOVE_ROUTE_TABLE}
    WHERE id=1 AND apply_pass=0 AND (phase NOT IN ('live','ready','holding') OR (phase='holding' AND hold_until>unixepoch('now','subsec'))));`

// COALESCE: with no route row a write is logged rather than lost to the copy.
const NOT_APPLYING = `COALESCE((SELECT apply_pass FROM ${MOVE_ROUTE_TABLE} WHERE id=1),0)=0`

const logRow = (table: string, rid: string, when?: string): string =>
  `  INSERT INTO ${MOVE_LOG_TABLE}(tbl,rid) SELECT '${table}', ${rid} WHERE ${when ? `${when} AND ` : ''}${NOT_APPLYING};`

/** The triggers of one table, LF only. `replaceKeys` (a replaced table only) adds the before-insert trigger. */
export function triggerSql(table: string, rid: string, replaceKeys?: ReplaceKey[]): CaptureTrigger[] {
  const on = quoteIdent(table)
  const trigger = (letter: string, when: string, lines: string[]): CaptureTrigger => {
    const name = `_move_${letter}_${table}`
    return { name, table, sql: [`CREATE TRIGGER ${quoteIdent(name)} ${when} ON ${on} BEGIN`, REFUSE, ...lines, 'END'].join('\n') }
  }
  const triggers = [
    trigger('i', 'AFTER INSERT', [logRow(table, `NEW.${rid}`)]),
    trigger('u', 'AFTER UPDATE', [logRow(table, `OLD.${rid}`), logRow(table, `NEW.${rid}`, `NEW.${rid}<>OLD.${rid}`)]),
    trigger('d', 'AFTER DELETE', [logRow(table, `OLD.${rid}`)]),
  ]
  if (replaceKeys) {
    // One statement per key, so that each is an index seek.
    const replaced = (match: string) => `  INSERT INTO ${MOVE_LOG_TABLE}(tbl,rid) SELECT '${table}', ${rid} FROM ${on} WHERE ${match} AND ${NOT_APPLYING};`
    const lines = [replaced(`${rid}=NEW.${rid}`)]
    for (const key of replaceKeys) {
      lines.push(replaced(key.map(({ column, collation }) => `${quoteIdent(column)}=NEW.${quoteIdent(column)} COLLATE ${collation}`).join(' AND ')))
    }
    triggers.push(trigger('r', 'BEFORE INSERT', lines))
  }
  return triggers
}

async function rowsOf<R>(driver: SqlDriver, sql: string): Promise<R[]> {
  const [result] = await driver.independent([stmt(sql)])
  if (result instanceof SqlError) throw result
  return result.rows as R[]
}

const masterRows = (driver: SqlDriver) => rowsOf<MasterRow>(driver, 'SELECT type, name, tbl_name, sql FROM sqlite_master')

const read = async (driver: SqlDriver, sqls: string[]): Promise<StmtResult[]> => (sqls.length ? driver.atomic(sqls.map((sql) => stmt(sql)), { readOnly: true }) : [])

async function replaceKeysOf(driver: SqlDriver, table: string): Promise<ReplaceKey[]> {
  const indexes = (await rowsOf<{ name: string; unique: number }>(driver, `PRAGMA index_list(${quoteIdent(table)})`)).filter((index) => Number(index.unique) === 1)
  const keys: ReplaceKey[] = []
  for (const index of indexes.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const columns = (await rowsOf<{ seqno: number; cid: number; name: string | null; coll: string; key: number }>(driver, `PRAGMA index_xinfo(${quoteIdent(index.name)})`))
      .filter((column) => Number(column.key) === 1)
    if (columns.some((column) => column.name === null)) throw new CopyRefusal('replace_key_unsupported', table)
    keys.push(columns.sort((a, b) => Number(a.seqno) - Number(b.seqno)).map((column) => ({ column: column.name as string, collation: quoteIdent(column.coll) })))
  }
  return keys
}

/** Every trigger the database should have, for the tables it has now, in table order. */
async function expectedTriggers(driver: SqlDriver, master: MasterRow[]): Promise<CaptureTrigger[]> {
  const tables = planSchema(master).tables.filter((table) => !table.virtual && !NOT_CAPTURED.includes(table.name)).map((table) => table.name)
  const infos = await read(driver, tables.map((table) => `PRAGMA table_info(${quoteIdent(table)})`))
  const triggers: CaptureTrigger[] = []
  for (const [i, table] of tables.entries()) {
    const rid = ridColumnFor(infos[i].rows.map((column) => String(column.name)))
    triggers.push(...triggerSql(table, rid, REPLACE_TABLES.includes(table) ? await replaceKeysOf(driver, table) : undefined))
  }
  return triggers
}

const moveTriggers = (master: MasterRow[]) => new Map(master.filter((row) => row.type === 'trigger' && row.name.startsWith('_move_')).map((row) => [row.name, row]))

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size))
  return chunks
}

/**
 * Creates the route row (kept when there is one) and the log, then the missing or different triggers, a group of tables per
 * transaction. Calling it again finishes an install that was cut off.
 */
export async function installCapture(driver: SqlDriver, options: { phase: MovePhase; gen: number; tablesPerGroup?: number }): Promise<void> {
  const tablesPerGroup = options.tablesPerGroup ?? DEFAULT_TABLES_PER_GROUP
  await driver.atomic([
    ...CREATE_TABLES.map((sql) => stmt(sql)),
    stmt(`INSERT INTO ${MOVE_ROUTE_TABLE}(id, phase, gen) SELECT 1, ?, ? WHERE NOT EXISTS (SELECT 1 FROM ${MOVE_ROUTE_TABLE} WHERE id=1)`, [options.phase, options.gen]),
  ])
  const master = await masterRows(driver)
  const present = moveTriggers(master)
  const wanted = (await expectedTriggers(driver, master)).filter((one) => present.get(one.name)?.sql !== one.sql)
  const byTable = new Map<string, CaptureTrigger[]>()
  for (const one of wanted) byTable.set(one.table, [...(byTable.get(one.table) ?? []), one])
  for (const group of chunk([...byTable.values()], tablesPerGroup)) {
    await driver.atomic(group.flat().flatMap((one) => [
      ...(present.has(one.name) ? [stmt(`DROP TRIGGER ${quoteIdent(one.name)}`)] : []),
      stmt(one.sql),
    ]))
  }
}

/** Drops the triggers in groups, and the two tables in the same transaction as the last group. */
export async function removeCapture(driver: SqlDriver, options: { tablesPerGroup?: number } = {}): Promise<void> {
  const tablesPerGroup = options.tablesPerGroup ?? DEFAULT_TABLES_PER_GROUP
  const names = [...moveTriggers(await masterRows(driver)).keys()].sort()
  const drop = (name: string) => `DROP TRIGGER IF EXISTS ${quoteIdent(name)}`
  const groups = chunk(names, tablesPerGroup * 3)
  const last = groups.pop() ?? []
  for (const group of groups) await driver.atomic(group.map((name) => stmt(drop(name))))
  await driver.atomic([...last.map(drop), ...dropTables].map((sql) => stmt(sql)))
}

/** True when the route row, the log and every trigger of every captured table are there, with the text this code writes. */
export async function captureComplete(driver: SqlDriver): Promise<boolean> {
  const master = await masterRows(driver)
  const tables = new Set(master.filter((row) => row.type === 'table').map((row) => row.name))
  if (!tables.has(MOVE_ROUTE_TABLE) || !tables.has(MOVE_LOG_TABLE)) return false
  if (!(await rowsOf(driver, `SELECT 1 AS present FROM ${MOVE_ROUTE_TABLE} WHERE id=1`)).length) return false
  const present = moveTriggers(master)
  return (await expectedTriggers(driver, master)).every((one) => present.get(one.name)?.sql === one.sql)
}
