// Three places that were hard to use on a phone: ordering by dragging only (Website editor), fields under 16px
// on the customer pages (an iPhone zooms in), and the receipt window under the notch.
// Source-shape check, like sheetSafeArea.test.ts. The buttons and sizes are pressed and measured in e2e/phone-ease.spec.ts.
// Run: node tests/phoneEaseThreePlaces.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'

const read = (relative: string) => fs.readFileSync(new URL(relative, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const editor = read('../src/components/catalog/CatalogEditorSurface.tsx')
const css = read('../src/styles/main.css')
const pos = read('../src/components/pos/POS.tsx')

assert.match(editor, /const ORDER_BUTTON_CLASS = 'inline-flex h-11 w-11 /, 'the order buttons are 44px')
assert.match(editor, /first=\{index === 0\}\n\s*last=\{index === promoItems\.length - 1\}/, 'promotion cards have up and down')
assert.match(editor, /first=\{index === 0\}\n\s*last=\{index === aboutBlocks\.length - 1\}/, 'About blocks have up and down')
// Moving down puts the next card before this one: the drag function does nothing for "before the next one".
for (const [move, list, card] of [['movePromoItemBefore', 'promoItems', 'item'], ['moveAboutBlockBefore', 'aboutBlocks', 'block']]) {
  assert.ok(editor.includes(`onUp={() => ${move}(${card}.id, ${list}[index - 1].id)}`), `${move}: up`)
  assert.ok(editor.includes(`onDown={() => ${move}(${list}[index + 1].id, ${card}.id)}`), `${move}: down`)
}

assert.match(css, /@media \(pointer: coarse\) \{\n\s*body\[data-public-portal='true'\] :is\(input, select, textarea\) \{ font-size: max\(16px, 1em\) !important; \}/, 'customer page fields are 16px on touch screens')

const receipt = pos.slice(pos.indexOf('{receiptQueue.length > 0 ? ('), pos.indexOf('<Receipt\n'))
assert.ok(receipt.includes('modal-viewport-safe') && receipt.includes('modal-panel-safe'), 'the receipt window keeps clear of the notch and the home bar')
assert.ok(!/fixed inset-0[^"]* p-4/.test(receipt), 'a padding class would win over the safe-area padding')

console.log('PASS phone ease: three places')
