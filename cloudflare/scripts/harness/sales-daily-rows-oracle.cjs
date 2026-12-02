'use strict'
// The oracle of the stored day rows, shared by test-sales-daily-rows-exact-pure.cjs (scratch tables) and test-sales-daily-day-rows-native.cjs (the real tables): the SQL side
// (SUM of q plus the exact remainder) must equal foldStoredDays over the same stored payloads, which are the kernel's own text sums.
// `tables` names the five row tables; `range` ({ from, to }) limits the SQL side to a window of business dates (the payload list must hold the same days).
const S = 10000n
const bigAll = (db, sql, ...params) => { const st = db.prepare(sql); st.setReadBigInts(true); return st.all(...params) }

// `labelOf(dimension, { saleId, voided })` resolves a group's label from its rank sale; the default names the slot, so the SQL MAX(rk) and the fold must pick the same one.
function createRowsOracle({ A, P, T, R, tables, labelOf = (dimension, rank) => `${dimension}:${rank.voided ? 'v' : 's'}${rank.saleId}` }) {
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
  const remOf = (db, where, params, section, key, field) => bigAll(db, `SELECT rd, SUM(rn) rn, group_concat(rx, ' ') rx FROM ${tables.rem} WHERE ${where} AND sect = ? AND skey = ? AND field = ? GROUP BY rd`, ...params, section, key, field)
    .flatMap((r) => (r.rx ? String(r.rx).split(' ').map((rx) => ({ rx })) : [{ rd: r.rd, rn: r.rn }]))

  /** Every disagreement between the SQL side and the kernel's text sums, for a window and an optional branch. Empty = exact. */
  function problemsOf(db, days, branch, range) {
    const problems = []
    const clauses = []
    const params = []
    if (branch != null) { clauses.push('branch_key = ?'); params.push(branch) }
    if (range) { clauses.push('business_date >= ? AND business_date <= ?'); params.push(range.from, range.to) }
    const where = clauses.length ? clauses.join(' AND ') : '1'
    const fold = P.foldStoredDays(days, branch == null ? { labelOf } : { branchId: branch, labelOf })
    const note = (what, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`${branch ?? 'all'} ${what}: ${JSON.stringify(got)} vs ${JSON.stringify(want)}`) }
    const m = bigAll(db, `SELECT ${A.REPORT_EXACT_KEYS.map((_, i) => `SUM(m${i}) m${i}`).join(', ')}, ${P.COUNT_KEYS.map((_, i) => `COALESCE(SUM(c${i}),0) c${i}`).join(', ')}, COALESCE(SUM(rows_n),0) rows_n, COALESCE(SUM(legacy_n),0) legacy_n, COALESCE(SUM(psc),0) psc FROM ${tables.money} WHERE ${where}`, ...params)[0]
    A.REPORT_EXACT_KEYS.forEach((key, i) => note(`money ${key}`, exactTextOf(m[`m${i}`], remOf(db, where, params, 0, String(i), 'm')), fold.money[key]))
    P.COUNT_KEYS.forEach((key, i) => note(`count ${key}`, Number(m[`c${i}`]), fold.counts[key]))
    note('rows/legacy/psc', [Number(m.rows_n), Number(m.legacy_n), Number(m.psc)], [fold.rows, fold.legacy, fold.psc])
    P.STORED_DIMENSIONS.forEach((dim, index) => {
      const got = bigAll(db, `SELECT gkey, SUM(t) t, SUM(r) r, SUM(g) g, SUM(sd) sd, SUM(md) md, SUM(rf) rf, MAX(rk) rk, ent FROM ${tables.group} WHERE dim = ? AND ${where} GROUP BY gkey`, index, ...params).map((g) => {
        const rank = Number(g.rk), voided = rank >= R.SALES_DAILY_VOID_RANK_OFFSET
        const saleId = voided ? rank - R.SALES_DAILY_VOID_RANK_OFFSET : rank
        const sums = Object.fromEntries(['r', 'g', 'sd', 'md', 'rf'].map((f) => [f, exactTextOf(g[f], remOf(db, where, params, index + 1, g.gkey, f))]))
        return { key: g.gkey, label: saleId > 0 && !(dim === 'cu' && g.gkey === 'general') ? labelOf(dim, { saleId, voided }) : '', entity_id: g.ent == null ? null : Number(g.ent), t: Number(g.t), ...sums }
      }).sort((a, b) => a.key.localeCompare(b.key))
      note(`group ${dim}`, got, fold[dim].map(({ key, label, entity_id, t, r, g, sd, md, rf }) => ({ key, label, entity_id, t, r, g, sd, md, rf })))
    })
    const products = bigAll(db, `SELECT pkey, MAX(product_id) product_id, SUM(q) q, SUM(ls) ls, SUM(c) c, SUM(u) u, SUM(m) m, SUM(sc) sc, MIN(n0k) n0k, MAX(nlk) nlk FROM ${tables.product} WHERE ${where} GROUP BY pkey`, ...params).map((p) => {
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
        const row = db.prepare(`SELECT * FROM ${tables.dayrow} WHERE business_date = ? AND branch_key = ?`).get(day, key)
        if (!want) { if (row) problems.push(`${day}/${key}: a day row for a day with nothing`); continue }
        if (!row) { problems.push(`${day}/${key}: day row missing`); continue }
        for (const f of R.SALES_DAILY_PERIOD_FIELDS) { const w = f === 'cost_complete' ? (want[f] ? 1 : 0) : want[f]; if (row[f] !== w) problems.push(`${day}/${key}: day row ${f} ${row[f]} vs ${w}`) }
      }
    }
    return problems
  }
  return { bigAll, exactTextOf, problemsOf }
}

const GROUP_BY = { pay: 'payment_method', br: 'branch', hr: 'hour', cu: 'customer' }
/** The labelOf of foldStoredDays for the sales of one report snapshot: the label is the rank sale's reportGroupIdentity label (no label is stored). */
function snapshotLabelOf(A, snapshot) {
  const sales = new Map(snapshot.sales.map((s) => [Number(s.id), s])), voided = new Map(snapshot.voidSales.map((s) => [Number(s.id), s]))
  return (dimension, rank) => {
    const row = (rank.voided ? voided : sales).get(rank.saleId)
    if (!row) throw new Error(`rank sale ${rank.saleId} is not in the snapshot`)
    return A.reportGroupIdentity(dimension === 'cu' ? { ...row, customer_is_anonymous: 0 } : row, GROUP_BY[dimension]).label
  }
}

module.exports = { createRowsOracle, snapshotLabelOf, bigAll, S }
