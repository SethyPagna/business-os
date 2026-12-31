// A failed sign-in reads as one plain line in the Audit Log, in English and Khmer (utils/failedSignIn.ts), and its opened
// row lists the places. Before this, the page would have shown field names and raw UTC times.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { auditActionLabel } from '../src/utils/auditVocabulary.ts'
import {
  failedSignInOtherTries, failedSignInPlaceText, failedSignInReasons, failedSignInSummary, parseFailedSignIn, FAILED_SIGN_IN_ACTION, FAILED_SIGN_IN_MAX_TRIES,
} from '../src/utils/failedSignIn.ts'

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const packs = { en: JSON.parse(read('../src/lang/en.json')), km: JSON.parse(read('../src/lang/km.json')) } as Record<'en' | 'km', Record<string, string>>
// A missing key must fail here, not fall back to English on a Khmer screen.
const labelFor = (language: 'en' | 'km') => (key: string): string => {
  assert.equal(typeof packs[language][key], 'string', `${language}.json has no ${key}`)
  return packs[language][key]
}

const details = (extra: Record<string, unknown> = {}): string => JSON.stringify({
  username: 'dara', account: 'active', tries: 7, wrong_password: 5, wrong_code: 2, google_not_linked: 0,
  first_try_at: '2026-12-27T07:00:00.000Z', last_try_at: '2026-12-27T07:30:00.000Z',
  places: [
    { network: '198.51.100.7', country: 'KH', device: 'Chrome on Windows', tries: 4, last_try_at: '2026-12-27T07:10:00.000Z' },
    { network: '2001:db8:1:2::/64', country: null, device: 'Safari on iOS (iPhone)', tries: 1, last_try_at: '2026-12-27T07:30:00.000Z' },
  ],
  ...extra,
})
const parsed = (extra?: Record<string, unknown>) => {
  const record = parseFailedSignIn('login_failed', details(extra))
  assert.ok(record)
  return record
}

assert.equal(auditActionLabel(FAILED_SIGN_IN_ACTION, labelFor('en')), 'Failed sign-in')
assert.equal(auditActionLabel(FAILED_SIGN_IN_ACTION, labelFor('km')), packs.km.login_failed)

// Who, how often, and the LATEST place.
assert.equal(failedSignInSummary(parsed(), labelFor('en')), 'dara · Tries: 7 · Safari on iOS (iPhone) · 2001:db8:1:2::/64')
assert.equal(failedSignInSummary(parsed({ username: null, account: 'none' }), labelFor('en')).split(' · ')[0], 'No matching account')
assert.equal(failedSignInSummary(parsed({ account: 'off' }), labelFor('en')).split(' · ')[0], 'dara (account is off)')
assert.equal(failedSignInPlaceText(parsed().places[0]), 'Chrome on Windows · 198.51.100.7 · KH')

// A count of zero is not listed; tries beyond the kept places are, so the numbers add up.
assert.deepEqual(failedSignInReasons(parsed(), labelFor('en')), ['Wrong password: 5', 'Wrong code: 2'])
assert.equal(failedSignInOtherTries(parsed()), 2)

// A line that stopped being written says "or more".
assert.ok(failedSignInSummary(parsed({ tries: FAILED_SIGN_IN_MAX_TRIES }), labelFor('en')).includes('Tries: 200+'))
const worker = read('../../cloudflare/src/lib/signInFailureLog.ts')
assert.equal(Number(/SIGN_IN_FAILURE_MAX_TRIES = (\d+)/.exec(worker)?.[1]), FAILED_SIGN_IN_MAX_TRIES)
for (const field of ['username', 'account', 'tries', 'wrong_password', 'wrong_code', 'google_not_linked', 'places', 'network', 'country', 'device', 'last_try_at']) {
  assert.ok(new RegExp(`\\b${field}\\b`).test(worker), `the Worker writes ${field}`)
}

// Khmer screens hold no English words around the counts.
const khmer = [failedSignInSummary(parsed({ places: [], account: 'off' }), labelFor('km')), ...failedSignInReasons(parsed({ google_not_linked: 1 }), labelFor('km')), labelFor('km')('failed_sign_in_other_places')].join(' ')
assert.ok(!/[A-Za-z]/.test(khmer.replace(/dara|Google/g, '')), khmer)

// Another action, or a broken row, falls back to the page's usual text.
assert.equal(parseFailedSignIn('login', details()), null)
assert.equal(parseFailedSignIn('login_failed', 'not json'), null)
assert.equal(parseFailedSignIn('login_failed', null), null)

// The page uses it in the list, the opened row and the export.
const page = read('../src/components/utils-settings/AuditLog.tsx')
assert.equal((page.match(/readableSummary\([a-zA-Z]+, vocab, fmtUSD\)/g) || []).length, 3)
assert.ok(page.includes('<FailedSignInLines record={failedSignIn}'))

console.log('PASS failed sign-in row')
