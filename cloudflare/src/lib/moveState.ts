// The database move's own tables on a database that follows. Text values only; compare a stored number as CAST(value AS REAL).

import { stmt, type SqlDriver } from './sql/driver'

export const MOVE_STATE_TABLE = '_move_state'
/** The rows a follower has not finished while a tail is applied in parts. */
export const MOVE_TAIL_TABLE = '_move_tail'

/** Made once, when a side is prepared to follow; an apply does not look for them. */
export async function ensureMoveState(driver: SqlDriver): Promise<void> {
  await driver.atomic([
    stmt(`CREATE TABLE IF NOT EXISTS ${MOVE_STATE_TABLE}(key TEXT PRIMARY KEY, value TEXT NOT NULL)`),
    stmt(`CREATE TABLE IF NOT EXISTS ${MOVE_TAIL_TABLE}(tbl TEXT NOT NULL, rid INTEGER NOT NULL, PRIMARY KEY(tbl,rid))`),
  ])
}
