// What the follower of the database move reads of a schema: its tables' columns, the unique keys with what each old
// holder of a value can be given instead, and the links between tables. Nothing here writes.

import { loadOrder, planSchema, quoteIdent, ridColumnFor, type MasterRow } from './dbCopyCore'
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
export async function schemaOf(source: SqlDriver, target: SqlDriver) {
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
export type Schema = Awaited<ReturnType<typeof schemaOf>>
