import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { entityFieldLabel, entityFieldValue, reviewSummaryText } from '../src/utils/entityRecords.ts'

const km = JSON.parse(readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>
const label = (key: string, fallback: string) => km[key] ?? fallback

// Stored 01:22 UTC is 08:22 in the shop.
assert.equal(entityFieldValue('reviewed_at', '2027-01-02 01:22:10', label), '02/01/2027 08:22')
assert.equal(entityFieldValue('answer.reviewed_at', '2027-01-01T18:05:00Z', label), '02/01/2027 01:05')
assert.equal(entityFieldValue('note', '2027-01-02 01:22:10', label), '2027-01-02 01:22:10')

assert.equal(reviewSummaryText('Delete fee #1: Ice (other); USD 2', label), `${km.review_delete_expense} #1: Ice (other); USD 2`)
assert.equal(reviewSummaryText('Update product #4', label), 'Update product #4')
assert.equal(entityFieldLabel('fee', label), km.expense)
assert.match(readFileSync(new URL('../src/components/review/ReviewQueue.tsx', import.meta.url), 'utf8'), /reviewSummaryText\(row\.summary \|\| '', tr\)/)
console.log('PASS auditShopTimeAndReviewWords')
