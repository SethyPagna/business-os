// At most 100 promotions can be switched on and not ended (lib/saleItemPricing.ts). A sale prices against all of them at once, and one more used to stop every sale at every till; promotions of past years
// counted too, because nothing switches a rule off when it ends.
//
//   1. a rule the sale leaves out can never be open: random ends, typed dates and texts that are no date
//   2. the sale's guard still sees every rule change that can touch a price, and no longer stops for ended rules
//   3. creating, switching on and extending past the limit are refused, also for two saves at the same moment
//
// Run (from cloudflare/): node scripts/test-promotion-rule-limit-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const SRC = path.join(__dirname, '..', 'src')
const base = openDb(loadAll())
const routeDb = {
  prepare(sql) {
    const stmt = base.prepare(sql)
    return { get: async (params) => stmt.get(params), all: async (params) => stmt.all(params) ?? [], run: async (params) => { const info = stmt.run(params); return { changes: info.meta.changes, lastInsertRowid: Number(info.meta.last_row_id) } } }
  },
  async batch(items) { return base.batch(items) },
}
let bumps = 0
const overrides = {
  '../lib/db': { getDb: () => routeDb }, './db': { getDb: () => routeDb }, '../index': {},
  '../lib/auth': { requireAuth: async (c, next) => { c.set('user', { id: 7, username: 'staff', name: 'Staff' }); return next() } },
  '../lib/permissions': { hasPermission: () => true, getPermissionTier: () => 'full', getActionTier: () => 'full' },
  '../lib/cache': { bumpVersion: async () => { bumps += 1 } },
  '../durable-objects/broadcastHub': { broadcast: async () => {} },
}
const modules = new Map()
function load(rel) {
  if (modules.has(rel)) return modules.get(rel).exports
  const output = ts.transpileModule(fs.readFileSync(path.join(SRC, rel), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const mod = { exports: {} }
  modules.set(rel, mod)
  new Function('require', 'module', 'exports', output)((request) => {
    if (Object.hasOwn(overrides, request)) return overrides[request]
    if (!request.startsWith('.')) return require(request)
    return load(`${path.posix.normalize(path.posix.join(path.posix.dirname(rel), request))}.ts`)
  }, mod, mod.exports)
  return mod.exports
}
const pricing = load('lib/saleItemPricing.ts'), { windowOpen } = load('lib/businessDateWindow.ts')
const app = load('routes/promotions.ts').default
let seq = 0
const rid = () => `limit_${String(++seq).padStart(6, '0')}_abcdefgh`
async function send(method, url, body) {
  const res = await app.request(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, {}, { waitUntil() {}, passThroughOnException() {} })
  return { status: res.status, body: await res.json().catch(() => null) }
}
const DAY = 86_400_000
const day = (offset) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10)
const insert = (title, endsAt, active = 1) => base.prepare(`INSERT INTO promotion_rules (title, rule_type, percent_off, scope_type, product_ids, starts_at, ends_at, is_active, updated_at)
  VALUES (@title, 'percent_off', 10, 'products', '[1]', '2020-01-01', @endsAt, @active, '2026-12-01 00:00:00')`).run({ title, endsAt, active }).meta.last_row_id
const clear = () => base.exec('DELETE FROM promotion_rules; DELETE FROM audit_logs;')
const total = () => base.prepare('SELECT COUNT(*) AS n FROM promotion_rules').get().n
const liveRows = (since = pricing.liveRulesSince()) => base.prepare(pricing.LIVE_RULES_SQL).all({ rules_since: since })

async function main() {
  // 1. ends of every kind, against the function that decides whether a rule is open
  let state = 20261227
  const random = (n) => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return (state >>> 8) % n }
  const two = (n) => String(n).padStart(2, '0')
  const plain = () => `${2025 + random(3)}-${two(1 + random(12))}-${two(1 + random(31))}`
  const KINDS = [plain, plain, () => `${plain()}T${two(random(25))}:${two(random(60))}:00Z`, () => `${plain()} ${two(random(24))}:${two(random(60))}`, () => `${plain()}T10:00:00-12:00`, () => `${plain()}T10:00:00+14:00`,
    () => `${plain()}abc`, () => `${plain()} 25:99`, () => `${two(1 + random(28))}/${two(1 + random(12))}/2025`, () => String(2024 + random(4)), () => ` ${plain()}`, () => '', () => 'no end', () => null]
  const ends = Array.from({ length: 1500 }, () => KINDS[random(KINDS.length)]())
  const judge = (sql) => {
    let hidden = 0, left = 0
    for (let turn = 0; turn < 40; turn += 1) {
      const now = Date.parse('2025-01-01T00:00:00Z') + random(3 * 365 * 24) * 3_600_000
      const kept = new Set(base.prepare(sql).all({ ends: JSON.stringify(ends), rules_since: pricing.liveRulesSince(now) }).map((row) => row.key))
      ends.forEach((end, index) => { if (kept.has(index)) return; left += 1; if (windowOpen(null, end, now)) hidden += 1 })
    }
    return { hidden, left }
  }
  const listed = (condition) => `SELECT key FROM (SELECT key, value AS ends_at, 1 AS is_active FROM json_each(@ends)) WHERE ${condition}`
  const real = judge(listed(pricing.LIVE_RULE_SQL))
  assert.equal(real.hidden, 0, 'a rule that is left out is closed')
  assert.ok(real.left > 3000, `${real.left} left out`)
  for (const [label, condition] of Object.entries({
    'any text that begins with a past day is an ended rule': '(ends_at IS NULL OR substr(ends_at,1,10)>=@rules_since)',
    'an end that is no date is a past day': 'date(ends_at)>=@rules_since',
    'a time of day the database accepts and the evaluator does not': '(ends_at IS NULL OR date(ends_at) IS NOT substr(ends_at,1,10) OR substr(ends_at,1,10)>=@rules_since)',
  })) assert.ok(judge(listed(condition)).hidden > 0, `control not caught: ${label}`)
  console.log(`ok  ${real.left} ended rules left out of 40 clocks x 1,500 ends, none of them open; 3 wrong conditions caught`)

  // 2. the guard of a sale
  clear()
  for (let index = 0; index < 150; index += 1) insert(`Past ${index}`, day(-30 - index))
  const current = insert('Current', day(5)), always = insert('No end', null)
  const guard = async (change, undo) => {
    const since = pricing.liveRulesSince(), rules = liveRows(since), statement = pricing.pricingSourceGuard([{ id: 1, name: null }], rules, since)
    const sql = statement.sql.replace(/^SELECT CASE WHEN .*? OR EXISTS/s, 'SELECT CASE WHEN 0 OR EXISTS') // the rules' half: this database holds no product
    change()
    try { base.prepare(sql).get(statement.params); return 'saved' } catch (error) { assert.match(String(error), /malformed JSON/) /* how the guard stops a batch */; return 'refused' } finally { undo?.() }
  }
  assert.deepEqual(liveRows().map((row) => row.id), [current, always], '150 ended rules are not part of a sale')
  const run = (sql) => () => base.exec(sql)
  assert.equal(await guard(() => {}), 'saved', '152 switched-on rules, 2 of them open: the sale is saved')
  assert.equal(await guard(run(`UPDATE promotion_rules SET ends_at='${day(9)}' WHERE title='Past 3'`), run(`UPDATE promotion_rules SET ends_at='${day(-33)}' WHERE title='Past 3'`)), 'refused', 'an ended rule opened again')
  assert.equal(await guard(run(`UPDATE promotion_rules SET percent_off=50 WHERE id=${current}`), run(`UPDATE promotion_rules SET percent_off=10 WHERE id=${current}`)), 'refused', 'the open rule changed')
  assert.equal(await guard(() => insert('New', day(1)), run("DELETE FROM promotion_rules WHERE title='New'")), 'refused', 'a new rule')
  assert.equal(await guard(run(`UPDATE promotion_rules SET is_active=0 WHERE id=${current}`), run(`UPDATE promotion_rules SET is_active=1 WHERE id=${current}`)), 'refused', 'the open rule switched off')
  assert.equal(await guard(run("DELETE FROM promotion_rules WHERE title='Past 7'")), 'saved', 'an ended rule deleted')
  console.log('ok  the guard of a sale: 6 kinds of rule change, right each time')

  // A sale route that reads the live rules and guards without the day it read them for would be refused for ever once one ended rule exists: every guard names it, or no rule of that route is read this way.
  const forgets = (text) => {
    const guards = [...text.matchAll(/(?:pricingSourceGuard|classifyPricingSourceConflict)\(([^()]*)\)/g)].map((match) => match[1].split(',').map((part) => part.trim()).filter(Boolean))
    return text.includes('LIVE_RULES_SQL') && guards.some((args) => !/since$/i.test(args.at(-1)))
  }
  const readers = fs.readdirSync(path.join(SRC, 'routes')).filter((name) => name.endsWith('.ts')).map((name) => [name, fs.readFileSync(path.join(SRC, 'routes', name), 'utf8')])
  assert.ok(readers.some(([, text]) => /pricingSourceGuard\(/.test(text)))
  assert.deepEqual(readers.filter(([, text]) => forgets(text)).map(([name]) => name), [])
  assert.ok(forgets('LIVE_RULES_SQL; pricingSourceGuard(products, rows)') && !forgets('LIVE_RULES_SQL; pricingSourceGuard([product],rows,pricingRulesSince)'), 'control')
  console.log('ok  every sale route guards the rules it read')

  // 3. the limit where rules are written
  clear()
  const RULE = { title: 'Ten off', rule_type: 'percent_off', percent_off: 10, scope_type: 'category', category: 'Drinks', is_active: 1, ends_at: day(20) }
  const create = (extra = {}, id = rid()) => send('POST', '/rules', { ...RULE, ...extra, client_request_id: id })
  const update = (row, extra) => send('PUT', `/rules/${row.id}`, { ...RULE, title: row.title, ends_at: row.ends_at, is_active: row.is_active, ...extra, expected_updated_at: row.updated_at, client_request_id: rid() })
  const row = (id) => base.prepare('SELECT * FROM promotion_rules WHERE id = ?').get([id])
  for (let index = 0; index < 150; index += 1) insert(`Past ${index}`, day(-30 - index))
  const past = base.prepare("SELECT id FROM promotion_rules WHERE title='Past 1'").get().id
  for (let index = 0; index < 98; index += 1) insert(`Open ${index}`, index % 2 ? null : day(3))
  const ninetyNinth = rid(), first = await create({}, ninetyNinth)
  assert.equal(first.status, 200, JSON.stringify(first.body))
  const pair = await Promise.all([create({ title: 'A' }), create({ title: 'B' })])
  assert.deepEqual(pair.map((answer) => answer.status).sort(), [200, 409], 'two saves for the last place: one is saved')
  const refused = pair.find((answer) => answer.status === 409)
  assert.deepEqual(refused.body, { error: `There are already ${pricing.MAX_PRICING_RULES} promotions switched on. Switch off or delete one first.`, code: 'promotion_rule_limit' })
  assert.equal(liveRows().length, 100)
  const [rows, audits, raised] = [total(), base.prepare('SELECT COUNT(*) AS n FROM audit_logs').get().n, bumps]
  for (const [label, answer] of [['a new rule', await create()], ['an ended rule extended', await update(row(past), { ends_at: day(4) })], ['an ended rule without an end', await update(row(past), { ends_at: null })]]) {
    assert.equal(answer.status, 409, `${label} ${JSON.stringify(answer.body)}`)
    assert.equal(answer.body.code, 'promotion_rule_limit', label)
  }
  assert.deepEqual([total(), base.prepare('SELECT COUNT(*) AS n FROM audit_logs').get().n, bumps], [rows, audits, raised], 'a refusal writes nothing')
  assert.equal((await create({}, ninetyNinth)).body.id, first.body.id, 'a repeated request gets its first answer')
  assert.equal((await create({ is_active: 0, title: 'Off' })).status, 200, 'a rule that is off takes no place')
  assert.equal((await create({ ends_at: '2025-01-05', title: 'Ended' })).status, 200, 'an ended rule takes no place')
  const off = base.prepare("SELECT id FROM promotion_rules WHERE title='Off'").get().id
  assert.equal((await update(row(off), { is_active: 1 })).body.code, 'promotion_rule_limit', 'switching it on')
  assert.equal((await update({ ...row(off), updated_at: '2020-01-01 00:00:00' }, { is_active: 1 })).body.code, 'write_conflict', 'a rule somebody else changed says so, not the limit')
  assert.equal((await update(row(first.body.id), { percent_off: 15 })).status, 200, 'a rule that has its place can be edited')
  assert.equal((await update(row(first.body.id), { percent_off: 15, is_active: 0 })).status, 200)
  assert.equal((await update(row(off), { is_active: 1 })).status, 200, 'the free place can be used')
  assert.equal(liveRows().length, 100)
  insert('Past the limit already', null)
  assert.equal((await update(row(off), { is_active: 1, title: 'Renamed' })).status, 200, 'a shop already past the limit can still edit')
  console.log('ok  the limit: 100 open rules, never 101, and ended or switched-off rules take no place')

  // 4. the product lists of all open rules together stay short enough for a sale's capture
  clear()
  const ids = (from, count) => Array.from({ length: count }, (_, index) => from + index)
  const ofProducts = (count, from = 10_000) => ({ scope_type: 'products', category: null, product_ids: ids(from, count) })
  const TOO_MANY = { error: 'The promotions hold too many products or too much text. Use a category or a brand, or shorter titles.', code: 'promotion_rule_products' }
  const single = await create({ ...ofProducts(201), title: 'Long' })
  assert.deepEqual([single.status, single.body, total()], [400, TOO_MANY, 0], '201 products: refused, not cut to 200')
  // A rule of 200 five-digit products takes 1,201 bytes for its list and at most 430 and its texts for the rest.
  const LISTS = 30
  for (let index = 0; index < LISTS; index += 1) assert.equal((await create({ ...ofProducts(200, 10_000 + index * 200), title: `List ${index}` })).status, 200, `list ${index}`)
  const before = [total(), bumps]
  const over = await create({ ...ofProducts(200, 20_000), title: 'Too much' })
  assert.deepEqual([over.status, over.body], [409, TOO_MANY])
  assert.equal((await create({ title: 'ប្រូម៉ូសិន'.repeat(12), category: 'ប្រភេទ'.repeat(30) })).body.code, 'promotion_rule_products', 'long texts count too')
  assert.deepEqual([total(), bumps], before, 'a refusal writes nothing')
  assert.equal((await create({ ...ofProducts(20, 20_000), title: 'Fits' })).status, 200)
  assert.equal((await create({ ...ofProducts(200, 20_000), title: 'Off', is_active: 0 })).status, 200, 'a rule that is off')
  const change = (title, extra) => { const one = base.prepare('SELECT * FROM promotion_rules WHERE title = ?').get([title]); return update(one, { scope_type: one.scope_type, category: one.category, product_ids: JSON.parse(one.product_ids), ...extra }) }
  assert.equal((await change('Off', { is_active: 1 })).body.code, 'promotion_rule_products', 'switching it on')
  assert.equal((await change('Fits', { product_ids: ids(20_000, 200) })).body.code, 'promotion_rule_products', 'a longer list')
  assert.equal((await change('Fits', { product_ids: ids(30_000, 20), percent_off: 12 })).status, 200, 'other products, as many')
  base.prepare("UPDATE promotion_rules SET product_ids = ? WHERE title = 'List 0'").run([JSON.stringify(ids(10_000, 2000))])
  assert.equal((await change('Fits', { percent_off: 13 })).status, 200, 'a shop already past the limit can still edit')
  assert.equal((await change('Fits', { product_ids: ids(30_000, 10) })).status, 200, 'and shorten a list')
  assert.equal((await change('List 0', { percent_off: 13 })).status, 400, 'a stored list past 200 is not saved as it is')
  assert.equal((await change('List 0', { is_active: 0 })).status, 200, 'but it can be switched off')

  // What the limit counts is never less than what the rule takes in a sale's capture.
  const { normalizePromotionRule } = load('lib/promotionRules.ts')
  const counted = base.prepare(`SELECT ${pricing.ruleBytesSql((name) => `@${name}`)} AS n`)
  const captured = (one) => Buffer.byteLength(JSON.stringify(pricing.capturePricingRule(normalizePromotionRule(one, 1)))) + 1
  const TEXTS = ['', 'A', 'ផលិតផលថែរក្សាស្បែក', 'Say "hi" \\ again', 'line\nbreak\ttab', '🌸🌸', 'x'.repeat(120), '"'.repeat(120), '\u0001'.repeat(20)]
  const stored = (extra) => ({ id: 1234567, title: '', show_title: 0, rule_type: 'quantity_percent', min_quantity: 100000.5, save_usd: 12345.67, save_khr: 123456789, percent_off: 33.333333333, min_spend_usd: 12345.67, min_spend_khr: 123456789, label_style: 'percent', scope_type: 'products',
    product_ids: '[]', category: null, brand: null, badge_color: '#e11d48', starts_at: '2026-01-01', ends_at: '2026-12-31', is_active: 1, ...extra })
  for (const title of TEXTS) for (const other of TEXTS) for (const count of [0, 1, 200]) {
    const one = stored({ title: title.slice(0, 120), category: other, brand: title, product_ids: JSON.stringify(ids(99_990, count)) })
    const n = counted.get({ title: one.title, category: one.category, brand: one.brand, product_ids: one.product_ids }).n
    assert.ok(captured(one) <= n, `${captured(one)} bytes in a sale, ${n} counted`)
  }

  // With the most rules the limit lets through, a basket of 100 lines still has room, and one of 90 when every product carries a discount and a Khmer label of its own: measured on the text a sale really stores.
  const OWN_DISCOUNT = { discount_enabled: 1, discount_percent: 15, discount_starts_at: '2026-12-01T00:00:00.000Z', discount_ends_at: '2099-12-31T23:59:59.000Z', discount_label: 'បញ្ចុះតម្លៃពិសេសចុងឆ្នាំ', discount_badge_color: '#e11d48' }
  const product = (id, extra = {}) => ({ id, category: 'ផលិតផលថែរក្សាស្បែក', categories: 'ផលិតផលថែរក្សាស្បែក', brand: 'Some By Mi', brands: 'Some By Mi', selling_price_usd: 12.34, selling_price_khr: 50600, wholesale_price_usd: 10.11, discount_enabled: 0, discount_type: 'percent',
    discount_percent: 0, discount_amount_usd: 0, discount_amount_khr: 0, discount_starts_at: null, discount_ends_at: null, discount_label: null, discount_badge_color: null, ...extra })
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  const basket = (rules, count, extra) => {
    const lines = ids(50_000, count).map((id) => ({ line_key: uuid(id), source: 'promotion', product: pricing.capturePricingProduct(product(id, extra)), selling_price_input_usd: null, manual: { type: 'none', value: 0 } }))
    const pool = { version: 1, pool_key: uuid(1), evaluation_time: new Date().toISOString(), exchange_rate: 4100, rules: rules.map((one) => pricing.capturePricingRule(normalizePromotionRule(one, 1))), lines }
    const quantities = Object.fromEntries(lines.map((line) => [line.line_key, 1])), amounts = pricing.evaluateCapturedPricingPool(pool, quantities)
    const allocation = { version: 1, lines: lines.map((line) => ({ line_key: line.line_key, amount: amounts.get(line.line_key).total_usd })), discount_usd: 0, membership_discount_usd: 0, tax_usd: 0 }
    return Buffer.byteLength(pricing.serializeSaleItemPricing(pool, quantities, lines[0].line_key, allocation))
  }
  const fill = (extra) => {
    const rules = []
    let used = 0
    for (let id = 1; id <= pricing.MAX_PRICING_RULES; id += 1) {
      const one = stored({ id, rule_type: 'percent_off', percent_off: 10, min_quantity: 0, save_usd: 0, save_khr: 0, min_spend_usd: 0, min_spend_khr: 0, ...extra(id) })
      used += counted.get({ title: one.title, category: one.category, brand: one.brand, product_ids: one.product_ids }).n
      if (used > pricing.MAX_PRICING_RULES_BYTES) break
      rules.push(one)
    }
    return rules
  }
  const SETS = {
    'long product lists': fill((id) => ({ title: 'Week', product_ids: JSON.stringify(ids(10_000 + id * 200, 200)) })),
    'short rules': fill((id) => ({ title: 'A', product_ids: JSON.stringify(ids(10_000 + id * 10, 10)) })),
    'the longest Khmer titles': fill(() => ({ title: 'ប្រូម៉ូសិន'.repeat(12), scope_type: 'category', category: 'ផលិតផលថែរក្សាស្បែក' })),
  }
  for (const [label, rules] of Object.entries(SETS)) {
    const bytes = basket(rules, 100), worst = basket(rules, 90, OWN_DISCOUNT)
    assert.ok(rules.length >= 30 && Math.max(bytes, worst) <= pricing.MAX_PRICING_SNAPSHOT_BYTES, `${label}: ${bytes}, ${worst}`)
    console.log(`ok  ${label}: ${rules.length} rules at the limit, a basket of 100 lines takes ${bytes}, one of 90 with own discounts ${worst}, of ${pricing.MAX_PRICING_SNAPSHOT_BYTES} bytes`)
  }
  console.log('PASS test-promotion-rule-limit-pure')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
