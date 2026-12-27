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
const payExact = /\n( {2}const totalsRef = [\s\S]*?\n {2}const payExact = [\s\S]*?\n {2}\}\n)/.exec(pos)?.[1] ?? ''

const fixture = `
import React, { useRef, useState } from 'react'; import { createRoot } from 'react-dom/client'; import { flushSync } from 'react-dom';
import CartItem from './src/components/pos/CartItem.tsx';
const getCartLineId = (item) => item.cart_line_id
const productsById = new Map(), t = (key) => key
const getDisplayStock = () => 0
window.said = []; window.details = 0
const notify = (text) => { window.said.push(text) }
function Till() {
  const [active, setActive] = useState({ cart: [{ id: 7, cart_line_id: 'a', name: 'Serum', quantity: 1, applied_price_usd: 7.5, applied_price_khr: 30750, batch_id: 12, batch_label: '05/12/2026', batch_available_quantity: 59 }] })
  const patchActive = (patch) => setActive((current) => ({ ...current, ...patch }))
  const [statusPickerFor, setStatusPickerFor] = useState(null)
  const resolvedActiveId = 'one', loading = false, savingBlocked = false, changeProblem = null, checkoutInFlightRef = useRef(false), quantityRefusedRef = useRef('')
  const refuseTypedChange = () => {}, handleCheckout = () => {}
${updateQty}
${openStatusPicker}
  const totalUsd = active.cart.reduce((sum, item) => sum + item.quantity * 7.5, 0), totalKhr = totalUsd * 4100
  const setExactPayment = (currency, amount) => { window.paid = [currency, amount] }
${payExact}
  window.cart = active.cart.map((item) => item.quantity); window.picker = statusPickerFor !== null
  return <div><button id="exact" onClick={${exact}}>Exact</button><button id="complete" ${completeProps} onClick={openStatusPicker}>Complete</button>{active.cart.map((item) => <CartItem key={item.cart_line_id} item={item} branches={[]} t={t} moneyPrecisionVersion={1} onQtyChange={updateQty} ${lineProps}
    onPriceChange={() => {}} onDiscountChange={() => {}} onBranchChange={() => {}} onToggleTierTag={() => {}} onRemove={(id) => patchActive({ cart: active.cart.filter((entry) => getCartLineId(entry) !== id) })}
    onShowDetails={() => { window.details += 1 }} fmtUSD={String} fmtKHR={String} usdSymbol="$" khrSymbol="៛" />)}<button id="other">other</button></div>
}
createRoot(document.getElementById('root')).render(<Till />)
`
const built = await build({ stdin: { contents: fixture, loader: 'tsx', resolveDir: root, sourcefile: 'quantity-box-fixture.tsx' }, bundle: true, format: 'iife', platform: 'browser', write: false, jsx: 'automatic', logLevel: 'error', loader: { '.css': 'empty' } })

const browser = await chromium.launch()
try {
  const till = async () => {
    const page = await browser.newPage()
    await page.setContent('<div id="root"></div>')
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
  await check('touch: "3" and the plus gives 4, the minus gives 3 again, and what is in the box does not count twice', async ({ page, box, state }) => {
    await retype(page, box, '3')
    await touch(page, '[aria-label="increase_quantity"]')
    assert.deepEqual([(await state()).cart, await box.inputValue()], [[4], '4'])
    await touch(page, '[aria-label="decrease_quantity"]')
    await touch(page, '#complete')
    assert.deepEqual([(await state()).cart, (await state()).said], [[3], []])
    await retype(page, box, '')
    await touch(page, '[aria-label="increase_quantity"]')
    assert.deepEqual((await state()).cart, [4], 'an empty box counts as the number on the line')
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
