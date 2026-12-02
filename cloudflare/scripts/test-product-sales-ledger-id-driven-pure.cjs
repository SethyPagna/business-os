// The id-driven sales ledger (buildProductSalesLedgerSql({ requestedIds: true })) is
// driven from the requested ids through the product index. This pins the two things
// that must hold: the figures equal the whole-catalogue ledger's rows for the same
// products (returns, cancelled and not-paid sales, a product with no sale, a product
// sold in two branches, the date window, the grouped form), and the plan seeks the
// sale lines by product instead of scanning every one. The whole-catalogue text is
// pinned so that form stays byte-for-byte as it was.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')

const srcRoot = path.join(__dirname, '..', 'src')

function loadTs(filePath, exactStubs = {}) {
  const output = ts.transpileModule(fs.readFileSync(filePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: filePath,
  }).outputText
  const fallback = new Proxy({}, { get: (_t, property) => property === 'default' ? {} : () => undefined })
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(exactStubs, request)) return exactStubs[request]
    if (request.startsWith('.')) return fallback
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
    const loaded = { exports: {} }
    new Function('exports', 'require', 'module', '__filename', '__dirname', output)(
      loaded.exports, require, loaded, filePath, path.dirname(filePath),
    )
    return loaded.exports
  } finally {
    Module._load = originalLoad
  }
}

const businessDateWindow = loadTs(path.join(srcRoot, 'lib/businessDateWindow.ts'))
const salesAnalytics = loadTs(path.join(srcRoot, 'lib/salesAnalytics.ts'), {
  './removalLosses': loadTs(path.join(srcRoot, 'lib/removalLosses.ts')),
  './businessDateWindow': businessDateWindow,
})
const ledgerPath = process.env.LEDGER_SRC || path.join(srcRoot, 'lib/productSalesLedger.ts')
const { buildProductSalesLedgerSql } = loadTs(ledgerPath, { './salesAnalytics': salesAnalytics })

function setupDatabase() {
  const d1 = openDb([])
  d1.exec(`
    CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE sales (
      id INTEGER PRIMARY KEY, branch_id INTEGER, sale_status TEXT, created_at TEXT,
      subtotal_usd REAL, subtotal_khr REAL, discount_usd REAL, discount_khr REAL,
      membership_discount_usd REAL, membership_discount_khr REAL
    );
    CREATE TABLE sale_items (
      id INTEGER PRIMARY KEY, sale_id INTEGER, product_id INTEGER, branch_id INTEGER,
      quantity REAL, total_usd REAL, total_khr REAL, cost_price_usd REAL, cost_price_khr REAL
    );
    CREATE INDEX idx_sale_items_sale_id_pg ON sale_items (sale_id);
    CREATE INDEX idx_sale_items_product_branch_sale_pg ON sale_items (product_id, branch_id, sale_id);
    CREATE TABLE returns (
      id INTEGER PRIMARY KEY, sale_id INTEGER, branch_id INTEGER, status TEXT,
      return_scope TEXT, created_at TEXT
    );
    CREATE TABLE return_items (
      id INTEGER PRIMARY KEY, return_id INTEGER, product_id INTEGER, branch_id INTEGER,
      quantity REAL, total_usd REAL, total_khr REAL, cost_price_usd REAL, cost_price_khr REAL,
      return_to_stock INTEGER, stock_action TEXT
    );
    INSERT INTO products (id, name) VALUES (1,'a'),(2,'b'),(3,'c'),(4,'d'),(5,'e'),(6,'f'),(7,'g'),(8,'h'),(9,'i'),(10,'j'),
      (11,'k'),(12,'l'),(13,'m'),(14,'no sale'),(15,'sold in many ways'),(16,'sold beside 15, returned');

    INSERT INTO sales VALUES (100,1,'completed','2026-08-01 03:00:00',100,400000,0,0,0,0);
    INSERT INTO sale_items VALUES (100,100,1,1,5,100,400000,3,12000);
    INSERT INTO returns VALUES (200,100,1,'completed','customer','2026-09-05 03:00:00');
    INSERT INTO return_items VALUES (200,200,1,1,5,100,400000,3,12000,1,'restock');
    INSERT INTO sales VALUES (101,1,'cancelled','2026-09-05 03:00:00',50,200000,0,0,0,0);
    INSERT INTO sale_items VALUES (101,101,2,1,1,50,200000,20,80000);
    INSERT INTO returns VALUES (201,101,1,'completed','customer','2026-09-05 04:00:00');
    INSERT INTO return_items VALUES (201,201,2,1,1,50,200000,20,80000,1,'restock');
    INSERT INTO sales VALUES (102,1,'completed','2026-09-05 03:00:00',100,400000,50,200000,0,0);
    INSERT INTO sale_items VALUES (102,102,3,1,1,100,400000,10,40000);
    INSERT INTO returns VALUES (202,102,1,'completed','customer','2026-09-05 04:00:00');
    INSERT INTO return_items VALUES (202,202,3,1,1,100,400000,10,40000,1,'restock');
    INSERT INTO returns VALUES (203,NULL,1,'completed','customer','2026-09-05 04:00:00');
    INSERT INTO return_items VALUES (203,203,4,1,1,30,120000,5,20000,1,'restock');
    INSERT INTO sales VALUES (103,1,'completed','2026-09-05 03:00:00',40,160000,0,0,0,0);
    INSERT INTO sale_items VALUES (103,103,5,1,2,40,160000,8,32000);
    INSERT INTO returns VALUES (204,103,1,'completed','customer','2026-09-05 04:00:00');
    INSERT INTO return_items VALUES (204,204,5,1,1,20,80000,8,32000,0,'restock');
    INSERT INTO sales VALUES (104,1,'completed','2026-09-05 03:00:00',5,20000,0,0,0,0);
    INSERT INTO sale_items VALUES (104,104,6,1,1,5,20000,9,36000);
    INSERT INTO sales VALUES (105,1,'completed','2026-09-05 03:00:00',30,120000,0,0,0,0);
    INSERT INTO sale_items VALUES (105,105,7,1,3,30,120000,4,16000);
    INSERT INTO returns VALUES (205,105,1,'completed','customer','2026-09-05 04:00:00');
    INSERT INTO return_items VALUES (205,205,7,1,2,20,80000,4,16000,1,'restock');
    INSERT INTO sales VALUES (106,1,'completed','2026-09-05 03:00:00',50,200000,0,0,0,0);
    INSERT INTO sale_items VALUES (106,106,8,1,3,30,120000,4,16000);
    INSERT INTO sale_items VALUES (107,106,8,2,2,20,80000,4,16000);
    INSERT INTO returns VALUES (206,106,1,'completed','customer','2026-09-05 04:00:00');
    INSERT INTO return_items VALUES (206,206,8,1,5,50,200000,4,16000,1,'restock');
    INSERT INTO sales VALUES (108,1,'completed','2026-09-05 03:00:00',50,200000,0,0,0,0);
    INSERT INTO sale_items VALUES (108,108,9,1,3,30,120000,4,16000);
    INSERT INTO sale_items VALUES (109,108,9,2,2,20,80000,4,16000);
    INSERT INTO returns VALUES (207,108,2,'completed','customer','2026-09-05 04:00:00');
    INSERT INTO return_items VALUES (207,207,9,2,2,20,80000,4,16000,1,'restock');
    INSERT INTO sales VALUES (109,1,'completed','2026-09-05 03:00:00',50,200000,0,0,0,0);
    INSERT INTO sale_items VALUES (110,109,10,1,3,30,120000,4,16000);
    INSERT INTO sale_items VALUES (111,109,10,2,2,20,80000,4,16000);
    INSERT INTO returns VALUES (208,109,2,'completed','customer','2026-09-05 04:00:00');
    INSERT INTO return_items VALUES (208,208,10,NULL,2,20,80000,4,16000,1,'restock');
    INSERT INTO sales VALUES (110,1,'completed','2026-09-05 03:00:00',100,400000,0,0,0,0);
    INSERT INTO sale_items VALUES (112,110,11,1,1,1,4000,0.5,2000);
    INSERT INTO sale_items VALUES (113,110,11,2,1,99,396000,0.5,2000);
    INSERT INTO returns VALUES (209,110,NULL,'completed','customer','2026-09-05 04:00:00');
    INSERT INTO return_items VALUES (209,209,11,NULL,1,50,200000,0.5,2000,1,'restock');
    INSERT INTO sales VALUES (111,1,'completed','2026-09-05 03:00:00',50,200000,0,0,0,0);
    INSERT INTO sale_items VALUES (114,111,12,1,3,30,120000,4,16000);
    INSERT INTO sale_items VALUES (115,111,12,2,2,20,80000,4,16000);
    INSERT INTO returns VALUES (210,111,3,'completed','customer','2026-09-05 04:00:00');
    INSERT INTO return_items VALUES (210,210,12,3,2,20,80000,4,16000,1,'restock');
    INSERT INTO sales VALUES (112,1,'completed','2026-09-05 03:00:00',10,40000,0,0,0,0);
    INSERT INTO sale_items VALUES (116,112,13,1,0.6,6,24000,4,16000);
    INSERT INTO sale_items VALUES (117,112,13,2,0.4,4,16000,4,16000);
    INSERT INTO returns VALUES (211,112,3,'completed','customer','2026-09-05 04:00:00');
    INSERT INTO return_items VALUES (211,211,13,3,1,10,40000,4,16000,1,'restock');

    -- 14 has no sale at all. 15 is sold in a completed sale beside 16 (whose
    -- line is returned), in a cancelled sale, a not-paid sale and a July sale
    -- outside the September window, and in one sale at two branches with a
    -- return naming the second branch. 16 is never on the requested page that
    -- holds 15, so a return drive that wandered across products would show.
    INSERT INTO sales VALUES (120,1,'completed','2026-09-05 03:00:00',60,240000,6,24000,0,0);
    INSERT INTO sale_items VALUES (130,120,15,1,2,20,80000,4,16000);
    INSERT INTO sale_items VALUES (131,120,16,1,4,40,160000,5,20000);
    INSERT INTO returns VALUES (220,120,1,'completed','customer','2026-09-06 04:00:00');
    INSERT INTO return_items VALUES (220,220,16,1,1,10,40000,5,20000,1,'restock');
    INSERT INTO sales VALUES (121,1,'cancelled','2026-09-05 03:00:00',70,280000,0,0,0,0);
    INSERT INTO sale_items VALUES (132,121,15,1,7,70,280000,4,16000);
    INSERT INTO sales VALUES (122,1,'awaiting_payment','2026-09-06 03:00:00',10,40000,0,0,0,0);
    INSERT INTO sale_items VALUES (133,122,15,1,1,10,40000,4,16000);
    INSERT INTO sales VALUES (123,1,'completed','2026-07-01 03:00:00',40,160000,0,0,0,0);
    INSERT INTO sale_items VALUES (134,123,15,1,4,40,160000,4,16000);
    INSERT INTO sales VALUES (124,2,'completed','2026-09-07 03:00:00',50,200000,5,20000,0,0);
    INSERT INTO sale_items VALUES (135,124,15,1,3,30,120000,4,16000);
    INSERT INTO sale_items VALUES (136,124,15,2,2,20,80000,4,16000);
    INSERT INTO returns VALUES (221,124,2,'completed','customer','2026-09-08 04:00:00');
    INSERT INTO return_items VALUES (221,221,15,2,1,10,40000,4,16000,1,'restock');
  `)
  return d1
}

const d1 = setupDatabase()
const idsCte = 'WITH requested_ids(product_id) AS (SELECT DISTINCT CAST(value AS INTEGER) FROM json_each(@ids))'
const pages = [
  [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16],
  [14, 15],
  [15, 8, 9],
  [16],
  [14],
]
const window = { startDate: '2026-09-01' }
const optionSets = [
  ['plain', {}, {}],
  ['branch 1', { branchScoped: true }, { branchId: 1 }],
  ['branch 2', { branchScoped: true }, { branchId: 2 }],
  ['window', { saleClauses: ['s.created_at >= @startDate'] }, window],
  ['branch 2 + window', { branchScoped: true, saleClauses: ['s.created_at >= @startDate'] }, { branchId: 2, ...window }],
  ['grouped by day', { groupExpr: 'substr(s.created_at, 1, 10)', saleClauses: ['s.created_at >= @startDate'] }, window],
]

const rowsOf = (sql, params) => d1.prepare(sql).all(params)
const byProductAndGroup = (left, right) => (Number(left.product_id) - Number(right.product_id)) || String(left.grp ?? '').localeCompare(String(right.grp ?? ''))

function idDriven(options, params, ids, transform = (sql) => sql) {
  const sql = `${idsCte} SELECT * FROM (${transform(buildProductSalesLedgerSql({ ...options, requestedIds: true }))}) fin`
  return rowsOf(sql, { ...params, ids: JSON.stringify(ids) }).sort(byProductAndGroup)
}

function wholeCatalogue(options, params, ids) {
  const sql = `SELECT * FROM (${buildProductSalesLedgerSql(options)}) fin WHERE fin.product_id IN (SELECT value FROM json_each(@ids))`
  return rowsOf(sql, { ...params, ids: JSON.stringify(ids) }).sort(byProductAndGroup)
}

let compared = 0
let nonEmpty = 0
for (const [label, options, params] of optionSets) {
  for (const ids of pages) {
    const expected = wholeCatalogue(options, params, ids)
    const actual = idDriven(options, params, ids)
    assert.deepEqual(actual, expected, `${label}, ids ${ids.join(',')}: the id-driven ledger returns the whole-catalogue rows for those products`)
    compared += 1
    if (expected.length) nonEmpty += 1
  }
}
assert.ok(nonEmpty >= 20, `the comparison is not vacuous (${nonEmpty} non-empty of ${compared})`)

const planOf = (options, params) => d1.prepare(`EXPLAIN QUERY PLAN ${idsCte} SELECT * FROM (${buildProductSalesLedgerSql({ ...options, requestedIds: true })}) fin`)
  .all({ ...params, ids: '[15]' }).map((row) => String(row.detail)).join('\n')
for (const [label, options, params] of optionSets) {
  const plan = planOf(options, params)
  assert.match(plan, /SEARCH si USING INDEX idx_sale_items_product_branch_sale_pg \(product_id=\?/, `${label}: sale lines are sought by product`)
  assert.doesNotMatch(plan, /SCAN si\b/, `${label}: no scan over every sale line`)
}

const sha = (value) => crypto.createHash('sha256').update(value).digest('hex')
const wholeText = (options) => buildProductSalesLedgerSql(options)
assert.doesNotMatch(wholeText({}), /INDEXED BY|requested_ids/, 'the whole-catalogue form takes no ids and no pinned index')
assert.doesNotMatch(wholeText({ branchScoped: true }), /INDEXED BY|requested_ids/)
const PINNED_WHOLE_CATALOGUE = {
  plain: '9837ba40eb140f45b8ea87ea75a70ee0482053b988c9ad6d69bda3fea9284f7e',
  branchScoped: '171cc5a7f86cb5f91430ef58455b6df90f5188b207b89def0c41fc6c2cbe5aa8',
}
const collapsed = (text) => text.replace(/\s+/g, ' ').trim()
assert.equal(sha(collapsed(wholeText({}))), PINNED_WHOLE_CATALOGUE.plain, 'whole-catalogue ledger text is unchanged (whitespace aside, as the read-budget fingerprints see it)')
assert.equal(sha(collapsed(wholeText({ branchScoped: true }))), PINNED_WHOLE_CATALOGUE.branchScoped, 'whole-catalogue branch-scoped ledger text is unchanged (whitespace aside)')

if (process.env.LEDGER_MUTANTS !== '0') {
  const mutants = {
    'counts cancelled sales': (sql) => sql.split("COALESCE(NULLIF(s.sale_status, ''), 'completed') <> 'cancelled'").join('1=1'),
    'drives every id from the first id': (sql) => sql.replace('ON si.product_id = ids.product_id', 'ON si.product_id = (SELECT MIN(product_id) FROM requested_ids)'),
    'forgets the branch scope': (sql) => sql.split('si.branch_id = @branchId').join('1=1'),
    'drops the sale join scope': (sql) => sql.replace('JOIN sales s ON s.id = si.sale_id', 'JOIN sales s ON s.id = si.sale_id OR s.id = 120'),
  }
  for (const [name, transform] of Object.entries(mutants)) {
    let caught = false
    for (const [, options, params] of optionSets) {
      for (const ids of pages) {
        let rows
        try { rows = idDriven(options, params, ids, transform) } catch { caught = true; continue }
        if (JSON.stringify(rows) !== JSON.stringify(wholeCatalogue(options, params, ids))) caught = true
      }
    }
    assert.ok(caught, `mutant "${name}" must make the comparison fail`)
  }
}
console.log(`PASS id-driven sales ledger: ${compared} comparisons (${nonEmpty} non-empty) equal the whole-catalogue rows, the plan seeks by product, the whole-catalogue text is unchanged, 4 mutants caught`)
