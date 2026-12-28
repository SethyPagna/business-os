// Minimal D1Compat shim over node:sqlite, matching the .prepare().bind().all()/
// .get()/.run() and .batch() shape importEngine.ts's D1Compat type expects.
// Named (@param) placeholders are rewritten to node:sqlite's positional/named
// support (better-sqlite3-style :param is what node:sqlite actually wants, so
// @param -> $param, which node:sqlite's DatabaseSync also accepts via bind object keys
// prefixed with $). We normalize by stripping the sigil and passing a plain object
// with matching keys using node:sqlite's named-parameter support ($ prefix).
const { createHash } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')

function rewriteSql(sql) {
  // node:sqlite supports $name / :name / @name natively for named params,
  // and the source already uses @name -- no rewrite needed, keep as-is.
  return sql
}

// node:sqlite's DatabaseSync requires the bind object to contain EXACTLY the
// named parameters referenced in the SQL text (extra keys throw "Unknown
// named parameter"). The real D1Compat (lib/db.ts's translate()) is
// permissive -- it scans the SQL for @name placeholders and looks each one
// up in the params object, silently ignoring anything the object has that
// the SQL doesn't reference (callers routinely spread a whole `data` object
// with extra bookkeeping keys like branch_id_explicit at call sites).
// Filtering down to just the placeholders the SQL actually contains
// reproduces that same permissive behavior on top of node:sqlite's stricter
// one.
function extractParamNames(sql) {
  const names = new Set()
  const re = /@(\w+)/g
  let m
  while ((m = re.exec(sql))) names.add(m[1])
  return names
}

const D1_MAX_BOUND_PARAMS = 100
// lib/db.ts's translate() tokenizer, kept identical (test-harness-bound-params-pure.cjs compares the two): it skips strings, quoted identifiers and comments, and binds each DISTINCT @name once.
const NAMED_PARAM_TOKENS = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\r\n]*|\/\*[\s\S]*?\*\/|@(\w+)|(\?\d*)/g

function boundParamCount(sql, params) {
  if (Array.isArray(params)) return params.length
  const names = new Set()
  for (const token of String(sql).matchAll(NAMED_PARAM_TOKENS)) if (token[1] !== undefined) names.add(token[1])
  return names.size
}

const isNamedParams = (value) => value !== null && typeof value === 'object' && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer)

class Stmt {
  constructor(db, sql) {
    this.db = db
    this.sql = rewriteSql(sql)
    this._stmt = db.prepare(this.sql)
    this._params = undefined
    this._paramNames = extractParamNames(this.sql)
  }
  // D1's bind(a, b, c) binds positionally; lib/db.ts's wrapper also takes one array or one @name object.
  bind(...args) {
    const [first] = args
    const single = args.length === 1 && (Array.isArray(first) || isNamedParams(first))
    this._params = single ? first : args.length === 0 || (args.length === 1 && first === undefined) ? undefined : args
    return this
  }
  _filter(params) {
    const out = {}
    for (const name of this._paramNames) out[name] = params[name] ?? null
    return out
  }
  // Real lib/db.ts's translate() accepts BOTH shapes (Record<string,
  // unknown> | unknown[]) -- an array is bound positionally, matching the
  // codebase's small number of genuinely `?`-placeholder queries (e.g.
  // routes/returns.ts's sale/sale_item lookups), while an object goes
  // through the existing @name filtering above for the far more common
  // named-placeholder style. Previously this harness only implemented the
  // object branch, so any query using `?` + an array silently got bound
  // against an empty `{}` (node:sqlite's DatabaseSync tolerates a bind
  // object with no matching positional params instead of throwing,
  // meaning this failed quietly by returning no/wrong rows rather than an
  // obvious error) -- caught by test-returns-batch-restock-pure.cjs, the
  // first harness test to exercise a full route through `?`-based sale
  // lookups end-to-end rather than just a table's own migrations/pure
  // helpers. node:sqlite's StatementSync takes positional params as
  // separate arguments, not as an array, hence the spread below.
  _args(params) {
    const p = params ?? this._params ?? {}
    // D1 refuses a statement that binds more than 100 values.
    const bound = boundParamCount(this.sql, p)
    if (bound > D1_MAX_BOUND_PARAMS) throw new Error(`too many SQL variables: ${bound} bound, D1 allows ${D1_MAX_BOUND_PARAMS}`)
    return Array.isArray(p) ? p : [this._filter(p)]
  }
  all(params) {
    return this._stmt.all(...this._args(params))
  }
  get(params) {
    return this._stmt.get(...this._args(params))
  }
  run(params) {
    // Real D1 reports meta.changes as every row the statement wrote INCLUDING the rows its triggers wrote; node:sqlite's run().changes is the statement's own rows only.
    // A test that needs D1's number calls D1Compat.countTriggerRows().
    const total = this.db.__d1TriggerRows === true
    const before = total ? this.db.prepare('SELECT total_changes() AS n').get().n : 0
    const info = this._stmt.run(...this._args(params))
    const changes = total ? this.db.prepare('SELECT total_changes() AS n').get().n - before : info.changes
    return { success: true, meta: { last_row_id: info.lastInsertRowid, changes } }
  }
}

class D1Compat {
  constructor(db) {
    this.db = db
    // Mirrors lib/db.ts's D1Compat.staging: the import-staging DB handle,
    // defaulting to THIS db so the single in-memory database the harness
    // builds holds every table. Production points it at a separate D1.
    this.staging = this
  }
  prepare(sql) {
    return new Stmt(this.db, sql)
  }
  /** From now on meta.changes counts trigger-written rows, as D1's does. */
  countTriggerRows() {
    this.db.__d1TriggerRows = true
    return this
  }
  async batch(items) {
    const results = []
    // Real D1 batch() is one transaction: a thrown statement rolls every
    // earlier statement back. The old harness loop committed each statement
    // independently, so it could not prove the atomicity that production
    // relies on for sales, stock, and reference-data cascades.
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const item of items) {
        // Route through Stmt so batched statements get the SAME @name
        // filtering single statements already get.
        //
        // This used to hand `item.params` straight to node:sqlite, which
        // throws on any named parameter the SQL does not reference
        // ("Unknown named parameter 'received_date'"). Production does not
        // behave that way: lib/db.ts's batch() runs every statement through
        // translate(), which binds only the values the SQL actually names, so
        // a params object carrying extra keys is perfectly valid there. The
        // harness was therefore stricter than the real thing and failed a
        // write path that works in production -- the worst kind of test
        // infrastructure bug, because it accuses correct code.
        const stmt = new Stmt(this.db, item.sql)
        // Real D1 batch() answers a SELECT the same as a standalone
        // prepare().all() would -- rows land on the result's `.results`
        // array (see lib/db.ts's batch()/D1Result). node:sqlite's own
        // StatementSync.run() never returns rows even for a SELECT (it only
        // answers changes/lastInsertRowid), so routing a read statement
        // through Stmt.run() here would silently hand every caller of
        // db.batch([...reads]) (e.g. familyPagination.ts's COUNT + page
        // query) an empty result set instead of failing loudly -- caught
        // when familyPagination.ts moved from two prepare().get()/.all()
        // calls to one db.batch() round trip.
        const isRead = /^\s*(SELECT|WITH)\b/i.test(item.sql)
        let info
        if (isRead) {
          info = { success: true, results: stmt.all(item.params || {}), meta: { changes: 0 } }
        } else if (stmt._stmt.columns().length > 0) {
          const before = this.db.prepare('SELECT total_changes() AS n').get().n
          const rows = stmt.all(item.params || {})
          const meta = this.db.prepare('SELECT total_changes() - ? AS changes, last_insert_rowid() AS last_row_id').get(before)
          info = { success: true, results: rows, meta }
        } else {
          info = stmt.run(item.params || {})
        }
        results.push(info)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return results
  }
  exec(sql) {
    this.db.exec(sql)
  }
}

function build(migrationSqls) {
  const raw = new DatabaseSync(':memory:')
  raw.exec('PRAGMA foreign_keys = OFF;')
  for (const sql of migrationSqls) {
    raw.exec(sql)
  }
  return raw
}

// Applying every migration takes about two seconds, and some tests open a database for each of a hundred checks. From the second call with the same
// files on, a call gets SQLite's own exact copy (VACUUM INTO) of a database nobody else uses. What a
// migration drew at random or took from the clock is the same in all copies. test-harness-database-copy-pure.cjs compares the two.
const seen = new Map()
let copies = 0
function openRaw(migrationSqls) {
  const key = migrationSqls.reduce((hash, sql) => hash.update(sql).update('\0'), createHash('sha1')).digest('hex')
  if (!seen.has(key)) { seen.set(key, null); return build(migrationSqls) }
  if (!seen.get(key)) seen.set(key, build(migrationSqls))
  const place = `file:/database-copy-${++copies}?vfs=memdb`
  const raw = new DatabaseSync(place)
  seen.get(key).exec(`VACUUM INTO '${place}'`)
  raw.exec('PRAGMA foreign_keys = OFF;')
  return raw
}

function openDb(migrationSqls) {
  const raw = openRaw(migrationSqls)
  // D1 parses with expression depth 100; node:sqlite defaults to 1000, which hid a Resolve 500.
  raw.limits.exprDepth = 100
  return new D1Compat(raw)
}

module.exports = { openDb, D1Compat, boundParamCount, NAMED_PARAM_TOKENS, D1_MAX_BOUND_PARAMS }
