// The status confirmation dialog, and the retired "Don't touch stock" tick.
//
// WHY THIS IS PINNED. On 2026-09-03 a bulk status flip of 7 migrated
// old-system sales deducted 9 units already counted. The answer was an
// admin tick that marked a sale as outside the stock ledger, but a tick on a
// sale that did take units made a later cancel give none back. Since 6.0.3818
// the mark is set only by the import and by migrations: the page offers no
// box and sends no flag, and a marked sale says that stock does not move.
//
// Run: node tests/saleStatusSkipStock.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const read = (...parts: string[]): string => fs.readFileSync(path.join(ROOT, ...parts), 'utf8')

const sales = read('src', 'components', 'sales', 'Sales.tsx')
const modal = read('src', 'components', 'sales', 'SaleStatusConfirmModal.tsx')
const cancelOne = read('src', 'components', 'sales', 'CancelSaleModal.tsx')
const cancelMany = read('src', 'components', 'sales', 'BulkSaleCancelModal.tsx')

let failed = 0
const runTest = (name: string, fn: () => void): void => {
  try {
    fn()
    console.log(`PASS ${name}`)
  } catch (error: unknown) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

type Pack = Record<string, unknown>
const flatten = (input: unknown, target: Record<string, string> = {}): Record<string, string> => {
  if (!input || typeof input !== 'object') return target
  for (const [key, value] of Object.entries(input as Pack)) {
    if (value == null || Array.isArray(value)) continue
    if (typeof value === 'object') { flatten(value, target); continue }
    target[key] = String(value)
  }
  return target
}
const en = flatten(JSON.parse(read('src', 'lang', 'en.json')))
const km = flatten(JSON.parse(read('src', 'lang', 'km.json')))
const REFUSAL = 'Stock cannot be left out of a status change. Nothing was changed.'

runTest('a single status change goes through the dialog, not window.confirm', () => {
  assert.ok(
    !/window\.confirm\([^)]*confirm_sale_status_change/.test(sales),
    'the status change must no longer be a bare window.confirm -- it has to show before and after',
  )
  assert.match(sales, /if \(recordHistory && !extra && !confirmed\) \{[\s\S]{0,600}setStatusPrompt\(\{\s*\n\s*mode: 'single'/,
    'the first entry opens the confirmation and returns; the dialog calls back with confirmed=true')
  assert.match(sales, /<SaleStatusConfirmModal/, 'Sales.tsx renders the confirmation modal')
})

runTest('a BULK status change also confirms first -- the shape of the Sep-3 incident', () => {
  assert.match(sales, /if \(!confirmed && !extra\) \{[\s\S]{0,900}setStatusPrompt\(\{\s*\n\s*mode: 'bulk'/,
    'handleBulkStatusUpdate must open the same confirmation before applying anything')
  assert.match(sales, /handleBulkStatusUpdate = async \(nextStatus: string, extra[^)]*, confirmed = false, retryOriginal = false\)/,
    'the bulk handler takes the confirmed flag the dialog sets')
})

runTest('the confirmation states the old status, the new one, and the stock effect', () => {
  for (const key of ['sale_status_confirm_from', 'sale_status_confirm_to', 'sale_status_confirm_stock_moves', 'sale_status_confirm_stock_frozen']) {
    assert.ok(modal.includes(key), `the dialog must render ${key}`)
  }
  assert.match(sales, /fromLabel: getStatusLabel\(previousStatus, t\)/, 'the OLD status is passed in, not just the new one')
  assert.match(sales, /toLabel=\{getStatusLabel\(/, 'the NEW status is shown as its shopper-facing label')
})

runTest('the page never sends skip_stock and shows no box', () => {
  assert.doesNotMatch(sales.replaceAll('sale_skip_stock_retired', ''), /skip_stock|skipStock|canSkipStock/, 'Sales.tsx carries no skip flag')
  assert.doesNotMatch(modal, /skipStock|canSkipStock|checkbox|dont_touch_stock|unlock/i, 'the dialog offers no tick')
  for (const file of fs.readdirSync(path.join(ROOT, 'src'), { recursive: true }) as string[]) {
    if (!/\.tsx?$/.test(file)) continue
    assert.doesNotMatch(read('src', file), /skip_stock:\s*true/, `${file} must not send skip_stock`)
  }
})

runTest('a marked sale shows the no-stock line in the status dialog and both cancel dialogs, and no promise of stock', () => {
  assert.match(sales, /alreadySkipped: Number\(previousSale\?\.stock_skipped \|\| 0\) === 1/, 'the single dialog reads the persisted flag')
  assert.match(sales, /alreadySkipped: selectedSales\.length > 0 && selectedSales\.every\(\(sale\) => Number\(sale\.stock_skipped \|\| 0\) === 1\)/,
    'a bulk batch counts as skipped only when EVERY selected sale is')
  assert.match(modal, /sale_status_already_skipped/, 'the status dialog says so')
  assert.match(sales, /movesStock: scopeSales\.some\(\(sale\) => Number\(sale\.stock_skipped \|\| 0\) !== 1 && transitionMovesStock\(saleStatusDisplay\(sale\)\.status, nextStatus\)\)/,
    'a mixed group promises a stock change only for a sale that can move stock')

  assert.match(sales, /stockSkipped: Number\(previousSale\?\.stock_skipped \|\| 0\) === 1/, 'the single cancel prompt carries the mark')
  assert.match(sales, /stockSkipped=\{cancelPrompt\.stockSkipped\}/)
  assert.match(cancelOne, /\{stockSkipped \? <p[^>]*><Sentences text=\{t\('sale_cancel_no_stock'\)/, 'a visible line, not a hint')
  assert.match(cancelOne, /stockSkipped \? null : tr\('cancel_stock_hint'/, 'no promise of stock for a marked sale')

  assert.match(sales, /stockSkipped: Number\(sale\.stock_skipped \|\| 0\) === 1 \}\)\)/, 'each sale of a group carries its own mark')
  assert.match(cancelMany, /\{sales\[index\]\?\.stockSkipped \? <p[^>]*><Sentences text=\{translate\('sale_cancel_no_stock'/, 'the line shows on the marked sales only')
  assert.match(cancelMany, /sales\.every\(\(sale\) => sale\.stockSkipped\) \? null : translate\('cancel_stock_hint'/)
})

runTest('the refusal reads in both languages, and clears a saved bulk request', () => {
  assert.equal(en.sale_skip_stock_retired, REFUSAL)
  assert.ok(read('..', 'cloudflare', 'src', 'lib', 'saleTransitions.ts').includes(`error: '${REFUSAL}', code: 'sale_skip_stock_retired'`), 'the pack English is the Worker sentence')
  assert.ok(km.sale_skip_stock_retired && km.sale_skip_stock_retired !== en.sale_skip_stock_retired, 'Khmer pair')
  assert.match(read('src', 'api', 'branchRefusalLanguage.ts'), /sale_skip_stock_retired: 'sale_skip_stock_retired'/)
  assert.match(read('src', 'api', 'branchRuleErrors.ts'), /sale_skip_stock_retired: 'sale_skip_stock_retired'/)
  assert.match(sales, /code === 'sale_skip_stock_retired'[\s\S]{0,300}savePendingBulkRequest\(null\)/, 'a saved request the Worker refuses is dropped')
})

runTest('returns are untouched -- explicitly out of scope', () => {
  const returnsFiles = fs.readdirSync(path.join(ROOT, 'src', 'components', 'returns'))
  for (const file of returnsFiles) {
    if (!/\.tsx?$/.test(file)) continue
    const source = read('src', 'components', 'returns', file)
    assert.ok(!source.includes('skip_stock'), `returns/${file} must not carry the skip flag`)
  }
})

runTest('both language packs carry every string the dialog renders, and the box strings are gone', () => {
  const keys = [
    'sale_status_confirm_title', 'sale_status_confirm_from', 'sale_status_confirm_to',
    'sale_status_confirm_count', 'sale_status_confirm_mixed',
    'sale_status_confirm_stock_moves', 'sale_status_confirm_stock_frozen',
    'sale_status_already_skipped', 'sale_cancel_no_stock', 'sale_skip_stock_retired',
  ]
  for (const key of keys) {
    assert.ok(en[key], `en.json is missing ${key}`)
    assert.ok(km[key], `km.json is missing ${key}`)
    assert.notEqual(km[key], en[key], `km.json "${key}" is still the English string`)
  }
  for (const key of ['dont_touch_stock', 'dont_touch_stock_locked', 'dont_touch_stock_hint', 'dont_touch_stock_warning', 'admin_only', 'unlock']) {
    assert.ok(!(key in en) && !(key in km), `${key} has no user left`)
  }
  assert.ok(en.sale_status_confirm_count.includes('{n}') && km.sale_status_confirm_count.includes('{n}'), 'the count string keeps its placeholder in both packs')
})

if (failed) {
  console.error(`${failed} sale status skip-stock test(s) failed`)
  process.exit(1)
}
console.log('All sale status skip-stock frontend tests passed')
// Keep related integration suites reachable without exceeding Windows' command-line limit.
// Each suite temporarily owns browser globals. Complete one before starting
// the next, including the asynchronous CommonJS membership recovery checks.
await import('./saleBulkStatus.test.ts')
const require = createRequire(import.meta.url)
const membershipChecks: Promise<void> = require('./membershipDefaults20260905.test.cjs')
await membershipChecks
