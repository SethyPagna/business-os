'use strict'
// The stored day as ROWS (lib/salesDailyRows.ts) is only right if SQL's SUM plus the remainder rule equals the kernel's exact sum. This test builds randomised and adversarial
// stored days (cents, 4 places, 17-digit decimals, riel over five rates, legacy pro-rata fractions, negatives, zeros, an empty day, two branches and the no-branch key),
// inserts their rows into SQLite through the production insert shape (one JSON parameter, json_each), and proves for the whole window and for each branch that
//   - every one of the 31 money keys, the eight counters, rows/legacy/psc,
//   - every group (payment, branch, hour, customer): sales, the five sums, the label,
//   - every product: quantity, line sales, cost, units, missing costs, sales, first line, last name,
//   - and the finished day row of every day and branch
// equal foldStoredDays over the same payloads (the oracle: the kernel's own text sums). Every row obeys q = floor(value x 10^4) with a remainder in [0, 1).
// Mutants, each required to turn it red: remainders dropped, floor toward zero, a product row keyed without its branch, a group label without the voided rule (two forms).
// Also: what an integer too large for SQLite's 64-bit SUM does.
// Run (from cloudflare/): node scripts/test-sales-daily-rows-exact-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { DatabaseSync } = require('node:sqlite')
const { createLoader, SRC } = require('./harness/sales-daily-load.cjs')

const loader = createLoader(new Map([[path.normalize(path.join(SRC, 'lib/db.ts')), { getDb: () => { throw new Error('this test reads no database') } }]]))
const A = loader.src('lib/salesAnalytics.ts')
const T = loader.src('lib/salesDailyTotals.ts')
const P = loader.src('lib/salesDailyPayload.ts')
const E = loader.src('lib/reportMoneyPrecision.ts')
const ROWS_FILE = path.join(SRC, 'lib/salesDailyRows.ts')
const R = loader.src('lib/salesDailyRows.ts')

let passed = 0
const check = (name, run) => { run(); passed += 1; console.log(`PASS ${name}`) }
function rng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296 } }

// ---- adversarial stored days --------------------------------------------------------------------------------------------------------------------------------
const RATES = ['4100', '4087', '4093', '4000', '4105.5']
const dec = (s) => E.ReportExactDecimal.recorded(s)
function valueText(next) {
  const k = next(), sign = next() < 0.1 ? '-' : ''
  const one = () => {
    if (k < 0.04) return dec('0')
    if (k < 0.3) return dec(sign + (next() * 500).toFixed(2))
    if (k < 0.45) return dec(sign + (next() * 500).toFixed(4))
    if (k < 0.55) return dec(String(next() * 300))
    if (k < 0.8) return dec(sign + String(Math.round(next() * 400) * 100)).divide(dec(RATES[Math.floor(next() * RATES.length)]))
    return dec(sign + (next() * 50).toFixed(2)).multiply(dec((next() * 300).toFixed(2))).divide(dec((1 + next() * 300).toFixed(2)))
  }
  const sum = new T.SalesDailyExactSum()
  for (let n = 1 + Math.floor(next() * 5); n > 0; n -= 1) sum.add(one())
  return sum.text()
}
const LABELS = ['Cash', 'ABA', 'Sok', 'Dara\tTab', 'Mony', 'ក្រុមហ៊ុន', '']
const NAMES = ['Soap', 'Cream', 'Oil', 'Mask', 'Loose gift', 'ឈ្មោះ', '']
function makeDays(seed, dayCount) {
  const next = rng(seed)
  const pick = (list) => list[Math.floor(next() * list.length)]
  let saleId = 1000, lineId = 1
  const days = []
  for (let n = 0; n < dayCount; n += 1) {
    const day = `2026-${String(1 + Math.floor(n / 28)).padStart(2, '0')}-${String(1 + (n % 28)).padStart(2, '0')}`
    if (n === 3) { days.push([day, { v: 1, branches: {} }]); continue }
    const branches = {}
    for (const branch of ['0', '1', '2'].filter((b) => b !== '0' || next() < 0.3)) {
      if (next() < 0.15) continue
      const money = {}
      for (const key of A.REPORT_EXACT_KEYS) money[key] = valueText(next)
      const counts = Object.fromEntries(P.COUNT_KEYS.map((key) => [key, Math.floor(next() * 40)]))
      const slot = (id) => [id, pick(LABELS), next() < 0.3 ? null : 1 + Math.floor(next() * 9)]
      const groups = (keys, withCu) => Object.fromEntries(keys.map((key) => {
        const g = { t: 1 + Math.floor(next() * 12) }
        if (next() < 0.85) g.r = valueText(next)
        if (withCu) for (const f of ['g', 'sd', 'md', 'rf']) if (next() < 0.8) g[f] = valueText(next)
        if (next() < 0.8) g.s = slot((saleId += 1))
        if (next() < 0.3) g.v = slot((saleId += 1))
        return [key, g]
      }))
      const products = Object.fromEntries(Array.from({ length: Math.floor(next() * 14) }, (_, i) => {
        const id = next() < 0.85 ? 1 + Math.floor(next() * 40) : null
        const name = pick(NAMES)
        const sale = next() < 0.9 ? (saleId += 1) : 0
        return [id == null ? `name:${name.toLowerCase()}${i}` : `id:${id}`, { id, n0: [(lineId += 1), name], nl: [sale, sale ? pick(NAMES) : ''], q: valueText(next), u: Math.floor(next() * 90000) - 5000, ls: valueText(next), c: valueText(next), m: Math.floor(next() * 3), sc: 1 + Math.floor(next() * 5) }]
      }))
      branches[branch] = {
        bucket: { money, counts }, rows: Math.floor(next() * 90), legacy: Math.floor(next() * 5), psc: Math.floor(next() * 30),
        pay: groups(['Cash', 'ABA', 'Card'].filter(() => next() < 0.8)), br: groups(['id:1', 'id:2'].filter(() => next() < 0.8)),
        hr: groups(Array.from({ length: 24 }, (_, h) => String(h)).filter(() => next() < 0.4)), cu: groups(['id:7', 'id:8', 'id:9', 'id:10'].filter(() => next() < 0.7), true), pr: products,
      }
    }
    days.push([day, { v: 1, branches }])
  }
  return days
}

// ---- the database side: the production insert shape, one JSON parameter per table --------------------------------------------------------------------------
const TABLES = { money: 'rm_money', group: 'rm_group', product: 'rm_product', rem: 'rm_rem', dayrow: 'rm_dayrow' }
const columnType = (kind, name) => (name === 'business_date' || name === 'gkey' || name === 'pkey' || name === 'skey' || name === 'field' || name === 'rx' || name === 'lkey' || name === 'n0k' || name === 'nlk' ? 'TEXT'
  : kind === 'dayrow' && name !== 'business_date' && name !== 'branch_key' && name !== 'cost_complete' ? 'REAL' : 'INTEGER')
function openDb() {
  const db = new DatabaseSync(':memory:')
  for (const [kind, table] of Object.entries(TABLES)) db.exec(`CREATE TABLE ${table}(id INTEGER PRIMARY KEY, ${R.SALES_DAILY_ROW_COLUMNS[kind].map((c) => `${c} ${columnType(kind, c)}`).join(', ')})`)
  return db
}
function insertRows(db, rows) {
  for (const [kind, table] of Object.entries(TABLES)) {
    const cols = R.SALES_DAILY_ROW_COLUMNS[kind]
    db.prepare(`INSERT INTO ${table}(${cols.join(',')}) SELECT ${cols.map((_, i) => `json_extract(value,'$[${i}]')`).join(',')} FROM json_each(?)`).run(JSON.stringify(rows[kind]))
  }
}
const S = 10000n
const bigAll = (db, sql, ...params) => { const st = db.prepare(sql); st.setReadBigInts(true); return st.all(...params) }
/** An exact text of "SUM(q) + remainder terms", over the remainder rows of one (section, key, field) in a filter. */
function exactTextOf(q, remRows) {
  const sum = new T.SalesDailyExactSum()
  sum.addFraction(BigInt(q ?? 0n), S)
  for (const r of remRows) {
    if (r.rd != null) sum.addFraction(BigInt(r.rn), BigInt(r.rd) * S)
    if (r.rx != null) { const [n, d] = String(r.rx).split('/'); sum.addFraction(BigInt(n), BigInt(d) * S) }
  }
  return sum.text()
}
const remOf = (db, where, params, section, key, field) => bigAll(db, `SELECT rd, SUM(rn) rn, group_concat(rx, ' ') rx FROM rm_rem WHERE ${where} AND sect = ? AND skey = ? AND field = ? GROUP BY rd`, ...params, section, key, field)
  .flatMap((r) => (r.rx ? String(r.rx).split(' ').map((rx) => ({ rx })) : [{ rd: r.rd, rn: r.rn }]))

/** Every disagreement between the SQL side and the kernel's text sums, for a window and an optional branch. Empty = exact. */
function problemsOf(db, days, branch) {
  const problems = []
  const where = branch == null ? '1' : 'branch_key = ?'
  const params = branch == null ? [] : [branch]
  const fold = P.foldStoredDays(days, branch == null ? {} : { branchId: branch })
  const note = (what, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`${branch ?? 'all'} ${what}: ${JSON.stringify(got)} vs ${JSON.stringify(want)}`) }
  const m = bigAll(db, `SELECT ${A.REPORT_EXACT_KEYS.map((_, i) => `SUM(m${i}) m${i}`).join(', ')}, ${P.COUNT_KEYS.map((_, i) => `COALESCE(SUM(c${i}),0) c${i}`).join(', ')}, COALESCE(SUM(rows_n),0) rows_n, COALESCE(SUM(legacy_n),0) legacy_n, COALESCE(SUM(psc),0) psc FROM rm_money WHERE ${where}`, ...params)[0]
  A.REPORT_EXACT_KEYS.forEach((key, i) => note(`money ${key}`, exactTextOf(m[`m${i}`], remOf(db, where, params, 0, String(i), 'm')), fold.money[key]))
  P.COUNT_KEYS.forEach((key, i) => note(`count ${key}`, Number(m[`c${i}`]), fold.counts[key]))
  note('rows/legacy/psc', [Number(m.rows_n), Number(m.legacy_n), Number(m.psc)], [fold.rows, fold.legacy, fold.psc])
  P.STORED_DIMENSIONS.forEach((dim, index) => {
    const got = bigAll(db, `SELECT gkey, SUM(t) t, SUM(r) r, SUM(g) g, SUM(sd) sd, SUM(md) md, SUM(rf) rf, MAX(lkey) lkey FROM rm_group WHERE dim = ? AND ${where} GROUP BY gkey`, index, ...params).map((g) => {
      const [, entity, ...label] = String(g.lkey).split('\t')
      const sums = Object.fromEntries(['r', 'g', 'sd', 'md', 'rf'].map((f) => [f, exactTextOf(g[f], remOf(db, where, params, index + 1, g.gkey, f))]))
      return { key: g.gkey, label: g.lkey ? label.join('\t') : '', entity_id: entity ? Number(entity) : null, t: Number(g.t), ...sums }
    }).sort((a, b) => a.key.localeCompare(b.key))
    note(`group ${dim}`, got, fold[dim].map(({ key, label, entity_id, t, r, g, sd, md, rf }) => ({ key, label, entity_id, t, r, g, sd, md, rf })))
  })
  const products = bigAll(db, `SELECT pkey, MAX(product_id) product_id, SUM(q) q, SUM(ls) ls, SUM(c) c, SUM(u) u, SUM(m) m, SUM(sc) sc, MIN(n0k) n0k, MAX(nlk) nlk FROM rm_product WHERE ${where} GROUP BY pkey`, ...params).map((p) => {
    const rem = (f) => remOf(db, where, params, 5, p.pkey, f)
    const tab = (text) => { const at = String(text).indexOf('\t'); return [Number(String(text).slice(0, at)), String(text).slice(at + 1)] }
    const n0 = tab(p.n0k)
    return { key: p.pkey, id: p.product_id == null ? null : Number(p.product_id), first_line_id: n0[0], first_name: n0[1], name: p.nlk == null ? '' : tab(p.nlk)[1], q: exactTextOf(p.q, rem('q')), u: Number(p.u), ls: exactTextOf(p.ls, rem('ls')), c: exactTextOf(p.c, rem('c')), m: Number(p.m), sc: Number(p.sc) }
  }).sort((a, b) => a.first_line_id - b.first_line_id)
  note('products', products, fold.products)
  for (const [day, payload] of days) {
    const keys = [...Object.keys(payload.branches).map(Number), R.SALES_DAILY_ALL_BRANCHES].filter((k) => branch == null || k === branch)
    for (const key of keys) {
      const want = P.storedPeriodRows(P.foldStoredDays([[day, payload]], key === R.SALES_DAILY_ALL_BRANCHES ? {} : { branchId: key }), 'day')[0]
      const row = db.prepare('SELECT * FROM rm_dayrow WHERE business_date = ? AND branch_key = ?').get(day, key)
      if (!want) { if (row) problems.push(`${day}/${key}: a day row for a day with nothing`); continue }
      if (!row) { problems.push(`${day}/${key}: day row missing`); continue }
      for (const f of R.SALES_DAILY_PERIOD_FIELDS) { const w = f === 'cost_complete' ? (want[f] ? 1 : 0) : want[f]; if (row[f] !== w) problems.push(`${day}/${key}: day row ${f} ${row[f]} vs ${w}`) }
    }
  }
  return problems
}

const rowsOfDays = (mod, days) => {
  const all = { money: [], group: [], product: [], rem: [], dayrow: [] }
  for (const [day, payload] of days) { const rows = mod.salesDailyRowsFromPayload(day, payload); for (const k of Object.keys(all)) all[k].push(...rows[k]) }
  return all
}
/** All the disagreements of a rows module over a set of days: the window, each branch, and the floor invariant (every remainder is in [0, 1)). */
function allProblems(mod, days) {
  const db = openDb()
  const rows = rowsOfDays(mod, days)
  insertRows(db, rows)
  const problems = []
  try { for (const branch of [null, 0, 1, 2]) problems.push(...problemsOf(db, days, branch)) } catch (error) { problems.push(`the sums could not be read: ${error.message}`) }
  for (const r of rows.rem) if (r[5] != null && !(r[6] >= 0 && r[6] < r[5])) problems.push(`remainder not in [0, 1): ${JSON.stringify(r)}`)
  for (const r of rows.rem) if (r[7] != null) { const [n, d] = r[7].split('/').map(BigInt); if (!(n >= 0n && n < d)) problems.push(`remainder text not in [0, 1): ${r[7]}`) }
  db.close()
  return problems
}
function loadMutant(edit) {
  const before = fs.readFileSync(ROWS_FILE, 'utf8')
  const after = edit(before)
  assert.notEqual(after, before, 'the mutation must change the source')
  const { outputText } = ts.transpileModule(after, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: ROWS_FILE })
  const mod = { exports: {} }
  const map = { './salesAnalytics': A, './salesDailyPayload': P, './salesDailyTotals': T }
  new Function('exports', 'require', 'module', outputText)(mod.exports, (id) => map[id], mod)
  return mod.exports
}

const DAYS = makeDays(20261202, 36)

check('X1 SUM in SQL plus the remainder rule equals the kernel sum for every key, group, product and day row (window and each branch), with rows that carry the adversarial values', () => {
  const rows = rowsOfDays(R, DAYS)
  assert.ok(rows.rem.length > 200, `the fixture must have remainders (${rows.rem.length})`)
  assert.ok(rows.rem.some((r) => r[7] != null), 'the fixture must reach the rx text lane')
  assert.ok(rows.rem.some((r) => r[5] != null), 'the fixture must reach the rd/rn lane')
  assert.ok(rows.money.length > 40 && rows.group.length > 400 && rows.product.length > 100 && rows.dayrow.length > 40, 'the fixture covers both branches and many groups')
  assert.ok(rows.money.some((r) => r[1] === 0) && rows.money.some((r) => r[1] === 1) && rows.money.some((r) => r[1] === 2), 'branches 0, 1 and 2 are present')
  assert.ok(DAYS.some(([, p]) => Object.keys(p.branches).length === 0) && !rows.dayrow.some((r) => r[0] === DAYS[3][0]), 'the empty day has payload and no rows')
  assert.ok(rows.rem.some((r) => r[2] === R.SALES_DAILY_REMAINDER_SECTION.product), 'product remainders are present')
  assert.deepEqual(allProblems(R, DAYS), [])
  for (const seed of [1, 2, 3]) assert.deepEqual(allProblems(R, makeDays(seed, 12)), [], `seed ${seed}`)
})

check('X2 a negative value is floored, not truncated: q = floor(value x 10^4) and the remainder is in [0, 1); zero and whole values have no remainder', () => {
  const cases = { '-1/3': [-3334n, '2/3'], '1/3': [3333n, '1/3'], '-2469/2000': [-12345n, null], '0': [0n, null], '5': [50000n, null], '-1/30000': [-1n, '2/3'] }
  for (const [text, [q, rem]] of Object.entries(cases)) {
    const split = R.splitSalesDailyFraction(text)
    assert.equal(split.q, q, text)
    const got = split.rem ? ('rx' in split.rem ? split.rem.rx : `${split.rem.rn}/${split.rem.rd}`) : null
    assert.equal(got, rem, text)
  }
  assert.deepEqual(R.splitSalesDailyFraction('1/3000000007').rem, { rx: '10000/3000000007' }, 'a denominator over 31 bits goes to the text lane')
})

check('X3 the kernel sum is not reproducible by an integer-only SUM: dropping the remainders is visible, and an integer too large for SQLite SUM raises instead of wrapping', () => {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE t(v INTEGER)')
  db.prepare('INSERT INTO t VALUES(?),(?)').run(5_000_000_000_000_000_000n, 5_000_000_000_000_000_000n)
  assert.throws(() => db.prepare('SELECT SUM(v) FROM t').get(), /integer overflow/, 'SUM(INTEGER) past 2^63-1 (9.22e18 = $922 trillion at 4 places) raises')
  assert.equal(typeof db.prepare('SELECT TOTAL(v) t FROM t').get().t, 'number', 'TOTAL() would go to a double silently, so it is never used')
  db.exec('DELETE FROM t')
  db.prepare('INSERT INTO t VALUES(?),(?)').run(4_000_000_000_000_000_000n, 5_000_000_000_000_000_000n)
  const st = db.prepare('SELECT SUM(v) s FROM t'); st.setReadBigInts(true)
  assert.equal(st.get().s, 9_000_000_000_000_000_000n, 'below 2^63-1 the sum is exact')
  assert.throws(() => R.splitSalesDailyFraction('562949953421312/625'), /sales_daily_q_overflow/, 'a q past 2^53 (about $900 billion) is refused before storage: D1 decodes integers as doubles')
  assert.equal(R.splitSalesDailyFraction('9007199254740991/10000').q, 9007199254740991n)
  const rows = rowsOfDays(R, DAYS)
  const db2 = openDb(); insertRows(db2, { ...rows, rem: [] })
  assert.ok(problemsOf(db2, DAYS, null).length > 0, 'without the remainder rows the exact sums differ')
  db2.close(); db.close()
})

const MUTANTS = [
  ['M1 remainders dropped', (t) => t.replace('if (rem) out.rem.push(', 'if (false as boolean) out.rem.push(')],
  ['M2 floor toward zero for a negative value', (t) => t.replace('if (scaled % d !== 0n && scaled < 0n) q -= 1n', '')],
  ['M3 a product row keyed without its branch', (t) => t.replace('out.product.push([day, branch, pkey,', 'out.product.push([day, 0, pkey,')],
  ['M4a a group label without the voided rule (rank has no offset)', (t) => t.replace('2 ** 40 + group.v[0]', 'group.v[0]')],
  ['M4b a group label taken from the live sale before the voided one', (t) => t.replace('const slot = group.v ?? group.s', 'const slot = group.s ?? group.v')],
]
for (const [name, edit] of MUTANTS) {
  check(`${name}: the same checks turn red`, () => {
    const mutant = loadMutant(edit)
    assert.ok(allProblems(mutant, DAYS).length > 0, `${name} must be caught`)
  })
}

console.log(`\n${passed} checks passed`)
