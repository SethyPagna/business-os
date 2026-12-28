// The quantity box of a line in the till, typed in with real keys: emptying it on the way to a new number keeps the line. Only the x, and the minus at 1, remove one.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, type Locator, type Page } from '@playwright/test'

const root = path.resolve(import.meta.dirname, '..')
const pos = fs.readFileSync(path.join(root, 'src/components/pos/POS.tsx'), 'utf8').replace(/\r\n/g, '\n')
// The till's own handler, so that the test follows what the page does with a number.
const updateQty = /\n( {2}const updateQty = [\s\S]*?\n {2}\}\n)/.exec(pos)?.[1]
assert.ok(updateQty, 'POS.tsx has updateQty')
assert.match(pos, /onQtyChange=\{updateQty\}/, 'the line sends its number to updateQty')
const openStatusPicker = /\n( {2}const openStatusPicker = [\s\S]*?\n {2}\}\n)/.exec(pos)?.[1]
assert.ok(openStatusPicker, 'POS.tsx has openStatusPicker')
// What the page puts on the line and on Complete for a number that is not taken.
const lineProps = /onQtyRefused=\{[^\n]*?\}\}/.exec(pos)?.[0] ?? '', completeProps = /(?<=onClick=\{openStatusPicker\} )onMouseDown=\{[^\n]*?\}\}/.exec(pos)?.[0] ?? ''
const exact = /onClick=\{([^\n]*?)\}>\{t\('pos_exact_amount'\)\} \{usdSymbol\}/.exec(pos)?.[1]
assert.ok(exact, 'the page has the button for the exact amount in dollars')
const payExact = /\n( {2}const \[exactDue, setExactDue\] = [\s\S]*?\n {2}\}\)\n)/.exec(pos)?.[1]
assert.ok(payExact, 'POS.tsx has the effect that pays the exact amount')
const takeTypedLine = /\n( {2}useEffect\(\(\) => \{\n {4}if \(!isActive\) return\n {4}let line: [\s\S]*?\n {2}\}, \[isActive, notify, t\]\)\n)/.exec(pos)?.[1]
assert.ok(takeTypedLine, 'POS.tsx takes a typed line before any press')
// The automatic wholesale price follows the number on the line one drawing later.
const wholesaleEffect = /\n( {2}const repriceWholesale = [\s\S]*?\n {2}\}, \[[^\n]*\]\)\n)/.exec(pos)?.[1]
assert.ok(wholesaleEffect, 'POS.tsx has the effect of the automatic wholesale price')

const fixture = `
import React, { useEffect, useRef, useState } from 'react'; import { createRoot } from 'react-dom/client'; import { flushSync } from 'react-dom';
import CartItem from './src/components/pos/CartItem.tsx';
import { applyWholesaleAutoPricing } from './src/components/pos/posCore.ts';
const getCartLineId = (item) => item.cart_line_id
const productsById = new Map(), t = (key) => key
// One rule for the whole visit, as on the page: a new one at every drawing would run the price effect again and hide a price that comes too late.
const wholesaleAutoRule = { enabled: true, minQuantity: 2 }
const getDisplayStock = () => 0
window.said = []; window.details = 0
const notify = (text) => { window.said.push(text) }
function Till() {
  const [orders, setOrders] = useState([
    { id: 'one', cart: [{ id: 7, cart_line_id: 'a', name: 'Serum', quantity: 1, applied_price_usd: 7.5, applied_price_khr: 30750, batch_id: 12, batch_label: '05/12/2026', batch_available_quantity: 59, ...window.product }] },
    { id: 'two', cart: [{ id: 8, cart_line_id: 'b', name: 'Toner', quantity: 1, applied_price_usd: 5, applied_price_khr: 20500, batch_id: 21, batch_label: '05/12/2026', batch_available_quantity: 40 }] },
  ])
  const [resolvedActiveId, setActiveId] = useState('one'), [isActive, setIsActive] = useState(true)
  const active = orders.find((order) => order.id === resolvedActiveId)
  const patchActive = (patch) => setOrders((all) => all.map((order) => order.id === resolvedActiveId ? { ...order, ...patch } : order))
  const completeSaleRef = useRef(null)
${takeTypedLine}
  window.orders = orders.map((order) => order.cart.map((item) => [item.quantity, item.applied_price_usd])); window.leaveTill = () => setIsActive(false)
  const updatePrice = (id, kind, value) => patchActive({ cart: active.cart.map((item) => getCartLineId(item) === id ? { ...item, base_price_usd: Number(value), applied_price_usd: Number(value) } : item) })
  const exchangeRate = 4100, moneyVersion = 1, repricePromotions = () => false
${wholesaleEffect}
  const [statusPickerFor, setStatusPickerFor] = useState(null)
  const loading = false, savingBlocked = false, changeProblem = null, checkoutInFlightRef = useRef(false), quantityRefusedRef = useRef('')
  const refuseTypedChange = () => {}, handleCheckout = () => {}
${updateQty}
${openStatusPicker}
  const totalUsd = active.cart.reduce((sum, item) => sum + item.quantity * item.applied_price_usd, 0), totalKhr = totalUsd * 4100
  const setExactPayment = (currency, amount) => { window.paid = [currency, amount] }
${payExact}
  window.cart = active.cart.map((item) => item.quantity); window.picker = statusPickerFor !== null
  return <div style={{ display: isActive ? 'block' : 'none' }}><button id="order-one" onClick={() => setActiveId('one')}>1</button><button id="order-two" onClick={() => setActiveId('two')}>2</button><button id="add" onClick={() => patchActive({ cart: [...active.cart, { ...active.cart[0], cart_line_id: 'c', quantity: 1 }] })}>add</button><button id="exact" onClick={${exact}}>Exact</button><button id="complete" ref={completeSaleRef} ${completeProps} onClick={openStatusPicker}>Complete</button>{active.cart.map((item) => <CartItem key={item.cart_line_id} item={item} branches={[]} t={t} moneyPrecisionVersion={1} onQtyChange={updateQty} ${lineProps}
    onPriceChange={updatePrice} onDiscountChange={() => {}} onBranchChange={() => {}} onToggleTierTag={() => {}} onRemove={(id) => patchActive({ cart: active.cart.filter((entry) => getCartLineId(entry) !== id) })}
    onShowDetails={() => { window.details += 1 }} fmtUSD={String} fmtKHR={String} usdSymbol="$" khrSymbol="៛" />)}<button id="other">other</button></div>
}
createRoot(document.getElementById('root')).render(<Till />)
// The menu of the app stands beside the till, not in it.
const menu = document.createElement('button'); menu.id = 'menu'; menu.onclick = () => window.leaveTill(); document.body.append(menu)
`
const built = await build({ stdin: { contents: fixture, loader: 'tsx', resolveDir: root, sourcefile: 'quantity-box-fixture.tsx' }, bundle: true, format: 'iife', platform: 'browser', write: false, jsx: 'automatic', logLevel: 'error', loader: { '.css': 'empty' } })

const browser = await chromium.launch()
try {
  const till = async (product = {}) => {
    const page = await browser.newPage()
    await page.setContent('<div id="root"></div>')
    await page.evaluate((fields) => { (window as unknown as { product: object }).product = fields }, product)
    await page.addScriptTag({ content: built.outputFiles[0].text })
    const box = page.locator('input[type="number"]').first()
    await box.waitFor()
    const state = () => page.evaluate(() => { const w = window as unknown as { cart: number[]; said: string[]; details: number }; return { cart: w.cart, said: w.said, details: w.details } })
    return { page, box, state }
  }
  const check = async (name: string, run: (tools: Awaited<ReturnType<typeof till>>) => Promise<void>) => {
    const tools = await till()
    await run(tools)
    await tools.page.close()
    console.log(`PASS ${name}`)
  }

  await check('Backspace, 1, 2 gives 12 on the same line', async ({ page, box, state }) => {
    await box.click()
    await page.keyboard.press('End')
    await page.keyboard.press('Backspace')
    assert.deepEqual((await state()).cart, [1], 'the empty box keeps the line')
    assert.equal(await box.inputValue(), '', 'and stays empty for the next key')
    await page.keyboard.press('1')
    await page.keyboard.press('2')
    await page.keyboard.press('Enter')
    assert.deepEqual(await state(), { cart: [12], said: [], details: 0 }, 'Enter takes the number and does not open the product')
  })
  await check('a part number typed over the old one, from 0 on, is taken when the box is left', async ({ page, box, state }) => {
    await box.click()
    await page.keyboard.press('Control+A')
    await page.keyboard.type('0.5')
    assert.deepEqual((await state()).cart, [1])
    await page.locator('#other').click()
    assert.deepEqual((await state()).cart, [0.5])
  })
  for (const typed of ['', '0', '-3']) await check(`"${typed}" puts the old number back`, async ({ page, box, state }) => {
    await box.click()
    await page.keyboard.press('Control+A')
    await page.keyboard.press('Backspace')
    await page.keyboard.type(typed)
    await page.keyboard.press('Tab')
    assert.deepEqual((await state()).cart, [1])
    assert.equal(await box.inputValue(), '1')
  })
  for (const [how, first] of [['over the marked number', 'Control+A'], ['behind the number', 'End']]) await check(`a scan ${how} changes nothing and says why`, async ({ page, box, state }) => {
    await box.click()
    await page.keyboard.press(first)
    await page.keyboard.type('0885123456789')
    await page.keyboard.press('Enter')
    assert.deepEqual(await state(), { cart: [1], said: ['not_enough_stock'], details: 0 })
    assert.equal(await box.inputValue(), '1')
  })
  await check('a typed number counts before the plus and the minus', async ({ page, box, state }) => {
    await box.click()
    await page.keyboard.press('Control+A')
    await page.keyboard.type('5')
    // Exact names: the line is a button itself, and its name holds the names of everything in it.
    await page.getByRole('button', { name: 'increase_quantity', exact: true }).click()
    assert.deepEqual((await state()).cart, [6])
    await page.getByRole('button', { name: 'decrease_quantity', exact: true }).click()
    assert.deepEqual((await state()).cart, [5])
  })
  // Complete pressed while the box is still open: with a mouse, and on a tablet, where a touched button does not leave the box.
  for (const [device, press] of [['mouse', (page: Page) => page.locator('#complete').click()], ['touch', (page: Page) => page.evaluate(() => { document.getElementById('complete')!.click() })]] as const) {
    for (const [typed, cart, open, said] of [['5', [5], true, []], ['60', [1], false, ['not_enough_stock']], ['0', [1], false, ['quantity_must_be_positive']], ['-1', [1], false, ['quantity_must_be_positive']], ['', [1], false, ['quantity_must_be_positive']]] as const) {
      await check(`${device}: "${typed}" and Complete at once: ${open ? 'the status window opens on that number' : 'the window stays shut and the page says why'}`, async ({ page, box, state }) => {
        await box.click()
        await page.keyboard.press('Control+A')
        await page.keyboard.press('Backspace')
        await page.keyboard.type(typed)
        await press(page)
        const picker = () => page.evaluate(() => (window as unknown as { picker: boolean }).picker)
        assert.deepEqual([(await state()).cart, await picker(), (await state()).said], [cart, open, said])
        if (open) return
        assert.equal(await box.inputValue(), '1', 'the old number is back')
        await press(page)
        assert.deepEqual([await picker(), (await state()).said], [true, said], 'the next press goes on with the number that is there')
      })
    }
  }
  // A touched button that does not leave the box takes the typed number first.
  const touch = (page: Page, button: string) => page.evaluate((selector) => { document.querySelector<HTMLElement>(selector)!.click() }, button)
  const retype = async (page: Page, box: Locator, text: string) => { await box.click(); await page.keyboard.press('Control+A'); await page.keyboard.press('Backspace'); await page.keyboard.type(text) }
  await check('touch: "3" and Exact pays for 3', async ({ page, box, state }) => {
    await retype(page, box, '3')
    await touch(page, '#exact')
    assert.deepEqual([(await state()).cart, await page.evaluate(() => (window as unknown as { paid: unknown }).paid)], [[3], ['usd', 22.5]])
  })
  // Wholesale from more than 2: at 3 a piece costs 8 instead of 10.
  const wholesale = { price_mode: 'selling', selling_price_usd: 10, selling_price_khr: 41000, wholesale_price_usd: 8, wholesale_price_khr: 32800, applied_price_usd: 10, applied_price_khr: 41000, base_price_usd: 10, base_price_khr: 41000 }
  // A mouse leaves the box first and presses then. On a slow page the press comes in after the number is drawn and before the price that follows it is.
  const slowMouse = (page: Page) => page.evaluate(async () => {
    (document.activeElement as HTMLElement).blur()
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
    document.getElementById('exact')!.click()
  })
  for (const [how, press] of [['touch', (page: Page) => touch(page, '#exact')], ['mouse', (page: Page) => page.locator('#exact').click()], ['mouse on a slow page', slowMouse]] as const) {
    const { page, box, state } = await till(wholesale)
    const paid = () => page.evaluate(() => (window as unknown as { paid: unknown }).paid)
    await retype(page, box, '3')
    await press(page)
    await page.waitForTimeout(200)
    assert.deepEqual([(await state()).cart, await paid()], [[3], ['usd', 24]], `${how}: Exact pays the wholesale price that the typed number brings`)
    await retype(page, box, '2')
    await press(page)
    await page.waitForTimeout(200)
    assert.deepEqual([(await state()).cart, await paid()], [[2], ['usd', 20]], `${how}: and the shelf price when the number falls back`)
    await page.close()
    console.log(`PASS ${how}: "3" and Exact pays 24 with the automatic wholesale price, not 30`)
  }
  await check('touch: "3" and the plus gives 4, the minus gives 3 again, and what is in the box does not count twice', async ({ page, box, state }) => {
    await retype(page, box, '3')
    await touch(page, '[aria-label="increase_quantity"]')
    assert.deepEqual([(await state()).cart, await box.inputValue()], [[4], '4'])
    await touch(page, '[aria-label="decrease_quantity"]')
    await touch(page, '#complete')
    assert.deepEqual([(await state()).cart, (await state()).said], [[3], []])
  })
  // A press that ended a refused number does nothing else in that line: it would count from the old number, and at 1 the minus takes the product off the order.
  const mouse = (page: Page, button: string) => page.locator(button).first().click()
  const minus = '[aria-label="decrease_quantity"]', plus = '[aria-label="increase_quantity"]', bin = '[aria-label="remove"]'
  for (const [device, press] of [['touch', touch], ['mouse', mouse]] as const) {
    for (const [typed, button, name, again, word] of [
      ['12', minus, 'minus', [], 'not_enough_stock'], ['12', plus, 'plus', [2], 'not_enough_stock'], ['12', bin, 'x', [], 'not_enough_stock'],
      ['0', minus, 'minus', [], 'quantity_must_be_positive'], ['', minus, 'minus', [], 'quantity_must_be_positive'], ['', plus, 'plus', [2], 'quantity_must_be_positive'],
    ] as const) {
      const { page, box, state } = await till({ batch_available_quantity: 10 })
      await retype(page, box, typed)
      await press(page, button)
      assert.deepEqual([await state(), await box.inputValue()], [{ cart: [1], said: [word], details: 0 }, '1'], `${device}: "${typed}" and the ${name}: the line stays as it was, and the page says why once`)
      await press(page, button)
      assert.deepEqual((await state()).cart, again, `${device}: "${typed}" and the ${name}: pressed again it does its work`)
      await page.close()
      console.log(`PASS ${device}: "${typed}" and the ${name} changes nothing, the next press does`)
    }
    const { page, box, state } = await till({ batch_available_quantity: 10 })
    await retype(page, box, '5')
    await press(page, minus)
    assert.deepEqual(await state(), { cart: [4], said: [], details: 0 }, `${device}: a number that is taken counts before the minus`)
    await press(page, '#add')
    await retype(page, box, '12')
    await page.locator(minus).nth(1).evaluate((button) => { button.id = 'second-minus' })
    await press(page, '#second-minus')
    assert.deepEqual(await state(), { cart: [4], said: ['not_enough_stock'], details: 0 }, `${device}: the minus of another line does what it says`)
    await page.close()
    console.log(`PASS ${device}: "5" and the minus gives 4, and another line is not held back`)
  }
  await check('a refused number left with Tab, then a press without a pointer (a screen reader): that is a press of its own', async ({ page, box, state }) => {
    await retype(page, box, '60')
    await page.keyboard.press('Tab')
    await touch(page, plus)
    assert.deepEqual([(await state()).cart, (await state()).said], [[2], ['not_enough_stock']])
  })
  // What is half typed in a line goes with the line when another order or another page is opened: it is taken before the press does its work.
  const ordersOf = (page: Page) => page.evaluate(() => (window as unknown as { orders: number[][][] }).orders)
  for (const [where, button] of [['another order is opened', '#order-two'], ['another page is opened', '#menu']]) await check(`touch: a typed quantity is kept when ${where}`, async ({ page, box, state }) => {
    await retype(page, box, '5')
    await touch(page, button)
    assert.deepEqual([await ordersOf(page), (await state()).said], [[[[5, 7.5]], [[1, 5]]], []])
  })
  await check('touch: a typed price is kept when another order is opened', async ({ page }) => {
    await retype(page, page.locator('input[type="number"]').nth(1), '6.25')
    await touch(page, '#order-two')
    assert.deepEqual(await ordersOf(page), [[[1, 6.25]], [[1, 5]]])
  })
  await check('touch: a quantity above the stock is refused aloud and the other order still opens', async ({ page, box, state }) => {
    await retype(page, box, '60')
    await touch(page, '#order-two')
    assert.deepEqual([await ordersOf(page), (await state()).said, await box.inputValue()], [[[[1, 7.5]], [[1, 5]]], ['not_enough_stock'], '1'])
  })
  await check('touch: a product added while a quantity is typed does not take it back', async ({ page, box }) => {
    await retype(page, box, '5')
    await touch(page, '#add')
    assert.deepEqual((await ordersOf(page))[0], [[5, 7.5], [1, 7.5]])
  })
  await check('the minus at 1 and the x remove the line', async ({ page, state }) => {
    await page.getByRole('button', { name: 'decrease_quantity', exact: true }).click()
    assert.deepEqual((await state()).cart, [])
    const other = await till()
    await other.page.getByRole('button', { name: 'remove', exact: true }).click()
    assert.deepEqual((await other.state()).cart, [])
    await other.page.close()
  })
} finally { await browser.close() }
