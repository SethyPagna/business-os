import assert from 'node:assert/strict'
import fs from 'node:fs'
import { receiptPreviewScreenCss, receiptPrinterBandMm } from '../src/utils/receiptScreenSheet.ts'
import { receiptSheetCardMaxWidth } from '../src/utils/receiptItemColumns.ts'
import { buildPrintablePreviewDocument, PRINT_DEFAULTS } from '../src/utils/printReceipt.ts'

// The printer's own blank strip: 80 mm roll, 72 mm form.
assert.equal(receiptPrinterBandMm({ onPrinterPaper: true, rollWidthMm: 80, printWidthMm: 72 }), 4)
// A roll no wider than the form (58/72 mm paper) has none, never a negative one.
assert.equal(receiptPrinterBandMm({ onPrinterPaper: true, rollWidthMm: 58, printWidthMm: 72 }), 0)
assert.equal(receiptPrinterBandMm({ onPrinterPaper: false, rollWidthMm: 80, printWidthMm: 72 }), 0)

assert.equal(receiptSheetCardMaxWidth(80), 'calc(80mm + 18px)')

// The screen rules never size the frame and never apply to print.
const css = receiptPreviewScreenCss(4)
assert.match(css, /margin: 4mm auto/)
assert.match(css, /box-shadow: 0 0 0 4mm #ffffff/)
assert.doesNotMatch(css, /(^|[\s;{])(width|height|padding-top):/)
assert.doesNotMatch(css, /@media print/)

const layout = { markup: '<div>x</div>', widthMm: 72, pageHeightMm: 100, continuousRoll: false, singleSheet: false, pageSizeMode: 'driver-forms' as const }
const html = buildPrintablePreviewDocument({ ...layout, screenBandMm: 4 }, { printSettings: PRINT_DEFAULTS, title: 'Receipt 1 - 80mm' })
assert.ok(html.includes(css), 'the print window carries the screen rules')
// The band is screen only: the printed rules are the same with and without it.
const printed = (doc: string) => doc.slice(doc.indexOf('@page'), doc.indexOf('</style>'))
assert.equal(printed(html), printed(buildPrintablePreviewDocument(layout, { printSettings: PRINT_DEFAULTS, title: 'Receipt 1 - 80mm' })))

// The heading, hint and buttons follow the app language; the document title does not.
const km = JSON.parse(fs.readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>
const khmer = buildPrintablePreviewDocument(layout, { printSettings: PRINT_DEFAULTS, title: 'Receipt 1 - 80mm', previewTranslate: (key) => km[key] })
assert.ok(khmer.includes(`<h1 class="receipt-toolbar-title">${km.receipt} 1 - 80mm</h1>`))
assert.ok(khmer.includes(`<p class="receipt-toolbar-subtitle">${km.receipt_print_window_hint}</p>`))
assert.ok(khmer.includes(`data-receipt-action="print">${km.print}</button>`))
assert.ok(khmer.includes(`data-receipt-action="close">${km.close}</button>`))
assert.ok(khmer.includes('<title>Receipt 1 - 80mm</title>'))

// The window toolbar wraps instead of cutting, and Print keeps its word on a phone.
const mainCss = fs.readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8')
assert.match(mainCss, /\[data-receipt-toolbar\],\s*\[data-receipt-toolbar\] > div \{\s*flex-wrap: wrap;/)
const receipt = fs.readFileSync(new URL('../src/components/receipt/Receipt.tsx', import.meta.url), 'utf8')
assert.match(receipt, /data-receipt-toolbar/)
assert.equal(receipt.match(/<span className="whitespace-nowrap">\{t\?\.\('print'\) \|\| 'Print'\}<\/span>/g)?.length, 2)
// Every sheet card on screen is the one shared card.
assert.equal(receipt.match(/receiptSheetCardMaxWidth\(/g)?.length, 1)

console.log('PASS receiptScreenSheet')
