// The one place of the database move's own state on a database. Text values only; compare a stored number as CAST(value AS REAL).

import { stmt, type SqlDriver } from './sql/driver'

export const MOVE_STATE_TABLE = '_move_state'

export async function ensureMoveState(driver: SqlDriver): Promise<void> {
  await driver.atomic([stmt(`CREATE TABLE IF NOT EXISTS ${MOVE_STATE_TABLE}(key TEXT PRIMARY KEY, value TEXT NOT NULL)`)])
}
