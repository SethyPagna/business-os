// Pure builders for the storefront's social links (header row, footer, About)
// and "Contact us" channels. One implementation for the live page and the
// Website Editor preview, which used to carry two copies of this logic.
//
// A shop that saved its accounts as a list publishes `socialAccounts`: any number
// per platform, in the owner's order, each link checked by the server. A shop
// that has not still publishes one link per platform (a plain string, plus the
// old per-platform `linkLabels` entry), which yields a one-item list.
//
// URL normalization is never re-implemented here: every contact channel goes
// through the derive*/resolve* helpers in utils/socialLinks.ts. Visible text
// comes from utils/socialHandles.ts (owner label > real handle > platform name).

import {
  contactHref,
  deriveInstagramLink,
  deriveMessengerLink,
  deriveTelegramLink,
  deriveWhatsappLink,
  resolveMessengerLink,
} from '../../utils/socialLinks.ts'
import { SOCIAL_PLATFORM_NAMES, deriveSocialHandle, resolveSocialDisplay, type SocialDisplayKind, type SocialLanguage, type SocialPlatform } from '../../utils/socialHandles.ts'

export type PortalAccountEntry = string | { href?: unknown; customLabel?: unknown }
export type PortalAccountInput = PortalAccountEntry | readonly PortalAccountEntry[] | null | undefined
export type PortalAccountMap = Partial<Record<SocialPlatform, PortalAccountInput>>
export type PortalLabelMap = Partial<Record<SocialPlatform, unknown>>
export type PortalShowMap = Partial<Record<SocialPlatform, unknown>>

export type PortalSocialLink = {
  platform: SocialPlatform
  href: string
  visibleText: string
  accessibleName: string
  latin: boolean
  kind: SocialDisplayKind
}
export type PortalSocialGroup = { platform: SocialPlatform; links: PortalSocialLink[] }

export const PORTAL_SOCIAL_ORDER: readonly SocialPlatform[] = ['website', 'facebook', 'instagram', 'tiktok', 'telegram']
export const PORTAL_CONTACT_ORDER: readonly SocialPlatform[] = ['messenger', 'telegram', 'whatsapp', 'phone', 'instagram']

/** Keep outbound links to full http/https URLs; adds https:// to a bare domain. Same rule both pages used locally. */
export function normalizePortalExternalUrl(value: unknown): string {
  const raw = String(value || '').trim()
  if (!raw) return ''
  const normalized = /^https?:\/\//i.test(raw)
    ? raw
    : (/^(www\.|[\w-]+(\.[\w-]+)+|maps\.app\.goo\.gl|goo\.gl\/maps)/i.test(raw) ? `https://${raw}` : '')
  if (!normalized) return ''
  try {
    const url = new URL(normalized)
    return /^https?:$/i.test(url.protocol) ? url.toString().replace(/\/$/, '') : ''
  } catch {
    return ''
  }
}

function normalizeTiktok(value: unknown): string {
  const raw = String(value || '').trim()
  const bare = /^@?([A-Za-z0-9._]{1,24})$/.exec(raw)
  return bare ? `https://www.tiktok.com/@${bare[1]}` : normalizePortalExternalUrl(raw)
}

// The derive* helpers only accept a full https:// URL or a bare handle, so a
// pasted "t.me/shop" or "instagram.com/shop" (no scheme) would silently vanish.
// Give such a domain-and-path value its scheme first; the helper still decides.
const withScheme = (derive: (value: string) => string) => (value: string): string =>
  derive(/^(?:www\.|[\w-]+(?:\.[\w-]+)+\/)/i.test(value) ? `https://${value}` : value)

const SOCIAL_NORMALIZERS: Partial<Record<SocialPlatform, (value: string) => string>> = {
  website: normalizePortalExternalUrl,
  facebook: normalizePortalExternalUrl,
  instagram: normalizePortalExternalUrl,
  tiktok: normalizeTiktok,
  telegram: withScheme(deriveTelegramLink),
}

const CONTACT_NORMALIZERS: Partial<Record<SocialPlatform, (value: string) => string>> = {
  messenger: withScheme(resolveMessengerLink),
  telegram: withScheme(deriveTelegramLink),
  whatsapp: withScheme(deriveWhatsappLink),
  phone: (value) => contactHref('tel', value),
  instagram: withScheme(deriveInstagramLink),
}

type Account = { href: string; customLabel: string; hasOwnLabel: boolean }

function toEntries(input: PortalAccountInput): PortalAccountEntry[] {
  if (input == null) return []
  return Array.isArray(input) ? [...input] : [input as PortalAccountEntry]
}

function toAccount(entry: PortalAccountEntry): Account {
  if (typeof entry === 'string') return { href: entry, customLabel: '', hasOwnLabel: false }
  const own = !!entry && 'customLabel' in entry
  return { href: String(entry?.href ?? ''), customLabel: own ? String(entry.customLabel ?? '') : '', hasOwnLabel: own }
}

function buildLinks(
  platform: SocialPlatform,
  input: PortalAccountInput,
  legacyLabel: unknown,
  normalize: (value: string) => string,
  language: SocialLanguage,
): PortalSocialLink[] {
  const accounts = toEntries(input).map(toAccount)
  // The old per-platform label belongs to the old single link only.
  const legacy = accounts.length === 1 && !accounts[0].hasOwnLabel ? String(legacyLabel ?? '') : ''
  const seen = new Set<string>()
  const out: PortalSocialLink[] = []
  for (const account of accounts) {
    const href = normalize(String(account.href || '').trim())
    if (!href || seen.has(href)) continue
    seen.add(href)
    const display = resolveSocialDisplay({ platform, customLabel: account.customLabel || legacy, href, language })
    out.push({ platform, href, visibleText: display.visibleText, accessibleName: display.accessibleName, latin: display.latin, kind: display.kind })
  }
  return out
}

const isShown = (show: PortalShowMap | undefined, platform: SocialPlatform): boolean => !show || !!show[platform]

/**
 * Social page links (website, Facebook, Instagram, TikTok, Telegram), grouped
 * by platform in header order. `show` omitted means everything is shown; when
 * given, a platform appears only if its flag is truthy (the portal config
 * always carries explicit showX flags).
 */
export function buildPortalSocialLinks(input: {
  links?: PortalAccountMap
  labels?: PortalLabelMap
  show?: PortalShowMap
  language?: string
}): PortalSocialGroup[] {
  const language: SocialLanguage = input.language === 'km' ? 'km' : 'en'
  const groups: PortalSocialGroup[] = []
  for (const platform of PORTAL_SOCIAL_ORDER) {
    if (!isShown(input.show, platform)) continue
    const links = buildLinks(platform, input.links?.[platform], input.labels?.[platform], SOCIAL_NORMALIZERS[platform]!, language)
    if (links.length) groups.push({ platform, links })
  }
  return groups
}

/**
 * Direct-message channels (Messenger, Telegram, WhatsApp, Call, Instagram).
 * A channel with no explicit contact value falls back to one derived from the
 * matching social link (Messenger from the Facebook page, Telegram and
 * Instagram from their own social link) when that social link is shown --
 * the same fallbacks the storefront has always applied.
 */
export function buildPortalContactChannels(input: {
  contactLinks?: PortalAccountMap
  contactLabels?: PortalLabelMap
  showContact?: PortalShowMap
  links?: PortalAccountMap
  show?: PortalShowMap
  language?: string
}): PortalSocialGroup[] {
  const language: SocialLanguage = input.language === 'km' ? 'km' : 'en'
  const fallbackFor = (platform: SocialPlatform): PortalAccountEntry[] => {
    const source: SocialPlatform | null = platform === 'messenger' ? 'facebook' : (platform === 'telegram' || platform === 'instagram' ? platform : null)
    if (!source || !isShown(input.show, source)) return []
    const accounts = toEntries(input.links?.[source]).map((entry) => toAccount(entry).href)
    if (platform === 'messenger') return accounts.map((href) => deriveMessengerLink(normalizePortalExternalUrl(href)))
    return accounts
  }
  const groups: PortalSocialGroup[] = []
  for (const platform of PORTAL_CONTACT_ORDER) {
    if (!isShown(input.showContact, platform)) continue
    const normalize = CONTACT_NORMALIZERS[platform]!
    let links = buildLinks(platform, input.contactLinks?.[platform], input.contactLabels?.[platform], normalize, language)
    if (!links.length) links = buildLinks(platform, fallbackFor(platform), input.contactLabels?.[platform], normalize, language)
    if (links.length) groups.push({ platform, links })
  }
  return groups
}

/** One account of a platform as the About chips and the footer list it (no picker there). */
export type PortalFlatSocialLink = {
  key: string
  platform: SocialPlatform
  value: string
  label: string
  accessibleName: string
  latin: boolean
  platformName: string
}

// The storefront's contact data, split in two (owner A57, 21 Nov 2026: "the contact don't merge the chat with the account"):
//   - CHAT entries are ways to message or call the shop: Phone, Messenger, Telegram (chat link), WhatsApp, in that order. They are the Contact
//     panel behind the bottom-right dock button, and the inline rows wherever a page used to carry a Contact button;
//   - ACCOUNT entries are information: Facebook page, Instagram, TikTok, Telegram channel, Website. They sit in the About details card and the
//     footer column, never in the Contact panel.
// A name is decided in exactly one place, so every surface shows the same text.
export type PortalChatPlatform = 'phone' | 'messenger' | 'telegram' | 'whatsapp'
export type PortalAccountPlatform = 'facebook' | 'instagram' | 'tiktok' | 'telegram' | 'website'
export type PortalContactPlatform = PortalChatPlatform | PortalAccountPlatform

export type PortalContactEntry = {
  key: string
  platform: PortalContactPlatform
  href: string
  /** The account name or number a visitor reads. Never "@name" and never just the platform word (unless nothing else is known). */
  label: string
  /** "Facebook: leanggirlactik": the platform stays available to a screen reader. */
  accessibleName: string
  latin: boolean
  /** The row's name when several accounts of one platform share it. */
  platformName: string
  /** The owner typed this name in the accounts list. */
  named?: true
}

/** The rows of each platform as one group, at the place of its first: a group of several is drawn as one row that opens the names. */
export function groupByPlatform<T extends { platform: string }>(rows: readonly T[]): T[][] {
  const groups = new Map<string, T[]>()
  for (const row of rows) groups.set(row.platform, [...(groups.get(row.platform) ?? []), row])
  return [...groups.values()]
}

/**
 * One line of the Contact panel (owner, 4 Dec 2026): a platform, the real account name, and up to TWO actions: visit the page, and send a direct
 * message (a phone number has only the call). An action the shop has not set up is an empty href and is not drawn.
 */
export type PortalContactChannel = {
  key: string
  platform: PortalContactPlatform
  platformName: string
  label: string
  latin: boolean
  pageHref: string
  messageHref: string
  messageKind: 'message' | 'call'
}

const PANEL_PAIRS: ReadonlyArray<{ page: PortalAccountPlatform | null; chat: PortalChatPlatform | 'instagram' | null }> = [
  { page: 'facebook', chat: 'messenger' },
  { page: 'instagram', chat: 'instagram' },
  { page: 'telegram', chat: 'telegram' },
  { page: 'tiktok', chat: null },
  { page: 'website', chat: null },
  { page: null, chat: 'whatsapp' },
  { page: null, chat: 'phone' },
]

export const PORTAL_CHAT_ORDER: readonly PortalChatPlatform[] = ['phone', 'messenger', 'telegram', 'whatsapp']
export const PORTAL_ACCOUNT_ORDER: readonly PortalAccountPlatform[] = ['facebook', 'instagram', 'tiktok', 'telegram', 'website']

const KHMER_TEXT = /[ក-៿᧠-᧿]/
const clean = (value: unknown): string => String(value ?? '').trim()

/** The account name inside a link, or '' when the link names none (a share or invite link). */
const accountName = (entry: Pick<PortalContactEntry, 'platform' | 'href'>): string => {
  const handle = deriveSocialHandle(entry.platform, entry.href)
  return handle?.kind === 'username' ? handle.text.toLowerCase() : ''
}

/**
 * One account is one row however it is typed: a number by its digits, anything else by the account its link opens. Never by the name shown:
 * two accounts may carry the same name, and one of them would vanish.
 */
const entryIdentity = (entry: Pick<PortalContactEntry, 'platform' | 'href'>): string =>
  entry.platform === 'phone' ? `phone|${entry.href.replace(/\D/g, '').replace(/^855/, '').replace(/^0+/, '')}` : `${entry.platform}|${accountName(entry) || entry.href}`

/** The only links the Contact panel draws: https and tel. A row with no such link is not drawn at all. */
export const safeContactHref = (href: string): string => (/^(?:https:\/\/|tel:)/i.test(href) ? href : '')

/** One account by name, so a message link is only ever paired with the page of the same account. A Telegram bot is its page's account plus "_bot". */
const accountStem = (entry: Pick<PortalContactEntry, 'platform' | 'href' | 'label'>): string => {
  const name = accountName(entry) || entry.label.toLowerCase()
  return entry.platform === 'telegram' ? name.replace(/_?bot$/, '') : name
}
/** In the owner's list a label counts as a name only when he typed it: two links without a name both read "Telegram". */
const isSameAccount = (page: PortalContactEntry, message: PortalContactEntry, ownerList: boolean): boolean => (
  accountStem(message) === accountStem(page) && (!ownerList || [page, message].every((entry) => entry.named || accountName(entry)))
)
const hasSameTypedName = (page: PortalContactEntry, message: PortalContactEntry): boolean => (
  Boolean(page.named && message.named) && page.label.toLowerCase() === message.label.toLowerCase()
)

const uniqueOrder = <T,>(platforms: readonly T[]): T[] => [...new Set(platforms)]

/**
 * The chat entries and the account entries. `contact` are the direct-message channels (Messenger, Telegram, WhatsApp, Call, Instagram),
 * `social` the page links (website, Facebook, Instagram, TikTok, Telegram), `phone` the shop's business phone. The same account listed twice
 * under one list is one row; a platform with two accounts gets two rows. The one Telegram account that is both chat link and channel is in BOTH
 * lists (the panel and the information rows); a screen that shows both drops the second with `portalAccountsNotShown`.
 * Instagram is an account here: its chat link is used only when no page link names the same account.
 *
 * A Facebook link with no readable name (the live shop's is a facebook.com/share/ link) takes, in this order: the owner's label (already
 * applied by resolveSocialDisplay), the account name of the same business's Messenger link, then the shop name.
 *
 * `ownerList`: the groups are the shop's own accounts list. The platforms then come in the owner's order, a name the owner typed is never
 * replaced by another account's, and links that name no account are numbered, so no two rows read the same.
 */
export function buildPortalContactEntries(input: {
  social?: readonly PortalSocialGroup[]
  contact?: readonly PortalSocialGroup[]
  ownerList?: boolean
  phone?: unknown
  shopName?: unknown
  language?: string
}): { chat: PortalContactEntry[]; accounts: PortalContactEntry[]; channels: PortalContactChannel[] } {
  const language: SocialLanguage = input.language === 'km' ? 'km' : 'en'
  const ownerList = input.ownerList === true
  const shopName = clean(input.shopName)
  const social = input.social ?? []
  const contact = input.contact ?? []
  const contactOrder = contact.map((group) => group.platform)
  const chatOrder = ownerList
    ? uniqueOrder([...(contactOrder.includes('phone') ? [] : ['phone']), ...contactOrder.filter((platform) => platform !== 'instagram')] as PortalContactPlatform[])
    : PORTAL_CHAT_ORDER
  const accountOrder = ownerList ? uniqueOrder([...social.map((group) => group.platform), 'instagram'] as PortalContactPlatform[]) : PORTAL_ACCOUNT_ORDER
  const make = (platform: PortalContactPlatform, href: string, label: string, accessibleName: string, kind?: SocialDisplayKind): PortalContactEntry | null =>
    href && label ? { key: '', platform, href, label, accessibleName, latin: !KHMER_TEXT.test(label), platformName: SOCIAL_PLATFORM_NAMES[platform][language], ...(ownerList && kind === 'label' ? { named: true as const } : {}) } : null
  // `again` are entries of another list that may repeat one of `candidates`. The owner's own list repeats none (its save refuses that): two links
  // of one name in it, a channel and its chat, are two rows.
  const collect = (order: readonly PortalContactPlatform[], candidates: Array<PortalContactEntry | null>, again: Array<PortalContactEntry | null> = []): PortalContactEntry[] => {
    const seen = new Set<string>()
    const found: PortalContactEntry[] = []
    for (const [position, entry] of [...candidates, ...again].entries()) {
      if (!entry || !order.includes(entry.platform)) continue
      const identity = entryIdentity(entry)
      if (seen.has(identity) && !(ownerList && position < candidates.length)) continue
      seen.add(identity)
      found.push(entry)
    }
    return found
      .sort((a, b) => order.indexOf(a.platform) - order.indexOf(b.platform))
      .map((entry, position) => ({ ...entry, key: `${entry.platform}-${position}` }))
  }

  const messengerLinks = contact.filter((group) => group.platform === 'messenger').flatMap((group) => group.links)
  const messengerName = messengerLinks.find((link) => link.kind === 'username')?.visibleText || ''
  const fromGroup = (group: PortalSocialGroup): Array<PortalContactEntry | null> => {
    const oneShop = !ownerList || (group.links.length === 1 && messengerLinks.length === 1)
    let nameless = 0
    return group.links.map((link) => {
      if (link.kind !== 'platform') return make(group.platform, link.href, link.visibleText, link.accessibleName, link.kind)
      const platformName = SOCIAL_PLATFORM_NAMES[group.platform][language]
      const known = group.platform === 'facebook' ? (oneShop && messengerName) || shopName : ''
      nameless += 1
      const label = `${known || link.visibleText}${ownerList && nameless > 1 ? ` ${nameless}` : ''}`
      return make(group.platform, link.href, label, label === platformName ? link.accessibleName : `${platformName}: ${label}`)
    })
  }

  const phone = clean(input.phone)
  const businessPhone = phone ? (() => {
    const display = resolveSocialDisplay({ platform: 'phone', href: phone, language })
    return make('phone', contactHref('tel', phone), display.visibleText, display.accessibleName)
  })() : null
  const chat = collect(chatOrder, contact.flatMap(fromGroup), [businessPhone])
  const accounts = collect(accountOrder, social.flatMap(fromGroup), contact.filter((group) => group.platform === 'instagram').flatMap(fromGroup))
  const socialInstagram = collect(['instagram'], social.filter((group) => group.platform === 'instagram').flatMap(fromGroup))
  const instagramMessages = collect(['instagram'], contact.filter((group) => group.platform === 'instagram').flatMap(fromGroup))
  const channels: PortalContactChannel[] = []
  // Pages first, in the owner's order, then the ways to chat that have no page of their own.
  const place = (pair: (typeof PANEL_PAIRS)[number]): number => {
    const page = accounts.findIndex((entry) => entry.platform === pair.page)
    return page >= 0 ? page : accounts.length + chat.findIndex((entry) => entry.platform === pair.chat)
  }
  for (const pair of ownerList ? [...PANEL_PAIRS].sort((a, b) => place(a) - place(b)) : PANEL_PAIRS) {
    const pages = (pair.page === 'instagram' ? socialInstagram : accounts.filter((entry) => entry.platform === pair.page))
      .filter((entry) => safeContactHref(entry.href))
    const unmatched = pair.chat === 'instagram' ? [...instagramMessages] : chat.filter((entry) => entry.platform === pair.chat)
    const takeMessage = (isFor: (candidate: PortalContactEntry) => boolean): PortalContactEntry | undefined => {
      const at = unmatched.findIndex(isFor)
      return at >= 0 ? unmatched.splice(at, 1)[0] : undefined
    }
    // The owner may name a page like another page's account, so the account both links name decides for every page before a typed name does.
    const isSamePair = [
      (page: PortalContactEntry, message: PortalContactEntry) => Boolean(accountName(page) && accountName(message)) && isSameAccount(page, message, ownerList),
      (page: PortalContactEntry, message: PortalContactEntry) => isSameAccount(page, message, ownerList),
      (page: PortalContactEntry, message: PortalContactEntry) => ownerList && hasSameTypedName(page, message),
    ]
    const rows: Array<{ page?: PortalContactEntry; message?: PortalContactEntry }> = pages.map((page) => ({ page }))
    for (const isPair of isSamePair) for (const row of rows) row.message ??= takeMessage((candidate) => isPair(row.page!, candidate))
    const loosePages = rows.filter((row) => !row.message)
    // One page and one chat left over are the same shop. In the owner's list only when they are the app's only two and one of the links names no
    // account: two links that name different accounts are two accounts, and a chat with a name of its own is not hidden under a page.
    const [page, message] = [loosePages[0]?.page, unmatched[0]]
    const maySameShop = !ownerList || (rows.length === 1 && !message?.named && !!page && !!message && (!accountName(page) || !accountName(message)))
    if (loosePages.length === 1 && unmatched.length === 1 && maySameShop) loosePages[0].message = unmatched.pop()
    for (const message of unmatched) rows.push({ message })
    rows.forEach(({ page, message }, index) => {
      const named = (message?.named && !page?.named ? message : page ?? message) as PortalContactEntry
      const platform = (page ? pair.page : pair.chat) as PortalContactPlatform
      const pageHref = safeContactHref(page?.href ?? '')
      const messageHref = safeContactHref(message?.href ?? '')
      if (!pageHref && !messageHref) return
      channels.push({
        key: `${platform}-${index}`,
        platform,
        platformName: SOCIAL_PLATFORM_NAMES[platform as SocialPlatform][language],
        label: named.label,
        latin: named.latin,
        pageHref,
        messageHref,
        messageKind: pair.chat === 'phone' ? 'call' : 'message',
      })
    })
  }
  return { chat, accounts, channels }
}

/** The accounts a screen has not already shown as chat rows: the same account never appears twice on one screen. */
export function portalAccountsNotShown(accounts: readonly PortalContactEntry[], shown: readonly PortalContactEntry[]): PortalContactEntry[] {
  const taken = new Set(shown.map(entryIdentity))
  return accounts.filter((entry) => !taken.has(entryIdentity(entry)))
}

/**
 * The accounts the footer column lists on this screen. About prints every account in its details card, so the footer prints none there; the FAQ
 * and the List page print the chat rows inline, so the footer leaves out the same account; every other screen lists them all.
 *
 * One exception, kept on purpose: the footer's Telegram entry stays on every screen. The footer's takedown sentence ("if you or a picture of you is
 * on this site, contact us via ...", legal/LegalPages.tsx) reads its link from this list, so dropping Telegram would leave that legal route with
 * no link. The entry comes from the accounts, else from the chat rows.
 */
export function portalFooterAccounts(accounts: readonly PortalContactEntry[], chat: readonly PortalContactEntry[], screen: { tab: string; listOpen: boolean }): PortalContactEntry[] {
  const covered = screen.tab === 'about' && !screen.listOpen ? [...accounts] : screen.listOpen || screen.tab === 'faq' ? accounts.filter((entry) => !portalAccountsNotShown([entry], chat).length) : []
  const telegram = accounts.find((entry) => entry.platform === 'telegram') ?? chat.find((entry) => entry.platform === 'telegram')
  const shown = accounts.filter((entry) => entry === telegram || !covered.includes(entry))
  return telegram && !shown.includes(telegram) ? [...shown, telegram] : shown
}

/** The footer's column lists the account entries. */
export function portalContactFooterLinks(accounts: readonly PortalContactEntry[]): PortalFlatSocialLink[] {
  return accounts.map((entry) => ({ key: entry.key, platform: entry.platform as SocialPlatform, value: entry.href, label: entry.label, accessibleName: entry.accessibleName, latin: entry.latin, platformName: entry.platformName }))
}

type PublishedAccount = { use: 'page' | 'chat'; app: SocialPlatform; name: string; link: string }

/** The published list, or null when the shop has none (or the server is older): then the one-account fields are read. */
function publishedAccounts(value: unknown): PublishedAccount[] | null {
  if (!Array.isArray(value)) return null
  return value.filter((entry): entry is PublishedAccount => (
    !!entry && typeof entry === 'object' && (entry.use === 'page' || entry.use === 'chat') && typeof entry.name === 'string'
    && typeof entry.link === 'string' && Object.prototype.hasOwnProperty.call(SOCIAL_PLATFORM_NAMES, entry.app)
  ))
}

function groupsOfAccounts(accounts: readonly PublishedAccount[], use: PublishedAccount['use'], language: SocialLanguage): PortalSocialGroup[] {
  const links = accounts.filter((account) => account.use === use).flatMap((account): PortalSocialLink[] => {
    const href = account.app === 'phone' ? contactHref('tel', account.link) : safeContactHref(account.link)
    return href ? [{ platform: account.app, href, ...resolveSocialDisplay({ platform: account.app, customLabel: account.name, href, language }) }] : []
  })
  return groupByPlatform(links).map((group) => ({ platform: group[0].platform, links: group }))
}

type PortalSocialConfig = {
  socialAccounts?: unknown
  links?: PortalAccountMap
  linkLabels?: PortalLabelMap
  contactLinks?: PortalAccountMap
  contactLinkLabels?: PortalLabelMap
  showWebsite?: unknown
  showFacebook?: unknown
  showInstagram?: unknown
  showTelegram?: unknown
  showContactMessenger?: unknown
  showContactTelegram?: unknown
  showContactWhatsapp?: unknown
  showContactPhone?: unknown
  showContactInstagram?: unknown
}

/** Both page builders (live and editor preview) read the portal config through this one function. */
export function buildPortalSocialFromConfig(config: PortalSocialConfig, language: string): { social: PortalSocialGroup[]; contact: PortalSocialGroup[]; ownerList?: true } {
  const accounts = publishedAccounts(config.socialAccounts)
  if (accounts) {
    const words: SocialLanguage = language === 'km' ? 'km' : 'en'
    return { social: groupsOfAccounts(accounts, 'page', words), contact: groupsOfAccounts(accounts, 'chat', words), ownerList: true }
  }
  const show: PortalShowMap = { website: config.showWebsite, facebook: config.showFacebook, instagram: config.showInstagram, telegram: config.showTelegram }
  return {
    social: buildPortalSocialLinks({ links: config.links, labels: config.linkLabels, show, language }),
    contact: buildPortalContactChannels({
      contactLinks: config.contactLinks,
      contactLabels: config.contactLinkLabels,
      showContact: { messenger: config.showContactMessenger, telegram: config.showContactTelegram, whatsapp: config.showContactWhatsapp, phone: config.showContactPhone, instagram: config.showContactInstagram },
      links: config.links,
      show,
      language,
    }),
  }
}
