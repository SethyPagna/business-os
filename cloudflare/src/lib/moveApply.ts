// The follower of the database move: it reads again the rows the serving side's log names and writes them to the other
// database, in both directions. Nothing in the Worker calls this yet.
//
// One part, in this order: read the follower's position; read the log after it, then in ONE read batch of the source the
// log again, the rows it names, the counters and the newest log number; cut the part before the first row that batch did
// not read; write it in ONE follower transaction that begins by checking that the position is still the one read. That
// check is why an answer that was lost and a second runner cannot write a part twice. The log says which rows to read,
// never in which order to write them. While a tail is applied in parts the follower equals no moment of the source, and
// _move_tail lists its rows until the last part is in.

import { CopyRefusal, insertStmt, loadOrder, NOT_COPIED_ROWS, pageRows, pageSql, planSchema, quoteIdent, ridColumnFor, type MasterRow, type PageRow } from './dbCopyCore'
import { CAPTURE_COUNT_SQL, captureComplete, MOVE_GAP_TABLE, MOVE_LOG_TABLE, MOVE_ROUTE_TABLE, NOT_CAPTURED } from './moveCapture'
import { MOVE_STATE_TABLE, MOVE_TAIL_TABLE } from './moveState'
import { shopTriggers, textOnFollower } from './moveTriggers'
import { stmt, type SqlDriver, type Stmt } from './sql/driver'
import { SqlError } from './sql/errors'
import { createLibsqlLoader, type LibsqlConfig } from './sql/libsqlDriver'
import { STOCK_SCHEMA_EPOCH } from './stockTransaction'

/** A part is at most this many rows and about this many bytes of values. */
const PART_ROWS = 500
const PART_BYTES = 256 * 1024
/** A part that took longer halves the next one. Turso refuses a transaction at LIMIT_MS. */
const SLOW_MS = 1500
const LIMIT_MS = 5000
const LIST_ROWS = 2000
/** After this many written rows the whole capture check runs again. */
const CHECK_ROWS = 10_000

export interface ApplyOptions {
  /** No new part is begun after this time (Date.now()); one part is always tried. */
  untilMs: number
  /** The first filling: its tail is as long as the database, so it is not listed; the follower is not whole until it has it all. */
  first?: boolean
  /** The caller's own mark, stored on the follower in the transaction that stores the position. */
  seen?: string
  /**
   * 'whole' runs the whole capture check on the source: when a mover starts. 'count' counts the capture triggers even
   * when nothing is new: every few minutes. A call with rows to apply counts them always.
   */
  check?: 'whole' | 'count'
  /** For a Turso follower: the driver without foreign keys, used for tails in parts and the first filling only. */
  loader?: SqlDriver
}

export interface Stopped { code: string; table: string | null }
export interface Applied { position: number; newest: number; rows: number; whole: boolean; stopped?: Stopped }

export const createFollowerDriver = (config: LibsqlConfig): SqlDriver => createLibsqlLoader(config)

class Stop extends Error {
  constructor(readonly code: string, readonly table: string | null = null) { super(code) }
}

type Row = Record<string, unknown>
/** Table name to row numbers. */
type Wanted = Map<string, Set<string>>
interface Entry { seq: number; tbl: string; rid: string }

const read = async (driver: SqlDriver, stmts: Stmt[]): Promise<Row[][]> => (stmts.length ? (await driver.atomic(stmts, { readOnly: true })).map((result) => result.rows as Row[]) : [])

const int = (value: unknown): number => {
  const number = Number(value)
  if (!Number.isSafeInteger(number)) throw new Stop('number_malformed')
  return number
}

const keyOf = (tbl: string, rid: string): string => `${tbl}\u0000${rid}`
const copied = (table: string): boolean => !NOT_CAPTURED.includes(table) && !table.startsWith('_move_')

/** Adds a row number; says whether it was new. */
function want(wanted: Wanted, tbl: string, rid: string): boolean {
  const rids = wanted.get(tbl) ?? new Set<string>()
  const added = !rids.has(rid)
  wanted.set(tbl, rids.add(rid))
  return added
}

// ---- the schema: columns, unique keys, links ----

interface UniqueKey {
  exprs: string[]
  where: string | null
  columns: string[]
  /** How an old holder gives its value up; null when no column of the key may take another value. */
  park: { column: string; value: string } | null
}
interface ForeignKey { from: string[]; parent: string; to: string[] }
interface Table { name: string; rid: string; columns: string[]; keys: UniqueKey[]; links: ForeignKey[] }

const unquoted = (sql: string): string => sql.replace(/'(?:[^']|'')*'/g, ' ')
const word = (name: string) => new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`, 'i')

/** Where the bracket that opens at `open - 1` closes; `comma` gets each comma directly inside it. */
function closing(sql: string, open: number, comma?: (at: number) => void): number {
  let depth = 1
  let quote = ''
  for (let at = open; at < sql.length; at += 1) {
    const c = sql[at]
    if (quote) { if (c === quote) quote = '' } else if (c === "'" || c === '"') quote = c
    else if (c === '(') depth += 1
    else if (c === ')' && --depth === 0) return at
    else if (c === ',' && depth === 1) comma?.(at)
  }
  throw new Stop('schema_unreadable')
}

/** The parts of an index definition between its brackets, and its condition. */
function indexParts(sql: string): { exprs: string[]; where: string | null } {
  const open = sql.indexOf('(', sql.search(/\bON\b/i)) + 1
  const commas = [open - 1]
  const end = closing(sql, open, (at) => commas.push(at))
  const exprs = commas.map((from, i) => sql.slice(from + 1, commas[i + 1] ?? end).trim().replace(/\s+(?:ASC|DESC)$/i, ''))
  return { exprs, where: /^\s*WHERE\b([\s\S]*?);?\s*$/i.exec(sql.slice(end + 1))?.[1].trim() ?? null }
}

const checkTexts = (sql: string): string => unquoted([...sql.matchAll(/\bCHECK\s*\(/gi)].map((match) => {
  const open = (match.index ?? 0) + match[0].length
  return sql.slice(open, closing(sql, open))
}).join(' '))

/** A value nobody holds, in the first column of the key that may take one: NULL, else a mark made of the row's own number. */
function parkOf(exprs: string[], columns: string[], info: Row[], checks: string): UniqueKey['park'] {
  for (const column of columns) {
    const own = info.find((one) => one.name === column) as Row
    // coalesce() turns NULL into a value that another row can hold.
    if (!Number(own.notnull) && !new RegExp(`(?:coalesce|ifnull)\\s*\\([^)]*${column}`, 'i').test(exprs.join(' '))) return { column, value: 'NULL' }
    if (word(column).test(checks)) continue
    const type = String(own.type)
    if (/INT/i.test(type)) return { column, value: '-9000000000000000 - rowid' }
    if (type === '' || /CHAR|TEXT|CLOB/i.test(type)) return { column, value: "char(1) || 'parked ' || rowid" }
  }
  return null
}

/** Columns, unique keys and links of the named tables, read in two batches. */
export async function loadTables(driver: SqlDriver, master: MasterRow[], names: string[]): Promise<Table[]> {
  const pragmas = await read(driver, names.flatMap((name) => ['table_info', 'foreign_key_list', 'index_list'].map((pragma) => stmt(`PRAGMA ${pragma}(${quoteIdent(name)})`))))
  const unique = names.map((_, i) => pragmas[i * 3 + 2].filter((index) => Number(index.unique) === 1).map((index) => String(index.name)))
  const columnsOfIndexes = await read(driver, unique.flat().map((index) => stmt(`PRAGMA index_xinfo(${quoteIdent(index)})`)))
  let at = 0
  return names.map((name, i) => {
    const info = pragmas[i * 3]
    const columns = info.map((column) => String(column.name))
    const checks = checkTexts(master.find((row) => row.type === 'table' && row.name === name)?.sql ?? '')
    const keys = unique[i].map((index): UniqueKey => {
      const made = master.find((row) => row.type === 'index' && row.name === index)?.sql
      // An index SQLite made for a constraint has no text of its own.
      const own = columnsOfIndexes[at++].filter((column) => Number(column.key) === 1).sort((a, b) => Number(a.seqno) - Number(b.seqno))
      const parts = made ? indexParts(made) : { exprs: own.map((column) => `${quoteIdent(String(column.name))} COLLATE ${String(column.coll)}`), where: null }
      const used = columns.filter((column) => parts.exprs.some((expr) => word(column).test(unquoted(expr))))
      return { ...parts, columns: used, park: parkOf(parts.exprs, used, info, checks) }
    })
    const links = new Map<number, ForeignKey>()
    for (const row of [...pragmas[i * 3 + 1]].sort((a, b) => Number(a.seq) - Number(b.seq))) {
      const link = links.get(Number(row.id)) ?? { from: [], parent: String(row.table), to: [] }
      link.from.push(String(row.from))
      link.to.push(row.to === null ? 'rowid' : String(row.to))
      links.set(Number(row.id), link)
    }
    return { name, rid: ridColumnFor(columns), columns, keys, links: [...links.values()] }
  })
}

/** The follower's tables, loaded when first needed; the source must have the same columns. */
async function schemaOf(source: SqlDriver, target: SqlDriver) {
  const master = (await read(target, [stmt('SELECT type, name, tbl_name, sql FROM sqlite_master')]))[0] as unknown as MasterRow[]
  const tables = planSchema(master).tables.filter((table) => !table.virtual)
  const order = loadOrder(tables)
  const known = new Map<string, Table>()
  const load = async (names: string[]): Promise<Table[]> => {
    const missing = names.filter((name) => !known.has(name))
    for (const name of missing) if (!order.includes(name)) throw new Stop('table_missing', name)
    if (missing.length) {
      const theirs = await read(source, missing.map((name) => stmt(`PRAGMA table_info(${quoteIdent(name)})`)))
      ;(await loadTables(target, master, missing)).forEach((table, i) => {
        if (theirs[i].map((column) => String(column.name)).join() !== table.columns.join()) throw new Stop('schema_differs', table.name)
        known.set(table.name, table)
      })
    }
    return names.map((name) => known.get(name) as Table)
  }
  const linksTo = async (parent: string) => {
    const names = tables.filter((table) => new RegExp(`\\bREFERENCES\\s+["\`\\[]?${parent}\\b`, 'i').test(table.sql)).map((table) => table.name)
    return (await load(names)).flatMap((child) => child.links.filter((link) => link.parent === parent).map((link) => ({ child, link })))
  }
  return { order, load, linksTo }
}
type Schema = Awaited<ReturnType<typeof schemaOf>>

// ---- rows ----

/** The rows of a table by number, each value as the text the copy tool uses. */
function rowsStmt(table: Table, rids: Iterable<string>): Stmt {
  const name = quoteIdent(table.name)
  const values = pageSql(table.name, table.columns, table.rid, null, 1).split(` FROM ${name}`)[0]
  const copiedRows = NOT_COPIED_ROWS[table.name] ? ` AND (${NOT_COPIED_ROWS[table.name]})` : ''
  return stmt(`${values} FROM ${name} WHERE ${table.rid} IN (SELECT CAST(value AS INTEGER) FROM json_each(?))${copiedRows}`, [JSON.stringify([...rids])])
}

const byNumber = (rows: Row[], table: Table): Map<string, PageRow> => new Map(pageRows(rows, table.columns.length, table.name).map((row) => [row.rid, row]))

/** `WITH n(columns) AS (VALUES(...)) <sql>`: a statement about one row, its values as the copy tool would insert them. */
function withRow(table: Table, row: PageRow, sql: string, args: Stmt['args'] = []): Stmt {
  const insert = insertStmt(table.name, table.rid, table.columns, row)
  const names = [table.rid, ...table.columns.map(quoteIdent)].join(',')
  return { sql: `WITH n(${names}) AS (${insert.sql.slice(insert.sql.indexOf(' VALUES(') + 1)}) ${sql}`, args: [...insert.args, ...args] }
}

const quoted = (columns: string[]) => columns.map((column) => (column === 'rowid' ? column : quoteIdent(column)))

/**
 * Each of `ours` equals what `theirs` gives for the row in `n`. One equality each: D1 answers that from an index, and
 * `(a,b) IN (SELECT …)` reads the whole table for most of the unique keys.
 */
export const matching = (ours: string[], theirs: string[], condition = ''): string => ours.map((own, i) => `(${own}) = (SELECT ${theirs[i]} FROM n${condition})`).join(' AND ')

interface Change { row: PageRow; old: PageRow }
interface Writes { table: Table; inserts: PageRow[]; updates: Change[]; deletes: PageRow[] }

const differs = (table: Table, columns: string[], { row, old }: Change): boolean => columns.some((column) => {
  const i = table.columns.indexOf(column)
  return row.values[i] !== old.values[i]
})

/** What makes the follower's wanted rows equal the source's. */
function writesOf(table: Table, rids: Iterable<string>, theirs: Map<string, PageRow>, mine: Map<string, PageRow>): Writes {
  const writes: Writes = { table, inserts: [], updates: [], deletes: [] }
  for (const rid of rids) {
    const row = theirs.get(rid)
    const old = mine.get(rid)
    if (row && !old) writes.inserts.push(row)
    else if (!row && old) writes.deletes.push(old)
    else if (row && old && row.values.some((value, i) => value !== old.values[i])) writes.updates.push({ row, old })
  }
  return writes
}

// ---- what a part needs beside its own rows ----

interface Park { table: string; rid: string; column: string; statement: Stmt }

/**
 * The old holder of a unique value that a written row takes is parked: it gets a value nobody holds, until its own write
 * in this same transaction. A holder that is not in the part is added to `wanted`, and `added` says to read again. The
 * few keys with no column that may take another value are the keys of receipts, which never pass from row to row: if one
 * ever did, the transaction is refused.
 */
async function parkHolders(target: SqlDriver, writes: Writes[], wanted: Wanted): Promise<{ parks: Park[]; added: boolean }> {
  const takers = writes.flatMap((one) => one.table.keys.flatMap((key) => [
    ...one.inserts.map((row) => ({ table: one.table, key, row })),
    ...one.updates.filter((change) => key.where || differs(one.table, key.columns, change)).map(({ row }) => ({ table: one.table, key, row })),
  ]))
  const holders = await read(target, takers.map(({ table, key, row }) => {
    const condition = key.where ? ` WHERE ${key.where}` : ''
    const also = key.where ? ` AND (${key.where})` : ''
    return withRow(table, row, `SELECT CAST(${table.rid} AS TEXT) AS r FROM ${quoteIdent(table.name)} WHERE ${matching(key.exprs, key.exprs, condition)}${also} AND ${table.rid} <> ${row.rid}`)
  }))
  const parks: Park[] = []
  let added = false
  takers.forEach(({ table, key }, i) => {
    for (const holder of holders[i]) {
      const rid = String(holder.r)
      if (want(wanted, table.name, rid)) added = true
      else if (key.park) parks.push({ table: table.name, rid, column: key.park.column, statement: stmt(`UPDATE ${quoteIdent(table.name)} SET ${quoteIdent(key.park.column)} = ${key.park.value} WHERE ${table.rid} = ${rid}`) })
    }
  })
  return { parks, added }
}

/**
 * For a follower that checks links itself: the parents of what is written come along, and so do the children of what
 * goes, or its cascades would remove rows the source still has. `moment` is the newest log number the part was read at.
 */
async function linkedRows(source: SqlDriver, target: SqlDriver, schema: Schema, writes: Writes[], wanted: Wanted, moment: number): Promise<'whole' | 'grown' | 'read again'> {
  let added = false
  const take = (tbl: string, rows: Row[]) => { for (const row of rows) added = want(wanted, tbl, String(row.r)) || added }
  for (const { table, inserts, updates, deletes } of writes) {
    for (const link of table.links) {
      const written = [...inserts, ...updates.filter((change) => differs(table, link.from, change)).map(({ row }) => row)]
      if (!written.length) continue
      const [parent] = await schema.load([link.parent])
      const goingAway = writes.find((one) => one.table.name === parent.name)
      const going = JSON.stringify(goingAway ? [...goingAway.deletes, ...goingAway.updates.map(({ row }) => row)].map((row) => row.rid) : [])
      const match = matching(quoted(link.to), quoted(link.from))
      const set = link.from.map((column) => `${quoteIdent(column)} IS NOT NULL`).join(' AND ')
      const there = await read(target, written.map((row) => withRow(table, row,
        `SELECT (SELECT count(*) FROM n WHERE ${set}) AS asked, EXISTS(SELECT 1 FROM ${quoteIdent(parent.name)} WHERE ${match} AND ${parent.rid} NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))) AS found`, [going])))
      const missing = written.filter((_, i) => Number(there[i][0].asked) && !Number(there[i][0].found))
      if (!missing.length) continue
      const [[top], ...parents] = await read(source, [newestStmt, ...missing.map((row) => withRow(table, row, `SELECT CAST(${parent.rid} AS TEXT) AS r FROM ${quoteIdent(parent.name)} WHERE ${match}`))])
      for (const rows of parents) {
        // Nothing written since the moment: the source itself holds a row without its parent, and taking it along would
        // never end. Otherwise the parent has just gone, its row with it, and the part is read again.
        if (!rows.length) {
          if (int(top.seq) === moment) throw new Stop('link_broken', table.name)
          return 'read again'
        }
        take(parent.name, rows)
      }
    }
    if (!deletes.length && !updates.length) continue
    for (const { child, link } of await schema.linksTo(table.name)) {
      const leaving = [...deletes, ...updates.filter((change) => differs(table, link.to, change)).map(({ old }) => old)]
      const rows = await read(target, leaving.map((row) => withRow(table, row, `SELECT CAST(${child.rid} AS TEXT) AS r FROM ${quoteIdent(child.name)} WHERE ${matching(quoted(link.from), quoted(link.to))}`)))
      take(child.name, rows.flat())
    }
  }
  return added ? 'grown' : 'whole'
}

// ---- the statements of one part ----

/**
 * Only the columns that change, and the parked ones. Naming a column that another table's link points at makes SQLite
 * read that whole table, changed or not.
 */
function updateStmt(table: Table, { row, old }: Change, parks: Park[]): Stmt {
  const parked = new Set(parks.filter((park) => park.table === table.name && park.rid === row.rid).map((park) => park.column))
  const columns = table.columns.filter((column, i) => parked.has(column) || row.values[i] !== old.values[i]).map(quoteIdent).join(',')
  return withRow(table, row, `UPDATE ${quoteIdent(table.name)} SET (${columns}) = (SELECT ${columns} FROM n) WHERE ${table.rid} = ${row.rid}`)
}

// Row numbers no row has, negative like the marks, and exact as a JavaScript number.
const PERMIT_ROWS = [['-9007199254740001', 'stock_transaction_permit'], ['-9007199254740000', 'stock_schema_epoch']] as const
/** The stock permit for the applying transaction; the epoch too while the follower does not have it yet (the first filling). */
const permitIn = PERMIT_ROWS.map(([rowid, key]) => stmt(`INSERT INTO system_flags(rowid, key, value) SELECT ${rowid}, '${key}', '${STOCK_SCHEMA_EPOCH}' WHERE NOT EXISTS (SELECT 1 FROM system_flags WHERE key='${key}')`))
const permitOut = PERMIT_ROWS.map(([rowid]) => stmt(`DELETE FROM system_flags WHERE rowid = ${rowid}`))

/** Park, update, delete what is gone (children first), insert what is missing (parents first). Never OR REPLACE. */
function dataStmts(writes: Writes[], parks: Park[], order: string[]): Stmt[] {
  if (!writes.some(({ inserts, updates, deletes }) => inserts.length + updates.length + deletes.length)) return []
  const parentsFirst = [...writes].sort((a, b) => order.indexOf(a.table.name) - order.indexOf(b.table.name))
  const stmtsOf = (flags: boolean): Stmt[] => {
    const own = parentsFirst.filter(({ table }) => (table.name === 'system_flags') === flags)
    return [
      ...parks.filter((park) => (park.table === 'system_flags') === flags).map((park) => park.statement),
      ...own.flatMap(({ table, updates }) => updates.map((change) => updateStmt(table, change, parks))),
      ...[...own].reverse().flatMap(({ table, deletes }) => deletes.map((row) => stmt(`DELETE FROM ${quoteIdent(table.name)} WHERE ${table.rid} = ${row.rid}`))),
      ...own.flatMap(({ table, inserts }) => inserts.flatMap((row) => [
        // One of the follower's own rows that are not copied may sit on the number.
        ...(flags ? [stmt(`UPDATE system_flags SET rowid = (SELECT min(rowid) - 1 FROM system_flags) WHERE rowid = ${row.rid} AND NOT (${NOT_COPIED_ROWS.system_flags})`)] : []),
        insertStmt(table.name, table.rid, table.columns, row),
      ])),
    ]
  }
  // system_flags first: the stock epoch must be there before a stock row is written.
  return [...stmtsOf(true), ...permitIn, ...stmtsOf(false), ...permitOut]
}

/** The counters that differ. An insert raises the follower's to the row's number, which a renumbered row puts past the source's. */
function counterStmts(order: string[], source: Row[], target: Row[], writes: Writes[]): Stmt[] {
  const counters = (rows: Row[]) => new Map(rows.filter((row) => order.includes(String(row.name)) && copied(String(row.name))).map((row) => [String(row.name), String(row.seq)]))
  const theirs = counters(source)
  const mine = counters(target)
  const inserted = new Set(writes.filter((one) => one.inserts.length).map((one) => one.table.name))
  const out: Stmt[] = []
  for (const [name, seq] of theirs) {
    if (mine.get(name) === seq && !inserted.has(name)) continue
    if (!/^\d{1,19}$/.test(seq)) throw new Stop('number_malformed', name)
    out.push(stmt(`UPDATE sqlite_sequence SET seq = ${seq} WHERE name = ?`, [name]))
    out.push(stmt(`INSERT INTO sqlite_sequence(name, seq) SELECT ?, ${seq} WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ?)`, [name, name]))
  }
  for (const name of new Set([...mine.keys(), ...inserted])) if (!theirs.has(name)) out.push(stmt('DELETE FROM sqlite_sequence WHERE name = ?', [name]))
  return out
}

const COUNTERS = 'SELECT name, CAST(seq AS TEXT) AS seq FROM sqlite_sequence'

// ---- the follower's own state ----

interface Follower {
  phase: string
  gen: number
  position: number
  state: Map<string, string>
  /** A tail is listed: the follower equals no moment of the source. */
  listed: boolean
}

/** The schema is asked only after a read failed: which of the move's tables is not there. */
async function missingTable(target: SqlDriver, error: unknown): Promise<never> {
  if (!(error instanceof SqlError)) throw error
  const [found] = await read(target, [stmt(`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('${MOVE_ROUTE_TABLE}','${MOVE_STATE_TABLE}','${MOVE_TAIL_TABLE}')`)])
  const names = new Set(found.map((row) => String(row.name)))
  if (!names.has(MOVE_ROUTE_TABLE)) throw new Stop('target_no_capture')
  if (names.size < 3) throw new Stop('target_not_prepared')
  throw error
}

async function followerOf(target: SqlDriver): Promise<Follower> {
  const [[route], state, [tail]] = await read(target, [
    stmt(`SELECT phase, gen, position FROM ${MOVE_ROUTE_TABLE} WHERE id=1`),
    stmt(`SELECT key, value FROM ${MOVE_STATE_TABLE}`),
    stmt(`SELECT EXISTS(SELECT 1 FROM ${MOVE_TAIL_TABLE}) AS listed`),
  ]).catch((error: unknown) => missingTable(target, error))
  if (!route) throw new Stop('target_no_capture')
  const values = new Map(state.map((row) => [String(row.key), String(row.value)]))
  return { phase: String(route.phase), gen: int(route.gen), position: int(route.position), state: values, listed: Number(tail.listed) === 1 || values.has('listed') }
}

/** Only a side that takes no saves, with its triggers gated, is written. */
function mustFollow(follower: Follower): void {
  if (follower.phase !== 'follower' && follower.phase !== 'left') throw new Stop('target_takes_saves')
  if (follower.state.get('gated') !== '1') throw new Stop('target_not_gated')
}

/** A new follower is not whole before its first filling is done. */
const hasFilled = (follower: Follower): boolean => follower.phase !== 'follower' || follower.state.has('filledAt')

/** The first statement of every follower transaction: it fails unless the follower is still as it was read. */
const stillFollower = (gen: number, position: number): Stmt => stmt(
  `SELECT CASE WHEN EXISTS(SELECT 1 FROM ${MOVE_ROUTE_TABLE} WHERE id=1 AND phase IN ('follower','left') AND gen=${gen} AND position=${position}) AND EXISTS(SELECT 1 FROM ${MOVE_STATE_TABLE} WHERE key='gated' AND value='1') THEN 1 ELSE json_extract('[1]','$[move_follower_changed]') END`,
)

const setState = (key: string, value: string): Stmt => stmt(`INSERT INTO ${MOVE_STATE_TABLE}(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [key, value])
const dropState = (key: string): Stmt => stmt(`DELETE FROM ${MOVE_STATE_TABLE} WHERE key=?`, [key])
const filled = (): Stmt => setState('filledAt', String(Date.now()))
const closeTail = (): Stmt[] => [stmt(`DELETE FROM ${MOVE_TAIL_TABLE}`), dropState('listed'), dropState('part')]

/** Adds to the list of the unfinished rows; `_move_state.listed` is the last log number it covers. */
const listTail = (entries: Entry[], upTo: number): Stmt[] => [
  stmt(`INSERT OR IGNORE INTO ${MOVE_TAIL_TABLE}(tbl,rid) SELECT json_extract(value,'$[0]'), CAST(json_extract(value,'$[1]') AS INTEGER) FROM json_each(?)`,
    [JSON.stringify(entries.filter((entry) => copied(entry.tbl)).map((entry) => [entry.tbl, entry.rid]))]),
  setState('listed', String(entries.length ? entries[entries.length - 1].seq : upTo)),
]

// ---- reading the source ----

const newestStmt = stmt(`SELECT coalesce(max(seq),0) AS seq FROM ${MOVE_LOG_TABLE}`)
const logStmt = (after: number, limit: number): Stmt => stmt(`SELECT seq, tbl, CAST(rid AS TEXT) AS rid FROM ${MOVE_LOG_TABLE} WHERE seq > ${after} ORDER BY seq LIMIT ${limit}`)
const entriesOf = (rows: Row[]): Entry[] => rows.map((row) => ({ seq: int(row.seq), tbl: String(row.tbl), rid: String(row.rid) }))

/** The rows the next part is to hold: those of the first `size` different entries. */
async function nextRows(source: SqlDriver, position: number, size: number): Promise<Wanted> {
  const wanted: Wanted = new Map()
  let count = 0
  for (const { tbl, rid } of entriesOf((await read(source, [logStmt(position, Math.min(size * 4, LIST_ROWS))]))[0])) {
    if (!wanted.get(tbl)?.has(rid) && ++count > size) break
    want(wanted, tbl, rid)
  }
  return wanted
}

/** Reads `more` in one moment with what says whether the log can still be followed; stops, by name, when it cannot. */
async function readFollowed(source: SqlDriver, follower: Follower, count: boolean, more: Stmt[]): Promise<{ newest: number; rows: Row[][] }> {
  const { gen, position } = follower
  const [[route], gaps, [top], [atPosition], triggers, ...rows] = await read(source, [
    stmt(`SELECT gen, pruned_upto FROM ${MOVE_ROUTE_TABLE} WHERE id=1`),
    stmt(`SELECT tbl FROM ${MOVE_GAP_TABLE} ORDER BY tbl LIMIT 1`),
    newestStmt,
    stmt(`SELECT tbl, CAST(rid AS TEXT) AS rid FROM ${MOVE_LOG_TABLE} WHERE seq = ${position}`),
    stmt(count ? CAPTURE_COUNT_SQL : 'SELECT 0 AS captured, 0 AS present'),
    ...more,
  ])
  const newest = int(top.seq)
  if (!route) throw new Stop('source_no_capture')
  if (int(triggers[0]?.present ?? -1) !== int(triggers[0]?.captured ?? -2)) throw new Stop('capture_incomplete')
  if (gaps[0]) throw new Stop('capture_gap', String(gaps[0].tbl))
  if (int(route.gen) !== gen) throw new Stop('gen_differs')
  if (newest < position) throw new Stop('source_went_back')
  const pruned = int(route.pruned_upto)
  if (pruned > position) throw new Stop('source_pruned')
  // The entry at the follower's position never changes, unless the log was started or set back and has grown past it.
  const anchor = JSON.parse(follower.state.get('anchor') ?? 'null')
  if (anchor?.gen === gen && anchor.position === position && (atPosition || pruned < position)
    && (atPosition?.tbl !== anchor.tbl || String(atPosition?.rid) !== anchor.rid)) throw new Stop('source_log_changed')
  return { newest, rows }
}

/** Everything a part is made of, in one moment of the source. */
async function readMoment(source: SqlDriver, follower: Follower, tables: Table[], wanted: Wanted, size: number, listFrom: number | null) {
  const { newest, rows: [log, later, counters, ...rows] } = await readFollowed(source, follower, true, [
    logStmt(follower.position, Math.min(size * 4, LIST_ROWS)),
    logStmt(listFrom ?? 0, listFrom === null ? 0 : LIST_ROWS + 1),
    stmt(COUNTERS),
    ...tables.map((table) => rowsStmt(table, wanted.get(table.name) as Set<string>)),
  ])
  return { newest, log: entriesOf(log), later: entriesOf(later), counters, rows: new Map(tables.map((table, i) => [table.name, byNumber(rows[i], table)])) }
}

/** The part ends before the first entry whose row was not read, and before PART_BYTES. */
function cutPart(log: Entry[], rows: Map<string, Map<string, PageRow>>, wanted: Wanted) {
  const part: Entry[] = []
  const different = new Set<string>()
  const encoder = new TextEncoder()
  let bytes = 0
  for (const entry of log) {
    if (!wanted.get(entry.tbl)?.has(entry.rid)) break
    const key = keyOf(entry.tbl, entry.rid)
    if (!different.has(key)) {
      const own = rows.get(entry.tbl)?.get(entry.rid)?.values.reduce((n, value) => n + encoder.encode(value).length, 0) ?? 0
      if (different.size && bytes + own > PART_BYTES) return { part, rows: different.size, tooBig: true }
      bytes += own
      different.add(key)
    }
    part.push(entry)
  }
  return { part, rows: different.size, tooBig: false }
}

// ---- applying ----

async function wholeCheck(source: SqlDriver): Promise<void> {
  const { complete, problems } = await captureComplete(source)
  if (!complete) throw new Stop('capture_incomplete', problems[0].split(':')[1] ?? null)
}

/** Fixed codes only: what a database says can hold a value of a row. */
function codeOf(error: SqlError): string {
  if (error.guardCode === 'move_follower_changed') return 'follower_changed'
  if (error.code === 'outcome_unknown' || error.code === 'network') return 'answer_lost'
  if (error.code === 'busy' || error.code === 'overloaded') return 'follower_busy'
  if (error.code === 'quota_blocked') return 'quota_blocked'
  return 'apply_failed'
}

async function run(source: SqlDriver, target: SqlDriver, options: ApplyOptions, result: Applied): Promise<void> {
  if (options.check === 'whole') await wholeCheck(source)
  let follower = await followerOf(target)
  mustFollow(follower)
  result.position = follower.position
  result.newest = (await readFollowed(source, follower, options.check === 'count', [])).newest
  // Nothing new and nothing unfinished: one question to each side, and no schema is read.
  if (result.newest === follower.position && !follower.listed && hasFilled(follower) && (!options.first || follower.state.has('filledAt'))) {
    result.whole = true
    return
  }
  const schema = await schemaOf(source, target)
  // The size of a part is kept on the follower: a size Turso refused must not be tried again by the next call.
  const kept = JSON.parse(follower.state.get('part') ?? 'null')
  let size = int(kept?.rows ?? PART_ROWS)
  let ceiling = int(kept?.ceiling ?? PART_ROWS)
  let unchecked = 0
  let wanted: Wanted | null = null

  for (let parts = 0; !parts || Date.now() < options.untilMs;) {
    const { gen, position } = follower
    result.position = position
    mustFollow(follower)
    const firstFill = options.first === true && !follower.state.has('filledAt')
    const unlisted = firstFill && !follower.listed
    const listFrom = unlisted ? null : Math.max(position, int(follower.state.get('listed') ?? 0))

    // Read one moment. `wanted` grows until the part holds everything its writes depend on.
    wanted ??= await nextRows(source, position, size)
    const tables = await schema.load([...wanted.keys()].filter(copied))
    const moment = await readMoment(source, follower, tables, wanted, size, listFrom)
    result.newest = moment.newest
    const cut = cutPart(moment.log, moment.rows, wanted)
    if (cut.tooBig && cut.rows < size) {
      size = cut.rows
      wanted = null
      continue
    }
    const end = cut.part.length ? cut.part[cut.part.length - 1].seq : position
    const last = end === moment.newest
    // A tail too long to list together with its part is listed first, on its own.
    if (!last && moment.later.length > LIST_ROWS) {
      await target.atomic([stillFollower(gen, position), ...listTail(moment.later.slice(0, LIST_ROWS), position)])
      follower = await followerOf(target)
      wanted = null
      continue
    }

    // A Turso follower keeps its own link check while the tail fits in one part.
    const writer = options.loader && (!last || follower.listed || firstFill) ? options.loader : target
    const enforced = writer !== options.loader
    const [counters, ...mine] = await read(target, [stmt(COUNTERS), ...tables.map((table) => rowsStmt(table, (wanted as Wanted).get(table.name) as Set<string>))])
    const writes = tables.map((table, i) => writesOf(table, (wanted as Wanted).get(table.name) as Set<string>, moment.rows.get(table.name) as Map<string, PageRow>, byNumber(mine[i], table)))
    const { parks, added } = await parkHolders(target, writes, wanted)
    if (added) continue
    if (enforced) {
      const links = await linkedRows(source, target, schema, writes, wanted, moment.newest)
      if (links === 'read again') wanted = null
      if (links !== 'whole') continue
    }

    // Write it in one transaction. A follower written without its link check is whole only after a check over all of it.
    const checkLinks = last && !enforced && (follower.listed || firstFill)
    const tail = !last ? (unlisted ? [] : listTail(moment.later, listFrom as number))
      : checkLinks ? (unlisted ? [setState('listed', String(end))] : [])
        : [...closeTail(), ...(firstFill ? [filled()] : [])]
    const lastEntry = cut.part[cut.part.length - 1]
    if (end !== position || (last && (follower.listed || firstFill))) {
      const started = Date.now()
      try {
        await writer.atomic([
          stillFollower(gen, position),
          ...(enforced ? [stmt('PRAGMA defer_foreign_keys=ON')] : []),
          stmt('UPDATE _move_route SET apply_pass=1 WHERE id=1'),
          ...dataStmts(writes, parks, schema.order),
          ...counterStmts(schema.order, moment.counters, counters, writes),
          ...tail,
          stmt(`UPDATE _move_route SET position=${end}, apply_pass=0 WHERE id=1`),
          ...(lastEntry ? [setState('anchor', JSON.stringify({ gen, position: end, tbl: lastEntry.tbl, rid: lastEntry.rid }))] : []),
          ...(options.seen !== undefined ? [setState('seen', options.seen)] : []),
        ])
      } catch (error) {
        if (!(error instanceof SqlError)) throw error
        // The answer may be all that was lost: the follower's position decides.
        const lost = codeOf(error) === 'answer_lost'
        if (!(lost && end !== position && (await followerOf(target)).position === end)) {
          if (!(lost && Date.now() - started >= LIMIT_MS * 0.9)) throw new Stop(codeOf(error))
          // Refused for its time: the same rows again, in half.
          if (cut.rows <= 1) throw new Stop('row_too_slow', lastEntry?.tbl ?? null)
          ceiling = cut.rows - 1
          size = cut.rows >> 1
          await target.atomic([setState('part', JSON.stringify({ rows: size, ceiling }))])
          follower = await followerOf(target)
          wanted = null
          continue
        }
      }
      const next = Date.now() - started > SLOW_MS ? Math.max(1, cut.rows >> 1) : Math.min(PART_ROWS, ceiling, size * 2)
      if (next !== size && !last) await target.atomic([setState('part', JSON.stringify({ rows: next, ceiling }))])
      size = next
      const changed = writes.reduce((n, one) => n + one.inserts.length + one.updates.length + one.deletes.length, 0)
      result.rows += changed
      unchecked += changed
      parts += 1
    }
    result.position = end

    if (checkLinks) {
      const [[broken]] = await read(writer, [stmt('SELECT "table" AS name FROM pragma_foreign_key_check LIMIT 1')])
      if (broken) throw new Stop('link_broken', String(broken.name))
      await target.atomic([stillFollower(gen, end), ...closeTail(), ...(firstFill ? [filled()] : [])])
    }
    if (unchecked > CHECK_ROWS) { await wholeCheck(source); unchecked = 0 }
    if (last) {
      result.whole = firstFill || hasFilled(follower)
      return
    }
    follower = await followerOf(target)
    wanted = null
  }
}

/**
 * Brings the follower towards the source and says where it stands. A named reason in `stopped` wrote nothing further; no
 * answer and no error here carries a value of a row.
 */
export async function applyChanges(source: SqlDriver, target: SqlDriver, options: ApplyOptions): Promise<Applied> {
  const result: Applied = { position: 0, newest: 0, rows: 0, whole: false }
  try {
    await run(source, target, options, result)
  } catch (error) {
    if (error instanceof Stop || error instanceof CopyRefusal) result.stopped = { code: error.code, table: error.table }
    else if (error instanceof SqlError) result.stopped = { code: codeOf(error), table: null }
    else throw error
  }
  return result
}

// ---- is it whole, may it be opened ----

/** Whether the follower is whole, and if not, which rows are unfinished. */
export async function unfinishedRows(target: SqlDriver): Promise<{ whole: boolean; rows: Array<{ tbl: string; rid: string }> }> {
  const follower = await followerOf(target)
  const [rows] = await read(target, [stmt(`SELECT tbl, CAST(rid AS TEXT) AS rid FROM ${MOVE_TAIL_TABLE} ORDER BY tbl, rid`)])
  return { whole: !follower.listed && hasFilled(follower), rows: rows.map((row) => ({ tbl: String(row.tbl), rid: String(row.rid) })) }
}

/** Why this side may not be opened yet; empty when it may. `triggers` is how many shop triggers it must have. */
export async function openingProblems(side: SqlDriver, triggers: number): Promise<string[]> {
  const found = await shopTriggers(side)
  const problems = found.length === triggers ? [] : [`trigger_count:${found.length}`]
  problems.push(...found.filter((trigger) => trigger.sql !== textOnFollower(trigger)).map((trigger) => `trigger_text:${trigger.name}`))
  const [[route]] = await read(side, [stmt(`SELECT apply_pass FROM ${MOVE_ROUTE_TABLE} WHERE id=1`)])
  if (!route || Number(route.apply_pass) !== 0) problems.push('apply_pass')
  if (!(await unfinishedRows(side)).whole) problems.push('not_whole')
  return [...problems, ...(await captureComplete(side)).problems.map((problem) => `capture:${problem}`)]
}

/**
 * For the transaction that opens a side, after openingProblems said nothing: it fails that transaction if a shop trigger,
 * apply_pass or the tail has changed since.
 */
export async function openingGuard(side: SqlDriver, triggers: number): Promise<Stmt> {
  const texts = JSON.stringify((await shopTriggers(side)).map((trigger) => [trigger.name, textOnFollower(trigger)]))
  return stmt(`SELECT CASE WHEN (SELECT count(*) FROM sqlite_master WHERE type='trigger' AND substr(name,1,6)<>'_move_')=${int(triggers)}
  AND (SELECT count(*) FROM sqlite_master m JOIN json_each(?) j ON m.type='trigger' AND m.name=json_extract(j.value,'$[0]') AND m.sql=json_extract(j.value,'$[1]'))=${int(triggers)}
  AND (SELECT apply_pass FROM ${MOVE_ROUTE_TABLE} WHERE id=1)=0 AND NOT EXISTS(SELECT 1 FROM ${MOVE_TAIL_TABLE})
  THEN 1 ELSE json_extract('[1]','$[move_side_not_ready]') END`, [texts])
}
