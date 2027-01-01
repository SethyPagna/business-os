'use strict'
// A payment method renamed between cash and not cash moves no past money between drawer and bank, in an open and in a closed shift:
// a free name takes the kind of the old one along, a name in use is refused before anything is written.
// Whole Worker, full schema (harness/exact-shop.cjs). Run: node scripts/test-payment-method-rename-kind-pure.cjs
const { createExactShop, SHOP, assert } = require('./harness/exact-shop.cjs')

const SERUM = 101 // 12.50 each
const DAY = '2026-12-10'
const PASSWORD = 'exact-world-first-password-1' // the made-up administrator of harness/exact-world.cjs
const KINDS = "SELECT value FROM settings WHERE key='pos_payment_method_kinds'"
const LIST = "SELECT value FROM settings WHERE key='pos_payment_methods'"

async function suite(sourceEdits) {
  const log = (text) => { if (!sourceEdits) console.log(`PASS ${text}`) }
  const shop = await createExactShop({ rate: 4080, changeRate: 4000, loyalty: false, sourceEdits, settings: { pos_payment_methods: JSON.stringify(['Cash', 'ABA', 'Wing']) } })
  const { world } = shop
  const ok = (answer, what) => { assert.ok(answer.status < 300, `${what}: ${answer.status} ${answer.text.slice(0, 300)}`); return answer.json }
  const pay = (method, usd) => ({ method, amount_usd: usd, amount_khr: 0 })
  const rename = (from, to, scope = 'linked') => shop.call('POST', '/api/settings/payment-methods/replace', { from, to, scope, currentPassword: PASSWORD })
  const impact = (from, to) => shop.call('GET', `/api/settings/payment-methods/impact?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)
  const kinds = () => JSON.parse(world.row(KINDS)?.value ?? '{}')
  const methods = (list) => world.raw.prepare("UPDATE settings SET value=? WHERE key='pos_payment_methods'").run(JSON.stringify(list))
  /** 25.00 paid and 12.50 given back by one method, in one shift. Cash leaves 12.50 in the drawer, Wing nothing. */
  const shiftWith = async (method, closed) => {
    world.raw.prepare(`INSERT INTO shift_sessions(shift_code,user_id,user_name,branch_id,branch_name,business_date,opened_at,closed_at,opening_float_usd,opening_float_khr,opening_float_usd_registered,opening_float_khr_registered,scope_mode)
      VALUES('S-1',?,'clerk',?,'Shop',?,?,?,100,0,1,1,'shop_wide')`).run(world.users.clerk, SHOP, DAY, `${DAY}T01:00:00.000Z`, closed ? `${DAY}T10:00:00.000Z` : null)
    const sale = ok(await shop.sell({ items: [{ product: SERUM, quantity: 2 }], payment: [pay(method, 25)] }), 'sell').id
    ok(await shop.returnItems(sale, [{ item: shop.saleItems(sale)[0].id, quantity: 1 }], { refund_payments: [pay(method, 12.5)] }), 'return')
    world.exec(`UPDATE sales SET created_at='${DAY} 02:00:00'; UPDATE returns SET created_at='${DAY} 03:00:00'`)
    return world.row("SELECT id FROM shift_sessions WHERE shift_code='S-1'").id
  }
  const drawer = async (shift) => {
    world.fresh()
    return ok(await shop.call('GET', `/api/shifts/${shift}/history`), 'the shift').shift.reconciliation.expected.usd - 100
  }
  const everything = () => JSON.stringify(['sales', 'returns', 'settings', 'audit_logs'].map((table) => world.rows(`SELECT * FROM ${table} ORDER BY 1`)))

  try {
    for (const closed of [false, true]) for (const [from, inUse, free, left] of [['Wing', 'Cash', 'Cash till', 0], ['Cash', 'ABA', 'Bakong', 12.5]]) {
      const state = closed ? 'closed shift' : 'open shift'
      await world.run(async () => {
        const shift = await shiftWith(from, closed)
        assert.equal(await drawer(shift), left, `${state}, ${from}: the drawer before`)
        const before = everything()
        for (const answer of [await impact(from, inUse), await rename(from, inUse), await rename(from, inUse, 'settings_only')]) {
          assert.deepEqual([answer.status, answer.json.code], [409, 'payment_method_kind_differs'], `${from} into ${inUse}: ${answer.text.slice(0, 200)}`)
        }
        assert.equal(everything(), before, 'refused: nothing written')
        assert.equal(await drawer(shift), left, `${state}, ${from} into ${inUse}: the drawer stays`)
        log(`${state}: ${from} into ${inUse} is refused, the drawer stays ${left}`)

        const preview = ok(await impact(from, free), 'impact')
        const done = ok(await rename(from, free), 'rename')
        assert.deepEqual([done.linkedSales, done.linkedRefunds, preview.live_snapshots.sales, preview.live_snapshots.refunds], [1, 1, 1, 1])
        assert.equal(world.row('SELECT payment_method AS m FROM sales').m, free)
        assert.equal(await drawer(shift), left, `${state}, ${from} to ${free}: the drawer stays`)
        assert.deepEqual(kinds(), { [free.toLowerCase()]: left ? 'cash' : 'digital' })
        log(`${state}: ${from} to the new name ${free}, the drawer stays ${left}`)

        ok(await rename(free, from), 'back')
        assert.equal(await drawer(shift), left, 'and back')
        assert.deepEqual(kinds(), {}, 'no kind is left for a name nothing uses')
      })
    }
    await world.run(async () => {
      const shift = await shiftWith('Cash', true)
      methods(['ABA', 'Wing', 'Drawer'])
      const before = everything()
      assert.equal((await rename('Wing', 'Cash')).json.code, 'payment_method_kind_differs', 'a name only past sales use is in use')
      assert.equal(everything(), before)
      assert.equal(await drawer(shift), 12.5)
      log('a name only past sales use is in use')

      ok(await rename('Drawer', 'Cash box', 'settings_only'), 'no record to keep')
      assert.deepEqual(kinds(), {}, 'a method nothing was paid with takes the kind of its new name')
      world.raw.prepare("INSERT INTO settings(key,value) VALUES('pos_payment_method_kinds','{\"Cash box\":\"digital\"}')").run()
      ok(await rename('Cash box', 'Cash chest', 'settings_only'), 'a stored kind')
      assert.equal(kinds()['cash chest'], 'digital', 'a stored kind goes along')
      assert.deepEqual(JSON.parse(world.row(LIST).value), ['ABA', 'Wing', 'Cash chest'])
      log('without past records the name decides, a stored kind goes along')
    })
    // Before kinds were stored: 25.00 cash, Cash renamed to Till (so Till reads as not cash), then back to Cash and 25.00 more.
    const unpin = () => world.exec("DELETE FROM settings WHERE key='pos_payment_method_kinds'; UPDATE audit_logs SET details=json_remove(details,'$.kind') WHERE entity='payment_method'")
    const sellMore = async (method) => {
      ok(await shop.sell({ items: [{ product: SERUM, quantity: 2 }], payment: [pay(method, 25)] }), 'sell')
      world.exec(`UPDATE sales SET created_at='${DAY} 02:00:00'`)
    }
    for (const closed of [false, true]) for (const addedAgain of [false, true]) await world.run(async () => {
      const shift = await shiftWith('Cash', closed)
      world.exec("UPDATE returns SET status='cancelled'")
      methods(['Cash', 'ABA'])
      ok(await rename('Cash', 'Till'), 'the old rename')
      unpin()
      assert.equal(await drawer(shift), 0, 'the fault that is there')
      if (addedAgain) methods(['Till', 'ABA', 'Cash'])
      ok(await impact('Till', 'Cash'), 'impact')
      ok(await rename('Till', 'Cash'), 'back to Cash')
      assert.deepEqual(kinds(), {}, 'no guess is stored')
      await sellMore('Cash')
      assert.equal(await drawer(shift), 50)
      if (addedAgain) assert.equal((await rename('ABA', 'Cash')).json.code, 'payment_method_kind_differs', 'a method that never was cash stays refused')
      methods(['Cash', 'ABA', 'Till'])
      assert.equal((await rename('Till', 'Cash')).json.code, 'payment_method_kind_differs', 'a new Till, added after the old one became Cash, never was cash')
      log(`${closed ? 'closed' : 'open'} shift: Till, once Cash, ${addedAgain ? 'into Cash added again' : 'back to Cash'}: 25 + 25 = 50`)
    })
    await world.run(async () => {
      const shift = await shiftWith('Wing', true)
      methods(['Wing', 'ABA'])
      world.raw.prepare("INSERT INTO settings(key,value) VALUES('pos_payment_method_kinds','{\"Wing\":\"digital\"}')").run()
      ok(await rename('Wing', 'Cash'), 'a stored kind')
      assert.deepEqual(kinds(), { cash: 'digital' })
      assert.equal(await drawer(shift), 0)
      log('a method stored as not cash stays so under the name Cash')
    })
    for (const noted of [true, false]) await world.run(async () => {
      const shift = await shiftWith('Wing', false)
      for (const [from, to] of [['Wing', 'Wing Cash'], ['Wing Cash', 'Wing']]) { ok(await rename(from, to), to); if (!noted) unpin() }
      assert.equal((await rename('Wing', 'Cash')).json.code, 'payment_method_kind_differs', 'a name with cash in it on the way does not make Wing cash')
      assert.equal(await drawer(shift), 0)
      log(`Wing, for a while Wing Cash, into Cash is refused, ${noted ? 'kind noted' : 'renamed before kinds were noted'}`)
    })
    await world.run(async () => {
      const shift = await shiftWith('Wing', false)
      ok(await rename('Wing', 'Cash card'), 'not cash, whatever its name says')
      world.exec("DELETE FROM audit_logs WHERE entity='payment_method'")
      ok(await rename('Cash card', 'Card'), 'the kind is noted')
      assert.equal((await rename('Card', 'Cash')).json.code, 'payment_method_kind_differs', 'the noted kind wins over the oldest name')
      assert.equal(await drawer(shift), 0)
      log('a noted kind wins over the oldest name')
    })
  } finally { world.dispose() }
}

;(async () => {
  await suite()
  for (const [name, edit] of [
    ['a merge with the other kind is let through', ["code: \"payment_method_kind_differs\" };", "code: \"payment_method_kind_differs\" } && null;"]],
    ['the kind does not go along', ['if (nextKinds !== null) {', 'if (false) {']],
    ['a guess is stored', ['if (!nameDecides && ', 'if (']],
    ['a method that was cash is refused', ['if (wasCash || ', 'if (']],
    ['any cash name on the way counts', ['renamed = true;', 'renamed = true; if (isCashPaymentMethod(name)) return true;']],
    ['the noted kind is not read', ['if (given && rename.kind)', 'if (false)']],
  ]) {
    await assert.rejects(suite({ bundle: [edit] }), { code: 'ERR_ASSERTION' }, `control: ${name}: this test must fail`)
    console.log(`PASS control: ${name}`)
  }
  console.log('payment method renamed between cash and not cash: all checks passed')
})().catch((error) => { console.error(error); process.exit(1) })
