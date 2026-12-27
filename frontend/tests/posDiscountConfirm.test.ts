// A discount above the shop's limit: the till asks an administrator before anything is stored or sent, sends the signed answer with the sale, and never keeps the password.
// The step is the till's own, cut from POS.tsx; the server's side is cloudflare/scripts/test-sale-discount-admin-pure.cjs.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { transformSync } from 'esbuild'
import { cartDiscountOverLimit, discountQuestion, discountTicketRefusalText } from '../src/components/pos/posDiscountConfirm.ts'
import { saleSubmitRefusalText } from '../src/api/saleSubmitErrors.ts'
import { saleRefusalReleaseKind } from '../src/components/pos/cashShiftRefusalRelease.ts'
import { settingsBucketForKey } from '../src/utils/portalPermissions.ts'
import { getSettingsRefreshChannels } from '../src/utils/settingsRefresh.ts'

const pos = fs.readFileSync(new URL('../src/components/pos/POS.tsx', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
const packs = Object.fromEntries(['en', 'km'].map((lang) => [lang, JSON.parse(fs.readFileSync(new URL(`../src/lang/${lang}.json`, import.meta.url), 'utf8')) as Record<string, string>]))
const quotes = (...lines: [string, number, number][]) => new Map(lines.map(([key, total_usd, manual_discount_usd]) => [key, { total_usd, manual_discount_usd }]))

{
  assert.equal(cartDiscountOverLimit(quotes(['a', 8, 2]), 0, undefined), null, 'an unset limit is 20')
  assert.deepEqual(cartDiscountOverLimit(quotes(['a', 7, 3], ['b', 90, 0]), 0, '20'), { highest: 30, sale: null, lines: [{ key: 'a', percent: 30 }], limit: 20 })
  assert.equal(cartDiscountOverLimit(quotes(['a', 1, 9]), 0, '0'), null, '0 is no limit')
  const over = cartDiscountOverLimit(quotes(['a', 7, 3]), 1, '20')!
  assert.deepEqual(discountQuestion(over, () => 'Serum', (key) => packs.en[key]), { title: 'An admin must confirm a discount above 20%', items: [{ label: 'Serum', value: '30%' }, { label: 'Whole sale', value: '40%' }], confirmLabel: 'Confirm' })
  assert.equal(settingsBucketForKey('pos_discount_admin_percent'), 'sales_policy')
  assert.ok(getSettingsRefreshChannels({ pos_discount_admin_percent: '30' }).includes('pos'), 'an open till hears of a new limit')
}
console.log('PASS the till finds the discounts above the limit and says which')

{
  const start = pos.indexOf("    // A discount above the shop's limit"), end = pos.indexOf('    checkoutInFlightRef.current = true\n', start)
  assert.ok(start > 0 && end > start, 'POS.tsx asks before it stores or sends')
  const step = transformSync(`const step = async () => {\n${pos.slice(start, end)}\nreturn { saleNumber, discountTicket } }`, { loader: 'ts' }).code
  const order = { id: 'one', saleRequestId: 'sale_1', cart: [{ id: 'a', name: 'Serum' }] }
  const run = async (options: { limit?: string; discount?: number; admin?: boolean; answers?: (string | Error)[]; cancel?: boolean; meanwhile?: () => void; orders?: unknown[] } = {}) => {
    const seen = { asked: [] as { otherAccount: boolean; title: string }[], requests: [] as Record<string, unknown>[], shown: [] as (string | null)[], said: [] as string[] }
    const answers = options.answers ?? ['ticket-1']
    const ordersRef = { current: options.orders ?? [order] }
    const env = {
      active: order, ordersRef, pricedCart: { quotes: quotes(['a', 10 - (options.discount ?? 3), options.discount ?? 3]) }, v1Basket: { totals: { discUsd: 0 } }, settings: { pos_discount_admin_percent: options.limit },
      newSaleRequestId: () => 'sale_new', cartDiscountOverLimit, discountQuestion, discountTicketRefusalText, getCartLineId: (item: { id: string }) => item.id, isAdminControlUser: () => options.admin === true, user: {}, checkoutScope: 1,
      checkoutInFlightRef: { current: false }, isActorReadScopeCurrent: () => true, notify: (text: string) => { seen.said.push(text) }, t: (key: string) => packs.en[key],
      requestDiscountTicket: async (request: Record<string, unknown>) => { seen.requests.push(request); const answer = answers.shift(); if (answer instanceof Error) throw answer; return answer },
      askForPassword: async (request: { otherAccount: boolean; title: string }, attempt: (password: string, username: string) => Promise<string | null>) => {
        seen.asked.push(request)
        if (options.cancel) return false
        while (answers.length) { const refusal = await attempt('secret-word', options.admin ? '' : 'dara'); seen.shown.push(refusal); if (refusal === null) { options.meanwhile?.(); return true } }
        return false
      },
    }
    return { result: await (new Function('env', `with(env) { ${step}\nreturn step() }`)(env)) as { saleNumber: string; discountTicket?: string } | undefined, seen }
  }
  const small = await run({ discount: 2 })
  assert.deepEqual([small.result, small.seen.asked], [{ saleNumber: 'sale_1', discountTicket: undefined }, []], 'up to the limit nobody is asked')
  const yes = await run()
  assert.deepEqual(yes.result, { saleNumber: 'sale_1', discountTicket: 'ticket-1' })
  assert.deepEqual(yes.seen.requests, [{ requestId: 'sale_1', percent: 30, username: 'dara', password: 'secret-word' }], 'the yes is for this sale number and this discount')
  assert.equal(yes.seen.asked[0].otherAccount, true, 'at a cashier\'s till the administrator types a name too')
  assert.equal((await run({ admin: true })).seen.asked[0].otherAccount, false, 'an administrator types only the password')
  assert.equal((await run({ cancel: true })).result, undefined, 'Cancel sends nothing')
  const retried = await run({ answers: [Object.assign(new Error('x'), { code: 'admin_confirmation_refused' }), new TypeError('Failed to fetch'), 'ticket-2'] })
  assert.deepEqual([retried.seen.shown, retried.result?.discountTicket], [[packs.en.admin_confirmation_refused, packs.en.discount_confirmation_failed, null], 'ticket-2'], 'a wrong password and a lost connection are said in the window, which stays open')
  const orders: unknown[] = [order]
  const changed = await run({ orders, meanwhile: () => { orders[0] = { ...order } } })
  assert.deepEqual([changed.result, changed.seen.said], [undefined, [packs.en.pos_order_changed_elsewhere]], 'an order changed while the window was open is not sent')
  assert.match(pos, /clientRequestId = saleNumber\n/, 'the sale goes out under the number that was confirmed')
  assert.match(pos, /\n {6}discount_ticket: discountTicket,\n/)
  assert.doesNotMatch(pos.replaceAll('askForPassword', ''), /saleData[\s\S]{0,6000}password/i, 'the password is not part of the sale')
}
console.log('PASS the administrator is asked before the sale is stored or sent')

for (const lang of ['en', 'km']) {
  const t = (key: string) => packs[lang][key]
  const error = Object.assign(new Error('An admin must confirm a discount above 15%.'), { status: 409, code: 'discount_admin_required', params: { limit: 15, percent: 30 } })
  assert.equal(saleSubmitRefusalText(error, t), packs[lang].discount_admin_required.replace('{limit}', '15'))
  assert.equal(saleRefusalReleaseKind(error), 'definitive', 'a till with an older limit gets its order back')
  for (const key of ['admin_username', 'pos_discount_admin_percent', 'pos_discount_admin_percent_desc', 'pos_discount_admin_title', 'invalid_discount_limit', 'discount_confirmed']) assert.ok(packs[lang][key], `${key} ${lang}`)
}
assert.match(pos, /code === 'discount_admin_required'\) void loadSettings\(\{ force: true \}\)/, 'and reads the limit again')
console.log('PASS a till with an older limit is told and asks on the next press')
