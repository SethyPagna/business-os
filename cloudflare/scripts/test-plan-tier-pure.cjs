// lib/planTier.ts -- the one place that decides free vs paid.
//
// What is actually at risk here, and therefore what this pins:
//
//  1. The DEFAULT. A deployment with no PLAN_TIER var (every deployment that
//     predates this module, and any future config that forgets it) must run
//     as PAID. Defaulting the other way silently shrinks production's import
//     chunks, stock-action ceilings and backup caps at the next isolate cold
//     start, with no config change and no deploy.
//  2. The tier is never INFERRED. An env missing IMPORT_QUEUE, or missing
//     every binding, is still 'paid' unless PLAN_TIER says otherwise.
//  3. Both tables' exact numbers, so a "harmless" edit to one of them is a
//     visible diff here rather than a behaviour change discovered in
//     production.
//  4. The POSITIVE CONTROL. Checks 1-3 all pass if the two tables are
//     identical -- a table-comparison test that reports the same answer for
//     every field cannot tell a working split from a broken one. So this file
//     also asserts that every non-informational field actually DIFFERS
//     between free and paid, and that free is never the more generous of the
//     two. That is the assertion that fails if someone "fixes" free by
//     copying the paid numbers into it.
//
// Run: node scripts/test-plan-tier-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const cloudflareRoot = path.join(__dirname, '..')
const ts = require(path.join(cloudflareRoot, 'node_modules', 'typescript'))

let passed = 0
const tests = []
function check(name, fn) { tests.push({ name, fn }) }

function loadPlanTier() {
  const sourcePath = path.join(cloudflareRoot, 'src', 'lib', 'planTier.ts')
  const { outputText } = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: 'planTier.ts',
  })
  const moduleObj = { exports: {} }
  // planTier.ts is runtime-dependency-free by design (its only import is
  // `import type`, which transpiles away), so there is nothing to stub --
  // any require() reaching this shim means that property was lost.
  const requireShim = (request) => {
    throw new Error(`planTier.ts must have no runtime dependencies, but required ${request}`)
  }
  new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(
    moduleObj.exports, requireShim, moduleObj, sourcePath, path.dirname(sourcePath),
  )
  return moduleObj.exports
}

const planTier = loadPlanTier()
const { resolvePlanTier, getPlanLimits, PLAN_LIMITS_BY_TIER, __resetPlanTierCacheForTests } = planTier

function resolveFresh(env) {
  __resetPlanTierCacheForTests()
  return resolvePlanTier(env)
}
function limitsFresh(env) {
  __resetPlanTierCacheForTests()
  return getPlanLimits(env)
}

check('the module exposes exactly the four entry points call sites use', async () => {
  assert.equal(typeof resolvePlanTier, 'function')
  assert.equal(typeof getPlanLimits, 'function')
  assert.equal(typeof __resetPlanTierCacheForTests, 'function')
  assert.ok(PLAN_LIMITS_BY_TIER && PLAN_LIMITS_BY_TIER.free && PLAN_LIMITS_BY_TIER.paid)
})

check('an unset, empty or unknown PLAN_TIER resolves to paid', async () => {
  assert.equal(resolveFresh({}), 'paid', 'unset must never shrink a running production deployment')
  assert.equal(resolveFresh({ PLAN_TIER: '' }), 'paid')
  assert.equal(resolveFresh({ PLAN_TIER: '   ' }), 'paid')
  assert.equal(resolveFresh({ PLAN_TIER: 'FREEE' }), 'paid', 'a typo must fail safe towards paid, not free')
  assert.equal(resolveFresh({ PLAN_TIER: 'enterprise' }), 'paid')
  assert.equal(resolveFresh({ PLAN_TIER: null }), 'paid')
  assert.equal(resolveFresh({ PLAN_TIER: undefined }), 'paid')
  assert.equal(resolveFresh(null), 'paid', 'a missing env must not throw inside a limit read')
  assert.equal(resolveFresh(undefined), 'paid')
})

check('only an explicit free value resolves to free, case- and space-insensitively', async () => {
  assert.equal(resolveFresh({ PLAN_TIER: 'free' }), 'free')
  assert.equal(resolveFresh({ PLAN_TIER: 'FREE' }), 'free')
  assert.equal(resolveFresh({ PLAN_TIER: ' Free ' }), 'free')
  assert.equal(resolveFresh({ PLAN_TIER: 'paid' }), 'paid')
  assert.equal(resolveFresh({ PLAN_TIER: 'PAID' }), 'paid')
})

check('the tier is never inferred from which bindings are present', async () => {
  // A deployment can lose a binding for reasons that have nothing to do with
  // its plan (Queues work on free; a paid deploy can drop a producer). If
  // binding presence fed the tier, one missing binding would silently shrink
  // every unrelated ceiling in the app.
  assert.equal(resolveFresh({ DB: {}, ASSETS: {}, CACHE: {} }), 'paid', 'no queues bound, still paid')
  assert.equal(resolveFresh({ PLAN_TIER: 'free', DB: {}, IMPORT_QUEUE: {}, MEDIA_QUEUE: {}, BACKUP_QUEUE: {} }), 'free',
    'every binding present, still free, because PLAN_TIER says so')
})

check('the tier is cached per isolate and the reset hatch clears it', async () => {
  __resetPlanTierCacheForTests()
  assert.equal(resolvePlanTier({ PLAN_TIER: 'free' }), 'free')
  // Same isolate, different env object: the cached answer wins, which is the
  // documented behaviour (PLAN_TIER is a deploy-time constant, so a real
  // isolate only ever sees one value).
  assert.equal(resolvePlanTier({ PLAN_TIER: 'paid' }), 'free')
  __resetPlanTierCacheForTests()
  assert.equal(resolvePlanTier({ PLAN_TIER: 'paid' }), 'paid')
})

check('getPlanLimits returns the table for the resolved tier', async () => {
  assert.equal(limitsFresh({ PLAN_TIER: 'free' }), PLAN_LIMITS_BY_TIER.free)
  assert.equal(limitsFresh({ PLAN_TIER: 'paid' }), PLAN_LIMITS_BY_TIER.paid)
  assert.equal(limitsFresh({}), PLAN_LIMITS_BY_TIER.paid)
  assert.equal(PLAN_LIMITS_BY_TIER.free.tier, 'free')
  assert.equal(PLAN_LIMITS_BY_TIER.paid.tier, 'paid')
})

// The exact tables. Every number here also exists at a call site; the two are
// kept in step by the call-site tests, and by this file failing loudly if a
// table is edited without the reader being reconsidered.
const PAID = {
  tier: 'paid',
  rowsPerImportChunk: 600,
  preflightMaxRows: 500,
  stockActionMaxUnits: 480,
  stockActionMaxRows: 1920,
  stockActionAddConcurrency: 12,
  historicalSalesImportConcurrency: 12,
  bulkDeleteChunkSize: 500,
  paymentMethodScanPageSize: 200,
  maxAssetsPerBackup: 100,
  scheduledBackupEnabled: true,
  scheduledBackupAfterHourLocal: 21,
  scheduledBackupKeep: 7,
  scheduledBackupMaxAttemptsPerDay: 2,
  backupManifestGzip: true,
  backupPoolGraceHours: 24,
  driveStaleMirrorHours: 24,
  scheduledBackupCopyPollGapMinutes: 240,
  scheduledBackupStaleHours: 30,
  maxImageDeletesPerReset: 500,
  importRetentionMaxJobsPerTier: 20,
  ephemeralDeleteBatch: 5000,
  catalogIntegrityMaxProducts: 50000,
  integritySalesPerRequest: 15000,
  integrityProductsPerRequest: 16000,
  forgottenShiftListMax: 200,
  shiftPeopleListMax: 200,
  stockInLinesPerRequest: 24,
  stockInLinesPerRequestByCalls: 24,
  callCountingSwitchApplies: false,
  inventoryCheckApprovalTakeoverSeconds: 300,
  coreInvariantsReverifySeconds: 86400,
  sessionTouchIntervalSeconds: 900,
  maxApprovedDevicesPerUser: 5,
  dashboardStockOverviewCacheSeconds: 30,
  dashboardOverviewMaxAgeSeconds: 300,
  readSwitchMemoSeconds: 5,
  salesDailyRecomputeDaysPerRun: 30,
  salesDailyReconcileRecentDays: 7,
  salesDailyReconcileOlderDaysPerRun: 30,
  salesDailyLiveDirtyDaysMax: 92,
  dailyReportDefaultDays: 31,
  dailyReportMaxDays: 1000,
  salesDailyReconcileMinIntervalSeconds: 72000,
  salesDailyAlertListedDays: 3,
  salesDailyRebuildMaxDays: 4000,
  salesDailyMaxPayloadBytes: 1000000,
  salesDailyShadowAllowed: true,
  salesDailyFailBackoffSeconds: 3600,
  salesDailyFailBackoffMaxSeconds: 86400,
  salesDailyPoisonAlertAfter: 3,
  salesDailyStepCpuBudgetMs: 5000,
  salesDailyStepWallBudgetMs: 60000,
  salesDailyCpuMsPerSourceRow: 0.025,
  salesDailyCpuMsPerDayFixed: 0.3,
  salesDailyRowBuildCpuMsPerSourceRow: 0.025,
  salesDailyRowCompareCpuMsPerSourceRow: 0.03,
  salesDailyKernelQueriesPerDay: 15,
  salesDailyQueryReserve: 6,
  catalogCardRecomputeFamiliesPerRun: 2000,
  catalogCardFillFamiliesPerBatch: 500,
  catalogCardClearRowsPerBatch: 5000,
  catalogCardFillWritesPerVisit: 80000,
  catalogCardFillWritesPerDay: 200000,
  catalogCardQueryReserve: 5,
  catalogCardClaimStaleSeconds: 300,
  buildSharePollMs: 50,
  buildShareWaitMs: 1000,
  buildShareStaleMs: 3000,
  buildShareMemoMaxEntries: 32,
  expenseExportPageRows: 500,
  stockLedgerExportPageRows: 1000,
  expenseReportFoldMaxRows: 50000,
  expenseReportFoldUnboundedWindows: true,
  productListLotsPerRow: 50,
  inventoryOverlayMaxRows: 300,
  inventoryCheckSalesFigureMaxIds: 100,
  inventoryCheckLotLinesPerSubmission: 1_600,
  inventoryCheckProductsPerSubmission: 500,
  inventoryCheckLotLinesPerProduct: 100,
  stockSetDatesPerWrite: 100,
  stockClearProductsPerWrite: 100,
  inventoryLastChangeMaxRows: 8,
  inventoryCheckFilterMaxIds: 10000,
  productListCacheSeconds: 60,
  possibleDuplicatesCacheSeconds: 3600,
  catalogVocabularyCacheSeconds: 3600,
  productListLegacyCacheSeconds: 20,
  productSearchIndexCacheSeconds: 3600,
  catalogListWindowPages: 4,
  textOrderMaxRows: 12000,
  notificationSectionCacheSeconds: 245,
  d1DailyRowsRead: 833000000,
  d1DailyRowsWritten: 1666000,
  d1MaxDatabaseBytes: 10 * 1024 * 1024 * 1024,
  d1QueriesPerInvocation: 1000,
  serviceCallsPerInvocation: 10000,
  governorAmberPercent: 70,
  governorRedPercent: 85,
  governorBlackPercent: 95,
  governorFlushRows: 5000,
  monthRowsRead: 500000000,
  monthRowsWritten: 10000000,
  monthNoticePercent: 50,
  monthMarginPercent: 15,
  governorJobFlushRows: 100,
  governorRouteRows: 5000,
  heavyRequestRows: 100000,
  governorFlushSeconds: 60,
  governorFlushMaxCalls: 900,
  governorEnforces: false,
  governorLongRangeDays: 31,
  governorZoneRefreshSeconds: 30,
  governorHoldSeconds: 30,
  portalAiDailyMax: 300,
  portalAiVisitorDailyMax: 30,
  portalTelegramTokenTtlSeconds: 600,
  portalTelegramPollDelay1Ms: 2000,
  portalTelegramPollDelay2Ms: 3000,
  portalTelegramPollDelay3Ms: 5000,
  portalTelegramPollDelay4Ms: 8000,
  portalTelegramPollDelay5Ms: 10000,
  portalTelegramPollWindowMs: 180000,
  portalTelegramPendingAttemptsMax: 5,
  portalTelegramPendingWindowSeconds: 900,
  portalTelegramSessionsPerMemberMax: 10,
  portalTelegramSessionsPerMemberWindowSeconds: 86400,
  portalTelegramJoinsPerWindowMax: 30,
  portalTelegramJoinsWindowSeconds: 3600,
  portalTelegramGateMemoSeconds: 30,
  portalMemberSeenIntervalSeconds: 86400,
  portalSessionTouchIntervalSeconds: 3600,
}
const FREE = {
  tier: 'free',
  rowsPerImportChunk: 150,
  preflightMaxRows: 125,
  stockActionMaxUnits: 60,
  stockActionMaxRows: 480,
  stockActionAddConcurrency: 6,
  historicalSalesImportConcurrency: 6,
  bulkDeleteChunkSize: 125,
  paymentMethodScanPageSize: 5000,
  maxAssetsPerBackup: 20,
  scheduledBackupEnabled: false,
  scheduledBackupAfterHourLocal: 21,
  scheduledBackupKeep: 7,
  scheduledBackupMaxAttemptsPerDay: 2,
  backupManifestGzip: false,
  backupPoolGraceHours: 24,
  driveStaleMirrorHours: 24,
  scheduledBackupCopyPollGapMinutes: 240,
  scheduledBackupStaleHours: 30,
  maxImageDeletesPerReset: 40,
  importRetentionMaxJobsPerTier: 5,
  ephemeralDeleteBatch: 1000,
  catalogIntegrityMaxProducts: 2000,
  integritySalesPerRequest: 7000,
  integrityProductsPerRequest: 7000,
  forgottenShiftListMax: 50,
  shiftPeopleListMax: 200,
  stockInLinesPerRequest: 1,
  stockInLinesPerRequestByCalls: 2,
  callCountingSwitchApplies: true,
  inventoryCheckApprovalTakeoverSeconds: 900,
  coreInvariantsReverifySeconds: 86400,
  sessionTouchIntervalSeconds: 900,
  maxApprovedDevicesPerUser: 5,
  dashboardStockOverviewCacheSeconds: 300,
  dashboardOverviewMaxAgeSeconds: 300,
  readSwitchMemoSeconds: 15,
  salesDailyRecomputeDaysPerRun: 1,
  salesDailyReconcileRecentDays: 7,
  salesDailyReconcileOlderDaysPerRun: 10,
  salesDailyLiveDirtyDaysMax: 6,
  dailyReportDefaultDays: 31,
  dailyReportMaxDays: 62,
  salesDailyReconcileMinIntervalSeconds: 72000,
  salesDailyAlertListedDays: 3,
  salesDailyRebuildMaxDays: 1000,
  salesDailyMaxPayloadBytes: 500000,
  salesDailyShadowAllowed: false,
  salesDailyFailBackoffSeconds: 3600,
  salesDailyFailBackoffMaxSeconds: 86400,
  salesDailyPoisonAlertAfter: 3,
  salesDailyStepCpuBudgetMs: 7,
  salesDailyStepWallBudgetMs: 20000,
  salesDailyCpuMsPerSourceRow: 0.025,
  salesDailyCpuMsPerDayFixed: 0.3,
  salesDailyRowBuildCpuMsPerSourceRow: 0.025,
  salesDailyRowCompareCpuMsPerSourceRow: 0.03,
  salesDailyKernelQueriesPerDay: 15,
  salesDailyQueryReserve: 6,
  catalogCardRecomputeFamiliesPerRun: 200,
  catalogCardFillFamiliesPerBatch: 100,
  catalogCardClearRowsPerBatch: 500,
  catalogCardFillWritesPerVisit: 8000,
  catalogCardFillWritesPerDay: 20000,
  catalogCardQueryReserve: 5,
  catalogCardClaimStaleSeconds: 300,
  buildSharePollMs: 100,
  buildShareWaitMs: 2000,
  buildShareStaleMs: 5000,
  buildShareMemoMaxEntries: 16,
  expenseExportPageRows: 500,
  stockLedgerExportPageRows: 500,
  expenseReportFoldMaxRows: 1500,
  expenseReportFoldUnboundedWindows: false,
  productListLotsPerRow: 20,
  inventoryOverlayMaxRows: 150,
  inventoryCheckSalesFigureMaxIds: 100,
  inventoryCheckLotLinesPerSubmission: 400,
  inventoryCheckProductsPerSubmission: 40,
  inventoryCheckLotLinesPerProduct: 50,
  stockSetDatesPerWrite: 50,
  stockClearProductsPerWrite: 100,
  inventoryLastChangeMaxRows: 4,
  inventoryCheckFilterMaxIds: 2000,
  productListCacheSeconds: 3600,
  possibleDuplicatesCacheSeconds: 3600,
  catalogVocabularyCacheSeconds: 3600,
  productListLegacyCacheSeconds: 20,
  productSearchIndexCacheSeconds: 3600,
  catalogListWindowPages: 3,
  textOrderMaxRows: 2500,
  notificationSectionCacheSeconds: 245,
  d1DailyRowsRead: 5000000,
  d1DailyRowsWritten: 100000,
  d1MaxDatabaseBytes: 500 * 1024 * 1024,
  d1QueriesPerInvocation: 50,
  serviceCallsPerInvocation: 1000,
  governorAmberPercent: 70,
  governorRedPercent: 85,
  governorBlackPercent: 95,
  governorFlushRows: 5000,
  monthRowsRead: 500000000,
  monthRowsWritten: 10000000,
  monthNoticePercent: 50,
  monthMarginPercent: 15,
  governorJobFlushRows: 100,
  governorRouteRows: 5000,
  heavyRequestRows: 100000,
  governorFlushSeconds: 60,
  governorFlushMaxCalls: 45,
  governorEnforces: true,
  governorLongRangeDays: 31,
  governorZoneRefreshSeconds: 30,
  governorHoldSeconds: 30,
  portalAiDailyMax: 100,
  portalAiVisitorDailyMax: 10,
  portalTelegramTokenTtlSeconds: 600,
  portalTelegramPollDelay1Ms: 2000,
  portalTelegramPollDelay2Ms: 3000,
  portalTelegramPollDelay3Ms: 5000,
  portalTelegramPollDelay4Ms: 8000,
  portalTelegramPollDelay5Ms: 10000,
  portalTelegramPollWindowMs: 180000,
  portalTelegramPendingAttemptsMax: 5,
  portalTelegramPendingWindowSeconds: 900,
  portalTelegramSessionsPerMemberMax: 10,
  portalTelegramSessionsPerMemberWindowSeconds: 86400,
  portalTelegramJoinsPerWindowMax: 30,
  portalTelegramJoinsWindowSeconds: 3600,
  portalTelegramGateMemoSeconds: 30,
  portalMemberSeenIntervalSeconds: 86400,
  portalSessionTouchIntervalSeconds: 3600,
}

check('the paid table is exactly the numbers production runs today', async () => {
  assert.deepEqual({ ...PLAN_LIMITS_BY_TIER.paid }, PAID)
})

check('the free table is exactly the pre-A4 / platform-sized numbers', async () => {
  assert.deepEqual({ ...PLAN_LIMITS_BY_TIER.free }, FREE)
})

check('both tables carry exactly the same field set, with no extras', async () => {
  const free = Object.keys(PLAN_LIMITS_BY_TIER.free).sort()
  const paid = Object.keys(PLAN_LIMITS_BY_TIER.paid).sort()
  assert.deepEqual(free, paid, 'a field on one tier only is a limit that reads undefined on the other')
  assert.deepEqual(free, Object.keys(FREE).sort(), 'a new field needs a reader and a pin here')
})

// Read-cost LIFETIMES (planTier.ts "Read-cost lifetimes"): a longer lifetime
// reads fewer D1 rows, so on these Free is deliberately the LARGER number.
// Listed by name so a ceiling can never slip into this exemption unnoticed.
// The buildShare durations (lib/buildShare.ts) are in it too: Free waits longer for the first builder's result because a duplicate build costs
// reads, and polls more coarsely because a Free invocation has 10 ms of CPU. buildShareMemoMaxEntries is a ceiling (Free 16 < Paid 32), so it
// is not in the list. Every one differs between the tiers, so none needs an exemption.
// inventoryCheckApprovalTakeoverSeconds (lib/inventoryCheckApprovals.ts) is a lease: how long a claimed Inventory Check approval may sit idle before another
// approver takes it over. Free is the longer one (a Free request applies one line, a slow phone is normal there): Paid 5 min, Free 15 min.
const FREE_IS_LONGER = ['productListCacheSeconds', 'dashboardStockOverviewCacheSeconds', 'readSwitchMemoSeconds', 'buildSharePollMs', 'buildShareWaitMs', 'buildShareStaleMs', 'inventoryCheckApprovalTakeoverSeconds']

// PAGE SIZES (planTier.ts): a page is one D1 call and calls are what Free rations (50 per invocation), so on these Free is
// deliberately the LARGER number; Paid keeps its old size so its reads do not change. Their own list, one line apart from the
// lifetimes above, so a lane that names a new lifetime and a lane that names a new page size never edit the same line.
const FREE_IS_LONGER_PAGE_SIZES = ['paymentMethodScanPageSize']
// The bell's section lifetime (routes/notifications.ts): owner 11 Nov, up to 5 minutes. A device re-reads L + 25 s + up to 20 s after an event, so L is 245 on both tiers and the worst case, with the 8 s read limit, stays under 5 minutes (deploy 11, bell catch-up).
const FREE_IS_LONGER_ALL = [...FREE_IS_LONGER, ...FREE_IS_LONGER_PAGE_SIZES]

// Fields that are deliberately the SAME number on both tiers, named so the exemption cannot grow unnoticed. The Expenses export asks for 500 rows a page and the
// offset path caps at 500, so a smaller Free page only turned an export of up to 500 rows (a month's: one request today) into two pages that each pay the cursor's
// fixed cost, and made it dearer on exactly the tier that counts reads (E1-F review N2). The Free CPU bound lives in expenseReportFoldMaxRows, which does differ.
// dashboardOverviewMaxAgeSeconds is the owner's own promise (27 Oct / 1 Nov: the Dashboard stock overview is at most 5 minutes old and says when it was calculated), so it is
// the same on both tiers; the read switch dash_overview_5m decides whether it is used, and what Free saves is the recompute a sale used to force.
// coreInvariantsReverifySeconds is 24 h on both tiers since 11 Nov (Paid was 6 h: a run reads ~23k rows, four a day). sessionTouchIntervalSeconds is the
// 15-minute last-seen touch on both tiers (it only bounds a one-row write; nothing reads it to decide).
// The stored daily totals' nightly reconcile (lib/salesDailyCron.ts): the last 7 days, once per 20 h, naming up to 3 days in an alert, are rules of the check and not of the plan;
// only how many days a visit works through (recompute, older reconcile slice, rebuild range) and the CPU, wall and payload budgets are sized by the tier and differ;
// the per-row CPU estimate, the fixed day cost, the queries a day costs and the reserve are facts of the code, the same on both tiers.
// 20 Nov: the bell section lifetime is 245 s on both tiers (the follow-up read adds 25 s slack, up to 20 s jitter and an 8 s read) (owner 11 Nov: up to 5 minutes), and the three catalogue lifetimes that were literals keep today's single value on both.
const SAME_ON_BOTH_TIERS = ['monthRowsRead', 'monthRowsWritten', 'monthNoticePercent', 'monthMarginPercent', 'stockClearProductsPerWrite', 'shiftPeopleListMax','inventoryCheckSalesFigureMaxIds','notificationSectionCacheSeconds','possibleDuplicatesCacheSeconds', 'catalogVocabularyCacheSeconds', 'productListLegacyCacheSeconds', 'productSearchIndexCacheSeconds', 'expenseExportPageRows', 'dashboardOverviewMaxAgeSeconds', 'coreInvariantsReverifySeconds', 'sessionTouchIntervalSeconds', 'maxApprovedDevicesPerUser', 'scheduledBackupAfterHourLocal', 'scheduledBackupKeep', 'scheduledBackupMaxAttemptsPerDay', 'scheduledBackupCopyPollGapMinutes', 'scheduledBackupStaleHours', 'backupPoolGraceHours', 'driveStaleMirrorHours', 'salesDailyReconcileRecentDays', 'dailyReportDefaultDays', 'salesDailyReconcileMinIntervalSeconds', 'salesDailyAlertListedDays', 'salesDailyCpuMsPerSourceRow', 'salesDailyCpuMsPerDayFixed', 'salesDailyRowBuildCpuMsPerSourceRow', 'salesDailyRowCompareCpuMsPerSourceRow','salesDailyKernelQueriesPerDay', 'salesDailyQueryReserve', 'catalogCardQueryReserve', 'catalogCardClaimStaleSeconds', 'salesDailyFailBackoffSeconds', 'salesDailyFailBackoffMaxSeconds', 'salesDailyPoisonAlertAfter', 'governorAmberPercent', 'governorRedPercent', 'governorBlackPercent', 'governorFlushRows', 'governorFlushSeconds', 'governorJobFlushRows', 'governorRouteRows', 'heavyRequestRows','governorZoneRefreshSeconds', 'governorHoldSeconds', 'governorLongRangeDays']

// The shopper Telegram sign-in limits (G38 S3): security and pacing rules, not plan sizes. Their own line, so no other lane edits it.
SAME_ON_BOTH_TIERS.push(...Object.keys(PAID).filter((key) => key.startsWith('portalTelegram')), 'portalMemberSeenIntervalSeconds', 'portalSessionTouchIntervalSeconds')

// ---- POSITIVE CONTROL -----------------------------------------------------
//
// Without this, every assertion above still passes when the free table is a
// verbatim copy of the paid one -- i.e. when the split does nothing at all.
check('POSITIVE CONTROL: free actually differs from paid; ceilings are smaller, lifetimes longer', async () => {
  const free = PLAN_LIMITS_BY_TIER.free
  const paid = PLAN_LIMITS_BY_TIER.paid
  const same = []
  for (const key of Object.keys(paid)) {
    if (key === 'tier') continue
    if (SAME_ON_BOTH_TIERS.includes(key)) {
      assert.equal(free[key], paid[key], `${key} is named as the same on both tiers, so it must be`)
      continue
    }
    if (free[key] === paid[key]) same.push(key)
    if (typeof paid[key] === 'number' && FREE_IS_LONGER_ALL.includes(key)) {
      assert.ok(free[key] > paid[key], `free.${key} (${free[key]}) is a lifetime and must be strictly LONGER than paid.${key} (${paid[key]})`)
    } else if (typeof paid[key] === 'number') {
      assert.ok(free[key] < paid[key], `free.${key} (${free[key]}) must be strictly smaller than paid.${key} (${paid[key]})`)
    }
  }
  for (const key of FREE_IS_LONGER_ALL) assert.ok(Object.hasOwn(paid, key), `FREE_IS_LONGER names a field that does not exist: ${key}`)
  for (const key of SAME_ON_BOTH_TIERS) assert.ok(Object.hasOwn(paid, key), `SAME_ON_BOTH_TIERS names a field that does not exist: ${key}`)
  assert.deepEqual(same, [], `these fields are identical on both tiers, so the split does nothing for them: ${same.join(', ')}`)
  // And the control's own control: a deliberately identical pair must be
  // REPORTED as identical, so a green run above cannot come from the
  // comparison silently matching nothing.
  const fakeFree = { ...paid, tier: 'free' }
  const detected = Object.keys(paid).filter((k) => k !== 'tier' && fakeFree[k] === paid[k])
  assert.ok(detected.length > 0, 'the comparison itself must be able to see a copied table')
})

check('a free deployment stays inside the platform ceilings it is sized against', async () => {
  const free = PLAN_LIMITS_BY_TIER.free
  // Free: 50 EXTERNAL subrequests per invocation. A backup asset costs an R2
  // get() + put(); a reset image delete costs one delete.
  assert.ok(free.maxAssetsPerBackup * 2 <= 50, 'a free backup run must fit the 50-subrequest ceiling')
  assert.ok(free.maxImageDeletesPerReset <= 50, 'a free reset image sweep must fit the 50-subrequest ceiling')
  assert.equal(free.d1MaxDatabaseBytes, 500 * 1024 * 1024)
  assert.equal(free.scheduledBackupEnabled, false, 'a full D1 backup cannot run inside a 10ms cron invocation')
  // The payment-method rename scans every sale, one D1 call per page. About
  // 20 calls go to auth, settings, the revision snapshot, the write batch and
  // the audit read-back; the rest is the scan. 100,000 sales is more than six
  // times the shop's ~16k, and must still fit.
  assert.ok(Math.ceil(100_000 / free.paymentMethodScanPageSize) + 20 <= free.d1QueriesPerInvocation,
    'a free payment-method rename over 100,000 sales must fit the 50-call ceiling')
  assert.ok(Math.ceil(16_000 / PLAN_LIMITS_BY_TIER.paid.paymentMethodScanPageSize) + 20 > free.d1QueriesPerInvocation,
    'control: the PAID page would not fit the Free ceiling (that is why the page is a plan field)')
})

// 6.0.1048 (owner rule, 3 Nov): a Free-sized number is a field here, never a literal at the call site. The switch/epoch memo was one.
check('the switch/epoch memo is a plan field with no literal left at its call sites', async () => {
  const read = (...parts) => fs.readFileSync(path.join(cloudflareRoot, ...parts), 'utf8').replace(/\r\n/g, '\n')
  assert.equal(PLAN_LIMITS_BY_TIER.free.readSwitchMemoSeconds, 15)
  assert.equal(PLAN_LIMITS_BY_TIER.paid.readSwitchMemoSeconds, 5)
  const switches = read('src', 'lib', 'readSwitches.ts')
  assert.match(switches, /getPlanLimits\(env\)\.readSwitchMemoSeconds/, 'the module reads the plan field')
  assert.doesNotMatch(switches, /READ_SWITCH_MEMO_MS|ttlMs\s*=\s*[0-9]|MEMO_MS\s*=\s*[0-9]/, 'no bare window left in the module')
  assert.match(read('src', 'lib', 'dataEpoch.ts'), /readSwitchMemoMs\(env\) \+ EPOCH_SETTLE_MARGIN_MS/, 'the restore settle follows the plan window')
  assert.match(read('src', 'routes', 'runtime.ts'), /memoSeconds: getPlanLimits\(env\)\.readSwitchMemoSeconds/, 'the listing reports the plan window')
})

// The browser cannot read the plan, so its two windows are sized from the LARGEST server memo (Free). This keeps them honest.
check('the client windows cover the longest server memo: the echo window outlasts memo + settle, the signal lifetime is three memos', async () => {
  const frontend = (...parts) => fs.readFileSync(path.join(cloudflareRoot, '..', 'frontend', 'src', 'api', ...parts), 'utf8')
  const number = (source, name) => Number(new RegExp(`${name} = ([0-9_]+)`).exec(source)[1].replace(/_/g, ''))
  const longest = Math.max(...Object.values(PLAN_LIMITS_BY_TIER).map((limits) => limits.readSwitchMemoSeconds)) * 1000
  assert.equal(longest, PLAN_LIMITS_BY_TIER.free.readSwitchMemoSeconds * 1000, 'Free holds the longest memo; the client windows are sized from it')
  const echo = number(frontend('dataEpoch.ts'), 'ECHO_WINDOW_MS')
  const signal = number(frontend('serverSignals.ts'), 'SIGNAL_TTL_MS')
  assert.ok(echo >= 2 * longest, `ECHO_WINDOW_MS ${echo} must cover memo + settle (2 x ${longest})`)
  assert.ok(signal >= 3 * longest, `SIGNAL_TTL_MS ${signal} must cover three memos (${3 * longest})`)
})

// 6.0.1048 review B2: a restore and a forced clear wait one memo period (epochSettleMs) before they release writes. On Free that is the
// longest request the app makes on purpose, and the browser must not give up on it.
check('the restore and forced-clear requests outlast the Free settle with room to spare (computed from the plan, not a literal)', async () => {
  const frontend = (...parts) => fs.readFileSync(path.join(cloudflareRoot, '..', 'frontend', 'src', 'api', ...parts), 'utf8').replace(/\r\n/g, '\n')
  const margin = Number(/EPOCH_SETTLE_MARGIN_MS = ([0-9_]+)/.exec(fs.readFileSync(path.join(cloudflareRoot, 'src', 'lib', 'dataEpoch.ts'), 'utf8'))[1].replace(/_/g, ''))
  const freeSettle = PLAN_LIMITS_BY_TIER.free.readSwitchMemoSeconds * 1000 + margin
  const timeout = Number(/export const WRITE_REQUEST_TIMEOUT_MS = ([0-9_]+)/.exec(frontend('http.ts'))[1].replace(/_/g, ''))
  assert.ok(freeSettle > 15_000, 'the Free settle is the figure the review measured (about 16 s)')
  assert.ok(timeout > freeSettle, `WRITE_REQUEST_TIMEOUT_MS ${timeout} must exceed the Free settle ${freeSettle}`)
  assert.ok(timeout >= 2 * freeSettle, `and leave room for the password check, the epoch write and the release: at least 2 x ${freeSettle}`)
  const sync = Number(/REQUEST_TIMEOUT_MS: ([0-9_]+)/.exec(fs.readFileSync(path.join(cloudflareRoot, '..', 'frontend', 'src', 'constants.ts'), 'utf8'))[1].replace(/_/g, ''))
  assert.ok(sync < freeSettle, 'control: the ordinary request timeout IS shorter than the settle, which is why these two calls must not use it')
  const jobs = frontend('systemJobs.ts')
  assert.match(jobs, /'\/api\/backups\/maintenance\/clear', \{ force: true, currentPassword \}, WRITE_REQUEST_TIMEOUT_MS\)/, 'the forced clear')
  // The restore takes the ten minutes of a long action: it works for as long as its request stays open.
  assert.match(jobs, /type: 'import-folder',[\s\S]*?\}, LONG_SYSTEM_ACTION_TIMEOUT_MS\)/, 'the restore')
})

// 6.0.1048 (delta review): the Backup page races the restore request against a timer of its own (withLoaderTimeout). On Free the server
// answers after 16 s or more, so that timer must be at least the transport timeout, which is at least twice the Free settle. The numbers are
// resolved from the sources (a constant may be written as another constant plus a margin), never retyped here.
check('the Backup page does not give up on a restore before the transport does: UI race >= transport >= 2 x the Free settle', async () => {
  const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8').replace(/\r\n/g, '\n')
  const frontend = path.join(cloudflareRoot, '..', 'frontend', 'src')
  const sources = [
    read(frontend, 'components', 'utils-settings', 'Backup.tsx'),
    read(frontend, 'api', 'systemJobs.ts'),
    read(frontend, 'api', 'http.ts'),
    read(frontend, 'constants.ts'),
  ]
  const resolve = (name, depth = 0) => {
    assert.ok(depth < 6, `${name}: constant chain too deep`)
    for (const source of sources) {
      const match = new RegExp(`(?:export )?const ${name}(?::[^=]+)? = ([^\\n]+)`).exec(source)
      if (!match) continue
      const expression = match[1].replace(/\/\/.*$/, '').trim()
      const product = (term) => term.split('*').map((factor) => factor.trim()).reduce((value, factor) => value * (/^[0-9_]+$/.test(factor) ? Number(factor.replace(/_/g, '')) : resolve(factor, depth + 1)), 1)
      return expression.split('+').reduce((sum, term) => sum + product(term), 0)
    }
    throw new Error(`constant ${name} not found`)
  }
  const call = /'Queue backup restore',\s*([A-Za-z_]+),?\s*\)/.exec(sources[0])
  assert.ok(call, 'the restore call in Backup.tsx is found')
  const uiRace = resolve(call[1])
  const transport = resolve('LONG_SYSTEM_ACTION_TIMEOUT_MS')
  const margin = Number(/EPOCH_SETTLE_MARGIN_MS = ([0-9_]+)/.exec(read(cloudflareRoot, 'src', 'lib', 'dataEpoch.ts'))[1].replace(/_/g, ''))
  const freeSettle = PLAN_LIMITS_BY_TIER.free.readSwitchMemoSeconds * 1000 + margin
  assert.ok(uiRace >= transport, `the restore's UI race (${call[1]} = ${uiRace}) must be at least the transport timeout (${transport}), or the page says "took longer" for a restore that succeeds`)
  assert.ok(transport >= 2 * freeSettle, `the transport timeout ${transport} must be at least twice the Free settle ${freeSettle}`)
})

// Free's per-invocation D1 budget. The D1 limits page (updated 24 Oct 2026)
// says 1000 (Paid) / 50 (Free) QUERIES per invocation and that a db.batch() is
// ONE query. The Workers page's 1,000 internal-services figure does not
// override it, so Free stays 50 (a 27 Oct change to 900 was reverted). The unit
// is calls: see scripts/test-call-counting-pure.cjs.
check('free d1QueriesPerInvocation is the D1 page figure, 50 calls', async () => {
  assert.equal(PLAN_LIMITS_BY_TIER.free.d1QueriesPerInvocation, 50)
  assert.equal(PLAN_LIMITS_BY_TIER.paid.d1QueriesPerInvocation, 1000)
})

check('no test or harness keeps its own literal copy of a plan query budget', async () => {
  const scripts = path.join(cloudflareRoot, 'scripts')
  const files = [
    ...fs.readdirSync(scripts).filter((n) => /^test-.*\.cjs$/.test(n)).map((n) => path.join(scripts, n)),
    ...fs.readdirSync(path.join(scripts, 'harness')).filter((n) => n.endsWith('.cjs')).map((n) => path.join(scripts, 'harness', n)),
  ]
  const literal = /\b(?:FREE|PAID)_QUERY_LIMIT\s*=\s*\d/
  const offenders = files.filter((f) => literal.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(scripts, f))
  assert.deepEqual(offenders, [], 'read the budget from harness/plan_query_limits.cjs, which reads planTier.ts')
  const helper = require(path.join(scripts, 'harness', 'plan_query_limits.cjs'))
  assert.equal(helper.FREE_QUERY_LIMIT, PLAN_LIMITS_BY_TIER.free.d1QueriesPerInvocation)
  assert.equal(helper.PAID_QUERY_LIMIT, PLAN_LIMITS_BY_TIER.paid.d1QueriesPerInvocation)
})

check('Inventory Check bounds come from the plan: no numeric literal caps the lines per product or the ids of a list read', async () => {
  const sessions = fs.readFileSync(path.join(__dirname, '../src/lib/inventoryCheckSessions.ts'), 'utf8')
  const list = fs.readFileSync(path.join(__dirname, '../src/lib/inventoryCheckList.ts'), 'utf8')
  assert.ok(!/LOT_LINES_PER_PRODUCT\s*=\s*\d/.test(sessions), 'the per-product line cap is the plan field')
  assert.ok(sessions.includes('line.lots.length > perProduct'), 'and it is what the writer compares against')
  assert.ok(!/ids\.length\s*>\s*\d/.test(list), 'the ids of a /list read are bounded by the plan, not by a literal')
  assert.ok(list.includes('ids.length > options.maxIds'))
  // the negative pins must be able to fire: the same patterns match the literal forms they forbid
  assert.ok(/LOT_LINES_PER_PRODUCT\s*=\s*\d/.test('const LOT_LINES_PER_PRODUCT = 50') && /ids\.length\s*>\s*\d/.test('ids.length > 100'), 'the control: both patterns match what they forbid')
  const free = limitsFresh({ PLAN_TIER: 'free' }), paid = limitsFresh({ PLAN_TIER: 'paid' })
  assert.deepEqual([free.inventoryCheckLotLinesPerProduct, paid.inventoryCheckLotLinesPerProduct], [50, 100])
  // 15 Nov: the products of one count submission are a plan number too (the JavaScript of the request grows with them: scripts/measure-inventory-check-submission-cpu.cjs), compared in the writer and sent to the page.
  assert.ok(sessions.includes('body.lines.length > options.maxProducts'), 'the writer compares the products with the plan field')
  assert.deepEqual([free.inventoryCheckProductsPerSubmission, paid.inventoryCheckProductsPerSubmission], [40, 500])
})

check('the bell section lifetime is a plan field the follow-up arithmetic bounds: L + slack + jitter + merge window + 8 s read must stay within the 5 minutes the owner allowed (L <= 246), 245 s on both tiers', async () => {
  const followUp = fs.readFileSync(path.join(cloudflareRoot, '..', 'frontend', 'src', 'api', 'bellFollowUp.ts'), 'utf8')
  const constantMs = (name) => {
    const found = new RegExp('export const ' + name + '\\s*=\\s*([0-9_]+)').exec(followUp)
    assert.ok(found, name + ' must be an exported number in frontend/src/api/bellFollowUp.ts (renamed or removed?)')
    return Number(found[1].replace(/_/g, '')) / 1000
  }
  const SLACK_S = constantMs('BELL_FOLLOW_UP_SLACK_MS'), JITTER_S = constantMs('BELL_FOLLOW_UP_JITTER_MS'), MERGE_S = constantMs('BELL_EVENT_MERGE_MS')
  const READ_LIMIT_S = 8, OWNER_LIMIT_S = 300
  const ceiling = OWNER_LIMIT_S - SLACK_S - JITTER_S - MERGE_S - READ_LIMIT_S
  assert.equal(ceiling, 246, 'the highest allowed lifetime is 300 - ' + SLACK_S + ' - ' + JITTER_S + ' - ' + MERGE_S + ' - ' + READ_LIMIT_S + ' = ' + ceiling + ' (a dropped term would give 247)')
  for (const tier of ['free', 'paid']) {
    const seconds = PLAN_LIMITS_BY_TIER[tier].notificationSectionCacheSeconds
    const worst = seconds + SLACK_S + JITTER_S + MERGE_S + READ_LIMIT_S
    assert.ok(Number.isInteger(seconds) && seconds > 0 && worst <= OWNER_LIMIT_S, tier + ' lifetime ' + seconds + ' s: ' + seconds + ' + ' + SLACK_S + ' + ' + JITTER_S + ' + ' + MERGE_S + ' + ' + READ_LIMIT_S + ' = ' + worst + ' s must be <= ' + OWNER_LIMIT_S + ' s (the bell is at most 5 minutes old), so the field must be 1..' + ceiling)
  }
  assert.equal(PLAN_LIMITS_BY_TIER.free.notificationSectionCacheSeconds, 245)
  assert.equal(PLAN_LIMITS_BY_TIER.paid.notificationSectionCacheSeconds, 245)
})

check('planTier.ts imports nothing at runtime', async () => {
  const source = fs.readFileSync(path.join(cloudflareRoot, 'src', 'lib', 'planTier.ts'), 'utf8')
  const imports = source.match(/^import .*$/gm) || []
  assert.deepEqual(imports, ["import type { Env } from '../index'"],
    'a runtime import here would make every harness that loads a limit-reading module need a new stub')
  // loadPlanTier() above throws on any require(), so a green run is itself
  // the second, independent proof.
})

async function main() {
  for (const { name, fn } of tests) {
    try {
      await fn()
      console.log('PASS', name)
      passed++
    } catch (e) {
      console.log('FAIL', name, '-', e.message)
      process.exitCode = 1
    }
  }
  console.log(`\n${passed} check(s) passed.`)
  if (process.exitCode) console.log('SOME CHECKS FAILED')
}

void main()
