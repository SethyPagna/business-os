// A sale discount above the subtotal leaves no total to record: "Record Sale As" does not stay open, the discount box takes
// the focus and the till says why. Runs the real effect of POS.tsx on the error the real totals rule throws.
// Run: node tests/posDiscountAboveSubtotal.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { transformSync } from 'esbuild'
import { posV1BasketTotals } from '../src/components/pos/posCore.ts'
import { SaleDiscountRefusedError } from '../src/utils/saleItemPricing.ts'

const source = fs.readFileSync(new URL('../src/components/pos/POS.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const from = '  useLayoutEffect(() => {\n    if (!statusPickerFor', to = '\n  }, [statusPickerFor, v1Basket.error])\n'
const start = source.indexOf(from), stop = source.indexOf(to, start)
assert.ok(start > 0 && stop > start, 'the till judges the status window it was asked to open')
const code = transformSync(source.slice(start, stop + to.length), { loader: 'tsx' }).code

const totals = (discountUsd: string): unknown => {
  try {
    posV1BasketTotals({ lines: [{ total_usd: 3 }] as never, exchangeRate: 4100, discountType: 'fixed', discountPercent: '', discountUsd, discountKhr: '', membershipUsd: '', membershipKhr: '', taxPercent: 0, feeUsd: 0, customerPaysFee: false })
    return null
  } catch (error) { return error }
}
const tooMuch = totals('20')
assert.ok(tooMuch instanceof SaleDiscountRefusedError && tooMuch.code === 'sale_discount_exceeds_subtotal', String(tooMuch))
assert.equal(totals('3'), null, 'a discount of the whole subtotal is not above it')

function asked(error: unknown, order: Record<string, unknown> = {}) {
  let open = true
  const said: string[] = [], focused: string[] = []
  const env = {
    statusPickerFor: 'order-1', active: order, moneyVersion: 1, v1Basket: { error }, SaleDiscountRefusedError,
    setStatusPickerFor: (id: string | null) => { open = id !== null },
    useLayoutEffect: (effect: () => void) => effect(),
    notify: (text: string) => said.push(text), pricingRefusalText: (refusal: { code?: string }) => String(refusal.code),
    document: { getElementById: (id: string) => ({ focus: () => focused.push(id), scrollIntoView() {} }) },
  }
  new Function('env', `with (env) { ${code} }`)(env)
  return { open, said, focused }
}

assert.deepEqual(asked(tooMuch), { open: false, said: ['sale_discount_exceeds_subtotal'], focused: ['pos-discount-usd'] })
assert.deepEqual(asked(new SaleDiscountRefusedError('sale_discount_exceeds_price', 'a')), { open: false, said: ['sale_discount_exceeds_price'], focused: [] }, 'a line discount is not the overall box')
assert.deepEqual(asked(null), { open: true, said: [], focused: [] }, 'a total that can be worked out opens the window')
assert.deepEqual(asked(tooMuch, { checkoutRequestId: 'sent-1' }), { open: true, said: [], focused: [] }, 'an order already sent is not judged here')
assert.match(source, /<input id="pos-discount-usd"/, 'the box that takes the focus')
console.log('PASS a discount above the subtotal stops at the discount box')
