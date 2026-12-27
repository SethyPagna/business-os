import { getDb } from '../../src/lib/db'
import type { ConsoleEnv } from './env'

export type Gate = { bucket: string; key: string; max: number; windowMs: number }

// One row per bucket and key, so a full limit costs one row to read however long it is attacked.
// The window is fixed: it opens at the first try and ends windowMs later.
export async function retryAfter(env: ConsoleEnv, gate: Gate): Promise<number> {
  const now = Date.now()
  const row = await getDb(env).prepare('SELECT window_start, count FROM rate_counters WHERE bucket = @bucket AND client_key = @key')
    .get<{ window_start: number; count: number }>({ bucket: gate.bucket, key: gate.key })
  if (!row || row.window_start <= now - gate.windowMs || row.count < gate.max) return 0
  return Math.ceil((row.window_start + gate.windowMs - now) / 1000)
}

// Counts one try in a single statement, so parallel tries cannot share the last slot.
// Returns the window the try was counted in, or null when the limit is reached.
export async function takeSlot(env: ConsoleEnv, gate: Gate): Promise<number | null> {
  const now = Date.now()
  const row = await getDb(env).prepare(`
    INSERT INTO rate_counters (bucket, client_key, window_start, count) VALUES (@bucket, @key, @now, 1)
    ON CONFLICT(bucket, client_key) DO UPDATE SET
      count = CASE WHEN window_start <= @cut THEN 1 ELSE count + 1 END,
      window_start = CASE WHEN window_start <= @cut THEN @now ELSE window_start END
    WHERE window_start <= @cut OR count < @max
    RETURNING window_start
  `).get<{ window_start: number }>({ bucket: gate.bucket, key: gate.key, now, cut: now - gate.windowMs, max: gate.max })
  return row ? row.window_start : null
}

// The same count as one statement of a batch, taken only when `where` holds there.
export function countStatement(gate: Gate, now: number, where: { sql: string; params: Record<string, unknown> }) {
  return {
    sql: `INSERT INTO rate_counters (bucket, client_key, window_start, count) SELECT @bucket, @key, @now, 1 WHERE ${where.sql}
      ON CONFLICT(bucket, client_key) DO UPDATE SET
        count = CASE WHEN window_start <= @cut THEN 1 ELSE count + 1 END,
        window_start = CASE WHEN window_start <= @cut THEN @now ELSE window_start END`,
    params: { bucket: gate.bucket, key: gate.key, now, cut: now - gate.windowMs, ...where.params },
  }
}

export async function giveSlotBack(env: ConsoleEnv, gate: Gate, windowStart: number): Promise<void> {
  await getDb(env).prepare('UPDATE rate_counters SET count = count - 1 WHERE bucket = @bucket AND client_key = @key AND window_start = @windowStart AND count > 0')
    .run({ bucket: gate.bucket, key: gate.key, windowStart })
}
