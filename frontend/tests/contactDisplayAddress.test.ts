// N21 (a2-salesfix lane): the owner saw "[]" and other machine text where a
// sale's customer address should be, and saw the address twice (an Address
// row AND a Delivery address row) in the sale detail.
//
// Cause: customers.address stores the Contact Options JSON that
// cloudflare/src/lib/contactOptions.ts serializes -- an array of
// {label,name,phone,email,address,area} -- and sales.customer_address was
// snapshotted RAW out of that column by every writer (POS checkout, the
// customer link/edit route, the rename/edit cascade, the duplicate merge and
// the bulk customer update). Readers then printed the JSON. Receipt.tsx had
// its OWN half-implementation that did `String(parsed[0])` on that array,
// which is where "[object Object]" came from.
//
// One kernel now answers "what address does a human see", it is duplicated
// BYTE FOR BYTE across the two packages (they share no module), and this test
// compares the two copies character by character as well as exercising the
// behavior on both.
//
// Run: node tests/contactDisplayAddress.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { contactDisplayAddress, deliveryDisplayAddress, deliveryOptionHint } from '../src/components/contacts/contactOptionUtils.ts'
import { buildSalesImportRows } from '../src/utils/salesImportContract.ts'
import { contactDisplayAddress as workerContactDisplayAddress, deliveryDisplayAddress as workerDeliveryDisplayAddress } from '../../cloudflare/src/lib/contactOptions.ts'

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

// ---------------------------------------------------------------------------
// 1. Behavior, run on BOTH implementations so a divergence cannot hide.

const OPTIONS_JSON = JSON.stringify([
  { label: 'Default', name: null, phone: '012345678', email: null, address: 'St 271, Phnom Penh', area: null },
  { label: 'Work', name: null, phone: null, email: null, address: 'Toul Kork', area: null },
])

const cases: Array<[unknown, string, string]> = [
  // The shape the owner actually has: an options array renders as the primary
  // address, never as JSON.
  [OPTIONS_JSON, 'St 271, Phnom Penh', 'options JSON -> the primary address'],
  // The owner's literal complaint: an empty options array is NOT "[]".
  ['[]', '', 'an empty options array shows nothing'],
  // A serialized array whose first entry carries no address at all: the first
  // entry that HAS one wins, rather than showing a blank because entry #1 was
  // a phone-only contact.
  [JSON.stringify([{ label: 'Phone only', phone: '011', address: null }, { label: 'Home', address: 'Sen Sok' }]), 'Sen Sok', 'the first entry with an address wins'],
  // Every entry data-free -> nothing, not "[{...}]".
  [JSON.stringify([{ label: 'Phone only', phone: '011', address: null }]), '', 'options with no address at all show nothing'],
  // Legacy array-of-strings rows (collectLegacyContactOptions' input shape).
  ['["St 271","Toul Kork"]', 'St 271', 'a legacy string array -> its first entry'],
  ['["","Toul Kork"]', 'Toul Kork', 'a blank legacy entry is skipped'],
  // The ordinary legacy case: a plain typed address, untouched.
  ['Phnom Penh, Cambodia', 'Phnom Penh, Cambodia', 'a plain address passes through'],
  ['  Phnom Penh  ', 'Phnom Penh', 'a plain address is trimmed'],
  // A house number that happens to be valid JSON must NOT be swallowed.
  ['271', '271', 'a numeric address is still an address'],
  // Truncated machine text -- the other half of the owner's '[{' report.
  ['[{', '', 'truncated options JSON shows nothing, never "[{"'],
  ['{"address":"x"', '', 'truncated object JSON shows nothing'],
  // A bare object is machine text too, not an address.
  ['{"label":"Default","address":"St 271"}', '', 'a bare options object is not a display address'],
  // A non-string field is never stringified into "[object Object]".
  ['[{"address":{"x":1}}]', '', 'an object-valued address entry is ignored'],
  ['[{"address":{"x":1}},{"address":"St 9"}]', 'St 9', 'a later string address wins over an ignored object one'],
  ['[{"address":["a"]}]', '', 'an array-valued address entry is ignored'],
  [{ address: 'x' }, '', 'a non-string, non-number input is empty'],
  [271, '271', 'a numeric input is still an address'],
  // A typed address that merely starts with a bracket is not machine text.
  ['[Bldg A] St 9', '[Bldg A] St 9', 'a typed bracketed address prints as typed'],
  ['[Bldg A', '[Bldg A', 'an unclosed typed bracket prints as typed'],
  ['[', '', 'a lone bracket is truncated machine text'],
  ['[ {', '', 'a spaced truncated array is machine text'],
  ['["St', '', 'a truncated string array is machine text'],
  // Emptiness in every form.
  [null, '', 'null -> empty'],
  [undefined, '', 'undefined -> empty'],
  ['', '', 'empty string -> empty'],
  ['   ', '', 'whitespace -> empty'],
]

for (const [input, expected, label] of cases) {
  assert.equal(contactDisplayAddress(input), expected, `frontend: ${label}`)
  assert.equal(workerContactDisplayAddress(input), expected, `worker: ${label}`)
}

// Delivery contacts describe an AREA rather than a street address, and the
// same kernel serves them via its mode argument.
const AREA_JSON = JSON.stringify([{ label: 'Default', area: 'Chamkarmon', address: null }])
assert.equal(contactDisplayAddress(AREA_JSON, 'area'), 'Chamkarmon')
assert.equal(workerContactDisplayAddress(AREA_JSON, 'area'), 'Chamkarmon')
// ...and reading an area row in address mode finds no address, rather than
// falling back to printing the JSON.
assert.equal(contactDisplayAddress(AREA_JSON), '')
assert.equal(workerContactDisplayAddress(AREA_JSON), '')

const deliveryCases: Array<[unknown, string, string]> = [
  [JSON.stringify([{ label: 'Default', name: 'ta', phone: null, address: null, area: null }]), '', 'a contact with nothing to print'],
  [JSON.stringify([{ area: 'Toul Kork' }]), 'Toul Kork', 'area-only prints the area'],
  [JSON.stringify([{ area: 'Toul Kork' }, { address: 'St 271' }]), 'St 271', 'a later address beats an earlier area'],
  ['[Bldg A] St 9', '[Bldg A] St 9', 'a typed bracketed delivery address prints as typed'],
  ['[{"address":{"x":1}}]', '', 'an object address never prints'],
  ['["St 9"]', 'St 9', 'a legacy string array prints its entry'],
  // The address of a delivery file is kept as the option "Address", in its area.
  [JSON.stringify([{ label: 'Default', area: 'Toul Kork' }, { label: 'address ', area: 'St 9' }]), 'St 9', 'the option named "Address" beats another area'],
  [JSON.stringify([{ label: 'Address', phone: '012', area: 'Toul Kork' }, { label: 'Address', area: 'St 9' }]), 'St 9', 'an option with a number is a person, whatever its label'],
  [JSON.stringify([{ label: 'Address', area: 'St 9' }, { label: 'Shop', address: 'St 271' }]), 'St 271', 'a saved street still goes first'],
  [JSON.stringify([null, { label: 'Address', area: '' }, { area: 'Toul Kork' }]), 'Toul Kork', 'an empty one prints nothing'],
  [JSON.stringify([{ area: 'Toul Kork' }, { label: 'Address', area: '[{"label":"Home","phone":"012 7' }]), 'Toul Kork', 'a list cut in the middle that was kept there is not printed'],
]
for (const [input, expected, label] of deliveryCases) {
  assert.equal(deliveryDisplayAddress(input), expected, `frontend delivery: ${label}`)
  assert.equal(workerDeliveryDisplayAddress(input), expected, `worker delivery: ${label}`)
}

const optionsJson = JSON.stringify([{ label: 'Default', name: 'ta', phone: '', email: '', address: '', area: '' }])
assert.equal(deliveryOptionHint({ phone: '012', address: optionsJson }), '012', 'the driver picker shows the phone first')
assert.equal(deliveryOptionHint({ phone: '', address: optionsJson, area: null }), '', 'a phone-less driver with empty Contact Options JSON shows nothing, never JSON')
assert.equal(deliveryOptionHint({ phone: null, address: optionsJson, area: 'Toul Kork' }), 'Toul Kork', 'the area column is the fallback')
assert.equal(deliveryOptionHint({ phone: null, address: JSON.stringify([{ address: 'St 271' }]) }), 'St 271', 'JSON resolves to its address')
assert.match(read('src/components/sales/SaleDetailModal.tsx'), /\{deliveryOptionHint\(option\)\}/, 'the sale-detail driver picker renders through the hint')

// ---------------------------------------------------------------------------
// 2. The two copies are byte-identical. A behavioral test alone would let the
//    two drift into "agrees on the cases we thought of".

function extractKernel(source: string): string {
  const start = source.indexOf('export function contactDisplayAddress(')
  assert.ok(start > 0, 'expected contactDisplayAddress in the source')
  const end = source.indexOf('\n}', start)
  assert.ok(end > start, 'expected the function to close')
  return source.slice(start, end + 2).replace(/\r\n/g, '\n')
}

const frontendKernel = extractKernel(read('src/components/contacts/contactOptionUtils.ts'))
const workerKernel = extractKernel(readFileSync(new URL('../../cloudflare/src/lib/contactOptions.ts', import.meta.url), 'utf8'))
assert.equal(
  frontendKernel,
  workerKernel,
  'contactDisplayAddress must be byte-identical in contactOptionUtils.ts and cloudflare/src/lib/contactOptions.ts',
)
const extractDelivery = (source: string) => {
  const start = source.indexOf('export function deliveryDisplayAddress(')
  assert.ok(start > 0, 'expected deliveryDisplayAddress in the source')
  return source.slice(start, source.indexOf('\n}', start) + 2).replace(/\r\n/g, '\n')
}
assert.equal(
  extractDelivery(read('src/components/contacts/contactOptionUtils.ts')),
  extractDelivery(readFileSync(new URL('../../cloudflare/src/lib/contactOptions.ts', import.meta.url), 'utf8')),
  'deliveryDisplayAddress must be byte-identical in both twins',
)

// ---------------------------------------------------------------------------
// 3. Every WRITER that snapshots customers.address into a sale goes through
//    the kernel, so new rows are clean at rest.

const worker = (path: string) => readFileSync(new URL(`../../cloudflare/${path}`, import.meta.url), 'utf8')

const salesRoutes = worker('src/routes/sales.ts')
const contactsRoutes = worker('src/routes/contacts.ts')
const contactMerge = worker('src/lib/contactMerge.ts')
const bulkUpdate = worker('src/lib/saleBulkUpdate.ts')
const pos = read('src/components/pos/POS.tsx')

// PATCH /api/sales/:id/customer
assert.match(salesRoutes, /customer_address: contactDisplayAddress\(customer\?\.address/, 'the sale customer link must snapshot the display address')
// Duplicate merge now delegates its atomic write plan to contactMerge.ts.
// Pin both halves: the route must pass the current rows to that planner, and
// the planner must resolve the address from the final keeper after blank-field
// backfill. That preserves a merged contact's address when the original keeper
// had none, while still preventing Contact Options JSON from reaching sales.
assert.match(
  contactsRoutes,
  /const plan = buildContactMergePlan\(\{[\s\S]*?keeper,[\s\S]*?merged,/,
  'the customer merge route must delegate the current contact rows to the atomic planner',
)
assert.match(contactMerge, /const finalKeeper = \{ \.\.\.keeper, \.\.\.backfill \}/, 'the merge planner must compute the post-backfill keeper')
// A sale keeps the address it was made with (owner, 27 Dec 2026): neither a merge nor an edit of the customer writes one to a sale.
for (const [name, source] of [['merge', contactMerge], ['edit', contactsRoutes]]) {
  assert.doesNotMatch(source, /UPDATE sales SET[^`]*customer_address/, `a customer ${name} must leave the address of a sale alone`)
}
// Bulk "set customer on N sales".
assert.match(bulkUpdate, /address: contactDisplayAddress\(/, 'the bulk customer update must snapshot the display address')
// POS checkout.
assert.match(
  pos,
  /const checkoutCustomer: CustomerRecord = isSelectableCustomerIdentity\(active\.customer\)[\s\S]*?customer_address: contactDisplayAddress\(checkoutCustomer\.address\) \|\| null/,
  'POS checkout must exclude the reserved anonymous marker before snapshotting the display address',
)

// A Replace return mints a NEW sale row and copies the source sale's snapshot
// onto it. Until the repair script runs, the source sale of any legacy row
// still holds options JSON -- so without the kernel here a return made today
// creates a brand new sale carrying the gibberish forward.
const returnsRoutes = worker('src/routes/returns.ts')
assert.match(
  returnsRoutes,
  /replacementCustomerAddress = candidateIsAnonymous \? null : contactDisplayAddress\(candidateCustomer \? candidateCustomer\.address : saleMeta\?\.customer_address\) \|\| null[\s\S]*?customer_address: replacementCustomerAddress/,
  'the replacement sale must carry the display address for a real customer and no address for the reserved anonymous identity',
)
// The sales importer is a writer too: a CSV exported by a build older than
// this fix has the options JSON in its customer_address column, and importing
// it would put machine text straight back into sales.customer_address.
const importEngine = worker('src/lib/importEngine.ts')
assert.match(
  importEngine,
  /customer_address: explicitlyAnonymous \? null : contactDisplayAddress\(str\(first\.customer_address\)\) \|\| null/,
  'the sales importer must normalize ordinary addresses while keeping anonymous imports unlinked',
)

for (const [label, source] of [['routes/sales.ts', salesRoutes],['lib/saleBulkUpdate.ts', bulkUpdate], ['routes/returns.ts', returnsRoutes], ['lib/importEngine.ts', importEngine]] as const) {
  assert.match(source, /contactDisplayAddress/, `${label} must import the kernel`)
}

// ---------------------------------------------------------------------------
// 4. Every READER renders through the kernel too, so the rows already stored
//    stop showing machine text without waiting for a repair.

const receipt = read('src/components/receipt/Receipt.tsx')
// Receipt.tsx's own displayAddress() was a second, WRONG implementation:
// String(parsed[0]) on an options array yields "[object Object]".
assert.doesNotMatch(receipt, /function displayAddress\b/, 'Receipt.tsx must not keep its own address parser')
assert.match(receipt, /const customerAddress = contactDisplayAddress\(sale\.customer_address\)/, 'Receipt.tsx must resolve the address through the kernel')
assert.doesNotMatch(receipt, /value=\{sale\.customer_address\}/, 'no receipt layout may print the raw column')
assert.equal(
  (receipt.match(/value=\{customerAddress\}/g) || []).length,
  2,
  'both receipt layouts (full and compact) must print the resolved address',
)
// The section gate uses the RESOLVED value too: a row holding only "[]"
// resolves to nothing and must not force an empty customer block onto paper.
assert.match(receipt, /const hasCustomer = [^\n]*customerAddress/, 'the customer block must be gated on the resolved address')

const saleDetail = read('src/components/sales/SaleDetailModal.tsx')
assert.match(saleDetail, /const customerAddress = contactDisplayAddress\(sale\.customer_address\)/, 'the sale detail must resolve the address through the kernel')
assert.match(saleDetail, /label=\{t\('address'\) \|\| 'Address'\} value=\{customerAddress\}/, 'the Address row must render the resolved value')

// The FRONTEND export is a reader too, and unlike the Worker's it is driven
// here for real rather than pinned by shape: buildSalesImportRows is the
// function behind the Sales page's Export, and it read the raw column.
const exportRow = buildSalesImportRows([{
  receipt_number: 'R-1',
  created_at: '2026-09-06T03:00:00.000Z',
  customer_address: OPTIONS_JSON,
  items: [{ product_name: 'Widget', quantity: 1, applied_price_usd: 5 }],
}])[0] as Record<string, unknown>
assert.equal(
  exportRow.customer_address,
  'St 271, Phnom Penh',
  'the Sales page export must write the display address, not the options JSON',
)
const emptyExportRow = buildSalesImportRows([{
  receipt_number: 'R-2',
  created_at: '2026-09-06T03:00:00.000Z',
  customer_address: '[]',
  items: [{ product_name: 'Widget', quantity: 1, applied_price_usd: 5 }],
}])[0] as Record<string, unknown>
assert.equal(emptyExportRow.customer_address, '', 'an empty options array exports as blank, never "[]"')

// The sales EXPORT is a reader too -- a CSV cell full of options JSON is the
// same defect in a different container.
assert.match(salesRoutes, /customer_address: index === 0 \? contactDisplayAddress\(sale\.customer_address\)/, 'the sales export must emit the display address')

// The offline-mirror writer (salesTransport attachSaleCustomer) was removed on
// 22 Sep 2026: no screen called it, so the client keeps no copy of the address
// that could drift from what the server wrote.
assert.doesNotMatch(read('src/api/salesTransport.ts'), /attachSaleCustomer/, 'no client-side sale/customer mirror writer remains')

// And the server does not trust the client: a shell built before this change,
// or a sale it queued offline and replayed afterwards, still sends the raw
// column. cloudflare/scripts/test-sale-customer-address-snapshot-pure.cjs
// exercises that against the real route.
assert.match(
  salesRoutes,
  /const saleCustomerAddress = anonymousCustomerSelected \? null : contactDisplayAddress\(body\.customer_address\) \|\| null[\s\S]*?customer_address: saleCustomerAddress/,
  'sale creation must normalize the address a client sent while keeping the reserved anonymous customer unlinked',
)

// ---------------------------------------------------------------------------
// 5. The Customer card shows ONE address row (owner: "just keep address ...
//    because in sales only show address"). The receipt-template delivery
//    toggles are untouched -- this is about the sale detail's Customer card.

assert.doesNotMatch(saleDetail, /delivery_address/, "the Customer card's Delivery address row must be gone")
assert.doesNotMatch(saleDetail, /deliveryAddressToShow/, 'the delivery-address derivation must be gone with its row')
assert.equal(
  (saleDetail.match(/label=\{t\('address'\)/g) || []).length,
  1,
  'the Customer card must carry exactly one address row',
)
// The receipt template's own delivery-address switch is a different surface
// and stays.
assert.match(read('src/components/receipt-settings/constants.ts'), /show_delivery_address|show_customer_address/, 'receipt template toggles stay')

console.log('contactDisplayAddress.test.ts OK')
