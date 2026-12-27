// The shop's own triggers on a database that follows: gated once, never dropped from the list. A gated trigger does nothing
// while the follower applies (apply_pass = 1) and everything it did before otherwise. Nothing in the Worker calls this yet.
//
// The list is the schema itself. A trigger is, by its text:
//   search  it names a virtual table: keeps firing, or the search tables would not follow.
//   permit  its whole body refuses a write without the stock permit: keeps its text, the applying batch carries the permit.
//   gated   everything else.

import { CopyRefusal, planSchema, quoteIdent, type MasterRow, type SchemaObject } from './dbCopyCore'
import { MOVE_ROUTE_TABLE, NOT_APPLYING, type GroupOptions } from './moveCapture'
import { ensureMoveState, MOVE_STATE_TABLE } from './moveState'
import { stmt, type SqlDriver } from './sql/driver'
import { SqlError } from './sql/errors'

export type TriggerClass = 'search' | 'permit' | 'gated'

const WITH_WHEN = `WHEN ${NOT_APPLYING} AND (`
const ALONE = `WHEN ${NOT_APPLYING} `

/** Same length, with the matches turned into spaces, so that a position in it is a position in the text. */
const blank = (sql: string, parts: RegExp): string => sql.replace(parts, (match) => ' '.repeat(match.length))
const COMMENTS_AND_TEXTS = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g
const ALL_QUOTED = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]/g

function bodyStart(sql: string): number {
  const at = blank(sql, ALL_QUOTED).search(/\bBEGIN\b/i)
  if (at < 0) throw new CopyRefusal('move_trigger_unreadable')
  return at
}

export function gate(sql: string): string {
  const begin = bodyStart(sql)
  const when = blank(sql, ALL_QUOTED).slice(0, begin).search(/\bWHEN\b/i)
  return when < 0 ? sql.slice(0, begin) + ALONE + sql.slice(begin) : `${sql.slice(0, when)}${WITH_WHEN}${sql.slice(when + 4, begin)})${sql.slice(begin)}`
}

/** The text as it was before `gate`; a text without the gate is returned as it is. */
export function ungate(sql: string): string {
  const at = sql.indexOf(WITH_WHEN)
  if (at < 0) return sql.replace(ALONE, '')
  const begin = bodyStart(sql)
  if (sql[begin - 1] !== ')') throw new CopyRefusal('move_trigger_unreadable')
  return `${sql.slice(0, at)}WHEN${sql.slice(at + WITH_WHEN.length, begin - 1)}${sql.slice(begin)}`
}

const PERMIT_BODY = /^\s*SELECT\s+RAISE\s*\(\s*ABORT\s*,\s*'stock_transaction_required'\s*\)\s*;?\s*$/i
const WRITE_TARGET = /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|DELETE\s+FROM|UPDATE(?:\s+OR\s+\w+)?)\s+["`[]?(\w+)/gi

export function classOfTrigger(trigger: Pick<SchemaObject, 'sql' | 'table'>, virtualTables: readonly string[]): TriggerClass {
  const words = blank(trigger.sql, COMMENTS_AND_TEXTS)
  const begin = bodyStart(trigger.sql)
  if (virtualTables.some((name) => new RegExp(`\\b${name}\\b`, 'i').test(words))) {
    for (const match of words.slice(begin).matchAll(WRITE_TARGET)) {
      // "DO UPDATE SET" writes the table of its INSERT, which this loop has seen.
      if (!/^SET$/i.test(match[1]) && !virtualTables.includes(match[1])) throw new CopyRefusal('move_search_trigger_writes', trigger.table)
    }
    return 'search'
  }
  const body = trigger.sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ').replace(/^[\s\S]*?\bBEGIN\b/i, '').replace(/\bEND\s*;?\s*$/i, '')
  return PERMIT_BODY.test(body) ? 'permit' : 'gated'
}

export interface ShopTrigger extends SchemaObject { cls: TriggerClass }

async function rows<R>(driver: SqlDriver, sql: string): Promise<R[]> {
  const [result] = await driver.independent([stmt(sql)])
  if (result instanceof SqlError) throw result
  return result.rows as R[]
}

/** Every trigger of the shop with its class; the move's own are not among them. */
export async function shopTriggers(driver: SqlDriver): Promise<ShopTrigger[]> {
  const plan = planSchema(await rows<MasterRow>(driver, 'SELECT type, name, tbl_name, sql FROM sqlite_master'))
  const virtual = plan.tables.filter((table) => table.virtual).map((table) => table.name)
  return plan.triggers.map((trigger) => ({ ...trigger, cls: classOfTrigger({ table: trigger.table, sql: ungate(trigger.sql) }, virtual) }))
}

/** The text a trigger of this class has on a side that follows or has followed. */
export const textOnFollower = (trigger: ShopTrigger): string => (trigger.cls === 'gated' ? gate(ungate(trigger.sql)) : ungate(trigger.sql))

// A side takes no saves in these phases only; the shop's rules are silenced nowhere else.
const takesNoSaves = `SELECT CASE WHEN EXISTS(SELECT 1 FROM ${MOVE_ROUTE_TABLE} WHERE id=1 AND phase IN ('follower','left','returning')) THEN 1 ELSE json_extract('[1]','$[move_side_takes_saves]') END`

/**
 * Makes the triggers that are not yet as asked, one table per transaction; call it again after a cut. `original` gives back
 * exactly the text of before. `_move_state.gated` is 1 only once all are gated.
 */
export async function setTriggerGates(driver: SqlDriver, mode: 'gated' | 'original', options: GroupOptions = {}): Promise<{ changed: number }> {
  const found = await rows<{ name: string }>(driver, `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('${MOVE_ROUTE_TABLE}','${MOVE_STATE_TABLE}')`)
  const tables = new Set(found.map((row) => row.name))
  if (mode === 'gated') {
    if (!tables.has(MOVE_ROUTE_TABLE)) throw new CopyRefusal('move_route_missing')
    const [route] = await rows<{ phase: string }>(driver, `SELECT phase FROM ${MOVE_ROUTE_TABLE} WHERE id=1`)
    if (!route || !['follower', 'left', 'returning'].includes(route.phase)) throw new CopyRefusal('move_side_takes_saves')
    await ensureMoveState(driver)
  }
  const all = await shopTriggers(driver)
  // The table name is written out: the daily-totals write scan reads an interpolated one as a write to any table.
  const state = (value: '0' | '1') => stmt(`INSERT INTO _move_state(key,value) VALUES('gated','${value}') ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
  if (mode === 'gated' || tables.has(MOVE_STATE_TABLE)) await driver.atomic([state('0')])
  const byTable = new Map<string, Array<{ name: string; sql: string }>>()
  for (const trigger of all) {
    const want = mode === 'gated' ? textOnFollower(trigger) : ungate(trigger.sql)
    if (want !== trigger.sql) byTable.set(trigger.table, [...(byTable.get(trigger.table) ?? []), { name: trigger.name, sql: want }])
  }
  let changed = 0
  let first = true
  for (const triggers of byTable.values()) {
    if (!first && options.pauseMs) await new Promise((resolve) => setTimeout(resolve, options.pauseMs))
    first = false
    await driver.atomic([
      ...(mode === 'gated' ? [stmt(takesNoSaves)] : []),
      ...triggers.flatMap((trigger) => [stmt(`DROP TRIGGER ${quoteIdent(trigger.name)}`), stmt(trigger.sql)]),
    ])
    changed += triggers.length
  }
  if (mode === 'gated') await driver.atomic([stmt(takesNoSaves), state('1')])
  return { changed }
}
