// The follower of the database move: it reads again the rows the serving side's log names and writes them to the other
// database, in both directions. Nothing in the Worker calls this yet.
//
// One part, in this order: read the follower's position; read the log after it, then in ONE read batch of the source the
// log again, the rows it names, the counters and the newest log number; cut the part before the first row that batch did
// not read; write it in ONE follower transaction that begins by checking that the position is still the one read. That
// check is why an answer that was lost and a second runner cannot write a part twice. The log says which rows to read,
// never in which order to write them. While a tail is applied in parts the follower equals no moment of the source, and
// _move_tail lists its rows until the last part is in.

import { CopyRefusal, fitPage, insertStmt, NOT_COPIED_ROWS, pageRows, pageSql, quoteIdent, rowBytes, type PageRow } from './dbCopyCore'
import { CAPTURE_COUNT_SQL, captureComplete, MOVE_GAP_TABLE, MOVE_LOG_TABLE, MOVE_ROUTE_TABLE, NOT_CAPTURED } from './moveCapture'
import { read, schemaOf, Stop, type Row, type Schema, type Table } from './moveSchema'
import { MOVE_STATE_TABLE, MOVE_TAIL_TABLE } from './moveState'
import { shopTriggers, textOnFollower, type ShopTrigger } from './moveTriggers'
import { stmt, type SqlDriver, type Stmt } from './sql/driver'
import { SqlError } from './sql/errors'
import { createLibsqlLoader, type LibsqlConfig } from './sql/libsqlDriver'
import { STOCK_SCHEMA_EPOCH } from './stockTransaction'

/** A part is at most this many rows and about this many bytes of values. */
const PART_ROWS = 500
const PART_BYTES = 256 * 1024
/** The time the writing of a part should take; Turso refuses a transaction at 5 s, D1 a batch at 30 s. */
const AIM_MS = { libsql: 2_500, d1: 15_000 }
/** A lost answer after this long counts as a refusal for time. */
const LATE_MS = 4_500
/** A part of more rows than this asks for their sizes first, and takes what fits into PART_BYTES. */
const SIZED_ABOVE = 50
/** The time of a part alone never brings its size below this; only a refusal does. */
const SLOW_FLOOR = 50
/** How long after its first refusal the same row has to be refused again before it is called too slow. */
const AGAIN_AFTER_MS = 10 * 60_000
const LIST_ROWS = 2000
/** After this many written rows the whole capture check runs again. */
const CHECK_ROWS = 10_000

export interface ApplyOptions {
  /** No new part is begun after this time (Date.now()); one part is always tried. */
  untilMs: number
  /**
   * 'count' also counts the capture triggers and
   * compares the automatic numbers when nothing is new: every few minutes, before a comparison and before the switch. A
   * call with rows to apply does both always.
   */
  check?: 'count'
  /** For a Turso follower: the driver without foreign keys, used for tails in parts and the first filling only. */
  loader?: SqlDriver
}

export interface Stopped { code: string; table: string | null }
export interface Applied { position: number; newest: number; rows: number; whole: boolean; stopped?: Stopped }

export const createFollowerDriver = (config: LibsqlConfig): SqlDriver => createLibsqlLoader(config)

/** Table name to row numbers. */
type Wanted = Map<string, Set<string>>
interface Entry { seq: number; tbl: string; rid: string; at: string }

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
function withRow(table: Table, row: PageRow, sql: string, args: Stmt['args'] = [], only: string[] = table.columns): Stmt {
  const values = only === table.columns ? row.values : only.map((column) => row.values[table.columns.indexOf(column)])
  const insert = insertStmt(table.name, table.rid, only, { ...row, values })
  const names = [table.rid, ...only.map(quoteIdent)].join(',')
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
 * Everything a part asks about its own writes, both sides at once.
 *
 * The old holder of a unique value that a written row takes is parked: it gets a value nobody holds, until its own write
 * in this same transaction. A holder that is not in the part is added to `wanted`. The few keys with no column that may
 * take another value are the keys of receipts, which never pass from row to row: if one ever did, the transaction is
 * refused.
 *
 * With `after`, a holder that the log names again in this moment is parked and left to the part that reaches it: a chain
 * of reused row numbers would otherwise grow to one transaction of any length. Never one that no later line names, or the
 * mark would stay; never a flag, whose own filter does not see a key without a value; never a column that a link points
 * at, where links are checked.
 *
 * For a follower that checks links itself (`enforced`): the parents of what is written come along, and so do the children
 * of what goes, or its cascades would remove rows the source still has. `moment` is the newest log number the part was
 * read at. 'grown' and 'read again' say the part is not ready.
 */
async function lookUp(source: SqlDriver, target: SqlDriver, schema: Schema, writes: Writes[], wanted: Wanted, moment: number, enforced: boolean, after: number | null): Promise<{ parks: Park[]; next: 'ready' | 'grown' | 'read again'; table: string | null }> {
  const takers = writes.flatMap((one) => one.table.keys.flatMap((key) => [
    ...one.inserts.map((row) => ({ table: one.table, key, row })),
    ...one.updates.filter((change) => key.where || differs(one.table, key.columns, change)).map(({ row }) => ({ table: one.table, key, row })),
  ]))
  const holderStmts = takers.map(({ table, key, row }) => {
    const condition = key.where ? ` WHERE ${key.where}` : ''
    const also = key.where ? ` AND (${key.where})` : ''
    return withRow(table, row, `SELECT CAST(${table.rid} AS TEXT) AS r FROM ${quoteIdent(table.name)} WHERE ${matching(key.exprs, key.exprs, condition)}${also} AND ${table.rid} <> ${row.rid}`, [], key.reads)
  })

  // Each written link of each row: is the parent on the follower, and which row is it on the source.
  const links: Array<{ table: Table; parent: Table }> = []
  const there: Stmt[] = []
  const theirs: Stmt[] = []
  for (const { table, inserts, updates } of enforced ? writes : []) {
    for (const link of table.links) {
      const written = [...inserts, ...updates.filter((change) => differs(table, link.from, change)).map(({ row }) => row)]
      if (!written.length) continue
      const [parent] = await schema.load([link.parent], false)
      const goingAway = writes.find((one) => one.table.name === parent.name)
      const going = JSON.stringify(goingAway ? [...goingAway.deletes, ...goingAway.updates.map(({ row }) => row)].map((row) => row.rid) : [])
      const match = matching(quoted(link.to), quoted(link.from))
      const set = link.from.map((column) => `${quoteIdent(column)} IS NOT NULL`).join(' AND ')
      for (const row of written) {
        links.push({ table, parent })
        there.push(withRow(table, row, `SELECT (SELECT count(*) FROM n WHERE ${set}) AS asked, EXISTS(SELECT 1 FROM ${quoteIdent(parent.name)} WHERE ${match} AND ${parent.rid} NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))) AS found`, [going], link.from))
        theirs.push(withRow(table, row, `SELECT CAST(${parent.rid} AS TEXT) AS r FROM ${quoteIdent(parent.name)} WHERE ${match}`, [], link.from))
      }
    }
  }
  const [mine, parents] = await Promise.all([read(target, [...holderStmts, ...there]), read(source, theirs.length ? [newestStmt, ...theirs] : [])])

  const holders = takers.flatMap(({ table, key }, i) => mine[i].map((holder) => ({ table, key, rid: String(holder.r) })))
  const later = after === null ? new Set<string>() : await writtenLater(source, schema, holders.filter(({ table, rid }) => !wanted.get(table.name)?.has(rid)), after, moment, enforced)
  const parks: Park[] = []
  let added: string | null = null
  const take = (tbl: string, rows: Row[]) => { for (const row of rows) if (want(wanted, tbl, String(row.r))) added = tbl }
  for (const { table, key, rid } of holders) {
    if (!later.has(keyOf(table.name, rid)) && want(wanted, table.name, rid)) added = table.name
    else if (key.park) parks.push({ table: table.name, rid, column: key.park.column, statement: stmt(`UPDATE ${quoteIdent(table.name)} SET ${quoteIdent(key.park.column)} = ${key.park.value} WHERE ${table.rid} = ${rid}`) })
  }
  if (added) return { parks, next: 'grown', table: added }
  for (const [i, { table, parent }] of links.entries()) {
    const [found] = mine[takers.length + i]
    if (!Number(found.asked) || Number(found.found)) continue
    const rows = parents[i + 1]
    // Nothing written since the moment: the source itself holds a row without its parent, and taking it along would
    // never end. Otherwise the parent has just gone, its row with it, and the part is read again.
    if (!rows.length) {
      if (int(parents[0][0].seq) === moment) throw new Stop('link_broken', table.name)
      return { parks, next: 'read again', table: table.name }
    }
    take(parent.name, rows)
  }
  for (const { table, updates, deletes } of enforced ? writes : []) {
    // A link points at a unique key: a row that keeps its keys takes no child's parent away.
    const keys = table.keys.flatMap((key) => key.columns)
    const moved = updates.filter((change) => differs(table, keys, change))
    if (!deletes.length && !moved.length) continue
    for (const { child, link } of await schema.linksTo(table.name)) {
      const leaving = [...deletes, ...moved.filter((change) => differs(table, link.to, change)).map(({ old }) => old)]
      const rows = await read(target, leaving.map((row) => withRow(table, row, `SELECT CAST(${child.rid} AS TEXT) AS r FROM ${quoteIdent(child.name)} WHERE ${matching(quoted(link.from), quoted(link.to))}`, [], link.to.filter((column) => table.columns.includes(column)))))
      take(child.name, rows.flat())
    }
  }
  return { parks, next: added ? 'grown' : 'ready', table: added }
}

/** Of these holders, those that may be parked and left: the log names them after `after`, up to the moment read. */
async function writtenLater(source: SqlDriver, schema: Schema, holders: Array<{ table: Table; key: Table['keys'][number]; rid: string }>, after: number, moment: number, enforced: boolean): Promise<Set<string>> {
  const asked = new Map<string, Set<string>>()
  for (const { table, key, rid } of holders) {
    const { park } = key
    if (!park || table.name === 'system_flags') continue
    if (enforced && (await schema.linksTo(table.name)).some(({ link }) => link.to.includes(park.column))) continue
    want(asked, table.name, rid)
  }
  const found = await read(source, [...asked].map(([tbl, rids]) => stmt(`SELECT CAST(rid AS TEXT) AS rid FROM ${MOVE_LOG_TABLE} WHERE seq > ${after} AND seq <= ${moment} AND tbl = ? AND rid IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`, [tbl, JSON.stringify([...rids])])))
  const names = [...asked.keys()]
  return new Set(found.flatMap((rows, i) => rows.map((row) => keyOf(names[i], String(row.rid)))))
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

/** Park, update, delete what is gone, insert what is missing: links are checked at the end. Never OR REPLACE. */
function dataStmts(writes: Writes[], parks: Park[]): Stmt[] {
  if (!writes.some(({ inserts, updates, deletes }) => inserts.length + updates.length + deletes.length)) return []
  const stmtsOf = (flags: boolean): Stmt[] => {
    const own = writes.filter(({ table }) => (table.name === 'system_flags') === flags)
    return [
      ...parks.filter((park) => (park.table === 'system_flags') === flags).map((park) => park.statement),
      ...own.flatMap(({ table, updates }) => updates.map((change) => updateStmt(table, change, parks))),
      ...own.flatMap(({ table, deletes }) => deletes.map((row) => stmt(`DELETE FROM ${quoteIdent(table.name)} WHERE ${table.rid} = ${row.rid}`))),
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

/** The counters of copied tables that differ. An insert raises the follower's to the row's number, which a renumbered row puts past the source's. */
function counterStmts(source: Row[], target: Row[], writes: Writes[]): Stmt[] {
  const counters = (rows: Row[]) => new Map(rows.filter((row) => copied(String(row.name))).map((row) => [String(row.name), String(row.seq)]))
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
const logStmt = (after: number, limit: number): Stmt => stmt(`SELECT seq, tbl, CAST(rid AS TEXT) AS rid, CAST(at AS TEXT) AS at FROM ${MOVE_LOG_TABLE} WHERE seq > ${after} ORDER BY seq LIMIT ${limit}`)
const entriesOf = (rows: Row[]): Entry[] => rows.map((row) => ({ seq: int(row.seq), tbl: String(row.tbl), rid: String(row.rid), at: String(row.at) }))

/** The log after the position, as far as a part of `size` rows may need it. */
const aheadStmt = (position: number, size: number): Stmt => logStmt(position, Math.min(size * 4, LIST_ROWS))
/** After this many rounds that found a row missing, a holder that is written later is parked and not taken along. */
const TAKEN_ROUNDS = 3
/** Rounds one part may take before it is given up by name. */
const MOST_ROUNDS = 50

/** The rows the next part is to hold: those of the first `size` different entries. */
function firstRows(log: Entry[], size: number, wanted: Wanted = new Map()): Wanted {
  let count = 0
  for (const { tbl, rid } of log) {
    if (!wanted.get(tbl)?.has(rid) && ++count > size) break
    want(wanted, tbl, rid)
  }
  return wanted
}

/** Reads `more` in one moment with what says whether the log can still be followed; stops, by name, when it cannot. */
async function readFollowed(source: SqlDriver, follower: Follower, count: boolean, more: Stmt[]): Promise<{ newest: number; rows: Row[][] }> {
  const { gen, position } = follower
  const [[route], gaps, [top], [atPosition], triggers, ...rows] = await read(source, [
    stmt(`SELECT gen, pruned_upto, apply_pass FROM ${MOVE_ROUTE_TABLE} WHERE id=1`),
    stmt(`SELECT tbl FROM ${MOVE_GAP_TABLE} ORDER BY tbl LIMIT 1`),
    newestStmt,
    stmt(`SELECT tbl, CAST(rid AS TEXT) AS rid, CAST(at AS TEXT) AS at FROM ${MOVE_LOG_TABLE} WHERE seq = ${position}`),
    stmt(count ? CAPTURE_COUNT_SQL : 'SELECT 0 AS captured, 0 AS present'),
    ...more,
  ])
  const newest = int(top.seq)
  if (!route) throw new Stop('source_no_capture')
  // Left at 1 by hand, no save is logged.
  if (int(route.apply_pass) !== 0) throw new Stop('source_apply_pass')
  if (int(triggers[0]?.present ?? -1) !== int(triggers[0]?.captured ?? -2)) throw new Stop('capture_incomplete')
  if (gaps[0]) throw new Stop('capture_gap', String(gaps[0].tbl))
  if (int(route.gen) !== gen) throw new Stop('gen_differs')
  if (newest < position) throw new Stop('source_went_back')
  const pruned = int(route.pruned_upto)
  if (pruned > position) throw new Stop('source_pruned')
  // The entry at the follower's position never changes, unless the log was started or set back and has grown past it.
  const anchor = JSON.parse(follower.state.get('anchor') ?? 'null')
  if (anchor?.gen === gen && anchor.position === position && (atPosition || pruned < position)
    && (atPosition?.tbl !== anchor.tbl || String(atPosition?.rid) !== anchor.rid || String(atPosition?.at) !== anchor.at)) throw new Stop('source_log_changed')
  return { newest, rows }
}

/** Everything a part is made of, in one moment of the source. */
async function readMoment(source: SqlDriver, follower: Follower, tables: Table[], wanted: Wanted, size: number, listFrom: number | null) {
  const { newest, rows: [log, later, counters, ...rows] } = await readFollowed(source, follower, true, [
    aheadStmt(follower.position, size),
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

// ---- the size of a part ----

/** The next size after a part of `size` rows took `ms`: in proportion, at most doubled and at least halved. */
function nextSize(size: number, ms: number, aim: number): number {
  const ratio = Math.min(2, Math.max(0.5, aim / Math.max(1, ms)))
  return Math.min(PART_ROWS, Math.max(Math.min(size, SLOW_FLOOR), ratio > 1 ? Math.ceil(size * ratio) : Math.floor(size * ratio)))
}

/** Whether a smaller part could pass. A guard, a constraint, a quota and a busy database say nothing about size. */
function sizeMayHelp(error: SqlError, ms: number): boolean {
  if (['guard', 'constraint', 'quota_blocked', 'busy', 'overloaded'].includes(error.code)) return false
  return !['outcome_unknown', 'network'].includes(error.code) || ms >= LATE_MS
}

/**
 * The part `wanted` cut to what may be read in one answer: their sizes are asked first, with the copy tool's own measure.
 */
async function sized(source: SqlDriver, schema: Schema, log: Entry[], wanted: Wanted): Promise<Wanted> {
  const count = [...wanted.values()].reduce((n, rids) => n + rids.size, 0)
  if (count <= SIZED_ABOVE) return wanted
  const tables = await schema.load([...wanted.keys()].filter(copied))
  const found = await read(source, tables.map((table) => stmt(`SELECT CAST(${table.rid} AS TEXT) AS k, ${rowBytes(table.columns)} AS b FROM ${quoteIdent(table.name)} WHERE ${table.rid} IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`, [JSON.stringify([...(wanted.get(table.name) as Set<string>)])])))
  const bytes = new Map(found.flatMap((rows, i) => rows.map((row) => [keyOf(tables[i].name, String(row.k)), Number(row.b)] as const)))
  const inOrder: Array<{ b: number }> = []
  const seen = new Set<string>()
  for (const { tbl, rid } of log) {
    const key = keyOf(tbl, rid)
    if (seen.has(key) || !wanted.get(tbl)?.has(rid)) continue
    seen.add(key)
    inOrder.push({ b: bytes.get(key) ?? 0 })
  }
  const { rows } = fitPage(inOrder, inOrder.length, PART_BYTES)
  return rows < count ? firstRows(log, rows) : wanted
}

// ---- applying ----

async function wholeCheck(source: SqlDriver): Promise<void> {
  const { complete, problems } = await captureComplete(source)
  if (!complete) throw new Stop('capture_incomplete', problems[0].split(':')[1] ?? null)
}

/** Fixed words only: what a database says can hold a value of a row. */
function codeOf(error: SqlError): string {
  if (error.guardCode === 'move_follower_changed') return 'follower_changed'
  if (error.code === 'outcome_unknown' || error.code === 'network') return 'answer_lost'
  if (error.code === 'busy' || error.code === 'overloaded') return 'follower_busy'
  if (error.code === 'quota_blocked') return 'quota_blocked'
  return `refused_${error.code}`
}

/** The table of the statement that failed, where the driver knows the step. */
const tableAt = (stmts: Stmt[], step: number | undefined): string | null => /\b(?:UPDATE|INSERT INTO|DELETE FROM) "([^"]+)"/.exec(stmts[step ?? -1]?.sql ?? '')?.[1] ?? null

async function run(source: SqlDriver, target: SqlDriver, options: ApplyOptions, result: Applied): Promise<void> {
  let follower = await followerOf(target)
  mustFollow(follower)
  result.position = follower.position
  // The size of a part is kept on the follower: a size Turso refused must not be tried again by the next call.
  let size = int(follower.state.get('part') ?? PART_ROWS)
  const count = options.check === 'count'
  const asked = await readFollowed(source, follower, count, [aheadStmt(follower.position, size), ...(count ? [stmt(COUNTERS)] : [])])
  result.newest = asked.newest
  // Nothing new and nothing unfinished: one question to each side, and no schema is read.
  if (result.newest === follower.position && !follower.listed && hasFilled(follower)) {
    // An insert that was ignored raises the source's number and logs nothing.
    if (count) {
      const stmts = counterStmts(asked.rows[1], (await read(target, [stmt(COUNTERS)]))[0], [])
      if (stmts.length) await target.atomic([stillFollower(follower.gen, follower.position), ...stmts])
    }
    result.whole = true
    return
  }
  const schema = schemaOf(source, target)
  let unchecked = 0
  let wanted: Wanted | null = null
  let ahead: Entry[] | null = entriesOf(asked.rows[0])
  let take = size
  // Rounds of the part in hand, and those that found a row missing.
  let rounds = 0
  let grown = 0
  const again = (table: string | null): void => { if (++rounds >= MOST_ROUNDS) throw new Stop('part_never_ready', table) }

  /**
   * After a failed call for a part of `rows` rows: a smaller part is stored and tried while there is time, or the call
   * stops by name. One row refused for its time or size stops by the refusal's name, and as too slow the second time.
   */
  const smaller = async (error: unknown, ms: number, rows: number, table: string | null): Promise<void> => {
    if (!(error instanceof SqlError)) throw error
    const stop = new Stop(codeOf(error), table)
    if (!sizeMayHelp(error, ms)) throw stop
    // Halve what was asked for, not what the part grew to.
    const asked = Math.min(size, rows)
    if (asked <= 1) {
      const [position, at] = (follower.state.get('oneRow') ?? '').split(' ').map(Number)
      if (position !== follower.position) await target.atomic([setState('oneRow', `${follower.position} ${Date.now()}`)])
      else if (Date.now() - at >= AGAIN_AFTER_MS && ['outcome_unknown', 'unknown', 'cpu'].includes(error.code)) throw new Stop('row_too_slow', table)
      throw stop
    }
    size = asked >> 1
    await target.atomic([setState('part', String(size))])
    if (Date.now() >= options.untilMs) throw stop
    follower = await followerOf(target)
    wanted = null
    rounds = 0
  }

  for (let parts = 0; !parts || Date.now() < options.untilMs;) {
    const { gen, position } = follower
    result.position = position
    mustFollow(follower)
    const firstFill = !hasFilled(follower)
    const unlisted = firstFill && !follower.listed
    const listFrom = unlisted ? null : Math.max(position, int(follower.state.get('listed') ?? 0))

    // Set once the part is being written: what fails before that is a read.
    let writing = false
    const began = Date.now()
    try {
      // Read one moment. `wanted` grows until the part holds everything its writes depend on.
      if (!wanted) {
        ahead ??= entriesOf((await read(source, [aheadStmt(position, size)]))[0])
        wanted = await sized(source, schema, ahead, firstRows(ahead, size))
        ahead = null
        grown = 0
        take = size
      }
      const tables = await schema.load([...wanted.keys()].filter(copied))
      // The follower's own rows can be read at the same time: the transaction refuses if anyone else wrote them.
      const [moment, [counters, ...mine]] = await Promise.all([
        readMoment(source, follower, tables, wanted, size, listFrom),
        read(target, [stmt(COUNTERS), ...tables.map((table) => rowsStmt(table, (wanted as Wanted).get(table.name) as Set<string>))]),
      ])
      result.newest = moment.newest
      const cut = cutPart(moment.log, moment.rows, wanted)
      if (cut.tooBig && cut.rows < take) {
        again(null)
        take = cut.rows
        wanted = firstRows(moment.log, take)
        continue
      }
      const end = cut.part.length ? cut.part[cut.part.length - 1].seq : position
      const last = end === moment.newest
      // A tail too long to list together with its part is listed first, on its own.
      if (!last && moment.later.length > LIST_ROWS) {
        await target.atomic([stillFollower(gen, position), ...listTail(moment.later.slice(0, LIST_ROWS), position)])
        follower = await followerOf(target)
        wanted = null
        rounds = 0
        continue
      }

      // A Turso follower keeps its own link check while the tail fits in one part.
      const writer = options.loader && (!last || follower.listed || firstFill) ? options.loader : target
      const enforced = writer !== options.loader
      const writes = tables.map((table, i) => writesOf(table, (wanted as Wanted).get(table.name) as Set<string>, moment.rows.get(table.name) as Map<string, PageRow>, byNumber(mine[i], table)))
      const { parks, next: found, table } = await lookUp(source, target, schema, writes, wanted, moment.newest, enforced, grown >= TAKEN_ROUNDS ? position : null)
      if (found !== 'ready') {
        again(table)
        if (found === 'read again') wanted = null
        else grown += 1
        continue
      }

      // Write it in one transaction. A follower written without its link check is whole only after a check over all of it.
      const checkLinks = last && !enforced && (follower.listed || firstFill)
      const tail = !last ? (unlisted ? [] : listTail(moment.later, listFrom as number))
        : checkLinks ? (unlisted ? [setState('listed', String(end))] : [])
          : [...closeTail(), ...(firstFill ? [filled()] : [])]
      const lastEntry = cut.part[cut.part.length - 1]
      writing = true
      if (end !== position || (last && (follower.listed || firstFill))) {
        const stmts = [
            stillFollower(gen, position),
            ...(enforced ? [stmt('PRAGMA defer_foreign_keys=ON')] : []),
            stmt('UPDATE _move_route SET apply_pass=1 WHERE id=1'),
            ...dataStmts(writes, parks),
            ...counterStmts(moment.counters, counters, writes),
            ...tail,
            stmt(`UPDATE _move_route SET position=${end}, apply_pass=0 WHERE id=1`),
            ...(lastEntry ? [setState('anchor', JSON.stringify({ gen, position: end, tbl: lastEntry.tbl, rid: lastEntry.rid, at: lastEntry.at }))] : []),
        ]
        const started = Date.now()
        try {
          await writer.atomic(stmts)
        } catch (error) {
          if (!(error instanceof SqlError)) throw error
          // The answer may be all that was lost: the follower's position decides.
          const lost = codeOf(error) === 'answer_lost'
          if (!(lost && end !== position && (await followerOf(target)).position === end)) {
            await smaller(error, Date.now() - started, cut.rows, tableAt(stmts, error.stepIndex) ?? (cut.rows <= 1 ? lastEntry?.tbl ?? null : null))
            continue
          }
        }
        const next = nextSize(size, Date.now() - started, AIM_MS[writer.kind])
        if (!last && next !== size) await target.atomic([setState('part', String(next))])
        size = next
        rounds = 0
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
        result.whole = true
        return
      }
      follower = await followerOf(target)
      wanted = null
    } catch (error) {
      if (writing) throw error
      await smaller(error, Date.now() - began, wanted ? [...wanted.values()].reduce((n, rids) => n + rids.size, 0) : size, null)
    }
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

/**
 * Why this side may not be opened yet; empty when it may. `live` is the shop triggers of the side that serves: this one must
 * have each of them, by name, with the follower's text of it, and no other. Whether it is behind is not asked here.
 */
export async function openingProblems(side: SqlDriver, live: ShopTrigger[]): Promise<string[]> {
  const found = new Map((await shopTriggers(side)).map((trigger) => [trigger.name, trigger.sql]))
  const problems = live.filter((trigger) => found.get(trigger.name) !== textOnFollower(trigger))
    .map((trigger) => `${found.has(trigger.name) ? 'trigger_text' : 'trigger_missing'}:${trigger.name}`)
  const known = new Set(live.map((trigger) => trigger.name))
  problems.push(...[...found.keys()].filter((name) => !known.has(name)).map((name) => `trigger_extra:${name}`))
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
