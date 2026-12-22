'use strict'
// The ic_simple Inventory Check list builds its cohort ONCE per request, in one statement that carries the family ranking, the page rows and the summary (lane f29b4).
// REFERENCE is the shipped-before source (scripts/harness/ic-simple-before.ts.txt: three statements, the cohort rebuilt in the count, the page and the summary).
// Both read the same random worlds (node:sqlite, every migration replayed) plus the cases the world does not draw: a count TASK (never puts a product in check), an
// inactive child that still holds stock, two blank-named families that tie on the family name, a header with children. The WHOLE response must be deep-equal:
// items, total, totalPages, summary, facets, grouping, branches. Page 1, page 2, the last page and a page past the end (the one that has no row to carry the summary).
// Mutants are planted in the NEW source; each must make the comparison fail.
//
// The whole proof takes far longer than the gate allows one file, so it runs as PARTS (scripts/test-ic-simple-one-statement-<part>-native.cjs, each a few minutes alone).
// Every comparison and every mutant is a UNIT below; PARTS names the units each part runs, and test-ic-simple-one-statement-parts-pure.cjs proves each unit is in exactly one part.
// Run: node scripts/test-ic-simple-one-statement-<part>-native.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { build } = require('esbuild')
const { bundle, bundleMutated, buildWorld, adapter } = require('./ic-grouped-world.cjs')

const lowStock = { enabled: true, mode: 'product', threshold: 10 }
const FIELDS = { inventory_check_show_stock: true, inventory_check_show_barcode: true, inventory_check_show_brand: true, inventory_check_show_category: true, inventory_check_show_received: true }
const admin = { id: 1, role_code: 'admin', role_permissions: { all: true } }
const counter = { id: 2, role_code: 'staff', role_permissions: JSON.stringify({ inventory_checks: true, ...FIELDS }) }
const noStock = { id: 3, role_code: 'staff', role_permissions: JSON.stringify({ inventory_checks: true, inventory_check_show_brand: true }) }

const bundleReference = async () => {
  const lib = path.join(__dirname, '../../src/lib')
  const before = fs.readFileSync(path.join(__dirname, 'ic-simple-before.ts.txt'), 'utf8')
  const plugin = { name: 'before', setup(b) { b.onLoad({ filter: /inventoryCheckProducts\.ts$/ }, () => ({ contents: before, loader: 'ts', resolveDir: lib })) } }
  const code = (await build({ entryPoints: [path.join(lib, 'inventoryCheckProducts.ts')], bundle: true, platform: 'node', format: 'cjs', write: false, target: 'es2022', external: ['cloudflare:*'], plugins: [plugin], logLevel: 'error' })).outputFiles[0].text
  const loaded = { exports: {} }
  new Function('require', 'module', 'exports', code)(require, loaded, loaded.exports)
  return loaded.exports
}

function extend(db) {
  db.exec("INSERT INTO system_flags(key,value) SELECT 'stock_transaction_permit',value FROM system_flags WHERE key='stock_schema_epoch'")
  // Rows from before the 0242 invariant: an inactive product that still holds stock is read as stock-visible. The world is a throwaway copy, so the guards come off.
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE '%_0242'").all()) db.exec(`DROP TRIGGER ${name}`)
  const header = db.prepare('SELECT id FROM products WHERE is_group=1 ORDER BY id LIMIT 1').get().id
  db.prepare('INSERT INTO products(id,name,stock_quantity,parent_id,is_group,brand,brands,category,categories,unit,is_active) VALUES(?,?,?,?,0,?,?,?,?,?,0)').run(900, 'Child inactive with stock', 5, header, 'B', 'B', 'Skin', 'Skin', 'pcs')
  db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(900,1,5)').run()
  db.prepare("INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at) VALUES('task1',1,1,1,'Task',?,0,?,'2026-10-19T01:00:00.000Z','2026-10-20T01:00:00.000Z')").run('open', '{"membership":"task"}')
  for (const product of [100, 101, 102, 103]) db.prepare("INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json,state,updated_by) VALUES('task1',?,1,'{}',5,'{}','unstarted',2)").run(product)
  const addProduct = db.prepare('INSERT INTO products(id,name,stock_quantity,parent_id,is_group,brand,brands,category,categories,unit,is_active) VALUES(?,?,?,?,0,?,?,?,?,?,1)')
  const addStock = db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,?,?)')
  const plain = (id, name, parent = null, brand = 'B', brands = 'B', category = 'Skin', categories = 'Skin') => { addProduct.run(id, name, 4, parent, brand, brands, category, categories, 'pcs'); addStock.run(id, 1, 4); addStock.run(id, 2, 2) }
  // Name twins that differ only in case and padding share one family; a plain (non-header) parent with children is not itself checkable; brands and categories that carry more than the first value.
  plain(910, 'Twin Serum'); plain(911, 'twin serum '); plain(912, 'TWIN SERUM')
  plain(913, 'Parent Cream'); plain(914, 'Parent Cream 50', 913); plain(915, 'Parent Cream 100', 913); plain(916, 'Parent Cream 200', 913)
  plain(917, 'Many Brands', null, 'Solo', 'Solo||Duo', 'Skin', 'Skin||Hair')
  // A product with an open count AND an older and a newer finished one, in both branches: the open count wins over the latest state, and the latest state is the newest done or issue item.
  const addSession = db.prepare("INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at,closed_at) VALUES(?,1,?,1,?,?,0,'{}','2026-10-19T01:00:00.000Z','2026-10-20T01:00:00.000Z',?)")
  const addItem = db.prepare("INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json,state,counted_quantity,reason,updated_by,updated_at) VALUES(?,?,?,'{}',4,'{}',?,?,?,2,?)")
  for (const product of [920, 921, 922, 923, 924, 925]) plain(product, `Open and done ${product}`)
  for (const branch of [1, 2]) {
    addSession.run(`open${branch}`, branch, 'Open', 'open', null)
    addSession.run(`old${branch}`, branch, 'Old', 'closed', '2026-10-20T01:00:00.000Z')
    addSession.run(`new${branch}`, branch, 'New', 'closed', '2026-11-20T01:00:00.000Z')
    addItem.run(`open${branch}`, 920, branch, 'unstarted', null, null, null)
    addItem.run(`old${branch}`, 920, branch, 'issue', 1, 'short', '2026-10-21T01:00:00.000Z')
    addItem.run(`new${branch}`, 920, branch, 'done', 4, null, '2026-11-21T01:00:00.000Z')
    if (branch === 1) {
      addItem.run('open1', 921, 1, 'unstarted', null, null, null)
      addItem.run('old1', 921, 1, 'done', 4, null, '2026-10-21T01:00:00.000Z')
      addItem.run('new1', 921, 1, 'issue', 1, 'short', '2026-11-21T01:00:00.000Z')
      addItem.run('new1', 922, 1, 'issue', 1, 'short', '2026-11-21T01:00:00.000Z')
      // A finished item inside an open count is finished, not in progress; an unstarted item of a closed count is not in progress either.
      addItem.run('open1', 923, 1, 'done', 4, null, '2026-11-21T01:00:00.000Z')
      addItem.run('old1', 924, 1, 'unstarted', null, null, null)
    } else addItem.run('new2', 925, 2, 'done', 4, null, '2026-11-21T01:00:00.000Z')
  }
  // T3-1 cases. Tie: two finished items of one product with the SAME updated_at in two sessions; the higher session id decides (done), not the state or the insert order.
  for (const product of [930, 931, 932, 933, 934]) plain(product, `Latest rule ${product}`)
  addSession.run('tie1a', 1, 'Tie a', 'closed', '2026-11-22T01:00:00.000Z'); addSession.run('tie1b', 1, 'Tie b', 'closed', '2026-11-22T01:00:00.000Z')
  addItem.run('tie1b', 930, 1, 'done', 4, null, '2026-11-22T01:00:00.000Z'); addItem.run('tie1a', 930, 1, 'issue', 1, 'short', '2026-11-22T01:00:00.000Z')
  // Scope: a newer finished item in a session of ANOTHER organization, and a newer one whose item branch differs from its session's branch, are never read (the old finished item of the real session decides).
  addSession.run('wrongbr', 2, 'Wrong branch', 'closed', '2026-11-27T01:00:00.000Z')
  db.prepare("INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at,closed_at) VALUES('foreign1',2,1,1,'Foreign','closed',0,'{}','2026-10-19T01:00:00.000Z','2026-10-20T01:00:00.000Z','2026-11-26T01:00:00.000Z')").run()
  addItem.run('old1', 931, 1, 'done', 4, null, '2026-10-21T01:00:00.000Z'); addItem.run('foreign1', 931, 1, 'issue', 1, 'short', '2026-11-25T01:00:00.000Z'); addItem.run('wrongbr', 931, 1, 'issue', 1, 'short', '2026-11-26T01:00:00.000Z')
  // A finished item with no date is finished and shows no date; any dated finished item of the product outranks it.
  addItem.run('new1', 932, 1, 'done', 4, null, null)
  addItem.run('old1', 933, 1, 'issue', 1, 'short', '2026-10-21T01:00:00.000Z'); addItem.run('new1', 933, 1, 'done', 4, null, null)
  // In check with no finished item at all (not_checked must skip it), and open in two sessions of one branch (listed and counted once).
  plain(935, 'Latest rule 935')
  addSession.run('open1b', 1, 'Open b', 'open', null)
  addItem.run('open1', 935, 1, 'unstarted', null, null, null); addItem.run('open1b', 935, 1, 'unstarted', null, null, null); addItem.run('open1b', 921, 1, 'unstarted', null, null, null)
  // The newest item is in the other branch: a request with a branch and one with none disagree.
  addItem.run('old1', 934, 1, 'done', 4, null, '2026-10-21T01:00:00.000Z'); addItem.run('new2', 934, 2, 'issue', 1, 'short', '2026-11-21T01:00:00.000Z')
  db.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'")
}

const NOTHING = 'nosuchproductzz'
// Every grouping the list offers x every filter the old reader accepts with it (a sort is refused beside groupBy); the stock filters need the stock grant.
const GROUPINGS = ['checked', 'category']
const GROUPED_FILTERS = [{}, { checkState: 'ok' }, { checkState: 'issue' }, { checkState: 'not_checked' }, { checkState: 'in_check' }, { category: 'Skin' }, { query: 'serum' }, { query: NOTHING }]
const GROUPED_STOCK_FILTERS = [{ stockState: 'low_stock' }, { stockState: 'in_stock' }, { stockState: 'out_of_stock' }, { stockState: 'in_stock', checkState: 'ok' }, { stockState: 'low_stock', query: 'serum' }]
const SHAPES = []
for (const [user, org] of [[admin, 1], [counter, 2], [noStock, 1]]) {
  for (const branch of user === admin ? [null, 1, 2] : [null, 1]) {
    const base = branch === null ? {} : { branchId: String(branch) }
    const queries = [{}, { sortDirection: 'desc' }, { query: 'serum' }, { checkState: 'issue' }, { checkState: 'not_checked' }, { checkState: 'in_check' }, { checkState: 'ok' },
      { groupBy: 'checked' }, { groupBy: 'category' }, { groupBy: 'checked', checkState: 'issue' }, { groupBy: 'category', query: 'serum' }, { category: 'Skin' }, { query: NOTHING }, { query: NOTHING, groupBy: 'checked' }, { checkState: 'issue', category: 'No such category' }, ...GROUPINGS.flatMap(groupBy => GROUPED_FILTERS.map(filter => ({ groupBy, ...filter })))]
    if (user !== noStock) queries.push(...GROUPINGS.flatMap(groupBy => GROUPED_STOCK_FILTERS.map(filter => ({ groupBy, ...filter }))))
    // The stock sort and the stock filters rank over the stock ledger; the reader only reads the cohort the same way.
    if (user !== noStock) queries.push({ sortBy: 'stock', sortDirection: 'desc' }, { sortBy: 'stock', sortDirection: 'asc' }, { stockState: 'low_stock' }, { stockState: 'in_stock', checkState: 'ok' }, { stockState: 'out_of_stock' }, { groupBy: 'checked', stockState: 'low_stock' }, { sortBy: 'stock', sortDirection: 'desc', query: NOTHING }, { stockState: 'low_stock', query: NOTHING })
    for (const query of queries) SHAPES.push({ user, org, query: { ...base, ...query, pageSize: '3' } })
  }
}
// In-session requests (review F4): a count task, an open count with a finished line and an unfinished line of another product, a closed count with an unfinished line, a closed count whose item branch differs, a session of another organization, an unknown session, a tie.
const SESSION_IDS = ['task1', 'open1', 'open1b', 'old1', 'new1', 'new2', 'tie1a', 'wrongbr', 'foreign1', 'nosuchsession']
const SESSION_SHAPES = []
for (const [user, org] of [[admin, 1], [counter, 2], [noStock, 1]]) {
  for (const branch of user === admin ? [null, 1, 2] : [null, 1]) {
    const base = branch === null ? {} : { branchId: String(branch) }
    for (const sessionId of SESSION_IDS) {
      const queries = [{}, { sortDirection: 'desc' }, { query: 'serum' }, { checkState: 'in_check' }, { checkState: 'ok' }, { checkState: 'issue' }, { checkState: 'not_checked' }, { groupBy: 'category' }, { category: 'Skin' }, { query: NOTHING }]
      if (user !== noStock) queries.push({ sortBy: 'stock', sortDirection: 'desc' }, { stockState: 'low_stock' })
      for (const query of queries) SESSION_SHAPES.push({ user, org, sessionId, query: { ...base, ...query, pageSize: '3' } })
    }
  }
}
const SEEDS = [1, 2, 3]
const ADMIN_SHAPES = SHAPES.filter(shape => shape.user === admin && shape.query.branchId === '1')
// The owner's rule (2 Dec 2026): the stock sort and the stock filters rank by the plain branch stock shown on the row. With a branch chosen the verified figure equals it in these worlds, so the reference answers the same.
// With no branch the verified figure is NULL wherever the product cache differs from the branches' units (the random worlds draw that for most products): those products moved, so their requests are read against the twin below.
const byPlainStock = shape => !shape.query.branchId && (shape.query.sortBy === 'stock' || shape.query.stockState !== undefined)
const worlds = new Map(), twins = new Map()
const world = seed => { if (!worlds.has(seed)) { const w = buildWorld(seed); extend(w.db); worlds.set(seed, w) } return worlds.get(seed) }
// The same world with every product cache set to its branches' units: the verified figure then equals the plain one, so the reference answers by the plain stock (the owner's rule), whatever it shows for the stock columns.
const twin = seed => {
  if (!twins.has(seed)) {
    const w = buildWorld(seed); extend(w.db)
    w.db.exec("INSERT INTO system_flags(key,value) SELECT 'stock_transaction_permit',value FROM system_flags WHERE key='stock_schema_epoch'")
    w.db.exec('UPDATE products SET stock_quantity=COALESCE((SELECT SUM(quantity) FROM branch_stock s WHERE s.product_id=products.id),0)')
    w.db.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'")
    twins.set(seed, w)
  }
  return twins.get(seed)
}
const VERIFIED_ITEM_KEYS = ['quantity', 'display_quantity', 'damaged_quantity', 'stock_consistent', 'stock_diagnostics', 'recorded_ordinary_quantity', 'recorded_lot_quantity', 'recorded_damaged_quantity', 'recorded_cache_quantity']
const withoutVerified = response => {
  if (!response.value) return response
  const { stockDiagnostics, ...rest } = response.value
  return { value: { ...rest, items: rest.items.map(item => Object.fromEntries(Object.entries(item).filter(([key]) => !VERIFIED_ITEM_KEYS.includes(key)))) } }
}
const read = (api, db, shape, page, summary) => api.readInventoryCheckProductsSimple(adapter(db), shape.user, { ...shape.query, page: String(page), ...summary === false ? { summary: '0' } : {} },
  { lowStock, check: { organizationId: shape.org, viewerId: shape.user.id, canSeeStaffIdentity: () => true, ...shape.sessionId ? { sessionId: shape.sessionId } : {} } })
const settle = promise => promise.then(value => ({ value }), error => ({ error: { status: error.status, code: error.code, message: String(error.message) } }))

async function firstDifference(api, reference, seeds, shapes = SHAPES, worldOf = world) {
  let compared = 0
  for (const seed of seeds) {
    const { db } = worldOf(seed)
    for (const shape of shapes) {
      // The owner's plain-stock rule also moves an in-session list that ranks by stock with no branch: it is read against the twin (see byPlainStock).
      const referenceDb = shape.sessionId && byPlainStock(shape) ? twin(seed).db : db
      const first = await settle(read(reference, referenceDb, shape, 1))
      const last = Math.max(1, first.value ? first.value.totalPages : 1)
      for (const [page, summary] of [[1, true], [2, true], [last, true], [last + 1, true], [2, false], [last, false]]) {
        const [want2, got2] = [page === 1 && summary ? first : await settle(read(reference, referenceDb, shape, page, summary)), await settle(read(api, db, shape, page, summary))]
        try { assert.deepEqual(got2, want2) } catch (error) { return `seed ${seed} page ${page} summary ${summary} ${JSON.stringify({ org: shape.org, user: shape.user.id, session: shape.sessionId, ...shape.query })}\n${String(error.message).split('\n').slice(0, 24).join('\n')}` }
        compared++
      }
    }
  }
  return compared
}

const pickVerified = item => Object.fromEntries(VERIFIED_ITEM_KEYS.map(key => [key, item[key]]))
// Every product's stock columns as the reference shows them in the real world: the owner's rule moves where a product sits, never what its row shows.
async function verifiedColumns(reference, seed, shape) {
  const { db } = world(seed), seen = new Map()
  for (let page = 1; page <= 30; page++) {
    const read1 = await read(reference, db, { ...shape, query: { pageSize: '100', ...shape.query.branchId ? { branchId: shape.query.branchId } : {} } }, page)
    if (!read1.items.length) break
    for (const item of read1.items) if (item.checkable) seen.set(item.id, pickVerified(item))
  }
  return seen
}
// The no-branch stock requests: the order, rows, totals and summary equal the reference's answer on the twin (the plain stock is the figure), and every row shows the verified columns the reference shows for it in the real world.
async function ruleDifference(api, reference, seeds) {
  let compared = 0
  const moved = new Set()
  for (const seed of seeds) {
    for (const shape of SHAPES.filter(byPlainStock)) {
      const first = await settle(read(reference, twin(seed).db, shape, 1))
      const last = Math.max(1, first.value ? first.value.totalPages : 1)
      const columns = await verifiedColumns(reference, seed, shape)
      for (const [page, summary] of [[1, true], [2, true], [last, true], [last + 1, true], [2, false], [last, false]]) {
        const [want, got] = [await settle(read(reference, twin(seed).db, shape, page, summary)), await settle(read(api, world(seed).db, shape, page, summary))]
        const label = `seed ${seed} page ${page} summary ${summary} ${JSON.stringify({ org: shape.org, user: shape.user.id, ...shape.query })}`
        try { assert.deepEqual(withoutVerified(got), withoutVerified(want)) } catch (error) { return `${label}\n${String(error.message).split('\n').slice(0, 24).join('\n')}` }
        for (const item of got.value ? got.value.items : []) if (item.checkable) {
          try { assert.deepEqual(pickVerified(item), columns.get(item.id)) } catch (error) { return `${label} product ${item.id} shows another stock figure than the reference\n${String(error.message).split('\n').slice(0, 12).join('\n')}` }
          if (item.quantity === null) moved.add(item.id)
        }
        compared++
      }
    }
  }
  return { compared, moved: [...moved].sort((a, b) => a - b) }
}

const CHECK_NAMES = {
  cohortOnce: 'the new reader builds the cohort once in one page statement; the reference builds it three times',
  emptyPages: 'an empty page (past the end, or an empty list) is one round trip and two statements, like a valid page; the reference needs more',
  matrix: 'new equals old on every world, user, branch, filter, grouping and page',
  sole: 'one active branch and no branch chosen: every list equals the reference',
  inSession: 'in-session requests: new equals old for every session kind, filter, branch and page',
  plainRule: 'no branch chosen: the stock sort and filters rank by the plain stock; rows keep the verified figure the reference shows',
  realData: 'the matrix sees real data: ties, headers, tasks, inactive stock child, grouping, every status, a past-the-end page',
  mutants: 'mutants M1-M28, S1-S2 and T1-T3 are each caught',
  sentinel: 'mutants P1-P5 (the sentinel) are each caught',
  grouped: 'mutants G1-G8 (the grouped lists) are each caught',
}
const WHO = { admin, counter, 'no-stock': noStock }
const MATRIX_BRANCHES = { admin: ['all', '1', '2'], counter: ['all', '1'], 'no-stock': ['all', '1'] }
const UNITS = {}
// A unit is the smallest piece a part can run: a check, one world and one user of a matrix check, or one mutant. A mutant unit returns true when the comparison caught it.
const unit = (id, check, run, mutant = false, responses = 0) => { UNITS[id] = { check, run, mutant, responses } }

function defineUnits() {
  unit('cohort-once', CHECK_NAMES.cohortOnce, async ({ real, reference }) => {
    const { db } = world(1)
    const sqlOf = async api => { const b = adapter(db); await api.readInventoryCheckProductsSimple(b, admin, { branchId: '1' }, { lowStock, check: { organizationId: 1, viewerId: 1, canSeeStaffIdentity: () => true } }); return b }
    const [oldCall, newCall] = [await sqlOf(reference), await sqlOf(real)]
    const cohorts = call => call.sql.join('\n').split('cohort AS MATERIALIZED').length - 1
    assert.equal(cohorts(oldCall), 3, 'the reference builds the cohort in the count, the page and the summary')
    assert.equal(cohorts(newCall), 1, 'the new reader builds it once')
    assert.equal(newCall.calls, 1, 'one round trip')
  })

  const emptyPages = async (reader, reference) => {
    const { db } = world(1)
    const kinds = [{}, { sortBy: 'stock', sortDirection: 'desc' }, { stockState: 'low_stock' }, { checkState: 'issue' }, { checkState: 'not_checked' }, { query: 'serum' }, { groupBy: 'checked' }, { groupBy: 'category' }]
    let slower = 0
    const valid = adapter(db)
    await reader.readInventoryCheckProductsSimple(valid, admin, { branchId: '1', pageSize: '3', page: '1' }, { lowStock, check: { organizationId: 1, viewerId: 1, canSeeStaffIdentity: () => true } })
    const validStatements = valid.sql.length
    assert.ok(valid.calls === 1 && validStatements >= 2)
    for (const kind of kinds) for (const summary of [true, false]) for (const [page, extra] of [[1, {}], [99, {}], [1, { query: NOTHING }], [2, { query: NOTHING }]]) {
      const shape = { user: admin, org: 1, query: { branchId: '1', pageSize: '3', ...kind, ...extra } }
      const run = async (api) => { const b = adapter(db); await api.readInventoryCheckProductsSimple(b, shape.user, { ...shape.query, page: String(page), ...summary ? {} : { summary: '0' } }, { lowStock, check: { organizationId: 1, viewerId: 1, canSeeStaffIdentity: () => true } }); return b }
      const [now, before] = [await run(reader), await run(reference)]
      const label = JSON.stringify({ ...shape.query, page, summary })
      assert.equal(now.calls, 1, `one round trip: ${label}`)
      assert.equal(now.sql.length, validStatements, `the statements of a valid page only: ${label}`)
      if (before.calls > 1 || before.sql.length > validStatements) slower++
    }
    assert.ok(slower > 20, `the reference needed more statements for ${slower} empty pages (positive control)`)
  }
  unit('empty-pages', CHECK_NAMES.emptyPages, ({ real, reference }) => emptyPages(real, reference))

  // Cut along the worlds, the users and the branch chosen: every shape of the old loop is still read on every seed, each response six times (pages 1, 2, last, past the end, and two without the summary).
  for (const seed of SEEDS) for (const [who, user] of Object.entries(WHO)) for (const branch of MATRIX_BRANCHES[who]) {
    const shapes = SHAPES.filter(shape => shape.user === user && (shape.query.branchId || 'all') === branch && !byPlainStock(shape))
    unit(`matrix-${seed}-${who}-${branch}`, CHECK_NAMES.matrix, async ({ real, reference }) => {
      const result = await firstDifference(real, reference, [seed], shapes)
      assert.equal(typeof result, 'number', `first difference: ${result}`)
      console.log(`  ${result} full responses compared`)
      return result
    }, false, shapes.length * 6)
  }

  // With exactly one branch active and none chosen, the "Last checked" group follows that branch while the status and the summary counts still use every branch.
  const soleWorlds = new Map()
  const soleWorld = seed => { if (!soleWorlds.has(seed)) { const w = buildWorld(seed); extend(w.db); w.db.exec('UPDATE branches SET is_active=0 WHERE id<>1')
    // A header with no child is a row of the list that is not a product: a group counts its products without it (added here, not in the shared worlds, so the page boundaries of the others stay).
    w.db.exec("INSERT INTO system_flags(key,value) SELECT 'stock_transaction_permit',value FROM system_flags WHERE key='stock_schema_epoch'")
    w.db.prepare('INSERT INTO products(id,name,stock_quantity,parent_id,is_group,brand,brands,category,categories,unit,is_active) VALUES(901,?,4,NULL,1,?,?,?,?,?,1)').run('Childless header', 'B', 'B', 'Skin', 'Skin', 'pcs')
    w.db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(901,1,4)').run()
    w.db.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'")
    soleWorlds.set(seed, w) } return soleWorlds.get(seed) }
  const SOLE_SHAPES = SHAPES.filter(shape => shape.user === admin && !shape.query.branchId && !byPlainStock(shape))
  for (const seed of SEEDS) {
    unit(`sole-${seed}`, CHECK_NAMES.sole, async ({ real, reference }) => {
      const result = await firstDifference(real, reference, [seed], SOLE_SHAPES, soleWorld)
      assert.equal(typeof result, 'number', `first difference: ${result}`)
      const { db } = soleWorld(seed)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM branches WHERE is_active=1').get().n, 1)
      console.log(`  ${result} responses compared on a one-branch world`)
      return result
    }, false, SOLE_SHAPES.length * 6)
  }

  for (const seed of SEEDS) for (const [who, user] of Object.entries(WHO)) {
    const shapes = SESSION_SHAPES.filter(shape => shape.user === user)
    unit(`in-session-${seed}-${who}`, CHECK_NAMES.inSession, async ({ real, reference }) => {
      const result = await firstDifference(real, reference, [seed], shapes)
      assert.equal(typeof result, 'number', `first difference: ${result}`)
      console.log(`  ${result} in-session responses compared`)
      return result
    }, false, shapes.length * 6)
  }
  unit('in-session-rows', CHECK_NAMES.inSession, async ({ real }) => {
    const counts = new Map()
    for (const sessionId of SESSION_IDS) {
      const r = await settle(read(real, world(1).db, { user: admin, org: 1, sessionId, query: { branchId: '1', pageSize: '100' } }, 1))
      counts.set(sessionId, r.value ? r.value.items.length : `error ${r.error.code}`)
    }
    assert.ok(counts.get('task1') > 0 && counts.get('open1') > 0 && counts.get('old1') > 0, [...counts].join(' '))
    console.log(`  rows per session (branch 1): ${[...counts].map(([k, v]) => `${k}=${v}`).join(' ')}`)
  })

  unit('plain-rule', CHECK_NAMES.plainRule, async ({ real, reference }) => {
    const result = await ruleDifference(real, reference, SEEDS)
    assert.equal(typeof result, 'object', `first difference: ${result}`)
    assert.ok(result.compared > 100 && result.moved.length > 10, `${result.compared} comparisons, ${result.moved.length} products with no verified figure`)
    console.log(`  ${result.compared} full responses compared; products with no verified figure (moved by the rule): ${result.moved.join(',')}`)
    return result.compared
  }, false, SHAPES.filter(byPlainStock).length * SEEDS.length * 6)

  unit('real-data', CHECK_NAMES.realData, async ({ real }) => {
    const seen = { in_check: 0, ok: 0, issue: 0, not_checked: 0 }, statuses = new Set(), names = new Set(), groups = new Set()
    let empty = 0, header = false, inactiveChild = false, blanks = 0
    for (const seed of SEEDS) {
      const { db } = world(seed)
      for (const query of [{}, { groupBy: 'checked' }, { groupBy: 'category' }]) {
        const r = await read(real, db, { user: admin, org: 1, query: { branchId: '1', pageSize: '100', ...query } }, 1)
        if (query.groupBy) for (const g of r.grouping.groups) groups.add(g.key.slice(0, 2))
        if (!query.groupBy) for (const k of Object.keys(seen)) seen[k] += r.summary[k]
        for (const item of r.items) { if (item.checkable) statuses.add(item.check_status); if (!item.checkable) header = true; if (item.id === 900) inactiveChild = true; if (!String(item.name).trim()) blanks++; names.add(String(item.name).trim().toLowerCase()) }
      }
      if ((await read(real, db, { user: admin, org: 1, query: { branchId: '1', pageSize: '3' } }, 99)).items.length === 0) empty++
    }
    for (const [k, n] of Object.entries(seen)) assert.ok(n > 0, `${k} is never counted`)
    assert.deepEqual([...statuses].sort(), ['in_check', 'issue', 'not_checked', 'ok'])
    assert.ok(header && inactiveChild && blanks >= SEEDS.length * 3, `header ${header} inactive child ${inactiveChild} blank rows ${blanks}`)
    assert.ok(groups.size >= 3, [...groups].join())
    assert.equal(empty, SEEDS.length)
  })

  const MUTANTS = {
    // The final order of the page rows: without the family key two blank-named families (ids 998-1000, keys id:1000 < id:998) fall back to the row order.
    M1: ['inventoryCheckProducts.ts', "'family_num_sort')},__page.__family_root_id ASC,${IC_PAGE_INTRA_ORDER_SQL}`,", "'family_num_sort')},${IC_PAGE_INTRA_ORDER_SQL}`,"],
    // The ranking key loses its case/padding fold: name twins that differ only in case or padding would rank apart.
    M2: ['familyPagination.ts', 'SELECT p.family_key, lower(trim(COALESCE(p.parent_name, p.name))) AS fn FROM ${opts.cohortRows} p)\n        ORDER BY', 'SELECT p.family_key, COALESCE(p.parent_name, p.name) AS fn FROM ${opts.cohortRows} p)\n        ORDER BY'],
    // The summary's check facts ignore the chosen branch.
    M3: ['inventoryCheckProducts.ts', "'INDEXED BY inventory_check_items_done_pb', ' AND i.branch_id=@branchId')", "'INDEXED BY inventory_check_items_done_pb', '')"],
    // The grouped page rows come back in the plain name order.
    M4: ['inventoryCheckProducts.ts', "ORDER BY ${grouped ? grouped.rankingOrder : familyOrder('family_name', 'family_num_sort')}", "ORDER BY ${familyOrder('family_name', 'family_num_sort')}"],
    // The summary reads the page rows' cohort only: the page's own family count instead of the whole cohort.
    M5: ['inventoryCheckProducts.ts', 'const summaryColumns = `total_variants,', 'const summaryColumns = `(SELECT COUNT(*) FROM page_rows) AS total_variants,'],
    // The sentinel of an empty page counts rows, not families (on the summary page and on the summary-free page).
    M6: ['inventoryCheckProducts.ts', "'(SELECT families FROM __agg)' : '(SELECT COUNT(DISTINCT family_key) FROM cohort)'", "'(SELECT total_variants FROM __agg)' : '(SELECT COUNT(*) FROM cohort)'"],
    // A task counts as a count in progress.
    M7: ["inventoryCheckProducts.ts", "`json_extract(${alias}.scope_json, '$.membership') IS NOT 'task'`", "`1`"],
    // The family candidates of a page: children of a header are not read.
    M8: ['familyPagination.ts', 'CROSS JOIN products c INDEXED BY idx_products_parent_pg ON c.parent_id = r.id', 'CROSS JOIN products c INDEXED BY idx_products_parent_pg ON c.parent_id = r.id AND 0'],
    // An open count must win over a finished one: the summary's ok and issue counts forget to skip the products in check, and the page row shows the latest state before the open count.
    M11: ['inventoryCheckProducts.ts', "COALESCE(lkd,0)-(SELECT COUNT(*) FROM __opn WHERE substr(__lk,1,1)='d') AS ok", "COALESCE(lkd,0) AS ok"],
    // A finished item of an open count is treated as in progress; the status counts and the filter then move it from ok to in_check.
    M21: ['inventoryCheckProducts.ts', "ON i.session_id=s.id AND i.state='unstarted'", "ON i.session_id=s.id AND i.state IN ('unstarted','done')"],
    // An unstarted item of a closed count counts as in progress (the open-session partial index cannot serve it: the statement fails, which is also a difference).
    M22: ['inventoryCheckProducts.ts', "WHERE s.status='open' AND ${NOT_A_TASK_SQL('s')} AND s.organization_id", "WHERE ${NOT_A_TASK_SQL('s')} AND s.organization_id"],
    // A product with open items in two sessions is listed twice in the open list: the DISTINCT is dropped.
    M23: ['inventoryCheckProducts.ts', '__open AS MATERIALIZED (SELECT DISTINCT i.product_id', '__open AS MATERIALIZED (SELECT i.product_id'],
    // The not-checked filter forgets the products in an open check.
    M25: ['inventoryCheckProducts.ts', "{ outer: `p.__lk IS NULL AND ${NOT_IN_OPEN_SQL}` }", "{ outer: 'p.__lk IS NULL' }"],
    // T3-1: the seek without its state predicate (the partial index cannot serve it), the session test dropped, the seek order reversed.
    T1: ['inventoryCheckProducts.ts', "AND i.state IN ('done','issue') AND (i.session_id", "AND (i.session_id"],
    T2: ['inventoryCheckProducts.ts', " AND (i.session_id,i.branch_id) IN (SELECT id,branch_id FROM inventory_check_sessions WHERE status='closed' AND organization_id IS @checkOrg AND ${setRecordVisibleSql('inventory_check_sessions')})\n      ORDER BY i.updated_at DESC,i.session_id DESC LIMIT 1)`", "\n      ORDER BY i.updated_at DESC,i.session_id DESC LIMIT 1)`"],
    T3: ['inventoryCheckProducts.ts', "ORDER BY i.updated_at DESC,i.session_id DESC LIMIT 1)`", "ORDER BY i.updated_at ASC,i.session_id ASC LIMIT 1)`"],
    // The family total of page 1 reads the row count, not the family count.
    M26: ['inventoryCheckProducts.ts', "familyTotalSql: wantFacets ? '(SELECT families FROM __agg)' : undefined", "familyTotalSql: wantFacets ? '(SELECT total_variants FROM __agg)' : undefined"],
    // The in-check count is taken over the whole open list instead of the cohort's open products.
    M27: ['inventoryCheckProducts.ts', "(SELECT COUNT(*) FROM __opn) AS in_check", "(SELECT COUNT(*) FROM __open) AS in_check"],
    M13: ['inventoryCheckProducts.ts', "CASE WHEN __page.id IN (SELECT product_id FROM open_check) THEN 'in_check' WHEN latest.state='issue' THEN 'issue'\n    WHEN latest.state='done' THEN 'ok' ELSE", "CASE WHEN latest.state='issue' THEN 'issue'\n    WHEN latest.state='done' THEN 'ok' WHEN __page.id IN (SELECT product_id FROM open_check) THEN 'in_check' ELSE"],
    // The facets read the first brand and category only, not the extra values of brands and categories.
    M12: ['inventoryCheckProducts.ts', "COALESCE(c.${field === 'brand' ? 'brands' : 'categories'},'')),'||','\",\"')) choice\n    WHERE trim(choice.value)<>'' ORDER BY value COLLATE NOCASE,value LIMIT 201))` : \"'[]'\"\n  // The summary reads", "'')),'||','\",\"')) choice\n    WHERE trim(choice.value)<>'' ORDER BY value COLLATE NOCASE,value LIMIT 201))` : \"'[]'\"\n  // The summary reads"],
    // A parent is a row of the list: the leaf test (anti-join on the materialized parents) is dropped.
    M14: ['inventoryCheckProducts.ts', "const leafOnly = simple ? '__kid.parent_id IS NULL'", "const leafOnly = simple ? '1'"],
    // The page rows are re-read by id: the filters and the leaf test must be applied again there (a family member that fails the filter, or a header, would otherwise show).
    M15: ['inventoryCheckProducts.ts', "[...conditions, ...stockConditions], counts) : undefined", "['1=1'], counts) : undefined"],
    M16: ['inventoryCheckProducts.ts', "'NOT EXISTS (SELECT 1 FROM products child INDEXED BY idx_products_parent_pg WHERE child.parent_id=p.id AND child.id<>p.id)', '', stockConditions.length > 0)", "'1', '', stockConditions.length > 0)"],    // First-appearance ranking: the key tie-break reversed, the direction ignored, and a family total that counts rows instead of families.
    M17: ['familyPagination.ts', 'ORDER BY fn ${firstAppearance}, family_key ASC\n        LIMIT', 'ORDER BY fn ${firstAppearance}, family_key DESC\n        LIMIT'],
    M18: ['familyPagination.ts', 'ORDER BY fn ${firstAppearance}, family_key ASC\n        LIMIT', 'ORDER BY fn ASC, family_key ASC\n        LIMIT'],
    // F2: the page cut names its own order; without it the cut follows the grouping's order (by family key), not the ranking.
    M28: ['familyPagination.ts', 'ORDER BY fn ${firstAppearance}, family_key ASC\n        LIMIT', 'ORDER BY family_key ASC\n        LIMIT'],
    M19: ['familyPagination.ts', '`(SELECT COUNT(DISTINCT family_key) FROM ${opts.cohortRows})`} AS family_total', '`(SELECT COUNT(*) FROM ${opts.cohortRows})`} AS family_total'],
    // The page families are cut from the ranking one family late.
    M20: ['familyPagination.ts', "LIMIT @__familyPageSize OFFSET @__familyOffset)\n    ),` : `page_families AS MATERIALIZED (", "LIMIT @__familyPageSize OFFSET @__familyOffset + 1)\n    ),` : `page_families AS MATERIALIZED ("],
  }
  for (const [id, [file, from, to]] of Object.entries(MUTANTS)) {
    unit(id, CHECK_NAMES.mutants, async ({ reference }) => {
      const api = await bundleMutated('inventoryCheckProducts.ts', { [file]: [[from, to]] })
      const result = await firstDifference(api, reference, [2], ADMIN_SHAPES)
      return typeof result !== 'number'
    }, true)
  }
  const inSession = { S1: ['inventoryCheckProducts.ts', 'AND it.state=@checkItemState)', 'AND it.state<>@checkItemState)'], S2: ['inventoryCheckProducts.ts', "conditions.push('p.id IN (SELECT product_id FROM inventory_check_items WHERE session_id=@checkSession)')", "conditions.push('1=1')"] }
  for (const [id, [file, from, to]] of Object.entries(inSession)) {
    unit(id, CHECK_NAMES.mutants, async ({ reference }) => {
      const api = await bundleMutated('inventoryCheckProducts.ts', { [file]: [[from, to]] })
      return typeof await firstDifference(api, reference, [2], SESSION_SHAPES.filter(shape => shape.user === admin && shape.query.branchId === '1')) !== 'number'
    }, true)
  }
  const SENTINEL_MUTANTS = {
    // The sentinel's family total is read from the page (empty: 0) instead of the cohort.
    P1: ['inventoryCheckProducts.ts', 'THEN ${sentinelTotalSql} END AS __sentinel_total', 'THEN COALESCE(__page.__family_total,0) END AS __sentinel_total'],
    // The sentinel row is never returned (inner join): the empty page falls back to the count and summary statements.
    P2: ['inventoryCheckProducts.ts', 'LEFT JOIN __page ON 1=1', 'JOIN __page ON 1=1'],
    // The sentinel is not recognised on page 1 (the boundary of the offset): an empty list shows a junk row.
    P3: ['inventoryCheckProducts.ts', '(__page.__family_root_id IS NULL) AS __sentinel', '(__page.__family_root_id IS NULL AND @__familyOffset > 0) AS __sentinel'],
    // The summary of an empty page is dropped.
    P4: ['inventoryCheckProducts.ts', 'if (wantFacets && rows.length) { for (const name', 'if (wantFacets && rows.length && Number(rows[0].__sentinel) !== 1) { for (const name'],
    // The total of an empty page after page 1 is counted again: the count statement runs.
    P5: ['familyPagination.ts', '&& total === 0 && !answeredPastEnd)', '&& total === 0)'],
  }
  for (const [id, [file, from, to]] of Object.entries(SENTINEL_MUTANTS)) {
    unit(id, CHECK_NAMES.sentinel, async ({ reference }) => {
      const api = await bundleMutated('inventoryCheckProducts.ts', { [file]: [[from, to]] })
      let caught = false
      try { caught = typeof await firstDifference(api, reference, [2], ADMIN_SHAPES) !== 'number'; if (!caught) await emptyPages(api, reference) } catch { caught = true }
      return caught
    }, true)
  }
  const GROUPED_MUTANTS = {
    // A group's totals are counted from the rows of the page instead of every family of the scope.
    G1: ['familyPagination.ts', 'if (!groups.has(key)) groups.set(key, { key, families: Number(row.__group_families),', 'groups.set(key, { key, families: (groups.get(key)?.families ?? 0) + 1,'],
    // The checked groups are ordered oldest first, the category groups last to first (by key, not in the family ranking).
    G2: ['inventoryCheckGrouping.ts', "rankingOrder: '(family_num_sort IS NULL) ASC,family_num_sort DESC,family_name ASC'", "rankingOrder: '(family_num_sort IS NULL) ASC,family_num_sort ASC,family_name ASC'"],
    G3: ['inventoryCheckGrouping.ts', "rankingOrder: '(family_sort_value IS NULL) ASC,family_sort_value ASC,family_name ASC'", "rankingOrder: '(family_sort_value IS NULL) ASC,family_sort_value DESC,family_name ASC'"],
    // The family's date is its oldest finished item, not its newest.
    G5: ['inventoryCheckProducts.ts', "ORDER BY i.updated_at DESC,i.session_id DESC LIMIT 1)`\nconst LATEST_PACKED_SQL", "ORDER BY i.updated_at ASC,i.session_id ASC LIMIT 1)`\nconst LATEST_PACKED_SQL"],
    // The group totals count a family's rows, not the family once (the page rows carry the group columns of their family).
    G6: ['familyPagination.ts', 'COUNT(*) AS __group_families, SUM(__members)', 'COUNT(*) + 1 AS __group_families, SUM(__members)'],
  }
  const SOLE_MUTANTS = {
    // A header row (the world holds one with no child) counts as a product of its group.
    G4: ['familyPagination.ts', '(CASE WHEN COALESCE(p.is_group, 0) = 1 THEN 0 ELSE 1 END) AS __member', '1 AS __member'],
    // The date ignores the one active branch and reads every branch's newest item.
    G7: ['inventoryCheckGrouping.ts', "CASE WHEN ${SOLE_ACTIVE_BRANCH_SQL} IS NOT NULL THEN NULLIF(substr(p.__lcs,2),'')", "CASE WHEN 0 THEN NULLIF(substr(p.__lcs,2),'')"],
    // The sole branch's item is read without the branch (the index seek loses its branch term).
    G8: ['inventoryCheckProducts.ts', "` AND i.branch_id=${SOLE_ACTIVE_BRANCH_SQL}`)} END`", "'')} END`"],
  }
  for (const [id, [file, from, to]] of Object.entries(GROUPED_MUTANTS)) {
    unit(id, CHECK_NAMES.grouped, async ({ reference }) => {
      const api = await bundleMutated('inventoryCheckProducts.ts', { [file]: [[from, to]] })
      return typeof await firstDifference(api, reference, [2], ADMIN_SHAPES.filter(shape => shape.query.groupBy)) !== 'number'
    }, true)
  }
  for (const [id, [file, from, to]] of Object.entries(SOLE_MUTANTS)) {
    unit(id, CHECK_NAMES.grouped, async ({ reference }) => {
      const api = await bundleMutated('inventoryCheckProducts.ts', { [file]: [[from, to]] })
      return typeof await firstDifference(api, reference, SEEDS, SOLE_SHAPES.filter(shape => shape.query.groupBy), soleWorld) !== 'number'
    }, true)
  }
}
defineUnits()

const sessionUnits = seed => Object.keys(WHO).map(who => `in-session-${seed}-${who}`)
const PARTS = {
  basics: ['cohort-once', 'empty-pages', 'real-data', 'in-session-rows', 'sole-1', 'sole-2', 'sole-3'],
  ...Object.fromEntries(SEEDS.flatMap(seed => [
    [`matrix-${seed}-a`, [`matrix-${seed}-admin-all`, `matrix-${seed}-admin-2`]],
    [`matrix-${seed}-b`, [`matrix-${seed}-admin-1`, `matrix-${seed}-no-stock-all`, `matrix-${seed}-no-stock-1`]],
    [`matrix-${seed}-c`, [`matrix-${seed}-counter-all`, `matrix-${seed}-counter-1`]],
  ])),
  'in-session-1': [...sessionUnits(1), ...sessionUnits(2)],
  'in-session-2': sessionUnits(3),
  'plain-rule': ['plain-rule'],
  'mutants-1': ['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8', 'M11', 'M12', 'M13', 'M14', 'M15', 'M16', 'M17', 'M18', 'M19', 'M20'],
  'mutants-2': ['M21', 'M22', 'M23', 'M25', 'M26', 'M27', 'M28', 'S1', 'S2', 'T1', 'T2', 'T3'],
  'mutants-3': ['P1', 'P2', 'P3', 'P4', 'P5', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7', 'G8'],
}

const UNIT_COUNT = {}
for (const { check } of Object.values(UNITS)) UNIT_COUNT[check] = (UNIT_COUNT[check] || 0) + 1

async function runPart(name) {
  assert.ok(Object.hasOwn(PARTS, name), `unknown part ${name}`)
  const partStarted = Date.now()
  const ctx = { real: bundle('inventoryCheckProducts.ts'), reference: await bundleReference() }
  let passed = 0, compared = 0
  for (const checkName of new Set(PARTS[name].map(id => UNITS[id].check))) {
    const ids = PARTS[name].filter(id => UNITS[id].check === checkName)
    const survived = []
    for (const id of ids) {
      const started = Date.now()
      const result = await UNITS[id].run(ctx)
      if (UNITS[id].mutant) { if (!result) survived.push(id) } else if (typeof result === 'number') { assert.equal(result, UNITS[id].responses, `${id}: responses compared`); compared += result }
      console.log(`  ${id}: ${Math.round((Date.now() - started) / 1000)} s`)
    }
    assert.deepEqual(survived, [], `mutants that survived: ${survived.join(', ')}`)
    passed++
    console.log(`PASS ${checkName}${ids.length < UNIT_COUNT[checkName] ? ` [${ids.join(' ')}]` : ''}`)
  }
  console.log(`${passed} passed; ${compared} responses compared; ${Math.round((Date.now() - partStarted) / 1000)} s`)
}
const main = name => runPart(name).catch(error => { console.error(error); process.exit(1) })

module.exports = { main, PARTS, UNITS, CHECK_NAMES }
