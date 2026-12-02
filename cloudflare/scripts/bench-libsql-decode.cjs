// T3-3 measurement, report only: what decoding Hrana responses costs, with plain node timing (src/lib/sql/hrana.ts decodeRows,
// the code the libSQL driver runs). Nothing is optimised and nothing is asserted: it prints tables.
// Why: Workers Free allows 10 ms of CPU per request and a Hrana answer is several times the bytes of the same rows from D1.
// Not a test (no `test-` prefix): a timing has no pass or fail here.
//
//   node scripts/bench-libsql-decode.cjs            tables: warm (median of 20) and cold (median of 5 fresh processes)
//
// Limits of the numbers: node on this laptop is not a Workers isolate (a Worker pays its own start-up and runs colder; timers in
// a Worker do not advance during CPU work, so only Node timing is possible); rows are synthetic but shaped like the app's.
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { loadLibsql } = require('./harness/sql_libsql_load.cjs')

const { decodeRows, parsePipelineResponse } = loadLibsql()

const int = (n) => ({ type: 'integer', value: String(n) })
const flt = (n) => ({ type: 'float', value: n })
const txt = (s) => ({ type: 'text', value: s })
const nul = { type: 'null' }
const KHMER = ['សាប៊ូ', 'ឡេលាបមុខ', 'ក្រែមបន្ទន់ស្បែក', 'ម្សៅ', 'ទឹកអប់', 'ជែលលាងមុខ']
const ISO = (i) => `2026-11-${String(1 + (i % 28)).padStart(2, '0')}T0${i % 10}:15:30.${String(i % 1000).padStart(3, '0')}Z`
const words = (i, n) => Array.from({ length: n }, (_, k) => `${KHMER[(i + k) % KHMER.length]}-${(i * 7 + k) % 97}`).join(' ')

const SHAPES = {
  'product page': {
    cols: ['id', 'name', 'name_km', 'barcode', 'sku', 'category_id', 'brand', 'price_usd', 'cost_usd', 'stock_quantity', 'is_active', 'image_path', 'created_at', 'updated_at'],
    row: (i) => [int(1000 + i), txt(`Item ${i} ${KHMER[i % 6]}`), txt(words(i, 2)), txt(String(8850000000000 + i)), txt(`SKU-${i}`), int(i % 40), txt(`Brand ${i % 25}`), flt(i % 17 + 0.35), flt(i % 11 + 0.1), int(i % 300), int(1), i % 3 ? txt(`products/${i}.webp`) : nul, txt(ISO(i)), txt(ISO(i + 1))],
  },
  'backup page': {
    cols: ['__bos_rowid', 'id', 'sale_id', 'product_id', 'kind', 'quantity', 'unit_price_usd', 'note', 'payload_json', 'created_at', 'updated_at'],
    row: (i) => [int(i + 1), int(50000 + i), int(7000 + (i >> 2)), int(1000 + (i % 900)), txt(i % 2 ? 'sale' : 'return'), int(1 + (i % 5)), flt(i % 9 + 0.5), i % 4 ? nul : txt(words(i, 3)), txt(JSON.stringify({ lines: [{ p: i, q: i % 5, price: i % 9 + 0.5 }], tender: 'cash', note: words(i, 6), ref: `R-${i}` })), txt(ISO(i)), txt(ISO(i + 2))],
  },
  'search-index page': {
    cols: ['id', 'normalized_name', 'name', 'barcode', 'category_id', 'stock_quantity', 'price_usd'],
    row: (i) => [int(1000 + i), txt(`${words(i, 2)} item ${i}`.toLowerCase()), txt(`Item ${i} ${KHMER[i % 6]}`), txt(String(8850000000000 + i)), int(i % 40), int(i % 300), flt(i % 17 + 0.35)],
  },
  'report page': {
    cols: ['sale_id', 'receipt_number', 'created_at', 'branch_id', 'cashier_id', 'customer_id', 'product_id', 'product_name', 'quantity', 'unit_price_usd', 'discount_usd', 'line_total_usd', 'cost_usd', 'profit_usd', 'tax_usd', 'rate', 'line_total_khr', 'payment_method', 'sale_status', 'category_name', 'brand', 'returned_quantity'],
    row: (i) => [int(9000 + (i >> 1)), txt(`BOS-2026-${100000 + i}`), txt(ISO(i)), int(1 + (i % 3)), int(10 + (i % 6)), i % 5 ? int(300 + (i % 400)) : nul, int(1000 + (i % 900)), txt(`Item ${i} ${KHMER[i % 6]}`), int(1 + (i % 4)), flt(i % 17 + 0.35), flt(0), flt((i % 17 + 0.35) * (1 + (i % 4))), flt(i % 11 + 0.1), flt(i % 7 + 0.25), flt(0), flt(4100), int(((i % 17) + 1) * 4100), txt('cash'), txt('Completed'), txt(`Category ${i % 40}`), txt(`Brand ${i % 25}`), int(0)],
  },
  'payment-method scan page (3 columns)': {
    cols: ['id', 'payment_method', 'payment_details'],
    row: (i) => [int(i + 1), txt(i % 3 ? 'cash' : 'aba+cash'), i % 2 ? txt(JSON.stringify([{ method: 'cash', amount: i % 50 + 1.5, currency: 'USD' }])) : nul],
  },
}

const SIZES = [50, 500, 1250, 2000]
const EXTRA = [['payment-method scan page (3 columns)', 200], ['payment-method scan page (3 columns)', 5000]]

function build(shapeName, rows) {
  const shape = SHAPES[shapeName]
  const result = {
    cols: shape.cols.map((name) => ({ name, decltype: null })),
    rows: Array.from({ length: rows }, (_, i) => shape.row(i)),
    affected_row_count: 0,
    last_insert_rowid: null,
    rows_read: rows,
    rows_written: 0,
    query_duration_ms: 1.25,
  }
  const hrana = JSON.stringify({ baton: null, base_url: null, results: [{ type: 'ok', response: { type: 'execute', result: { cols: [], rows: [], affected_row_count: 0 } } }, { type: 'ok', response: { type: 'execute', result } }, { type: 'ok', response: { type: 'close' } }] })
  const plain = JSON.stringify({ results: decodeRows(result).map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value instanceof Uint8Array ? [...value] : value]))), success: true, meta: {} })
  return { hrana, plain }
}

function once(text) {
  const t0 = performance.now()
  const parsed = JSON.parse(text)
  const t1 = performance.now()
  const checked = parsePipelineResponse(parsed)
  const t2 = performance.now()
  const rows = decodeRows(checked.results[1].response.result)
  const t3 = performance.now()
  return { parse: t1 - t0, validate: t2 - t1, decode: t3 - t2, total: t3 - t0, rows: rows.length }
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
const fmt = (n) => n.toFixed(2).padStart(7)

function warm(shapeName, rows) {
  const { hrana, plain } = build(shapeName, rows)
  for (let i = 0; i < 3; i += 1) { once(hrana); JSON.parse(plain) }
  const runs = Array.from({ length: 20 }, () => once(hrana))
  const plainRuns = Array.from({ length: 20 }, () => { const t = performance.now(); JSON.parse(plain); return performance.now() - t })
  return {
    bytes: hrana.length, plainBytes: plain.length,
    parse: median(runs.map((r) => r.parse)), validate: median(runs.map((r) => r.validate)), decode: median(runs.map((r) => r.decode)), total: median(runs.map((r) => r.total)),
    plainParse: median(plainRuns),
  }
}

function cold(shapeName, rows) {
  const runs = []
  for (let i = 0; i < 5; i += 1) {
    const out = spawnSync(process.execPath, [__filename, '--one', shapeName, String(rows)], { encoding: 'utf8' })
    if (out.status !== 0) throw new Error(`child failed: ${out.stderr}`)
    runs.push(JSON.parse(out.stdout))
  }
  return { total: median(runs.map((r) => r.total)) }
}

function main() {
  if (process.argv[2] === '--one') {
    const { hrana } = build(process.argv[3], Number(process.argv[4]))
    console.log(JSON.stringify(once(hrana)))
    return
  }
  const cases = [...Object.keys(SHAPES).filter((name) => !name.startsWith('payment')).flatMap((name) => SIZES.map((rows) => [name, rows])), ...EXTRA]
  console.log('Decode of one Hrana execute answer, ms. warm = median of 20 in one process; cold = median of 5 fresh processes, one decode each.')
  console.log('bytes: Hrana JSON vs the same rows as plain D1-style JSON. total = JSON.parse + shape check + decodeRows.\n')
  console.log('shape'.padEnd(40), 'rows'.padStart(5), 'KB'.padStart(7), 'x D1'.padStart(5), 'parse'.padStart(7), 'check'.padStart(7), 'decode'.padStart(7), 'warm'.padStart(7), 'cold'.padStart(7), 'D1 parse'.padStart(9))
  const table = []
  for (const [name, rows] of cases) {
    const w = warm(name, rows)
    const c = cold(name, rows)
    table.push({ name, rows, warm: w.total, cold: c.total, bytes: w.bytes })
    console.log(name.padEnd(40), String(rows).padStart(5), fmt(w.bytes / 1024), (w.bytes / w.plainBytes).toFixed(1).padStart(5), fmt(w.parse), fmt(w.validate), fmt(w.decode), fmt(w.total), fmt(c.total), fmt(w.plainParse).padStart(9))
  }
  console.log('\nrows decoded in 3 ms and in 10 ms, from the 2,000-row row of each shape (linear):')
  for (const name of Object.keys(SHAPES)) {
    const big = table.find((row) => row.name === name && row.rows === (name.startsWith('payment') ? 5000 : 2000))
    const perRowWarm = big.warm / big.rows
    const perRowCold = big.cold / big.rows
    console.log(name.padEnd(40), `warm: ${Math.floor(3 / perRowWarm)} rows / ${Math.floor(10 / perRowWarm)} rows`.padEnd(34), `cold: ${Math.floor(3 / perRowCold)} rows / ${Math.floor(10 / perRowCold)} rows`)
  }
  const budgets = JSON.parse(fs.readFileSync(path.join(__dirname, 'read-budget/budgets.json'), 'utf8'))
  const heaviest = [...budgets.shapes].sort((a, b) => Math.max(b.rows_max, b.rows_max_analyze || 0) - Math.max(a.rows_max, a.rows_max_analyze || 0)).slice(0, 20)
  console.log('\nThe 20 heaviest recorded shapes by rows READ (budgets.json). The fingerprints record statement hashes, not returned rows:')
  console.log('a read count is a scan, an upper bound on nothing the decoder sees. Decoded rows of these routes are bounded by their page size, not by this column.')
  for (const shape of heaviest) console.log(`${shape.id.padEnd(78)} ${String(Math.max(shape.rows_max, shape.rows_max_analyze || 0)).padStart(11)} read`)
}

main()
