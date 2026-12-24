// What a request for a shop may hold. The public door and the owner's approval use the same rules.
import { PLAN_DEFINITION } from '../../src/lib/planDefinition.generated'

export const FIELDS = ['request_key', 'shop_name', 'address', 'contact_name', 'phone', 'plan', 'language'] as const
export type ShopRequest = Record<(typeof FIELDS)[number], string>
export type Parsed =
  | { code: 'ok'; values: ShopRequest }
  | { code: 'bad_request' }
  | { code: 'invalid'; fields: Partial<Record<keyof ShopRequest, string>> }
type Checked = { value: string; reason: null } | { value: ''; reason: string }

const ADDRESS = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/
const RESERVED = ('admin api app www home flexos khshop console platform scheduler market marketplace shop shops login signin '
  + 'signup account accounts support help mail status security billing pay test staging demo sample static assets cdn').split(' ')

// Two addresses that read alike share one key, so neither can pass for the other.
export const addressKey = (address: string): string => address.replace(/-/g, '')
  .replace(/[01i358]/g, (char) => ({ 0: 'o', 1: 'l', i: 'l', 3: 'e', 5: 's', 8: 'b' })[char]!)
  .replace(/rn/g, 'm').replace(/vv/g, 'w')

// Reserved words are judged harder than two shops' addresses: more letters read alike.
const wordKey = (text: string): string => addressKey(text).replace(/4/g, 'a').replace(/cl/g, 'd').replace(/nn/g, 'm')
// A staff word with a number or a plural "s" after it still reads as the word.
const readings = (text: string): string[] => {
  const bare = wordKey(text.replace(/[0-9]+$/, ''))
  return [wordKey(text), bare, bare.replace(/s$/, '')]
}

const RESERVED_KEYS = new Set(RESERVED.map(wordKey))
// Refused as any part of an address; the other reserved words only as the whole of it.
const STAFF_KEYS = new Set(['admin', 'login', 'signin', 'support'].map(wordKey))
// Ours count in one part, or across hyphens at the start only: "dara-kh-shop" is a shop's own name.
const PLATFORM_KEYS = ['flexos', 'khshop', 'businessos'].map(wordKey)
const ADMIN_KEY = wordKey('admin')

function looksReserved(address: string): boolean {
  const parts = address.split('-')
  // Neighbouring parts are also read as one word, so a hyphen does not hide "flex-os".
  const runs = parts.flatMap((_, from) => parts.slice(from).map((__, more) => parts.slice(from, from + more + 1).join('')))
  return RESERVED_KEYS.has(wordKey(address))
    || runs.some((run) => readings(run).some((key) => STAFF_KEYS.has(key)))
    || [address, ...parts].some((text) => readings(text).some((key) => key.endsWith(ADMIN_KEY)))
    || parts.some((part) => [ADMIN_KEY, ...PLATFORM_KEYS].some((start) => wordKey(part).startsWith(start)))
    || parts.some((_, end) => PLATFORM_KEYS.includes(wordKey(parts.slice(0, end + 1).join(''))))
}
const ok = (value: string): Checked => ({ value, reason: null })
const no = (reason: string): Checked => ({ value: '', reason })

export function checkAddress(raw: string): Checked {
  const address = raw.trim().toLowerCase()
  if (address.length < 3 || address.length > 30 || !ADDRESS.test(address)) return no('address_rule')
  return looksReserved(address) ? no('address_reserved') : ok(address)
}

// Control and direction-changing characters are refused; the zero-width joiners stay, Khmer needs them.
const FORBIDDEN = /[\p{Cc}\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/u

export function checkText(raw: string, min: number, max: number): Checked {
  const text = raw.normalize('NFC').replace(/\s+/g, ' ').trim()
  if (FORBIDDEN.test(text)) return no('invalid_characters')
  const length = [...text].length
  if (length < min) return no('required')
  return length > max ? no('too_long') : ok(text)
}

// A name needs something a person can read: a letter or a number that is not an invisible filler.
function checkName(raw: string): Checked {
  const checked = checkText(raw, 1, 60)
  if (checked.reason) return checked
  return /[\p{L}\p{N}]/u.test(checked.value.replace(/\p{Default_Ignorable_Code_Point}/gu, '')) ? checked : no('required')
}

const PHONE = /^\+?\d{8,15}$/

// One number is stored one way. These shops are in Cambodia, so a leading 0 or a bare 855 is its
// code; another country's 00 prefix, or no prefix at all, is kept as typed.
function oneSpelling(phone: string): string {
  if (phone.startsWith('00855')) return `+${phone.slice(2)}`
  if (/^00[1-9]/.test(phone)) return phone
  if (phone.startsWith('0')) return `+855${phone.slice(1)}`
  return /^855\d{8,}$/.test(phone) ? `+${phone}` : phone
}

export function checkPhone(raw: string): Checked {
  const typed = raw.replace(/[០-៩]/g, (digit) => String(digit.charCodeAt(0) - 0x17e0)).replace(/[\s\-.()[\]]/g, '')
  const phone = PHONE.test(typed) ? oneSpelling(typed) : ''
  return PHONE.test(phone) ? ok(phone) : no('phone_rule')
}

export const checkPlan = (raw: string): Checked => (PLAN_DEFINITION.plans.some((p) => p.key === raw) ? ok(raw) : no('plan_unknown'))

const REQUEST_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function parseShopRequest(raw: unknown): Parsed {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { code: 'bad_request' }
  const input = raw as Record<string, unknown>
  if (Object.keys(input).length !== FIELDS.length
    || !FIELDS.every((field) => Object.prototype.hasOwnProperty.call(input, field) && typeof input[field] === 'string')) {
    return { code: 'bad_request' }
  }
  const sent = input as ShopRequest
  if (!REQUEST_KEY.test(sent.request_key)) return { code: 'bad_request' }
  const checked: Record<Exclude<keyof ShopRequest, 'request_key'>, Checked> = {
    shop_name: checkName(sent.shop_name),
    address: checkAddress(sent.address),
    contact_name: checkName(sent.contact_name),
    phone: checkPhone(sent.phone),
    plan: checkPlan(sent.plan),
    language: sent.language === 'en' || sent.language === 'km' ? ok(sent.language) : no('language_unknown'),
  }
  const fields: Partial<Record<keyof ShopRequest, string>> = {}
  const values = { request_key: sent.request_key } as ShopRequest
  for (const [field, result] of Object.entries(checked) as [keyof ShopRequest, Checked][]) {
    if (result.reason) fields[field] = result.reason
    else values[field] = result.value
  }
  return Object.keys(fields).length ? { code: 'invalid', fields } : { code: 'ok', values }
}
