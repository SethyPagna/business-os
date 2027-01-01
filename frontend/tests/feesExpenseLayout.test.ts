import assert from 'node:assert/strict'
import fs from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { fmtClock24 } from '../src/utils/formatters.ts'
import { createHarness, type MemoryNode } from './mountedComponentHarness.ts'
import {
  createFee,
  discardPendingFeeCreate,
  getPendingFeeCreate,
  normalizeFeeCreateBody,
  pendingFeeCreateStorageKey,
  prepareFeeCreatePayload,
  type FeePayload,
} from '../src/api/feesTransport.ts'
import {
  __resetApiHealthForTests,
  __resetApiWriteDedupeForTests,
  getSyncServerUrl,
  setSyncServerUrl,
} from '../src/api/http.ts'
import {
  shouldClearResolvedSyncError,
  SYNC_ERROR_RESOLVED_EVENT,
  type SyncProblemReference,
} from '../src/utils/syncProblemLifecycle.ts'

const read = (path: string) => fs.readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const page = read('components/fees/FeesPage.tsx')
const transport = read('api/feesTransport.ts')
const primaryAddAction = page.slice(page.indexOf('trailing={canAddFee'), page.indexOf('</ToolbarPagerRow>'))
assert.match(primaryAddAction, /bg-blue-600 text-white/, 'expense Add uses the requested blue primary appearance')
assert.doesNotMatch(primaryAddAction, /toolbarIconButtonClassName|bg-transparent/, 'primary Add must not inherit conflicting transparent icon-button styles')

const deleteSource = page.slice(page.indexOf('export async function performExpenseDelete'), page.indexOf('function formatFeeDate'))
const performExpenseDelete = new Function(`${stripTypeScriptTypes(deleteSource.replace('export ', ''))}; return performExpenseDelete`)() as (
  operation: {
    canDelete: () => boolean
    confirmDelete: () => boolean
    begin: () => boolean
    remove: () => Promise<unknown>
    onStart: () => void
    onSuccess: (outcome: 'deleted' | 'pending') => Promise<void>
    onError: (error: unknown) => void
    onFinish: () => void
  },
) => Promise<boolean>

const groupSource = page.slice(page.indexOf('export function groupFeesByDate'), page.indexOf('export function feeTypeToneClass'))
const groupFeesByDate = new Function(`${stripTypeScriptTypes(groupSource.replace('export ', ''))}; return groupFeesByDate`)() as (
  rows: Array<{ fee_date: string; id: number }>,
) => Array<{ date: string; rows: Array<{ id: number }> }>
const grouped = groupFeesByDate([
  { id: 3, fee_date: '2026-09-11' },
  { id: 2, fee_date: '2026-09-11' },
  { id: 1, fee_date: '2026-09-10' },
])
assert.deepEqual(grouped.map((group) => [group.date, group.rows.map((row) => row.id)]), [
  ['2026-09-11', [3, 2]],
  ['2026-09-10', [1]],
], 'already ordered expense rows stay grouped by their recorded business date')
assert.equal(fmtClock24('2026-09-10T17:00:00.000Z'), '00:00', 'row time uses the Phnom Penh 24-hour clock')

assert.doesNotMatch(page, /import StatsRangeRow/, 'Expenses does not render a second standalone date row')
assert.match(page, /<StatsStrip[\s\S]*?range=\{stripRange\}[\s\S]*?onRangeChange=\{setStripRange\}/, 'Stats owns the shared date/actions row and preset rail')
assert.match(page, /<StatsStrip[\s\S]*?iconOnly[\s\S]*?compactRange/, 'Stats/date controls use the compact icon treatment without squeezing range endpoints')
assert.match(page, /toolbarIconButtonClassName/, 'Export, Shift history and labels use the shared icon-only toolbar height contract')
assert.match(page, /aria-label=\{tr\('add_fee', 'Add Expense'\)\}/)
assert.match(page, /border-blue-600 bg-blue-600 text-white/, 'Add Expense is the solid blue plus action beside the pager')
assert.match(page, /aria-haspopup="dialog"\s+aria-label=\{tr\('export', 'Export'\)\}[\s\S]*?<Download/, 'Export is icon-only with its accessible label retained')
assert.equal((page.match(/<PaginationControls/g) || []).length, 1, 'ONE pager element is built from the one result')
assert.match(page, /<TopPager>\{pager\}<\/TopPager>/, 'it is mounted above the results (passive top instance)')
assert.match(page, /\r?\n\s+\{pager\}\r?\n/, 'and again below them, from the same element')
assert.equal((page.match(/compactCentered/g) || []).length, 1, 'the one pager element (top and bottom) uses the centered compact geometry')
const pagerRow = page.slice(page.indexOf('<ToolbarPagerRow'), page.indexOf('</ToolbarPagerRow>'))
assert.match(page.slice(page.indexOf('rangeActions={'), page.indexOf('range={stripRange}')), /setExportOpen\(true\)/, 'Export ends the date row')
assert.match(pagerRow, /leading=\{[\s\S]*<ShiftHistoryModal[\s\S]*<History[\s\S]*tr\('shift_code', 'Shift'\)/, 'Shift history stands in the tool row, as on Returns')
assert.match(pagerRow, /leading=\{[\s\S]*\{canEditFee[\s\S]*aria-label=\{tr\('manage_expense_labels'[\s\S]*<Tags/, 'Labels is an accessible icon action at the left')
assert.match(pagerRow, /<TopPager>\{pager\}<\/TopPager>/, 'the shared row centers the (top instance of the) compact pager between the action tracks')
assert.match(page, /group\.rows\.map\(\(fee\)/, 'desktop and mobile render day-group rows')
assert.match(page, /\{fmtClock24\(fee\.created_at\)\}/, 'rows show time rather than repeating their group date')
assert.equal((page.match(/data-expense-line=/g) || []).length, 2, 'a narrow expense card has at most two information rows')
const primaryLine = page.slice(page.indexOf('data-expense-line="primary"'), page.indexOf('data-expense-line="secondary"'))
assert.ok(primaryLine.indexOf('fmtClock24(fee.created_at)') < primaryLine.indexOf('feeTypeLabel(fee.fee_type)') && primaryLine.indexOf('feeTypeLabel(fee.fee_type)') < primaryLine.indexOf("fee.label || ''") && primaryLine.indexOf("fee.label || ''") < primaryLine.indexOf('fmtMoney('), 'compact primary row is time, category, label, then amount')
const secondaryLine = page.slice(page.indexOf('data-expense-line="secondary"'), page.indexOf('</button>', page.indexOf('data-expense-line="secondary"')))
assert.ok(secondaryLine.indexOf('feePerson(fee)') >= 0 && secondaryLine.indexOf('feePerson(fee)') < secondaryLine.indexOf('fee.branch_name'), 'compact secondary row is cashier then branch')
assert.doesNotMatch(secondaryLine, /fee\.delivery_contact_name|feeTypeLabel|fee\.label/, 'secondary row stays focused on normal cashier and branch text')
assert.match(page, /onClick=\{\(\) => openDetail\(fee\)\}/, 'compact and desktop rows open the detail surface')
const listSource = page.slice(page.indexOf('<div className="dense-data-shell'), page.indexOf("{modal === 'detail'"))
assert.doesNotMatch(listSource, /<Pencil|<Trash2|tr\('actions'/, 'Edit/Delete controls and the Actions column are absent from the list')
assert.match(page, /data-expense-detail=""[\s\S]*selected\.sale_receipt_number[\s\S]*selected\.delivery_contact_name[\s\S]*selected\.notes/, 'detail preserves linked receipt, delivery and notes metadata')
assert.match(page, /fee\.branch_name \?/, 'branch metadata is conditional so unavailable manual metadata stays omitted')
assert.match(page, /data-expense-detail-actions=""[\s\S]*min-h-10[\s\S]*min-h-10/, 'detail Edit/Delete retain usable action heights')
assert.doesNotMatch(page, /customer_name/, 'compact expense metadata does not invent unavailable customer data')

const deleteEvents: string[] = []
const deleteOperation = (overrides: Partial<Parameters<typeof performExpenseDelete>[0]> = {}): Parameters<typeof performExpenseDelete>[0] => ({
  canDelete: () => { deleteEvents.push('permission'); return true },
  confirmDelete: () => { deleteEvents.push('confirm'); return true },
  begin: () => { deleteEvents.push('begin'); return true },
  remove: async () => { deleteEvents.push('remove'); return { success: true } },
  onStart: () => { deleteEvents.push('start') },
  onSuccess: async () => { deleteEvents.push('success') },
  onError: () => { deleteEvents.push('error') },
  onFinish: () => { deleteEvents.push('finish') },
  ...overrides,
})

deleteEvents.length = 0
assert.equal(await performExpenseDelete(deleteOperation({ canDelete: () => false })), false)
assert.deepEqual([...deleteEvents], [], 'permission denial performs no confirmation or mutation')

deleteEvents.length = 0
assert.equal(await performExpenseDelete(deleteOperation({ confirmDelete: () => { deleteEvents.push('cancel'); return false } })), false)
assert.deepEqual([...deleteEvents], ['permission', 'cancel'], 'cancelling confirmation performs no delete')

deleteEvents.length = 0
let permissionChecks = 0
assert.equal(await performExpenseDelete(deleteOperation({ canDelete: () => { deleteEvents.push('permission'); permissionChecks += 1; return permissionChecks === 1 } })), false)
assert.deepEqual([...deleteEvents], ['permission', 'confirm', 'permission'], 'authority is rechecked after confirmation and revocation blocks the write')

deleteEvents.length = 0
assert.equal(await performExpenseDelete(deleteOperation()), true)
assert.deepEqual([...deleteEvents], ['permission', 'confirm', 'permission', 'begin', 'start', 'remove', 'success', 'finish'], 'confirmed authorized delete finishes and permits the detail to close')

// Execute the real page success callback: an accepted approval request may
// close detail, but it must reload the server list and never claim deletion.
const successStart = page.indexOf('onSuccess: async (outcome)')
const successEnd = page.indexOf('      onError:', successStart)
const successExpression = page.slice(successStart + 'onSuccess: '.length, successEnd).trim().replace(/,$/, '')
const notices: string[] = []
let reloads = 0
let tagRefreshes = 0
const successCallback = new Function('notify', 'tr', 'load', 'refreshPendingReviewAfterWrite', `return (${stripTypeScriptTypes(successExpression)})`)(
  (message: string) => notices.push(message), (key: string) => key, async (silent: boolean) => { assert.equal(silent, true); reloads++ },
  () => { tagRefreshes++ },
)
assert.equal(await performExpenseDelete(deleteOperation({ remove: async () => ({ success: true, pending: true, pendingActionId: 93 }), onSuccess: successCallback })), true)
assert.deepEqual(notices, ['reason_submitted_for_review'])
assert.equal(reloads, 1, 'queued row remains server-owned; no optimistic deletion')
assert.equal(tagRefreshes, 1, 'a delete queued for review refreshes the waiting tags at once')
notices.length = 0
assert.equal(await performExpenseDelete(deleteOperation({ remove: async () => ({ success: true }), onSuccess: successCallback })), true)
assert.deepEqual(notices, ['fee_deleted'])
assert.equal(reloads, 2)
assert.equal(tagRefreshes, 1, 'a delete that was applied has nothing waiting to refresh')
notices.length = 0
assert.equal(await performExpenseDelete(deleteOperation({ remove: async () => ({ success: false }), onSuccess: successCallback })), false)
assert.deepEqual(notices, [], 'unconfirmed response never emits a completion toast or permits close')
deleteEvents.length = 0
assert.equal(await performExpenseDelete(deleteOperation({ begin: () => false })), false)
assert.deepEqual(deleteEvents, ['permission', 'confirm', 'permission'], 'duplicate in-flight delete never starts another write')

deleteEvents.length = 0
assert.equal(await performExpenseDelete(deleteOperation({ remove: async () => { deleteEvents.push('remove'); throw new Error('failed') } })), false)
assert.deepEqual([...deleteEvents], ['permission', 'confirm', 'permission', 'begin', 'start', 'remove', 'error', 'finish'], 'failed delete keeps detail open and releases the in-flight guard')

assert.match(transport, /PENDING_FEE_CREATE_PREFIX/)
assert.match(transport, /storage\.setItem\(key, serialized\)/, 'request envelope is persisted before route() starts')
assert.match(transport, /fees:create:\$\{pending\.actor_id\}:\$\{pending\.client_request_id\}/, 'retry transport identity includes actor and durable request id')
assert.doesNotMatch(transport, /status >= 400 && status < 500/, '409 and other rejected retries must not erase an unresolved request')
assert.match(transport, /isAuthoritativeFeeCreateResponse\(result, pending\)/, 'response evidence is checked inside route() before it can report success')
assert.match(transport, /clearPendingFeeCreate\([\s\S]*dispatchResolvedSyncError\(pending\.sync_problem\)/, 'only confirmed success clears pending state and resolves its exact warning')
assert.match(transport, /export function discardPendingFeeCreate[\s\S]*pending\.client_request_id !== requestId[\s\S]*removeItem[\s\S]*dispatchResolvedSyncError\(pending\.sync_problem\)/, 'explicit discard removes and resolves only one exact pending envelope')

const payload: FeePayload = {
  fee_type: 'expense',
  label: '  Staff   lunch ',
  amount_usd: 3.125,
  amount_khr: 0,
  fee_date: '2026-09-11',
  sale_id: null,
  branch_id: 2,
  delivery_contact_id: null,
  notes: ' original body ',
}
const originalWindow = globalThis.window
const originalFetch = globalThis.fetch
const originalServerUrl = getSyncServerUrl()
const sessionItems = new Map<string, string>()
const memoryStorage = {
  getItem: (key: string) => sessionItems.get(key) ?? null,
  setItem: (key: string, value: string) => { sessionItems.set(key, value) },
  removeItem: (key: string) => { sessionItems.delete(key) },
  clear: () => { sessionItems.clear() },
  key: (index: number) => [...sessionItems.keys()][index] ?? null,
  get length() { return sessionItems.size },
}
memoryStorage.setItem('businessos_user', JSON.stringify({ id: 7, organization_id: 3 }))
const fakeWindow = new EventTarget() as EventTarget & {
  sessionStorage: Storage
  localStorage: Storage
  location: { origin: string; hostname: string }
  setTimeout: typeof setTimeout
}
fakeWindow.sessionStorage = memoryStorage as Storage
fakeWindow.localStorage = memoryStorage as Storage
fakeWindow.location = { origin: 'https://expenses.test', hostname: 'expenses.test' }
fakeWindow.setTimeout = setTimeout
const syncErrors: SyncProblemReference[] = []
const resolvedSyncErrors: SyncProblemReference[] = []
fakeWindow.addEventListener('sync:error', (event) => {
  syncErrors.push((event as CustomEvent<SyncProblemReference>).detail)
})
fakeWindow.addEventListener(SYNC_ERROR_RESOLVED_EVENT, (event) => {
  resolvedSyncErrors.push((event as CustomEvent<SyncProblemReference>).detail)
})

function authoritativeFee(actorId: number, id: number): Record<string, unknown> {
  return {
    id,
    ...normalizeFeeCreateBody(payload),
    created_by: actorId,
    created_by_name: 'Expense Tester',
    created_at: '2026-09-11T01:02:03.000Z',
    updated_at: '2026-09-11T01:02:03.000Z',
  }
}

try {
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: fakeWindow })
  setSyncServerUrl('https://expenses.test')
  __resetApiHealthForTests()
  __resetApiWriteDedupeForTests()

  let requestCount = 0
  const attemptBodies: FeePayload[] = []
  globalThis.fetch = async (_input, init) => {
    requestCount += 1
    assert.ok(sessionItems.has(pendingFeeCreateStorageKey(7)), 'actor-scoped ID and original body exist before network I/O')
    attemptBodies.push(JSON.parse(String(init?.body || '{}')) as FeePayload)
    throw new TypeError('Failed to fetch after the server may have committed')
  }
  await assert.rejects(createFee(payload, 7), (error: unknown) => (
    (error as { outcome?: string }).outcome === 'unknown'
  ), 'lost acknowledgement is surfaced as unknown rather than treated as a safe failure')

  const lostAckPending = getPendingFeeCreate(7)
  assert.ok(lostAckPending, 'lost acknowledgement preserves the actor-scoped request across reload')
  assert.deepEqual(lostAckPending.body, normalizeFeeCreateBody(payload), 'the exact normalized original body is recoverable')
  assert.equal(attemptBodies[0]?.client_request_id, lostAckPending.client_request_id)
  assert.deepEqual(lostAckPending.sync_problem, {
    actor_id: '7',
    client_request_id: lostAckPending.client_request_id,
    errorId: syncErrors[0]?.errorId,
    channel: syncErrors[0]?.channel,
    code: syncErrors[0]?.code,
  }, 'reload also preserves the exact actor/request/global-warning identity')

  await assert.rejects(
    createFee({ ...payload, label: 'Changed draft' }, 7),
    (error: unknown) => (error as { code?: string }).code === 'pending_fee_create_exists',
    'a changed draft cannot overwrite or borrow the unresolved request ID',
  )
  assert.equal(requestCount, 1, 'changed drafts fail before network I/O')
  assert.deepEqual(getPendingFeeCreate(7), lostAckPending, 'changed draft leaves the frozen envelope untouched')

  prepareFeeCreatePayload(payload, 8, memoryStorage, () => 'account8-request')
  assert.equal(getPendingFeeCreate(8)?.client_request_id, 'account8-request', 'another account receives a separate slot')
  assert.equal(getPendingFeeCreate(7)?.client_request_id, lostAckPending.client_request_id, 'account switch cannot expose or replace the first actor slot')

  prepareFeeCreatePayload(payload, 9, memoryStorage, () => 'revoked-request')
  globalThis.fetch = async () => new Response(JSON.stringify({ success: false, error: 'Permission revoked', code: 'forbidden' }), {
    status: 403,
    headers: { 'Content-Type': 'application/json' },
  })
  await assert.rejects(createFee(payload, 9), (error: unknown) => (error as { status?: number }).status === 403)
  assert.equal(getPendingFeeCreate(9)?.client_request_id, 'revoked-request', 'permission revocation retains the exact unresolved request')

  prepareFeeCreatePayload(payload, 10, memoryStorage, () => 'stale-request')
  globalThis.fetch = async () => new Response(JSON.stringify({ success: false, error: 'Request ID conflicts with its original body', code: 'idempotency_conflict' }), {
    status: 409,
    headers: { 'Content-Type': 'application/json' },
  })
  await assert.rejects(createFee(payload, 10), (error: unknown) => (
    (error as { status?: number; code?: string }).status === 409
      && (error as { code?: string }).code === 'idempotency_conflict'
  ))
  assert.equal(getPendingFeeCreate(10)?.client_request_id, 'stale-request', '409 never erases the original request')

  prepareFeeCreatePayload(payload, 11, memoryStorage, () => 'missing-proof-request')
  globalThis.fetch = async () => new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
  await assert.rejects(createFee(payload, 11), (error: unknown) => (
    (error as { code?: string; outcome?: string }).code === 'write_outcome_unknown'
      && (error as { outcome?: string }).outcome === 'unknown'
  ), 'HTTP 200 without an expense receipt is still an unknown outcome')
  assert.equal(getPendingFeeCreate(11)?.client_request_id, 'missing-proof-request', 'missing success evidence retains the frozen request')
  assert.equal(resolvedSyncErrors.length, 0, 'malformed success cannot resolve a global warning')

  prepareFeeCreatePayload(payload, 12, memoryStorage, () => 'wrong-proof-request')
  globalThis.fetch = async () => new Response(JSON.stringify({ fee: authoritativeFee(99, 78) }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
  await assert.rejects(createFee(payload, 12), (error: unknown) => (
    (error as { code?: string }).code === 'write_outcome_unknown'
  ), 'a plausible row for another actor is not authoritative evidence for this request')
  const unrelatedWarning = syncErrors.at(-1)
  assert.equal(getPendingFeeCreate(12)?.client_request_id, 'wrong-proof-request', 'mismatched receipt evidence retains the frozen request')

  let retryBody: FeePayload | null = null
  globalThis.fetch = async (_input, init) => {
    retryBody = JSON.parse(String(init?.body || '{}')) as FeePayload
    return new Response(JSON.stringify({ fee: authoritativeFee(7, 77) }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const replay = await createFee(payload, 7)
  assert.equal(replay.fee.id, 77)
  assert.deepEqual(retryBody, attemptBodies[0], 'explicit retry sends the exact original ID and normalized body')
  assert.equal(getPendingFeeCreate(7), null, 'only a successful receipt clears the retry slot')
  assert.equal(resolvedSyncErrors.length, 1, 'successful exact retry emits one warning resolution')
  assert.deepEqual(resolvedSyncErrors[0], {
    errorId: lostAckPending.sync_problem?.errorId,
    channel: lostAckPending.sync_problem?.channel,
    code: lostAckPending.sync_problem?.code,
  }, 'successful retry resolves only the warning stored on its actor/request envelope')
  assert.equal(shouldClearResolvedSyncError(syncErrors[0], resolvedSyncErrors[0]), true, 'the matching original banner is resolvable')
  assert.equal(shouldClearResolvedSyncError(unrelatedWarning, resolvedSyncErrors[0]), false, 'a later unrelated warning remains visible')
  assert.equal(getPendingFeeCreate(8)?.client_request_id, 'account8-request', 'successful replay does not clear another actor request')
  assert.ok(getPendingFeeCreate(11), 'a truly unknown malformed response remains retryable after another request succeeds')
  assert.ok(getPendingFeeCreate(12), 'another actor request remains isolated after successful replay')

  const discardedUnknown = getPendingFeeCreate(11)
  assert.ok(discardedUnknown?.sync_problem, 'the explicitly discarded unknown request carries its matching warning identity')
  assert.equal(discardPendingFeeCreate(11, 'wrong-request-id'), false, 'mismatched discard is a no-op')
  assert.deepEqual(getPendingFeeCreate(11), discardedUnknown, 'mismatched discard cannot remove the exact pending request')
  assert.equal(discardPendingFeeCreate(12, discardedUnknown.client_request_id), false, 'another actor cannot discard this request identity')
  assert.equal(getPendingFeeCreate(12)?.client_request_id, 'wrong-proof-request', 'cross-actor discard cannot remove the other actor envelope')
  assert.equal(resolvedSyncErrors.length, 1, 'mismatched discard cannot resolve any warning')
  assert.equal(discardPendingFeeCreate(11, discardedUnknown.client_request_id), true, 'exact explicit discard removes the pending request')
  assert.equal(getPendingFeeCreate(11), null)
  assert.equal(resolvedSyncErrors.length, 2, 'exact explicit discard resolves one matching warning')
  assert.deepEqual(resolvedSyncErrors[1], {
    errorId: discardedUnknown.sync_problem.errorId,
    channel: discardedUnknown.sync_problem.channel,
    code: discardedUnknown.sync_problem.code,
  })
  assert.equal(shouldClearResolvedSyncError(unrelatedWarning, resolvedSyncErrors[1]), false, 'discard resolution leaves another actor warning untouched')
  assert.equal(getPendingFeeCreate(12)?.client_request_id, 'wrong-proof-request', 'discard resolution leaves another actor request untouched')

  discardPendingFeeCreate(9, 'revoked-request')
  assert.equal(getPendingFeeCreate(9), null, 'explicit discard clears only the matching actor request')
  assert.equal(resolvedSyncErrors.length, 2, 'discard without a stored unknown warning emits no unrelated resolution')
  assert.ok(getPendingFeeCreate(10), 'discarding another actor cannot clear a stale request')
} finally {
  globalThis.fetch = originalFetch
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: originalWindow })
  setSyncServerUrl(originalServerUrl)
  __resetApiHealthForTests()
  __resetApiWriteDedupeForTests()
}

console.log('PASS expense grouping, detail actions, guarded delete/cancel and actor-scoped exact create recovery')

// ---- The page itself, mounted (owner, 24 and 27 Dec 2026). ----
{
  const harness = await createHarness({ localStorage: { 'bos_table_widths_expenses.v1.u7': JSON.stringify({ amount: 11 }) } })
  const listCalls: Array<Record<string, unknown>> = []
  const reportCalls: Array<Record<string, unknown>> = []
  const exportCalls: Array<Record<string, unknown>> = []
  const base = { sale_id: null, delivery_contact_id: null, delivery_contact_name: null, notes: null, fee_date: '2026-09-11', created_at: '2026-09-11T01:02:03.000Z', updated_at: '2026-09-11T01:02:03.000Z' }
  const rows = [
    { ...base, id: 1, fee_type: 'expense', label: 'Lunch', amount_usd: 3, amount_khr: 0, branch_id: 1, branch_name: 'Main', created_by: 7, created_by_name: 'Sok' },
    { ...base, id: 55, kind: 'sale_delivery', fee_type: 'delivery', label: 'Grab', amount_usd: 2, amount_khr: 0, branch_id: 1, branch_name: 'Main', created_by: null, created_by_name: null, cashier_name: 'Dara', sale_id: 12, sale_receipt_number: 'R-20260911-0001' },
    { ...base, id: 56, kind: 'sale_delivery', fee_type: 'delivery', label: 'Moto', amount_usd: 1, amount_khr: 0, branch_id: 1, branch_name: 'Main', created_by: null, created_by_name: null, cashier_name: null, sale_id: 13, sale_receipt_number: null },
  ]
  const words: Record<string, string> = { add: 'Add', receipt_id: 'Receipt ID', cashier: 'Cashier', sale: 'Sale', shift_history: 'Shift history', shift_code: 'Shift' }
  const app = {
    page: 'sales',
    t: (key: string) => words[key] ?? key, language: 'en', notify: () => {}, user: { id: 7 }, displayCurrency: 'usd',
    fmtUSD: (value: unknown) => `$${Number(value).toFixed(2)}`, fmtKHR: (value: unknown) => `${Number(value)}R`,
    khrToUsd: (value: unknown) => Number(value) / 4000, usdToKhr: (value: unknown) => Number(value) * 4000,
    can: () => true, getPermissionTier: () => 'full',
  }
  const surface = await harness.mount({
    component: 'components/fees/FeesPage.tsx', app,
    doubles: {
      'api/feesTransport.ts': {
        getFees: async (params: Record<string, unknown>) => { listCalls.push(params); return { fees: rows, total: rows.length, limit: 20, offset: 0, summary: [] } },
        getFeesReport: async (params: Record<string, unknown>) => { reportCalls.push(params); return {} },
        getAllFeesForExport: async (params: Record<string, unknown>) => { exportCalls.push(params); return { rows, total: rows.length, stopped: false } },
        getFeeTypes: async () => ({ types: [{ id: 1, name: 'Rent', value: 'Rent', builtin: false, registered: true, archived: false }] }),
      },
      'api/branchTransport.ts': { getBranches: async () => [{ id: 1, name: 'Main', is_active: true }, { id: 2, name: 'Second', is_active: true }] },
    },
  })
  try {
    const list = () => listCalls.at(-1) as Record<string, unknown>
    const report = () => reportCalls.at(-1) as Record<string, unknown>
    const byAttr = (name: string, value?: string) => (node: MemoryNode) => node.getAttribute(name) !== null && (value === undefined || node.getAttribute(name) === value)
    const classesOf = (node: MemoryNode) => node.className.split(' ')

    const filters = () => surface.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'Filters', 'Filters')
    await surface.click(filters())
    const choices = async (id: string) => {
      const section = surface.find(byAttr('data-filter-menu-section', id), `${id} section`)
      if (!section.querySelectorAll('[role="option"]').length) await surface.click(surface.find(byAttr('data-filter-value', id), `${id} value`))
      return surface.find(byAttr('data-filter-menu-section', id), `${id} section`).querySelectorAll('[role="option"]')
    }
    const pick = async (id: string, label: string) => {
      const row = (await choices(id)).find((node) => node.textContent === label)
      assert.ok(row, `${id} offers ${label}`)
      await surface.click(row)
    }
    assert.equal(list().fee_type, undefined, 'All sends nothing')
    await pick('type', 'fee_type_delivery')
    assert.equal(list().fee_type, 'delivery', 'one type travels as a plain value')
    await pick('type', 'Rent')
    assert.equal(list().fee_type, '["delivery","Rent"]', 'two types travel together')
    await pick('branch', 'Main')
    assert.equal(list().branch_id, '1')
    assert.equal(report().branchId, '1')
    await pick('branch', 'Second')
    assert.equal(list().branch_id, '["1","2"]')
    assert.equal(report().branchId, '["1","2"]', 'the stats follow the same branches')
    assert.equal(list().fee_type, '["delivery","Rent"]', 'picking a branch keeps the types')

    const trigger = () => surface.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'Export', 'Export')
    await surface.click(trigger())
    const stepButton = () => surface.find((n) => n.tagName === 'BUTTON' && n.textContent.startsWith('Check'), 'the Check step')
    await surface.settle({ until: () => surface.findAll((n) => n.tagName === 'BUTTON' && n.textContent.startsWith('Check')).length > 0, waitingFor: 'the export window' })
    await surface.click(stepButton())
    assert.equal(exportCalls.at(-1)?.fee_type, '["delivery","Rent"]')
    assert.equal(exportCalls.at(-1)?.branch_id, '["1","2"]', 'the export asks exactly what the list asks')
    await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'Close', 'close the export window'))

    if (!surface.findAll(byAttr('data-filter-menu-section', 'type')).length) await surface.click(filters())
    await pick('type', 'fee_type_delivery')
    assert.equal(list().fee_type, 'Rent', 'unticking leaves the other')
    await pick('branch', 'All Branches')
    assert.equal(list().branch_id, undefined, 'All clears')
    assert.equal(report().branchId, undefined)
    await pick('type', 'All Types')
    assert.equal(list().fee_type, undefined)

    // Order: date row = stats ... export, clock. Row under the search = labels, pager, Add.
    const buttons = surface.findAll((n) => n.tagName === 'BUTTON')
    const named = (name: string) => buttons.findIndex((n) => (n.getAttribute('aria-label') ?? n.textContent) === name)
    assert.ok(named('Stats') >= 0 && named('Stats') < named('Export'), 'stats before export')
    assert.ok(named('Export') < named('Shift'), 'Export ends the date row; Shift history starts the tool row')
    assert.ok(named('Shift') < named('Manage expense labels'))
    assert.ok(named('Manage expense labels') < named('Add Expense'))
    const row = surface.find(byAttr('data-toolbar-pager-row'), 'pager row')
    assert.equal(row.querySelector('[data-row-leading]')!.querySelectorAll('button')[1].getAttribute('aria-label'), 'Manage expense labels')
    const add = row.querySelector('[data-row-trailing]')!.querySelectorAll('button')[0]
    assert.equal(add.textContent, 'Add', 'Add shows its word')
    assert.ok(!add.querySelectorAll('span').some((span) => classesOf(span).includes('hidden')), 'at every width')

    // Money is red, the Amount cells are tinted, a saved width stays.
    const heading = surface.find((n) => n.tagName === 'TH' && n.getAttribute('aria-label') === 'Amount', 'Amount heading')
    assert.equal(heading.getAttribute('data-tone'), null, 'no green heading')
    assert.ok(classesOf(heading).includes('!text-right'))
    assert.ok(!classesOf(heading).some((name) => /bg-/.test(name)), 'the heading band is the shared one, the cells below it are tinted')
    const cells = surface.findAll(byAttr('data-expense-amount-cell'))
    assert.equal(cells.length, 3)
    for (const cell of cells) for (const name of ['text-right', 'bg-red-500/5', '!text-red-600', 'dark:!text-red-400']) assert.ok(classesOf(cell).includes(name), `cell ${name}`)
    const cards = surface.findAll(byAttr('data-expense-card'))
    for (const card of cards) assert.match(card.querySelector('[data-expense-amount]')!.className, /text-red-600 dark:text-red-400/)
    const cols = surface.findAll((n) => n.tagName === 'COL')
    assert.equal(cols[3].style.width, '11rem', 'the dragged Amount width holds')
    assert.ok(!cols[4].style.width, 'Details keeps the spare width')
    assert.deepEqual(surface.findAll((n) => n.tagName === 'SPAN' && /rounded-full/.test(n.className)).map((n) => n.textContent), [], 'chips are rectangles')

    // The person of a courier row is its cashier; no name, no line.
    const tableRows = surface.findAll((n) => n.tagName === 'TR' && n.getAttribute('data-clickable') === 'true')
    assert.match(tableRows[1].textContent, /Dara/)
    assert.match(cards[1].querySelector('[data-expense-line="secondary"]')!.textContent, /Dara/)

    const detailText = () => surface.find(byAttr('data-expense-sale-detail'), 'sale detail').textContent
    const close = () => surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'Close', 'close'))
    await surface.click(tableRows[1])
    assert.match(detailText(), /Receipt IDR-20260911-0001/)
    assert.doesNotMatch(detailText(), /Sale #12/, 'the number alone when there is one')
    assert.match(detailText(), /CashierDara/)
    const receiptValue = surface.find((n) => n.tagName === 'DIV' && n.textContent === 'R-20260911-0001', 'receipt value')
    for (const name of ['detail-scroll-text', '!text-[11px]']) assert.ok(classesOf(receiptValue).includes(name), `receipt id ${name}`)
    assert.match(surface.find(byAttr('data-expense-detail-amount'), 'detail amount').className, /text-red-600 dark:text-red-400/)
    await close()
    await surface.click(tableRows[2])
    assert.match(detailText(), /Receipt IDSale #13/)
    assert.doesNotMatch(detailText(), /Cashier/)
  } finally {
    await surface.unmount()
    await harness.close()
  }
  console.log('PASS expenses page mounted: several types and branches, order of buttons, red amounts, Receipt ID, cashier')
}

// ---- The delete question shows the date as the app writes it, and the sale number in the list opens the sale. ----
{
  const harness = await createHarness({ localStorage: { 'bos_table_columns_reports-expenses-each': JSON.stringify(['linked_sale_receipt_number']) } })
  const went: Array<[string, string | undefined]> = []
  const app = {
    page: 'sales', t: (key: string) => key, language: 'en', notify: () => {}, user: { id: 7 }, displayCurrency: 'usd',
    fmtUSD: (value: unknown) => `$${value}`, fmtKHR: (value: unknown) => `${value}R`, khrToUsd: () => 0, usdToKhr: () => 0,
    can: () => true, getPermissionTier: () => 'full', navigateTo: (page: string, anchor?: string) => { went.push([page, anchor]) },
  }
  const fee = { id: 1, fee_type: 'expense', label: 'Lunch', amount_usd: 3, amount_khr: 0, fee_date: '2026-09-11', sale_id: 12, sale_receipt_number: 'R-12', branch_id: 1, branch_name: 'Main', delivery_contact_id: null, notes: null, created_by: 7, created_by_name: 'Sok', created_at: '2026-09-11T01:02:03.000Z', updated_at: '2026-09-11T01:02:03.000Z' }
  const byAttr = (name: string) => (node: MemoryNode) => node.getAttribute(name) !== null
  try {
    const page = await harness.mount({
      component: 'components/fees/FeesPage.tsx', app,
      doubles: {
        'api/feesTransport.ts': { getFees: async () => ({ fees: [fee], total: 1, limit: 20, offset: 0, summary: [] }), getFeesReport: async () => ({}), getFeeTypes: async () => ({ types: [] }) },
        'api/branchTransport.ts': { getBranches: async () => [] },
      },
    })
    const row = () => page.find((n) => n.tagName === 'TR' && n.getAttribute('data-clickable') === 'true', 'row')
    const link = row().querySelector('a')
    assert.ok(link, 'the sale number in the list is a link')
    assert.match(link.textContent, /R-12/)
    await page.click(link)
    assert.deepEqual(went, [['sales', 'hub:sales:sales']])
    assert.equal(page.findAll(byAttr('data-expense-detail')).length, 0, 'the link does not open the row')
    await page.call(row(), 'onKeyDown', [{ key: 'Enter', target: row().querySelector('a'), currentTarget: row(), preventDefault() { assert.fail('Enter on the link is the link\'s own') } }])
    assert.equal(page.findAll(byAttr('data-expense-detail')).length, 0)
    await page.click(row())
    await page.click(page.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'Delete', 'Delete'))
    assert.match(page.text(), /11\/09\/2026/)
    assert.doesNotMatch(page.text(), /2026-09-11/, 'no ISO date in the delete question')
    await page.unmount()
  } finally {
    await harness.close()
  }
  console.log('PASS delete question date and sale links mounted')
}

// The Categories card lists 12; the line under them says how many there are.
{
  const harness = await createHarness()
  const app = {
    page: 'sales', t: (key: string) => (key === 'search_results_shown' ? '{shown} of {total}' : key), language: 'en', notify: () => {}, user: { id: 7 }, displayCurrency: 'usd',
    fmtUSD: (value: unknown) => `$${value}`, fmtKHR: (value: unknown) => `${value}R`, khrToUsd: () => 0, usdToKhr: () => 0,
    can: () => true, getPermissionTier: () => 'full',
  }
  const byCategory = Array.from({ length: 14 }, (_, index) => ({ label: `kind ${index}`, fee_type: 'expense', count: 1, amount_usd: 1, amount_khr: 0 }))
  try {
    const surface = await harness.mount({
      component: 'components/fees/FeesPage.tsx', app,
      doubles: {
        'api/feesTransport.ts': { getFees: async () => ({ fees: [], total: 0, limit: 20, offset: 0, summary: [] }), getFeesReport: async () => ({ totals: { count: 14, amount_usd: 14, amount_khr: 0 }, days: [], by_type: [], by_category: byCategory }), getFeeTypes: async () => ({ types: [] }) },
        'api/branchTransport.ts': { getBranches: async () => [] },
      },
    })
    await surface.settle()
    await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.textContent === 'Stats' || n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'Stats', 'Stats'))
    const card = surface.find((n) => n.tagName === 'BUTTON' && n.textContent.includes('Categories'), 'the Categories card')
    await surface.click(card)
    assert.equal(surface.text().includes('12 of 14'), true, 'the card says that two more are not listed')
    await surface.unmount()
  } finally {
    await harness.close()
  }
  console.log('PASS categories card says how many')
}
