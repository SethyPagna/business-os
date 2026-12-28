// Receipt settings on a PC: sections at the left, switches in two columns, the receipt beside them; EN / KM / Both above
// the receipt never changes the stored print language.
// Run: node tests/receiptSettingsWide.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const page = read('../src/components/receipt-settings/ReceiptSettings.tsx')
const panel = read('../src/components/receipt-settings/AllFieldsPanel.tsx')
assert.match(page, /<nav [^>]*w-\[148px\][^>]*xl:flex/, 'the section list on a wide screen')
assert.match(page, /className="min-w-0 flex-1 pb-3 xl:hidden"/, 'one scrolling row of tabs below that, never wrapping')
assert.doesNotMatch(page, /flex-wrap lg:overflow-visible/)
assert.equal(page.match(/setT\('receipt_language'/g)?.length, 1, 'only the Language section stores the language')
assert.equal(page.match(/<ReceiptPreview tpl=\{previewTemplate\}/g)?.length, 2, 'both previews show the chosen preview language')
assert.match(panel, /grid-cols-1 gap-x-4[^"]*sm:grid-cols-2/, 'switches in two columns')
assert.doesNotMatch(panel, /'Hide' : 'Show'/)
console.log('PASS receipt settings: its own PC layout, preview language apart from the printed one')
