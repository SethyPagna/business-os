// What the follower of the database move reads of a schema: its tables' columns, the unique keys with what each old
// holder of a value can be given instead, and the links between tables. Nothing here writes.

import { loadOrder, planSchema, quoteIdent, ridColumnFor, type MasterRow, type SchemaTable } from './dbCopyCore'
import { stmt, type SqlDriver, type Stmt } from './sql/driver'

/** A named reason to write nothing further; it carries a table at most, never a value. */
export class Stop extends Error {
  constructor(readonly code: string, readonly table: string | null = null) { super(code) }
}

export type Row = Record<string, unknown>
export const read = async (driver: SqlDriver, stmts: Stmt[]): Promise<Row[][]> => (stmts.length ? (await driver.atomic(stmts, { readOnly: true })).map((result) => result.rows as Row[]) : [])

export interface UniqueKey {
  exprs: string[]
  where: string | null
  columns: string[]
  /** The columns of the key and of its condition: all a lookup of its holder needs. */
  reads: string[]
  /** How an old holder gives its value up; null when no column of the key may take another value. */
  park: { column: string; value: string } | null
}
export interface ForeignKey { from: string[]; parent: string; to: string[] }
export interface Table { name: string; rid: string; columns: string[]; keys: UniqueKey[]; links: ForeignKey[] }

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

const checkTexts = (sql: string): string[] => [...sql.matchAll(/\bCHECK\s*\(/gi)].map((match) => {
  const open = (match.index ?? 0) + match[0].length
  return unquoted(sql.slice(open, closing(sql, open)))
})

/** Whether a CHECK lets the column be NULL: it says so first, or nothing in it asks for a value (a comparison with NULL passes). */
const takesNull = (check: string, column: string): boolean => new RegExp(`^\\s*${column}\\s+IS\\s+NULL\\s+OR\\b`, 'i').test(check) || !/\b(?:IS|COALESCE|IFNULL|TYPEOF)\b/i.test(check)

/** A value nobody holds, in the first column of the key that may take one: NULL, else a mark made of the row's own number. */
function parkOf(exprs: string[], columns: string[], info: Row[], checks: string[], conditions: string): UniqueKey['park'] {
  for (const column of columns) {
    const own = info.find((one) => one.name === column) as Row
    const mentioned = checks.filter((check) => word(column).test(check))
    // NULL may move the row under a key that holds only without a value, and coalesce() turns it into one another row can hold.
    // (A condition `IS NOT NULL` only lets the row out of its key.)
    const holds = word(column).test(conditions.replace(new RegExp(`\\b${column}\\s+IS\\s+NOT\\s+NULL\\b`, 'gi'), ' ')) || new RegExp(`(?:coalesce|ifnull)\\s*\\([^)]*${column}`, 'i').test(exprs.join(' '))
    if (!Number(own.notnull) && !holds && mentioned.every((check) => takesNull(check, column))) return { column, value: 'NULL' }
    // A CHECK may refuse a mark.
    if (mentioned.length) continue
    const type = String(own.type)
    if (/INT/i.test(type)) return { column, value: '-9000000000000000 - rowid' }
    if (type === '' || /CHAR|TEXT|CLOB/i.test(type)) return { column, value: "char(1) || 'parked ' || rowid" }
  }
  return null
}

// The pragmas are asked as tables, so that one trip to a side answers for every table of a part and their parents.
const NAMED = 'WITH t(name) AS (SELECT value FROM json_each(?) UNION SELECT k."table" FROM json_each(?) j, pragma_foreign_key_list(j.value) k)'
const named = (names: string[], sql: string): Stmt => stmt(`${NAMED} ${sql}`, [JSON.stringify(names), JSON.stringify(names)])
const columnsStmt = (names: string[]) => named(names, 'SELECT t.name AS tbl, c.name, c.type, c."notnull" FROM t, pragma_table_info(t.name) c ORDER BY t.name, c.cid')
const linksStmt = (names: string[]) => named(names, 'SELECT t.name AS tbl, k.id, k.seq, k."table", k."from", k."to" FROM t, pragma_foreign_key_list(t.name) k ORDER BY t.name, k.id, k.seq')
const keysStmt = (names: string[]) => named(names, 'SELECT t.name AS tbl, i.name AS idx, x.name, x.coll FROM t, pragma_index_list(t.name) i, pragma_index_xinfo(i.name) x WHERE i."unique" = 1 AND x."key" = 1 ORDER BY t.name, i.seq, x.seqno')
const masterStmt = stmt('SELECT type, name, tbl_name, sql FROM sqlite_master')

function groupBy(rows: Row[], column: string): Map<string, Row[]> {
  const groups = new Map<string, Row[]>()
  for (const row of rows) groups.set(String(row[column]), [...(groups.get(String(row[column])) ?? []), row])
  return groups
}

function tablesOf(master: MasterRow[], columnRows: Row[], linkRows: Row[], keyRows: Row[]): Table[] {
  const linksByTable = groupBy(linkRows, 'tbl')
  const keysByTable = groupBy(keyRows, 'tbl')
  return [...groupBy(columnRows, 'tbl')].map(([name, info]) => {
    const columns = info.map((column) => String(column.name))
    const checks = checkTexts(master.find((row) => row.type === 'table' && row.name === name)?.sql ?? '')
    const made = (index: string) => master.find((row) => row.type === 'index' && row.name === index)?.sql
    const conditions = [...groupBy(keysByTable.get(name) ?? [], 'idx').keys()].map((index) => unquoted(indexParts(made(index) ?? 'ON x()').where ?? '')).join(' ')
    const keys = [...groupBy(keysByTable.get(name) ?? [], 'idx')].map(([index, own]): UniqueKey => {
      const sql = made(index)
      // An index SQLite made for a constraint has no text of its own.
      const parts = sql ? indexParts(sql) : { exprs: own.map((column) => `${quoteIdent(String(column.name))} COLLATE ${String(column.coll)}`), where: null }
      const used = columns.filter((column) => parts.exprs.some((expr) => word(column).test(unquoted(expr))))
      const condition = unquoted(parts.where ?? '')
      const reads = columns.filter((column) => used.includes(column) || word(column).test(condition))
      return { ...parts, columns: used, reads, park: parkOf(parts.exprs, used, info, checks, conditions) }
    })
    const links = new Map<number, ForeignKey>()
    for (const row of linksByTable.get(name) ?? []) {
      const link = links.get(Number(row.id)) ?? { from: [], parent: String(row.table), to: [] }
      // Without a named column the link means the parent's primary key, which need not be its row number.
      if (row.to === null) throw new Stop('link_unnamed', name)
      link.from.push(String(row.from))
      link.to.push(String(row.to))
      links.set(Number(row.id), link)
    }
    return { name, rid: ridColumnFor(columns), columns, keys, links: [...links.values()] }
  })
}

/** Columns, unique keys and links of the named tables and of the tables they link to, in one batch. */
export async function loadTables(driver: SqlDriver, names: string[]): Promise<Table[]> {
  const [master, columns, links, keys] = await read(driver, [masterStmt, columnsStmt(names), linksStmt(names), keysStmt(names)])
  return tablesOf(master as unknown as MasterRow[], columns, links, keys)
}

/** The follower's tables, loaded when first needed, both sides at once; the source must have the same columns. */
export function schemaOf(source: SqlDriver, target: SqlDriver) {
  let master: MasterRow[] | null = null
  let tables: SchemaTable[] = []
  let order: string[] = []
  const known = new Map<string, Table>()
  /** Asked for by name: their parents are loaded too. */
  const complete = new Set<string>()
  /** `parents`: load what these link to as well. Without it, a table already seen is not asked for again. */
  const load = async (names: string[], parents = true): Promise<Table[]> => {
    const missing = names.filter((name) => !(parents ? complete : known).has(name))
    if (missing.length || !master) {
      const [mine, [theirs]] = await Promise.all([
        read(target, [...(master ? [] : [masterStmt]), columnsStmt(missing), linksStmt(missing), keysStmt(missing)]),
        read(source, [columnsStmt(missing)]),
      ])
      if (!master) {
        master = mine.shift() as unknown as MasterRow[]
        tables = planSchema(master).tables.filter((table) => !table.virtual)
        order = loadOrder(tables)
      }
      for (const name of missing) if (!order.includes(name)) throw new Stop('table_missing', name)
      const sourceColumns = groupBy(theirs, 'tbl')
      for (const table of tablesOf(master, mine[0], mine[1], mine[2])) {
        if ((sourceColumns.get(table.name) ?? []).map((column) => String(column.name)).join() !== table.columns.join()) throw new Stop('schema_differs', table.name)
        known.set(table.name, table)
      }
      for (const name of missing) complete.add(name)
    }
    return names.map((name) => known.get(name) as Table)
  }
  const linksTo = async (parent: string) => {
    const names = tables.filter((table) => new RegExp(`\\bREFERENCES\\s+["\`\\[]?${parent}\\b`, 'i').test(table.sql ?? '')).map((table) => table.name)
    return (await load(names, false)).flatMap((child) => child.links.filter((link) => link.parent === parent).map((link) => ({ child, link })))
  }
  return { get order() { return order }, load, linksTo }
}
export type Schema = ReturnType<typeof schemaOf>
