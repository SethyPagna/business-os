'use strict'
// A stand-in for lib/salesDailyRowStore.ts in the cron tests whose kernel is a FAKE (a payload of two keys, not a real day): their subject is the claim / commit / reconcile
// protocol, and a fake payload cannot be turned into day rows. The commit is the 0308 commit alone and the stored rows always match. The real row store, with real kernel
// output, is proved by test-sales-daily-day-rows-native.cjs.
function rowStoreStub(T) {
  return {
    SALES_DAY_COMMIT_STATEMENTS_MAX: 1,
    salesDailyCommitStatements: (commit, maxPayloadBytes) => [T.commitStatement(commit, maxPayloadBytes)],
    salesDailyStoredRowsStatement: (day) => ({ sql: 'SELECT 1 AS k WHERE 0 AND @day IS NOT NULL', params: { day } }),
    salesDailyStoredRowsDiffer: () => [],
  }
}
module.exports = { rowStoreStub }
