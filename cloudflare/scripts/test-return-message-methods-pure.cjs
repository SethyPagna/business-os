'use strict'
// The Telegram message of a return names every way the money went back ("$5.00 (ABA) + 30,700៛ (Cash)"), when it is recorded, cancelled and brought back.
// Without it a refund by bank would read as no refund at all once it is cancelled: only cash counts for the drawer.
// Whole Worker, full schema (harness/exact-world.cjs); Telegram is answered here, nothing is sent. Run: node scripts/test-return-message-methods-pure.cjs
const { createDamagedLineShop, SERUM, assert } = require('./harness/damaged-line-shop.cjs')

const cash = (usd, khr = 0) => ({ method: 'Cash', amount_usd: usd, amount_khr: khr })
const aba = (usd) => ({ method: 'ABA', amount_usd: usd, amount_khr: 0 })

async function suite(sourceEdits) {
  const shop = await createDamagedLineShop({ rate: 4100, sourceEdits, bindings: { TELEGRAM_BOT_TOKEN: '1:test' }, settings: { telegram_chat_id: '-100200', telegram_language: 'en' } })
  const { world } = shop
  let sent = []
  world.answerOutside = (url, init) => {
    if (!url.startsWith('https://api.telegram.org/')) return null
    if (url.endsWith('/sendMessage')) sent.push(JSON.parse(init.body).text)
    return new Response('{"ok":true,"result":{}}', { headers: { 'content-type': 'application/json' } })
  }
  const sell = async (extra = {}) => shop.ok(await shop.sell({ items: [{ product: SERUM, quantity: 4 }], payment: [aba(500)], ...extra }), 'sell').id // 12.50 each
  const giveBack = async (sale, extra = {}) => shop.ok(await shop.returnItems(sale, [{ item: shop.saleItems(sale)[0].id, quantity: 1 }], extra), 'return').id
  /** The money lines of the one return message `act` sends. */
  const money = async (act, heading) => {
    sent = []
    await act()
    const messages = sent.filter((text) => text.includes(heading))
    assert.equal(messages.length, 1, `${heading}: ${JSON.stringify(sent)}`)
    return messages[0].split('\n').filter((line) => /Refund:|Debt lowered:/.test(line)).map((line) => line.replace(/^\W+/, ''))
  }

  try {
    for (const [name, refund, recorded, later = recorded] of [
      ['two methods, two currencies', [aba(5), cash(0, 30700)], 'Refund: $5.00 (ABA) + 30,700៛ (Cash)'],
      ['bank only', [aba(12.5)], 'Refund: $12.50 (ABA)'],
      ['a page that names no method: as before', undefined, 'Refund: $12.50 · 51,250៛', 'Refund: $12.50'],
    ]) await world.run(async () => {
      const sale = await sell()
      let id
      assert.deepEqual(await money(async () => { id = await giveBack(sale, refund ? { refund_payments: refund } : {}) }, 'Return recorded'), [recorded], `${name}: recorded`)
      assert.deepEqual(await money(async () => shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel'), 'Return cancelled'), [later], `${name}: cancelled`)
      assert.deepEqual(await money(async () => shop.ok(await shop.returnStatus(id, 'cancelled', 'completed'), 'bring back'), 'Return restored'), [later], `${name}: brought back`)
      if (!sourceEdits) console.log(`PASS ${name}`)
    })
    // $30 of $50 paid: one piece back lowers the debt and pays nothing out, so no refund is named.
    await world.run(async () => {
      const sale = await sell({ status: 'awaiting_payment', payment: [aba(30)] })
      assert.deepEqual(await money(() => giveBack(sale), 'Return recorded'), ['Debt lowered: $12.50'])
      if (!sourceEdits) console.log('PASS a return that only lowers the debt names no refund')
    })
  } finally { world.dispose() }
}

;(async () => {
  await suite()
  for (const [name, from] of [
    ['a new return', 'refundParts: JSON.parse(refund.columns.refund_payments), '],
    ['a cancelled return', 'refundParts: JSON.parse(row.refund_payments ?? "null"), '],
  ]) {
    await assert.rejects(suite({ bundle: [[from, '']] }), { code: 'ERR_ASSERTION' }, `control: without the methods of ${name} this test must fail`)
    console.log(`PASS control: ${name}`)
  }
  console.log('return message methods: all checks passed')
})().catch((error) => { console.error(error); process.exit(1) })
