const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const root = path.resolve(__dirname, '../..')
const worker = 'cloudflare/src/lib/pointsRedemptionRule.ts'
const front = 'frontend/src/utils/pointsRedemptionRule.ts'
const read = file => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n')
const normalizeImport = text => text.replace(/from '\.\/moneyPrecision(?:\.ts)?'/, "from './moneyPrecision'")

assert.equal(normalizeImport(read(worker)), normalizeImport(read(front)), 'the Worker and till copies of the redemption rule must be identical')

function load(text, requires) {
  const { outputText } = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', outputText)(mod, mod.exports, id => {
    if (!(id in requires)) throw new Error('unexpected import ' + id)
    return requires[id]
  })
  return mod.exports
}
const money = load(read('cloudflare/src/lib/moneyPrecision.ts'), {})
const copies = [worker, front].map(file => load(read(file), { './moneyPrecision': money, './moneyPrecision.ts': money }))
const rule = copies[0]

// The till's arithmetic before this module existed, kept verbatim as the oracle.
const asText = value => String(value || '')
const oldPointsStep = settings => Math.max(1, parseInt(asText(settings.customer_portal_redeem_points || '100'), 10) || 100)
const oldUsdV1 = settings => {
  const parse = value => {
    const text = String(value ?? '').trim()
    if (!text) return 0
    if (text.startsWith('-')) throw new Error('invalid_money_input')
    return money.roundMoney4(text)
  }
  try { return parse(settings.customer_portal_redeem_value_usd ?? '1') } catch { return NaN }
}
const oldUsdLegacy = settings => Math.max(0, Math.round((parseFloat(asText(settings.customer_portal_redeem_value_usd || '1')) || 1) * 100) / 100)
const oldKhr = (settings, exchangeRate) => {
  const raw = Math.max(0, Math.round(parseFloat(asText(settings.customer_portal_redeem_value_khr || String(exchangeRate))) || exchangeRate))
  return raw === 0 ? 0 : Math.max(1000, Math.ceil(raw / 1000) * 1000)
}

const values = ['', '0', '0.25', '0.5', '1', '2.5', 'abc', '-1', ' 0.333 ', '1e1', undefined, null, 0, 7]
for (const copy of copies) {
  for (const value of values) {
    const settings = { customer_portal_redeem_points: value, customer_portal_redeem_value_usd: value, customer_portal_redeem_value_khr: value }
    assert.ok(Object.is(copy.redeemPointsUnit(value), oldPointsStep(settings)), 'points unit for ' + JSON.stringify(value))
    assert.ok(Object.is(copy.redeemUnitValueUsdV1(value), oldUsdV1(settings)), 'v1 usd for ' + JSON.stringify(value))
    assert.ok(Object.is(copy.redeemUnitValueUsdLegacy(value), oldUsdLegacy(settings)), 'older usd for ' + JSON.stringify(value))
    for (const rate of [4100, 4000, 1, 3999.5]) {
      assert.ok(Object.is(copy.redeemUnitValueKhr(value, rate), oldKhr(settings, rate)), 'khr for ' + JSON.stringify(value) + ' at ' + rate)
    }
  }
}
assert.deepEqual(
  ['', '0', '0.25', '0.5', '1', '2.5', 'abc'].map(v => [rule.redeemUnitValueUsdV1(v), rule.redeemUnitValueUsdLegacy(v)]),
  [[0, 1], [0, 1], [0.25, 0.25], [0.5, 0.5], [1, 1], [2.5, 2.5], [NaN, 1]],
  'the table the lead asked for, both readings',
)
assert.equal(rule.redeemUnitValueKhr('', 4100), 5000)
assert.equal(rule.redeemUnitValueKhr('4100', 4100), 5000)
assert.equal(rule.redeemUnitValueKhr('0', 4100), 5000, 'a zero setting falls to the sale rate, as the till does')

const settings = { unitPointsSetting: '10', unitValueUsdSetting: '0.25', unitValueKhrSetting: '', exchangeRate: 4100 }
const check = (pointsRedeemed, discountUsd, discountKhr, extra = {}) =>
  rule.checkPointsDiscount({ ...settings, pointsRedeemed, discountUsd, discountKhr, ...extra })
const code = result => result && result.code

assert.equal(check(20, 0.5, 2050), null, 'honest v1 redemption: 2 units, usd x rate')
assert.equal(check(30, 0.75, 15000), null, 'honest older redemption: khr is units x the 5,000 step')
assert.equal(check(100, 1, 4100), null, 'a basket-capped, smaller discount stays allowed')
assert.equal(check(20, 0, 0), null, 'points with no discount are not this rule')
assert.equal(check(0, 0, 0), null)
assert.equal(code(check(0, 0.5, 2050)), 'membership_discount_without_points')
assert.equal(code(check(0, 0, 100)), 'membership_discount_without_points')
assert.equal(code(check(15, 0.25, 1000)), 'membership_points_not_whole_units')
assert.equal(code(check(10.5, 0.25, 1000)), 'membership_points_not_whole_units')
assert.equal(code(check(20, 0.51, 2091)), 'membership_discount_above_points_value')
assert.equal(check(20, 0.50004, 2050), null, 'only a rounding tolerance')
assert.equal(code(check(20, 0.5, 10001)), 'membership_discount_above_points_value')
assert.equal(check(20, 0.5, 10000), null, 'khr at units x step')
assert.equal(code(check(20, 0.5, 10001, { unitValueKhrSetting: '4100' })), 'membership_discount_above_points_value')
assert.equal(check(100, 2.5, 10250), null, 'full value, usd x rate')
assert.equal(check(20, 0.5, 2050, { unitPointsSetting: '' }) === null, false, 'default unit 100: 20 points is not a whole unit')
assert.equal(check(100, 0.5, 2050, { unitPointsSetting: undefined, unitValueUsdSetting: undefined, unitValueKhrSetting: undefined }), null, 'defaults: 100 points, $1, rate step')
assert.equal(code(check(100, 1.5, 6150, { unitPointsSetting: undefined, unitValueUsdSetting: undefined })), 'membership_discount_above_points_value')
for (const refusal of ['membership_discount_without_points', 'membership_points_not_whole_units', 'membership_discount_above_points_value']) {
  const sample = [check(0, 1, 0), check(15, 0, 0), check(20, 9, 0)].find(r => r && r.code === refusal)
  assert.ok(sample && sample.message.length < 80 && !/undefined|NaN/.test(sample.message), refusal + ' has a short plain message')
}

// A point value of zero or empty is worth nothing: no discount in either currency, whichever copy is asked.
for (const copy of copies) {
  for (const unitValueUsdSetting of ['', '  ', '0', 0, '0.00']) {
    for (const unitValueKhrSetting of ['', '5000']) {
      const worthless = { ...settings, unitValueUsdSetting, unitValueKhrSetting, pointsRedeemed: 20 }
      const label = JSON.stringify([unitValueUsdSetting, unitValueKhrSetting])
      assert.equal(code(copy.checkPointsDiscount({ ...worthless, discountUsd: 1, discountKhr: 0 })), 'membership_discount_above_points_value', 'usd ' + label)
      assert.equal(code(copy.checkPointsDiscount({ ...worthless, discountUsd: 0, discountKhr: 1000 })), 'membership_discount_above_points_value', 'khr ' + label)
      assert.equal(copy.checkPointsDiscount({ ...worthless, discountUsd: 0, discountKhr: 0 }), null, 'no discount ' + label)
    }
  }
}

console.log('PASS points redemption rule: twins identical, unit arithmetic equals the till oracle, rule cases')
