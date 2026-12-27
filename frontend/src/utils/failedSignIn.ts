// A failed sign-in in the Audit Log: one line per account and hour (cloudflare/src/lib/signInFailureLog.ts).
// It reads the recorded counts and places as short sentences instead of field names and raw UTC times.
import type { LabelFn } from './auditVocabulary.ts'

export const FAILED_SIGN_IN_ACTION = 'login_failed'
// The Worker stops writing a line here (SIGN_IN_FAILURE_MAX_TRIES), so this count means "or more".
export const FAILED_SIGN_IN_MAX_TRIES = 200

export interface FailedSignInPlace {
  network: string
  country: string
  device: string
  tries: number
  lastTryAt: string
}

export interface FailedSignInRecord {
  who: string
  account: 'active' | 'off' | 'none'
  tries: number
  wrongPassword: number
  wrongCode: number
  googleNotLinked: number
  places: FailedSignInPlace[]
}

const count = (value: unknown): number => {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0
}
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

export function parseFailedSignIn(action: unknown, details: unknown): FailedSignInRecord | null {
  if (String(action ?? '').toLowerCase() !== FAILED_SIGN_IN_ACTION || typeof details !== 'string') return null
  try {
    const raw = JSON.parse(details) as Record<string, unknown>
    if (!raw || typeof raw !== 'object') return null
    const places = Array.isArray(raw.places) ? raw.places as Array<Record<string, unknown>> : []
    return {
      who: text(raw.username),
      account: raw.account === 'active' || raw.account === 'off' ? raw.account : 'none',
      tries: count(raw.tries),
      wrongPassword: count(raw.wrong_password),
      wrongCode: count(raw.wrong_code),
      googleNotLinked: count(raw.google_not_linked),
      places: places.filter((place) => place && typeof place === 'object').map((place) => ({
        network: text(place.network),
        country: text(place.country),
        device: text(place.device),
        tries: count(place.tries),
        lastTryAt: text(place.last_try_at),
      })),
    }
  } catch {
    return null
  }
}

const withCount = (label: LabelFn, key: string, fallback: string, value: number): string => (
  label(key, fallback).replace('{count}', `${value}${key === 'failed_sign_in_tries' && value >= FAILED_SIGN_IN_MAX_TRIES ? '+' : ''}`)
)

/** The account tried, or that the name typed matches no account. */
export function failedSignInWho(record: FailedSignInRecord, label: LabelFn): string {
  if (record.account === 'none' || !record.who) return label('failed_sign_in_no_account', 'No matching account')
  return record.account === 'off' ? `${record.who} (${label('failed_sign_in_account_off', 'account is off')})` : record.who
}

/** Where one group of tries came from: device, network, country. */
export function failedSignInPlaceText(place: FailedSignInPlace): string {
  return [place.device, place.network, place.country].filter(Boolean).join(' · ')
}

/** The row's one line. */
export function failedSignInSummary(record: FailedSignInRecord, label: LabelFn): string {
  const latest = [...record.places].sort((left, right) => right.lastTryAt.localeCompare(left.lastTryAt))[0]
  return [
    failedSignInWho(record, label),
    withCount(label, 'failed_sign_in_tries', 'Tries: {count}', record.tries),
    latest ? failedSignInPlaceText(latest) : '',
  ].filter(Boolean).join(' · ')
}

/** What went wrong, each with its count; a count of zero is left out. */
export function failedSignInReasons(record: FailedSignInRecord, label: LabelFn): string[] {
  const reasons: Array<[string, string, number]> = [
    ['failed_sign_in_wrong_password', 'Wrong password: {count}', record.wrongPassword],
    ['failed_sign_in_wrong_code', 'Wrong code: {count}', record.wrongCode],
    ['failed_sign_in_google', 'Google account not linked: {count}', record.googleNotLinked],
  ]
  return reasons.filter(([, , value]) => value > 0).map(([key, fallback, value]) => withCount(label, key, fallback, value))
}

/** Tries from places beyond the ones the line keeps. */
export function failedSignInOtherTries(record: FailedSignInRecord): number {
  return Math.max(0, record.tries - record.places.reduce((sum, place) => sum + place.tries, 0))
}

export const failedSignInTriesText = (tries: number, label: LabelFn): string => withCount(label, 'failed_sign_in_tries', 'Tries: {count}', tries)
