'use strict'
// A stand-in for lib/salesDailyRowStore.ts in the cron tests whose kernel is a FAKE (a payload of two keys, not a real day): their subject is the claim / commit / reconcile
// protocol, and a fake payload cannot be turned into day rows. The commit is the 0308 commit plus ten harmless reads, so a commit batch holds as many statements as the real
// store's (SALES_DAY_COMMIT_STATEMENTS_MAX) and costs the same ONE D1 call: the budget tests can no longer hide a charge per statement. The stored rows always match. The real
// row store, with real kernel output, is proved by test-sales-daily-day-rows-native.cjs.
const STATEMENTS = 11

function rowStoreStub(T) {
  return {
    SALES_DAY_COMMIT_STATEMENTS_MAX: STATEMENTS,
    salesDailyCommitStatements: (commit, maxPayloadBytes) => [
      T.commitStatement(commit, maxPayloadBytes),
      ...Array.from({ length: STATEMENTS - 1 }, () => ({ sql: 'SELECT 1 AS filler WHERE @day IS NOT NULL', params: { day: commit.day } })),
    ],
    salesDailyCommitRefusal: (day, computed, maxPayloadBytes) => T.commitStatement({ day, claimGen: 0, computed, epoch: '', kernel: 0, nowIso: '' }, maxPayloadBytes).params.refusal || null,
    salesDailyStoredRowsStatement: (day) => ({ sql: 'SELECT 1 AS k WHERE 0 AND @day IS NOT NULL', params: { day } }),
    salesDailyStoredRowsDiffer: () => [],
  }
}
module.exports = { rowStoreStub }
