'use strict'
// A clock the test sets: Date in this process and 'now' / CURRENT_TIMESTAMP in every SQL text (schema, triggers and Worker) read it.
// Require it before any other harness: the database functions are replaced when it loads.
const { DatabaseSync } = require('node:sqlite')

const RealDate = Date
const clock = { ms: RealDate.UTC(2026, 11, 10, 1, 0, 0) }
globalThis.Date = class SetDate extends RealDate {
  constructor(...args) { if (args.length) super(...args); else super(clock.ms) }
  static now() { return clock.ms }
}
const known = new WeakSet()
const rewrite = (text) => text.replace(/'now'/g, 'set_now()').replace(/\bCURRENT_TIMESTAMP\b(?!')/g, '(datetime(set_now()))')
const { prepare, exec } = DatabaseSync.prototype
function ready(db) {
  if (known.has(db)) return
  known.add(db)
  db.function('set_now', () => new RealDate(clock.ms).toISOString().replace('T', ' ').replace('Z', ''))
}
DatabaseSync.prototype.prepare = function (text) { ready(this); return prepare.call(this, rewrite(text)) }
DatabaseSync.prototype.exec = function (text) { ready(this); return exec.call(this, rewrite(text)) }

/** 'DD HH:MM' of December 2026 in Cambodia (UTC+7). */
clock.at = (text) => {
  const [, day, hour, minute] = /^(\d\d) (\d\d):(\d\d)$/.exec(text)
  clock.ms = RealDate.UTC(2026, 11, Number(day), Number(hour) - 7, Number(minute))
}
clock.tick = (seconds) => { clock.ms += seconds * 1000 }
clock.iso = () => new RealDate(clock.ms).toISOString()
module.exports = clock
