// The shop's own accounts on the website (Facebook, Telegram, a phone number, ...): one ordered list with any number per app, and the one
// rule for every link in it. Not the customers' sign-in accounts (cloudflare/src/lib/portalAccounts.ts).
//
// This file exists twice, letter for letter, because the two packages share no import: cloudflare/src/lib/portalSocialAccounts.ts and
// frontend/src/components/catalog/portalSocialAccounts.ts. test-portal-social-accounts-pure.cjs fails when they differ.
//
// Stored in the settings row SOCIAL_ACCOUNTS_KEY as { rev, items }. A shop without that row still has the older fields, one account per app
// (OLD_FIELDS). Saving the list also writes the first shown account of each app into them, so a page or a server from before the list shows
// that one; `rev` counts the saves, so a list edited from an older copy is refused instead of replacing newer accounts.

export const SOCIAL_ACCOUNTS_KEY = 'customer_portal_social_accounts'
export const MAX_SOCIAL_ACCOUNTS = 40
export const MAX_ACCOUNT_NAME_LENGTH = 60
export const MAX_ACCOUNT_LINK_LENGTH = 500

/** 'page' is a place to look at (information), 'chat' is a way to reach the shop. The owner keeps the two apart. */
export type AccountUse = 'page' | 'chat'
export type AccountApp = 'facebook' | 'instagram' | 'tiktok' | 'telegram' | 'website' | 'messenger' | 'whatsapp' | 'phone'
export type SocialAccount = { id: string; use: AccountUse; app: AccountApp; name: string; link: string; hidden?: true }
export type SocialAccountList = { rev: number; items: SocialAccount[] }
export type AccountProblem = 'link_missing' | 'link_https' | 'link_app' | 'link_long' | 'phone' | 'name_long' | 'twice' | 'too_many' | 'shape'

export const ACCOUNT_APPS: Readonly<Record<AccountUse, readonly AccountApp[]>> = {
  page: ['facebook', 'instagram', 'tiktok', 'telegram', 'website'],
  chat: ['phone', 'messenger', 'telegram', 'whatsapp', 'instagram'],
}

type LinkResult = { link: string; problem?: undefined } | { link?: undefined; problem: AccountProblem }
const refused = (problem: AccountProblem): LinkResult => ({ problem })
const accepted = (link: string): LinkResult => (link.length > MAX_ACCOUNT_LINK_LENGTH ? refused('link_long') : { link })

const APP_HOSTS: Readonly<Record<AccountApp, readonly string[]>> = {
  facebook: ['facebook.com', 'fb.com', 'fb.me'],
  messenger: ['m.me', 'messenger.com', 'facebook.com', 'fb.com'],
  instagram: ['instagram.com', 'instagr.am', 'ig.me'],
  tiktok: ['tiktok.com'],
  telegram: ['t.me', 'telegram.me', 'telegram.dog'],
  whatsapp: ['wa.me', 'whatsapp.com'],
  website: [],
  phone: [],
}
const onHost = (host: string, domains: readonly string[]): boolean => domains.some((domain) => host === domain || host.endsWith(`.${domain}`))

// First path parts that never name an account. Some of them also pass a visitor on to any other site (l.php, share.php, proxy).
const NOT_A_FACEBOOK_PAGE = new Set(['l.php', 'login', 'login.php', 'sharer', 'sharer.php', 'share.php', 'dialog', 'plugins', 'help'])
const NOT_A_MESSENGER_NAME = new Set([
  ...NOT_A_FACEBOOK_PAGE, 'share', 'pages', 'people', 'groups', 'events', 'watch', 'marketplace', 'photo', 'photo.php', 'video.php',
  'permalink.php', 'story.php', 'reel', 'reels', 'stories', 'business', 'ads', 'j', 'g', 'ch',
])
const NOT_AN_INSTAGRAM_NAME = new Set([
  'p', 'reel', 'reels', 'tv', 'stories', 'explore', 'accounts', 'direct', 'about', 'legal', 'developer', 'privacy', 'help', 'web', 'share',
])
const NOT_A_TELEGRAM_NAME = new Set([
  'c', 's', 'addstickers', 'addemoji', 'addtheme', 'share', 'proxy', 'socks', 'login', 'setlanguage', 'iv', 'bg', 'boost', 'invoice',
  'confirmphone', 'giftcode', 'nft',
])

const NAME: Readonly<Record<'facebook' | 'instagram' | 'tiktok' | 'telegram', RegExp>> = {
  facebook: /^[A-Za-z0-9._-]{2,50}$/,
  instagram: /^[A-Za-z0-9._]{1,30}$/,
  tiktok: /^[A-Za-z0-9._]{1,24}$/,
  telegram: /^[A-Za-z][A-Za-z0-9_]{3,31}$/,
}
const CODE = /^[A-Za-z0-9_-]+$/

/** One phone number as digits, with a leading + when it was typed with its country code; '' for anything else, two numbers in one box included. */
function phoneDigits(value: string): string {
  const text = value
    .replace(/^tel:/i, '')
    .replace(/[\u17E0-\u17E9]/g, (digit) => String(digit.charCodeAt(0) - 0x17e0))
    .trim()
  if (!/^[(\s]*\+?[\d\s().-]+$/.test(text)) return ''
  const international = text.includes('+')
  // "+855 (0)12 345 678": the 0 in brackets is dialled only inside the country.
  const digits = (international ? text.replace(/\(0\)/, '') : text).replace(/\D/g, '')
  if (!international && digits.startsWith('00')) return digits.length >= 8 && digits.length <= 17 ? `+${digits.slice(2)}` : ''
  return digits.length >= 6 && digits.length <= 15 ? `${international ? '+' : ''}${digits}` : ''
}

/** WhatsApp and Telegram open a number only with its country code; a number typed the local way (012 ...) is a Cambodian one. */
function internationalDigits(phone: string): string {
  if (phone.startsWith('+')) return phone.slice(1)
  return phone.startsWith('0') ? `855${phone.slice(1)}` : phone
}

/** The typed text as a web address of one of `hosts` (any host when the list is empty), or why it is not one. */
function readAddress(text: string, hosts: readonly string[]): URL | AccountProblem {
  // "shop.example:8443" is a host and a port, not a scheme.
  const scheme = /^([a-z][a-z0-9+.-]*):(?!\d)/i.exec(text)?.[1].toLowerCase()
  if (scheme && scheme !== 'https' && scheme !== 'http') return 'link_https'
  if (scheme === 'http' && !hosts.length) return 'link_https'
  let url: URL
  try {
    url = new URL(scheme ? text : `https://${text}`)
  } catch {
    return 'link_app'
  }
  if (url.username || url.password || !url.hostname.includes('.')) return 'link_app'
  return hosts.length && !onHost(url.hostname, hosts) ? 'link_app' : url
}

type NamedApp = 'facebook' | 'instagram' | 'tiktok' | 'telegram' | 'messenger'
const partsOf = (url: URL): string[] => url.pathname.split('/').filter(Boolean)
const known = (name: string, pattern: RegExp, never: ReadonlySet<string>): string => (pattern.test(name) && !never.has(name.toLowerCase()) ? name : '')

function facebookLink(url: URL): LinkResult {
  const parts = partsOf(url)
  if (!parts.length) return refused('link_missing')
  const first = parts[0].toLowerCase()
  if (NOT_A_FACEBOOK_PAGE.has(first)) return refused('link_app')
  if (first === 'profile.php') {
    const id = url.searchParams.get('id') ?? ''
    return /^\d+$/.test(id) ? accepted(`https://www.facebook.com/profile.php?id=${id}`) : refused('link_app')
  }
  return accepted(`https://${onHost(url.hostname, ['fb.me']) ? 'fb.me' : 'www.facebook.com'}/${parts.join('/')}`)
}

function messengerLink(url: URL): LinkResult {
  const parts = partsOf(url)
  if (!parts.length) return refused('link_missing')
  if (parts[0].toLowerCase() === 'profile.php') {
    const id = url.searchParams.get('id') ?? ''
    return /^\d+$/.test(id) ? accepted(`https://m.me/${id}`) : refused('link_app')
  }
  // messenger.com/t/<name> and facebook.com/messages/t/<name>
  const thread = parts.indexOf('t')
  const name = known(thread === 0 || (thread === 1 && parts[0] === 'messages') ? parts[thread + 1] ?? '' : parts[0], NAME.facebook, NOT_A_MESSENGER_NAME)
  return name ? accepted(`https://m.me/${name}`) : refused('link_app')
}

function instagramLink(use: AccountUse, url: URL): LinkResult {
  const parts = partsOf(url)
  if (!parts.length) return refused('link_missing')
  const name = known(onHost(url.hostname, ['ig.me']) && parts[0] === 'm' ? parts[1] ?? '' : parts[0], NAME.instagram, NOT_AN_INSTAGRAM_NAME)
  if (!name) return refused('link_app')
  return accepted(use === 'chat' ? `https://ig.me/m/${name}` : `https://www.instagram.com/${name}`)
}

function tiktokLink(url: URL): LinkResult {
  const [first = '', second = ''] = partsOf(url)
  if (!first) return refused('link_missing')
  if (first.startsWith('@')) return NAME.tiktok.test(first.slice(1)) ? accepted(`https://www.tiktok.com/${first}`) : refused('link_app')
  // The app's Share button gives a short code, not the name.
  if (/^v[mt]\.tiktok\.com$/.test(url.hostname) && CODE.test(first)) return accepted(`https://${url.hostname}/${first}`)
  return first === 't' && CODE.test(second) ? accepted(`https://www.tiktok.com/t/${second}`) : refused('link_app')
}

function telegramLink(url: URL): LinkResult {
  const parts = partsOf(url)
  // Telegram also writes a name as <name>.t.me.
  const inHost = /^([a-z0-9_]+)\.t\.me$/.exec(url.hostname)?.[1] ?? ''
  const own = inHost && inHost !== 'www' ? inHost : ''
  const [first = '', second = ''] = own ? [own] : parts[0] === 's' ? parts.slice(1) : parts
  if (!first) return refused('link_missing')
  if (first.startsWith('+')) return CODE.test(first.slice(1)) ? accepted(`https://t.me/${first}`) : refused('link_app')
  const folder = first.toLowerCase()
  if (folder === 'joinchat' || folder === 'addlist') return CODE.test(second) ? accepted(`https://t.me/${folder}/${second}`) : refused('link_app')
  const name = known(first, NAME.telegram, NOT_A_TELEGRAM_NAME)
  // ?direct opens the chat of a channel; every other addition is tracking.
  return name ? accepted(`https://t.me/${name}${url.searchParams.has('direct') ? '?direct' : ''}`) : refused('link_app')
}

function whatsappLink(url: URL): LinkResult {
  const [first = '', second = ''] = partsOf(url)
  if (onHost(url.hostname, ['wa.me']) && (first === 'message' || first === 'qr')) return CODE.test(second) ? accepted(`https://wa.me/${first}/${second}`) : refused('link_app')
  const typed = onHost(url.hostname, ['wa.me']) ? first : url.searchParams.get('phone') ?? ''
  if (!typed) return refused(first && first !== 'send' ? 'link_app' : 'link_missing')
  const phone = phoneDigits(typed)
  return phone ? accepted(`https://wa.me/${internationalDigits(phone)}`) : refused('link_app')
}

function websiteLink(url: URL): LinkResult {
  return accepted(url.toString().replace(/\/$/, ''))
}

/**
 * What a person typed or pasted for one account, as the one link the website uses, or why it cannot be one. Understood: a full address with or
 * without https, the phone version of a site (m.facebook.com), a name with or without "@", a phone number with spaces, brackets, +855 or Khmer
 * digits. The answer is built from the parts that name the account, so tracking codes, other sites and script links never come through.
 */
export function cleanAccountLink(use: AccountUse, app: AccountApp, value: unknown): LinkResult {
  if (!ACCOUNT_APPS[use]?.includes(app)) return refused('shape')
  if (typeof value !== 'string') return refused(value == null ? 'link_missing' : 'shape')
  // Copied numbers and links often carry invisible marks (direction, zero-width).
  const text = value.replace(/\p{Cf}/gu, '').trim()
  if (!text) return refused('link_missing')
  if (text.length > MAX_ACCOUNT_LINK_LENGTH * 4) return refused('link_long')

  const phone = app === 'phone' || app === 'whatsapp' || app === 'telegram' ? phoneDigits(text) : ''
  if (app === 'phone') return phone ? { link: phone } : refused('phone')
  if (phone) return accepted(app === 'whatsapp' ? `https://wa.me/${internationalDigits(phone)}` : `https://t.me/+${internationalDigits(phone)}`)

  if (/[\p{Cc}\s\\]/u.test(text)) return refused(app === 'whatsapp' ? 'phone' : 'link_app')
  const hosts = APP_HOSTS[app]
  const isAddress = app === 'website' || /[/:]/.test(text) || onHost(text.toLowerCase(), hosts)
  if (!isAddress) {
    if (app === 'whatsapp') return refused('phone')
    return linkOfName(use, app as NamedApp, text.replace(/^@/, ''))
  }
  const url = readAddress(text, hosts)
  if (typeof url === 'string') return refused(url)
  switch (app) {
    case 'facebook': return facebookLink(url)
    case 'messenger': return messengerLink(url)
    case 'instagram': return instagramLink(use, url)
    case 'tiktok': return tiktokLink(url)
    case 'telegram': return telegramLink(url)
    case 'whatsapp': return whatsappLink(url)
    default: return websiteLink(url)
  }
}

function linkOfName(use: AccountUse, app: NamedApp, name: string): LinkResult {
  const path = app === 'tiktok' ? `@${name}` : name
  if (!NAME[app === 'messenger' ? 'facebook' : app].test(name)) return refused('link_app')
  const host = { facebook: 'www.facebook.com', messenger: 'm.me', instagram: 'www.instagram.com', tiktok: 'www.tiktok.com', telegram: 't.me' }[app]
  return cleanAccountLink(use, app, `https://${host}/${path}`)
}

/** The name as visitors read it: one line, no hidden marks, no "@" in front. */
export function cleanAccountName(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value
    .normalize('NFC')
    .replace(/[\u200B\u2060\uFEFF\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim()
    .replace(/^@+/, '')
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const isUse = (value: unknown): value is AccountUse => value === 'page' || value === 'chat'
const ITEM_ID = /^[A-Za-z0-9_-]{1,32}$/

/** `position` is the refused account's place in the list, or -1 when the list itself is refused. */
export type AccountsCheck = { ok: true; items: SocialAccount[] } | { ok: false; problem: AccountProblem; position: number }

/** Checks a whole list and answers it with every link and name cleaned. Nothing is dropped or cut: one bad account refuses the list. */
export function checkSocialAccounts(value: unknown): AccountsCheck {
  if (!Array.isArray(value)) return { ok: false, problem: 'shape', position: -1 }
  if (value.length > MAX_SOCIAL_ACCOUNTS) return { ok: false, problem: 'too_many', position: -1 }
  const items: SocialAccount[] = []
  const ids = new Set<string>()
  const links = new Set<string>()
  for (const [position, entry] of value.entries()) {
    const refuse = (problem: AccountProblem): AccountsCheck => ({ ok: false, problem, position })
    if (!isRecord(entry) || !isUse(entry.use) || !ACCOUNT_APPS[entry.use].includes(entry.app as AccountApp)) return refuse('shape')
    if (typeof entry.id !== 'string' || !ITEM_ID.test(entry.id) || ids.has(entry.id)) return refuse('shape')
    if (entry.name !== undefined && typeof entry.name !== 'string') return refuse('shape')
    const app = entry.app as AccountApp
    const name = cleanAccountName(entry.name)
    if (Array.from(name).length > MAX_ACCOUNT_NAME_LENGTH) return refuse('name_long')
    const cleaned = cleanAccountLink(entry.use, app, entry.link)
    if (cleaned.problem) return refuse(cleaned.problem)
    const identity = accountIdentity(entry.use, app, cleaned.link)
    if (links.has(identity)) return refuse('twice')
    ids.add(entry.id)
    links.add(identity)
    items.push({ id: entry.id, use: entry.use, app, name, link: cleaned.link, ...(entry.hidden === true ? { hidden: true as const } : {}) })
  }
  return { ok: true, items }
}

function accountIdentity(use: AccountUse, app: AccountApp, link: string): string {
  return `${use}|${app}|${app === 'phone' ? internationalDigits(link) : link.toLowerCase()}`
}

export function serializeSocialAccounts(list: SocialAccountList): string {
  return JSON.stringify(list)
}

/** The stored row, or null when the shop has none (or none that can be read): then the older fields are the truth. */
export function parseSocialAccounts(stored: unknown): SocialAccountList | null {
  let parsed: unknown
  try {
    parsed = typeof stored === 'string' && stored ? JSON.parse(stored) : null
  } catch {
    return null
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.items)) return null
  const items = parsed.items.filter((entry): entry is SocialAccount => (
    isRecord(entry) && typeof entry.id === 'string' && isUse(entry.use) && ACCOUNT_APPS[entry.use].includes(entry.app as AccountApp)
    && typeof entry.name === 'string' && typeof entry.link === 'string'
  ))
  return { rev: Number.isSafeInteger(parsed.rev) && Number(parsed.rev) > 0 ? Number(parsed.rev) : 0, items }
}

// ---- the older fields: one account per app ------------------------------------------------------------------------------------------------

export type OldAccountField = { use: AccountUse; app: AccountApp; link: string; label: string; show: string; word: string; shownByDefault: boolean }
const oldField = (use: AccountUse, app: AccountApp, word: string, shownByDefault = true): OldAccountField => {
  const name = use === 'chat' ? `contact_${app}` : app
  return { use, app, link: `customer_portal_${name}`, label: `customer_portal_${name}_label`, show: `customer_portal_show_${name}`, word, shownByDefault }
}
export const OLD_ACCOUNT_FIELDS: readonly OldAccountField[] = [
  oldField('page', 'facebook', 'Facebook'),
  oldField('page', 'instagram', 'Instagram'),
  oldField('page', 'telegram', 'Telegram'),
  oldField('page', 'website', 'Website'),
  oldField('chat', 'phone', '', false),
  oldField('chat', 'messenger', 'Messenger'),
  oldField('chat', 'telegram', 'Telegram'),
  oldField('chat', 'whatsapp', 'WhatsApp', false),
  oldField('chat', 'instagram', 'Instagram'),
]
export const OLD_ACCOUNT_KEYS: ReadonlySet<string> = new Set(OLD_ACCOUNT_FIELDS.flatMap((field) => [field.link, field.label, field.show]))

type ReadField = (key: string) => unknown
const OFF = new Set(['false', '0', 'off', 'no'])
const ON = new Set(['true', '1', 'on', 'yes'])

export function oldFieldIsShown(field: OldAccountField, read: ReadField): boolean {
  const word = String(read(field.show) ?? '').trim().toLowerCase()
  return ON.has(word) || (field.shownByDefault && !OFF.has(word))
}

// A page from before the list would read any other WhatsApp link's digits as a phone number.
const readableByOldPages = (item: SocialAccount): boolean => item.app !== 'whatsapp' || /^https:\/\/wa\.me\/\d+$/.test(item.link)

/** What the older fields hold for a list: per app its first shown account, else its first hidden one switched off, else nothing. */
export function oldFieldsOf(items: readonly SocialAccount[]): Record<string, string> {
  const values: Record<string, string> = {}
  for (const field of OLD_ACCOUNT_FIELDS) {
    const own = items.filter((item) => item.use === field.use && item.app === field.app && readableByOldPages(item))
    const first = own.find((item) => !item.hidden) ?? own[0]
    values[field.link] = first?.link ?? ''
    values[field.label] = first?.name || field.word
    values[field.show] = first && !first.hidden ? 'true' : 'false'
  }
  return values
}

/**
 * The list plus any account only an older field names. Both are always written together, so that happens in one case: the older version ran
 * again for a while (a release taken back) and an account was typed there. It is kept, not lost.
 */
export function withOldFieldAccounts(items: readonly SocialAccount[], read: ReadField): SocialAccount[] {
  const all = [...items]
  for (const field of OLD_ACCOUNT_FIELDS) {
    if (!oldFieldIsShown(field, read)) continue
    const { link } = cleanAccountLink(field.use, field.app, read(field.link))
    if (!link) continue
    const identity = accountIdentity(field.use, field.app, link)
    const own = all.filter((item) => item.use === field.use && item.app === field.app)
    if (own.some((item) => accountIdentity(item.use, item.app, item.link) === identity)) continue
    const name = cleanAccountName(read(field.label))
    let id = `${field.use}-${field.app}-old`
    while (all.some((item) => item.id === id)) id += 'x'
    all.push({ id, use: field.use, app: field.app, name: name === field.word ? '' : name, link })
  }
  return all
}
