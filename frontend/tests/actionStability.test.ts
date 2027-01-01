import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const testDir = dirname(fileURLToPath(import.meta.url))
const frontendRoot = resolve(testDir, '..')
const repoRoot = resolve(frontendRoot, '..')

type TestCallback = () => void | Promise<void>

function readFrontend(path: string): string {
  return readFileSync(resolve(frontendRoot, path), 'utf8')
}

function readRepo(path: string): string {
  return readFileSync(resolve(repoRoot, path), 'utf8')
}

let failed = 0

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

await runTest('POS checkout keeps client, API, and backend duplicate guards', async () => {
  await import('./posMoneyV1.test.ts') // execute production checkout and duplicate/lost-ack recovery
  const pos = readFrontend('src/components/pos/POS.tsx')
  const methods = readFrontend('src/api/methods.ts')
  const saleWriteTransport = readFrontend('src/api/saleWriteTransport.ts')
  const salesTransport = readFrontend('src/api/salesTransport.ts')
  const salesRoute = readRepo('cloudflare/src/routes/sales.ts')

  assert.match(pos, /if \(loading \|\| checkoutInFlightRef\.current\) return/)
  assert.match(pos, /checkoutInFlightRef\.current = true[\s\S]*setLoading\(true\)/)
  assert.match(pos, /const POS_CHECKOUT_TIMEOUT_MS = 45000/)
  assert.match(pos, /withLoaderTimeout\(\s*\(\) => createPosSale\(frozen, checkoutScope\)[\s\S]*'Create POS sale',\s*POS_CHECKOUT_TIMEOUT_MS,\s*\)/)
  assert.match(pos, /finally \{[\s\S]*checkoutInFlightRef\.current = false[\s\S]*setLoading\(false\)/)

  assert.match(methods, /export async function createSale\(d\) \{[\s\S]*loadSaleWriteTransport\(\)/)
  assert.match(saleWriteTransport, /ensureSaleClientRequestId\(stampOfflineSaleOwner\(\{ \.\.\.getClientDeviceInfo\(\), \.\.\.payload \}\), 'sale'\)/)
  assert.match(saleWriteTransport, /return await createSaleRequest\(salePayload\)/)
  assert.doesNotMatch(saleWriteTransport, /queueOfflineSale\(/)
  assert.match(saleWriteTransport, /code: 'sale_confirmation_required', client_request_id: salePayload.client_request_id/)
  assert.match(salesTransport, /route\(\s*'sales:create',[\s\S]*apiFetch\('POST', '\/api\/sales', ownedPayload\)[\s\S]*null,[\s\S]*true,/)
  assert.match(salesTransport, /export function createSaleWithoutWriteDedupe/)
  assert.match(salesTransport, /skipWriteDedupe: true/)

  assert.match(salesRoute, /function normalizeClientRequestId\(value: unknown\)/)
  assert.match(salesRoute, /const existingSale = await db[\s\S]*WHERE client_request_id = \?[\s\S]*if \(existingSale\) \{[\s\S]*existingSale.cashier_id !== offlineOwner.actor_id[\s\S]*sale_incomplete[\s\S]*return c\.json\(\{ id: existingSale\.id, receiptNumber: existingSale\.receipt_number, duplicate: true, offline_owner: offlineOwner, client_request_id: clientRequestId, sale: await authoritativeSaleSnapshot\(db, existingSale\.id\) \}\)/)
  assert.match(salesRoute, /INSERT INTO sales \([\s\S]*receipt_number, client_request_id/)
})

await runTest('POS quick-add customer and delivery writes are bounded', () => {
  const pos = readFrontend('src/components/pos/POS.tsx')

  assert.match(pos, /const POS_CUSTOMER_CREATE_TIMEOUT_MS = 12000/)
  assert.match(pos, /const POS_DELIVERY_CREATE_TIMEOUT_MS = 12000/)
  assert.match(pos, /if \(savingCustomerRef\.current\) return/)
  assert.match(pos, /savingCustomerRef\.current = true[\s\S]*setSavingCustomer\(true\)/)
  // P7-a renamed the argument: the quick-add now builds `customerPayload`
  // (the form fields serialized into a primary contact-option row) from
  // newCustomerForm before the timeout-wrapped create. The pin's INTENT is
  // unchanged -- the create goes through withLoaderTimeout with its label
  // and timeout constant -- plus the payload being derived from the form.
  assert.match(pos, /const customerPayload = \{\s*\.\.\.newCustomerForm/)
  assert.match(pos, /withLoaderTimeout\(\s*\(\) => createPosCustomer\(customerPayload\),\s*'Create POS customer',\s*POS_CUSTOMER_CREATE_TIMEOUT_MS,\s*\)/)
  assert.match(pos, /finally \{[\s\S]*savingCustomerRef\.current = false[\s\S]*setSavingCustomer\(false\)/)
  assert.match(pos, /if \(savingDeliveryRef\.current\) return/)
  assert.match(pos, /savingDeliveryRef\.current = true[\s\S]*setSavingDelivery\(true\)/)
  assert.match(pos, /withLoaderTimeout\(\s*\(\) => createPosDeliveryContact\(payload\)[\s\S]*'Create POS delivery contact',\s*POS_DELIVERY_CREATE_TIMEOUT_MS,\s*\)/)
  assert.match(pos, /finally \{[\s\S]*savingDeliveryRef\.current = false[\s\S]*setSavingDelivery\(false\)/)
})

await runTest('bulk product import actions use a synchronous in-flight guard', () => {
  const source = readFrontend('src/components/products/import/BulkImportModal.tsx')

  assert.match(source, /import \{ beginNamedAction, finishNamedAction \} from '\.\.\/\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(source, /const actionInFlightRef = useRef\(''\)/)
  assert.match(source, /const beginImportAction = \(action: ImportActionName, options: \{ setLoading\?: boolean \} = \{\}\): boolean => \{[\s\S]*if \(!beginNamedAction\(actionInFlightRef, action, \{ blocked: loading \}\)\) return false/)
  assert.match(source, /const finishImportAction = \(action: ImportActionName\): void => \{[\s\S]*finishNamedAction\(actionInFlightRef, action\)[\s\S]*setLoading\(false\)/)
  assert.match(source, /const handleRetryCurrentJob = async \(\) => \{[\s\S]*if \(!beginImportAction\('retry'\)\) return/)
  assert.match(source, /const handleDeleteCurrentJob = async \(\) => \{[\s\S]*if \(!beginImportAction\('delete'\)\) return/)
  assert.match(source, /const handleImageOnlyImport = async \(\) => \{[\s\S]*if \(!beginImportAction\('image-only'\)\) return/)
  assert.match(source, /const handlePickCSV = async \(\) => \{[\s\S]*if \(!beginImportAction\('pick-csv', \{ setLoading: false \}\)\) return/)
  assert.match(source, /const handleImport = async \(\) => \{[\s\S]*if \(!beginImportAction\('import'\)\) return/)
  assert.match(source, /const api = getProductImportApi\(\)[\s\S]*withLoaderTimeout\(\s*\(\) => api\.createImportJob\(/, 'product import job creation should be bounded')
  assert.match(source, /withLoaderTimeout\(\s*\(\) => api\.uploadImportJobCsv\(/, 'product import CSV upload should be bounded')
  assert.match(source, /withLoaderTimeout\(\s*\(\) => api\.uploadImportJobZip\(/, 'product import ZIP upload should be bounded')
  assert.match(source, /withLoaderTimeout\(\s*\(\) => api\.uploadImportJobImages\(/, 'product import image upload should be bounded')
  assert.match(source, /withLoaderTimeout\(\s*\(\) => api\.startImportJob\(activeJobId, \{ source: 'products_modal' \}\)/, 'product import job start should be bounded')
})

await runTest('background import tracker actions use a synchronous action guard', () => {
  const source = readFrontend('src/components/shared/BackgroundImportTracker.tsx')

  assert.match(source, /import \{ beginNamedAction, finishNamedAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(source, /const actionInFlightRef = useRef\(''\)/)
  assert.match(source, /const beginTrackerAction = \(job: ImportJob, action: string\): TrackerAction \| null => \{[\s\S]*if \(!beginNamedAction\(actionInFlightRef, key, \{ blocked: !!busyJobId \}\)\) return null/)
  assert.match(source, /const finishTrackerAction = \(action: TrackerAction \| null\) => \{[\s\S]*finishNamedAction\(actionInFlightRef, action\?\.key \|\| ''\)[\s\S]*setBusyJobId\(''\)/)
  assert.match(source, /const handleCancel = async \(job: ImportJob\) => \{[\s\S]*const action = beginTrackerAction\(job, 'cancel'\)/)
  assert.match(source, /const handleRetry = async \(job: ImportJob\) => \{[\s\S]*const action = beginTrackerAction\(job, 'retry'\)/)
  assert.match(source, /const handleApprove = async \(job: ImportJob\) => \{[\s\S]*const action = beginTrackerAction\(job, 'approve'\)/)
  assert.match(source, /const handleDownloadErrors = async \(job: ImportJob\) => \{[\s\S]*const action = beginTrackerAction\(job, 'download-errors'\)/)
  assert.match(source, /const handleRemove = async \(job: ImportJob\) => \{[\s\S]*const action = beginTrackerAction\(job, 'remove'\)/)
  assert.match(source, /withLoaderTimeout\(\s*\(\) => api\.cancelImportJob\(action\.jobId\)/)
  assert.match(source, /withLoaderTimeout\(\s*\(\) => api\.retryImportJob\(action\.jobId\)/)
  // Comment lines may sit between withLoaderTimeout( and the arrow, and the
  // call may pass per-type options after the id (e.g. confirmStockActions).
  assert.match(source, /withLoaderTimeout\(\s*(?:\/\/[^\n]*\n\s*)*\(\) => api\.approveImportJob\(action\.jobId[,)]/)
  assert.match(source, /withLoaderTimeout\(\s*\(\) => api\.downloadImportJobErrors\(action\.jobId\)/)
  assert.match(source, /withLoaderTimeout\(\s*\(\) => api\.deleteImportJob\(removedId, \{ force \}\)/)
})

await runTest('backup export and restore keep local busy state and are permission-gated', () => {
  const backup = readFrontend('src/components/utils-settings/Backup.tsx')
  const backupsRoute = readRepo('cloudflare/src/routes/backups.ts')

  assert.match(backup, /data-testid="backup-export-create"[\s\S]*disabled=\{!!loading \|\| activeBackupJobRunning\}/)
  assert.match(backup, /data-testid="backup-restore-start"[\s\S]*disabled=\{!!loading \|\| activeBackupJobRunning\}/)
  // Cloudflare's export/restore run synchronously within a single request
  // (see routes/backups.ts's own comments) rather than the old Node
  // backend's background-job queue, so there's no async window for a
  // second identical job to race the first one -- the frontend's
  // activeBackupJobRunning disabled-state above is what prevents a
  // double-click resubmitting mid-request, and every action requires the
  // `backup` permission (previously only requireAuth, i.e. any staff
  // account) before it can run at all.
  assert.match(backupsRoute, /app\.use\('\*', async \(c, next\) => \{\s*if \(!hasPermission\(c\.get\('user'\), 'backup'\)\) return c\.json\([A-Za-z_]+, 403\)\s*return next\(\)/)
  assert.match(backupsRoute, /status: 'completed'/)
})

await runTest('return create, edit, and supplier flows keep synchronous submit guards', () => {
  const returns = readFrontend('src/components/returns/Returns.tsx')
  const newReturn = readFrontend('src/components/returns/NewReturnModal.tsx')
  const editReturn = readFrontend('src/components/returns/EditReturnModal.tsx')
  const supplierReturn = readFrontend('src/components/returns/NewSupplierReturnModal.tsx')
  const methods = readFrontend('src/api/methods.ts')
  const returnsTransport = readFrontend('src/api/returnsTransport.ts')
  const returnsRoute = readRepo('cloudflare/src/routes/returns.ts')

  for (const source of [newReturn, editReturn, supplierReturn]) {
    assert.match(source, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
    assert.match(source, /const submitInFlightRef = useRef\(false\)/)
    assert.match(source, /if \(!beginSingleAction\(submitInFlightRef\)\) return/)
    assert.match(source, /beginSingleAction\(submitInFlightRef\)[\s\S]*setSubmitting\(true\)/)
    assert.match(source, /finally \{[\s\S]*finishSingleAction\(submitInFlightRef\)[\s\S]*setSubmitting\(false\)/)
  }

  assert.match(newReturn, /const RETURN_CREATE_TIMEOUT_MS = 15000/)
  assert.match(newReturn, /function loadSalesTransport\(\): Promise<SalesTransportModule>[\s\S]*import\('\.\.\/\.\.\/api\/salesTransport\.ts'\)/)
  assert.match(newReturn, /function loadReturnsTransport\(\): Promise<ReturnsTransportModule>[\s\S]*import\('\.\.\/\.\.\/api\/returnsTransport\.ts'\)/)
  assert.match(newReturn, /async function createReturnRequest\(payload: ReturnCreatePayload\): Promise<unknown>[\s\S]*createReturn\(payload\)/)
  // SCAN1 F2: the create is a write, so its timer is withWriteTimeout (the
  // outcome is unknown, not "try again"); same label and budget as before.
  assert.match(newReturn, /withWriteTimeout\(\s*\(\) => createReturnRequest\(\{[\s\S]*\}\),\s*'Create return',\s*RETURN_CREATE_TIMEOUT_MS,\s*\(key: string\) => T\(key, ''\),\s*\)/)
  assert.doesNotMatch(newReturn, /getReturnApi|window\.api|api\.createReturn/)
  assert.match(editReturn, /const RETURN_UPDATE_TIMEOUT_MS = 15000/)
  assert.match(editReturn, /function loadReturnsTransport\(\): Promise<ReturnsTransportModule>[\s\S]*import\('\.\.\/\.\.\/api\/returnsTransport\.ts'\)/)
  assert.match(editReturn, /async function prepareReturnRequest\(id: number \| string, payload: ReturnUpdatePayload\): Promise<PreparedReturnUpdateRequest>[\s\S]*prepareReturnUpdateRequest\(id, payload\)/)
  assert.match(editReturn, /async function updateReturnRequest\(id: number \| string, payload: PreparedReturnUpdateRequest\): Promise<unknown>[\s\S]*submitReturnUpdateRequest\(id, payload\)/)
  assert.match(editReturn, /const payload: ReturnUpdatePayload = \{[\s\S]*const prepared = activePendingRequest\?\.body \|\| freezeDirectMutationBody\(await prepareReturnRequest\(ret\.id,[\s\S]*savePendingDirectMutation\('return-edit'[\s\S]*withLoaderTimeout\(\s*\(\) => updateReturnRequest\(ret\.id, prepared\),\s*'Update return',\s*RETURN_UPDATE_TIMEOUT_MS,\s*\)/)
  assert.doesNotMatch(editReturn, /getReturnApi|window\.api|api\.updateReturn/)
  assert.match(supplierReturn, /const SUPPLIER_RETURN_CREATE_TIMEOUT_MS = 15000/)
  assert.match(supplierReturn, /function loadReturnsTransport\(\): Promise<ReturnsTransportModule>[\s\S]*import\('\.\.\/\.\.\/api\/returnsTransport\.ts'\)/)
  assert.match(supplierReturn, /async function createSupplierReturnRequest\(payload: SupplierReturnPayload\): Promise<unknown>[\s\S]*createSupplierReturn\(payload\)/)
  assert.match(supplierReturn, /withWriteTimeout\(\s*\(\) => createSupplierReturnRequest\(\{[\s\S]*\}\),\s*'Create supplier return',\s*SUPPLIER_RETURN_CREATE_TIMEOUT_MS,\s*\(key: string\) => tr\(key, ''\),\s*\)/)
  assert.doesNotMatch(supplierReturn, /getSupplierReturnApi|window\.api|api\.createSupplierReturn/)

  assert.match(newReturn, /const searchInFlightRef = useRef\(false\)/)
  assert.match(newReturn, /if \(!beginSingleAction\(searchInFlightRef\)\) return/)
  assert.match(newReturn, /finally \{[\s\S]*finishSingleAction\(searchInFlightRef\)[\s\S]*setSearching\(false\)/)
  assert.match(returns, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(returns, /const RETURNS_HISTORY_RESTORE_TIMEOUT_MS = 15000/)
  assert.match(returns, /getReturn as fetchReturnDetail[\s\S]*getReturns as fetchReturns[\s\S]*from '\.\.\/\.\.\/api\/returnsReadTransport\.ts'/)
  assert.match(returns, /function loadReturnsWriteTransport\(\): Promise<ReturnsWriteTransportModule>[\s\S]*import\('\.\.\/\.\.\/api\/returnsTransport\.ts'\)/)
  assert.match(returns, /const historyRestoreInFlightRef = useRef\(false\)/)
  assert.match(returns, /if \(!beginSingleAction\(historyRestoreInFlightRef\)\) return/)
  assert.match(returns, /const submitReturnHistoryRequest = useCallback\(async \(returnId:[\s\S]*withLoaderTimeout\(\s*\(\) => updateReturnRequest\(returnId, body\),\s*'Restore return snapshot',\s*RETURNS_HISTORY_RESTORE_TIMEOUT_MS,\s*\)/)
  assert.match(returns, /const restoreReturnSnapshot = useCallback[\s\S]*const current = await fetchReturnDetail\(snapshot\.id\)[\s\S]*expected_updated_at: currentUpdatedAt,[\s\S]*savePendingHistoryRequest\(snapshot\.id as number \| string, body, historyContext\)[\s\S]*await submitReturnHistoryRequest\(snapshot\.id as number \| string, body\)/)
  assert.match(returns, /const retryPendingReturnHistoryRequest[\s\S]*actionHistory\[history\.direction\]\(history\.entryId\)/)
  assert.match(returns, /finally \{[\s\S]*finishSingleAction\(historyRestoreInFlightRef\)/)
  assert.doesNotMatch(returns, /getReturnApi|window\.api|api\.(?:getReturn|updateReturn)/)

  assert.match(methods, /export async function createReturn\(d\) \{[\s\S]*loadReturnsTransport\(\)/)
  assert.match(methods, /export async function createSupplierReturn\(d\) \{[\s\S]*loadReturnsTransport\(\)/)
  assert.match(returnsTransport, /ensureClientRequestId\(\{ \.\.\.getDevicePayload\(\), \.\.\.\(payload \|\| \{\}\) \}, 'return'\)/)
  assert.match(returnsTransport, /ensureClientRequestId\(\{ \.\.\.getDevicePayload\(\), \.\.\.\(payload \|\| \{\}\) \}, 'supplier_return'\)/)
  assert.match(returnsRoute, /function normalizeClientRequestId\(value: unknown\)/)
  // 6.0.926: the supplier return's request-id lookup left the route for lib/supplierReturnReceipt.ts and is scoped to the actor.
  // The bare lookup (any user's id, body ignored) is gone from the route; the indexed occupied-id lookup keeps its partial-index predicate beside the receipt.
  const legacyReturnDedupeQuery = /SELECT id, return_number FROM returns WHERE client_request_id = \? AND client_request_id <> '' LIMIT 1/g
  assert.equal((returnsRoute.match(legacyReturnDedupeQuery) || []).length, 0, 'no bare cross-user supplier request lookup is left in the route')
  const supplierReceipt = readRepo('cloudflare/src/lib/supplierReturnReceipt.ts')
  assert.equal((supplierReceipt.match(/LEFT JOIN returns o ON o\.client_request_id=\? AND o\.client_request_id<>'' LIMIT 1/g) || []).length, 1, 'supplier returns retain the indexed legacy request lookup')
  assert.match(supplierReceipt, /LEFT JOIN return_create_receipts r ON r\.actor_id=\? AND r\.request_id=\?/, 'the supplier lookup is scoped to the actor')
  assert.match(returnsRoute, /readSupplierReturnReceipt\(db, receipt\.actorId, receipt\.requestId, receipt\.digest\)/, 'the supplier route reads through the actor-scoped receipt')
  assert.match(returnsRoute, /const readReceipt = async \(\) => \{[\s\S]*SELECT r\.return_id,r\.sale_id,r\.request_digest,r\.response_json,o\.id AS occupied_id[\s\S]*LEFT JOIN return_create_receipts r ON r\.actor_id=\? AND r\.request_id=\?/)
  assert.match(returnsRoute, /\[authenticatedActorId, clientRequestId, clientRequestId\]/, 'the combined lookup retains authenticated actor scope')
  assert.match(returnsRoute, /if \(priorReceipt\) \{[\s\S]*priorReceipt\.request_digest !== requestDigest[\s\S]*idempotency_conflict[\s\S]*JSON\.parse\(priorReceipt\.response_json\)/)
  assert.match(returnsRoute, /LEFT JOIN returns o ON o\.client_request_id=\? AND o\.client_request_id<>'' LIMIT 1/)
  assert.match(returnsRoute, /occupiedRequestId = row\?\.occupied_id \?\? null/)
  assert.match(returnsRoute, /if \(occupiedRequestId != null\) \{[\s\S]*client_request_id is already owned by another return\.[\s\S]*idempotency_conflict/)
})

await runTest('file picker and library upload/delete flows keep synchronous action guards', () => {
  const picker = readFrontend('src/components/files/FilePickerModal.tsx')
  const filesPage = readFrontend('src/components/files/FilesPage.tsx')
  const fileTransport = readFrontend('src/api/fileTransport.ts')

  for (const source of [picker, filesPage]) {
    assert.match(source, /const uploadInFlightRef = useRef\(false\)/)
    assert.match(source, /const deleteInFlightRef = useRef\(false\)/)
    assert.match(source, /if \(uploadInFlightRef\.current\) return/)
    assert.match(source, /uploadInFlightRef\.current = true[\s\S]*setUploading\(true\)/)
    assert.match(source, /finally \{[\s\S]*uploadInFlightRef\.current = false[\s\S]*setUploading\(false\)/)
    assert.match(source, /finally \{[\s\S]*deleteInFlightRef\.current = false[\s\S]*setDeletingAssetId\(null\)/)
    assert.match(source, /disabled=\{uploading \|\| deletingAssetId != null\}/)
  }

  // Picker keeps a plain yes/no gate (the shared ConfirmDialog through
  // useConfirmDialog since FX-ui -- never window.confirm); FilesPage.tsx replaced it
  // with a real "type CONFIRM DELETE" modal (with an unlock checkbox for
  // locked/in-use files) -- these diverged on purpose, so each gets its
  // own assertion instead of sharing the loop above.
  assert.match(picker, /deleteInFlightRef\.current = true[\s\S]*await askToConfirm\(/)
  assert.doesNotMatch(picker, /window\.confirm\(/)
  assert.match(filesPage, /deleteConfirmText\.trim\(\)\.toUpperCase\(\) !== 'CONFIRM DELETE'\) return[\s\S]*const locked = !asset\.canDelete[\s\S]*if \(locked && !deleteUnlockChecked\) return[\s\S]*deleteInFlightRef\.current = true/)

  assert.doesNotMatch(filesPage, /FILES_ASSET_UPLOAD_TIMEOUT_MS|'Upload file asset'/, 'the upload timeout lives in the transport, which aborts the request; a wrapper timer would only reject and let a retry duplicate')
  assert.match(filesPage, /const FILES_ASSET_DELETE_TIMEOUT_MS = 12000/)
  assert.match(filesPage, /const controller = new AbortController\(\)\s*uploadAbortRef\.current = controller\s*try \{[\s\S]*await filesApi\.uploadFileAsset\(\{\s*file,\s*userId: user\?\.id,\s*userName: user\?\.name,\s*compressOptions: LIBRARY_IMAGE_COMPRESS_OPTIONS,\s*signal: controller\.signal,\s*\}\)/)
  assert.match(filesPage, /finally \{\s*if \(uploadAbortRef\.current === controller\) uploadAbortRef\.current = null\s*uploadInFlightRef\.current = false/)
  assert.match(filesPage, /invalidateTrackedRequest\(responseLoadRequestRef\)\s*uploadAbortRef\.current\?\.abort\(\)/)
  assert.match(filesPage, /withLoaderTimeout\(\s*\(\) => filesApi\.deleteFileAsset\(asset\.id, \{\s*expectedUpdatedAt: asset\.updated_at \|\| undefined,\s*force: locked && deleteUnlockChecked,\s*confirmText: deleteConfirmText\.trim\(\),\s*\}\),\s*'Delete file asset',\s*FILES_ASSET_DELETE_TIMEOUT_MS,\s*\)/)
  assert.match(filesPage, /withLoaderTimeout\(\s*\(\) => filesApi\.deleteFileAsset\(asset\.id, \{ expectedUpdatedAt: asset\.updated_at \|\| undefined \}\),\s*'Delete selected file asset',\s*FILES_ASSET_DELETE_TIMEOUT_MS,\s*\)/)
  assert.match(filesPage, /Download className="mr-1\.5 inline h-3\.5 w-3\.5"/)
  assert.doesNotMatch(filesPage, /<Save className=/)

  assert.doesNotMatch(picker, /FILE_PICKER_UPLOAD_TIMEOUT_MS|'Upload picker file asset'/, 'the upload timeout lives in the transport, which aborts the request')
  assert.match(picker, /const FILE_PICKER_DELETE_TIMEOUT_MS = 12000/)
  assert.match(picker, /deleteFileAsset as deletePickerFileAsset[\s\S]*getFiles as fetchPickerFiles[\s\S]*uploadFileAsset as uploadPickerFileAsset[\s\S]*from '\.\.\/\.\.\/api\/fileTransport\.ts'/)
  assert.match(picker, /const controller = new AbortController\(\)\s*uploadAbortRef\.current = controller\s*try \{[\s\S]*await uploadFileAssetRequest\(\{ file, userId: user\?\.id, userName: user\?\.name, signal: controller\.signal \}\)/)
  assert.match(picker, /useEffect\(\(\) => \{\s*if \(!open\) uploadAbortRef\.current\?\.abort\(\)\s*\}, \[open\]\)/)
  assert.match(picker, /invalidateTrackedRequest\(loadRequestRef\)\s*uploadAbortRef\.current\?\.abort\(\)/)
  assert.match(picker, /finally \{\s*if \(uploadAbortRef\.current === controller\) uploadAbortRef\.current = null\s*uploadInFlightRef\.current = false/)
  assert.match(picker, /withLoaderTimeout\(\s*\(\) => deleteFileAssetRequest\(assetId, \{ expectedUpdatedAt: asset\.updated_at \|\| undefined \}\),\s*'Delete picker file asset',\s*FILE_PICKER_DELETE_TIMEOUT_MS,\s*\)/)
  assert.doesNotMatch(picker, /getFilePickerApi|window\.api|api\.(?:getFiles|uploadFileAsset|deleteFileAsset)/)

  assert.match(fileTransport, /export async function uploadFileAsset\(payload: FileUploadPayload = \{\}\): Promise<unknown> \{[\s\S]*requireLiveServerWrite\('files:upload'/)
  assert.match(fileTransport, /return route\([\s\S]*'files:delete'[\s\S]*apiFetch\('DELETE', `\/api\/files\/\$\{encodeURIComponent\(String\(id\)\)\}`/)
})

await runTest('product form image upload and save keep synchronous guards', () => {
  const source = readFrontend('src/components/products/forms/ProductForm.tsx')

  assert.match(source, /const imageUploadInFlightRef = useRef\(false\)/)
  assert.match(source, /const saveInFlightRef = useRef\(false\)/)
  // Waiting on the OS picker has its own flag: it stops a second picker opening but is not the upload lock.
  assert.match(source, /const imagePickerWaitingRef = useRef\(false\)/)
  assert.match(source, /if \(!canManageImages \|\| imageUploading \|\| imageUploadInFlightRef\.current \|\| imagePickerWaitingRef\.current\) return/)
  assert.doesNotMatch(source, /(?:disabled|closeDisabled)=\{[^}\n]*imagePickerWaitingRef/, 'no control is disabled by the picker wait')
  assert.doesNotMatch(source, /if \(saving \|\| saveInFlightRef\.current[^)\n]*imagePickerWaitingRef/, 'and saveForm does not wait for it')
  assert.match(source, /imageUploadInFlightRef\.current = true/)
  assert.match(source, /finally \{[\s\S]*imageUploadInFlightRef\.current = false[\s\S]*setImageUploading\(false\)/)
  // State and the synchronous ref both block save while photos are being posted; the ref closes the same-tick gap.
  assert.match(source, /if \(saving \|\| saveInFlightRef\.current \|\| imageUploading \|\| imageUploadInFlightRef\.current\) return/)
  // Payload construction now passes through the independent cost-edit gate.
  // Keep requiring the synchronous lock before construction, and require the
  // sanitizer rather than accepting any arbitrary replacement expression.
  assert.match(source, /saveInFlightRef\.current = true[\s\S]*const payload: ProductSavePayload = omitUnauthorizedCatalogCosts<ProductSavePayload>\(\{/)
  assert.match(source, /image_path: canonicalizePersistedMediaPath\(savableImageList\[0\]\),\s*\}, user\)/)
  assert.match(source, /finally \{[\s\S]*saveInFlightRef\.current = false[\s\S]*setSaving\(false\)/)
  assert.match(source, /const PRODUCT_FORM_IMAGE_UPLOAD_TIMEOUT_MS = 30000/)
  assert.match(source, /withLoaderTimeout\(\s*async \(\) => \(await loadProductImageUploadTransportModule\(\)\)\.uploadProductImage\(\{[\s\S]*productId: currentProductId \|\| undefined,[\s\S]*file,[\s\S]*fileName: file\.name \|\| 'product\.jpg',[\s\S]*\}\)[\s\S]*'Upload product form image',\s*PRODUCT_FORM_IMAGE_UPLOAD_TIMEOUT_MS,\s*\)/)
})

await runTest('catalog portal media upload keeps a per-target synchronous guard', () => {
  const source = readFrontend('src/components/catalog/CatalogPage.tsx')

  assert.match(source, /import \{ beginKeyedAction, beginSingleAction, finishKeyedAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(source, /const mediaUploadInFlightTargetsRef = useRef\(new Set<string>\(\)\)/)
  assert.doesNotMatch(source, /CATALOG_PORTAL_MEDIA_UPLOAD_TIMEOUT_MS|'Upload portal media'/, 'the upload timeout lives in the transport, which aborts the request')
  assert.match(source, /async function uploadPortalMedia\(target: unknown, accept = 'image\/\*', lateFile\?: File\): Promise<string> \{[\s\S]*if \(!beginKeyedAction\(mediaUploadInFlightTargetsRef, targetKey\)\) \{\s*if \(lateFile\) lateMediaFilesRef\.current\.set\(targetKey, lateFile\)\s*return ''\s*\}/)
  assert.match(source, /beginKeyedAction\(mediaUploadInFlightTargetsRef, targetKey\)[\s\S]*await pickFiles\(\{ accept,/)
  assert.match(source, /await getCatalogApi\(\)\.uploadFileAsset\(\{[\s\S]*signal: controller\.signal,[\s\S]*onProgress: \(\{ percent \}[\s\S]*\) => updateMediaUploadState\(targetKey, \{ type: 'progress', progress: percent \}\),\s*\}\)/)
  assert.match(source, /finally \{[\s\S]*finishKeyedAction\(mediaUploadInFlightTargetsRef, targetKey\)[\s\S]*mediaUploadControllersRef\.current\.delete\(targetKey\)/)
  assert.match(source, /function cancelPortalMediaUpload\(target: unknown\) \{[\s\S]*controller\?\.abort\?\.\(\)/)
})

await runTest('catalog portal submission writes use guarded bounded actions', () => {
  const source = readFrontend('src/components/catalog/CatalogPage.tsx')

  assert.match(source, /import \{ beginKeyedAction, beginSingleAction, finishKeyedAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(source, /const CATALOG_PORTAL_SUBMISSION_TIMEOUT_MS = 12000/)
  assert.match(source, /const submissionSavingRef = useRef\(false\)/)
  assert.match(source, /if \(!beginSingleAction\(submissionSavingRef, \{ blocked: submissionSaving \}\)\) return/)
  assert.match(source, /withLoaderTimeout\(\s*\(\) => getCatalogApi\(\)\.createPortalSubmission\(\{[\s\S]*membershipNumber: membershipNumberValue,[\s\S]*screenshots: submissionDraft\.screenshots,[\s\S]*\}\),\s*'Create portal submission',\s*CATALOG_PORTAL_SUBMISSION_TIMEOUT_MS,\s*\)/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(submissionSavingRef\)[\s\S]*setSubmissionSaving\(false\)/)
  // Portal-submission *review* (approve/reject) is not on this page -- it
  // moved to LoyaltyPointsPage.tsx (see the next test below) where staff
  // manage loyalty/membership submissions. reviewSavingRef/
  // CATALOG_PORTAL_REVIEW_TIMEOUT_MS never lived here after that move.
  assert.doesNotMatch(source, /reviewSavingRef|CATALOG_PORTAL_REVIEW_TIMEOUT_MS|reviewPortalSubmission/, 'Catalog page should not reintroduce portal-submission review actions that moved to LoyaltyPointsPage')
})

await runTest('loyalty portal submission review uses a guarded bounded action', () => {
  const source = readFrontend('src/components/loyalty-points/LoyaltyPointsPage.tsx')

  assert.match(source, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(source, /const \[reviewSavingId, setReviewSavingId\] = useState<string \| number \| null>\(null\)/)
  assert.match(source, /const reviewSavingRef = useRef\(false\)/)
  assert.match(source, /if \(!beginSingleAction\(reviewSavingRef, \{ blocked: reviewSavingId != null, value: item\.id \}\)\) return/)
  assert.match(source, /withLoaderTimeout\(\s*\(\) => submitPortalReview\(item\.id, \{[\s\S]*status,[\s\S]*reward_points: Number\(item\.reward_points \|\| 0\),[\s\S]*\}\),\s*'Review portal submission',\s*LOYALTY_MEMBERSHIP_LOOKUP_TIMEOUT_MS,\s*\)/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(reviewSavingRef\)[\s\S]*setReviewSavingId\(null\)/)
})

await runTest('profile saves and avatar upload keep same-tick guards', () => {
  const source = readFrontend('src/components/users/UserProfileModal.tsx')

  assert.match(source, /const saveProfileInFlightRef = useRef\(false\)/)
  assert.match(source, /const savePasswordInFlightRef = useRef\(false\)/)
  assert.match(source, /const avatarUploadInFlightRef = useRef\(false\)/)
  assert.match(source, /if \(savingProfile \|\| saveProfileInFlightRef\.current\) return/)
  assert.match(source, /saveProfileInFlightRef\.current = true[\s\S]*setSavingProfile\(true\)/)
  assert.match(source, /finally \{[\s\S]*saveProfileInFlightRef\.current = false[\s\S]*setSavingProfile\(false\)/)
  assert.match(source, /if \(savingPassword \|\| savePasswordInFlightRef\.current\) return/)
  assert.match(source, /savePasswordInFlightRef\.current = true[\s\S]*setSavingPassword\(true\)/)
  assert.match(source, /finally \{[\s\S]*savePasswordInFlightRef\.current = false[\s\S]*setSavingPassword\(false\)/)
  assert.match(source, /if \(uploadingAvatar \|\| avatarUploadInFlightRef\.current\) return/)
  assert.match(source, /avatarUploadInFlightRef\.current = true[\s\S]*setUploadingAvatar\(true\)/)
  assert.match(source, /finally \{[\s\S]*avatarUploadInFlightRef\.current = false[\s\S]*setUploadingAvatar\(false\)/)
})

await runTest('settings save and app favicon upload keep synchronous guards', () => {
  const source = readFrontend('src/components/utils-settings/Settings.tsx')
  const settingsTransport = readFrontend('src/api/settingsTransport.ts')

  assert.match(source, /import \{ beginKeyedAction, beginSingleAction, finishKeyedAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(source, /const \[savingSettings, setSavingSettings\] = useState\(false\)/)
  assert.match(source, /const settingsSaveInFlightRef = useRef\(false\)/)
  assert.match(source, /const uploadInFlightKeysRef = useRef<Set<string>>\(new Set\(\)\)/)
  assert.doesNotMatch(source, /SETTINGS_IMAGE_UPLOAD_TIMEOUT_MS|'Upload settings image'/, 'the upload timeout lives in the transport, which aborts the request')
  assert.match(source, /if \(!beginKeyedAction\(uploadInFlightKeysRef, key\)\) \{\s*if \(lateFile\) lateUploadFilesRef\.current\.set\(key, lateFile\)\s*return\s*\}/)
  assert.match(source, /beginKeyedAction\(uploadInFlightKeysRef, key\)[\s\S]*await pickFiles\(\{ accept: 'image\/\*'/)
  assert.match(source, /await getSettingsApi\(\)\.uploadFileAsset\?\.\(\{[\s\S]*signal: controller\.signal,[\s\S]*onProgress: \(\{ percent \}\) => updateUploadState\(key, \{ type: 'progress', progress: percent \}\),\s*\}\)/)
  assert.match(source, /finally \{[\s\S]*finishKeyedAction\(uploadInFlightKeysRef, key\)[\s\S]*uploadControllersRef\.current\.delete\(key\)/)
  assert.match(source, /if \(!beginSingleAction\(settingsSaveInFlightRef, \{ blocked: savingSettings \}\)\) return/)
  assert.match(source, /beginSingleAction\(settingsSaveInFlightRef, \{ blocked: savingSettings \}\)[\s\S]*setSavingSettings\(true\)/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(settingsSaveInFlightRef\)[\s\S]*setSavingSettings\(false\)/)
  assert.match(source, /disabled=\{savingSettings \|\| uploadingImage\}/)
  assert.match(settingsTransport, /let settingsSaveQueue: Promise<unknown> = Promise\.resolve\(\)/)
  assert.match(settingsTransport, /const queuedSave = settingsSaveQueue\.catch\(\(\) => \{\}\)\.then\(\(\) => saveSettingsOnce\(updates, options\)\)/)
})

await runTest('reset data and factory reset use guarded bounded actions', () => {
  const source = readFrontend('src/components/utils-settings/ResetData.tsx')

  assert.match(source, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(source, /import \{ withLoaderTimeout \} from '\.\.\/\.\.\/utils\/loaders\.ts'/)
  // Both raised from 60s/90s to a shared 10-minute ceiling (see
  // ResetData.tsx's own comment) so this outer client-side timeout isn't
  // shorter than what systemRuntime.ts's resetData()/factoryReset() calls
  // now allow the underlying request itself (LONG_SYSTEM_ACTION_TIMEOUT_MS).
  assert.match(source, /const RESET_DATA_TIMEOUT_MS = 10 \* 60 \* 1000/)
  assert.match(source, /const FACTORY_RESET_TIMEOUT_MS = 10 \* 60 \* 1000/)
  assert.match(source, /const resetInFlightRef = useRef\(false\)/)
  assert.match(source, /const factoryResetInFlightRef = useRef\(false\)/)
  assert.match(source, /if \(!beginSingleAction\(resetInFlightRef, \{ blocked: working \}\)\) return/)
  assert.match(source, /if \(!beginSingleAction\(factoryResetInFlightRef, \{ blocked: working \}\)\) return/)
  // resetData's call now also passes the mode='products'-only
  // includeMovements/includeSales toggles as a second argument (see this
  // file's own comment on ProductsResetToggles) -- regex widened to
  // `resetData\?\.\(mode[\s\S]*?\)` (anything up to the matching close
  // paren) instead of the old exact `resetData\?\.\(mode\)`, same
  // "regex updated to accept the extended guard condition" precedent as
  // Part 241's ProductForm.tsx save-guard change.
  assert.match(source, /withLoaderTimeout\(\s*\(\) => [\s\S]*resetData\?\.\(mode[\s\S]*?\)[\s\S]*'Reset business data',\s*RESET_DATA_TIMEOUT_MS,\s*\)/)
  assert.match(source, /withLoaderTimeout\(\s*\(\) => [\s\S]*factoryReset\?\.\(confirmation\)[\s\S]*'Factory reset',\s*FACTORY_RESET_TIMEOUT_MS,\s*\)/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(resetInFlightRef\)[\s\S]*setWorking\(false\)/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(factoryResetInFlightRef\)[\s\S]*setWorking\(false\)/)
})

await runTest('retained-sales and connection actions use guarded bounded actions', () => {
  const source = readFrontend('src/components/server/ServerPage.tsx')
  const notice = readFrontend('src/components/server/LegacyQueueNotice.tsx')

  for (const text of [source, notice]) assert.match(text, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(notice, /const ACTION_TIMEOUT_MS = 12000/)
  assert.match(source, /const SERVER_SYNC_TEST_TIMEOUT_MS = 12000/)
  assert.match(notice, /const actionRef = useRef\(false\)/)
  assert.match(source, /const testSyncInFlightRef = useRef\(false\)/)
  assert.match(notice, /if \(!beginSingleAction\(actionRef, \{ blocked: busy \}\)\) return/)
  assert.match(notice, /withLoaderTimeout\(\(\) => queueApi\(\)\.retryPendingSyncNow!\(reviewToken\), 'Upload retained sales', ACTION_TIMEOUT_MS\)/)
  assert.match(notice, /withLoaderTimeout\(\(\) => queueApi\(\)\.discardPendingSyncQueue!\('Reviewed pending sales were exported and cleared\.', reviewToken\), 'Clear retained sales', ACTION_TIMEOUT_MS\)/)
  for (const handler of ['handleUpload', 'handleClear']) {
    assert.match(notice, new RegExp(`const ${handler} = async \\(\\) => \\{\\s*if \\(!\\(await askToConfirm\\(\\{[\\s\\S]*?\\}\\)\\)\\) return\\s*await run\\(`), `${handler} asks before it acts`)
  }
  for (const text of [source, notice]) assert.doesNotMatch(text, /window\.confirm\(/)
  assert.match(notice, /finally \{\s*finishSingleAction\(actionRef\)\s*setBusy\(false\)/)
  assert.match(source, /if \(!beginSingleAction\(testSyncInFlightRef, \{ blocked: testing \}\)\) return/)
  assert.match(source, /withLoaderTimeout\(\s*\(\) => (?:window\.api|getServerApi\(\))\.testSyncServer\(url\),\s*'Test sync server',\s*SERVER_SYNC_TEST_TIMEOUT_MS,\s*\)/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(testSyncInFlightRef\)[\s\S]*setTesting\(false\)/)
})

await runTest('audit log retention cleanup is automatic, not a guarded manual action', () => {
  // The manual "Clear 30d" button (and its guarded bounded action) was
  // removed from this route during the UI/UX cleanup pass in favor of an
  // automatic server-side sweep -- see AuditLog.tsx's code comment near the
  // Settings retention field, and cloudflare/src/lib/audit.ts's
  // maybeRunScheduledAuditLogRetention(), invoked from the Worker's
  // scheduled() handler on the cron in wrangler.toml. This route no longer
  // needs its own single-action guard, timeout constant, or in-flight ref
  // for that action, so the assertions this replaced (which required all of
  // that machinery) no longer apply.
  const source = readFrontend('src/components/utils-settings/AuditLog.tsx')

  assert.doesNotMatch(source, /deleteAuditLogsRetention/, 'Audit Log route should not reintroduce the removed manual retention-clear action')
  assert.doesNotMatch(source, /AUDIT_LOG_RETENTION_DELETE_TIMEOUT_MS|clearingOldLogs|clearOldLogsInFlightRef/, 'Audit Log route should not retain dead state/refs for the removed manual retention-clear action')
})

await runTest('secondary import modals use the shared single-action guard', () => {
  const sources = [
    ['contact', readFrontend('src/components/contacts/ContactImportModal.tsx')],
    ['inventory', readFrontend('src/components/inventory/InventoryImportModal.tsx')],
    ['sales', readFrontend('src/components/sales/SalesImportModal.tsx')],
  ]

  for (const [label, source] of sources) {
    assert.match(source, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
    assert.match(source, /const .*inFlightRef = useRef\(false\)|const importInFlightRef = useRef\(false\)/)
    assert.match(source, /if \(!beginSingleAction\((?:inFlightRef|importInFlightRef)\)\) return/)
    assert.match(source, /finally \{[\s\S]*finishSingleAction\((?:inFlightRef|importInFlightRef)\)/)
    assert.match(source, /withLoaderTimeout\(\s*\(\) => (?:window\.api|getImportApi\(\)|api)\.createImportJob\(/, `${label} import job creation should be bounded`)
    assert.match(source, /withLoaderTimeout\(\s*\(\) => (?:window\.api|getImportApi\(\)|api)\.uploadImportJobCsv\(/, `${label} import CSV upload should be bounded`)
    assert.match(source, /withLoaderTimeout\(\s*\(\) => (?:window\.api|getImportApi\(\)|api)\.startImportJob\((?:job\.id|jobId)/, `${label} import job start should be bounded`)
  }
})

await runTest('OTP confirm and disable use the shared single-action guard', () => {
  const source = readFrontend('src/components/utils-settings/OtpModal.tsx')

  assert.match(source, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(source, /const actionInFlightRef = useRef\(false\)/)
  assert.match(source, /const handleConfirm = useCallback\(async \(\) => \{[\s\S]*if \(!beginSingleAction\(actionInFlightRef\)\) return/)
  assert.match(source, /const handleDisable = useCallback\(async \(\) => \{[\s\S]*if \(!beginSingleAction\(actionInFlightRef\)\) return/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(actionInFlightRef\)[\s\S]*setLoading\(false\)/)
  assert.match(source, /const handleClose = useCallback\(\(\) => \{[\s\S]*if \(actionInFlightRef\.current\) return/)
})

await runTest('loyalty point rule save uses the shared single-action guard', () => {
  const source = readFrontend('src/components/loyalty-points/LoyaltyPointsPage.tsx')

  assert.match(source, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(source, /const saveInFlightRef = useRef\(false\)/)
  assert.match(source, /async function handleSave\(\) \{[\s\S]*if \(!beginSingleAction\(saveInFlightRef\)\) return/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(saveInFlightRef\)[\s\S]*setSaving\(false\)/)
})

await runTest('customer undo/redo replays flag themselves as restores, the manual form does not', () => {
  const source = readFrontend('src/components/contacts/CustomersTab.tsx')

  // Membership numbers gap-fill (cloudflare/src/lib/membershipNumber.ts), so a
  // hard-deleted customer's number is handed to the next signup. An undo that
  // replays that exact number therefore has to tell the server it is a restore,
  // or the server 400s on a collision the user has no field to fix. A manual Add
  // Customer submit must NOT carry the flag: there the same collision is a real
  // typo/duplicate signal staff need to see.
  assert.match(source, /const buildCustomerPayload = useCallback\([\s\S]*?isUndoRestore: true,[\s\S]*?\}\), \[/, 'the undo/redo replay payload must mark itself as a restore')

  const manualSave = source.slice(source.indexOf('const handleSave = async'), source.indexOf('const handleDelete'))
  assert.ok(manualSave.length > 0, 'handleSave should still be findable')
  assert.doesNotMatch(manualSave, /isUndoRestore/, 'the manual Add/Edit Customer submit must never claim to be a restore')

  // Every restore-shaped call site, and only those: buildCustomerPayload plus
  // the bulk-delete undo payload built inline.
  assert.equal((source.match(/isUndoRestore: true/g) || []).length, 2, 'exactly the two replay payloads (buildCustomerPayload and the bulk-restore literal) set the flag')
  assert.match(source, /Restore deleted customers'\)/, 'the bulk-restore call site must still exist')
})

await runTest('delivery contact undo/redo replays flag themselves as restores, the manual form does not', () => {
  const source = readFrontend('src/components/contacts/DeliveryTab.tsx')

  // Without the flag the Worker answers a second same-name, no-phone restore with the first one (repeated-save rule),
  // so undoing a bulk delete of two such drivers would bring back only one.
  assert.match(source, /const buildDeliveryPayload = useCallback\([\s\S]*?isUndoRestore: true,[\s\S]*?\}\), \[/, 'the undo/redo replay payload must mark itself as a restore')

  const manualSave = source.slice(source.indexOf('const handleSave = async'), source.indexOf('const handleDelete'))
  assert.ok(manualSave.length > 0, 'handleSave should still be findable')
  assert.doesNotMatch(manualSave, /isUndoRestore/, 'the manual Add/Edit driver submit must never claim to be a restore')

  assert.equal((source.match(/isUndoRestore: true/g) || []).length, 2, 'buildDeliveryPayload and the bulk-restore literal set the flag')
  assert.match(source, /isUndoRestore: true,\s*\}\), 'Restore deleted delivery contacts'\)/, 'the bulk restore itself is flagged')
})

await runTest('till driver quick-add never lists the same driver twice', () => {
  // A repeated Save is answered with the first driver's id, so the till must not append that id a second time.
  const source = readFrontend('src/components/pos/POS.tsx')
  assert.match(source, /setDeliveryContacts\(prev => prev\.some\(contact => String\(contact\.id\) === String\(created\.id\)\) \? prev : \[\.\.\.prev, created\]\)/)
})

await runTest('contact tabs use same-tick guards and bounded mutations', () => {
  const targets = [
    {
      label: 'customers',
      source: readFrontend('src/components/contacts/CustomersTab.tsx'),
      constant: 'CUSTOMER_MUTATION_TIMEOUT_MS',
      create: 'createCustomer',
      update: 'updateCustomer',
      remove: 'deleteCustomer',
    },
    {
      label: 'suppliers',
      source: readFrontend('src/components/contacts/SuppliersTab.tsx'),
      constant: 'SUPPLIER_MUTATION_TIMEOUT_MS',
      create: 'createSupplier',
      update: 'updateSupplier',
      remove: 'deleteSupplier',
    },
    {
      label: 'delivery contacts',
      source: readFrontend('src/components/contacts/DeliveryTab.tsx'),
      constant: 'DELIVERY_CONTACT_MUTATION_TIMEOUT_MS',
      create: 'createDeliveryContact',
      update: 'updateDeliveryContact',
      remove: 'deleteDeliveryContact',
    },
  ]

  for (const target of targets) {
    assert.match(target.source, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/, `${target.label} should import shared action guards`)
    assert.match(target.source, new RegExp(`const ${target.constant} = 12000`), `${target.label} should define a mutation timeout`)
    assert.match(target.source, /const saveInFlightRef = useRef\(false\)/, `${target.label} should guard save`)
    assert.match(target.source, /const deleteInFlightRef = useRef\(false\)/, `${target.label} should guard delete`)
    assert.match(target.source, /const bulkDeleteInFlightRef = useRef\(false\)/, `${target.label} should guard bulk delete`)
    assert.match(target.source, /if \(!beginSingleAction\(saveInFlightRef\)\) return/, `${target.label} save should block same-tick repeats`)
    assert.match(target.source, /if \(!beginSingleAction\(deleteInFlightRef\)\) return/, `${target.label} delete should block same-tick repeats`)
    assert.match(target.source, /beginSingleAction\(bulkDeleteInFlightRef, \{ blocked: bulkActionBusy \}\)/, `${target.label} bulk delete should block same-tick repeats`)
    assert.match(target.source, new RegExp(`withLoaderTimeout\\(loader, label, ${target.constant}\\)`), `${target.label} should route mutations through the timeout helper`)
    const apiPattern = target.label === 'customers'
      ? 'getCustomerApi\\(\\)'
      : target.label === 'delivery contacts'
        ? 'getDeliveryApi\\(\\)'
        : target.label === 'suppliers'
          ? 'getSupplierApi\\(\\)'
        : 'window\\.api'
    assert.match(target.source, new RegExp(`${apiPattern}\\.${target.create}\\(`), `${target.label} should still create through the app API`)
    assert.match(target.source, new RegExp(`${apiPattern}\\.${target.update}\\(`), `${target.label} should still update through the app API`)
    assert.match(target.source, new RegExp(`${apiPattern}\\.${target.remove}\\(`), `${target.label} should still delete through the app API`)
    assert.match(target.source, /finally \{[\s\S]*finishSingleAction\(bulkDeleteInFlightRef\)[\s\S]*setBulkActionBusy\(false\)/, `${target.label} bulk guard should clear`)
  }
})

await runTest('sales status and customer actions use shared guards and bounded mutations', () => {
  const source = readFrontend('src/components/sales/Sales.tsx')

  assert.match(source, /import \{ beginKeyedAction, beginSingleAction, finishKeyedAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(source, /const SALES_STATUS_MUTATION_TIMEOUT_MS = 45000/)
  assert.match(source, /const statusActionRef = useRef<Set<string>>\(new Set\(\)\)/)
  assert.match(source, /const bulkStatusInFlightRef = useRef\(false\)/)
  assert.match(source, /withLoaderTimeout\(\s*\(\) => getSalesApi\(\)\.submitSaleStatusRequest\(saleId, request\),\s*'Update sale status',\s*SALES_STATUS_MUTATION_TIMEOUT_MS,\s*\)/)
  assert.doesNotMatch(source, /getSalesApi\(\)\.attachSaleCustomer|handleAttachMembership|runSaleMembershipMutation/, 'the removed direct membership writer cannot bypass the receipt-backed customer action')
  assert.match(source, /if \(!beginKeyedAction\(statusActionRef, actionKey\)\) return false/)
  assert.match(source, /finishKeyedAction\(statusActionRef, actionKey\)[\s\S]*return false/)
  assert.match(source, /const isSettlementRequest = Array\.isArray\(\(extra as \{ payment_details\?: unknown \} \| null\)\?\.payment_details\)/)
  assert.match(source, /getSalesApi\(\)\.prepareSaleStatusRequest\([\s\S]*savePendingDirectStatus\(saleId, preparedRequest, historyContext\)[\s\S]*await runSaleStatusMutation\(saleId, preparedRequest\)/)
  assert.match(source, /const replaySaleStatusHistory[\s\S]*result === true[\s\S]*'statusUpdatedAt' in result[\s\S]*throw new Error/)
  assert.match(source, /const retryPendingDirectStatusRequest[\s\S]*actionHistory\[history\.direction\]\(history\.entryId\)/)
  assert.match(source, /finally \{[\s\S]*finishKeyedAction\(statusActionRef, actionKey\)/)
  assert.match(source, /const submitSaleCustomerChange = async[\s\S]*if \(!beginSingleAction\(bulkStatusInFlightRef, \{ blocked: bulkFieldSaving \|\| saleCustomerSaving \}\)\) return false/)
  assert.match(source, /savePendingBulkFieldRequest\(payload\)[\s\S]*await updateSalesBulkField\(payload\)/, 'the one-sale customer receipt is saved before its mutation')
  const bulkStart = source.indexOf('  const handleBulkStatusUpdate = async')
  const bulkEnd = source.indexOf('  const exportVisibleSales =', bulkStart)
  assert.ok(bulkStart >= 0 && bulkEnd > bulkStart, 'bulk status handler must remain identifiable')
  const bulk = source.slice(bulkStart, bulkEnd)
  assert.match(bulk, /if \(!canChangeSaleStatus\)/, 'bulk changes retain the sales.status permission gate')
  assert.match(bulk, /items: bulkStatusSelectionRef\.current/, 'one bulk request carries the selection frozen for confirmation')
  assert.match(bulk, /target_status: nextStatus/, 'bulk request retains the confirmed target status')
  assert.doesNotMatch(bulk, /skip_stock\s*:/, 'the retired skip-stock tick is never sent')
  assert.match(bulk, /nextStatus === 'cancelled' \? \{ cancel_reason:/, 'cancellation fields only accompany cancellation')
  assert.equal((bulk.match(/await updateSalesBulkStatus\(/g) || []).length, 1, 'bulk confirmation submits one grouped request')
  assert.match(bulk, /const request: BulkSaleStatusPayload = retryRequest \|\| \{[\s\S]*client_request_id: crypto.randomUUID\(\)/, 'new requests mint one key; retries retain the original frozen body')
  assert.match(bulk, /savePendingBulkRequest\(request\)[\s\S]*await updateSalesBulkStatus\(request\)/, 'persist the exact request before dispatch')
  assert.doesNotMatch(bulk, /runConcurrentTasks|runSaleStatusMutation|applySaleStatusEntries|pushAction/, 'bulk status must not fan out per-sale writes or create duplicate client-closure history')
  const salesTransport = readFrontend('src/api/salesTransport.ts')
  assert.match(salesTransport, /route\('sales:bulkStatus', \(\) => apiFetch\('POST', '\/api\/sales\/bulk-status', payload\), null, true\)/, 'bulk status uses one server-only write route without local fallback')
  assert.match(source, /if \(\(!retryRequest && !selectedSales\.length\) \|\| !beginSingleAction\(bulkStatusInFlightRef, \{ blocked: !!bulkStatusSaving \}\)\) return/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(bulkStatusInFlightRef\)[\s\S]*setBulkStatusSaving\(''\)/)
})

await runTest('canonical branch metadata edits and transfers use shared guards', () => {
  const branches = readFrontend('src/components/branches/Branches.tsx')
  const branchForm = readFrontend('src/components/branches/BranchForm.tsx')
  const transfer = readFrontend('src/components/branches/TransferModal.tsx')

  assert.match(branches, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(branches, /const BRANCH_MUTATION_TIMEOUT_MS = 12000/)
  assert.match(branches, /const saveInFlightRef = useRef\(false\)/)
  assert.match(branches, /withWriteTimeout\(loader, label, BRANCH_MUTATION_TIMEOUT_MS, \(key\) => tr\(key, ''\)\)/)
  assert.match(branches, /if \(!selected\) return/)
  assert.match(branches, /if \(!beginSingleAction\(saveInFlightRef\)\) return/)
  assert.match(branches, /await runBranchMutation\(\(\) => branchApi\.updateBranch\(selected\.id, payload\), 'Update branch'\)/)
  assert.match(branches, /finally \{[\s\S]*finishSingleAction\(saveInFlightRef\)/)
  assert.match(branches, /const canEditBranch = can\('branches', 'edit'\)/)
  assert.match(branches, /if \(!isEdit \|\| !canEditBranch\) \{/)
  assert.match(branches, /if \(!canEditBranchRecord\(currentBranch\)\) \{/)
  assert.match(branches, /canEditBranch && canEditBranchRecord\(branch\)/)
  assert.doesNotMatch(branches, /branchApi\.(createBranch|deleteBranch)\(/)
  assert.doesNotMatch(branches, /canAddBranch|handleBulkDelete|handleDelete|bulkDeleteBusy|selectedIds/)
  assert.doesNotMatch(branches, /tr\('add_branch'|title=\{tr\('delete'/)
  assert.match(branchForm, /name: base\.name/)
  assert.match(branchForm, /is_active: base\.is_active/)
  assert.match(branchForm, /id="branch-name"[\s\S]*?readOnly[\s\S]*?aria-readonly="true"/)
  assert.doesNotMatch(branchForm, /id="branch-active"/)
  assert.match(branchForm, /id="branch-default"[\s\S]*?onChange=\{\(event\) => set\('is_default'/)

  assert.match(transfer, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(transfer, /const TRANSFER_STOCK_MUTATION_TIMEOUT_MS = 45000/)
  assert.match(transfer, /const transferInFlightRef = useRef\(false\)/)
  assert.match(transfer, /if \(!beginSingleAction\(transferInFlightRef, \{ blocked: saving \}\)\) return/)
  assert.match(transfer, /function getTransferApi\(\): TransferApi/)
  assert.match(transfer, /saveTransferRun\(user\?\.id, run\)[\s\S]*executeTransferRun\(run/)
  assert.match(readFrontend('src/api/branchTransport.ts'), /apiFetch\('POST', '\/api\/branches\/transfer-bulk', body, 90_000\)/)
  assert.match(transfer, /finally \{[\s\S]*finishSingleAction\(transferInFlightRef\)[\s\S]*setSaving\(false\)/)
})

await runTest('inventory adjust, transfer, and batch actions use shared guards and bounded mutations', () => {
  const source = readFrontend('src/components/inventory/Inventory.tsx')
  const mutationLines = source
    .split('\n')
    .filter((line) => /getInventoryApi\(\)\.(adjustStock|moveStockRow|transferInventoryStock)\(/.test(line))

  // Note: the standalone single-product "Move Stock" modal (moveModal/
  // moveForm/moveSaving/moveStockInFlightRef/openMove/handleMoveStock) was
  // removed -- Add Stock's unlock-pricing path (resolveAddStockTarget on
  // the backend) now covers what it used to require a second manual step for.
  // Part 562 also excised the dormant in-page "batch session" apply path
  // (batchApplying/batchInventoryInFlightRef); per-batch editing now lives in
  // the standalone ManageBatchesModal, which carries its OWN synchronous save
  // guard (asserted in the ManageBatchesModal block below). The adjust form
  // was retired on 30 Sep 2026: every stock change goes through the Stock
  // Session, whose commit latch and bounded writes are pinned with the float.
  // So Inventory.tsx itself keeps exactly one live write guard: transfer.
  assert.match(source, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(source, /const transferStockInFlightRef = useRef\(false\)/)
  assert.doesNotMatch(source, /adjustStockInFlightRef|setAdjustSaving|handleAdjustStock/, 'the retired adjust form must not come back beside the session')
  assert.doesNotMatch(source, /moveStockInFlightRef|moveSaving|moveModal|moveForm|openMove\(|handleMoveStock/, 'standalone Move Stock modal should stay removed')
  assert.doesNotMatch(source, /batchInventoryInFlightRef|batchApplying/, 'the dormant in-page batch-session apply path should stay excised (Part 562)')
  assert.match(source, /if \(!beginSingleAction\(transferStockInFlightRef, \{ blocked: transferSaving \}\)\) return/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(transferStockInFlightRef\)[\s\S]*setTransferSaving\(false\)/)
  assert.equal(mutationLines.length, 0, 'Inventory sends no direct stock write: adjusting is the session\'s, transferring the durable executor\'s')
  assert.match(source, /api\.executeInventoryTransfer\(run, checkpoint\)/, 'transfer uses the durable executor and shared HTTP deadline')
  assert.match(source, /api\.saveInventoryTransfer\(actorId, run\)/, 'freeze and persist before transfer dispatch')

  // ManageBatchesModal owns per-batch edits since Part 562 relocated them out
  // of Inventory; its save must keep a synchronous ref guard (state alone is
  // async and can double-fire).
  const manageBatches = readFrontend('src/components/inventory/ManageBatchesModal.tsx')
  assert.match(manageBatches, /const saveBatchInFlightRef = useRef\(false\)/, 'ManageBatchesModal must keep a synchronous batch-save guard')
  assert.match(manageBatches, /if \(!beginSingleAction\(saveBatchInFlightRef, \{ blocked: savingId != null \}\)\) return/, 'ManageBatchesModal.saveEdit must gate on the ref guard')
  assert.match(manageBatches, /finally \{[\s\S]*finishSingleAction\(saveBatchInFlightRef\)/, 'ManageBatchesModal.saveEdit must release the guard in finally')
})

await runTest('product category manager actions use shared guards and bounded mutations', () => {
  const source = readFrontend('src/components/products/lookups/ManageCategoriesModal.tsx')
  const mutationLines = source
    .split('\n')
    .filter((line) => /getCategoryApi\(\)\.(createCategory|updateCategory|deleteCategory)\(/.test(line))

  assert.match(source, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(source, /const PRODUCT_CATEGORY_MUTATION_TIMEOUT_MS = 12000/)
  assert.match(source, /const saveInFlightRef = useRef\(false\)/)
  assert.match(source, /const deleteInFlightRef = useRef\(false\)/)
  assert.match(source, /const bulkDeleteInFlightRef = useRef\(false\)/)
  assert.match(source, /const runCategoryMutation = useCallback\(\(loader: \(\) => Promise<CategoryMutationResult \| undefined>, label: string\) => \([\s\S]*withLoaderTimeout\(loader, label, PRODUCT_CATEGORY_MUTATION_TIMEOUT_MS\)/)
  assert.match(source, /if \(!beginSingleAction\(saveInFlightRef, \{ blocked: saving \}\)\) return/)
  assert.match(source, /if \(!beginSingleAction\(deleteInFlightRef, \{ blocked: deletingId != null \}\)\) return/)
  assert.match(source, /if \(!beginSingleAction\(bulkDeleteInFlightRef, \{ blocked: deletingId != null \}\)\) return/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(saveInFlightRef\)[\s\S]*setSaving\(false\)/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(deleteInFlightRef\)[\s\S]*setDeletingId\(null\)/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(bulkDeleteInFlightRef\)[\s\S]*setDeletingId\(null\)/)
  assert.match(source, /disabled=\{!selectedIds\.size \|\| saving \|\| deletingId != null\}/)
  assert.ok(mutationLines.length >= 10, 'category manager should cover add/update/delete and undo/redo mutation paths')
  assert.ok(
    mutationLines.every((line) => line.includes('runCategoryMutation')),
    `unbounded category mutation lines:\n${mutationLines.filter((line) => !line.includes('runCategoryMutation')).join('\n')}`,
  )
})

await runTest('product unit manager actions use shared guards and bounded mutations', () => {
  const source = readFrontend('src/components/products/lookups/ManageUnitsModal.tsx')
  const mutationLines = source
    .split('\n')
    .filter((line) => /getUnitApi\(\)\.(createUnit|updateUnit|deleteUnit)\(/.test(line))

  assert.match(source, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(source, /const PRODUCT_UNIT_MUTATION_TIMEOUT_MS = 12000/)
  assert.match(source, /const saveInFlightRef = useRef\(false\)/)
  assert.match(source, /const deleteInFlightRef = useRef\(false\)/)
  assert.match(source, /const bulkDeleteInFlightRef = useRef\(false\)/)
  assert.match(source, /const runUnitMutation = useCallback\(\(loader: \(\) => Promise<UnitMutationResult \| undefined>, label: string\) => \([\s\S]*withLoaderTimeout\(loader, label, PRODUCT_UNIT_MUTATION_TIMEOUT_MS\)/)
  assert.match(source, /if \(!beginSingleAction\(saveInFlightRef, \{ blocked: saving \}\)\) return/)
  assert.match(source, /if \(!beginSingleAction\(deleteInFlightRef, \{ blocked: deletingId != null \}\)\) return/)
  assert.match(source, /if \(!beginSingleAction\(bulkDeleteInFlightRef, \{ blocked: deletingId != null \}\)\) return/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(saveInFlightRef\)[\s\S]*setSaving\(false\)/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(deleteInFlightRef\)[\s\S]*setDeletingId\(null\)/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(bulkDeleteInFlightRef\)[\s\S]*setDeletingId\(null\)/)
  assert.match(source, /disabled=\{!selectedIds\.size \|\| saving \|\| deletingId != null\}/)
  assert.ok(mutationLines.length >= 10, 'unit manager should cover add/update/delete and undo/redo mutation paths')
  assert.ok(
    mutationLines.every((line) => line.includes('runUnitMutation')),
    `unbounded unit mutation lines:\n${mutationLines.filter((line) => !line.includes('runUnitMutation')).join('\n')}`,
  )
})

await runTest('product brand manager actions use shared guards and bounded mutations', () => {
  const source = readFrontend('src/components/products/lookups/ManageBrandsModal.tsx')
  const mutationLines = source
    .split('\n')
    .filter((line) => /getBrandApi\(\)\.(saveSettings|replaceProductLookupValues)\(/.test(line))

  assert.match(source, /import \{ beginNamedAction, finishNamedAction \} from '\.\.\/\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(source, /const PRODUCT_BRAND_MUTATION_TIMEOUT_MS = 12000/)
  assert.match(source, /const actionInFlightRef = useRef\(''\)/)
  assert.match(source, /const runBrandMutation = useCallback\(<T,>\(loader: \(\) => T \| Promise<T>, label: string\): Promise<T> => \([\s\S]*withLoaderTimeout\(loader, label, PRODUCT_BRAND_MUTATION_TIMEOUT_MS\)/)
  assert.match(source, /if \(!beginNamedAction\(actionInFlightRef, 'add-brand', \{ blocked: busy \}\)\) return/)
  assert.match(source, /if \(!beginNamedAction\(actionInFlightRef, 'rename-brand', \{ blocked: busy \}\)\) return/)
  assert.match(source, /if \(!beginNamedAction\(actionInFlightRef, 'delete-brand', \{ blocked: busy \}\)\) return/)
  assert.match(source, /finishNamedAction\(actionInFlightRef, 'add-brand'\)[\s\S]*setBusy\(false\)/)
  assert.match(source, /finishNamedAction\(actionInFlightRef, 'rename-brand'\)[\s\S]*setBusy\(false\)/)
  assert.match(source, /finishNamedAction\(actionInFlightRef, 'delete-brand'\)[\s\S]*setBusy\(false\)/)
  assert.match(source, /disabled=\{!selectedBrands\.size \|\| busy\}/)
  assert.ok(mutationLines.length >= 9, 'brand manager should cover settings writes, product rewires, and undo/redo mutation paths')
  assert.ok(
    mutationLines.every((line) => line.includes('runBrandMutation')),
    `unbounded brand mutation lines:\n${mutationLines.filter((line) => !line.includes('runBrandMutation')).join('\n')}`,
  )
})

await runTest('product variant creation uses shared guard and bounded mutation', () => {
  const source = readFrontend('src/components/products/forms/VariantFormModal.tsx')
  const mutationLines = source
    .split('\n')
    .filter((line) => /getProductVariantApi\(\)\.createProductVariant\(/.test(line))

  assert.match(source, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(source, /import \{ withLoaderTimeout \} from '\.\.\/\.\.\/\.\.\/utils\/loaders\.ts'/)
  assert.match(source, /const PRODUCT_VARIANT_MUTATION_TIMEOUT_MS = 12000/)
  assert.match(source, /const saveInFlightRef = useRef\(false\)/)
  assert.match(source, /const runVariantMutation = useCallback\(\(loader: \(\) => Promise<VariantMutationResponse \| undefined>, label: string\) => \([\s\S]*withLoaderTimeout\(loader, label, PRODUCT_VARIANT_MUTATION_TIMEOUT_MS\)/)
  assert.match(source, /if \(!beginSingleAction\(saveInFlightRef, \{ blocked: saving \}\)\) return/)
  assert.match(source, /finishSingleAction\(saveInFlightRef\)[\s\S]*return[\s\S]*setSaving\(true\)/, 'blank-name validation should release the guard before returning')
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(saveInFlightRef\)[\s\S]*setSaving\(false\)/)
  assert.ok(mutationLines.length === 1, 'variant modal should have one variant create mutation path')
  assert.ok(
    mutationLines.every((line) => line.includes('runVariantMutation')),
    `unbounded variant mutation lines:\n${mutationLines.filter((line) => !line.includes('runVariantMutation')).join('\n')}`,
  )
})

await runTest('product page save and delete actions use shared guards and bounded mutations', () => {
  const source = readFrontend('src/components/products/Products.tsx')
  const config = readFrontend('src/components/products/config/productPageConfig.ts')

  assert.match(source, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(config, /export const PRODUCT_WRITE_MUTATION_TIMEOUT_MS = 15000/)
  assert.match(config, /export const PRODUCT_DELETE_MUTATION_TIMEOUT_MS = 12000/)
  assert.match(config, /export const PRODUCT_IMAGE_UPLOAD_TIMEOUT_MS = 30000/)
  assert.match(config, /export const PRODUCT_STOCK_MUTATION_TIMEOUT_MS = 12000/)
  assert.match(source, /const productSaveInFlightRef = useRef\(false\)/)
  assert.match(source, /const productDeleteInFlightRef = useRef\(false\)/)
  assert.match(source, /const bulkActionInFlightRef = useRef\(false\)/)
  assert.match(source, /const runProductWriteMutation = useCallback\([\s\S]*withLoaderTimeout\(loader, label, timeoutMs\)/)
  assert.match(source, /const runProductDeleteMutation = useCallback\([\s\S]*withLoaderTimeout\(loader, label, PRODUCT_DELETE_MUTATION_TIMEOUT_MS\)/)
  assert.match(source, /const runProductStockMutation = useCallback\([\s\S]*withLoaderTimeout\(loader, label, PRODUCT_STOCK_MUTATION_TIMEOUT_MS\)/)
  const saveStart = source.indexOf('  const handleSaveWithGallery = async')
  const saveEnd = source.indexOf('  // Opens DeleteConfirmModal', saveStart)
  assert.ok(saveStart >= 0 && saveEnd > saveStart, 'wired gallery save must be found independently')
  const save = source.slice(saveStart, saveEnd)
  assert.match(source, /onSave=\{\(payload, opened\) => handleSaveWithGallery\(/, 'ProductForm must use the tested handler')
  assert.match(save, /if \(!beginSingleAction\(productSaveInFlightRef\)\) throw new Error/)
  assert.match(save, /runProductWriteMutation\(\(\) => productApi\.createProduct\(payload, assertCurrent\), 'Create product'\)/)
  assert.match(save, /finally \{\s*finishSingleAction\(productSaveInFlightRef\)/)
  assert.match(save, /runProductWriteMutation\(\(\) => productApi\.updateProduct\(selected\.id \|\| 0, body, assertCurrent\), 'Update product'\)/)
  assert.match(source, /runProductWriteMutation\([\s\S]*\(\) => productApi\.uploadProductImage\(\{ productId, filePath: entry, fileName \}, assertCurrent\),[\s\S]*PRODUCT_IMAGE_UPLOAD_TIMEOUT_MS/)
  // The export window's PDF or CSV choice reaches the writer (it gave Excel whatever was chosen).
  assert.match(readFrontend('src/components/shared/ExportStepsDialog.tsx'), /if \(format === 'csv'\)[\s\S]*downloadCSV[\s\S]*else if \(format === 'xlsx'\)[\s\S]*openPrintExport/)
  assert.match(source, /<ProductExportDialog\b/, 'Products export goes through that window')
  assert.match(source, /<button type="button" onClick=\{\(\) => load\(false\)\} className="btn-primary">\{tr\('retry', 'Retry', '[^']+'\)\}<\/button>/, 'the load error speaks the page language')
  // RET-B F2: Undo/Redo restores product fields only, through the shared helper.
  assert.match(source, /restoreProductSnapshotFields\(targets, written, \{[\s\S]*runProductWriteMutation\(\(\) => productApi\.updateProduct\(productId, \{ \.\.\.payload, restore_prices: true \}\), 'Restore product'\)/)
  assert.match(source, /runProductWriteMutation\(\(\) => productApi\.createProduct\(createPayload\), 'Restore deleted product'\)/)
  assert.match(source, /runProductWriteMutation\([\s\S]*\(\) => productApi\.updateProduct\([\s\S]*'Bulk update product'/)
  // C-1: every Redo is the same field restore as Undo, never a second write of its own.
  assert.doesNotMatch(source, /'Redo product bulk update'|'Redo price adjustment'/)
  // REVERT-SET: stock goes back only by replaying the action's RECORDED removal, never from a snapshot figure.
  {
    assert.doesNotMatch(source, /'Restore product branch stock'/, 'RET-B F2: no Undo writes stock back from a snapshot')
  }
  assert.match(source, /runProductStockMutation\([\s\S]*\(\) => productApi\.clearStock\([\s\S]*'Set products to no stock'/)
  // The select-mode stock panel queues Items in the Stock Session; the page's
  // own bulk add (and its client-side redo) retired with BulkAddStockModal.
  assert.doesNotMatch(source, /'Bulk add product stock'|addStockToProducts/)
  assert.match(source, /runProductStockMutation\([\s\S]*\(\) => productApi\.transferStockBulk\([\s\S]*'Move product branch stock'/)
  assert.doesNotMatch(source, /'Initialize product branch stock'/)
  assert.doesNotMatch(source, /await\s+(?:window\.api|productApi)\.(adjustStock|transferStock|createProduct|updateProduct|deleteProduct)\(/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(productSaveInFlightRef\)/)
  // Delete now goes through DeleteConfirmModal (progress.md part 202: "show
  // what will be affected and require explicit confirmation") instead of a
  // bare window.confirm() -- handleDelete/handleBulkDelete only claim the
  // guard and open the modal; the actual mutation + guard release moved to
  // runSingleDeleteConfirmed/runBulkDeleteConfirmed, called from the
  // modal's confirm button via runPendingDeleteConfirmed.
  assert.match(source, /const handleDelete = \(p: ProductRecord\) => \{[\s\S]*if \(!beginSingleAction\(productDeleteInFlightRef\)\) return/)
  assert.match(source, /const runSingleDeleteConfirmed = async \(p: ProductRecord, reason: string\) => \{[\s\S]*runProductDeleteMutation\(\(\) => productApi\.deleteProduct\(p\.id \|\| 0, reason, p\.updated_at\), 'Delete product'\)/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(productDeleteInFlightRef\)[\s\S]*setDeleteConfirmBusy\(false\)[\s\S]*setPendingDelete\(null\)[\s\S]*\}/)
  assert.match(source, /const handleBulkDelete = \(\) => \{[\s\S]*if \(!selectedVisibleIds\.length \|\| bulkActionBusy\) return/)
  assert.match(source, /const runBulkDeleteConfirmed = async \(ids: EntityId\[\], reason: string\) => \{[\s\S]*if \(!beginSingleAction\(bulkActionInFlightRef, \{ blocked: bulkActionBusy \}\)\) return[\s\S]*runProductDeleteMutation\(\(\) => productApi\.deleteProduct\(id, reason, snapshotById\.get\(Number\(id\)\)\?\.updated_at\), 'Delete product'\)/)
  // Delete now requires a reason (progress.md's product-delete-reason
  // item): runPendingDeleteConfirmed forwards DeleteConfirmModal's own
  // required-reason field straight into both delete runners above.
  assert.match(source, /const runPendingDeleteConfirmed = async \(reason: string\) => \{/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(bulkActionInFlightRef\)[\s\S]*setBulkActionBusy\(false\)[\s\S]*setDeleteConfirmBusy\(false\)[\s\S]*setPendingDelete\(null\)/)
  assert.match(source, /<DeleteConfirmModal[\s\S]*onConfirm=\{runPendingDeleteConfirmed\}[\s\S]*summary=\{summarizeDeleteImpact\(snapshotProductsByIds\(pendingDelete\.ids\)\)\}/)
})

// BulkAddStockModal (the select-mode bulk add) was retired into the Stock
// Session on 30 Sep 2026; its bulk-add guards retired with it. The session's
// Complete refuses while a commit runs, the footer disables its buttons, and
// every write carries its line's stable request id, so a repeat is a replay.
await runTest('the Stock Session commit refuses a repeat and replays by line id', () => {
  const float = readFrontend('src/components/inventory/FastStockInModal.tsx')
  const footer = readFrontend('src/components/stock-session/StockSessionFooter.tsx')
  const draft = readFrontend('src/utils/stockSessionDraft.ts')
  assert.match(float, /const performCommit = async \(\) => \{\s*if \(saving\) return\s*if \(!isActorWriteIdentityCurrent\(receivingIdentity\)\) \{ stopForSignInChange\(\); return \}/)
  assert.match(footer, /disabled=\{primaryDisabled \|\| saving\}/)
  assert.equal((draft.match(/client_request_id: line\.requestId/g) || []).length, 4, 'receive, adjust, set and the quantity-only Add each carry the line id')
  assert.equal(existsSync(new URL('../src/components/products/forms/BulkAddStockModal.tsx', import.meta.url)), false)
})

await runTest('files AI provider actions use shared guards and bounded mutations', () => {
  const page = readFrontend('src/components/files/FilesPage.tsx')
  const tab = readFrontend('src/components/files/FilesProvidersTab.tsx')
  const mutationLines = page
    .split('\n')
    .filter((line) => /filesApi\.(createAiProvider|updateAiProvider|deleteAiProvider|testAiProvider)\(/.test(line))

  assert.match(page, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(page, /const AI_PROVIDER_MUTATION_TIMEOUT_MS = 12000/)
  assert.match(page, /const AI_PROVIDER_TEST_TIMEOUT_MS = 30000/)
  assert.match(page, /const saveProviderInFlightRef = useRef\(false\)/)
  assert.match(page, /const testProviderInFlightRef = useRef\(false\)/)
  assert.match(page, /const deleteProviderInFlightRef = useRef\(false\)/)
  assert.match(page, /const \[deletingProviderId, setDeletingProviderId\] = useState<string \| number \| null>\(null\)/)
  assert.match(page, /const runProviderMutation = useCallback\(\(loader: \(\) => Promise<ProviderMutationResult>, label: string\) => \([\s\S]*withLoaderTimeout\(loader, label, AI_PROVIDER_MUTATION_TIMEOUT_MS\)/)
  assert.match(page, /const runProviderTest = useCallback\(\(loader: \(\) => Promise<ProviderTestResult>, label: string\) => \([\s\S]*withLoaderTimeout\(loader, label, AI_PROVIDER_TEST_TIMEOUT_MS\)/)
  assert.match(page, /if \(!beginSingleAction\(saveProviderInFlightRef, \{ blocked: savingProvider \}\)\) return/)
  assert.match(page, /if \(!beginSingleAction\(testProviderInFlightRef, \{ blocked: testingProviderId != null \}\)\) return/)
  assert.match(page, /if \(!beginSingleAction\(deleteProviderInFlightRef, \{ blocked: deletingProviderId != null \}\)\) return/)
  assert.match(page, /finally \{[\s\S]*finishSingleAction\(saveProviderInFlightRef\)[\s\S]*setSavingProvider\(false\)/)
  assert.match(page, /finally \{[\s\S]*finishSingleAction\(testProviderInFlightRef\)[\s\S]*setTestingProviderId\(null\)/)
  assert.match(page, /finally \{[\s\S]*finishSingleAction\(deleteProviderInFlightRef\)[\s\S]*setDeletingProviderId\(null\)/)
  assert.match(tab, /disabled=\{testingProviderId != null\}/)
  assert.match(tab, /disabled=\{deletingProviderId != null\}/)
  assert.match(tab, /deletingProviderId === provider\.id \? tr\('deleting', 'Deleting\.\.\.', '[^']+'\) : tr\('delete', 'Delete', '[^']+'\)/)
  assert.ok(mutationLines.length >= 8, 'files provider paths should include normal, test, delete, and undo/redo mutations')
  assert.ok(
    mutationLines.every((line) => line.includes('runProviderMutation') || line.includes('runProviderTest')),
    `unbounded provider mutation lines:\n${mutationLines.filter((line) => !line.includes('runProviderMutation') && !line.includes('runProviderTest')).join('\n')}`,
  )
})

await runTest('users and roles security mutations use shared guards and bounded mutations', () => {
  const source = readFrontend('src/components/users/Users.tsx')
  const sourceLines = source.split('\n')
  // Some call sites (e.g. handleResetPassword's admin-override ternary between
  // resetPassword/changeUserPassword) wrap the actual API call several lines
  // below the `runUserMutation(...)` opening call, so a same-line check alone
  // would false-negative on a legitimately-guarded multi-line call. Look back
  // a few lines for the guard instead of requiring it on the exact line.
  const CONTEXT_LOOKBACK = 8
  const mutationLines = sourceLines
    .map((line: string, index: number) => ({ line, index }))
    .filter(({ line }: { line: string; index: number }) => /getUsersApi\(\)\.(createUser|updateUser|changeUserPassword|createRole|updateRole|deleteRole)\(/.test(line))
  const isGuarded = ({ line, index }: { line: string; index: number }): boolean => {
    const windowText = sourceLines.slice(Math.max(0, index - CONTEXT_LOOKBACK), index + 1).join('\n')
    return line.includes('runUserMutation') || line.includes('runRoleMutation')
      || windowText.includes('runUserMutation') || windowText.includes('runRoleMutation')
  }

  assert.match(source, /import \{ beginSingleAction, finishSingleAction \} from '\.\.\/\.\.\/utils\/actionGuards\.ts'/)
  assert.match(source, /const USER_MUTATION_TIMEOUT_MS = 12000/)
  assert.match(source, /const ROLE_MUTATION_TIMEOUT_MS = 12000/)
  assert.match(source, /const saveUserInFlightRef = useRef\(false\)/)
  assert.match(source, /const passwordInFlightRef = useRef\(false\)/)
  assert.match(source, /const saveRoleInFlightRef = useRef\(false\)/)
  assert.match(source, /const deleteRoleInFlightRef = useRef\(false\)/)
  assert.match(source, /const runUserMutation = useCallback\(\(loader: \(\) => Promise<MutationResult>, label: string\) => \([\s\S]*withLoaderTimeout\(loader, label, USER_MUTATION_TIMEOUT_MS\)/)
  assert.match(source, /const runRoleMutation = useCallback\(\(loader: \(\) => Promise<MutationResult>, label: string\) => \([\s\S]*withLoaderTimeout\(loader, label, ROLE_MUTATION_TIMEOUT_MS\)/)
  assert.match(source, /if \(!beginSingleAction\(saveUserInFlightRef, \{ blocked: saving \}\)\) return/)
  assert.match(source, /if \(!beginSingleAction\(passwordInFlightRef, \{ blocked: passwordSaving \}\)\) return/)
  assert.match(source, /if \(!beginSingleAction\(saveRoleInFlightRef, \{ blocked: saving \}\)\) return/)
  assert.match(source, /if \(!beginSingleAction\(deleteRoleInFlightRef, \{ blocked: deletingRoleId != null, value: role\.id \}\)\) return/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(saveUserInFlightRef\)[\s\S]*setSaving\(false\)/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(passwordInFlightRef\)[\s\S]*setPasswordSaving\(false\)/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(saveRoleInFlightRef\)[\s\S]*setSaving\(false\)/)
  assert.match(source, /finally \{[\s\S]*finishSingleAction\(deleteRoleInFlightRef\)[\s\S]*setDeletingRoleId\(null\)/)
  assert.match(source, /disabled=\{passwordSaving\}/)
  assert.match(source, /disabled=\{deletingRoleId === role\.id( \|\| assignedCount > 0)?\}/)
  assert.ok(mutationLines.length >= 12, 'users page should still cover user/role normal and undo/redo mutation paths')
  assert.ok(
    mutationLines.every(isGuarded),
    `unbounded users/roles mutation lines:\n${mutationLines.filter((entry) => !isGuarded(entry)).map(({ line }) => line).join('\n')}`,
  )
})

if (failed > 0) {
  process.exitCode = 1
}
