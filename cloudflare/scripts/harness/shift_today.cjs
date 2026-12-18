// "Today's shift" for a SQLite test fixture that must give the same result at any hour.
//
// A same-day shift cannot open before Cambodia midnight (17:00Z), so in the first
// minutes of the Cambodia day there is less real time than the fixture's records
// need. The records are therefore placed on a scale fixed once, when the shift is
// opened: whole minutes when the day is old enough, squeezed (same order, same
// proportions) when it is not, and always strictly before now. A shift that is
// still open reads up to now, so a record in the future would be missed by it.
const OPEN_BACK_MINUTES = 60
const MIN_ELAPSED_SECONDS = 15

const sleepSeconds = (seconds) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.ceil(seconds * 1000))

/**
 * Backdates shift `shiftId` to an hour ago (never before today's Cambodia midnight, so
 * it stays a same-day shift) and returns { openedAt, at }, where at(minutes) is the
 * SQLite timestamp of that many minutes into the shift. `spanMinutes` is the latest
 * minute the caller will ask for.
 */
function openShiftToday(sql, shiftId, spanMinutes = 40) {
  const openedExpr = `max(datetime('now','-${OPEN_BACK_MINUTES} minutes'), datetime(date('now','+7 hours'),'-7 hours','+1 seconds'))`
  const elapsedOf = (openedAt) => sql.prepare("SELECT (julianday('now') - julianday(?)) * 86400 AS s").get(openedAt).s
  sql.prepare(`UPDATE shift_sessions SET opened_at = ${openedExpr}, business_date = date(${openedExpr}, '+7 hours') WHERE id=?`).run(shiftId)
  const openedAt = sql.prepare('SELECT opened_at FROM shift_sessions WHERE id=?').get(shiftId).opened_at
  const early = MIN_ELAPSED_SECONDS - elapsedOf(openedAt)
  if (early > 0) sleepSeconds(early)
  const scale = Math.min(1, Math.max(0, elapsedOf(openedAt) - 5) / (spanMinutes * 60))
  const at = (minutes) => sql.prepare("SELECT datetime(?, '+' || ? || ' seconds') v").get(openedAt, Math.floor(minutes * 60 * scale)).v
  return { openedAt, at }
}

/**
 * The ISO opening time of a shift registered `backMs` ago today, never before today's Cambodia midnight (a row before it is yesterday's
 * shift). In the first 1.5 seconds of the day it waits, so the opening is never in the future.
 */
function todayOpeningIso(backMs = 60_000) {
  const dayMs = 86400e3
  const midnight = Math.floor((Date.now() + 7 * 3600e3) / dayMs) * dayMs - 7 * 3600e3
  const wait = midnight + 1500 - Date.now()
  if (wait > 0) sleepSeconds(wait / 1000)
  return new Date(Math.max(Date.now() - backMs, midnight + 1000)).toISOString()
}

module.exports = { openShiftToday, todayOpeningIso }
