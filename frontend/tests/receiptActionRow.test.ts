import assert from 'node:assert/strict'
import fs from 'node:fs'

let failed = 0

type TestCallback = () => void | Promise<void>

async function runTest(name: string, fn: TestCallback): Promise<void> {
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

// N9(b) + N4 (owner, Sep 6 2026): "receipt action row order mirrored (Back on
// the left, Print/Image on the right; drop the redundant Open PDF action)".
// Download PDF is a distinct deterministic file export: unlike the HTML print
// popup, its physical MediaBox cannot be reflowed by Chrome.
// action row every receipt render site shows -- POS after-sale, the Sales sale
// detail, and reprint from the Sales list all mount this component.
const receiptSource = fs.readFileSync(new URL('../src/components/receipt/Receipt.tsx', import.meta.url), 'utf8')
const posSource = fs.readFileSync(new URL('../src/components/pos/POS.tsx', import.meta.url), 'utf8')
const salesSource = fs.readFileSync(new URL('../src/components/sales/Sales.tsx', import.meta.url), 'utf8')
const enPack = JSON.parse(fs.readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const kmPack = JSON.parse(fs.readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>

await runTest('every receipt render site funnels through the one Receipt action row', () => {
  // If a second receipt toolbar is ever added, this list must grow with it --
  // the mirrored order and the dropped action are not allowed to diverge.
  assert.match(posSource, /import\('\.\.\/receipt\/Receipt'\)/, 'POS after-sale mounts the shared Receipt')
  assert.match(salesSource, /import\('\.\.\/receipt\/Receipt'\)/, 'the Sales detail / reprint mounts the shared Receipt')
  assert.match(posSource, /<Receipt\b/)
  assert.match(salesSource, /<Receipt\b/)
})

await runTest('no receipt action row still renders Open PDF', () => {
  assert.doesNotMatch(receiptSource, /open_pdf/, 'the Open PDF label must be gone from the receipt toolbar')
  assert.doesNotMatch(receiptSource, /openReceiptPdf/, 'the Open PDF action must be gone, not just its label')
  assert.doesNotMatch(receiptSource, /exportReceiptPdf\('open'/)
  assert.doesNotMatch(receiptSource, /exportBothSeparately\('open'\)/)
  assert.match(receiptSource, /type ReceiptExportMode = 'print' \| 'pdf' \| 'image'/,
    "the retired 'open' mode must not be confused with the deterministic PDF download")
  assert.match(receiptSource, /printTools\.downloadReceiptPdf/)
  assert.match(receiptSource, /exportReceiptPdf\('pdf'/)
})

await runTest('the retired open_pdf key is gone from BOTH language packs', () => {
  assert.equal(Object.prototype.hasOwnProperty.call(enPack, 'open_pdf'), false, 'en.json still carries open_pdf')
  assert.equal(Object.prototype.hasOwnProperty.call(kmPack, 'open_pdf'), false, 'km.json still carries open_pdf')
  // The settings Test Print keeps its own, differently-named action.
  assert.ok(enPack.open_test_pdf, 'Receipt Settings > Test Print keeps Open Test PDF')
  assert.ok(kmPack.open_test_pdf)
})

// Dec 23 2026: the row folds by the room it has (receiptToolbarFold.ts); what does not fit goes to More.
await runTest('the action row is mirrored: Back and options on the left, Print, PDF, Image and More on the right', () => {
  const at = (text: string) => receiptSource.indexOf(text)
  const order = [
    'onClick={onClose}', 'languageChoices.map(', 'onClick={onReturn}', '<Printer className="h-4 w-4 shrink-0" />',
    '<FileText className="h-4 w-4 shrink-0" />', '<ImageDown className="h-4 w-4 shrink-0" />', '<MoreHorizontal className="h-5 w-5" />',
  ]
  order.forEach((text, index) => {
    assert.ok(at(text) > 0, `${text} is in the row`)
    if (index) assert.ok(at(order[index - 1]) < at(text), `${order[index - 1]} comes before ${text}`)
  })
  assert.match(receiptSource, /className=\{`ml-auto flex shrink-0 items-center justify-end/,
    'the export actions must be pushed to the right edge of the row')
})

await runTest('the row cannot overflow on small screens', () => {
  const toolbarStart = receiptSource.indexOf('<div ref={rowRef} data-receipt-toolbar=""')
  assert.ok(toolbarStart > 0, 'the toolbar exists')
  const toolbar = receiptSource.slice(toolbarStart, receiptSource.indexOf('<div className="flex flex-1 justify-center overflow-auto p-4">'))
  assert.ok(toolbar.length > 0)
  // Back and Image keep only their icons when the row is narrow. Print, the main action, keeps its word
  // (receiptScreenSheet.test.ts).
  assert.equal((toolbar.match(/\{words \? <span className="whitespace-nowrap">/g) || []).length, 3, 'the Back and Image words fold away')
  assert.doesNotMatch(toolbar, /\bsm:/, 'the row folds by its measured room, not by the screen width')
  assert.doesNotMatch(toolbar, /\bpx-4\b/, 'no oversized padding may widen the row below sm')
})

if (failed > 0) {
  process.exitCode = 1
}
