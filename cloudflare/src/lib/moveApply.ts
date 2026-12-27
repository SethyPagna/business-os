// The follower of the database move: it reads again the rows the serving side's log names and writes them to the other
// database, in both directions. Nothing in the Worker calls this yet.
//
// The log says WHICH rows to read, never in which order to write them. The rows written and the position stored come from
// one atomic read of the source, and go into the follower in one transaction that checks the position first, so an answer
// that was lost and a second runner do no harm. While a tail is applied in parts the follower equals no moment of the
// source: _move_tail lists those rows until the last part is in.

import { CopyRefusal, insertStmt, loadOrder, NOT_COPIED_ROWS, pageRows, pageSql, planSchema, quoteIdent, ridColumnFor, type MasterRow, type PageRow, type SchemaPlan } from './dbCopyCore'
import { CAPTURE_COUNT_SQL, captureComplete, MOVE_GAP_TABLE, MOVE_LOG_TABLE, MOVE_ROUTE_TABLE, NOT_CAPTURED } from './moveCapture'
import { ensureMoveState, MOVE_STATE_TABLE } from './moveState'
import { shopTriggers, textOnFollower } from './moveTriggers'
import { stmt, type SqlDriver, type Stmt } from './sql/driver'
import { SqlError } from './sql/errors'
import { createLibsqlLoader, type LibsqlConfig } from './sql/libsqlDriver'
import { STOCK_SCHEMA_EPOCH } from './stockTransaction'

export const MOVE_TAIL_TABLE = '_move_tail'

/** A part is at most this many rows and about this many bytes of values. */
const PART_ROWS = 500
const PART_BYTES = 256 * 1024
/** A part that took longer halves the next one; Turso ends a transaction at LIMIT_MS. */
const SLOW_MS = 1500
const LIMIT_MS = 5000
const LIST_ROWS = 2000
/** After this many written rows the whole capture check runs again. */
const CHECK_ROWS = 10_000
const ROUNDS = 40

export interface ApplyOptions {
  /** No new part is begun after this time (Date.now()); one part is always tried. */
  untilMs: number
  /** The first filling: the whole tail is not listed, and the follower counts as not whole until it has all of it. */
  first?: boolean
  /** The caller's own mark, stored on the follower in the transaction that stores the position. */
  seen?: string
  /** Also run the whole capture check on the source: when a mover starts. */
  check?: boolean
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
type Entry = { seq: number; tbl: string; rid: string }

const read = async (driver: SqlDriver, stmts: Stmt[]): Promise<Row[][]> => (stmts.length ? (await driver.atomic(stmts, { readOnly: true })).map((result) => result.rows as Row[]) : [])

const int = (value: unknown): number => {
  const number = Number(value)
  if (!Number.isSafeInteger(number)) throw new Stop('number_malformed')
  return number
}

const keyOf = (tbl: string, rid: string): string => `${tbl}\u0000${rid}`

interface UniqueKey {
  exprs: string[]
  where: string | null
  columns: string[]
  /** How an old holder gives its value up; null when no column of the key may take another value. */
  park: { column: string; value: string } | null
}
interface ForeignKey { from: string[]; parent: string; to: string[] }
interface Table { name: string; rid: string; columns: string[]; keys: UniqueKey[]; links: ForeignKey[] }

/** The parts of an index definition between its top parentheses, and its condition. */
function indexParts(sql: string): { exprs: string[]; where: string | null } {
  const open = sql.indexOf('(', sql.search(/\bON\b/i))
  const exprs: string[] = []
  let depth = 0
  let quote = ''
  let start = open + 1
  for (let i = open; i < sql.length; i += 1) {
    const c = sql[i]
    if (quote) { if (c === quote) quote = '' } else if (c === "'" || c === '"') quote = c
    else if (c === '(') depth += 1
    else if (c === ')' && --depth === 0) {
      exprs.push(sql.slice(start, i))
      const where = /^\s*WHERE\b([\s\S]*?);?\s*$/i.exec(sql.slice(i + 1))?.[1]
      return { exprs: exprs.map((expr) => expr.trim().replace(/\s+(?:ASC|DESC)$/i, '')), where: where?.trim() ?? null }
    } else if (c === ',' && depth === 1) { exprs.push(sql.slice(start, i)); start = i + 1 }
  }
  throw new Stop('index_unreadable')
}

/** Every text inside a CHECK( ... ) of a table's definition. */
function checkTexts(sql: string): string {
  let texts = ''
  for (const match of sql.matchAll(/\bCHECK\s*\(/gi)) {
    let depth = 1
    let i = (match.index ?? 0) + match[0].length
    const start = i
    for (; i < sql.length && depth; i += 1) depth += sql[i] === '(' ? 1 : sql[i] === ')' ? -1 : 0
    texts += ` ${sql.slice(start, i - 1)}`
  }
  return texts.replace(/'(?:[^']|'')*'/g, ' ')
}

const word = (name: string) => new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`, 'i')

/** A value nobody holds, in the first column of the key that may take one: NULL, else a mark of the row's own number. */
function parkOf(exprs: string[], columns: string[], info: Row[], checks: string): UniqueKey['park'] {
  const text = exprs.join(' ')
  for (const column of columns) {
    const own = info.find((one) => one.name === column) as Row
    if (!Number(own.notnull) && !new RegExp(`(?:coalesce|ifnull)\\s*\\([^)]*${column}`, 'i').test(text)) return { column, value: 'NULL' }
    // A column with its own CHECK takes no made-up value.
    if (word(column).test(checks)) continue
    const type = String(own.type)
    if (/INT/i.test(type)) return { column, value: '-9000000000000000 - rowid' }
    if (type === '' || /CHAR|TEXT|CLOB/i.test(type)) return { column, value: "char(1) || 'parked ' || rowid" }
  }
  return null
}

/** Columns, unique keys and links of the named tables, read in two batches. */
export async function loadTables(driver: SqlDriver, master: MasterRow[], names: string[]): Promise<Table[]> {
  const first = await read(driver, names.flatMap((name) => [
    stmt(`PRAGMA table_info(${quoteIdent(name)})`), stmt(`PRAGMA foreign_key_list(${quoteIdent(name)})`), stmt(`PRAGMA index_list(${quoteIdent(name)})`),
  ]))
  const indexNames = names.map((_, i) => first[i * 3 + 2].filter((index) => Number(index.unique) === 1).map((index) => String(index.name)))
  const indexed = await read(driver, indexNames.flat().map((index) => stmt(`PRAGMA index_xinfo(${quoteIdent(index)})`)))
  let at = 0
  return names.map((name, i) => {
    const info = first[i * 3]
    const columns = info.map((column) => String(column.name))
    const checks = checkTexts(master.find((row) => row.type === 'table' && row.name === name)?.sql ?? '')
    const keys = indexNames[i].map((index): UniqueKey => {
      const made = master.find((row) => row.type === 'index' && row.name === index)?.sql
      const parts = made
        ? indexParts(made)
        : { exprs: indexed[at].filter((column) => Number(column.key) === 1).sort((a, b) => Number(a.seqno) - Number(b.seqno)).map((column) => `${quoteIdent(String(column.name))}${column.coll === 'BINARY' ? '' : ` COLLATE ${String(column.coll)}`}`), where: null }
      at += 1
      const used = columns.filter((column) => parts.exprs.some((expr) => word(column).test(expr.replace(/'(?:[^']|'')*'/g, ' '))))
      return { ...parts, columns: used, park: parkOf(parts.exprs, used, info, checks) }
    })
    const links = new Map<number, ForeignKey>()
    for (const row of [...first[i * 3 + 1]].sort((a, b) => Number(a.seq) - Number(b.seq))) {
      const link = links.get(Number(row.id)) ?? { from: [], parent: String(row.table), to: [] }
      link.from.push(String(row.from))
      link.to.push(row.to === null ? 'rowid' : String(row.to))
      links.set(Number(row.id), link)
    }
    return { name, rid: ridColumnFor(columns), columns, keys, links: [...links.values()] }
  })
}

const filterOf = (table: string): string => (NOT_COPIED_ROWS[table] ? ` AND (${NOT_COPIED_ROWS[table]})` : '')

/** The rows of a table by number, each value as the text the copy tool uses. */
function rowsStmt(table: Table, rids: string[]): Stmt {
  const head = pageSql(table.name, table.columns, table.rid, null, 1).split(` FROM ${quoteIdent(table.name)}`)[0]
  return stmt(`${head} FROM ${quoteIdent(table.name)} WHERE ${table.rid} IN (SELECT CAST(value AS INTEGER) FROM json_each(?))${filterOf(table.name)}`, [JSON.stringify(rids)])
}

/** `WITH n(columns) AS (VALUES(...))`, the row as the copy tool would insert it. */
function asRow(table: Table, row: PageRow): { sql: string; args: Stmt['args'] } {
  const insert = insertStmt(table.name, table.rid, table.columns, row)
  const names = [table.rid, ...table.columns.map(quoteIdent)].join(',')
  return { sql: `WITH n(${names}) AS (${insert.sql.slice(insert.sql.indexOf(' VALUES(') + 1)})`, args: insert.args }
}

const list = (columns: string[]) => columns.map((column) => (column === 'rowid' ? column : quoteIdent(column))).join(',')

interface Writes { table: Table; inserts: PageRow[]; updates: Array<{ row: PageRow; old: PageRow }>; deletes: PageRow[] }

const changedIn = (table: Table, columns: string[], a: PageRow, b: PageRow): boolean => columns.some((column) => {
  const i = table.columns.indexOf(column)
  return i >= 0 && a.values[i] !== b.values[i]
})

interface Plan { needs: Array<{ tbl: string; rid: string }>; parks: Array<{ table: string; statement: Stmt }>; early: Set<string> }

/**
 * What the writes need first: the old holders of unique values are parked (or, when no column can be, written before the
 * others), and every row another depends on is in the part. `enforced` is a follower that checks links itself: it also
 * needs the parents of what is written and the children of what goes, or its cascades would remove rows the source has.
 */
async function prepare(source: SqlDriver, target: SqlDriver, writes: Writes[], wanted: Map<string, Set<string>>, enforced: boolean, children: (parent: string) => Promise<Array<{ table: Table; link: ForeignKey }>>, tableOf: (name: string) => Promise<Table>): Promise<Plan> {
  const needs: Plan['needs'] = []
  const need = (tbl: string, rids: Row[]) => { for (const row of rids) if (!wanted.get(tbl)?.has(String(row.r))) needs.push({ tbl, rid: String(row.r) }) }
  const holders: Array<{ table: Table; key: UniqueKey; row: PageRow }> = []
  for (const { table, inserts, updates } of writes) {
    for (const key of table.keys) {
      for (const row of inserts) holders.push({ table, key, row })
      for (const { row, old } of updates) if (changedIn(table, key.columns, row, old) || key.where) holders.push({ table, key, row })
    }
  }
  const found = await read(target, holders.map(({ table, key, row }) => {
    const n = asRow(table, row)
    const where = key.where ? ` WHERE ${key.where}` : ''
    const also = key.where ? ` AND (${key.where})` : ''
    return stmt(`${n.sql} SELECT CAST(${table.rid} AS TEXT) AS r FROM ${quoteIdent(table.name)} WHERE (${key.exprs.join(',')}) IN (SELECT ${key.exprs.join(',')} FROM n${where})${also} AND ${table.rid} <> ${row.rid}`, n.args)
  }))
  const parks: Plan['parks'] = []
  const early = new Set<string>()
  holders.forEach(({ table, key }, i) => {
    need(table.name, found[i])
    for (const holder of found[i]) {
      const rid = String(holder.r)
      if (key.park) parks.push({ table: table.name, statement: stmt(`UPDATE ${quoteIdent(table.name)} SET ${quoteIdent(key.park.column)} = ${key.park.value} WHERE ${table.rid} = ${rid}`) })
      else early.add(keyOf(table.name, rid))
    }
  })
  if (!enforced) return { needs, parks, early }

  const going = new Map<string, string[]>()
  for (const { table, updates, deletes } of writes) {
    going.set(table.name, [...deletes.map((row) => row.rid), ...updates.map(({ row }) => row.rid)])
  }
  for (const { table, inserts, updates } of writes) {
    for (const link of table.links) {
      const written = [...inserts, ...updates.filter(({ row, old }) => changedIn(table, link.from, row, old)).map(({ row }) => row)]
      if (!written.length) continue
      const parent = await tableOf(link.parent)
      const notNull = link.from.map((column) => `${quoteIdent(column)} IS NOT NULL`).join(' AND ')
      const match = `(${list(link.to)}) IN (SELECT ${list(link.from)} FROM n)`
      const present = await read(target, written.map((row) => {
        const n = asRow(table, row)
        return stmt(`${n.sql} SELECT (SELECT count(*) FROM n WHERE ${notNull}) AS asked, EXISTS(SELECT 1 FROM ${quoteIdent(parent.name)} WHERE ${match} AND ${parent.rid} NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))) AS found`, [...n.args, JSON.stringify(going.get(parent.name) ?? [])])
      }))
      const missing = written.filter((_, i) => Number(present[i][0].asked) && !Number(present[i][0].found))
      const theirs = await read(source, missing.map((row) => {
        const n = asRow(table, row)
        return stmt(`${n.sql} SELECT CAST(${parent.rid} AS TEXT) AS r FROM ${quoteIdent(parent.name)} WHERE ${match}`, n.args)
      }))
      for (const rows of theirs) {
        // The source itself holds a row whose parent is not there: taking it along would never end.
        if (!rows.length) throw new Stop('link_broken', table.name)
        need(parent.name, rows)
      }
    }
  }
  for (const { table, updates, deletes } of writes) {
    if (!deletes.length && !updates.length) continue
    for (const { table: child, link } of await children(table.name)) {
      const leaving = [...deletes, ...updates.filter(({ row, old }) => changedIn(table, link.to, row, old)).map(({ old }) => old)]
      const rows = await read(target, leaving.map((row) => {
        const n = asRow(table, row)
        return stmt(`${n.sql} SELECT CAST(${child.rid} AS TEXT) AS r FROM ${quoteIdent(child.name)} WHERE (${list(link.from)}) IN (SELECT ${list(link.to)} FROM n)`, n.args)
      }))
      for (const some of rows) need(child.name, some)
    }
  }
  return { needs, parks, early }
}

// Row numbers no row has, negative like the marks, and still exact as a JavaScript number.
const PERMIT_ROWS = [['-9007199254740001', 'stock_transaction_permit'], ['-9007199254740000', 'stock_schema_epoch']] as const

/** The stock permit for the applying transaction; the epoch too when the follower does not have it yet (the first filling). */
const permitIn = PERMIT_ROWS.map(([rowid, key]) => `INSERT INTO system_flags(rowid, key, value) SELECT ${rowid}, '${key}', '${STOCK_SCHEMA_EPOCH}' WHERE NOT EXISTS (SELECT 1 FROM system_flags WHERE key='${key}')`)
const permitOut = PERMIT_ROWS.map(([rowid]) => `DELETE FROM system_flags WHERE rowid = ${rowid}`)

/** The rows of one part as statements: park, update, delete the gone (children first), insert the missing (parents first). */
function writeStmts(writes: Writes[], plan: Plan, order: string[]): Stmt[] {
  const byOrder = [...writes].sort((a, b) => order.indexOf(a.table.name) - order.indexOf(b.table.name))
  const update = (table: Table, row: PageRow): Stmt => {
    const n = asRow(table, row)
    const columns = table.columns.map(quoteIdent).join(',')
    return stmt(`${n.sql} UPDATE ${quoteIdent(table.name)} SET (${columns}) = (SELECT ${columns} FROM n) WHERE ${table.rid} = ${row.rid}`, n.args)
  }
  const remove = (table: Table, row: PageRow) => stmt(`DELETE FROM ${quoteIdent(table.name)} WHERE ${table.rid} = ${row.rid}`)
  const statements = (of: Writes[], flags: boolean): Stmt[] => {
    const isEarly = (table: Table, row: PageRow) => plan.early.has(keyOf(table.name, row.rid))
    return [
      ...of.flatMap(({ table, deletes }) => deletes.filter((row) => isEarly(table, row)).map((row) => remove(table, row))),
      ...of.flatMap(({ table, updates }) => updates.filter(({ row }) => isEarly(table, row)).map(({ row }) => update(table, row))),
      ...of.flatMap(({ table, updates }) => updates.filter(({ row }) => !isEarly(table, row)).map(({ row }) => update(table, row))),
      ...[...of].reverse().flatMap(({ table, deletes }) => deletes.filter((row) => !isEarly(table, row)).map((row) => remove(table, row))),
      ...of.flatMap(({ table, inserts }) => inserts.flatMap((row) => [
        // One of the follower's own rows that are not copied may sit on the number.
        ...(flags ? [stmt(`UPDATE system_flags SET rowid = (SELECT min(rowid) - 1 FROM system_flags) WHERE rowid = ${row.rid} AND NOT (${NOT_COPIED_ROWS.system_flags})`)] : []),
        insertStmt(table.name, table.rid, table.columns, row),
      ])),
    ]
  }
  if (!byOrder.some(({ inserts, updates, deletes }) => inserts.length + updates.length + deletes.length)) return []
  const flags = byOrder.filter(({ table }) => table.name === 'system_flags')
  const others = byOrder.filter(({ table }) => table.name !== 'system_flags')
  const permits = order.includes('system_flags')
  const parks = (flags: boolean) => plan.parks.filter((park) => (park.table === 'system_flags') === flags).map((park) => park.statement)
  // system_flags first: the stock epoch must be there before a stock row is written, parked or not.
  return [
    ...parks(true),
    ...statements(flags, true),
    ...(permits ? permitIn.map((sql) => stmt(sql)) : []),
    ...parks(false),
    ...statements(others, false),
    ...(permits ? permitOut.map((sql) => stmt(sql)) : []),
  ]
}

/** `inserted`: an insert raises the follower's counter to the row's number, which a renumbered row can put past the source's. */
function counterStmts(source: Map<string, string>, target: Map<string, string>, inserted: Set<string>): Stmt[] {
  const out: Stmt[] = []
  for (const [name, seq] of source) {
    if (target.get(name) === seq && !inserted.has(name)) continue
    if (!/^\d{1,19}$/.test(seq)) throw new Stop('number_malformed', name)
    out.push(stmt(`UPDATE sqlite_sequence SET seq = ${seq} WHERE name = ?`, [name]))
    out.push(stmt(`INSERT INTO sqlite_sequence(name, seq) SELECT ?, ${seq} WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ?)`, [name, name]))
  }
  for (const name of new Set([...target.keys(), ...inserted])) if (!source.has(name)) out.push(stmt('DELETE FROM sqlite_sequence WHERE name = ?', [name]))
  return out
}

const setState = (key: string, value: string): Stmt => stmt(`INSERT INTO ${MOVE_STATE_TABLE}(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [key, value])
const dropState = (key: string): Stmt => stmt(`DELETE FROM ${MOVE_STATE_TABLE} WHERE key=?`, [key])
const listStmt = (entries: Entry[]): Stmt => stmt(
  `INSERT OR IGNORE INTO ${MOVE_TAIL_TABLE}(tbl,rid) SELECT json_extract(value,'$[0]'), CAST(json_extract(value,'$[1]') AS INTEGER) FROM json_each(?)`,
  [JSON.stringify(entries.filter((entry) => copied(entry.tbl)).map((entry) => [entry.tbl, entry.rid]))],
)
const copied = (table: string): boolean => !NOT_CAPTURED.includes(table) && !table.startsWith('_move_')

const logStmt = (after: number, limit: number): Stmt => stmt(`SELECT seq, tbl, CAST(rid AS TEXT) AS rid FROM ${MOVE_LOG_TABLE} WHERE seq > ${after} ORDER BY seq LIMIT ${limit}`)
const entriesOf = (rows: Row[]): Entry[] => rows.map((row) => ({ seq: int(row.seq), tbl: String(row.tbl), rid: String(row.rid) }))

interface Follower {
  phase: string
  gen: number
  position: number
  state: Map<string, string>
  listed: boolean
}

async function followerOf(target: SqlDriver): Promise<Follower> {
  const [tables] = await read(target, [stmt(`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('${MOVE_ROUTE_TABLE}','${MOVE_STATE_TABLE}','${MOVE_TAIL_TABLE}')`)])
  const names = new Set(tables.map((row) => String(row.name)))
  if (!names.has(MOVE_ROUTE_TABLE)) throw new Stop('target_no_capture')
  if (!names.has(MOVE_STATE_TABLE)) await ensureMoveState(target)
  if (!names.has(MOVE_TAIL_TABLE)) await target.atomic([stmt(`CREATE TABLE IF NOT EXISTS ${MOVE_TAIL_TABLE}(tbl TEXT NOT NULL, rid INTEGER NOT NULL, PRIMARY KEY(tbl,rid))`)])
  const [[route], state, [tail]] = await read(target, [
    stmt(`SELECT phase, gen, position FROM ${MOVE_ROUTE_TABLE} WHERE id=1`),
    stmt(`SELECT key, value FROM ${MOVE_STATE_TABLE}`),
    stmt(`SELECT EXISTS(SELECT 1 FROM ${MOVE_TAIL_TABLE}) AS listed`),
  ])
  if (!route) throw new Stop('target_no_capture')
  const values = new Map(state.map((row) => [String(row.key), String(row.value)]))
  return { phase: String(route.phase), gen: int(route.gen), position: int(route.position), state: values, listed: Number(tail.listed) === 1 || values.has('listed') }
}

/** Whole: no unfinished tail, and a new follower has had its first filling. */
const isWhole = (follower: Follower): boolean => !follower.listed && (follower.phase !== 'follower' || follower.state.has('filledAt'))

const stillFollower = (gen: number, position: number): Stmt => stmt(
  `SELECT CASE WHEN EXISTS(SELECT 1 FROM ${MOVE_ROUTE_TABLE} WHERE id=1 AND phase IN ('follower','left') AND gen=${gen} AND position=${position}) AND EXISTS(SELECT 1 FROM ${MOVE_STATE_TABLE} WHERE key='gated' AND value='1') THEN 1 ELSE json_extract('[1]','$[move_follower_changed]') END`,
)

async function wholeCheck(source: SqlDriver): Promise<void> {
  const { complete, problems } = await captureComplete(source)
  if (!complete) throw new Stop('capture_incomplete', problems[0].split(':')[1] ?? null)
}

async function run(source: SqlDriver, target: SqlDriver, options: ApplyOptions, result: Applied): Promise<void> {
  if (options.check) await wholeCheck(source)
  const masters = await read(target, [stmt('SELECT type, name, tbl_name, sql FROM sqlite_master')])
  const master = masters[0] as unknown as MasterRow[]
  const schema: SchemaPlan = planSchema(master)
  const order = loadOrder(schema.tables.filter((table) => !table.virtual))
  const known = new Map<string, Table>()
  const tablesOf = async (names: string[]): Promise<Table[]> => {
    const missing = names.filter((name) => !known.has(name))
    for (const name of missing) if (!order.includes(name)) throw new Stop('table_missing', name)
    if (missing.length) {
      const [theirs, mine] = [await read(source, missing.map((name) => stmt(`PRAGMA table_info(${quoteIdent(name)})`))), await loadTables(target, master, missing)]
      mine.forEach((table, i) => {
        if (theirs[i].map((column) => String(column.name)).join() !== table.columns.join()) throw new Stop('schema_differs', table.name)
        known.set(table.name, table)
      })
    }
    return names.map((name) => known.get(name) as Table)
  }
  const tableOf = async (name: string) => (await tablesOf([name]))[0]
  const childrenOf = async (parent: string) => {
    const names = schema.tables.filter((table) => !table.virtual && new RegExp(`\\bREFERENCES\\s+["\`\\[]?${parent}\\b`, 'i').test(table.sql)).map((table) => table.name)
    return (await tablesOf(names)).flatMap((table) => table.links.filter((link) => link.parent === parent).map((link) => ({ table, link })))
  }
  const counted = master.some((row) => row.name === 'sqlite_sequence')

  let follower = await followerOf(target)
  const stored = follower.state.get('part')
  let size = stored ? int(JSON.parse(stored).rows) : PART_ROWS
  let ceiling = stored ? int(JSON.parse(stored).ceiling) : PART_ROWS
  let parts = 0
  let written = 0
  let refused = 0
  const wanted = new Map<string, Set<string>>()
  let rounds = 0

  for (;;) {
    result.position = follower.position
    if (follower.phase !== 'follower' && follower.phase !== 'left') throw new Stop('target_takes_saves')
    if (follower.state.get('gated') !== '1') throw new Stop('target_not_gated')
    const { gen, position } = follower
    // The first filling: the list of its whole tail would be as long as the database.
    const filling = options.first === true && !follower.state.has('filledAt') && !follower.listed
    const listedFrom = Math.max(position, int(follower.state.get('listed') ?? 0))

    if (!wanted.size) {
      rounds = 0
      const [found] = await read(source, [logStmt(position, Math.min(size * 4, LIST_ROWS))])
      let distinct = 0
      for (const entry of entriesOf(found)) {
        const rids = wanted.get(entry.tbl) ?? new Set<string>()
        if (!rids.has(entry.rid)) {
          if (distinct === size) break
          distinct += 1
        }
        wanted.set(entry.tbl, rids.add(entry.rid))
      }
    }
    if (++rounds > ROUNDS) throw new Stop('part_unresolvable', [...wanted.keys()][0] ?? null)

    const names = [...wanted.keys()].filter(copied)
    const tables = await tablesOf(names)
    const [route, gaps, triggers, [top], [anchorRow], log, later, counters, ...theirs] = await read(source, [
      stmt(`SELECT gen, pruned_upto FROM ${MOVE_ROUTE_TABLE} WHERE id=1`),
      stmt(`SELECT tbl FROM ${MOVE_GAP_TABLE} ORDER BY tbl LIMIT 1`),
      stmt(CAPTURE_COUNT_SQL),
      stmt(`SELECT coalesce(max(seq),0) AS seq FROM ${MOVE_LOG_TABLE}`),
      stmt(`SELECT tbl, CAST(rid AS TEXT) AS rid FROM ${MOVE_LOG_TABLE} WHERE seq = ${position}`),
      logStmt(position, Math.min(size * 4, LIST_ROWS)),
      logStmt(listedFrom, filling ? 0 : LIST_ROWS + 1),
      stmt(counted ? 'SELECT name, CAST(seq AS TEXT) AS seq FROM sqlite_sequence' : 'SELECT 1 WHERE 0'),
      ...tables.map((table) => rowsStmt(table, [...(wanted.get(table.name) as Set<string>)])),
    ])
    const newest = int(top.seq)
    result.newest = newest
    if (!route[0]) throw new Stop('source_no_capture')
    if (int(triggers[0].present) !== int(triggers[0].captured)) throw new Stop('capture_incomplete')
    if (gaps[0]) throw new Stop('capture_gap', String(gaps[0].tbl))
    if (int(route[0].gen) !== gen) throw new Stop('gen_differs')
    if (newest < position) throw new Stop('source_went_back')
    const pruned = int(route[0].pruned_upto)
    if (pruned > position) throw new Stop('source_pruned')
    const anchor = follower.state.get('anchor') ? JSON.parse(follower.state.get('anchor') as string) : null
    if (anchor && anchor.gen === gen && anchor.position === position && (anchorRow || pruned < position) && (anchorRow?.tbl !== anchor.tbl || String(anchorRow?.rid) !== anchor.rid)) throw new Stop('source_log_changed')

    // One moment: the part ends before the first entry whose row was not read.
    const rows = new Map(tables.map((table, i) => [table.name, new Map(pageRows(theirs[i], table.columns.length, table.name).map((row) => [row.rid, row]))]))
    const part: Entry[] = []
    const sized = new Set<string>()
    let bytes = 0
    let full = false
    for (const entry of entriesOf(log)) {
      if (!wanted.get(entry.tbl)?.has(entry.rid)) break
      const key = keyOf(entry.tbl, entry.rid)
      if (!sized.has(key)) {
        const row = rows.get(entry.tbl)?.get(entry.rid)
        const own = row ? row.values.reduce((n, value) => n + new TextEncoder().encode(value).length, 0) : 0
        if (sized.size && bytes + own > PART_BYTES) { full = true; break }
        bytes += own
        sized.add(key)
      }
      part.push(entry)
    }
    if (full && rounds === 1) {
      size = sized.size
      wanted.clear()
      continue
    }
    const end = part.length ? part[part.length - 1].seq : position
    const last = end === newest
    const after = entriesOf(later)
    if (!last && !filling && after.length > LIST_ROWS) {
      const some = after.slice(0, LIST_ROWS)
      await target.atomic([stillFollower(gen, position), listStmt(some), setState('listed', String(some[some.length - 1].seq))])
      follower = await followerOf(target)
      wanted.clear()
      if (Date.now() >= options.untilMs) break
      continue
    }

    const inParts = !last || follower.listed || filling
    const writer = options.loader && inParts ? options.loader : target
    const enforced = writer !== options.loader
    const mine = await read(target, [
      stmt(counted ? 'SELECT name, CAST(seq AS TEXT) AS seq FROM sqlite_sequence' : 'SELECT 1 WHERE 0'),
      ...tables.map((table) => rowsStmt(table, [...(wanted.get(table.name) as Set<string>)])),
    ])
    const writes = tables.map((table, i): Writes => {
      const have = new Map(pageRows(mine[i + 1], table.columns.length, table.name).map((row) => [row.rid, row]))
      const out: Writes = { table, inserts: [], updates: [], deletes: [] }
      for (const rid of wanted.get(table.name) as Set<string>) {
        const row = rows.get(table.name)?.get(rid)
        const old = have.get(rid)
        if (row && !old) out.inserts.push(row)
        else if (!row && old) out.deletes.push(old)
        else if (row && old && row.values.some((value, at) => value !== old.values[at])) out.updates.push({ row, old })
      }
      return out
    })
    const plan = await prepare(source, target, writes, wanted, enforced, childrenOf, tableOf)
    if (plan.needs.length) {
      for (const { tbl, rid } of plan.needs) wanted.set(tbl, (wanted.get(tbl) ?? new Set<string>()).add(rid))
      continue
    }

    const changes = writes.reduce((n, one) => n + one.inserts.length + one.updates.length + one.deletes.length, 0)
    const of = (names: Row[]) => new Map(names.filter((row) => order.includes(String(row.name)) && copied(String(row.name))).map((row) => [String(row.name), String(row.seq)]))
    const counts = counted ? counterStmts(of(counters), of(mine[0]), new Set(writes.filter((one) => one.inserts.length).map((one) => one.table.name))) : []
    // A follower written without its link check is called whole only after one over all of it.
    const unchecked = last && !enforced && (follower.listed || filling)
    const tail: Stmt[] = last
      ? unchecked
        ? (filling ? [setState('listed', String(end))] : [])
        : [stmt(`DELETE FROM ${MOVE_TAIL_TABLE}`), dropState('listed'), dropState('part'), ...(filling ? [setState('filledAt', String(Date.now()))] : [])]
      : filling ? [] : [listStmt(after), setState('listed', String(after.length ? after[after.length - 1].seq : listedFrom))]
    const data = writeStmts(writes, plan, order)
    const moved = end !== position
    const seen = options.seen !== undefined && follower.state.get('seen') !== options.seen
    const finishing = last && (follower.listed || filling) && !unchecked

    if (moved || data.length || counts.length || finishing || seen || unchecked) {
      const lastEntry = part[part.length - 1]
      const statements = [
        stillFollower(gen, position),
        ...(enforced ? [stmt('PRAGMA defer_foreign_keys=ON')] : []),
        stmt('UPDATE _move_route SET apply_pass=1 WHERE id=1'),
        ...data,
        ...counts,
        ...tail,
        stmt(`UPDATE _move_route SET position=${end}, apply_pass=0 WHERE id=1`),
        ...(lastEntry ? [setState('anchor', JSON.stringify({ gen, position: end, tbl: lastEntry.tbl, rid: lastEntry.rid }))] : []),
        ...(options.seen !== undefined ? [setState('seen', options.seen)] : []),
      ]
      const started = Date.now()
      try {
        await writer.atomic(statements)
      } catch (error) {
        if (!(error instanceof SqlError)) throw error
        const took = Date.now() - started
        // The answer may be all that was lost: the follower's position decides. A refusal by the check above is another
        // runner's part, not ours.
        const now = await followerOf(target)
        if (!(moved && now.position === end && writeCode(error) === 'answer_lost')) {
          if (error.guardCode === 'move_follower_changed' && refused++ < 3) { follower = now; wanted.clear(); continue }
          if (took >= LIMIT_MS * 0.9) {
            if (sized.size <= 1) throw new Stop('row_too_slow', lastEntry?.tbl ?? null)
            ceiling = sized.size - 1
            size = Math.max(1, sized.size >> 1)
            await target.atomic([setState('part', JSON.stringify({ rows: size, ceiling }))])
            follower = await followerOf(target)
            wanted.clear()
            if (Date.now() >= options.untilMs) break
            continue
          }
          throw new Stop(writeCode(error))
        }
      }
      const took = Date.now() - started
      const next = took > SLOW_MS ? Math.max(1, sized.size >> 1) : Math.min(PART_ROWS, ceiling, size * 2)
      if (next !== size && !last) await target.atomic([setState('part', JSON.stringify({ rows: next, ceiling }))])
      size = next
      result.rows += changes
      written += changes
      parts += 1
    }

    if (unchecked) {
      const [[broken]] = await read(writer, [stmt('SELECT "table" AS name FROM pragma_foreign_key_check LIMIT 1')])
      if (broken) throw new Stop('link_broken', String(broken.name))
      await target.atomic([
        stillFollower(gen, end), stmt(`DELETE FROM ${MOVE_TAIL_TABLE}`), dropState('listed'), dropState('part'),
        ...(filling || (options.first && !follower.state.has('filledAt')) ? [setState('filledAt', String(Date.now()))] : []),
      ])
    }

    // After the last part the follower is known without another read: no list, and a first filling is done.
    follower = last
      ? { ...follower, position: end, listed: false, state: filling ? new Map([...follower.state, ['filledAt', '1']]) : follower.state }
      : await followerOf(target)
    if (unchecked) follower = await followerOf(target)
    wanted.clear()
    result.position = follower.position
    if (written > CHECK_ROWS) { await wholeCheck(source); written = 0 }
    if (last) break
    if (parts && Date.now() >= options.untilMs) break
  }
  result.whole = result.position === result.newest && isWhole(follower)
}

function writeCode(error: SqlError): string {
  if (error.code === 'outcome_unknown' || error.code === 'network') return 'answer_lost'
  if (error.code === 'busy' || error.code === 'overloaded') return 'follower_busy'
  if (error.code === 'quota_blocked') return 'quota_blocked'
  return error.guardCode === 'move_follower_changed' ? 'follower_changed' : 'apply_failed'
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
    else if (error instanceof SqlError) result.stopped = { code: error.code === 'quota_blocked' ? 'quota_blocked' : error.retryable || error.code === 'outcome_unknown' ? 'answer_lost' : 'database_error', table: null }
    else throw error
  }
  return result
}

/** Whether the follower is whole, and if not, which rows are unfinished. */
export async function unfinishedRows(target: SqlDriver): Promise<{ whole: boolean; rows: Array<{ tbl: string; rid: string }> }> {
  const follower = await followerOf(target)
  const [rows] = await read(target, [stmt(`SELECT tbl, CAST(rid AS TEXT) AS rid FROM ${MOVE_TAIL_TABLE} ORDER BY tbl, rid`)])
  return { whole: isWhole(follower), rows: rows.map((row) => ({ tbl: String(row.tbl), rid: String(row.rid) })) }
}

/** Why this side may not be opened yet; empty when it may. `triggers` is how many shop triggers it must have. */
export async function openingProblems(side: SqlDriver, triggers: number): Promise<string[]> {
  const problems: string[] = []
  const found = await shopTriggers(side)
  if (found.length !== triggers) problems.push(`trigger_count:${found.length}`)
  for (const trigger of found) if (trigger.sql !== textOnFollower(trigger)) problems.push(`trigger_text:${trigger.name}`)
  const [[route]] = await read(side, [stmt(`SELECT apply_pass FROM ${MOVE_ROUTE_TABLE} WHERE id=1`)])
  if (!route || Number(route.apply_pass) !== 0) problems.push('apply_pass')
  if (!(await unfinishedRows(side)).whole) problems.push('not_whole')
  return [...problems, ...(await captureComplete(side)).problems.map((problem) => `capture:${problem}`)]
}

/** For the transaction that opens a side, after openingProblems said nothing: it fails that transaction if a shop trigger, apply_pass or the tail has changed. */
export async function openingGuard(side: SqlDriver, triggers: number): Promise<Stmt> {
  const texts = JSON.stringify((await shopTriggers(side)).map((trigger) => [trigger.name, textOnFollower(trigger)]))
  return stmt(`SELECT CASE WHEN (SELECT count(*) FROM sqlite_master WHERE type='trigger' AND substr(name,1,6)<>'_move_')=${int(triggers)}
  AND (SELECT count(*) FROM sqlite_master m JOIN json_each(?) j ON m.type='trigger' AND m.name=json_extract(j.value,'$[0]') AND m.sql=json_extract(j.value,'$[1]'))=${int(triggers)}
  AND (SELECT apply_pass FROM ${MOVE_ROUTE_TABLE} WHERE id=1)=0 AND NOT EXISTS(SELECT 1 FROM ${MOVE_TAIL_TABLE})
  THEN 1 ELSE json_extract('[1]','$[move_side_not_ready]') END`, [texts])
}
