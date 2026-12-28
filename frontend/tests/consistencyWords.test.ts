// Words that were written into the screen in English now come from both language packs, and three Khmer texts say what
// the English says.
//
// Run: node tests/consistencyWords.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = new URL('../src/', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, src), 'utf8')
const en = JSON.parse(read('lang/en.json')) as Record<string, string>
const km = JSON.parse(read('lang/km.json')) as Record<string, string>

const USED: Array<[file: string, key: string, bare: RegExp]> = [
  ['components/products/import/ProductImportModeTabs.tsx', 'import_mode_add_update', />\s*Add \/ Update\s*</],
  ['components/products/import/ProductImportModeTabs.tsx', 'import_mode_images', />\s*Images Only\s*</],
  ['components/promotions/PromotionsPage.tsx', 'ref_column', />Ref<\/th>/],
  ['components/receipt-settings/ReceiptPreview.tsx', 'receipt_preview_failed', />Preview failed to load</],
  ['components/utils-settings/FontFamilyPicker.tsx', 'font_family', />Font Family</],
  ['components/shared/LoadingWatchdog.tsx', 'loading_slow_title', /'Still loading' : label\b/],
  ['components/shared/LoadingWatchdog.tsx', 'loading_slow_hint', /^\s+This is taking longer/m],
  ['components/shared/LoadingWatchdog.tsx', 'retry', /^\s+Retry\s*$/m],
]
for (const [file, key, bare] of USED) {
  const source = read(file)
  assert.ok(source.includes(`'${key}'`), `${file} asks the pack for ${key}`)
  assert.doesNotMatch(source, bare, `${file}: no English written into the screen`)
  assert.ok(en[key], `en.json ${key}`)
  assert.match(km[key] ?? '', /[\u1780-\u17FF]/, `km.json ${key} is Khmer`)
}
assert.match(km.bulk_price_skip_zero, /\(.*\)/, 'the Khmer keeps "not yet priced"')
assert.match(km.dated_count_mapping_body, /-- none --/, 'the Khmer keeps the second sentence: what may stay unmatched')
assert.notEqual(km.out_of_stock_threshold, km.out_of_stock, '"No Stock At" is a level, not the state')
console.log('PASS the named words come from both packs and mean the same')
