// Owner ask N6, clause 3: a SUPPLIER return is goods going back to a supplier.
// No customer money moves. It must never be counted, anywhere, into a figure a
// customer-facing stat calls a refund.
//
// It was, in exactly one place: compat.ts's dashboard summary tile
// (today_return_count / today_return_usd) filtered on the date and the status
// but NOT on return_scope, so every supplier return in the window was added to
// what the Dashboard renders as customer refunds. Every sibling returns
// aggregate in the codebase already carried the predicate.
//
// This test runs the REAL query text lifted out of compat.ts (so it cannot
// drift from what ships) and carries two positive controls:
//   * the fixture control -- the same SQL with the scope line removed really
//     does return the supplier return, so the fixture discriminates;
//   * the sweep control -- the source sweep is re-run over a MUTATED copy of
//     compat.ts with the predicate deleted, and must go red. A sweep that
//     cannot fail is not a sweep.
//
// Run (from cloudflare/): node scripts/test-returns-activity-scope-pure.cjs
const assert = require('node:assert/strict')
const { execSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Database = require('better-sqlite3')

const SRC = path.join(__dirname, '..', 'src')
const read = (...p) => fs.readFileSync(path.join(SRC, ...p), 'utf8')

// The real local-day window helper, transpiled -- not a re-spelling of it.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'returns-scope-'))
fs.writeFileSync(path.join(tmpDir, 'businessDateWindow.ts'), read('lib', 'businessDateWindow.ts'))
const tscBin = path.join(__dirname, '..', 'node_modules', 'typescript', 'bin', 'tsc')
execSync(`node ${tscBin} --module commonjs --target es2020 --outDir ${tmpDir} ${path.join(tmpDir, 'businessDateWindow.ts')}`, { stdio: 'inherit' })
const win = require(path.join(tmpDir, 'businessDateWindow.js'))

let passed = 0
const check = (label, cond) => { assert.ok(cond, label); passed++; console.log(`PASS ${label}`) }

const compat = read('routes', 'compat.ts')

// The shipped rule for a return whose sale was cancelled, lifted out of salesAnalytics.ts.
const saleCancelledBody = read('lib', 'salesAnalytics.ts').match(/export function returnSaleCancelledSql\(returns: string\): string \{([\s\S]*?)\n\}/)
if (!saleCancelledBody) throw new Error('returnSaleCancelledSql not found in lib/salesAnalytics.ts')
const saleCancelledSql = new Function('returns', saleCancelledBody[1])

// ---- 1. Lift the shipped query out of compat.ts ----------------------------
function todayReturnsSql(source) {
  const marker = 'SELECT COUNT(*) AS count, COALESCE(SUM(total_refund_usd), 0) AS total_usd'
  const at = source.indexOf(marker)
  if (at < 0) throw new Error('compat.ts dashboard-summary returns query not found')
  const templateStart = source.lastIndexOf('db.prepare(`', at)
  if (templateStart < 0) throw new Error('compat.ts returns query is not inside db.prepare template SQL')
  let templateEnd = -1
  for (let index = at; index < source.length; index += 1) {
    if (source[index] === '`' && source[index - 1] !== '\\') { templateEnd = index; break }
  }
  if (templateEnd < 0) throw new Error('compat.ts dashboard-summary returns SQL template is unterminated')
  return source.slice(at, templateEnd)
    // This fixture exercises full-day return scope. The timed handler suite
    // separately executes dashboardRangeClause and the shared snapshot.
    .replace("${dashboardRangeClause('returns', range)}",
      win.localDateRangeClause('returns.created_at'))
    .replace("${saleBranchClause('returns')}", '')
    .replace("${returnSaleCancelledSql('returns')}", saleCancelledSql('returns'))
    .trim()
}
const shipped = todayReturnsSql(compat)
check('the shipped dashboard-summary returns query scopes to CUSTOMER returns',
  /COALESCE\(return_scope, 'customer'\) = 'customer'/.test(shipped))

const db = new Database(':memory:')
db.exec(`CREATE TABLE returns (id INTEGER PRIMARY KEY, created_at TEXT, status TEXT, return_scope TEXT, total_refund_usd REAL, branch_id INTEGER, sale_id INTEGER);
  CREATE TABLE sales (id INTEGER PRIMARY KEY, sale_status TEXT); INSERT INTO sales VALUES (1, 'completed'), (2, 'cancelled');`)
const ins = db.prepare('INSERT INTO returns (id, created_at, status, return_scope, total_refund_usd, branch_id, sale_id) VALUES (?,?,?,?,?,?,?)')
ins.run(1, '2026-08-10 05:00:00', 'completed', 'customer', 25, 1, 1)      // a real customer refund
ins.run(2, '2026-08-10 05:00:00', 'completed', 'supplier', 50, 1, null)   // goods back to a supplier -- no customer money
ins.run(3, '2026-08-10 05:00:00', 'cancelled', 'customer', 10, 1, 1)      // voided return
ins.run(4, '2026-09-10 05:00:00', 'completed', 'customer', 99, 1, 1)      // outside the window
ins.run(5, '2026-08-10 05:00:00', 'completed', 'customer', 12.5, 1, 2)    // its sale was cancelled later
const P = { startDate: '2026-08-01', endDate: '2026-08-31' }

const got = db.prepare(shipped).get(P)
check(`the shipped query reports only the customer refund (${got.count} x $${got.total_usd})`,
  got.count === 1 && got.total_usd === 25)

// FIXTURE POSITIVE CONTROL: the pre-fix query, same rows.
const preFix = shipped.replace(/\s*AND COALESCE\(return_scope, 'customer'\) = 'customer'/, '')
check('POSITIVE CONTROL: the scope line really is what changes the answer', preFix !== shipped)
const before = db.prepare(preFix).get(P)
check(`POSITIVE CONTROL: without it the supplier return is counted as a customer refund (${before.count} x $${before.total_usd})`,
  before.count === 2 && before.total_usd === 75)
const withCancelledSale = db.prepare(shipped.replace(`AND NOT ${saleCancelledSql('returns')}`, '')).get(P)
check(`POSITIVE CONTROL: without the cancelled-sale line that refund is counted too (${withCancelledSale.count} x $${withCancelledSale.total_usd})`,
  withCancelledSale.count === 2 && withCancelledSale.total_usd === 37.5)

// ---- 2. Sweep every refund aggregate in the codebase -----------------------
// A statement qualifies if it sums total_refund_usd out of `returns`. It
// passes if its own text carries the predicate, or if the WHERE fragment it
// interpolates is built with it (the indirect sites below are resolved by
// reading that fragment's own definition, not by trusting a name).
const INDIRECT = {
  'routes/reports.ts': /const base = `COALESCE\(return_scope, 'customer'\) = 'customer'/,
  'routes/returns.ts': /`COALESCE\(return_scope, 'customer'\) = @scope`/,
}
function offenders(files) {
  const bad = []
  for (const [rel, source] of Object.entries(files)) {
    const indirectOk = INDIRECT[rel] ? INDIRECT[rel].test(source) : false
    const re = /SUM\(total_refund_usd\)/g
    let m
    while ((m = re.exec(source))) {
      const from = source.lastIndexOf('`', m.index)
      const stmt = source.slice(from < 0 ? 0 : from, Math.min(source.length, m.index + 900))
      if (!/FROM returns/.test(stmt)) continue
      const whereOnly = stmt.slice(stmt.indexOf('FROM returns'))
      if (/return_scope/.test(whereOnly)) continue
      if (indirectOk && /\$\{(base|where)\}/.test(whereOnly)) continue
      bad.push(`${rel}@${m.index}`)
    }
  }
  return bad
}
const FILES = {
  'routes/compat.ts': compat,
  'routes/reports.ts': read('routes', 'reports.ts'),
  'routes/returns.ts': read('routes', 'returns.ts'),
  'routes/sales.ts': read('routes', 'sales.ts'),
}
const found = offenders(FILES)
check(`no refund aggregate anywhere is missing its scope predicate (${Object.keys(FILES).length} files swept; offenders: ${JSON.stringify(found)})`,
  found.length === 0)
check('the sweep looked at real statements, not an empty set',
  Object.values(FILES).reduce((n, s) => n + (s.match(/SUM\(total_refund_usd\)/g) || []).length, 0) >= 4)
check('sales list reads scoped non-cancelled customer return rows for exact-decimal accumulation',
  /SELECT id,sale_id,total_refund_usd,total_refund_khr,[\s\S]*?FROM returns[\s\S]*?COALESCE\(status, 'completed'\) != 'cancelled'[\s\S]*?COALESCE\(return_scope, 'customer'\) = 'customer'/.test(FILES['routes/sales.ts']))
check('sales list accumulates each saved refund through the exact money reader',
  /for\s*\(const row of refundRows\)\s*\{[\s\S]*?\.add\(stripMoney\(row,'total_refund_usd'\)\)/.test(FILES['routes/sales.ts']))

// SWEEP POSITIVE CONTROL: delete the predicate from a copy and re-sweep.
const mutated = {
  ...FILES,
  'routes/compat.ts': compat
    .replace("        AND COALESCE(return_scope, 'customer') = 'customer'\r\n", '')
    .replace("        AND COALESCE(return_scope, 'customer') = 'customer'\n", ''),
}
check('POSITIVE CONTROL: the mutation actually removed the line', mutated['routes/compat.ts'].length < compat.length)
check(`POSITIVE CONTROL: the sweep goes RED on the pre-fix source, so it can see what it forbids (${JSON.stringify(offenders(mutated))})`,
  offenders(mutated).length === 1)

// ---- 3. The activity/kernel boundary --------------------------------------
// The tile is RETURN-DATE activity. The kernel reverses a refund in its SALE's
// bucket. Both are correct answers to different questions and neither may be
// subtracted from the other -- pinned here as the comment that says so,
// because the number itself cannot carry the warning.
check('compat.ts names the dashboard returns tile as return-date ACTIVITY, not a revenue reversal',
  /RETURN-DATE ACTIVITY, customer scope only/.test(compat)
  && /nothing may subtract it from a revenue figure/.test(compat))

// SIBLING PARITY. compat.ts is not the only route that answers "what came
// back", and a warning that lives on one of four identical queries is a
// warning the next reader will not find. Every route that sums refunds by
// RETURN date carries the same note, in the same words, so the boundary is
// stated wherever the mistake is available to make.
const ACTIVITY_SURFACES = {
  'routes/returns.ts': 'the Returns page report',
  'routes/reports.ts': 'the Reports Overview returns block',
  'routes/sales.ts': 'the Sales stats strip',
}
for (const [file, what] of Object.entries(ACTIVITY_SURFACES)) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8')
  check(`${file} names ${what} as RETURN-DATE ACTIVITY and forbids the subtraction`,
    /RETURN-DATE ACTIVITY, not a revenue term/.test(src)
    && /subtract this from a revenue, profit or collected figure/.test(src)
    && /SalesTotals\.refund_usd/.test(src))
}

console.log(`\nALL ${passed} CHECKS PASSED`)
