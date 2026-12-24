// Promotions and product discounts run on the Cambodia calendar day, end date included; sales captured
// before that keep the reading they were priced with. Every instant below is a fixed clock.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { DatabaseSync } = require('node:sqlite')

const root = path.resolve(__dirname, '../..')
const cache = new Map()
function load(file) {
  const full = path.join(root, file)
  if (cache.has(full)) return cache.get(full).exports
  const mod = { exports: {} }; cache.set(full, mod)
  const { outputText } = ts.transpileModule(fs.readFileSync(full, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  new Function('module', 'exports', 'require', outputText)(mod, mod.exports, id => {
    if (!id.startsWith('.')) return require(id)
    const target = path.posix.join(path.posix.dirname(file), id.replace(/\.ts$/, '')) + '.ts'
    return load(target)
  })
  return mod.exports
}

const worker = {
  rules: load('cloudflare/src/lib/promotionRules.ts'), pool: load('cloudflare/src/lib/saleItemPricing.ts'),
  window: load('cloudflare/src/lib/businessDateWindow.ts'),
}
const till = {
  rules: load('frontend/src/utils/promotionRules.ts'), pool: load('frontend/src/utils/saleItemPricing.ts'),
  window: load('frontend/src/utils/businessTimeBounds.ts'),
}
const sql = load('cloudflare/src/lib/promotionRulesSql.ts')
const pricing = load('frontend/src/utils/pricing.ts')

// Cambodia wall clock (UTC+7).
const kh = text => Date.parse(text + '+07:00')
const moments = [
  ['2026-12-19T23:59:59', false], ['2026-12-20T00:00:00', true],
  ['2026-12-25T23:59:59', true], ['2026-12-26T00:00:00', false],
]
const window = { starts_at: '2026-12-20', ends_at: '2026-12-25' }
const product = { id: 7, selling_price_usd: 20, selling_price_khr: 82000, discount_enabled: 1, discount_type: 'percent', discount_percent: 10,
  discount_starts_at: window.starts_at, discount_ends_at: window.ends_at }
const rawRule = { id: 3, title: 'Week', rule_type: 'percent_off', percent_off: 25, scope_type: 'products', product_ids: '[7]', is_active: 1, ...window }

const db = new DatabaseSync(':memory:')
db.exec('CREATE TABLE products(id INTEGER, discount_enabled INTEGER, discount_type TEXT, discount_percent REAL, discount_amount_usd REAL, discount_amount_khr REAL, discount_starts_at TEXT, discount_ends_at TEXT)')
db.prepare('INSERT INTO products VALUES (7,1,?,10,0,0,?,?)').run('percent', window.starts_at, window.ends_at)

for (const [clock, open] of moments) {
  const at = new Date(kh(clock))
  for (const [name, side] of [['Worker', worker], ['till', till]]) {
    const rule = side.rules.normalizePromotionRule(rawRule)
    assert.equal(side.rules.isRuleActive(rule, at), open, `${name} rule at ${clock}`)
    assert.equal(side.rules.evaluatePromotionPricing(product, 1, [], 4100, at).active, open, `${name} product discount at ${clock}`)
  }
  assert.equal(pricing.isProductDiscountActive(product, at), open, `price helper at ${clock}`)
  const params = {}
  const where = sql.productDiscountActiveSql(params, at)
  const found = db.prepare(`SELECT COUNT(*) n FROM products p WHERE ${where}`).get(params).n
  assert.equal(found === 1, open, `SQL twin at ${clock}`)
}

// A bound that carries a time keeps its meaning.
assert.equal(worker.window.windowOpen('2026-12-20T10:00:00Z', null, Date.parse('2026-12-20T09:59:00Z')), false)
assert.equal(worker.window.windowOpen(null, '2026-12-20T10:00:00Z', Date.parse('2026-12-20T10:00:01Z')), false)
assert.equal(worker.window.windowOpen('2026-12-20T10:00:00Z', null, Date.parse('2026-12-20T10:00:00Z')), true)

const quantities = { line: 1 }
const poolOf = (side, productFields, rules, evaluationTime) => ({
  version: 1, pool_key: 'pool', evaluation_time: evaluationTime, exchange_rate: 4100, rules,
  lines: [{ line_key: 'line', source: 'promotion', product: productFields, selling_price_input_usd: null, manual: { type: 'none', value: 0 } }],
})
for (const [name, side] of [['Worker', worker], ['till', till]]) {
  const discount = pool => side.pool.evaluateCapturedPricingPool(pool, quantities).get('line').product_discount_usd
  const rule = side.rules.normalizePromotionRule(rawRule)

  // A sale priced before this rule holds date-only text: 06:00 Cambodia on the end date was already past
  // UTC midnight of that date, so it had no discount, and it still has none when re-read.
  const oldProduct = side.pool.capturePricingProduct({ ...product, discount_starts_at: null, discount_ends_at: null })
  const early = new Date(kh('2026-12-20T06:00:00')).toISOString()
  const lateEnd = new Date(kh('2026-12-25T12:00:00')).toISOString()
  const held = { ...oldProduct, discount_starts_at: '2026-12-20', discount_ends_at: '2026-12-25' }
  assert.equal(discount(poolOf(side, held, [], early)), 0, `${name}: old capture, start date morning`)
  assert.equal(discount(poolOf(side, held, [], lateEnd)), 0, `${name}: old capture, end date noon`)
  assert.equal(discount(poolOf(side, held, [], '2026-12-22T03:00:00.000Z')), 2, `${name}: old capture inside the window`)
  const heldRule = { ...rule, starts_at: '2026-12-20', ends_at: '2026-12-25' }
  const plain = { ...oldProduct, discount_enabled: 0 }
  assert.equal(discount(poolOf(side, plain, [heldRule], lateEnd)), 0, `${name}: old captured rule`)
  assert.equal(discount(poolOf(side, plain, [heldRule], '2026-12-22T03:00:00.000Z')), 5, `${name}: old captured rule inside its window`)

  // A new capture stores instants and is priced on the business day.
  const captured = side.pool.capturePricingProduct(product)
  assert.equal(captured.discount_starts_at, '2026-12-20T00:00:00+07:00')
  assert.equal(captured.discount_ends_at, '2026-12-25T23:59:59.999+07:00')
  assert.equal(discount(poolOf(side, captured, [], early)), 2, `${name}: new capture, start date morning`)
  assert.equal(discount(poolOf(side, captured, [], lateEnd)), 2, `${name}: new capture, end date noon`)
  assert.equal(discount(poolOf(side, plain, [side.pool.capturePricingRule(rule)], lateEnd)), 5, `${name}: new captured rule`)
}

// Both copies of the window helpers agree.
for (const value of ['', null, '2026-12-20', '2026-12-20T10:00', 'soon']) {
  for (const end of [false, true]) assert.equal(worker.window.explicitWindowBound(value, end), till.window.explicitWindowBound(value, end))
  assert.equal(worker.window.legacyWindowBound(value), till.window.legacyWindowBound(value))
}

// The announcement bar: the form stores instants of the business day and shows the plain date again.
assert.equal(till.window.businessDayBoundIso('2026-12-20', false), '2026-12-19T17:00:00.000Z')
assert.equal(till.window.businessDayBoundIso('2026-12-25', true), '2026-12-25T16:59:59.999Z')
assert.equal(till.window.businessDayOfBound('2026-12-19T17:00:00.000Z'), '2026-12-20')
assert.equal(till.window.businessDayOfBound('2026-12-25T16:59:59.999Z'), '2026-12-25')
assert.equal(till.window.businessDayOfBound('2026-12-20T00:00:00.000Z'), '2026-12-20')
assert.equal(till.window.businessDayOfBound('2026-12-20'), '2026-12-20')
const banner = db.prepare(`SELECT (${worker.window.dayBoundSql('?1', 'start', '%Y-%m-%dT%H:%M:%fZ')}) <= ?2 AND (${worker.window.dayBoundSql('?3', 'end', '%Y-%m-%dT%H:%M:%fZ')}) >= ?2 AS shown`)
for (const [clock, open] of moments) {
  assert.equal(Boolean(banner.get('2026-12-20', new Date(kh(clock)).toISOString(), '2026-12-25').shown), open, `banner date-only at ${clock}`)
}

console.log('PASS business day windows: both kernels, price helper and SQL at the four edges; old captures unchanged; new captures on the business day')
