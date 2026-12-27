'use strict'
// Telegram /shift and the app name the same drawer for a closed shift: the one it was closed on. A sale cancelled later moves neither (the app adds its note), and a
// count an administrator corrects afterwards is set against that same expected cash. An open shift stays live.
// Whole Worker, full schema (harness/exact-shop.cjs), and the command itself (lib/telegram.ts telegramCommandReply) on the same database.
// Run: node scripts/test-telegram-shift-as-closed-pure.cjs
const path = require('node:path')
const root = path.join(__dirname, '..')
const { buildSync } = require(require.resolve('esbuild', { paths: [root] }))
const { createExactShop, SHOP, assert } = require('./harness/exact-shop.cjs')

const built = buildSync({ entryPoints: [path.join(root, 'src/lib/telegram.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', target: 'es2022', external: ['cloudflare:*', 'node:*'], logLevel: 'error' })
const telegram = { exports: {} }
new Function('module', 'exports', 'require', built.outputFiles[0].text)(telegram, telegram.exports, require)

let passed = 0
const check = async (name, run) => { await run(); passed += 1; console.log(`PASS ${name}`) }
const cash = (usd) => [{ method: 'Cash', amount_usd: usd, amount_khr: 0 }]
// The shift lies on the day before, Cambodia time (UTC+7): opened at noon, a sale at one, closed at two. So no hour of the real clock changes this test.
const DAY = new Date(Date.now() + (7 - 24) * 3600000).toISOString().slice(0, 10)
const at = (hour) => `${DAY}T${String(hour - 7).padStart(2, '0')}:00:00.000Z`

;(async () => {
  const shop = await createExactShop({ rate: 4080, changeRate: 4000, loyalty: false })
  const { world } = shop
  const ok = (answer, what) => { assert.ok(answer.status < 300, `${what}: ${answer.status} ${answer.text.slice(0, 300)}`); return answer.json }
  /** A drawer opened with 100.00 and a sale of 25.00 in cash. */
  const openWithSale = async () => {
    const opened = ok(await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 100, opening_float_khr: 0 }, { as: 'clerk' }), 'open')
    const id = (opened.shift ?? opened).id
    world.raw.prepare('UPDATE shift_sessions SET opened_at=?, business_date=? WHERE id=?').run(at(12), DAY, id)
    ok(await shop.sell({ items: [{ product: 101, quantity: 2 }], payment: cash(25) }), 'sell')
    world.raw.prepare('UPDATE sales SET created_at=?').run(at(13).slice(0, 19).replace('T', ' '))
    return id
  }
  const row = (id) => world.row('SELECT * FROM shift_sessions WHERE id=?', id)
  const close = async (id, usd) => ok(await shop.call('POST', `/api/shifts/${id}/close`, { expected_revision: row(id).revision, closing_counted_usd: usd, closing_counted_khr: 0, closed_at: at(14), reason: 'end of the day' }), 'close')
  /** [closing cash, expected, difference] in dollars, as each of the two prints it. */
  const inApp = async (id) => {
    world.fresh()
    const { reconciliation } = ok(await shop.call('GET', `/api/shifts/${id}/history`), 'history').shift
    return [reconciliation.counted.usd, reconciliation.expected.usd, reconciliation.difference.usd]
  }
  const inTelegram = async (id) => {
    const text = await telegram.exports.telegramCommandReply(world.live().env, `/shift ${row(id).business_date}`, Date.now(), 'en')
    const amount = (label) => {
      const line = text.split('\n').find((entry) => entry.includes(label))
      const dollars = line?.match(/([+−]?)\$([\d,.]+)/)
      return dollars ? (dollars[1] === '−' ? -1 : 1) * Number(dollars[2].replaceAll(',', '')) : null
    }
    return { closing: amount('Closing'), expected: amount('Expected'), difference: amount('Difference') }
  }

  await check('a sale cancelled after the close leaves both on what the shift was closed on', () => world.run(async () => {
    const id = await openWithSale()
    await close(id, 125)
    assert.deepEqual([await inApp(id), await inTelegram(id)], [[125, 125, 0], { closing: 125, expected: 125, difference: 0 }], 'at the close')
    ok(await shop.cancel(1), 'cancel')
    assert.deepEqual([await inApp(id), await inTelegram(id)], [[125, 125, 0], { closing: 125, expected: 125, difference: 0 }], 'after the cancel')
  }))

  await check('a count corrected later is set against the expected cash of the close', () => world.run(async () => {
    const id = await openWithSale()
    await close(id, 125)
    ok(await shop.cancel(1), 'cancel')
    ok(await shop.call('PATCH', `/api/shifts/${id}`, { expected_revision: row(id).revision, closing_counted_usd: 120, reason: 'counted again' }), 'amend')
    assert.deepEqual(await inTelegram(id), { closing: 120, expected: 125, difference: -5 })
  }))

  await check('an open shift stays live', () => world.run(async () => {
    const id = await openWithSale()
    assert.equal((await inTelegram(id)).expected, 125)
    ok(await shop.cancel(1), 'cancel')
    assert.equal((await inTelegram(id)).expected, 100)
  }))

  world.dispose()
  console.log(`${passed} checks passed`)
})().catch((error) => { console.error(error); process.exit(1) })
