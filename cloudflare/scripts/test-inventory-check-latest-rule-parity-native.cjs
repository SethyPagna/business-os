'use strict'
// "Last checked" is one rule written in several places. This test runs the new generator (lib/inventoryCheckGrouping.ts lastCheckedSql) and every other copy
// of the rule on the same random worlds and requires them to agree, against an independent JS oracle:
//   1. LATEST_STATE_SQL   (ic_simple checkState filter: ok / issue / not_checked sets)        -> readInventoryCheckProductsSimple
//   2. PAGE_CHECK_CTES    (ic_simple page rows: check_at, check_status)                         -> readInventoryCheckProductsSimple
//   3. the summary obs/latest CTEs (ic_simple counts)                                           -> readInventoryCheckProductsSimple
//   4. LATEST_ITEMS_SQL   (ic_wired state sets)                                                 -> lib/inventoryCheckList.ts
//   5. COUNT_ENTRIES_SQL  (ic_wired overlay)                                                    -> lib/inventoryCheckOverlay.ts
//   6. LATEST             (Set closes an Issue)                                                 -> lib/stockSetClosesIssue.ts
// THE RULE (owner decision 19 Dec 2026): copies 1-5 count only CLOSED (submitted) sessions; an open session is a draft and decides nothing a person sees. Copy 6 is the one exception, on purpose:
// it also sees open sessions (a Set must see an issue marked in a session that is still open), so it is compared against its own open-inclusive oracle.
// Worlds: organizations 1, 2 and NULL, two branches, open and closed sessions, items whose branch differs from their session's, ties, the UTC+7 day boundary, one space-separated time.
//
// Run: node scripts/test-inventory-check-latest-rule-parity-native.cjs
const assert = require('node:assert/strict')
const { bundle, bundleMutated, buildWorld, adapter } = require('./harness/ic-grouped-world.cjs')

const products = bundle('inventoryCheckProducts.ts')
const grouping = bundle('inventoryCheckGrouping.ts')
const list = bundle('inventoryCheckList.ts')
const overlay = bundle('inventoryCheckOverlay.ts')
const setCloses = bundle('stockSetClosesIssue.ts')
const lowStock = { enabled: true, mode: 'product', threshold: 10 }
const admin = { id: 1, role_code: 'admin', role_permissions: { all: true } }
let passed = 0
const check = async (name, run) => { await run(); passed++; console.log(`PASS ${name}`) }

// Independent oracle: the newest done/issue item of a product in the scope, by (updated_at, session id) text order.
// `closedOnly` (default): the rule of every list a person reads: only a CLOSED (submitted) session counts, an open one is a draft. The Set closer alone keeps closedOnly=false (stock safety: it must see an issue marked in an open session).
function winners(db, org, branch, closedOnly = true) {
  const sessions = new Map(db.prepare('SELECT id, organization_id AS org, branch_id AS branch, status, scope_json AS scope FROM inventory_check_sessions').all().map(s => [s.id, s]))
  // A record made by a Set, its Undo or its Redo names the count it closed or reopened: a person sees it only when that session is closed (a missing one hides it).
  const shown = s => { const scope = JSON.parse(s.scope), via = scope.closes ?? scope.reopens ?? null; return via === null || sessions.get(via)?.status === 'closed' }
  const out = new Map(), openCheck = new Set()
  for (const item of db.prepare('SELECT session_id, product_id, branch_id, state, updated_at FROM inventory_check_items').all()) {
    const s = sessions.get(item.session_id)
    if (s.org !== org || s.branch !== item.branch_id || (branch !== null && item.branch_id !== branch)) continue
    if (item.state === 'unstarted' && s.status === 'open') openCheck.add(item.product_id)
    if (item.state !== 'done' && item.state !== 'issue') continue
    if (closedOnly && (s.status !== 'closed' || !shown(s))) continue
    const best = out.get(item.product_id)
    if (!best || item.updated_at > best.updated_at || (item.updated_at === best.updated_at && item.session_id > best.session_id)) out.set(item.product_id, item)
  }
  return { winner: out, openCheck }
}
// Records of a Set, an Undo and a Redo: closed sessions that name an open session (a draft), a closed one, or none that exists, newer or older than the counts around them.
const RECORD_INSTANTS = ['2026-12-01T00:00:00.000Z', '2026-12-02T10:00:00.000Z', '2026-11-05T01:00:00.000Z', '2026-10-30T10:00:00.000Z']
function addSetRecords(db, seed, leaves) {
  let n = seed * 7919 + 13; const rnd = k => { n = (Math.imul(n, 1664525) + 1013904223) >>> 0; return Math.floor(n / 4294967296 * k) }
  const sessions = db.prepare('SELECT id, status FROM inventory_check_sessions').all()
  const named = status => { const of = sessions.filter(s => s.status === status); return of.length ? of[rnd(of.length)].id : 'missing-session' }
  const insertSession = db.prepare("INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at,closed_at) VALUES(?,?,?,1,'Set',?,0,?,'2026-10-19T01:00:00.000Z','2026-10-20T01:00:00.000Z','2026-10-20T01:00:00.000Z')")
  const insertItem = db.prepare("INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json,state,counted_quantity,reason,updated_by,updated_at) VALUES(?,?,?,'{}',5,'{}',?,5,?,2,?)")
  for (let k = 0; k < 14; k++) {
    const id = `r${String(k).padStart(2, '0')}`, org = [1, 1, 2, null][rnd(4)], branch = 1 + rnd(2), kind = rnd(5)
    const scope = kind === 0 ? { membership: 'stock_set', closes: named('open') } : kind === 1 ? { membership: 'stock_set_undo', reopens: named('open') } : kind === 2 ? { membership: 'stock_set', closes: named('closed') }
      : kind === 3 ? { membership: 'stock_set', restore: 1, closes: 'missing-session' } : { membership: 'stock_set_undo', reopens: named('closed') }
    insertSession.run(id, org, branch, 'closed', JSON.stringify(scope))
    for (let m = 0, count = 1 + rnd(3); m < count; m++) {
      const product = leaves[rnd(leaves.length)], state = rnd(2) ? 'done' : 'issue'
      try { insertItem.run(id, product, branch, state, state === 'issue' ? 'short' : null, RECORD_INSTANTS[rnd(RECORD_INSTANTS.length)]) } catch (error) { if (!/UNIQUE/.test(String(error))) throw error }
    }
  }
}
// A branch-total line on every counted item (its counted figure is the item's rowid, so a line names its session) and a received-date line on every second one.
function addLotLines(db) {
  db.exec(`INSERT INTO inventory_check_lot_lines(session_id,product_id,branch_id,batch_id,scope,seen_quantity,counted_quantity,seen_source,created_at)
    SELECT session_id, product_id, branch_id, 0, 'branch', NULL, rowid, 'screen', '2026-10-01T00:00:00.000Z' FROM inventory_check_items WHERE state IN ('done','issue')`)
  db.exec(`INSERT INTO inventory_check_lot_lines(session_id,product_id,branch_id,batch_id,scope,seen_quantity,counted_quantity,seen_source,created_at)
    SELECT session_id, product_id, branch_id, 5, 'lot', NULL, rowid, 'screen', '2026-10-01T00:00:00.000Z' FROM inventory_check_items WHERE state IN ('done','issue') AND rowid % 2 = 0`)
}
const world = seed => { const built = buildWorld(seed); addSetRecords(built.db, seed, built.leaves); addLotLines(built.db); return built }
const lotLinesOf = (db, sql, leaves, branch, org) => {
  const byProduct = new Map()
  for (const r of db.prepare(sql).all({ ids: JSON.stringify(leaves), branchId: branch, organization: org })) byProduct.set(r.product_id, [...(byProduct.get(r.product_id) ?? []), `${r.batch_id}/${r.scope}/${r.counted_quantity}`])
  return byProduct
}
const expectedLotLines = (db, session, product, branch) => session === undefined ? null
  : db.prepare('SELECT batch_id, scope, counted_quantity FROM inventory_check_lot_lines WHERE session_id = ? AND product_id = ? AND branch_id = ? ORDER BY batch_id').all(session, product, branch).map(r => `${r.batch_id}/${r.scope}/${r.counted_quantity}`)
const dateOf = (db, sql, org, branch) => {
  const statement = db.prepare(`SELECT p.id AS id, ${sql} AS k FROM products p`); statement.setAllowUnknownNamedParameters(true)
  return new Map(statement.all({ checkOrg: org, ...(branch === null ? {} : { branchId: branch }) }).map(r => [r.id, r.k]))
}

async function main() {
  await check('the generator agrees with every copy of the rule (12 worlds x 3 organizations x 3 branch scopes)', async () => {
    let compared = 0, dated = 0
    for (let seed = 1; seed <= 12; seed++) {
      const { db, leaves } = world(seed)
      for (const org of [1, 2, null]) for (const branch of [1, 2, null]) {
        const { winner, openCheck } = winners(db, org, branch)
        const gen = dateOf(db, grouping.lastCheckedSql('p.id', branch !== null), org, branch)
        for (const id of leaves) { assert.equal(gen.get(id), winner.get(id)?.updated_at ?? null, `generator, seed ${seed} org ${org} branch ${branch} product ${id}`); compared++; if (winner.has(id)) dated++ }
        // 1-3: the ic_simple reader.
        const read = async query => products.readInventoryCheckProductsSimple(adapter(db), admin, { pageSize: '100', summary: '1', ...query, ...(branch === null ? {} : { branchId: String(branch) }) },
          { lowStock, check: { organizationId: org, viewerId: 1, canSeeStaffIdentity: () => true } })
        const all = await read({})
        const rows = all.items.filter(item => item.checkable)
        assert.equal(all.totalPages, 1)
        for (const row of rows) {
          assert.equal(row.check_at, gen.get(row.id), `PAGE_CHECK_CTES check_at, seed ${seed} org ${org} branch ${branch} product ${row.id}`)
          const status = openCheck.has(row.id) ? 'in_check' : winner.has(row.id) ? (winner.get(row.id).state === 'done' ? 'ok' : 'issue') : 'not_checked'
          assert.equal(row.check_status, status, `check_status, product ${row.id}`); compared++
        }
        for (const state of ['ok', 'issue', 'not_checked']) {
          const filtered = (await read({ checkState: state })).items.filter(item => item.checkable).map(item => item.id).sort((a, b) => a - b)
          const want = rows.filter(row => row.check_status === state).map(row => row.id).sort((a, b) => a - b)
          assert.deepEqual(filtered, want, `LATEST_STATE_SQL ${state}, seed ${seed} org ${org} branch ${branch}`)
          compared += filtered.length
        }
        const counts = all.summary
        assert.equal(counts.ok + counts.issue + counts.in_check + counts.not_checked, counts.total)
        assert.equal(counts.ok, rows.filter(r => r.check_status === 'ok').length, 'summary ok'); assert.equal(counts.issue, rows.filter(r => r.check_status === 'issue').length, 'summary issue')
        // 4-6 are single-branch readers.
        if (branch === null) continue
        const latest = db.prepare(list.LATEST_ITEMS_SQL).all({ organization: org, branchId: branch, limit: 1000 })
        assert.deepEqual(latest.map(r => r.product_id), [...winner.keys()].sort((a, b) => (winner.get(b).updated_at > winner.get(a).updated_at ? 1 : winner.get(b).updated_at < winner.get(a).updated_at ? -1 : 0) || a - b),
          `LATEST_ITEMS_SQL order and set, seed ${seed} org ${org} branch ${branch}`)
        for (const row of latest) { assert.equal(row.state, winner.get(row.product_id).state); assert.equal(gen.get(row.product_id), winner.get(row.product_id).updated_at); compared++ }
        const anyStatus = winners(db, org, branch, false).winner
        const entries = new Map(db.prepare(overlay.COUNT_ENTRIES_SQL).all({ ids: JSON.stringify(leaves), branchId: branch, organization: org }).map(r => [r.product_id, r]))
        const lots = lotLinesOf(db, overlay.LOT_LINES_SQL, leaves, branch, org)
        for (const id of leaves) {
          assert.equal(entries.get(id)?.updated_at ?? null, gen.get(id), `COUNT_ENTRIES_SQL, seed ${seed} org ${org} branch ${branch} product ${id}`)
          assert.deepEqual(lots.get(id) ?? null, expectedLotLines(db, winner.get(id)?.session_id, id, branch), `LOT_LINES_SQL shows the lines of the session COUNT_ENTRIES_SQL picks, seed ${seed} org ${org} branch ${branch} product ${id}`)
          const one = db.prepare(setCloses.LATEST).get({ organization: org, branch, product: id })
          assert.equal(one?.session_id ?? null, anyStatus.get(id)?.session_id ?? null, `stockSetClosesIssue LATEST (open-inclusive on purpose), product ${id}`); compared++
        }
      }
    }
    assert.ok(compared > 8000 && dated > 400, `${compared} comparisons, ${dated} dated products`)
  })

  await check('discrimination: three planted defects in the generator disagree with the copies', async () => {
    const mutants = {
      'MIN instead of MAX': text => text.replace('MAX(i.updated_at)', 'MIN(i.updated_at)'),
      'organization term dropped': text => text.replace('s.organization_id IS @checkOrg AND ', ''),
      'item branch may differ from its session': text => text.replace(' AND s.branch_id=i.branch_id', ''),
      'an open session counts': text => text.replace("AND s.status='closed' ", ''),
      'unstarted counts': text => text.replace("i.state IN ('done','issue')", "i.state IN ('done','issue','unstarted')"),
    }
    for (const [name, mutate] of Object.entries(mutants)) {
      let diverged = false
      for (let seed = 1; seed <= 12 && !diverged; seed++) {
        const { db } = world(seed)
        for (const org of [1, 2, null]) for (const branch of [1, 2, null]) {
          const { winner } = winners(db, org, branch)
          const gen = dateOf(db, mutate(grouping.lastCheckedSql('p.id', branch !== null)), org, branch)
          for (const [id, value] of gen) if (value !== (winner.get(id)?.updated_at ?? null)) diverged = true
        }
      }
      assert.ok(diverged, `${name} must disagree with the oracle`)
    }
  })
  await check('discrimination: a Set record of a draft that is visible makes every reader disagree with the oracle', async () => {
    const edits = { 'inventoryCheckSetRecord.ts': [['(${via} IS NULL OR', '(1=1 OR ${via} IS NULL OR']] }
    const bad = { products: await bundleMutated('inventoryCheckProducts.ts', edits), grouping: await bundleMutated('inventoryCheckGrouping.ts', edits), list: await bundleMutated('inventoryCheckList.ts', edits), overlay: await bundleMutated('inventoryCheckOverlay.ts', edits) }
    const diverged = { grouping: false, list: false, overlay: false, products: false }
    for (let seed = 1; seed <= 12; seed++) {
      const { db, leaves } = world(seed)
      for (const org of [1, 2, null]) for (const branch of [1, 2]) {
        const { winner } = winners(db, org, branch)
        const gen = dateOf(db, bad.grouping.lastCheckedSql('p.id', true), org, branch)
        for (const [id, value] of gen) if (value !== (winner.get(id)?.updated_at ?? null)) diverged.grouping = true
        const latest = db.prepare(bad.list.LATEST_ITEMS_SQL).all({ organization: org, branchId: branch, limit: 1000 })
        const wantOrder = [...winner.keys()].sort((a, b) => (winner.get(b).updated_at > winner.get(a).updated_at ? 1 : winner.get(b).updated_at < winner.get(a).updated_at ? -1 : 0) || a - b)
        if (latest.length !== wantOrder.length || latest.some((r, k) => r.product_id !== wantOrder[k] || r.state !== winner.get(r.product_id).state)) diverged.list = true
        const entries = new Map(db.prepare(bad.overlay.COUNT_ENTRIES_SQL).all({ ids: JSON.stringify(leaves), branchId: branch, organization: org }).map(r => [r.product_id, r]))
        for (const id of leaves) if ((entries.get(id)?.updated_at ?? null) !== (winner.get(id)?.updated_at ?? null)) diverged.overlay = true
        const rows = (await bad.products.readInventoryCheckProductsSimple(adapter(db), admin, { pageSize: '100', summary: '1', branchId: String(branch) }, { lowStock, check: { organizationId: org, viewerId: 1, canSeeStaffIdentity: () => true } })).items.filter(item => item.checkable)
        for (const row of rows) if (row.check_at !== (winner.get(row.id)?.updated_at ?? null)) diverged.products = true
      }
    }
    assert.deepEqual(diverged, { grouping: true, list: true, overlay: true, products: true }, 'each reader must disagree')
  })
  await check('discrimination: a visible Set record of a draft in LOT_LINES_SQL alone shows another count\'s lines', async () => {
    const term = "AND ${setRecordVisibleSql('sx')} AND sx.organization_id IS @organization AND sx.branch_id = x.branch_id\n    ORDER BY x.updated_at DESC, x.session_id DESC LIMIT 1)\n  ORDER BY l.product_id"
    const bad = await bundleMutated('inventoryCheckOverlay.ts', { 'inventoryCheckOverlay.ts': [[term, term.replace("AND ${setRecordVisibleSql('sx')} ", '')]] })
    assert.ok(bad.LOT_LINES_SQL !== overlay.LOT_LINES_SQL && bad.COUNT_ENTRIES_SQL === overlay.COUNT_ENTRIES_SQL, 'only LOT_LINES_SQL changed')
    let wrongLines = 0, wrongEntries = 0
    for (let seed = 1; seed <= 12; seed++) {
      const { db, leaves } = world(seed)
      for (const org of [1, 2, null]) for (const branch of [1, 2]) {
        const { winner } = winners(db, org, branch)
        const lots = lotLinesOf(db, bad.LOT_LINES_SQL, leaves, branch, org)
        const entries = new Map(db.prepare(bad.COUNT_ENTRIES_SQL).all({ ids: JSON.stringify(leaves), branchId: branch, organization: org }).map(r => [r.product_id, r]))
        for (const id of leaves) {
          if ((entries.get(id)?.session_id ?? null) !== (winner.get(id)?.session_id ?? null)) wrongEntries++
          try { assert.deepEqual(lots.get(id) ?? null, expectedLotLines(db, winner.get(id)?.session_id, id, branch)) } catch { wrongLines++ }
        }
      }
    }
    console.log(`LOT_LINES mutant: ${wrongLines} products show another count's lines, ${wrongEntries} wrong count entries`)
    assert.ok(wrongLines > 0, 'the lot-lines assertion must go red without the term in LOT_LINES_SQL')
    assert.equal(wrongEntries, 0, 'COUNT_ENTRIES_SQL is untouched')
  })
  console.log(`${passed} passed`)
}
main().catch(error => { console.error(error); process.exit(1) })
