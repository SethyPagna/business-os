import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripTypeScriptTypes } from 'node:module'
import { nativeChangeAmounts, roundMoney2 } from '../src/utils/moneyPrecision.ts'
import { rielCashAmountValid } from '../src/utils/saleStatusResolution.ts'
import { createHarness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (relative: string) => fs.readFileSync(path.resolve(here, relative), 'utf8')
const formSource = read('../src/components/fees/FeeForm.tsx')
const pageSource = read('../src/components/fees/FeesPage.tsx')

function extractFunction(source: string, name: string): string {
  const match = source.match(new RegExp(`(?:export )?function ${name}\\([\\s\\S]*?\\n\\}`))
  assert.ok(match, `${name} not found`)
  return stripTypeScriptTypes(match[0].replace('export ', ''))
}

const formHelpers = new Function(`${extractFunction(formSource, 'feeCreateBodyToFormState')}\n${extractFunction(formSource, 'feeFormInteractionLocked')}\nreturn { feeCreateBodyToFormState, feeFormInteractionLocked }`)() as {
  feeCreateBodyToFormState: (body: Record<string, unknown>) => Record<string, string>
  feeFormInteractionLocked: (saving: boolean, pending: unknown) => boolean
}

const recovered = formHelpers.feeCreateBodyToFormState({
  fee_type: 'expense', label: 'Staff lunch', amount_usd: 3.13, amount_khr: 0,
  fee_date: '2026-09-11', sale_id: null, branch_id: 2, delivery_contact_id: null, notes: 'Exact body',
})
assert.deepEqual(recovered, {
  fee_type: 'expense', label: 'Staff lunch', amount_usd: '3.13', amount_khr: '',
  fee_date: '2026-09-11', sale_id: '', branch_id: '2', notes: 'Exact body',
}, 'a reload restores form fields from the frozen normalized request body')
assert.equal(formHelpers.feeFormInteractionLocked(false, null), false)
assert.equal(formHelpers.feeFormInteractionLocked(true, null), true, 'in-flight save locks fields, close and minimize')
assert.equal(formHelpers.feeFormInteractionLocked(false, { client_request_id: 'pending' }), true, 'unknown outcome stays locked until exact retry or explicit discard')

assert.match(formSource, /mod\.getSales\(\{ search: query, limit: 8 \}\)/, 'linked sales use the existing searchable sales endpoint')
assert.match(formSource, /receipt, customer, phone, product, SKU or barcode/, 'the picker tells staff which real sale fields are searchable')
assert.match(formSource, /rows\.filter\(\(sale\) => feeSaleBranchCanCarryExpense\(allBranchesRef\.current, sale\.branch_id\)\)/, 'only sales at a selling branch (by role, not by name) appear as link candidates')
assert.doesNotMatch(formSource, /branchCanSell\(sale\.branch_name\)/, 'a sale snapshot name never decides whether it can carry an expense')
assert.match(formSource, /set\('sale_id', String\(sale\.id\)\)[\s\S]*set\('branch_id', String\(sale\.branch_id\)\)/, 'choosing a sale carries its exact id and branch together')
assert.match(formSource, /formatSaleOptionLabel\(selectedSale, fmtUSD, t\('sale'\) \|\| 'Sale'\)/, 'the selected sale is named by its receipt number, or its sale number')
assert.match(formSource, /role="listbox"[\s\S]*role="option"/, 'the search results expose listbox semantics')
assert.doesNotMatch(formSource, /id="fee-sale-id"/, 'staff are not asked to type an unverified numeric sale id')
assert.match(formSource, /directory\.filter\(\(row\) => branchCanSellNow\(row\)\)/, 'manual expenses offer only active branches that sell by role')
assert.doesNotMatch(formSource, /branchCanSell\(row\.name\)/, 'the branch display name never decides which branch takes an expense')

// Behaviour: the branch rows decide, not the names (CUTOVER-LC G-G).
const branchRules = await import('../src/utils/branchRoles.ts')
const carries = new Function('branchCanSell', 'resolveSellingSuccessor', `${extractFunction(formSource, 'feeSaleBranchCanCarryExpense')}; return feeSaleBranchCanCarryExpense`)(branchRules.branchCanSell, branchRules.resolveSellingSuccessor) as
  (rows: Array<Record<string, unknown>>, branchId: unknown) => boolean
const preCutover = [{ id: 1, name: 'Warehouse', role: null, is_active: true }, { id: 2, name: 'Shop', role: null, is_active: true }]
assert.equal(carries(preCutover, 2), true, 'before the cutover a Shop sale carries an expense')
assert.equal(carries(preCutover, 1), false, 'before the cutover a Warehouse record cannot')
const postCutover = [
  { id: 1, name: 'LC Store', role: 'shop', is_active: true, successor_branch_id: null },
  { id: 2, name: 'Old Shop', role: 'shop', is_active: false, successor_branch_id: 1 },
]
assert.equal(carries(postCutover, 1), true, 'a sale at LC Store (name is not Shop) carries an expense')
assert.equal(carries(postCutover, 2), true, 'a sale recorded at Old Shop still carries an expense through its active successor')
assert.equal(carries([{ ...postCutover[0], role: 'warehouse' }, postCutover[1]], 2), false, 'a successor that does not sell cannot take the expense')
assert.equal(carries([postCutover[0], { ...postCutover[1], successor_branch_id: null }], 2), false, 'a retired branch with no successor cannot')
assert.equal(carries([], 2), true, 'a failed branch lookup filters nothing; the Worker refuses')
assert.equal(carries(postCutover, null), false)
assert.equal(branchRules.branchCanSellNow(postCutover[0]), true)
assert.equal(branchRules.branchCanSellNow(postCutover[1]), false, 'Old Shop is never offered as the branch of a new expense')
assert.match(formSource, /return \[\{ value: '', label: t\('select_branch'\) \|\| 'Select Shop' \}, \.\.\.options\]/, 'manual expenses cannot save an unassigned branch from the picker')
assert.match(formSource, /if \(!pendingCreate && amountsInvalid\) return showWrongField\('fee-amount-usd'\)[\s\S]*if \(!pendingCreate && \(dateInvalid \|\| dateUnreadableRef\.current \|\| !form\.branch_id\.trim\(\)\)\) \{/, 'new edits validate amounts/date/Shop; frozen retries are not rebuilt by new input policy')

const detailSource = pageSource.slice(pageSource.indexOf('data-expense-detail=""'), pageSource.indexOf("{modal === 'form'"))
assert.match(detailSource, /expenseReceiptId\(selected\.sale_receipt_number, selected\.sale_id, tr\('sale', 'Sale'\)\)/, 'detail shows the Receipt ID, or the localized sale number when there is none')
assert.match(pageSource, /expenseSaleLabel\(fee\.sale_receipt_number, fee\.sale_id, tr\('sale', 'Sale'\)\)/, 'desktop uses the same localized receipt/id formatter')
const saleLabel = new Function(`${extractFunction(pageSource, 'expenseSaleLabel')}; return expenseSaleLabel`)()
assert.equal(saleLabel('R-1', 7, 'លក់'), 'R-1 · លក់ #7')
assert.equal(saleLabel('R-1', undefined, 'Sale'), 'R-1', 'receipt without sale ID never displays undefined')
assert.equal(saleLabel(null, 7, 'Sale'), 'Sale #7')
assert.equal(saleLabel(null, null, 'Sale'), '')
assert.match(formSource, /if \(savingRef\.current\) return/, 'a synchronous ref rejects duplicate Save before another request can start')
assert.match(formSource, /<fieldset disabled=\{interactionLocked\}/, 'busy or unresolved forms disable every editable field')
assert.match(formSource, /pendingCreate[\s\S]*retry_original_request[\s\S]*discard_retry/, 'unknown outcome offers only exact retry or explicit discard')
assert.match(formSource, /if \(!pendingCreate \|\| savingRef\.current \|\| !actorId\) return/, 'discard is unavailable while a retry is in flight')
assert.match(pageSource, /closeDisabled=\{feeFormLocked\}/, 'modal close is disabled while saving or unresolved')
assert.match(pageSource, /canMinimizeFeeForm && !feeFormLocked/, 'minimize cannot park an in-flight or unresolved request')
assert.match(pageSource, /disabled=\{feeFormLocked\}/, 'visible minimize control reflects its disabled state')
assert.match(pageSource, /const feeFormIdentity = `\$\{selected\?\.id \?\? 'new'\}:\$\{selected\?\.updated_at \?\? ''\}:\$\{user\?\.id \?\? 'anonymous'\}`/, 'the form identity carries the row, its version and the account')
assert.match(pageSource, /<FeeForm\s+key=\{feeFormIdentity\}/, 'account changes and an explicit conflict reload remount the actor-scoped recovery form')
assert.doesNotMatch(pageSource, /withLoaderTimeout\(\s*\(\) => createFeeRequest/, 'create is not detached from its outcome by an outer UI timeout')

const feeFormMoney = new Function('nativeChangeAmounts', 'roundMoney2', `${extractFunction(formSource, 'feeFormMoney')}; return feeFormMoney`)(nativeChangeAmounts, roundMoney2)
for (const id of ['fee-amount-usd', 'fee-amount-khr']) {
  const input = formSource.slice(formSource.indexOf(`id="${id}"`)).split('/>')[0]
  assert.match(input, /step="any"/, 'native input must permit the raw decimal and historical value before submit normalization')
}
const saveSource = stripTypeScriptTypes(formSource.slice(formSource.indexOf('  const handleSave = async () => {'), formSource.indexOf('  const discardPending = () => {')))
const runSave = new Function('scope', `const showWrongField = () => {}, dateUnreadableRef = { current: false }, setRefused = () => {}; const { savingRef, setTouched, amountsInvalid, rielCashInvalid, dateInvalid, form, pendingCreate, fee, money, amountUsd, amountKhr, setSaving, onSave, savedRef, dirtyRef, restoredDraftRef, clearWorkDraft, draftKey, onClose, actorId, getPendingFeeCreate, setPendingCreate, setForm, feeCreateBodyToFormState, authority, isDraftAuthorityCurrent, setAuthorityRefused } = scope; ${saveSource}; return handleSave()`)
// The riel cash rule (owner, 27 Oct 2026: an expense is drawer cash, so riel is whole 100 notes) is the form's own derived flag; the
// rounding and payload cases below isolate handleSave from it (their odd riel figures are about rounding), and the rule has its own
// cases further down, run through the form's real expression.
const rielCashInvalidLine = formSource.match(/const rielCashInvalid = ([^\n]+)/)
assert.ok(rielCashInvalidLine, 'FeeForm derives rielCashInvalid in one expression')
const rielCashInvalidOf = new Function('money', 'amountKhr', 'rielCashAmountValid', `return ${rielCashInvalidLine[1]}`) as (money: any, amountKhr: number, valid: typeof rielCashAmountValid) => boolean
async function submitAmounts(usd: string, khr: string, existing: any = null, pending: any = null, enforceRielRule = false) {
  const form = { fee_type: 'expense', label: 'Physical expense', amount_usd: usd, amount_khr: khr, fee_date: '2026-09-13', sale_id: '', branch_id: '2', notes: 'Unchanged details' }
  const money = feeFormMoney(form, existing), payloads: any[] = []
  await runSave({ savingRef: { current: false }, setTouched() {}, amountsInvalid: !money.valid || (money.amountUsd <= 0 && money.amountKhr <= 0), dateInvalid: false,
    rielCashInvalid: enforceRielRule ? rielCashInvalidOf(money, money.amountKhr, rielCashAmountValid) : false,
    form, pendingCreate: pending, fee: existing, money, amountUsd: money.amountUsd, amountKhr: money.amountKhr, setSaving() {}, onSave(payload: any) { payloads.push(payload) },
    savedRef: { current: false }, dirtyRef: { current: true }, restoredDraftRef: { current: null }, clearWorkDraft() {}, draftKey: 'fixture', onClose() {}, actorId: 7,
    getPendingFeeCreate() { return pending }, setPendingCreate() {}, setForm() {}, feeCreateBodyToFormState: formHelpers.feeCreateBodyToFormState,
    authority: {}, isDraftAuthorityCurrent: () => true, setAuthorityRefused() {} })
  return payloads
}
assert.equal((await submitAmounts('1.2301', '0'))[0].amount_usd, 1.23, 'actual submit uses physical nearest cents, not selling ceil')
for (const [input, expected] of [['1.235', 1.24], ['10.075', 10.08], ['1.234999999999', 1.23]] as const)
  assert.equal((await submitAmounts(input, '0'))[0].amount_usd, expected)
assert.equal((await submitAmounts('0', '1.499999999999999999'))[0].amount_khr, 1, 'whole KHR rounds raw decimal only once')
assert.equal((await submitAmounts('0', '1.5'))[0].amount_khr, 2)
for (const bad of ['-0.0000001', '-1e-99', 'invalid', '0x10', 'Infinity', '100000000001']) {
  assert.deepEqual(await submitAmounts(bad, '20'), [], `invalid USD ${bad} cannot hide behind positive KHR`)
  assert.deepEqual(await submitAmounts('1', bad), [], `invalid KHR ${bad} cannot hide behind positive USD`)
}
assert.deepEqual(await submitAmounts('', ''), [], 'blank amounts remain invalid')
assert.deepEqual(await submitAmounts('0.0001', '0'), [], 'sub-cent expense rounded to zero is not a positive physical payment')
const historical = { amount_usd: 1.2345, amount_khr: 20.25 }
const noOp = (await submitAmounts('1.234500', '20.25', historical))[0]
assert.equal(Object.hasOwn(noOp, 'amount_usd'), false, 'metadata/no-op edit omits unchanged historical USD rather than requantizing')
assert.equal(Object.hasOwn(noOp, 'amount_khr'), false, 'historical fractional KHR remains unchanged by no-op')
const edited = (await submitAmounts('1.2301', '20.25', historical))[0]
assert.equal(edited.amount_usd, 1.23)
assert.equal(Object.hasOwn(edited, 'amount_khr'), false)
const frozenBody = { fee_type: 'expense', label: 'Legacy', amount_usd: 1.23, amount_khr: 20.25, fee_date: '2026-09-11', sale_id: null, branch_id: 2, delivery_contact_id: null, notes: 'Exact legacy request' }
const frozenJson = JSON.stringify(frozenBody)
const retried = await submitAmounts('invalid', '-5', null, { client_request_id: 'legacy-exact', body: frozenBody })
assert.equal(retried[0], frozenBody, 'actual retry forwards original body, not the displayed/re-normalized form')
assert.equal(JSON.stringify(retried[0]), frozenJson)
const { normalizeFeeCreateBody } = await import('../src/api/feesTransport.ts')
assert.equal((await submitAmounts('1', '20'))[0].fee_money_version, 1, 'fresh actual submit opts into backend denomination policy')
assert.equal(Object.hasOwn(retried[0], 'fee_money_version'), false, 'legacy actual retry never gains a version marker')
assert.equal(normalizeFeeCreateBody((await submitAmounts('1.2301', '1.5'))[0]).amount_usd, 1.23, 'actual create transport preserves prepared cent amount')
assert.equal(normalizeFeeCreateBody((await submitAmounts('10.075', '1.5'))[0]).amount_usd, 10.08)
assert.equal(normalizeFeeCreateBody((await submitAmounts('1', '1.5'))[0]).amount_khr, 2)
assert.equal(JSON.stringify(normalizeFeeCreateBody(frozenBody)), frozenJson, 'existing legacy request normalization/digest representation is unchanged')
const backendFees = read('../../cloudflare/src/routes/fees.ts')
const nativeUpdateMoney = new Function('body', 'existing', 'toNumber', 'nativeChangeAmounts', `${extractFunction(backendFees, 'round2')}\n${extractFunction(backendFees, 'feeMoneyVersion')}\n${extractFunction(backendFees, 'feeMoney')}\nconst version=feeMoneyVersion(body); return { amount_usd: feeMoney(body,'usd',version,existing.amount_usd), amount_khr: feeMoney(body,'khr',version,existing.amount_khr) }`)
assert.deepEqual(nativeUpdateMoney(noOp, historical, Number, nativeChangeAmounts), historical, 'actual backend PUT absence branches preserve historical money on no-op/metadata edit')
assert.deepEqual(nativeUpdateMoney(edited, historical, Number, nativeChangeAmounts), { amount_usd: 1.23, amount_khr: 20.25 })

// The riel cash rule through the form's own flag: whole 100 notes are sent, anything else is not, and a stored amount left unchanged is kept.
assert.equal((await submitAmounts('0', '200', null, null, true))[0].amount_khr, 200, 'whole hundreds are sent')
assert.equal((await submitAmounts('1', '100.4', null, null, true))[0].amount_khr, 100, 'the amount the Worker stores (rounded once) is what is asked')
assert.equal((await submitAmounts('1', '99.5', null, null, true))[0].amount_khr, 100, 'a figure that rounds to a whole 100 note is a whole 100 note')
for (const odd of ['150', '1', '149.4', '100.5'])
  assert.deepEqual(await submitAmounts('1', odd, null, null, true), [], `riel ${odd} is not a whole 100 note: nothing is sent`)
assert.equal((await submitAmounts('1', '0', null, null, true))[0].amount_usd, 1, 'dollars alone are untouched')
const legacyRiel = { amount_usd: 1, amount_khr: 150 }
assert.equal(Object.hasOwn((await submitAmounts('1', '150', legacyRiel, null, true))[0], 'amount_khr'), false, 'a stored 150 riel left unchanged is not asked again')
assert.deepEqual(await submitAmounts('1', '250', legacyRiel, null, true), [], 'changing it to another non-hundred is refused')
assert.equal((await submitAmounts('1', '300', legacyRiel, null, true))[0].amount_khr, 300, 'changing it to whole hundreds is sent')
assert.match(formSource, /if \(!pendingCreate && rielCashInvalid\) return/, 'a frozen retry is never re-judged by the new rule')

console.log('PASS fee picker, exact recovery and busy modal lifecycle contract')

// ---- The form, mounted: a Save never does nothing without showing which field (owner, 26 Dec 2026). ----
{
  const harness = await createHarness()
  const saved: unknown[] = []
  let refuse: string | null = null
  const app = { t: (key: string) => key, language: 'en', notify: () => {} }
  const doubles = {
    'api/feesTransport.ts': {
      getFeeLabels: async () => ({ labels: [] }),
      getFeeTypes: async () => ({ types: [] }),
      getPendingFeeCreate: () => null,
    },
    'api/branchTransport.ts': { getBranches: async () => [{ id: 1, name: 'Main', is_active: true }, { id: 2, name: 'Second', is_active: true }] },
  }
  const fee = { id: 4, fee_type: 'expense', label: 'Lunch', amount_usd: 2, amount_khr: 0, fee_date: '2026-09-11', sale_id: null, branch_id: 1, delivery_contact_id: null, notes: null, created_by: 1, created_by_name: 'Sok', created_at: '2026-09-11T01:00:00Z', updated_at: '2026-09-11T01:00:00Z' }
  const surface = await harness.mount({
    component: 'components/fees/FeeForm.tsx', app, doubles,
    props: { fee, actorId: 7, onClose: () => {}, onSave: async (payload: unknown) => { saved.push(payload); if (refuse) throw Object.assign(new Error('refused'), { code: refuse }) } },
  })
  try {
    const byId = (id: string) => surface.find((n: MemoryNode) => n.getAttribute('id') === id, id)
    const shows = (attribute: string) => surface.findAll((n: MemoryNode) => n.getAttribute(attribute) !== null).length === 1
    const save = () => surface.call(surface.find((n: MemoryNode) => n.tagName === 'FORM', 'form'), 'onSubmit', [{ preventDefault() {} }])
    const dateBox = byId('fee-date')
    await surface.type(dateBox, '99/99/9999')
    await surface.call(dateBox, 'onBlur', [{ target: { value: '99/99/9999' } }])
    await save()
    assert.equal(saved.length, 0, 'an unreadable date is not replaced by the one before it')
    assert.ok(shows('data-fee-date-error'), 'and the field says so')
    assert.equal(document.activeElement as unknown, dateBox, 'the first wrong field takes the cursor')
    assert.match(dateBox.className, /!border-red-600/)
    await surface.type(dateBox, '11/09/2026')
    await surface.call(dateBox, 'onBlur', [{ target: { value: '11/09/2026' } }])

    const riel = byId('fee-amount-khr')
    await surface.type(riel, '150')
    await save()
    assert.equal(saved.length, 0)
    assert.match(riel.className, /!border-red-600/, 'riel that is not whole notes has the red frame')
    assert.equal(document.activeElement as unknown, riel)
    await surface.type(riel, '100')

    refuse = 'fee_type_archived'
    await save()
    assert.equal(saved.length, 1)
    assert.ok(shows('data-fee-type-error'), 'a refusal about the type is shown at the type')
    refuse = 'label_too_long'
    await save()
    assert.ok(shows('data-fee-label-error'))
  } finally {
    await surface.unmount()
    await harness.close()
  }
  console.log('PASS expense form mounted: wrong date and riel block the save at the field, field refusals show there')
}

// ---- One X and no Cancel, a branch choice only when there is one, the shop's money and receipt numbers (27 Dec 2026). ----
{
  const harness = await createHarness()
  const saved: Array<Record<string, unknown>> = []
  const app = { t: (key: string) => key, language: 'en', notify: () => {}, fmtUSD: (value: unknown) => `USD<${value}>` }
  const main = { id: 1, name: 'Main', role: 'shop', is_active: true }
  const open = async (branches: unknown[], fee: Record<string, unknown> | null, sales: unknown[] = []) => harness.mount({
    component: 'components/fees/FeeForm.tsx', app,
    doubles: {
      'api/feesTransport.ts': { getFeeLabels: async () => ({ labels: [] }), getFeeTypes: async () => ({ types: [] }), getPendingFeeCreate: () => null },
      'api/branchTransport.ts': { getBranches: async () => branches },
      'api/salesTransport.ts': { getSales: async () => sales },
    },
    props: { fee, actorId: 7, onClose: () => {}, onSave: async (payload: Record<string, unknown>) => { saved.push(payload) } },
  })
  const fee = { id: 4, fee_type: 'expense', label: 'Lunch', amount_usd: 2, amount_khr: 0, fee_date: '2026-09-11', sale_id: null, branch_id: 1, delivery_contact_id: null, notes: null, created_by: 1, created_by_name: 'Sok', created_at: '2026-09-11T01:00:00Z', updated_at: '2026-09-11T01:00:00Z' }
  const picker = (surface: MountedSurface) => surface.findAll((n: MemoryNode) => n.getAttribute('id') === 'fee-branch').length
  const save = (surface: MountedSurface) => surface.call(surface.find((n: MemoryNode) => n.tagName === 'FORM', 'form'), 'onSubmit', [{ preventDefault() {} }])
  try {
    let surface = await open([main], fee)
    assert.equal(surface.findAll((n: MemoryNode) => n.tagName === 'BUTTON' && n.textContent === 'cancel').length, 0, 'the X of the window is the one way out')
    assert.equal(picker(surface), 0, 'one branch: no branch choice')
    await save(surface)
    assert.equal(saved.at(-1)?.branch_id, 1, 'the saved branch is the same')
    await surface.unmount()

    surface = await open([main], null)
    assert.equal(picker(surface), 0)
    await surface.type(surface.find((n: MemoryNode) => n.getAttribute('id') === 'fee-amount-usd', 'usd'), '3')
    await save(surface)
    assert.equal(saved.at(-1)?.branch_id, 1, 'a new expense takes the one branch')
    await surface.unmount()

    surface = await open([main, { id: 2, name: 'Second', role: 'shop', is_active: true }], fee)
    assert.equal(picker(surface), 1, 'two branches: the choice is drawn')
    await surface.unmount()

    surface = await open([main, { id: 9, name: 'Old', is_active: false }], { ...fee, branch_id: 9 })
    assert.equal(picker(surface), 1, 'an expense of a closed branch still shows where it is')
    await surface.unmount()

    const sales = [{ id: 12, receipt_number: 'R-12', total_usd: 5, branch_id: 1, branch_name: 'Main' }]
    surface = await open([main], { ...fee, sale_id: 12 }, sales)
    const text = surface.text()
    assert.match(text, /R-12/, 'the sale is named by its receipt number')
    assert.match(text, /USD<5>/, 'its total in the shop money format')
    assert.doesNotMatch(text, /Sale ID/)
    await surface.unmount()

    surface = await open([main], { ...fee, sale_id: 12 }, [{ ...sales[0], receipt_number: null }])
    assert.match(surface.text(), /sale #12/, 'no receipt number: the sale number, in the language of the page')
    await surface.unmount()
  } finally {
    await harness.close()
  }
  console.log('PASS expense form mounted: no Cancel, one branch is not asked, shop money, receipt numbers')
}
