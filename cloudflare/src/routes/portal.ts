import { loyaltyAccrualSql, loyaltyPointsEnabled, LOYALTY_DISABLED_CODE, LOYALTY_DISABLED_MESSAGE } from '../lib/loyaltyEligibility'
import { Hono, type Context } from 'hono'
import { getDb } from '../lib/db'
import { buildInClause, inlineIntegerIds, selectInChunks } from '../lib/sqlBinding'
import { bumpVersion, getVersionsWithFallback } from '../lib/cache'
import { deploymentId, isUnsafeVersion } from '../lib/cache'
import { readDataEpoch, readSwitch } from '../lib/readSwitches'
import { admitRequestBody, SMALL_BODY_BYTES, PORTAL_SCREENSHOT_BODY_BYTES, requireJsonSameOriginCredentialPost } from '../lib/requestBodyGuard'
import { requireAuth, type SessionUser } from '../lib/auth'
import { hasPermission } from '../lib/permissions'
import { audit, buildAuditStatement, changedFields } from '../lib/audit'
import { checkRateLimit, getClientNetworkKey, peekRateLimit, recordRateLimitEvent, releaseRateLimitSlot } from '../lib/rateLimit'
import { getPlanLimits } from '../lib/planTier'
import { BUSINESS_UTC_OFFSET_MINUTES, businessToday, dayBoundSql, explicitWindowBound } from '../lib/businessDateWindow'
import { portalAbuseKey } from '../lib/portalAbuseKey'
import { normalizePortalUploadPath, normalizeSafeLinkUrl } from '../lib/safeLinkUrl'
import { publishedOldLink, publishSocialAccounts, withoutHiddenContactValues } from '../lib/portalSocialAccountsStore'
import { AUTOMATIC_PORTAL_LANGUAGE, capPortalText, isPrivateStorefrontFieldName, normalizePortalImageAlt, plainText, portalAnnouncementConfig, portalLanguageCode, PORTAL_TRANSLATED_COLLECTION_NAMES, type PortalTranslatedCollectionName } from '../lib/portalText'
import { buildUniqueStoredName } from '../lib/fileAssets'
import { sanitizeMediaList } from '../lib/media'
import { sanitizePortalImageMetadata } from '../lib/portalImagePrivacy'
import { serveObject } from '../lib/r2'
import { broadcast } from '../durable-objects/broadcastHub'
import { generatePortalAiResponse, listAgreedChatProviders, listPortalAiProviderDisclosures } from '../lib/portalAi'
import { ADMIN_MAX_IMAGES_PER_PRODUCT } from '../lib/importImageMatch'
import { limitSearchTermGroups, normalizeSearchText, SEARCH_MAX_GROUPS, SEARCH_MAX_WORDS, runFuzzyFallbackMatch, tokenizeSearchWords } from '../lib/searchMatch'
import { buildFamilyRelevanceOrderSql, buildProductSearchQuery, PRODUCT_SEARCH_CANDIDATE_ALIAS, searchCandidateRead } from '../lib/productSearchQuery'
import { loadActivePromotionRules, productPromotedSql, singleRuleAppliesSql } from '../lib/promotionRulesSql'
import { pageFamiliesByKeys, paginateFoundFamilies, paginateProductFamilies, type FamilyPaginationOptions } from '../lib/familyPagination'
import { readWebsiteList, websiteMenuSql, type WebsiteList } from '../lib/websiteList'
import { PORTAL_CONSENT_VERSION, signupPortalAccount, signinPortalAccount, renewPortalConsent, loadPortalMemberView } from '../lib/portalAccounts'
import { createPortalSessionReplacingPresented, setPortalCookie, clearPortalCookie, revokePortalSession, getPortalAccountState, portalActorLabel } from '../lib/portalSession'
import { getPortalLockoutState, recordPortalFailure, clearPortalLockout } from '../lib/portalAuthLockout'
import { telegramSigninAvailable } from '../lib/portalTelegramGate'
import { canonicalizePhone } from '../lib/phone'
import type { Env } from '../index'
import { actorSnapshot } from '../lib/actorSnapshot'
import { planHasFeature } from '../lib/productPlan'
import { customerIsProfileSql } from '../lib/anonymousCustomer'
import { DEFAULT_LOW_STOCK_CONFIG, effectiveLowStockThreshold, LOW_STOCK_SETTING_KEYS, lowStockThresholdSql, resolveLowStockConfig, type LowStockConfig } from '../lib/lowStockSettings'

const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()

// Fuzzy (typo-tolerant) fallback bounds for GET /catalog/products/search --
// see that route's own comment and lib/searchMatch.ts's
// runFuzzyFallbackMatch for why/when this runs.
const PORTAL_FUZZY_FALLBACK_CANDIDATE_LIMIT = 3000
const PORTAL_FUZZY_FALLBACK_MATCH_CAP = 500
// A typo is worth the 3,000-row scan only for text a shopper types: a word or
// a short phrase. Longer or many-word text that matched nothing is not a typo.
const PORTAL_FUZZY_MIN_CHARS = 3
const PORTAL_FUZZY_MAX_CHARS = 40
const PORTAL_FUZZY_MAX_WORDS = 4

export function portalFuzzyFallbackAllowed(searchText: string): boolean {
  const text = normalizeSearchText(searchText)
  return text.length >= PORTAL_FUZZY_MIN_CHARS && text.length <= PORTAL_FUZZY_MAX_CHARS
    && tokenizeSearchWords(text, PORTAL_FUZZY_MAX_WORDS + 1).length <= PORTAL_FUZZY_MAX_WORDS
}

function toNumber(value: unknown, fallback = 0): number {
  const num = Number(value)
  return Number.isFinite(num) ? num : fallback
}

const SWITCH_ON_VALUES = new Set(['1', 'true', 'yes', 'on'])

function normalizeBoolean(value: unknown, fallback = false): boolean {
  if (value == null) return fallback
  return SWITCH_ON_VALUES.has(String(value).trim().toLowerCase())
}

// Unlike normalizeBoolean, a blank switch is no choice at all, so the storefront keeps its default.
function normalizeStoredSwitch(value: unknown, fallback: boolean): boolean {
  const text = String(value ?? '').trim()
  return text ? normalizeBoolean(text) : fallback
}

const MAX_PORTAL_FAQ_ITEMS = 50
const MAX_PORTAL_PROMO_ITEMS = 50

function normalizePortalFaqItems(value: unknown): Array<{ id: string; question: string; answer: string }> {
  let parsed: unknown = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch (_) {
      return []
    }
  }
  if (!Array.isArray(parsed)) return []

  return parsed
    .slice(0, MAX_PORTAL_FAQ_ITEMS)
    .map((item, index) => {
      const row = item && typeof item === 'object' ? item as Record<string, unknown> : {}
      return {
        id: plainText(row.id) || `faq-${index + 1}`,
        question: plainText(row.question),
        answer: plainText(row.answer),
      }
    })
    .filter((item) => item.question && item.answer)
}

// The editor's "Promotions and posts" cards (customer_portal_promo_items,
// serialised by frontend portalEditorUtils.ts's serializePromoItems). Same
// field set the storefront's CatalogProductsSection reads; a card links to
// a product (linkProductId, opened in the product detail flyout) OR to a
// URL, and BOTH of the card's URLs -- the link it navigates to and the image
// it renders -- are sanitised ONCE here with the same allowlist the
// announcement strip's link_url goes through (lib/safeLinkUrl.ts), so an
// unsafe value stored before that guard existed can never reach a visitor.
//
// mediaUrl goes through the same allowlist as linkUrl rather than a looser
// image-only rule: a real card image is either an uploaded /uploads/... path
// or an https:// URL, which is exactly what the allowlist admits, and an
// <img src> is not a harmless place for javascript:/data:/protocol-relative
// values either (a data: document behind an onerror, a //evil.example beacon
// that leaks every visitor's IP and referrer to a third party).
//
// Malformed JSON fails closed to no cards, like the FAQ above.
export function normalizePortalPromoItems(value: unknown) {
  let parsed: unknown = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch (_) {
      return []
    }
  }
  if (!Array.isArray(parsed)) return []

  return parsed
    .slice(0, MAX_PORTAL_PROMO_ITEMS)
    .map((item, index) => {
      const row = item && typeof item === 'object' ? item as Record<string, unknown> : {}
      const text = (key: string) => plainText(row[key])
      const productIdText = typeof row.linkProductId === 'number' ? String(row.linkProductId) : plainText(row.linkProductId)
      const linkProductId = Number.parseInt(productIdText, 10)
      return {
        id: text('id') || `promo-${index + 1}`,
        eyebrow: text('eyebrow'),
        title: text('title'),
        subtitle: text('subtitle'),
        body: text('body'),
        mediaUrl: normalizeSafeLinkUrl(row.mediaUrl) || '',
        ctaLabel: text('ctaLabel'),
        linkUrl: normalizeSafeLinkUrl(row.linkUrl) || '',
        linkProductId: Number.isFinite(linkProductId) && linkProductId > 0 ? linkProductId : null,
        linkProductName: text('linkProductName'),
      }
    })
    .filter((item) => item.title || item.subtitle || item.body || item.mediaUrl)
}

// Reads the JSON the Website Editor writes (portalEditorUtils.ts serializeAboutBlocks).
const PORTAL_ABOUT_BLOCK_TYPES = new Set(['text', 'image', 'video'])
const MAX_PORTAL_ABOUT_BLOCKS = 30
const MAX_PORTAL_ABOUT_BLOCK_ID_LENGTH = 80
const MAX_PORTAL_ABOUT_TITLE_LENGTH = 160
const MAX_PORTAL_ABOUT_TEXT_LENGTH = 4000

export function normalizePortalAboutBlocks(value: unknown) {
  let parsed: unknown = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch (_) {
      return []
    }
  }
  if (!Array.isArray(parsed)) return []

  return parsed
    .map((item, index) => {
      const row = item && typeof item === 'object' ? item as Record<string, unknown> : {}
      const type = plainText(row.type)
      return {
        id: capPortalText(row.id, MAX_PORTAL_ABOUT_BLOCK_ID_LENGTH) || `about-${index + 1}`,
        type: PORTAL_ABOUT_BLOCK_TYPES.has(type) ? type : 'text',
        title: capPortalText(row.title, MAX_PORTAL_ABOUT_TITLE_LENGTH),
        body: capPortalText(row.body, MAX_PORTAL_ABOUT_TEXT_LENGTH),
        mediaUrl: normalizeSafeLinkUrl(row.mediaUrl) || '',
      }
    })
    .filter((block) => block.title || block.body || block.mediaUrl)
    .slice(0, MAX_PORTAL_ABOUT_BLOCKS)
}

const MAX_PORTAL_AI_INTRO_LENGTH = 500
const MAX_PORTAL_RECOMMENDED_PRODUCTS = 100
const WHOLE_NUMBER_TEXT = /^\d{1,16}$/

function parseStoredJson(value: unknown): unknown {
  if (typeof value !== 'string') return undefined
  try {
    return JSON.parse(value)
  } catch (_) {
    return undefined
  }
}

function positiveProductId(entry: unknown): number | null {
  const id = typeof entry === 'string' && WHOLE_NUMBER_TEXT.test(entry.trim()) ? Number(entry.trim()) : entry
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null
}

function normalizePortalRecommendedProductIds(value: unknown): number[] {
  const parsed = parseStoredJson(value)
  if (!Array.isArray(parsed)) return []
  const ids = new Set<number>()
  for (const entry of parsed) {
    if (ids.size === MAX_PORTAL_RECOMMENDED_PRODUCTS) break
    const id = positiveProductId(entry)
    if (id !== null) ids.add(id)
  }
  return [...ids]
}

const MAX_PORTAL_TRANSLATIONS_JSON_LENGTH = 128 * 1024
const MAX_PORTAL_TRANSLATION_TEXT_LENGTH = MAX_PORTAL_ABOUT_TEXT_LENGTH
const MAX_PORTAL_TRANSLATED_PRODUCTS = 500
const PORTAL_TRANSLATION_ENTRY_KEY = /^[A-Za-z0-9][\w.:-]{0,79}$/
// Every field the storefront translates (frontend portalContentI18n.ts); nothing else is published.
const PORTAL_TRANSLATED_CONFIG_FIELDS = [
  'aboutTitle', 'aboutContent', 'aiTitle', 'aiIntro', 'aiDisclaimer', 'faqTitle',
  'membershipInfoText', 'promotionsTitle', 'promotionsIntro', 'submissionInstructions',
]
const PORTAL_TRANSLATED_LINK_LABELS = ['website', 'facebook', 'instagram', 'telegram']
const PORTAL_TRANSLATED_PRODUCT_FIELDS = ['name', 'description', 'category', 'brand']
// Keyed by the name list the settings save checks entry keys against (lib/portalText.ts), so the two cannot drift.
const PORTAL_TRANSLATED_COLLECTION_SHAPES: Record<PortalTranslatedCollectionName, [fields: readonly string[], maxEntries: number]> = {
  aboutBlocks: [['title', 'body'], MAX_PORTAL_ABOUT_BLOCKS],
  promoItems: [['eyebrow', 'title', 'subtitle', 'body', 'ctaLabel'], MAX_PORTAL_PROMO_ITEMS],
  faqItems: [['question', 'answer'], MAX_PORTAL_FAQ_ITEMS],
  products: [PORTAL_TRANSLATED_PRODUCT_FIELDS, MAX_PORTAL_TRANSLATED_PRODUCTS],
  catalogProducts: [PORTAL_TRANSLATED_PRODUCT_FIELDS, MAX_PORTAL_TRANSLATED_PRODUCTS],
  catalog: [PORTAL_TRANSLATED_PRODUCT_FIELDS, MAX_PORTAL_TRANSLATED_PRODUCTS],
}

type PlainRecord = Record<string, unknown>

function isPlainRecord(value: unknown): value is PlainRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

const hasEntries = (record: PlainRecord) => Object.keys(record).length > 0

function pickTranslatedFields(source: unknown, fields: readonly string[]): PlainRecord {
  const picked: PlainRecord = {}
  if (!isPlainRecord(source)) return picked
  for (const field of fields) {
    const text = capPortalText(source[field], MAX_PORTAL_TRANSLATION_TEXT_LENGTH)
    if (text) picked[field] = text
  }
  return picked
}

// The storefront also reads a translated field from the entry's `fields` or `text` group.
function pickTranslatedTexts(source: unknown, fields: readonly string[]): PlainRecord {
  const picked = pickTranslatedFields(source, fields)
  if (!isPlainRecord(source)) return picked
  for (const group of ['fields', 'text']) {
    const nested = pickTranslatedFields(source[group], fields)
    if (hasEntries(nested)) picked[group] = nested
  }
  return picked
}

// An array entry is matched to its item by position, so a junk entry stays as {} to keep the later ones in place.
function normalizeTranslatedCollection(value: unknown, fields: readonly string[], maxEntries: number): unknown {
  if (Array.isArray(value)) {
    const entries = value.slice(0, maxEntries).map((entry) => pickTranslatedTexts(entry, fields))
    return entries.some(hasEntries) ? entries : null
  }
  if (!isPlainRecord(value)) return null
  const entries = Object.entries(value)
    // A key naming a private field would fail the publish scan and take the storefront down with it.
    .filter(([key]) => PORTAL_TRANSLATION_ENTRY_KEY.test(key) && !isPrivateStorefrontFieldName(key))
    .map(([key, entry]): [string, PlainRecord] => [key, pickTranslatedTexts(entry, fields)])
    .filter(([, entry]) => hasEntries(entry))
    .slice(0, maxEntries)
  return entries.length ? Object.fromEntries(entries) : null
}

function normalizeTranslationBlock(block: PlainRecord, labelledApps: readonly string[]): PlainRecord {
  const normalized = pickTranslatedTexts(block, PORTAL_TRANSLATED_CONFIG_FIELDS)
  const linkLabels = pickTranslatedTexts(block.linkLabels, labelledApps)
  if (hasEntries(linkLabels)) normalized.linkLabels = linkLabels
  for (const name of PORTAL_TRANSLATED_COLLECTION_NAMES) {
    const [fields, maxEntries] = PORTAL_TRANSLATED_COLLECTION_SHAPES[name]
    const collection = normalizeTranslatedCollection(block[name], fields, maxEntries)
    if (collection) normalized[name] = collection
  }
  return normalized
}

function normalizePortalTranslations(value: unknown, labelledApps: readonly string[]): Record<string, PlainRecord> {
  const translations: Record<string, PlainRecord> = {}
  const withinBound = typeof value === 'string' && value.length <= MAX_PORTAL_TRANSLATIONS_JSON_LENGTH
  const parsed = withinBound ? parseStoredJson(value) : undefined
  if (!isPlainRecord(parsed)) return translations
  for (const [code, block] of Object.entries(parsed)) {
    const language = portalLanguageCode(code)
    if (!language || translations[language] || !isPlainRecord(block)) continue
    const normalized = normalizeTranslationBlock(block, labelledApps)
    if (hasEntries(normalized)) translations[language] = normalized
  }
  return translations
}

// Same bare-host completion and http(s) rule as the editor's CatalogPage.tsx normalizeExternalUrl.
function normalizePortalAddressLink(value: unknown): string {
  const raw = String(value ?? '').trim()
  if (!raw || raw.length > 2048 || /[\u0000-\u001f\u007f]/.test(raw)) return ''
  const candidate = /^https?:\/\//i.test(raw)
    ? raw
    : (/^(www\.|[\w-]+(\.[\w-]+)+|maps\.app\.goo\.gl|goo\.gl\/maps)/i.test(raw) ? `https://${raw}` : '')
  if (!candidate) return ''
  try {
    const url = new URL(candidate)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    return url.toString().replace(/\/$/, '')
  } catch (_) {
    return ''
  }
}

function clampPortalWhole(value: unknown, min: number, max: number, fallback: number): number {
  const raw = String(value ?? '').trim()
  const num = raw ? Number(raw) : Number.NaN
  return Number.isFinite(num) ? Math.min(max, Math.max(min, Math.round(num))) : fallback
}

// Ported from backend/src/routes/portal.ts's normalizeUrl, minus the
// assertSafeOutboundUrl SSRF check (backend/src/urlSafety.ts -- a
// DNS-resolution-based check for private/internal IP ranges, not ported
// this pass; a Worker has no direct socket access the way that check
// guards against in the first place, so the specific SSRF vector it
// defends against doesn't apply the same way here, but this is a
// disclosed simplification, not a silent omission).
function normalizeUrl(value: unknown): string {
  const raw = String(value || '').trim()
  if (!raw) return ''
  const normalized = /^https?:\/\//i.test(raw) ? raw : (/^(www\.|[\w-]+(\.[\w-]+)+)/i.test(raw) ? `https://${raw}` : '')
  return normalized.replace(/\/$/, '')
}

// Ported from backend/src/routes/portal.ts. `redeemPoints` fallback of 100
// matches the legacy default; the KHR value is kept in 1000-increments,
// matching how KHR cash denominations actually work.
function normalizeRedeemValueUsd(value: unknown, fallback = 1): number {
  return Math.max(0, Math.round(toNumber(value, fallback)))
}

function normalizeRedeemValueKhr(value: unknown, fallback = 4100): number {
  const raw = Math.max(0, Math.round(toNumber(value, fallback)))
  if (raw === 0) return 0
  return Math.max(1000, Math.ceil(raw / 1000) * 1000)
}

// Exact hosts, never a suffix pattern: google.<anything> also matches google.evil.com and
// google.com.evil.io. Keep this list identical to frontend/src/components/catalog/portalEditorUtils.ts (a pure test pins the parity).
const GOOGLE_MAPS_DOMAIN_SUFFIXES = ['com', 'com.kh', 'co.th', 'com.sg', 'co.uk', 'com.au', 'de', 'fr', 'co.jp']
const GOOGLE_MAPS_EMBED_HOSTS = new Set(
  GOOGLE_MAPS_DOMAIN_SUFFIXES.flatMap((suffix) => [`google.${suffix}`, `www.google.${suffix}`, `maps.google.${suffix}`]),
)
const GOOGLE_MAPS_SHARE_HOSTS = new Set(['share.google', 'maps.app.goo.gl', 'goo.gl'])

// Ported from backend/src/portalUtils.ts (extractGoogleMapsEmbedUrl +
// normalizeGoogleMapsEmbed combined). Accepts either a raw Google Maps URL
// or an `<iframe src="...">` snippet pasted from Google's own "Share >
// Embed a map" dialog, and only allows Google-owned hosts through.
export function normalizeGoogleMapsEmbed(value: unknown): string {
  const input = String(value || '').trim()
  if (!input) return ''
  const iframeMatch = input.match(/<iframe[^>]+src=(['"])(.*?)\1/i)
  const raw = iframeMatch && iframeMatch[2] ? iframeMatch[2].trim() : input
  if (!raw || !/^https?:\/\//i.test(raw)) return ''

  try {
    const url = new URL(raw)
    const host = url.hostname.toLowerCase()
    const embedHost = GOOGLE_MAPS_EMBED_HOSTS.has(host)
    if (!embedHost && !GOOGLE_MAPS_SHARE_HOSTS.has(host)) return ''
    if (url.username || url.password) return ''

    const path = url.pathname.toLowerCase()
    if (embedHost && path.startsWith('/maps/embed')) return url.toString()
    // A link Google already made for a frame is used as it is; wrapping it would search for the link itself.
    if (embedHost && (path === '/' || path === '/maps') && url.searchParams.get('output') === 'embed') return url.toString()

    const embedUrl = new URL('https://www.google.com/maps')
    embedUrl.searchParams.set('q', url.toString())
    embedUrl.searchParams.set('output', 'embed')
    return embedUrl.toString()
  } catch (_) {
    return ''
  }
}

type SettingsMap = Record<string, string>

export async function loadSettingsMap(env: Env): Promise<SettingsMap> {
  const db = getDb(env)
  const rows = await db.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>()
  const map: SettingsMap = {}
  for (const row of rows) map[row.key] = row.value
  return map
}

// Hostnames this shop has since migrated AWAY from (Aug 28 2026 rebrand
// LeangCosmetics -> LeangBeauty; leangcosmetics.dpdns.org retired completely
// Sep 26 2026 -- no route serves it any more). This is a DENYLIST, not an
// allowlist: removing a retired host from it would make a stale stored
// override pointing at a dead domain be honored again, so retired hosts stay
// here permanently. A stored customer_portal_public_url
// that still points at one of these is stale: it was almost always FROZEN
// there by the portal editor round-tripping the then-current RESOLVED url back
// into the setting (CatalogPage.tsx prefills the override input with
// config.publicUrl, which already includes the env fallback -- so a save
// promotes the fallback into an explicit override), not a deliberate
// external-domain choice. Honoring it makes the live storefront advertise a
// dead domain and shadows a later BUSINESS_OS_PUBLIC_URL change (the exact
// symptom on the Aug-29 deploy: publicUrl stuck on leangcosmetics.dpdns.org
// after the domain moved to leangbeauty.com). We drop such a value and fall
// back to the live env url; a genuine external funnel domain -- any host NOT
// listed here -- is still honored, so the override feature is preserved.
const DEPRECATED_PORTAL_HOSTS = new Set([
  'leangcosmetics.dpdns.org',
  'admin.leangcosmetics.dpdns.org',
  'leangcosmetics.com',
  'www.leangcosmetics.com',
  'admin.leangcosmetics.com',
])

function urlHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch (_) {
    return ''
  }
}

function portalPublicUrl(settings: SettingsMap, env: Env): string {
  const configured = normalizeUrl(settings.customer_portal_public_url)
  const fallback = normalizeUrl(env.BUSINESS_OS_PUBLIC_URL)
  const configuredIsStale = !!configured && DEPRECATED_PORTAL_HOSTS.has(urlHost(configured))
  return ((configuredIsStale ? '' : configured) || fallback).replace(/\/public$/i, '')
}

/**
 * The shop's accounts as the website reads them. A shop that saved the list gets `socialAccounts` (shown ones only, in the owner's order), and
 * the one-account fields then carry the first of each app for a page from before the list. Without a list only those fields are sent.
 */
function portalAccountFields(settings: SettingsMap) {
  const list = publishSocialAccounts(settings)
  const own: SettingsMap = list ? { ...settings, ...list.oldFields } : withoutHiddenContactValues(settings)
  const showContactPhone = normalizeBoolean(own.customer_portal_show_contact_phone, false)
  return {
    ...(list ? { socialAccounts: list.accounts } : {}),
    links: {
      website: publishedOldLink(own.customer_portal_website),
      facebook: publishedOldLink(own.customer_portal_facebook),
      instagram: publishedOldLink(own.customer_portal_instagram),
      telegram: publishedOldLink(own.customer_portal_telegram),
    },
    showWebsite: normalizeBoolean(own.customer_portal_show_website, true),
    showFacebook: normalizeBoolean(own.customer_portal_show_facebook, true),
    showInstagram: normalizeBoolean(own.customer_portal_show_instagram, true),
    showTelegram: normalizeBoolean(own.customer_portal_show_telegram, true),
    linkLabels: {
      website: own.customer_portal_website_label || 'Website',
      facebook: own.customer_portal_facebook_label || 'Facebook',
      instagram: own.customer_portal_instagram_label || 'Instagram',
      telegram: own.customer_portal_telegram_label || 'Telegram',
    },
    contactLinks: {
      messenger: publishedOldLink(own.customer_portal_contact_messenger),
      telegram: publishedOldLink(own.customer_portal_contact_telegram),
      whatsapp: publishedOldLink(own.customer_portal_contact_whatsapp),
      phone: publishedOldLink(own.customer_portal_contact_phone) || (showContactPhone && own.business_phone) || '',
      instagram: publishedOldLink(own.customer_portal_contact_instagram),
    },
    contactLinkLabels: {
      messenger: own.customer_portal_contact_messenger_label || 'Messenger',
      telegram: own.customer_portal_contact_telegram_label || 'Telegram',
      whatsapp: own.customer_portal_contact_whatsapp_label || 'WhatsApp',
      phone: own.customer_portal_contact_phone_label || '',
      instagram: own.customer_portal_contact_instagram_label || 'Instagram',
    },
    showContactMessenger: normalizeBoolean(own.customer_portal_show_contact_messenger, true),
    showContactTelegram: normalizeBoolean(own.customer_portal_show_contact_telegram, true),
    showContactWhatsapp: normalizeBoolean(own.customer_portal_show_contact_whatsapp, false),
    showContactPhone,
    showContactInstagram: normalizeBoolean(own.customer_portal_show_contact_instagram, true),
  }
}

export function buildPortalConfig(settings: SettingsMap, env: Env) {
  const exchangeRate = toNumber(settings.exchange_rate, 4100)
  const pointsBasis = ['usd', 'khr'].includes(String(settings.customer_portal_points_basis || '').toLowerCase())
    ? (String(settings.customer_portal_points_basis).toLowerCase() as 'usd' | 'khr')
    : 'usd'
  const pointsPerUsd = toNumber(settings.customer_portal_points_per_usd, 1)
  const derivedPointsPerKhr = pointsPerUsd > 0 && exchangeRate > 0 ? pointsPerUsd / exchangeRate : 0
  const languageSetting = portalLanguageCode(settings.customer_portal_language) || AUTOMATIC_PORTAL_LANGUAGE
  const shown = withoutHiddenContactValues(settings)
  const accounts = portalAccountFields(settings)
  // A translated app name is published like the name itself: not for an app that is switched off, and none beside the list, whose names are the owner's own.
  const showsApp: Record<string, boolean> = { website: accounts.showWebsite, facebook: accounts.showFacebook, instagram: accounts.showInstagram, telegram: accounts.showTelegram }
  const labelledApps = accounts.socialAccounts ? [] : PORTAL_TRANSLATED_LINK_LABELS.filter((app) => showsApp[app])

  return {
    // Empty when the shop has not typed its name: each reader shows its own neutral wording.
    businessName: settings.business_name || '',
    businessPhone: settings.business_phone || '',
    businessEmail: settings.business_email || '',
    businessAddress: settings.business_address || '',
    addressLink: normalizePortalAddressLink(shown.customer_portal_address_link),
    // N45: the registered identity an online seller has to display (Cambodia's
    // 2019 e-commerce law) and that the privacy/terms/cookie templates fill in.
    // Separate from businessName, which is the display/brand name. WHICH of
    // them are still blank stays an editor-side hint computed from the draft
    // (CatalogEditorSurface.tsx) and is deliberately NOT published here: no
    // visitor feature depends on it, and internal readiness has no business
    // on an anonymous response (owner, 2026-09-14).
    // Where the shop's records are kept, for the privacy policy: 'turso' from the moment this shop's Worker has a Turso address.
    recordsAt: env.TURSO_DB_URL ? 'turso' : 'cloudflare',
    businessLegalName: settings.business_legal_name || '',
    businessRegistrationNumber: settings.business_registration_number || '',
    businessTagline: settings.customer_portal_business_tagline || '',
    // Images every visitor loads: same allowlist as promo card media.
    businessLogo: normalizeSafeLinkUrl(settings.customer_portal_logo_image) || '',
    businessFavicon: normalizeSafeLinkUrl(settings.customer_portal_favicon_image) || '',
    businessCover: normalizeSafeLinkUrl(settings.customer_portal_cover_image) || '',
    // The Website Editor's logo slider ranges and defaults.
    logoSize: clampPortalWhole(settings.customer_portal_logo_size, 48, 144, 80),
    logoFit: String(settings.customer_portal_logo_fit || '').trim().toLowerCase() === 'contain' ? 'contain' : 'cover',
    logoZoom: clampPortalWhole(settings.customer_portal_logo_zoom, 80, 180, 100),
    logoPositionX: clampPortalWhole(settings.customer_portal_logo_position_x, 0, 100, 50),
    logoPositionY: clampPortalWhole(settings.customer_portal_logo_position_y, 0, 100, 50),
    showLogo: normalizeBoolean(settings.customer_portal_show_logo, true),
    showCover: normalizeBoolean(settings.customer_portal_show_cover, true),
    showPhone: normalizeBoolean(settings.customer_portal_show_phone, true),
    showEmail: normalizeBoolean(settings.customer_portal_show_email, true),
    showAddress: normalizeBoolean(settings.customer_portal_show_address, true),
    showAbout: normalizeBoolean(settings.customer_portal_show_about, true),
    // Empty title: the storefront shows its own translated "About".
    aboutTitle: capPortalText(settings.customer_portal_about_title, MAX_PORTAL_ABOUT_TITLE_LENGTH),
    aboutContent: capPortalText(settings.customer_portal_about_content, MAX_PORTAL_ABOUT_TEXT_LENGTH),
    aboutBlocks: normalizePortalAboutBlocks(settings.customer_portal_about_blocks),
    aboutImage: normalizePortalUploadPath(settings.customer_portal_about_image) || '',
    aboutImageAlt: normalizePortalImageAlt(settings.customer_portal_about_image_alt),
    showCatalog: normalizeBoolean(settings.customer_portal_show_catalog, true),
    // Guest membership lookup was removed. Signed-in customers see their own
    // membership ID in the account drawer instead of exposing an ID oracle.
    showMembership: false,
    showFaq: normalizeBoolean(settings.customer_portal_show_faq, true),
    faqTitle: settings.customer_portal_faq_title || 'Frequently asked questions',
    faqItems: normalizePortalFaqItems(settings.customer_portal_faq_items),
    // The editor's "Promotions and posts" cards. Same "editor saves it,
    // buildPortalConfig never sent it" gap as the toggles and contact
    // blocks below: PublicCatalogPage.tsx read displayConfig.promoItems /
    // promotionsTitle / promotionsIntro / showPromotions, and the live
    // /config never carried any of them, so the cards (and every product
    // link on them) only ever showed in the editor's own preview. An empty
    // title lets the storefront use its localised "Featured offers".
    showPromotions: normalizeBoolean(settings.customer_portal_show_promotions, true),
    promotionsTitle: settings.customer_portal_promotions_title || '',
    promotionsIntro: settings.customer_portal_promotions_intro || '',
    promoItems: normalizePortalPromoItems(settings.customer_portal_promo_items),
    showPrices: portalShowsPrices(settings),
    showOutOfStockProducts: normalizeBoolean(settings.customer_portal_show_out_of_stock_products, true),
    // Master switch for the In Stock/Low Stock/Out of Stock badge on each
    // product card AND the stock-status filter pills above the grid --
    // both are gated on this one flag (frontend: CatalogProductsSection.tsx;
    // backend: buildPortalProductFilters below, which also ignores an
    // explicit ?stockState= query param when this is off, so hiding the
    // filter pills can't be bypassed by calling the API directly).
    showStockStatus: normalizeBoolean(settings.customer_portal_show_stock_status, true),
    // Per-product-card detail toggles (editor: CatalogEditorSurface.tsx
    // "showProductBrand" etc). These were saved to settings and used by
    // the editor's own live preview (CatalogProductsSection.tsx) but were
    // never read back out here, so the real public portal always showed
    // every field regardless of what the merchant turned off -- toggles
    // were no-ops on the live site even though they visibly worked in the
    // preview. Wired through the same settings keys CatalogPage.tsx saves.
    showProductBrand: normalizeBoolean(settings.customer_portal_show_product_brand, true),
    showProductCategory: normalizeBoolean(settings.customer_portal_show_product_category, true),
    showProductDescription: normalizeBoolean(settings.customer_portal_show_product_description, true),
    showProductDiscount: normalizeBoolean(settings.customer_portal_show_product_discount, true),
    showTopSellerBadge: normalizeStoredSwitch(settings.customer_portal_show_top_seller_badge, true),
    showTopProductBadge: normalizeStoredSwitch(settings.customer_portal_show_top_product_badge, true),
    showRecommendedBadge: normalizeStoredSwitch(settings.customer_portal_show_recommended_badge, true),
    // The storefront has never shown these two without a stored choice.
    showPromotionBadge: normalizeStoredSwitch(settings.customer_portal_show_promotion_badge, false),
    showNewArrivalBadge: normalizeStoredSwitch(settings.customer_portal_show_new_arrival_badge, false),
    highlightRankLimit: clampPortalWhole(settings.customer_portal_highlight_rank_limit, 1, 10, 3),
    recommendedProductIds: normalizePortalRecommendedProductIds(settings.customer_portal_recommended_product_ids),
    // Same "editor reads it correctly, buildPortalConfig never sent it to
    // the real public site" gap already fixed twice for other toggles
    // above (out-of-stock, per-field show* toggles) -- this one was still
    // missing here entirely, so a merchant turning translation off in the
    // editor had no effect on the live portal (the frontend's own default
    // is `true`, so a missing field was silently read as "on").
    translateWidgetEnabled: normalizeBoolean(settings.customer_portal_translate_widget_enabled, true),
    languageSetting,
    language: languageSetting === AUTOMATIC_PORTAL_LANGUAGE ? 'en' : languageSetting,
    translations: normalizePortalTranslations(settings.customer_portal_translations, labelledApps),
    aiEnabled: planHasFeature(env, 'ai') && normalizeBoolean(settings.customer_portal_ai_enabled, true),
    // G38 owner ruling (6 Oct, superseding the 5 Oct answer): phone + password
    // sign-ups are OFF until the owner turns them on. An unset setting
    // therefore means paused; a saved value keeps its meaning, so only an
    // explicit true opens sign-up. Existing accounts always sign in.
    signupEnabled: normalizeBoolean(settings.customer_portal_signup_enabled, false),
    aiTitle: settings.customer_portal_ai_title || 'Beauty Assistant',
    aiIntro: capPortalText(settings.customer_portal_ai_intro, MAX_PORTAL_AI_INTRO_LENGTH),
    aiDisclaimer: settings.customer_portal_ai_disclaimer
      || 'AI generated, for reference only. For more accurate inquiries, please contact our store on Instagram or Facebook.',
    aiProviderId: Number(settings.customer_portal_ai_provider_id || 0) || null,
    // Merchant-supplied extra system instructions for the portal AI chat
    // assistant, forwarded into the prompt built by lib/portalAi.ts.
    aiPrompt: settings.customer_portal_ai_prompt || '',
    publicUrl: portalPublicUrl(settings, env),
    // The RAW stored override, separate from the resolved publicUrl above. The
    // portal editor prefills its "Public customer URL" input from THIS (not the
    // resolved publicUrl), so a blank override stays blank on save instead of
    // freezing the env fallback into an explicit stored override -- the root
    // cause behind the stale-publicUrl symptom the deprecated-host guard in
    // portalPublicUrl neutralises. Empty when the merchant has set no override.
    publicUrlOverride: normalizeUrl(settings.customer_portal_public_url),
    publicPath: settings.customer_portal_path || '/',
    ...accounts,
    title: settings.customer_portal_title || settings.business_name || '',
    intro: settings.customer_portal_intro || '',
    heroGradientStart: settings.customer_portal_hero_gradient_start || '#0f172a',
    heroGradientMid: settings.customer_portal_hero_gradient_mid || '#14532d',
    heroGradientEnd: settings.customer_portal_hero_gradient_end || '#ea580c',
    exchangeRate: toNumber(settings.exchange_rate, 4100),
    priceDisplay: settings.customer_portal_price_display || settings.display_currency || 'USD',
    refreshSeconds: Math.min(120, Math.max(5, Math.round(toNumber(settings.customer_portal_refresh_seconds, 20)))),
    gridColumnsAuto: normalizeBoolean(settings.customer_portal_grid_columns_auto, true),
    ...portalAnnouncementConfig({
      enabled: normalizeBoolean(settings.customer_portal_announcement_enabled, false),
      textEn: settings.customer_portal_announcement_text_en,
      textKm: settings.customer_portal_announcement_text_km,
      link: settings.customer_portal_announcement_link,
      start: settings.customer_portal_announcement_start,
      end: settings.customer_portal_announcement_end,
    }),
    gridColumnsMobile: Math.min(3, Math.max(1, Math.round(toNumber(settings.customer_portal_grid_columns_mobile, 1)))),
    gridColumnsDesktop: Math.min(8, Math.max(2, Math.round(toNumber(settings.customer_portal_grid_columns_desktop, 4)))),
    googleMapsEmbed: normalizeGoogleMapsEmbed(shown.customer_portal_google_maps_embed),
    showGoogleMap: normalizeBoolean(settings.customer_portal_show_google_map, true),
    // The owner's master switch for the whole membership-points programme
    // (user, Sep 4 2026: "make the membership points on off in settings").
    //
    // It lives on `config` rather than being read at each call site because
    // `summarizePoints` below is the ONE balance formula three surfaces share
    // (portal.ts here, contacts.ts's computeCustomerPointsMap, and sales.ts's
    // checkout re-validation). Gating anywhere else would let one surface keep
    // showing a balance the shop has switched off -- which is exactly the
    // Part-77 defect: POS displayed a balance and checkout then refused it.
    //
    loyaltyPointsEnabled: loyaltyPointsEnabled(settings.loyalty_points_enabled),
    pointsBasis,
    pointsPerUsd,
    pointsPerKhr: toNumber(settings.customer_portal_points_per_khr, derivedPointsPerKhr),
    redeemPoints: Math.max(1, Math.floor(toNumber(settings.customer_portal_redeem_points, 100))),
    redeemValueUsd: normalizeRedeemValueUsd(settings.customer_portal_redeem_value_usd, 1),
    redeemValueKhr: normalizeRedeemValueKhr(settings.customer_portal_redeem_value_khr, exchangeRate),
    membershipInfoText: settings.customer_portal_membership_info_text
      || 'Membership points are reviewed and applied by staff during checkout. Redemption uses whole units only.',
    // N45: OFF until the merchant turns it on. This flag gates a route that
    // accepts customer photographs; a feature that collects personal data
    // must not be live on every install merely because nobody said no. The
    // stored setting still wins in both directions, so an install that has
    // already switched it on is unaffected -- only the ABSENT setting's
    // meaning changes.
    submissionEnabled: normalizeBoolean(settings.customer_portal_submission_enabled, false),
    submissionRewardPoints: Math.max(0, Math.floor(toNumber(settings.customer_portal_submission_reward_points, 5))),
    submissionInstructions: settings.customer_portal_submission_instructions
      || 'Share the business on social media, then upload screenshots here for staff review.',
    // Same "editor saves it, buildPortalConfig never sends it" gap already
    // fixed above for translateWidgetEnabled, the per-field show* toggles,
    // and the whole contact-links block: CatalogPage.tsx (Aug 24 request,
    // Part 326 backlog item 3) saves these under
    // customer_portal_product_caution_default/_need_more_details_default,
    // and ProductDetailFlyout.tsx already renders them as the portal-wide
    // Caution/Need-More-Details fallback on every product -- but this
    // function never read them back out, so the real public storefront
    // always fell back to the frontend's hardcoded generic copy
    // ("Contact us for more product details." / no caution shown) instead
    // of the merchant's own saved text, even though the editor's own live
    // preview (which builds displayConfig straight from its own draft
    // state, not a round trip through this endpoint) showed it correctly.
    productCautionDefault: settings.customer_portal_product_caution_default || '',
    productNeedMoreDetailsDefault: settings.customer_portal_product_need_more_details_default || '',
  }
}

// Root cause of "brand/category filter showing irrelevant/empty options":
// these two lists used to be sourced independently of what the catalog
// query below actually shows -- `categories` was every row in the
// `categories` table regardless of whether any product used it (a
// category created, then never assigned or later emptied out, stayed a
// selectable filter forever), and `brands` only checked `is_active`, not
// stock -- a brand whose only products were active-but-out-of-stock still
// showed as a filter option even though the catalog query below (and
// every filtered product search) excludes out-of-stock items, so picking
// it always landed on an empty result. Both queries now scope to exactly
// the same "actually visible in the portal" condition buildPortalCatalog
// uses (`is_active = 1 AND stock_quantity > out_of_stock_threshold`), so
// a filter option only ever appears when it can actually return
// something.
//
// Follow-up root cause of "category filter only ever shows All": the fix
// above kept categories sourced via an INNER JOIN against the separate
// `categories` lookup table (`products.category` is free text, not an FK
// -- see migrations/0001_init.sql -- so this was a case-insensitive
// trimmed name match). That join silently drops any category that's set
// as free text on a product but was never *also* created as its own row
// in that lookup table (e.g. typed directly during a product edit, or
// arriving via CSV import) -- exactly the gap between "admin shows every
// real category" and "portal shows only All", since the admin's own
// equivalent (routes/products.ts's loadProductFilters) never joins
// against the lookup table at all, it just selects DISTINCT values off
// products directly -- the same thing `brands` below already does, which
// is why brand filtering was unaffected. Category now matches that same
// direct, lookup-table-independent approach.
//
// This used to be a plain constant that ALWAYS excluded out-of-stock
// products, no matter what. That silently overrode the merchant's own
// "Show out-of-stock products" toggle (customer_portal_show_out_of_stock_
// products / config.showOutOfStockProducts): the setting only ever got
// read back out on the frontend as an *extra* client-side filter
// (CatalogPage.tsx) that could hide items further, never as something
// that could un-hide items the backend had already dropped from the
// response entirely -- so turning the toggle on did nothing, and the
// portal's total-products count, category/brand filter lists, and grid
// were all short by however many products were out of stock. Now a
// function of that setting: still excludes when the merchant wants
// out-of-stock hidden (matching the historical default), but includes
// everything (still gated on is_active) when they've asked to show it.
//
// "Out of stock" here is the SAME out level the card's badge and the Out pill use (portalStockLevelSql, owner decision of 16 Nov 2026,
// "Website's own levels"): the website's out level in website-wide mode when it is filled in, else the product's own. Hiding by the
// product's column alone listed cards that wear "Out of stock" and hid products the badge calls Low. With no website out level (product
// mode, or an empty field) the fragment is byte-identical to what it always was.
export function portalVisibleProductFilter(showOutOfStockProducts: boolean, rule: PortalStockRule = DEFAULT_PORTAL_STOCK_RULE): string {
  return showOutOfStockProducts
    ? 'p.is_active = 1'
    : `p.is_active = 1 AND COALESCE(p.stock_quantity, 0) > ${portalStockLevelSql(rule).out}`
}

// Category-first, name-second default browsing order for the public
// catalog -- mirrors the admin Products/Inventory pages' own two-level
// sort (Part 226: category header first, A-Z; products A-Z within each
// category), but done here as a real SQL ORDER BY rather than client-side
// grouping, since this endpoint is server-paginated and each page only
// ever sees its own slice of rows. Blank/whitespace-only category sorts
// last (the "Uncategorized" bucket), same precedence Part 226 gave it on
// the admin side, via the leading CASE tier rather than relying on empty
// string sorting first alphabetically. Shared by buildPortalCatalog's
// bootstrap snapshot and /catalog/products/search's own no-search-term
// default so the two never drift into two different browsing orders.
// 6.5: group-level brand-first sort key (blank brands keyed to sort
// last) -- the per-FAMILY twin of the row order below, fed to the shared
// familyPagination helper as family_sort_value.
const PORTAL_BRAND_SORT_KEY_SQL = "CASE WHEN trim(COALESCE(p.brand, '')) = '' THEN '1' ELSE '0' END || lower(trim(COALESCE(p.brand, '')))"
const PORTAL_CATEGORY_SORT_KEY_SQL = "CASE WHEN trim(COALESCE(p.category, '')) = '' THEN '1' ELSE '0' END || lower(trim(COALESCE(p.category, '')))"
// A card shows its name group's HIGHEST-priced row, and familyPagination takes
// MAX of this per family, so a price sort orders by the number on the card.
const PORTAL_PRICE_SORT_SQL = 'COALESCE(p.selling_price_usd, 0)'

// PUBLIC-FILTER-MENU (owner, 5 Oct): "put view + sort in the filter menu;
// default by brand, user can switch." The storefront's View (how the grid is
// grouped) and Sort (the order inside each group) arrive as the `view` and
// `sort` query params of the search endpoint.
//
// Both are ALLOWLISTS. A value outside them -- a stale bookmark, a hand-edited
// URL, an injection attempt -- is not an error and is never echoed into SQL:
// it falls back to the default. The ORDER BY text below is picked from fixed
// strings by the parsed key, so no request value ever reaches a query. The
// frontend mirrors these two lists in components/catalog/portalBrowse.ts;
// tests/portalBrowse.test.ts reads this file and fails if they drift.
export const PORTAL_BROWSE_VIEWS = ['brand', 'category', 'all'] as const
export const PORTAL_BROWSE_SORTS = ['featured', 'name_asc', 'name_desc', 'price_asc', 'price_desc'] as const
export type PortalBrowseView = typeof PORTAL_BROWSE_VIEWS[number]
export type PortalBrowseSort = typeof PORTAL_BROWSE_SORTS[number]
export const DEFAULT_PORTAL_BROWSE_VIEW: PortalBrowseView = 'brand'
export const DEFAULT_PORTAL_BROWSE_SORT: PortalBrowseSort = 'featured'

// A price sort over a store that hides its prices would leak the price order
// through the grid, so it is treated as an unknown sort there.
export function parsePortalBrowse(query: Record<string, string | undefined>, allowPriceSort = true): { view: PortalBrowseView; sort: PortalBrowseSort } {
  const view = String(query.view ?? '').trim().toLowerCase()
  const sort = String(query.sort ?? '').trim().toLowerCase()
  const knownSort = (PORTAL_BROWSE_SORTS as readonly string[]).includes(sort) ? sort as PortalBrowseSort : DEFAULT_PORTAL_BROWSE_SORT
  return {
    view: (PORTAL_BROWSE_VIEWS as readonly string[]).includes(view) ? view as PortalBrowseView : DEFAULT_PORTAL_BROWSE_VIEW,
    sort: !allowPriceSort && knownSort.startsWith('price_') ? DEFAULT_PORTAL_BROWSE_SORT : knownSort,
  }
}

// What the paginator needs for one (view, sort): the per-row group key (null =
// no grouping), the per-row price key (null = unused), the family ORDER BY
// tail, and whether search relevance still leads. `featured` is the original
// storefront order -- promotions first, then the group, then name -- and keeps
// relevance ahead of it while a search term is typed. Any explicit sort is the
// shopper's own instruction and outranks relevance and the promoted block.
export function buildPortalBrowseOrder(view: PortalBrowseView, sort: PortalBrowseSort) {
  const groupSortSql = view === 'brand' ? PORTAL_BRAND_SORT_KEY_SQL : view === 'category' ? PORTAL_CATEGORY_SORT_KEY_SQL : null
  const priceSort = sort === 'price_asc' || sort === 'price_desc'
  const tail = [
    groupSortSql ? 'family_sort_value ASC' : '',
    sort === 'price_asc' ? 'family_num_sort ASC' : sort === 'price_desc' ? 'family_num_sort DESC' : '',
    sort === 'name_desc' ? 'family_name DESC' : 'family_name ASC',
  ].filter(Boolean).join(', ')
  return {
    groupSortSql,
    numericSortSql: priceSort ? PORTAL_PRICE_SORT_SQL : null,
    tail,
    relevanceLeads: sort === 'featured',
  }
}


// SECURITY BOUNDARY (public storefront payload). This helper is the LAST
// step before product rows reach shoppers, and it does two jobs:
//
// 1. Computes what the storefront is actually allowed to know about stock:
//    a per-product `stock_status` ('in_stock'|'low_stock'|'out_of_stock')
//    plus `branch_availability` [{branch_id, status}] so the branch filter
//    and per-branch badge keep working (a shopper may ask "is this at the
//    branch near me" -- the ANSWER is public, the ledger is not). The rule
//    is the storefront's OWN thresholds, by owner decision of 16 Nov 2026
//    ("Website's own levels"): the Website Editor's customer_portal_* levels
//    when the editor is set to website-wide thresholds and a level is filled
//    in, and otherwise the SHOP's low-stock setting (lib/lowStockSettings.ts:
//    per-product, or the Settings global, or none when alerts are off) -- never
//    a fixed 10. Out when qty <= the out level (the website's, else the
//    product's out_of_stock_threshold, default 0), low when above that and qty
//    <= the low level, else in. Inventory, the bell and the Dashboard keep the
//    shop setting and never see the website levels. The badge, the per-branch
//    availability, the filter pills (buildPortalProductFilters) and the AI
//    assistant all resolve through resolvePortalStockRule below, from the
//    SAME settings read, so a badge and the list under it cannot disagree.
//
// 2. REDACTS the raw fields the computation consumed: stock_quantity,
//    low_stock_threshold, out_of_stock_threshold, and the old per-branch
//    quantity array (branch_stock) never leave the server. Exact counts and
//    reorder thresholds are internal inventory intel (see the AI path's
//    matching allowlist below) -- they were previously embedded verbatim in
//    the public bootstrap HTML and every search response.
//
// Chunked for D1's 100-bound-parameter ceiling, and branches read once
// instead of per chunk -- see routes/products.ts's attachBranchStock,
// which this is the portal-side port of and which took GET /api/products
// down in production with exactly this unbounded `IN (...)`.
type PortalStockStatus = 'in_stock' | 'low_stock' | 'out_of_stock'

// The Website Editor's own levels (CatalogEditorSurface "Catalog settings").
// They count only in 'global' ("Use website-wide thresholds") mode, exactly
// as before; in 'product' mode the shop's rule resolves each product.
//
// Lead ruling, 16 Nov 2026 (owner rule "Website's own levels", which does not name the mode): the website levels apply ONLY in website-wide mode.
// In per-product mode each product's own threshold applies, as the editor's mode selector says, and the editor shows no level inputs there. In the
// shop's Settings, a global mode means the one Settings number stands in for every product's own low threshold.
export const PORTAL_STOCK_LEVEL_KEYS = [
  'customer_portal_stock_threshold_mode',
  'customer_portal_low_stock_threshold',
  'customer_portal_out_of_stock_threshold',
] as const

export interface PortalStockRule {
  /** The shop's low-stock setting: what an empty website level falls back to. */
  shop: LowStockConfig
  /** The website's low level, or null when it is not set (use the shop's). */
  low: number | null
  /** The website's out-of-stock level, or null when it is not set (use the product's own, default 0). */
  out: number | null
}

export const DEFAULT_PORTAL_STOCK_RULE: PortalStockRule = { shop: DEFAULT_LOW_STOCK_CONFIG, low: null, out: null }

// Blank, non-numeric, infinite or negative = not set (the editor saves a
// whole number or decimal from 0 up). Blank used to read as 0 (Number('')).
function portalWebsiteLevel(raw: unknown): number | null {
  const text = String(raw ?? '').trim()
  if (text === '') return null
  const value = Number(text)
  return Number.isFinite(value) && value >= 0 ? value : null
}

/** The storefront's rule from any settings map: the website's levels when set, else the shop's. */
export function resolvePortalStockRule(settings?: Record<string, unknown> | null): PortalStockRule {
  const map = settings || {}
  const shop = resolveLowStockConfig(map)
  if (String(map.customer_portal_stock_threshold_mode || '') !== 'global') return { shop, low: null, out: null }
  return {
    shop,
    low: portalWebsiteLevel(map.customer_portal_low_stock_threshold),
    out: portalWebsiteLevel(map.customer_portal_out_of_stock_threshold),
  }
}

// The same two levels as SQL fragments, for the filter pills. Website levels
// are validated finite numbers, so inlining them is safe.
function portalStockLevelSql(rule: PortalStockRule): { out: string; low: string } {
  return {
    out: rule.out === null ? 'COALESCE(p.out_of_stock_threshold, 0)' : String(rule.out),
    low: rule.low === null ? lowStockThresholdSql(rule.shop, 'p.low_stock_threshold') : String(rule.low),
  }
}

// Every settings row the storefront's stock rule reads: the website's three plus the shop's three. Fixed constant keys
// (no user text), quoted for a literal IN (...) list. Built per call, not at module load, so a test that loads this route
// with an inert lib/lowStockSettings stub still loads it.
function portalStockRuleKeysSql(): string {
  return [...PORTAL_STOCK_LEVEL_KEYS, ...LOW_STOCK_SETTING_KEYS].map((key) => `'${key}'`).join(', ')
}

// Out first, then low strictly above out -- the same order isLowStock and every
// SQL filter use. A non-numeric product out threshold counts as 0, as
// COALESCE(.., 0) does in SQL.
export function portalStockStatusFor(rule: PortalStockRule, quantity: number, rawLow: unknown, rawOut: unknown): PortalStockStatus {
  const productOut = Number(rawOut)
  const out = rule.out ?? (Number.isFinite(productOut) ? productOut : 0)
  if (quantity <= out) return 'out_of_stock'
  const low = rule.low ?? effectiveLowStockThreshold(rule.shop, rawLow)
  if (quantity <= low) return 'low_stock'
  return 'in_stock'
}

// With the merchant's stock-status switch off the statuses are not computed or
// published at all (hidden: true); membership filtering stays server-side.
async function attachPortalStockStatus(env: Env, products: Array<Record<string, unknown>>): Promise<{ hidden: boolean; products: Array<Record<string, unknown>> }> {
  const ids = Array.from(new Set(products.map((p) => Number(p.id)).filter((id) => Number.isFinite(id) && id > 0)))
  if (!ids.length) return { hidden: false, products }
  const db = getDb(env)
  // The rule's six rows (website levels + the shop's setting) ride in the ONE settings read this function
  // already made: no extra call on a cold isolate, and the badge reads the same instant as the pills.
  const [branchRows, thresholdRows] = await Promise.all([
    db.prepare(`
      SELECT id FROM branches WHERE is_active = 1 ORDER BY is_default DESC, id ASC
    `).all<{ id: number }>(),
    db.prepare(`
      SELECT key, value FROM settings
      WHERE key IN ('customer_portal_show_stock_status', ${portalStockRuleKeysSql()})
    `).all<{ key: string; value: string }>(),
  ])
  const thresholdSettings = Object.fromEntries((thresholdRows || []).map((row) => [row.key, row.value]))
  if (!normalizeBoolean(thresholdSettings.customer_portal_show_stock_status, true)) return { hidden: true, products: [] }
  const rule = resolvePortalStockRule(thresholdSettings)
  const stockRows = await selectInChunks(ids, 0, (chunk) => {
    const { sql, params } = buildInClause('id', chunk)
    return db.prepare(`
      SELECT product_id, branch_id, COALESCE(quantity, 0) AS quantity
      FROM branch_stock
      WHERE product_id IN (${sql})
    `).all<{ product_id: number; branch_id: number; quantity: number }>(params)
  })
  const quantityByProductBranch = new Map<string, number>()
  for (const row of stockRows) quantityByProductBranch.set(`${row.product_id}:${row.branch_id}`, row.quantity)

  return { hidden: false, products: products.map((product) => {
    const {
      stock_quantity: rawQuantity,
      low_stock_threshold: rawLow,
      out_of_stock_threshold: rawOut,
      branch_stock: _neverServed,
      ...publicFields
    } = product
    const productId = Number(product.id)
    return {
      ...publicFields,
      stock_status: portalStockStatusFor(rule, Number(rawQuantity || 0), rawLow, rawOut),
      branch_availability: branchRows.map((branch) => ({
        branch_id: branch.id,
        status: portalStockStatusFor(rule, quantityByProductBranch.get(`${productId}:${branch.id}`) || 0, rawLow, rawOut),
      })),
    }
  }) }
}

async function buildPortalMeta(env: Env, showOutOfStockProducts: boolean, rule: PortalStockRule) {
  const db = getDb(env)
  const visibleFilter = portalVisibleProductFilter(showOutOfStockProducts, rule)
  // GROUP BY the normalized value rather than plain DISTINCT -- see the
  // matching fix/comment in routes/products.ts's loadProductFilters() for
  // why (imported data with inconsistent brand/category casing produced
  // two identical-looking dropdown rows that were different filter values).
  // web_list: with every active product shown, each menu goes from name to name in its index (lib/websiteList.ts) instead of reading every product.
  const stepped = showOutOfStockProducts && await readSwitch(env, 'web_list')
  const menu = async (column: 'brand' | 'category', grouped: () => Promise<{ name: string }[]>) => {
    if (!stepped) return grouped()
    try {
      return await db.prepare(websiteMenuSql(column)).all<{ name: string }>()
    } catch (error) {
      console.error('[portal] menu by index failed, using the default statement', error instanceof Error ? error.message.slice(0, 200) : 'non-error throw')
      return grouped()
    }
  }
  const [categories, brands, branches] = await Promise.all([
    menu('category', () => db.prepare(`
      SELECT MIN(trim(p.category)) AS name
      FROM products p INDEXED BY idx_products_portal_categories
      WHERE ${visibleFilter} AND trim(COALESCE(p.category, '')) <> ''
      GROUP BY lower(trim(p.category))
      ORDER BY lower(trim(p.category)) ASC
    `).all<{ name: string }>()),
    menu('brand', () => db.prepare(`
      SELECT MIN(trim(p.brand)) AS name
      FROM products p INDEXED BY idx_products_portal_brands
      WHERE ${visibleFilter} AND trim(COALESCE(p.brand, '')) <> ''
      GROUP BY lower(trim(p.brand))
      ORDER BY lower(trim(p.brand)) ASC
    `).all<{ name: string }>()),
    // Branch id+name is deliberately public: these are the shop's store
    // locations, and they power the storefront's "available at branch"
    // filter. Everything else about a branch (its stock ledger, per-branch
    // quantities) stays server-side -- see attachPortalStockStatus.
    db.prepare('SELECT id, name FROM branches WHERE is_active = 1 ORDER BY is_default DESC, lower(name) ASC').all<{ id: number; name: string }>(),
  ])
  return {
    categories: categories || [],
    brands: brands || [],
    branches: branches || [],
  }
}

async function buildPortalCatalog(env: Env, showOutOfStockProducts: boolean, showPrices: boolean, rule: PortalStockRule, keep: PortalKeep): Promise<PortalBodyResult> {
  const db = getDb(env)
  const visibleFilter = portalVisibleProductFilter(showOutOfStockProducts, rule)
  const page = 1
  // Matches the search endpoint's own default below (Part 202) -- this
  // snapshot is what cachedPortal?.catalog?.pageSize on the frontend
  // initializes from, so the two must agree or the first live page fetch
  // after hydration would jump size out from under the visitor.
  const pageSize = 50
  // 6.5: group-counted, matching the search endpoint and the rail.
  const [snapshotRules, promotionEdgeSeconds] = await Promise.all([loadActivePromotionRules(db), portalPromotionEdgeSeconds(env)])
  const ttl = cappedTtl(portalCatalogTtl(showOutOfStockProducts), promotionEdgeSeconds), startedAt = Date.now()
  const snapshotParams: Record<string, unknown> = {}
  const snapshotPromotedRankSql = `CASE WHEN ${productPromotedSql(snapshotRules, snapshotParams)} THEN 1 ELSE 0 END`
  // Discount + multi-taxonomy columns (G1, Part 391): the portal's price
  // presentation (portalCatalogDisplay.ts) and the shared promotion kernel
  // both read discount_*/categories/brands, but this snapshot never
  // selected them -- so the storefront could not actually show a
  // per-product discount price or badge no matter what the merchant's
  // "show product discount" setting said. All customer-facing fields;
  // costs stay unselected.
  // G1 promoted-first + G4 brand-first + 6.5 group pagination, via the
  // shared familyPagination helper (one ordering/paging rule with the
  // search endpoint).
  const snapshotOptions: FamilyPaginationOptions = {
    db,
    selectColumns: `p.id, p.name, p.category, p.brand, p.categories, p.brands, p.unit, p.description,
           p.selling_price_usd, p.selling_price_khr, p.stock_quantity,
           p.low_stock_threshold, p.out_of_stock_threshold, p.image_path,
           p.discount_enabled, p.discount_type, p.discount_percent,
           p.discount_amount_usd, p.discount_amount_khr, p.discount_label,
           p.discount_badge_color, p.discount_starts_at, p.discount_ends_at`,
    joinSql: '',
    whereSql: `WHERE ${visibleFilter}`,
    params: snapshotParams,
    page,
    pageSize,
    familyOrderSql: 'family_promoted DESC, family_sort_value ASC, family_name ASC',
    intraFamilyOrderSql: 'lower(name) ASC, id ASC',
    promotedRankSql: snapshotPromotedRankSql,
    familySortValueSql: PORTAL_BRAND_SORT_KEY_SQL,
    // One ranking pass (the family total rides on it) and a keyed fetch of the page's rows, not a COUNT plus two walks of the catalogue.
    seekPage: true,
    parentSeek: true,
  }
  const ordered = await orderedPortalList(env, keep, {}, ttl, snapshotOptions)
  const snapshot = ordered ? await portalListPage(snapshotOptions, ordered.list) : await paginateProductFamilies<Record<string, unknown>>(snapshotOptions)
  const items = snapshot.items
  const total = snapshot.total
  const portalRules = snapshotRules
  // p6/efficiency-3: attachPortalStockStatus (branches + threshold settings +
  // chunked branch_stock reads) and the initials/A-Z rail query below are
  // independent -- the rail counts across the WHOLE visible product set via
  // visibleFilter, not this page's `items` -- so they used to run as two
  // sequential awaits for no reason. Fan them out together.
  //
  // Two things were wrong here, and both made the storefront's A-Z rail
  // disagree with what the page below it actually shows.
  //
  // 1. `is_active = 1` instead of visibleFilter. The merchant's
  //    "hide out-of-stock products" setting was ignored, so letters counted
  //    products the shopper could never reach -- and the rail then CHANGED
  //    the moment they searched, because the search path
  //    (/catalog/products/search) already builds its initials through
  //    buildPortalProductFilters correctly. Same bug the comment above
  //    visibleFilter says was fixed for meta and catalog; initials was
  //    missed.
  //
  // 2. COUNT(*) counts ROWS, but a name group is one product everywhere
  //    else -- it is one card on the storefront, one row in admin, and one
  //    unit of pagination. Counting rows made the rail claim more products
  //    under a letter than the grid could possibly render.
  //
  // name_key is the trigger-maintained lower(trim(name)) column from
  // migration 0010, so this groups exactly the way the rest of the app does
  // and uses the existing index rather than a fresh expression.
  // G4: the rail indexes BRANDS now -- one letter per brand initial,
  // counting distinct products under brands starting with it.
  // The A-Z rail is a facet, not the catalog itself: a shopper missing the
  // letter filter for one request still needs the products below it. Before
  // this fix, Promise.all rejected the WHOLE batch (including the real
  // catalog page from attachPortalStockStatus) the moment this query alone
  // failed, turning one degraded facet into a 500 for the entire storefront.
  // Settle it independently and fall back to an empty rail.
  // 6.0.889: the page leaves here WITHOUT stock -- it is the cacheable body;
  // withLivePortalStock attaches statuses per response (see Public read caching).
  const [itemsWithoutStock, initials] = await Promise.all([
    withoutPortalStockFields((items || []) as Array<Record<string, unknown>>, showPrices),
    // Wrapped in Promise.resolve() before .catch() so this settles
    // independently of the fixture's exact return shape (a real D1
    // PreparedStatement.all() is already a Promise, but this must not
    // assume every prepare().all() implementation returns one).
    ordered ? ordered.list.letters : Promise.resolve(db.prepare(`
      SELECT upper(substr(trim(p.brand), 1, 1)) AS value,
             COUNT(DISTINCT COALESCE(NULLIF(p.name_key, ''), CAST(p.id AS TEXT))) AS count
      FROM products p INDEXED BY idx_products_portal_letters
      WHERE ${visibleFilter} AND trim(COALESCE(p.brand, '')) <> ''
      GROUP BY value
      ORDER BY value ASC
    `).all<{ value: string; count: number }>()).catch(() => [] as { value: string; count: number }[]),
  ])
  return { ttl: bodyTtl(startedAt, ttl, ordered), value: {
    items: itemsWithoutStock,
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    initials: initials || [],
    // G1: the storefront prices/badges with the SAME kernel POS charges
    // with (frontend/src/utils/promotionRules.ts, hand-synced mirror of
    // lib/promotionRules.ts) -- the active rule set rides the catalog
    // payload so the portal never invents its own promotion math.
    promotion_rules: portalRules,
  } }
}

// ---------------------------------------------------------------------------
// Public read caching (6.0.889)
// ---------------------------------------------------------------------------
// Workers Cache API (`caches.default`), not KV: populating a KV entry costs a
// write and KV writes are capped per day (lib/quotaGuard.ts); the Cache API is
// the per-PoP HTTP cache with no such cap. Every endpoint here is anonymous
// and returns nothing visitor-specific.
//
// A catalog response is two edge entries:
//   body  -- the page/search/meta/config payload with every stock field
//            removed, keyed on the products + settings versions. Sales bump
//            only 'stock', so a sale no longer forces the expensive rebuild
//            (48k + 36k + 12k rows cold @3,000 products, AUDIT-D1-COST row 11).
//   stock -- stock_status + branch_availability for that body's ids, keyed on
//            products + settings + stock versions and kept at most
//            PORTAL_STOCK_TTL_SECONDS whatever any version says.
// Staleness a shopper can see (the browser revalidates every use, 304 when
// unchanged):
//   - stock badge: <= 30 s after a sale/stock change (stock entry TTL; usually
//     sooner, as the stock version changes the key);
//   - membership that depends on stock (out-of-stock hidden, stock or branch
//     filter): <= 30 s, those bodies use the same TTL;
//   - catalog/config edits: as soon as the bumped version reaches the PoP
//     (KV, typically < 60 s), never more than 300 s;
//   - promotion rules: a body never outlives the next rule start/end. A
//     per-product discount window may reorder "featured" up to 300 s late;
//     prices are computed in the browser against its own clock.
// Nothing is sold on the storefront (no checkout, no payment), so a stale
// "in stock" badge cannot oversell: the sale itself is made at POS, which
// checks live lot stock.
export const PORTAL_BODY_TTL_SECONDS = 300
export const PORTAL_STOCK_TTL_SECONDS = 30
export const PORTAL_PROMOTIONS_TTL_SECONDS = 60
export const PORTAL_QUERY_MAX_CHARS = 200
// Percent-encoded: a Khmer character costs 9 characters here, so this only stops absurd URLs. The decoded
// per-field caps below are the real bounds.
const PORTAL_RAW_QUERY_MAX_CHARS = 8192
// Version reads are remembered this long per isolate (lib/cache.ts getVersionsWithFallback).
const PORTAL_VERSION_MEMO_MS = 2000
// Cold searches (an edge miss that would run the producer) one isolate runs at once; more answer 503.
export const PORTAL_COLD_SEARCH_MAX_CONCURRENT = 4
const PORTAL_LIST_MAX_VALUES = 20
const PORTAL_FACET_VALUE_MAX_CHARS = 100
const PORTAL_PAGE_MAX = 10_000
const PORTAL_ID_MAX = 2_147_483_647
export const PORTAL_PUBLIC_CACHE_CONTROL = 'public, no-cache'
export const PORTAL_PRIVATE_CACHE_CONTROL = 'private, no-store'

export type PortalPublicRoute = 'config' | 'bootstrap' | 'meta' | 'products' | 'search' | 'promotions'

export const PORTAL_PUBLIC_ROUTES: Readonly<Record<string, PortalPublicRoute>> = {
  '/api/portal/config': 'config',
  '/api/portal/bootstrap': 'bootstrap',
  '/api/portal/catalog/meta': 'meta',
  '/api/portal/catalog/products': 'products',
  '/api/portal/catalog/products/search': 'search',
  '/api/portal/promotions': 'promotions',
}

// Every name the search producer reads; `q` and `branch_id` fold into `query`
// and `branchId`. The other public routes take no parameters at all.
export const PORTAL_SEARCH_CACHE_PARAMS = [
  'page', 'pageSize', 'query', 'q', 'brand', 'category', 'branchId', 'branch_id',
  'stockState', 'initial', 'promo', 'productId', 'view', 'sort',
] as const

const PORTAL_STOCK_STATES = ['in_stock', 'low_stock', 'out_of_stock']

export type PortalCanonicalQuery =
  | { ok: true; params: Record<string, string>; search: string }
  | { ok: false; reason: string }

function portalBoundedInt(raw: string, min: number, max: number): number | null {
  if (!/^\s*\d{1,12}\s*$/.test(raw)) return null
  const value = Number(raw.trim())
  return value >= min && value <= max ? value : null
}

function portalList(raw: string): string[] {
  return raw.split(',').map((value) => value.trim()).filter(Boolean)
}

// The ONE parse of a public query string. The cache key AND the producer both
// consume its output, so no value can reach a query the key did not see
// (poisoning), and spellings with one meaning share one entry (busting).
// Unknown or repeated names and oversized values are refused before any I/O.
export function canonicalPortalQuery(route: PortalPublicRoute, rawSearch: string): PortalCanonicalQuery {
  const reject = (reason: string): PortalCanonicalQuery => ({ ok: false, reason })
  const raw = String(rawSearch || '').replace(/^\?/, '')
  if (raw.length > PORTAL_RAW_QUERY_MAX_CHARS) return reject('query string too long')
  const entries = Array.from(new URLSearchParams(raw).entries())
  const names = new Set<string>()
  for (const [name] of entries) {
    if (names.has(name)) return reject(`repeated parameter ${name}`)
    names.add(name)
  }
  const allowed: readonly string[] = route === 'search' ? PORTAL_SEARCH_CACHE_PARAMS : []
  for (const name of names) if (!allowed.includes(name)) return reject(`unknown parameter ${name}`)
  if (route !== 'search') return { ok: true, params: {}, search: '' }

  const input = Object.fromEntries(entries) as Record<string, string>
  if (input.query?.trim() && input.q?.trim()) return reject('query and q both set')
  if (input.branchId != null && input.branch_id != null) return reject('branchId and branch_id both set')
  const params: Record<string, string> = {}

  if (input.page) {
    const page = portalBoundedInt(input.page, 1, PORTAL_PAGE_MAX)
    if (page == null) return reject('page out of range')
    if (page !== 1) params.page = String(page)
  }
  if (input.pageSize) {
    const size = portalBoundedInt(input.pageSize, 1, 100)
    if (size == null) return reject('pageSize out of range')
    if (size !== 50) params.pageSize = String(size)
  }

  const text = String(input.query || input.q || '').replace(/\s+/g, ' ').trim()
  if (text.length > PORTAL_QUERY_MAX_CHARS) return reject('query too long')
  const searchText = portalSearchKeyText(text)
  if (searchText) params.query = searchText

  for (const field of ['brand', 'category'] as const) {
    if (input[field] == null) continue
    const values = portalList(input[field]).filter((value) => value.toLowerCase() !== 'all')
    if (values.length > PORTAL_LIST_MAX_VALUES) return reject(`${field} has too many values`)
    if (values.some((value) => value.length > PORTAL_FACET_VALUE_MAX_CHARS)) return reject(`${field} value too long`)
    // The filter compares lower(trim(...)), so case and order carry no meaning.
    const canonical = Array.from(new Set(values.map((value) => value.toLowerCase()))).sort()
    if (canonical.length) params[field] = canonical.join(',')
  }

  const branchRaw = input.branchId ?? input.branch_id
  if (branchRaw) {
    const ids = portalList(branchRaw).map((part) => portalBoundedInt(part, 1, PORTAL_ID_MAX))
    if (ids.length > PORTAL_LIST_MAX_VALUES) return reject('too many branches')
    if (ids.some((id) => id == null)) return reject('branchId must be positive integers')
    const unique = Array.from(new Set(ids as number[])).sort((a, b) => a - b)
    if (unique.length) params.branchId = unique.join(',')
  }

  if (input.stockState != null) {
    const states = Array.from(new Set(portalList(input.stockState.toLowerCase()).filter((state) => PORTAL_STOCK_STATES.includes(state)))).sort()
    if (states.length) params.stockState = states.join(',')
  }

  if (input.initial != null) {
    const initial = input.initial.trim()
    if (initial.length > 8) return reject('initial too long')
    if (initial && initial.toLowerCase() !== 'all') params.initial = initial.toUpperCase()
  }

  if (input.promo != null) {
    const promo = input.promo.trim().toLowerCase()
    const rule = /^rule:(\d{1,10})$/.exec(promo)
    if (promo === 'promoted') params.promo = promo
    else if (rule) params.promo = `rule:${Number(rule[1])}`
  }

  if (input.productId) {
    const id = portalBoundedInt(input.productId, 1, PORTAL_ID_MAX)
    if (id == null) return reject('productId must be a positive integer')
    params.productId = String(id)
  }

  const view = String(input.view ?? '').trim().toLowerCase()
  if ((PORTAL_BROWSE_VIEWS as readonly string[]).includes(view) && view !== DEFAULT_PORTAL_BROWSE_VIEW) params.view = view
  const sort = String(input.sort ?? '').trim().toLowerCase()
  if ((PORTAL_BROWSE_SORTS as readonly string[]).includes(sort) && sort !== DEFAULT_PORTAL_BROWSE_SORT) params.sort = sort

  const search = Object.keys(params).sort()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(params[key])}`)
    .join('&')
  return { ok: true, params, search }
}

// Spellings with one search meaning share one key: each comma group is folded by normalizeSearchText, the fold
// every word-matching consumer applies anyway, and words past the shared search caps (lib/productSearchQuery.ts,
// the ones the query builder applies) are dropped. A lone token holding a digit stays as typed (lowercased): the
// exact-barcode probe reads it raw, hyphens and leading zeros included.
export function portalSearchKeyText(text: string): string {
  if (!/[\s,]/.test(text) && /\d/.test(text)) return text.toLowerCase()
  const groups = text.split(',').map((group) => normalizeSearchText(group).split(' ').filter(Boolean))
  return limitSearchTermGroups(groups, SEARCH_MAX_GROUPS, SEARCH_MAX_WORDS).map((words) => words.join(' ')).join(',')
}

export function portalSearchDependsOnStock(params: Record<string, string>, showOutOfStockProducts: boolean, allowStockStateFilter: boolean): boolean {
  return !showOutOfStockProducts || Boolean(params.branchId) || (allowStockStateFilter && Boolean(params.stockState))
}

// Seconds to the earliest future window edge among rows. The date-only reading
// counts too: the banner SQL compares text, so '2026-10-20 08:00:00' already
// matches from that date's start.
export function secondsUntilNextWindowEdge(rows: ReadonlyArray<{ starts_at?: unknown; ends_at?: unknown }>, nowMs: number): number | null {
  let next = Infinity
  for (const row of rows) {
    for (const value of [row.starts_at, row.ends_at]) {
      const text = String(value ?? '').trim()
      if (!text) continue
      // A date-only bound changes state at the business day's start and when that day is over.
      const day = text.slice(0, 10)
      for (const candidate of [text, day, explicitWindowBound(day, false), explicitWindowBound(day, true)]) {
        const at = new Date(candidate ?? '').getTime()
        if (Number.isFinite(at) && at > nowMs && at < next) next = at
      }
    }
  }
  return Number.isFinite(next) ? Math.max(1, Math.ceil((next - nowMs) / 1000)) : null
}

export function cappedTtl(ttlSeconds: number, capSeconds: number | null): number {
  return capSeconds == null ? ttlSeconds : Math.max(1, Math.min(ttlSeconds, capSeconds))
}

async function portalPromotionEdgeSeconds(env: Env, table: 'promotion_rules' | 'promotions' = 'promotion_rules'): Promise<number | null> {
  const rows = await getDb(env).prepare(`SELECT starts_at, ends_at FROM ${table} WHERE is_active = 1`).all<{ starts_at: unknown; ends_at: unknown }>()
  return secondsUntilNextWindowEdge(Array.isArray(rows) ? rows : [], Date.now())
}

// Checked on every body before it is stored (lib/portalText.ts names the private fields).
export function findForbiddenPublicKey(value: unknown, path = '$'): string | null {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findForbiddenPublicKey(value[index], `${path}[${index}]`)
      if (found) return found
    }
    return null
  }
  if (!value || typeof value !== 'object') return null
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (isPrivateStorefrontFieldName(key)) return `${path}.${key}`
    const found = findForbiddenPublicKey(child, `${path}.${key}`)
    if (found) return found
  }
  return null
}

// Shared-cache headers only on the configured storefront host; the admin host
// (and anything else) gets the same data as private, no-store.
export function isPublicStorefrontHost(requestUrl: string, publicUrl: string | undefined): boolean {
  try {
    const request = new URL(requestUrl)
    const configured = new URL(String(publicUrl || ''))
    return request.protocol === configured.protocol && request.host === configured.host
  } catch {
    return false
  }
}

// Edge keys never take the request's Host or headers: origin from config, path
// from a fixed route name, query from canonicalPortalQuery, generation from
// the version tokens.
export function portalEdgeKey(publicUrl: string | undefined, kind: 'body' | 'stock', route: string, search: string, version: string): Request {
  let origin = 'https://storefront.invalid'
  try { origin = new URL(String(publicUrl || '')).origin } catch { /* fixed fallback */ }
  const query = `${search}${search ? '&' : ''}_v=${encodeURIComponent(version)}`
  return new Request(`${origin}/__portal-edge/${kind}/${route}?${query}`, { method: 'GET' })
}

function portalEdgeCache(): Cache | null {
  return (globalThis as { caches?: { default?: Cache } }).caches?.default ?? null
}

async function readPortalEdge<T>(key: Request): Promise<T | null> {
  const hit = await portalEdgeCache()?.match(key)
  return hit ? hit.json<T>() : null
}

function writePortalEdge(ctx: { waitUntil(promise: Promise<unknown>): void }, key: Request, value: unknown, ttlSeconds: number): void {
  const cache = portalEdgeCache()
  if (!cache) return
  const response = new Response(JSON.stringify(value), {
    headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${Math.max(1, Math.floor(ttlSeconds))}` },
  })
  ctx.waitUntil(cache.put(key, response).catch((error) => console.error('[portal-cache] edge write failed', key.url, error)))
}

// A finished storefront result goes to the edge cache and to the short memo the requests waiting on its builder look at (lib/buildShare.ts).
// Both are written exactly where nothing is stored while maintenance is held, and the memo never outlives the edge entry.
function storePortalResult(c: { env: Env; executionCtx: { waitUntil(promise: Promise<unknown>): void } }, key: Request, value: unknown, ttlSeconds: number): void {
  writePortalEdge(c.executionCtx, key, value, ttlSeconds)
  buildShareHook()?.remember(c.env, key.url, value, ttlSeconds * 1000)
}

async function sha256Hex(text: string, bytes = 32): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return Array.from(digest.slice(0, bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

// Weak comparison (RFC 9110 13.1.2): W/ is ignored on both sides.
export function etagMatches(ifNoneMatch: string | null | undefined, etag: string): boolean {
  const header = String(ifNoneMatch || '').trim()
  if (!header) return false
  if (header === '*') return true
  const opaque = (tag: string) => tag.trim().replace(/^W\//, '')
  return header.split(',').some((tag) => opaque(tag) === opaque(etag))
}

export async function portalPublicJsonResponse(request: Request, value: unknown, publicHost: boolean): Promise<Response> {
  const body = JSON.stringify(value)
  const headers = new Headers({ 'content-type': 'application/json; charset=UTF-8' })
  if (!publicHost) {
    headers.set('cache-control', PORTAL_PRIVATE_CACHE_CONTROL)
    return new Response(body, { status: 200, headers })
  }
  const etag = `W/"${await sha256Hex(body, 16)}"`
  headers.set('cache-control', PORTAL_PUBLIC_CACHE_CONTROL)
  headers.set('etag', etag)
  if (etagMatches(request.headers.get('if-none-match'), etag)) return new Response(null, { status: 304, headers })
  return new Response(body, { status: 200, headers })
}

type PortalVersions = { body: string; stock: string }
type PortalBodyResult = { value: Record<string, unknown>; ttl: number }
type PortalContext = Context<{ Bindings: Env; Variables: { user: SessionUser } }>

// The body depends on PRODUCTS (promotion rules and branches bump it too) and
// SETTINGS -- banners add PROMOTIONS; the stock entry additionally on STOCK,
// which every sale bumps and which therefore never keys a body. The deploy's
// version id keys both, so a new build never reads an older build's shapes.
async function portalCacheVersion(c: { env: Env }, scope: { stock: boolean; promotions: boolean }): Promise<PortalVersions> {
  const namespaces = ['products', 'settings', ...(scope.stock ? ['stock'] : []), ...(scope.promotions ? ['promotions'] : [])]
  const tokens = await getVersionsWithFallback(c.env, namespaces, { memoMs: PORTAL_VERSION_MEMO_MS })
  const version = (namespace: string) => tokens[namespaces.indexOf(namespace)] ?? '-'
  const epoch = await readDataEpoch(c.env)
  if (!epoch || tokens.some(isUnsafeVersion)) throw new Error('portal cache key unavailable') // readPortalCacheVersion then serves uncached
  const shared = [deploymentId(c.env), epoch, version('products'), version('settings')]
  return {
    body: ['portal-body-v2', ...shared, version('promotions')].join(':'),
    stock: ['portal-stock-v1', ...shared, version('stock')].join(':'),
  }
}

// The numbers a card's price can be read from: the selling price and the per-product amount off it.
const PORTAL_PRICE_FIELDS = ['selling_price_usd', 'selling_price_khr', 'discount_amount_usd', 'discount_amount_khr'] as const

// Removes the raw stock columns the paging queries select; the cached body
// never carries them (withLivePortalStock attaches statuses per response).
// With "show prices" off it also removes the price columns, so hiding prices is
// the server's rule and not only the page's; the setting keys the cached body
// through the settings version (portalCacheVersion).
function withoutPortalStockFields(items: Array<Record<string, unknown>>, showPrices: boolean): Array<Record<string, unknown>> {
  return items.map(({ stock_quantity: _quantity, low_stock_threshold: _low, out_of_stock_threshold: _out, branch_stock: _ledger, ...publicFields }) => {
    if (!showPrices) for (const field of PORTAL_PRICE_FIELDS) delete publicFields[field]
    return publicFields
  })
}

type PortalStockState = { stock_status: PortalStockStatus; branch_availability: Array<{ branch_id: number; status: PortalStockStatus }> }
type PortalStockEntry = { ids: string; hidden: boolean; states: Record<string, PortalStockState> }
// A product gone from the table since its body was cached shows as unavailable.
const PORTAL_UNKNOWN_STOCK: PortalStockState = { stock_status: 'out_of_stock', branch_availability: [] }

async function loadPortalStockStates(env: Env, ids: number[], idList: string): Promise<PortalStockEntry> {
  const db = getDb(env)
  const rows = await selectInChunks(ids, 0, (chunk) => db.prepare(`
    SELECT id, stock_quantity, low_stock_threshold, out_of_stock_threshold
    FROM products WHERE id IN (${inlineIntegerIds(chunk)})
  `).all<Record<string, unknown>>())
  const attached = await attachPortalStockStatus(env, rows)
  const states: Record<string, PortalStockState> = {}
  if (!attached.hidden) {
    for (const row of attached.products) {
      states[String(row.id)] = { stock_status: row.stock_status as PortalStockStatus, branch_availability: row.branch_availability as PortalStockState['branch_availability'] }
    }
  }
  return { ids: idList, hidden: attached.hidden, states }
}

// `versions` null: the cache versions are unreadable, so nothing is read from or stored at the edge.
async function withLivePortalStock(c: PortalContext, rawItems: unknown, versions: PortalVersions | null): Promise<Array<Record<string, unknown>>> {
  const items = (Array.isArray(rawItems) ? rawItems : []) as Array<Record<string, unknown>>
  const ids = Array.from(new Set(items.map((item) => Number(item.id)).filter((id) => Number.isSafeInteger(id) && id > 0))).sort((a, b) => a - b)
  if (!ids.length) return items
  const idList = ids.join(',')
  const key = versions && portalEdgeKey(c.env.BUSINESS_OS_PUBLIC_URL, 'stock', 'ids', `ids=${await sha256Hex(idList)}`, versions.stock)
  const cached = key ? await readPortalEdge<PortalStockEntry>(key) : null
  const entry = cached?.ids === idList
    ? cached
    : !key
      ? await loadPortalStockStates(c.env, ids, idList)
      : await coalescePortalBuild(c, key.url, async () => {
        const loaded = await loadPortalStockStates(c.env, ids, idList)
        storePortalResult(c, key, loaded, PORTAL_STOCK_TTL_SECONDS)
        return loaded
      })
  // Stock status switched off: the badge data is not published at all.
  if (entry.hidden) return items
  return items.map((item) => ({ ...item, ...(entry.states[String(item.id)] ?? PORTAL_UNKNOWN_STOCK) }))
}

function portalQueryRejection(c: PortalContext, reason: string): Response {
  return c.json({ error: 'This storefront request is not supported.', code: 'portal_bad_query', reason }, 400, { 'Cache-Control': PORTAL_PRIVATE_CACHE_CONTROL })
}

// One rebuild per key. Inside a REQUEST the callers share the first one's work (a promise of that request, so awaiting it is safe). Across
// requests no promise is shared: a promise belongs to the request that created it (workerd), and awaiting another request's can hang for
// good once that request has answered or was cancelled; this used to be an isolate-wide map of pending promises, so one such request
// stranded its key for every later visitor (the 6.0.1048 review, B1). Instead the first request sets a "building since" marker
// (lib/buildShare.ts) and a request that finds it fresh waits with a timer of its own, for a bounded time, for the FINISHED body that
// storePortalResult leaves in a short memo; if it does not appear it builds for itself. `request` is the Hono Context, which lives for
// exactly one request.
const portalBuildsInRequest = new WeakMap<object, Map<string, Promise<unknown>>>()

// lib/buildShare.ts installs this hook (index.ts imports it); a test that loads this module alone has none and shares nothing across
// requests. This file's imports are stubbed by hand in many tests, so the hook is read, not imported.
type BuildShareHook = {
  run<T>(env: Env, key: string, build: () => Promise<T>, peek?: () => T | undefined): Promise<T>
  remember(env: Env, key: string, value: unknown, lifetimeMs?: number): void
}
const buildShareHook = (): BuildShareHook | undefined => (globalThis as unknown as Record<symbol, BuildShareHook | undefined>)[Symbol.for('business-os.build-share.v1')]

export function coalescePortalBuild<T>(request: { env: Env }, key: string, build: () => Promise<T>): Promise<T> {
  let builds = portalBuildsInRequest.get(request)
  if (!builds) portalBuildsInRequest.set(request, builds = new Map())
  const running = builds.get(key)
  if (running) return running as Promise<T>
  const hook = buildShareHook()
  const started = hook ? hook.run(request.env, key, build) : build()
  builds.set(key, started)
  const forget = () => { if (builds.get(key) === started) builds.delete(key) }
  started.then(forget, forget)
  return started
}

// A cold search is the one storefront request whose cost an anonymous visitor
// picks (every query string is its own entry), so it is limited per network
// before any D1 work, through the PORTAL_SEARCH_LIMITER binding (no D1, no KV).
// A cache hit never reaches this.
async function portalSearchRateLimited(c: PortalContext): Promise<boolean> {
  const limiter = c.env.PORTAL_SEARCH_LIMITER
  if (!limiter) return false
  try {
    return !(await limiter.limit({ key: getClientNetworkKey(c.req.raw) })).success
  } catch (error) {
    // The limiter is a guard, not a dependency: its outage must not close the storefront.
    console.error('[portal-cache] search rate limiter unavailable', error)
    return false
  }
}

// The per-isolate cap on cold searches (PORTAL_COLD_SEARCH_MAX_CONCURRENT). A slot belongs to a request that runs the expensive build ITSELF:
// the first builder of an entry, a request with no entry key, or a waiter whose builder died or timed out and which now builds for itself. A
// request that waits for another request's finished body does the cheap thing and takes none (it used to, and five identical searches behind
// one slow builder answered 503 for the last two).
// A slot is released in a `finally`, which a request whose context ends mid-build never reaches (the 6.0.1169 review, B1: four such searches
// left every later search of the isolate answering portal_search_busy for good). So a slot carries its start time and one older than
// buildShareStaleMs counts as free: the same age at which a waiter stops trusting that builder's marker (lib/buildShare.ts). A lost
// `finally` costs at most that long; a build that really runs longer than it simply stops being counted.
type PortalColdSlot = { at: number }
const portalColdSlots = new Set<PortalColdSlot>()

function takePortalColdSlot(env: Env): PortalColdSlot | null {
  const now = Date.now()
  const lostAfterMs = getPlanLimits(env).buildShareStaleMs
  for (const slot of portalColdSlots) if (now - slot.at >= lostAfterMs) portalColdSlots.delete(slot)
  if (portalColdSlots.size >= PORTAL_COLD_SEARCH_MAX_CONCURRENT) return null
  const slot: PortalColdSlot = { at: now }
  portalColdSlots.add(slot)
  return slot
}

class PortalSearchBusy extends Error {}

// A restore deletes and reinserts every table over minutes; nothing read
// while it holds maintenance may be stored. Absent table = no maintenance (the
// same rule as lib/maintenance.ts); any other failure counts as held.
async function portalMaintenanceHeld(env: Env): Promise<boolean> {
  try {
    return Boolean(await getDb(env).prepare(`SELECT 1 AS held FROM system_flags WHERE key = 'maintenance'`).get())
  } catch (error) {
    return !/no such table/i.test(error instanceof Error ? error.message : String(error))
  }
}

async function buildPortalBody(
  c: PortalContext,
  key: Request | null,
  params: Record<string, string>,
  produce: (params: Record<string, string>) => Promise<PortalBodyResult>,
): Promise<Record<string, unknown>> {
  const [produced, maintenanceHeld] = await Promise.all([produce(params), key ? portalMaintenanceHeld(c.env) : true])
  const leaked = findForbiddenPublicKey(produced.value)
  if (leaked) throw new Error(`Refusing to publish a private storefront field: ${leaked}`)
  if (key && !maintenanceHeld) storePortalResult(c, key, produced.value, produced.ttl)
  return produced.value
}

// ---- Lists ordered by an index (read switch web_list, lib/websiteList.ts) ----
// The order of a whole list (its card keys) and its letters, kept beside the bodies under the same version and for no longer than a body, so another page, a page size or a letter ranks nothing. A body made
// from a kept order lives only as long as that order still has.
type PortalKeep = (search: string, ttlSeconds: number, build: () => Promise<WebsiteList | null>) => Promise<{ list: WebsiteList; ttl: number } | null>
type KeptList = { until: number; list: WebsiteList | null }

const secondsUntil = (time: number): number => Math.max(0, Math.floor((time - Date.now()) / 1000))

function portalKeep(c: PortalContext, versions: PortalVersions | null): PortalKeep {
  return async (search, ttlSeconds, build) => {
    const key = versions && portalEdgeKey(c.env.BUSINESS_OS_PUBLIC_URL, 'body', 'list', search, versions.body)
    let entry = key ? await readPortalEdge<KeptList>(key) : null
    if (!entry?.list || !secondsUntil(entry.until)) {
      const make = async (): Promise<KeptList> => {
        const until = Date.now() + ttlSeconds * 1000
        const [list, maintenanceHeld] = await Promise.all([build(), key ? portalMaintenanceHeld(c.env) : true])
        const made = { until, list }
        if (key && list && !maintenanceHeld) storePortalResult(c, key, made, ttlSeconds)
        return made
      }
      entry = key ? await coalescePortalBuild(c, key.url, make) : await make()
    }
    return entry.list && { list: entry.list, ttl: secondsUntil(entry.until) }
  }
}

/** The kept or fresh order of the list that `options` describe, or null: switch off, typed text, an order the module does not know, or a failed read. The caller then runs its statement. */
async function orderedPortalList(env: Env, keep: PortalKeep, query: Record<string, string>, ttlSeconds: number, options: FamilyPaginationOptions) {
  if (options.candidateSql || options.matchRankSql || options.matchTierSql || options.rankCteSql || !options.promotedRankSql || !await readSwitch(env, 'web_list')) return null
  const { db, params, joinSql, familyOrderSql, promotedRankSql } = options
  const search = new URLSearchParams(Object.entries(query).filter(([name, value]) => value && name !== 'page' && name !== 'pageSize').sort(([a], [b]) => (a < b ? -1 : 1))).toString()
  try {
    return await keep(search, ttlSeconds, () => readWebsiteList({ db, params, where: options.whereSql.replace(/^WHERE /, '').split(' AND '), joinSql, familyOrderSql, promotedRankSql, groupSortSql: options.familySortValueSql ?? null, numericSortSql: options.familyNumericSortSql ?? null }))
  } catch (error) {
    console.error('[portal] list order by index failed, using the default statement', error instanceof Error ? error.message.slice(0, 200) : 'non-error throw')
    return null
  }
}

/** What is left of a body's time once it is made: the time its own reads took is spent, and it never outlives an order it was made from. */
function bodyTtl(startedAt: number, ttlSeconds: number, ...lists: Array<{ ttl: number } | null>): number {
  return Math.max(1, Math.min(ttlSeconds - Math.floor((Date.now() - startedAt) / 1000), ...lists.map((kept) => kept?.ttl ?? ttlSeconds)))
}

async function portalListPage(options: FamilyPaginationOptions, list: WebsiteList): Promise<{ items: Array<Record<string, unknown>>; total: number; rail?: undefined }> {
  const offset = (options.page - 1) * options.pageSize
  return { items: await pageFamiliesByKeys<Record<string, unknown>>(options, list.keys.slice(offset, offset + options.pageSize)), total: list.keys.length }
}

// Unreadable cache versions (KV down and D1 does not hold them) leave no safe
// key: the request is answered uncached rather than refused.
async function readPortalCacheVersion(c: PortalContext, scope: { stock: boolean; promotions: boolean }): Promise<PortalVersions | null> {
  try {
    return await portalCacheVersion(c, scope)
  } catch (error) {
    console.error('[portal-cache] cache versions unreadable; serving uncached', error)
    return null
  }
}

async function servePortalPublic(
  c: PortalContext,
  route: PortalPublicRoute,
  withStock: boolean,
  produce: (params: Record<string, string>, keep: PortalKeep) => Promise<PortalBodyResult>,
  overlay: ((body: Record<string, unknown>, versions: PortalVersions | null) => Promise<Record<string, unknown>>) | null,
): Promise<Response> {
  const canonical = canonicalPortalQuery(route, new URL(c.req.url).search)
  if (!canonical.ok) return portalQueryRejection(c, canonical.reason)
  const versions = await readPortalCacheVersion(c, { stock: withStock, promotions: route === 'promotions' })
  const key = versions && portalEdgeKey(c.env.BUSINESS_OS_PUBLIC_URL, 'body', route, canonical.search, versions.body)
  let body = key ? await readPortalEdge<Record<string, unknown>>(key) : null
  if (!body) {
    const cold = route === 'search'
    if (cold && await portalSearchRateLimited(c)) {
      return c.json({ error: 'Too many searches. Try again in a minute.', code: 'portal_search_rate_limited' }, 429,
        { 'Cache-Control': PORTAL_PRIVATE_CACHE_CONTROL, 'Retry-After': '60' })
    }
    // The slot is taken where the work starts, so only the request that does it holds one (see takePortalColdSlot).
    const build = async () => {
      const slot = cold ? takePortalColdSlot(c.env) : null
      if (cold && !slot) throw new PortalSearchBusy()
      try {
        return await buildPortalBody(c, key, canonical.params, (params) => produce(params, portalKeep(c, versions)))
      } finally {
        if (slot) portalColdSlots.delete(slot)
      }
    }
    try {
      body = key ? await coalescePortalBuild(c, key.url, build) : await build()
    } catch (error) {
      if (!(error instanceof PortalSearchBusy)) throw error
      return c.json({ error: 'The store is busy. Try again in a moment.', code: 'portal_search_busy' }, 503,
        { 'Cache-Control': PORTAL_PRIVATE_CACHE_CONTROL, 'Retry-After': '2' })
    }
  }
  const value = overlay ? await overlay(body, versions) : body
  return portalPublicJsonResponse(c.req.raw, value, isPublicStorefrontHost(c.req.url, c.env.BUSINESS_OS_PUBLIC_URL))
}

// Session-bound or identity-bound responses are never stored by a browser or
// a shared cache, and the shared public routes never carry a cookie (HEAD is
// a GET without the body, so the same rule applies). Registered before every
// route so it wraps all of them.
const PORTAL_PRIVATE_PATH = /^\/api\/portal\/(auth|account|membership|submissions|ai)(\/|$)/
app.use('*', async (c, next) => {
  await next()
  const publicRead = (c.req.method === 'GET' || c.req.method === 'HEAD') && Boolean(PORTAL_PUBLIC_ROUTES[c.req.path])
  if (!publicRead && !PORTAL_PRIVATE_PATH.test(c.req.path)) return
  try {
    if (publicRead) c.res.headers.delete('set-cookie')
    else c.res.headers.set('cache-control', PORTAL_PRIVATE_CACHE_CONTROL)
  } catch {
    c.res = new Response(c.res.body, c.res)
    if (publicRead) c.res.headers.delete('set-cookie')
    else c.res.headers.set('cache-control', PORTAL_PRIVATE_CACHE_CONTROL)
  }
})

// The anonymous storefront's view of the config (FX-sec, 27 Sep 2026).
// buildPortalConfig() also carries two INTERNAL AI settings the server needs
// -- aiPrompt (the merchant's private system instructions, forwarded into the
// model prompt by lib/portalAi.ts) and aiProviderId (which
// ai_provider_configs row backs the chat). No visitor feature reads either,
// and /config + /bootstrap used to publish both to anyone. The website
// editor reads them from the staff settings map (GET /api/settings) instead.
//
// While the points programme is off customers see no points (owner ruling), so
// the earning and redeeming rates are not sent either; the page learns only
// that the programme is off (loyaltyPointsEnabled). Staff read the rates from
// the settings map, and server-side points maths uses buildPortalConfig.
export function buildPublicPortalConfig(settings: SettingsMap, env: Env) {
  const { aiPrompt: _aiPrompt, aiProviderId: _aiProviderId, ...publicConfig } = buildPortalConfig(settings, env)
  if (publicConfig.loyaltyPointsEnabled) return publicConfig
  const {
    pointsBasis: _basis, pointsPerUsd: _perUsd, pointsPerKhr: _perKhr, redeemPoints: _redeem,
    redeemValueUsd: _valueUsd, redeemValueKhr: _valueKhr, submissionRewardPoints: _reward,
    ...withoutRates
  } = publicConfig
  return withoutRates
}

async function keepActiveProductIds(env: Env, ids: readonly number[]): Promise<number[]> {
  if (!ids.length) return []
  const rows = await getDb(env)
    .prepare(`SELECT id FROM products WHERE is_active = 1 AND id IN (${inlineIntegerIds(ids)})`)
    .all<{ id: number }>()
  const active = new Set(rows.map((row) => Number(row.id)))
  return ids.filter((id) => active.has(id))
}

type PublicPortalConfig = ReturnType<typeof buildPublicPortalConfig> & { telegramSignin?: true }

// The website shows "Continue with Telegram" only when this is sent. Without it the answer is the one every shop always got.
async function withTelegramSignin(env: Env, settings: SettingsMap, publicConfig: PublicPortalConfig): Promise<PublicPortalConfig> {
  if (settings.customer_portal_telegram_signin_enabled !== 'true') return publicConfig
  if (await telegramSigninAvailable(env, { enabled: true, bot: settings.customer_portal_telegram_bot_name })) publicConfig.telegramSignin = true
  return publicConfig
}

async function withActiveRecommendedProducts(env: Env, publicConfig: PublicPortalConfig): Promise<PublicPortalConfig> {
  publicConfig.recommendedProductIds = await keepActiveProductIds(env, publicConfig.recommendedProductIds)
  return publicConfig
}

function portalShowsOutOfStock(settings: SettingsMap): boolean {
  return normalizeBoolean(settings.customer_portal_show_out_of_stock_products, true)
}

function portalShowsPrices(settings: SettingsMap): boolean {
  return normalizeBoolean(settings.customer_portal_show_prices, true)
}

// Membership of meta/catalog depends on stock only when out-of-stock products are hidden.
function portalCatalogTtl(showOutOfStockProducts: boolean): number {
  return showOutOfStockProducts ? PORTAL_BODY_TTL_SECONDS : PORTAL_STOCK_TTL_SECONDS
}

app.get('/config', (c) => servePortalPublic(c, 'config', false, async () => {
  const settings = await loadSettingsMap(c.env)
  const config = await withTelegramSignin(c.env, settings, buildPublicPortalConfig(settings, c.env))
  return { value: await withActiveRecommendedProducts(c.env, config), ttl: PORTAL_BODY_TTL_SECONDS }
}, null))

app.get('/bootstrap', (c) => servePortalPublic(c, 'bootstrap', true, async (_params, keep) => {
  const settings = await loadSettingsMap(c.env)
  const showOutOfStockProducts = portalShowsOutOfStock(settings)
  const stockRule = resolvePortalStockRule(settings)
  const [config, meta, catalog] = await Promise.all([
    withTelegramSignin(c.env, settings, buildPublicPortalConfig(settings, c.env)).then((base) => withActiveRecommendedProducts(c.env, base)),
    buildPortalMeta(c.env, showOutOfStockProducts, stockRule),
    buildPortalCatalog(c.env, showOutOfStockProducts, portalShowsPrices(settings), stockRule, keep),
  ])
  return { value: { config, meta, catalog: catalog.value, reviewItems: [], promotions: { items: [] } }, ttl: catalog.ttl }
}, async (body, versions) => {
  const catalog = (body.catalog || {}) as Record<string, unknown>
  const items = await withLivePortalStock(c, catalog.items, versions)
  return { config: body.config, meta: body.meta, catalog: { ...catalog, items }, products: items, reviewItems: body.reviewItems, promotions: body.promotions }
}))

// GET /catalog/meta and GET /catalog/products -- previously only reachable
// bundled inside /bootstrap's response; legacy backend/src/routes/portal.ts
// exposes them standalone too (frontend/src/api/portalPublicTransport.ts
// calls them directly on some code paths, e.g. re-fetching meta after a
// promotions update without a full bootstrap round trip). No new query
// logic needed -- both reuse the same buildPortalMeta/buildPortalCatalog
// helpers /bootstrap above already calls.
app.get('/catalog/meta', (c) => servePortalPublic(c, 'meta', false, async () => {
  const settings = await loadSettingsMap(c.env)
  const showOutOfStockProducts = portalShowsOutOfStock(settings)
  return { value: await buildPortalMeta(c.env, showOutOfStockProducts, resolvePortalStockRule(settings)), ttl: portalCatalogTtl(showOutOfStockProducts) }
}, null))

app.get('/catalog/products', (c) => servePortalPublic(c, 'products', true, async (_params, keep) => {
  const settings = await loadSettingsMap(c.env)
  return buildPortalCatalog(c.env, portalShowsOutOfStock(settings), portalShowsPrices(settings), resolvePortalStockRule(settings), keep)
}, async (body, versions) => ({ ...body, items: await withLivePortalStock(c, body.items, versions) })))

// GET /ai/status -- whether the portal's AI shopping assistant is turned
// on and has a usable provider behind it. Ported the "is it available"
// half of legacy backend/src/services/portalAi.ts's getPortalAiUsageStatus;
// NOT ported: the actual chat-generation call (see POST /ai/chat below).
// The live per-minute capacity/active-visitor numbers legacy computes here
// come from in-memory process state that has no clean Workers equivalent
// (no shared memory across isolates) -- reporting a configured request
// budget instead of a live one is an honest simplification, not a silent
// gap, since nothing currently reads those numbers to throttle client
// requests either way.
async function buildPortalAiStatus(env: Env): Promise<Record<string, unknown>> {
  const settings = await loadSettingsMap(env)
  const config = buildPortalConfig(settings, env)
  const db = getDb(env)
  const provider = config.aiProviderId
    ? await db.prepare(`
        SELECT id, name, provider, requests_per_minute FROM ai_provider_configs
        WHERE id = ? AND enabled = 1 AND provider_type = 'chat'
      `).get<{ id: number; name: string; provider: string; requests_per_minute: number }>([config.aiProviderId])
    : await db.prepare(`
        SELECT id, name, provider, requests_per_minute FROM ai_provider_configs
        WHERE enabled = 1 AND provider_type = 'chat' ORDER BY priority ASC LIMIT 1
      `).get<{ id: number; name: string; provider: string; requests_per_minute: number }>()

  // Public availability only: whether the assistant is on, plus its title
  // and disclaimer. The backing provider row's identity (id/name) and config
  // are internal and never exposed here -- the shopper only needs to know the
  // assistant is available. `usage` stays as an empty, non-identifying shape
  // for response-shape stability with the client's existing handling.
  return {
    success: true,
    enabled: !!config.aiEnabled && !!provider,
    title: config.aiTitle,
    disclaimer: config.aiDisclaimer,
    provider: provider?.provider || '',
    // Every enabled chat provider a question can reach (the chat fails over
    // between them), as id + display name only. Empty when the assistant is off.
    providers: config.aiEnabled ? await listPortalAiProviderDisclosures(env, config.aiProviderId) : [],
    dataUseNotice: provider
      ? 'Your question and optional shopping preferences are sent to this AI provider and may be processed outside Cambodia.'
      : '',
    usage: { providers: [] },
  }
}

// Anonymous and identical for every visitor, so one short edge entry answers a
// flood instead of three D1 reads each (the key ignores the query string, so a
// varied URL cannot bypass it). The settings version re-keys it on an edit;
// an edit to a provider row alone is seen within the TTL.
export const PORTAL_AI_STATUS_TTL_SECONDS = 30

app.get('/ai/status', async (c) => {
  const versions = await readPortalCacheVersion(c, { stock: false, promotions: false })
  const key = versions && portalEdgeKey(c.env.BUSINESS_OS_PUBLIC_URL, 'body', 'ai-status', '', versions.body)
  const cached = key ? await readPortalEdge<Record<string, unknown>>(key) : null
  if (cached) return c.json(cached)
  const build = async () => {
    const [status, maintenanceHeld] = await Promise.all([buildPortalAiStatus(c.env), key ? portalMaintenanceHeld(c.env) : true])
    if (key && !maintenanceHeld) storePortalResult(c, key, status, PORTAL_AI_STATUS_TTL_SECONDS)
    return status
  }
  return c.json(key ? await coalescePortalBuild(c, key.url, build) : await build())
})

// Sanitizes the free-form shopper profile object from the request body.
// Ported from backend/src/routes/portal.ts's sanitizeAiProfile.
function sanitizeAiProfile(value: unknown) {
  const profile = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    brand: String(profile.brand || '').trim().slice(0, 120),
    skinType: String(profile.skinType || '').trim().slice(0, 120),
    concerns: String(profile.concerns || '').trim().slice(0, 220),
    shoppingFor: String(profile.shoppingFor || '').trim().slice(0, 120),
    goal: String(profile.goal || '').trim().slice(0, 180),
  }
}

function hasAiProfilePreference(profile: Record<string, unknown> = {}): boolean {
  return Object.values(profile).some((value) => !!value)
}

// Lightweight visitor fingerprint for AI per-visitor throttling/fairness
// only -- not used for auth or logging identity. Ported from backend/src/
// routes/portal.ts's getVisitorFingerprint (req.ip -> Workers' CF-Connecting-IP).
async function getVisitorFingerprint(env: Env, request: Request): Promise<string | null> {
  return portalAbuseKey(env, 'portal:ai:visitor', getClientNetworkKey(request).slice(0, 120))
}

// G38 P0 (design S8): a daily spending cap on the public assistant. Each chat
// is one paid AI-provider call and the per-minute window alone let a script
// run all day. Two counters per business day (UTC+7, so they reset at the
// shop's midnight): one per visitor network and one for the whole
// storefront. The defaults follow the Workers plan (lib/planTier.ts); a
// positive integer in PORTAL_AI_DAILY_MAX / PORTAL_AI_VISITOR_DAILY_MAX
// overrides them. A chat is counted before the provider is called.
type PortalAiBudgetEnv = Env & { PORTAL_AI_DAILY_MAX?: string; PORTAL_AI_VISITOR_DAILY_MAX?: string }
const PORTAL_AI_DAY_WINDOW_MS = 26 * 60 * 60 * 1000
const PORTAL_AI_BUDGET_OVERRIDE_MAX = 100_000

function budgetOverride(value: unknown, fallback: number): number {
  const text = String(value ?? '').trim()
  if (!/^\d+$/.test(text)) return fallback
  const parsed = Number(text)
  return parsed >= 1 && parsed <= PORTAL_AI_BUDGET_OVERRIDE_MAX ? parsed : fallback
}

export function portalAiDailyBudget(env: Env): { daily: number; perVisitor: number } {
  const limits = getPlanLimits(env)
  const overrides = env as PortalAiBudgetEnv
  return {
    daily: budgetOverride(overrides.PORTAL_AI_DAILY_MAX, limits.portalAiDailyMax),
    perVisitor: budgetOverride(overrides.PORTAL_AI_VISITOR_DAILY_MAX, limits.portalAiVisitorDailyMax),
  }
}

function secondsUntilNextBusinessDay(nowMs: number): number {
  const [year, month, day] = businessToday(nowMs).split('-').map(Number)
  const nextMidnightUtc = Date.UTC(year, month - 1, day + 1) - BUSINESS_UTC_OFFSET_MINUTES * 60 * 1000
  return Math.max(1, Math.ceil((nextMidnightUtc - nowMs) / 1000))
}

async function reservePortalAiBudget(env: Env, visitorKey: string): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const now = Date.now()
  const day = businessToday(now)
  const { daily, perVisitor } = portalAiDailyBudget(env)
  const visitorBucketKey = `${visitorKey}:${day}`
  const visitor = await checkRateLimit(env, 'portal:ai_chat:visitor-day', visitorBucketKey, perVisitor, PORTAL_AI_DAY_WINDOW_MS)
  if (!visitor.allowed) return { allowed: false, retryAfterSeconds: secondsUntilNextBusinessDay(now) }
  const storefront = await checkRateLimit(env, 'portal:ai_chat:day', day, daily, PORTAL_AI_DAY_WINDOW_MS)
  if (!storefront.allowed) {
    await releaseRateLimitSlot(env, 'portal:ai_chat:visitor-day', visitorBucketKey, visitor.slot)
    return { allowed: false, retryAfterSeconds: secondsUntilNextBusinessDay(now) }
  }
  return { allowed: true, retryAfterSeconds: 0 }
}

function collectRecommendationCitations(recommendations: Array<{ citations?: unknown[] }> = []) {
  const citations: unknown[] = []
  for (const recommendation of recommendations) {
    if (!Array.isArray(recommendation?.citations)) continue
    for (const citation of recommendation.citations) citations.push(citation)
  }
  return citations
}

// Full active-product list (not the paginated /catalog/products page) for
// the AI to select prompt candidates from, with each product's image
// gallery attached the same way buildPortalProductPayload does in the
// legacy backend (backend/src/routes/portal.ts's getPortalProductAssets).
// Bug found in a Track A config-propagation audit (progress.md): this
// always queried every active product regardless of stock, so a merchant
// with "Show out-of-stock products" turned off on the portal would still
// have the AI shopping assistant recommend/cite out-of-stock items to a
// customer -- the setting was applied to the grid/search everywhere else
// in this file, just never reached the AI candidate pool. Now takes the
// same showOutOfStockProducts flag as buildPortalMeta/buildPortalCatalog
// and reuses the identical portalVisibleProductFilter() SQL fragment, so
// the AI sees exactly the same visible-product set a shopper does.
export async function loadPortalAiCatalog(env: Env, showOutOfStockProducts: boolean, rule: PortalStockRule) {
  const db = getDb(env)
  const visibleFilter = portalVisibleProductFilter(showOutOfStockProducts, rule)
  // SECURITY BOUNDARY -- this SELECT is the only product data the public AI
  // assistant ever sees. It is an explicit allowlist of public, on-card
  // fields ONLY. Never add internal columns here: cost_price_usd/khr, any
  // VIP/wholesale price, supplier, margin, or other back-office fields. Even
  // the selling price and raw stock_quantity fetched below are withheld from
  // the model itself (lib/portalAi.ts buildPrompt shows it only a coarse
  // stock_status + on_sale flag) and only the public selling price is
  // re-attached to the final recommendations -- so nothing sensitive can
  // reach the model's reasoning or the shopper's screen through this path.
  const products = await db.prepare(`
    SELECT id, name, brand, category, unit, description,
           selling_price_usd, selling_price_khr, stock_quantity,
           low_stock_threshold, out_of_stock_threshold, expiry_date,
           discount_enabled, discount_type, discount_percent,
           discount_amount_usd, discount_amount_khr,
           discount_starts_at, discount_ends_at, image_path
    FROM products p
    WHERE ${visibleFilter}
    ORDER BY COALESCE(created_at, updated_at) DESC, id DESC
    LIMIT 500
  `).all<Record<string, unknown>>()
  // The assistant's coarse stock_status must follow the storefront's own rule too (the website levels, else the shop's
  // low-stock setting): hand lib/portalAi.ts the EFFECTIVE out and low thresholds in the rows' own columns.
  const items = (products || []).map((row): Record<string, unknown> => ({
    ...row,
    // lib/portalAi.ts compares quantity to out_of_stock_threshold and low_stock_threshold: hand it the storefront rule's EFFECTIVE levels.
    out_of_stock_threshold: rule.out ?? row.out_of_stock_threshold,
    low_stock_threshold: rule.low ?? effectiveLowStockThreshold(rule.shop, row.low_stock_threshold),
  }))
  if (!items.length) return items

  // Up to 500 rows come back from the query above -- five times D1's
  // whole per-statement bound-parameter budget.
  const ids = items.map((product) => Number(product.id))
  const imageRows = await selectInChunks(ids, 0, (chunk) => db.prepare(`
    SELECT product_id, image_path FROM product_images
    WHERE product_id IN (${chunk.map(() => '?').join(',')})
    ORDER BY sort_order ASC, id ASC
  `).all<{ product_id: number; image_path: string }>(chunk))

  const imageMap = new Map<number, string[]>()
  for (const row of imageRows || []) {
    if (!imageMap.has(row.product_id)) imageMap.set(row.product_id, [])
    imageMap.get(row.product_id)?.push(row.image_path)
  }

  return items.map((product) => {
    const gallery = sanitizeMediaList(imageMap.get(Number(product.id)) || []).slice(0, ADMIN_MAX_IMAGES_PER_PRODUCT)
    const fallbackImage = sanitizeMediaList([product.image_path])[0] || null
    if (!gallery.length && fallbackImage) gallery.push(fallbackImage)
    return { ...product, image_path: gallery[0] || null, image_gallery: gallery }
  })
}

// POST /ai/chat -- builds a product-grounded prompt from the live catalog
// via lib/portalAi.ts, calls the configured chat provider (with failover
// across all enabled chat providers), parses the model's JSON response
// into typed recommendations + citations, and logs the exchange to
// ai_response_logs. Ported from backend/src/routes/portal.ts +
// backend/src/services/portalAi.ts; see lib/portalAi.ts's file header for
// what changed adapting it to Workers (D1-backed per-visitor throttling
// instead of an in-memory Map).
app.post('/ai/chat', async (c) => {
  try {
    const clientKey = await portalAbuseKey(c.env, 'portal:ai_chat:ip', getClientNetworkKey(c.req.raw))
    const visitorFingerprint = await getVisitorFingerprint(c.env, c.req.raw)
    if (!clientKey || !visitorFingerprint) {
      return c.json({ error: 'Portal privacy protection is not configured.', code: 'portal_privacy_unavailable' }, 503)
    }
    const ipCheck = await checkRateLimit(c.env, 'portal:ai_chat:ip', clientKey, 20, 60 * 1000)
    if (!ipCheck.allowed) {
      c.header('Retry-After', String(ipCheck.retryAfterSeconds))
      return c.json({ error: `Too many requests. Try again in ${ipCheck.retryAfterSeconds} seconds.` }, 429)
    }

    const settings = await loadSettingsMap(c.env)
    const config = buildPortalConfig(settings, c.env)
    if (!config.aiEnabled) {
      return c.json({ error: 'Portal AI is currently disabled' }, 403)
    }

    const rejection = await admitRequestBody(c, SMALL_BODY_BYTES)
    if (rejection) return rejection
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
    if (body.dataUseConsent !== true) {
      return c.json({ error: 'Confirm the AI data-use notice before sending a request', code: 'ai_data_use_consent_required' }, 400)
    }
    const question = String(body?.question || '').trim().slice(0, 2000)
    const profile = sanitizeAiProfile(body?.profile)
    if (!question && !hasAiProfilePreference(profile)) {
      return c.json({ error: 'Add a question or at least one shopping preference first' }, 400)
    }

    const providers = await listAgreedChatProviders(c.env, config.aiProviderId, body.agreedProviders)
    if (!providers) {
      return c.json({ error: 'Confirm the AI data-use notice before sending a request', code: 'ai_data_use_consent_required' }, 400)
    }

    const budget = await reservePortalAiBudget(c.env, visitorFingerprint)
    if (!budget.allowed) {
      c.header('Retry-After', String(budget.retryAfterSeconds))
      return c.json({ error: 'The shopping assistant has reached today\'s limit. Please try again tomorrow.', code: 'portal_ai_budget_exhausted' }, 429)
    }

    const products = await loadPortalAiCatalog(c.env, config.showOutOfStockProducts, resolvePortalStockRule(settings))
    const response = await generatePortalAiResponse(c.env, {
      config: {
        businessName: config.businessName,
        aiProviderId: config.aiProviderId,
        aiDisclaimer: config.aiDisclaimer,
        aiPrompt: config.aiPrompt,
        showPrices: config.showPrices,
      },
      profile,
      question,
      products,
      visitorFingerprint,
      providers,
    })

    const citations = collectRecommendationCitations(response.recommendations)
    try {
      await getDb(c.env).prepare(`
        INSERT INTO ai_response_logs (
          surface, provider_config_id, provider_name, provider, model,
          actor_label, prompt_text, question_text, profile_json,
          candidate_products_json, recommendations_json, citations_json,
          answer_text, created_at
        ) VALUES ('portal', @provider_config_id, @provider_name, @provider, @model,
          'customer portal visitor', @prompt_text, @question_text, @profile_json,
          @candidate_products_json, @recommendations_json, @citations_json,
          @answer_text, @created_at)
      `).run({
        provider_config_id: response.provider?.id || null,
        provider_name: response.provider?.name || '',
        provider: response.provider?.provider || '',
        model: response.provider?.default_model || '',
        prompt_text: response.promptText || '',
        question_text: question,
        profile_json: JSON.stringify(profile),
        candidate_products_json: JSON.stringify(response.candidates || []),
        recommendations_json: JSON.stringify(response.recommendations || []),
        citations_json: JSON.stringify(citations),
        answer_text: response.summary || '',
        created_at: new Date().toISOString(),
      })
    } catch (_) {
      // Logging failure should never block the customer-facing response.
    }

    // Public portal response: only the customer-facing answer leaves the
    // Worker. Internal AI operational details are deliberately NOT returned
    // to the anonymous visitor:
    //   - `usage` / provider list -> AI vendor, model, priority, per-config
    //     rate limits and `lastFailure` error text.
    //   - `failovers` -> provider ids, vendor, model, and raw provider error
    //     strings (which can carry endpoint/quota/account detail).
    // All of that is still captured server-side in ai_response_logs above and
    // is readable only through the admin, `settings`-gated GET /api/ai/
    // responses -- so operators keep full observability while the public site
    // exposes none of it. `requestPolicy` (max question length + per-visitor
    // per-minute cap) is the only non-sensitive knob the shopper UI needs.
    return c.json({
      success: true,
      summary: response.summary || '',
      notice: response.notice || config.aiDisclaimer,
      contactNote: response.contact_note || config.aiDisclaimer,
      followUpQuestions: response.follow_up_questions || [],
      recommendations: response.recommendations || [],
      requestPolicy: response.requestPolicy || {},
    })
  } catch (_) {
    // Provider and endpoint failures may include vendor URLs, account state,
    // quota details, or echoed upstream response text. Keep those in server
    // error reporting; the anonymous response gets one stable message.
    return c.json({
      error: 'The assistant is temporarily unavailable. Please try again later.',
      code: 'portal_ai_unavailable',
    }, 502)
  }
})


// filtered by is_active and the optional starts_at/ends_at scheduling
// window, same as the Express/Postgres version (backend/src/routes/
// portal.ts) this was ported from -- the portal never has to trust a
// client-side date check for what's allowed to show. No Postgres-specific
// syntax in the original here, so this is a direct, unmodified port.
// Banner edits bump 'promotions' (routes/promotions.ts); linked product names
// and images follow 'products'. TTL never crosses a banner's start or end.
// A banner whose linked product is deactivated stays (its words are the
// merchant's own) but names, pictures and identifies no product: pr is only
// joined while active, and the id goes with it.
app.get('/promotions', (c) => servePortalPublic(c, 'promotions', false, async () => {
  const db = getDb(c.env)
  const nowIso = new Date().toISOString()
  const rows = await db.prepare(`
    SELECT p.id, p.title, p.subtitle, p.image_path, p.link_type, p.link_url, p.badge_text, p.badge_color,
           CASE WHEN pr.id IS NULL THEN NULL ELSE p.link_product_id END AS link_product_id,
           pr.name AS link_product_name, pr.image_path AS link_product_image
    FROM promotions p
    LEFT JOIN products pr ON pr.id = p.link_product_id AND p.link_type = 'product' AND pr.is_active = 1
    WHERE p.is_active = 1
      AND (p.starts_at IS NULL OR ${dayBoundSql('p.starts_at', 'start', '%Y-%m-%dT%H:%M:%fZ')} <= @now)
      AND (p.ends_at IS NULL OR ${dayBoundSql('p.ends_at', 'end', '%Y-%m-%dT%H:%M:%fZ')} >= @now)
    ORDER BY p.sort_order ASC, p.id ASC
  `).all({ now: nowIso })
  const items = (Array.isArray(rows) ? rows : []).map((row) => ({
    ...row,
    // Legacy rows may predate the admin write guard. Refuse an unsafe value
    // again at the public boundary so it never reaches a visitor as a target.
    link_url: normalizeSafeLinkUrl((row as Record<string, unknown>).link_url),
  }))
  return { value: { items }, ttl: cappedTtl(PORTAL_PROMOTIONS_TTL_SECONDS, await portalPromotionEdgeSeconds(c.env, 'promotions')) }
}, null))

// ---- Customer membership lookup + share-submission workflow ----
// Ported from backend/src/routes/portal.ts. Previously had no real route
// at all on Cloudflare beyond a hardcoded `[]` review-queue stub -- the
// public portal could not look up a membership or submit a screenshot,
// and staff had nothing real to review. See PORTING_STATUS.md checkpoint 9.

export type PortalConfigShape = ReturnType<typeof buildPortalConfig>

function calculatePointsValue(amountUsd: number, amountKhr: number, config: PortalConfigShape): number {
  if (config.pointsBasis === 'khr') {
    return config.pointsPerKhr > 0 ? amountKhr * config.pointsPerKhr : 0
  }
  return config.pointsPerUsd > 0 ? amountUsd * config.pointsPerUsd : 0
}

export type SubmissionRow = {
  id: number
  status: string
  reward_points: number
  [key: string]: unknown
}

export type PointsAccumulator = { earned: number; deducted: number; redeemed: number; rewarded: number; manuallyAwarded: number }
export type PointsLedger = 'sales' | 'returns' | 'submissions' | 'adjustments'

export function createPointsAccumulator(): PointsAccumulator {
  return { earned: 0, deducted: 0, redeemed: 0, rewarded: 0, manuallyAwarded: 0 }
}

export function accumulatePoints(totals: PointsAccumulator, ledger: PointsLedger, row: Record<string, unknown>, config: PortalConfigShape): void {
  if (ledger === 'sales') {
    const status = (row.sale_status as string) || 'completed'
    if (status === 'cancelled') return
    // Points redeemed on a Not Paid sale are already spent: the discount is
    // off what the customer owes. Only EARNING waits for the sale to be paid.
    totals.redeemed += toNumber(row.membership_points_redeemed)
    if (status === 'awaiting_payment') return
    // loyalty_accrual = 0 (historical imports, POS opt-out -- migration 0061)
    // earns nothing, but points REDEEMED on such a sale still count as spent.
    // Absent column (caller didn't select it) keeps the accruing default.
    if (row.loyalty_accrual === undefined || row.loyalty_accrual === null || toNumber(row.loyalty_accrual) === 1) {
      totals.earned += calculatePointsValue(toNumber(row.total_usd), toNumber(row.total_khr), config)
    }
  } else if (ledger === 'returns') {
    if (((row.status as string) || 'completed') === 'cancelled') return
    totals.deducted += calculatePointsValue(toNumber(row.total_refund_usd), toNumber(row.total_refund_khr), config)
  } else if (ledger === 'submissions') {
    if (row.status === 'approved') totals.rewarded += toNumber(row.reward_points)
  } else totals.manuallyAwarded += toNumber(row.points)
}

export function summarizePointTotals(totals: PointsAccumulator, config: PortalConfigShape) {
  const { earned, deducted, redeemed, rewarded, manuallyAwarded } = totals

  const balance = Math.max(0, earned - deducted - redeemed + rewarded + manuallyAwarded)

  // Membership points switched off. The user's ruling: off "turns off the
  // calculation for sales from this point onwards" -- forward-only, existing
  // sales and the balances derived from them untouched. So this function keeps
  // REPORTING the balance a customer already holds; blanking it would be
  // exactly the retroactive rewrite the ruling excludes, and it would also
  // make the switch look destructive when it is not.
  //
  // What the switch does stop is SPENDING: no redeemable units, no redeem
  // value, nothing for a checkout to offer. That is what makes "off" mean off
  // without touching a row. The accrual side is handled where it belongs --
  // at write time, in the sale insert, resolved server-side from this same
  // setting so a stale POS tab cannot keep earning. Zeroing the historical
  // DATA is a third, separate, explicit operation (migration 0116).
  const spendable = config.loyaltyPointsEnabled !== false
  const redeemableUnits = spendable ? Math.floor(balance / Math.max(1, config.redeemPoints)) : 0

  return {
    earned: Number(earned.toFixed(2)),
    deducted: Number(deducted.toFixed(2)),
    redeemed: Number(redeemed.toFixed(2)),
    rewarded: Number(rewarded.toFixed(2)),
    manuallyAwarded: Number(manuallyAwarded.toFixed(2)),
    balance: Number(balance.toFixed(2)),
    redeemableUnits,
    minimumRedeemPoints: config.redeemPoints,
    nextRedeemAt: config.redeemPoints,
    nextRedeemNeeded: spendable
      ? Math.max(0, Number((config.redeemPoints - (balance % config.redeemPoints || 0)).toFixed(2)) % config.redeemPoints)
      : 0,
    redeemValueUsd: Number((redeemableUnits * config.redeemValueUsd).toFixed(2)),
    redeemValueKhr: Number((redeemableUnits * config.redeemValueKhr).toFixed(0)),
  }
}

export function summarizePoints(sales: Array<Record<string, unknown>>, returns: Array<Record<string, unknown>>, submissions: SubmissionRow[], config: PortalConfigShape, adjustments: Array<Record<string, unknown>> = []) {
  const totals = createPointsAccumulator()
  for (const row of sales) accumulatePoints(totals, 'sales', row, config)
  for (const row of returns) accumulatePoints(totals, 'returns', row, config)
  for (const row of submissions) accumulatePoints(totals, 'submissions', row, config)
  for (const row of adjustments) accumulatePoints(totals, 'adjustments', row, config)
  return summarizePointTotals(totals, config)
}

function normalizePortalSubmissionRows(rows: Array<Record<string, unknown>>): SubmissionRow[] {
  return rows.map((row) => {
    const { screenshots_json, ...entry } = row
    let screenshots: string[] = []
    try {
      screenshots = screenshots_json ? JSON.parse(String(screenshots_json)) : []
    } catch (_) {
      screenshots = []
    }
    // A private key is not a URL. The reviewer gets a link to the staff-only
    // route instead, positional so the key itself never leaves the Worker;
    // rows written before N45 still hold '/uploads/...' paths and pass
    // through unchanged so the existing queue keeps rendering.
    const id = entry.id
    const resolved = screenshots.map((entry_, index) => (
      String(entry_ || '').startsWith(PORTAL_SUBMISSION_PREFIX)
        ? `/api/portal/submissions/${id}/screenshot/${index}`
        : String(entry_ || '')
    ))
    return { ...(entry as SubmissionRow), screenshots: resolved }
  })
}

async function findCustomerByMembership(env: Env, membershipNumber: string) {
  // `notes` is a STAFF-ONLY field (written only by the admin Contacts tab) and
  // must never reach this anonymous customer surface -- the whole customer row
  // is returned verbatim in the membership response, so the redaction has to
  // live in the SELECT column list, not downstream.
  return getDb(env).prepare(`
    SELECT id, name, membership_number, phone, email, address, created_at
    FROM customers
    WHERE lower(trim(membership_number)) = lower(trim(@membershipNumber))
      AND ${customerIsProfileSql()}
    LIMIT 1
  `).get<{ id: number; name: string; membership_number: string; phone: string }>({ membershipNumber })
}

// Only accept already-stored `/uploads/...` paths or inline base64 image
// data URLs -- a simplified version of the legacy `isSafeExternalImageReference`,
// which also allowed arbitrary remote image URLs behind an SSRF check
// (backend/src/netSecurity.ts's assertSafeOutboundUrl). That DNS-resolution
// based check doesn't have a clean Workers equivalent (no raw socket access
// to begin with), so remote URLs are disclosed as unsupported here rather
// than silently allowed through unchecked.
const DATA_IMAGE_RE = /^data:image\/(png|jpe?g|webp|gif);base64,[a-z0-9+/=]+$/i

function sanitizeScreenshots(value: unknown): string[] {
  const list = Array.isArray(value) ? value : []
  const safe: string[] = []
  for (const entry of list) {
    if (safe.length >= 8) break
    const normalized = String(entry || '').trim()
    if (!normalized || normalized.length > 2_000_000) continue
    // Inline images ONLY (N45). This used to also wave through any string
    // starting '/uploads/', which let a submitter attach an object they did
    // not upload -- any catalogue asset, or another customer's screenshot --
    // to their own submission. The storefront has only ever sent data URLs
    // (readImageFilesAsDataUrls), so nothing legitimate used that branch.
    if (DATA_IMAGE_RE.test(normalized)) safe.push(normalized)
  }
  return safe
}

function dataUrlToBytes(dataUrl: string): { bytes: Uint8Array; mimeType: string } | null {
  const match = /^data:([^;]+);base64,(.+)$/i.exec(dataUrl)
  if (!match) return null
  try {
    const binary = atob(match[2])
    // Anonymous, unauthenticated endpoint -- cap the decoded size before
    // doing anything else with it (base64 expansion means a client could
    // otherwise send a much larger payload than the 2MB *string* length
    // check in sanitizeScreenshots implies; this is the actual byte-level
    // ceiling, checked before allocating the full output buffer).
    if (binary.length > 2_000_000) return null
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return { bytes, mimeType: match[1] }
  } catch (_) {
    return null
  }
}

// Customer screenshots are personal data: they carry the submitter's own
// social profile and, routinely, other people's names and faces. They used
// to be written to `uploads/`, which index.ts's GET /uploads/* serves to
// anyone with the link, unauthenticated, under a one-year immutable cache
// header -- a public image host for other people's photographs, with no
// delete path anywhere in the codebase.
//
// They now go under a prefix nothing public serves. The only way back out is
// GET /submissions/:id/screenshot/:index below, which is staff-only; the
// value stored in screenshots_json is the R2 KEY, never a URL, so a leaked
// database row is not by itself a link to the image (N45).
export const PORTAL_SUBMISSION_PREFIX = 'private/portal-submissions/'

// Persists inline data-URL screenshots to R2 under that private prefix and
// returns their object keys.
async function materializePortalScreenshots(env: Env, screenshots: string[]): Promise<string[]> {
  const resolved: string[] = []
  for (const entry of screenshots) {
    if (/^data:image\//i.test(entry)) {
      const decoded = dataUrlToBytes(entry)
      if (!decoded) continue
      // Validate the real format and remove EXIF/GPS, XMP, comments, and
      // vendor metadata on the server. A custom client can bypass any canvas
      // conversion in the browser, so only these minimized bytes may reach R2.
      const sanitized = sanitizePortalImageMetadata(decoded.bytes)
      if (!sanitized) continue
      const extension = sanitized.contentType === 'image/jpeg'
        ? 'jpg'
        : sanitized.contentType.slice('image/'.length)
      const storedName = buildUniqueStoredName(`portal-submission-${Date.now()}.${extension}`)
      const objectKey = `${PORTAL_SUBMISSION_PREFIX}${storedName}`
      await env.ASSETS.put(objectKey, sanitized.bytes, { httpMetadata: { contentType: sanitized.contentType } })
      // Keep customer-submitted evidence in the configured private R2 bucket.
      // The shared image-normalization queue can fall back to Cloudinary, so
      // these consented screenshots deliberately do not enter that pipeline.
      resolved.push(objectKey)
      continue
    }
    // Anything that is not an inline image was already dropped by
    // sanitizeScreenshots; nothing else may become a stored screenshot.
  }
  return resolved
}

// ---- Customer accounts (storefront sign-up / sign-in) ----------------------
// A public, unauthenticated ENTRY surface (like the former membership lookup),
// but every response is enumeration-safe and every write is gated by the flat
// 10-fail-per-flow lockout (lib/portalAuthLockout.ts) plus a per-IP sliding
// window (lib/rateLimit.ts). Sessions use the separate bos_portal cookie
// (lib/portalSession.ts), never the staff bos_session.
const PORTAL_CART_MAX_ITEMS = 200
const PORTAL_WISHLIST_MAX_ITEMS = 500

function safeJsonArray(json: string | null | undefined): unknown[] {
  if (!json) return []
  try {
    const value = JSON.parse(json)
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

// Bound and shape-clamp a client-supplied cart/wishlist so an authenticated
// customer can't write an unbounded blob or inject arbitrary fields (L9). Only
// the known display fields survive; qty is coerced into 1..999; ids dedupe.
function sanitizePortalBucketItems(raw: unknown, max: number, withQty: boolean): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return []
  const out: Array<Record<string, unknown>> = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (out.length >= max) break
    if (!entry || typeof entry !== 'object') continue
    const e = entry as Record<string, unknown>
    const id = String(e.id ?? '').trim().slice(0, 64)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const item: Record<string, unknown> = { id }
    for (const field of ['name', 'category', 'brand', 'priceText'] as const) {
      if (e[field] != null) item[field] = String(e[field]).slice(0, 200)
    }
    // The dollar price the row was saved at: a second device writes the riel from it before the product has loaded.
    if (typeof e.priceUsd === 'number' && Number.isFinite(e.priceUsd) && e.priceUsd >= 0) item.priceUsd = e.priceUsd
    if (withQty) {
      const q = Math.floor(Number(e.qty))
      item.qty = Number.isFinite(q) ? Math.min(Math.max(q, 1), 999) : 1
    }
    out.push(item)
  }
  return out
}

async function loadAccountProfile(env: Env, accountId: number) {
  const row = await getDb(env).prepare('SELECT id, membership_id, member_code, name, email FROM portal_accounts WHERE id = ? LIMIT 1')
    .get<{ id: number; membership_id: string | null; member_code: string | null; name: string; email: string | null }>([accountId])
  return row ? loadPortalMemberView(env, row) : null
}

// G38 E5 (login CSRF): every storefront write that rides the bos_portal
// cookie or plants one -- sign-up, sign-in, sign-out, the saved cart and
// wishlist, and a screenshot submission -- must be a same-origin JSON
// request, exactly as staff /api/auth/login is (lib/requestBodyGuard
// credentialPostRefusal). The global originGuard lets a write through when it
// carries neither Origin nor Sec-Fetch-Site, and these handlers parse a
// text/plain body as JSON, so without this a cross-site form could sign a
// victim's browser into an attacker's account. Registered before every
// handler below so Hono runs it first; GETs (/auth/me, the saved buckets)
// pass untouched. /ai/chat reads no cookie and stays open.
app.use('/auth/*', requireJsonSameOriginCredentialPost)
app.use('/account/*', requireJsonSameOriginCredentialPost)
app.use('/submissions', requireJsonSameOriginCredentialPost)

app.post('/auth/signup', async (c) => {
  const ip = getClientNetworkKey(c.req.raw)
  const ipKey = await portalAbuseKey(c.env, 'portal:signup:ip', ip)
  if (!ipKey) return c.json({ error: 'Portal privacy protection is not configured.', code: 'portal_privacy_unavailable' }, 503)
  const ipWindow = await checkRateLimit(c.env, 'portal:signup:ip', ipKey, 30, 15 * 60 * 1000)
  if (!ipWindow.allowed) {
    c.header('Retry-After', String(ipWindow.retryAfterSeconds))
    return c.json({ error: `Too many attempts. Try again in ${ipWindow.retryAfterSeconds} seconds.`, code: 'rate_limited' }, 429)
  }
  // Checked before the body is read or any customer is looked up, so a
  // paused sign-up answers the same for every phone and writes nothing.
  if (!buildPortalConfig(await loadSettingsMap(c.env), c.env).signupEnabled) {
    return c.json({ error: 'New accounts are paused. Existing members can still sign in.', code: 'portal_signup_paused' }, 403)
  }
  const lock = await getPortalLockoutState(c.env, 'signup', ipKey)
  if (lock.locked) {
    c.header('Retry-After', String(lock.retryAfterSeconds))
    return c.json({ error: `Too many sign-up attempts. Please wait about ${Math.ceil(lock.retryAfterSeconds / 60)} minutes, or contact us.`, code: 'locked' }, 429)
  }

  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  // consent is the visitor's agreement to the Terms and the Privacy Policy.
  // The checkbox on the storefront is the prompt; this endpoint is public and
  // unauthenticated, so the rule itself lives in signupPortalAccount.
  const result = await signupPortalAccount(c.env, { name: body.name, phone: body.phone, membershipId: body.membershipId, password: body.password, consent: body.consent, consentLocale: body.consentLocale, ageConfirmed: body.ageConfirmed })
  if (!result.ok) {
    // Only phone/membership-id probing counts toward the 10-fail cap; a benign
    // form error (missing field, short password) is retryable without locking.
    if (result.abuse) await recordPortalFailure(c.env, 'signup', ipKey)
    return c.json({ error: result.error, code: result.code }, result.status as 400 | 409 | 503)
  }
  await clearPortalLockout(c.env, 'signup', ipKey)
  const session = await createPortalSessionReplacingPresented(c, result.accountId)
  setPortalCookie(c, session.token, session.expiresAt)
  return c.json({ ok: true, account: { membershipId: result.membershipId, name: result.name, email: null } })
})

// G38 P0: the 10-fail sign-in lockout is keyed on phone + network. Keyed on
// the phone alone, anyone who knew a customer's number could fail it ten
// times and lock the real customer out for 30 minutes. Now the failing
// network waits and the customer's does not. Guessing spread across
// networks is still bounded by a phone-wide failure ceiling: one network
// adds at most 10 failures per 30 minutes, so filling it takes five.
// Successes never spend it.
export const PORTAL_SIGNIN_PHONE_WIDE_MAX = 50
export const PORTAL_SIGNIN_PHONE_WIDE_WINDOW_MS = 30 * 60 * 1000

function portalSigninLocked(c: Context<{ Bindings: Env; Variables: { user: SessionUser } }>, retryAfterSeconds: number) {
  c.header('Retry-After', String(retryAfterSeconds))
  return c.json({ error: `Too many sign-in attempts. Please wait ${Math.ceil(retryAfterSeconds / 60)} minutes, or contact us.`, code: 'locked' }, 429)
}

app.post('/auth/signin', async (c) => {
  const network = getClientNetworkKey(c.req.raw)
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  const ipKey = await portalAbuseKey(c.env, 'portal:signin:ip', network)
  if (!ipKey) return c.json({ error: 'Portal privacy protection is not configured.', code: 'portal_privacy_unavailable' }, 503)
  const ipWindow = await checkRateLimit(c.env, 'portal:signin:ip', ipKey, 40, 15 * 60 * 1000)
  if (!ipWindow.allowed) {
    c.header('Retry-After', String(ipWindow.retryAfterSeconds))
    return c.json({ error: `Too many attempts. Try again in ${ipWindow.retryAfterSeconds} seconds.`, code: 'rate_limited' }, 429)
  }
  const canonicalPhone = canonicalizePhone(body.phone)
  const lockKey = canonicalPhone
    ? await portalAbuseKey(c.env, 'portal:signin:phone-network', `${canonicalPhone}\u0000${network}`)
    : ipKey
  const phoneWideKey = canonicalPhone ? await portalAbuseKey(c.env, 'portal:signin:phone', canonicalPhone) : null
  if (!lockKey || (canonicalPhone && !phoneWideKey)) return c.json({ error: 'Portal privacy protection is not configured.', code: 'portal_privacy_unavailable' }, 503)
  const lock = await getPortalLockoutState(c.env, 'signin', lockKey)
  if (lock.locked) return portalSigninLocked(c, lock.retryAfterSeconds)
  if (phoneWideKey) {
    const phoneWide = await peekRateLimit(c.env, 'portal:signin:phone-wide', phoneWideKey, PORTAL_SIGNIN_PHONE_WIDE_MAX, PORTAL_SIGNIN_PHONE_WIDE_WINDOW_MS)
    if (!phoneWide.allowed) return portalSigninLocked(c, phoneWide.retryAfterSeconds)
  }

  const result = await signinPortalAccount(c.env, { identifier: body.identifier, phone: body.phone, password: body.password, consent: body.consent, consentLocale: body.consentLocale, ageConfirmed: body.ageConfirmed })
  if (!result.ok) {
    await recordPortalFailure(c.env, 'signin', lockKey)
    if (phoneWideKey) await recordRateLimitEvent(c.env, 'portal:signin:phone-wide', phoneWideKey)
    return c.json({ error: result.error, code: result.code }, result.status as 401 | 428 | 503)
  }
  await clearPortalLockout(c.env, 'signin', lockKey)
  const session = await createPortalSessionReplacingPresented(c, result.accountId)
  setPortalCookie(c, session.token, session.expiresAt)
  const profile = await loadAccountProfile(c.env, result.accountId)
  return c.json({ ok: true, account: profile })
})

app.post('/auth/signout', async (c) => {
  await revokePortalSession(c)
  clearPortalCookie(c)
  return c.json({ ok: true })
})

app.get('/auth/me', async (c) => {
  const state = await getPortalAccountState(c)
  if (state.status === 'reconsent_required') {
    return c.json({ account: null, error: 'Please agree to the current policies to continue.', code: 'portal_consent_required', consentVersion: PORTAL_CONSENT_VERSION }, 428)
  }
  if (!state.account) return c.json({ account: null })
  return c.json({ account: await loadPortalMemberView(c.env, state.account) })
})

// An account signed in before the current wording agrees again (owner, 20 Oct
// 2026). Unlike every other /account route this one answers a session that is
// waiting for renewal -- it is the way through the 428 the others return.
// Sign-in, sign-out, /auth/me, /config and the public catalog never wait.
app.post('/account/consent/renew', async (c) => {
  const key = await portalAbuseKey(c.env, 'portal:consent-renew:ip', getClientNetworkKey(c.req.raw))
  if (!key) return c.json({ error: 'Portal privacy protection is not configured.', code: 'portal_privacy_unavailable' }, 503)
  const rate = await checkRateLimit(c.env, 'portal:consent-renew', key, 12, 15 * 60 * 1000)
  if (!rate.allowed) {
    c.header('Retry-After', String(rate.retryAfterSeconds))
    return c.json({ error: `Too many requests. Try again in ${rate.retryAfterSeconds} seconds.`, code: 'rate_limited' }, 429)
  }
  const state = await getPortalAccountState(c)
  if (state.status === 'unauthenticated') return c.json({ error: 'Not signed in', code: 'portal_unauthenticated' }, 401)
  const accountId = state.status === 'reconsent_required' ? state.accountId : state.account.id
  const membershipId = state.status === 'reconsent_required' ? state.membershipId : portalActorLabel(state.account)
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  const result = await renewPortalConsent(c.env, accountId, { consent: body.consent, ageConfirmed: body.ageConfirmed, consentLocale: body.consentLocale })
  if (!result.ok) return c.json({ error: result.error, code: result.code }, result.status)
  if (result.renewed) {
    await audit(c.env, null, `portal:${membershipId}`, 'consent_renew', 'portal_account', accountId, { consentVersion: PORTAL_CONSENT_VERSION, ageConfirmed: true })
  }
  return c.json({ ok: true, renewed: result.renewed, account: await loadAccountProfile(c.env, accountId) })
})

// Server-persisted cart + wishlist ("permanent memory"). Strictly scoped by
// the session's own account id from the cookie — never a client-supplied id
// (no IDOR).
app.get('/account/cart', async (c) => {
  const state = await getPortalAccountState(c)
  if (state.status === 'reconsent_required') return c.json({ error: 'Please agree to the current policies to continue.', code: 'portal_consent_required', consentVersion: PORTAL_CONSENT_VERSION }, 428)
  const account = state.account
  if (!account) return c.json({ error: 'Not signed in', code: 'portal_unauthenticated' }, 401)
  const row = await getDb(c.env).prepare('SELECT cart_json FROM portal_accounts WHERE id = ? LIMIT 1').get<{ cart_json: string | null }>([account.id])
  return c.json({ items: safeJsonArray(row?.cart_json) })
})

app.put('/account/cart', async (c) => {
  const state = await getPortalAccountState(c)
  if (state.status === 'reconsent_required') return c.json({ error: 'Please agree to the current policies to continue.', code: 'portal_consent_required', consentVersion: PORTAL_CONSENT_VERSION }, 428)
  const account = state.account
  if (!account) return c.json({ error: 'Not signed in', code: 'portal_unauthenticated' }, 401)
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  const items = sanitizePortalBucketItems(body.items, PORTAL_CART_MAX_ITEMS, true)
  await getDb(c.env).prepare('UPDATE portal_accounts SET cart_json = @j, updated_at = CURRENT_TIMESTAMP WHERE id = @id').run({ j: JSON.stringify(items), id: account.id })
  return c.json({ ok: true, items })
})

app.get('/account/wishlist', async (c) => {
  const state = await getPortalAccountState(c)
  if (state.status === 'reconsent_required') return c.json({ error: 'Please agree to the current policies to continue.', code: 'portal_consent_required', consentVersion: PORTAL_CONSENT_VERSION }, 428)
  const account = state.account
  if (!account) return c.json({ error: 'Not signed in', code: 'portal_unauthenticated' }, 401)
  const row = await getDb(c.env).prepare('SELECT wishlist_json FROM portal_accounts WHERE id = ? LIMIT 1').get<{ wishlist_json: string | null }>([account.id])
  return c.json({ items: safeJsonArray(row?.wishlist_json) })
})

app.put('/account/wishlist', async (c) => {
  const state = await getPortalAccountState(c)
  if (state.status === 'reconsent_required') return c.json({ error: 'Please agree to the current policies to continue.', code: 'portal_consent_required', consentVersion: PORTAL_CONSENT_VERSION }, 428)
  const account = state.account
  if (!account) return c.json({ error: 'Not signed in', code: 'portal_unauthenticated' }, 401)
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  const items = sanitizePortalBucketItems(body.items, PORTAL_WISHLIST_MAX_ITEMS, false)
  await getDb(c.env).prepare('UPDATE portal_accounts SET wishlist_json = @j, updated_at = CURRENT_TIMESTAMP WHERE id = @id').run({ j: JSON.stringify(items), id: account.id })
  return c.json({ ok: true, items })
})

// Membership lookup is DISABLED (§2, user request). A customer typing a
// membership number to see their purchases/points exposed data across the
// public surface (the 2d68d2fb same-name leak was one symptom of that design).
// The account system replaces it; the storefront shows a privacy message in
// its place, and this endpoint refuses so the data path can't be reached
// directly either. findCustomerByMembership is retained — /submissions still
// resolves a SIGNED-IN account's own customer row through it (N45; the
// membership number comes from the session, never from a request body) — but
// nothing here returns customer rows anymore.
app.get('/membership/:membershipNumber', async (c) => {
  return c.json({
    error: 'This feature is not built into the account structure for privacy and security purposes.',
    code: 'feature_disabled',
  }, 403)
})

// How many screenshots one customer may submit per rolling 24 hours. The
// per-IP window above bounds a flood from one machine; this bounds the
// storage one ACCOUNT can consume however many machines it uses. Three is a
// generous reading of the feature (share a post, prove it once).
export const PORTAL_SUBMISSION_DAILY_CAP = 3
const PORTAL_SUBMISSION_CAP_WINDOW_MS = 24 * 60 * 60 * 1000
export const PORTAL_SUBMISSION_CONSENT_VERSION = 'portal-submission-2026-09-07'

let submissionConsentColumnsReady: boolean | null = null
async function portalSubmissionConsentSchemaReady(env: Env): Promise<boolean> {
  if (submissionConsentColumnsReady === true) return true
  try {
    const rows = await getDb(env).prepare('PRAGMA table_info("customer_share_submissions")').all<{ name?: string }>()
    const names = new Set((Array.isArray(rows) ? rows : []).map((row) => String(row?.name || '')))
    const ready = ['rights_consent_version', 'privacy_consent_version', 'consent_at', 'consent_locale']
      .every((name) => names.has(name))
    submissionConsentColumnsReady = ready
    return ready
  } catch {
    submissionConsentColumnsReady = false
    return false
  }
}

// Resolve the CRM customer a signed-in portal account speaks for. The link
// is the account row itself -- contact_id when the signup folded a contact,
// otherwise the membership id the account was issued -- so the caller never
// gets to name a customer.
async function resolveSubmissionCustomer(env: Env, account: { contact_id: number | null; membership_id: string | null }) {
  if (account.contact_id) {
    const row = await getDb(env).prepare(
      `SELECT id, name, membership_number FROM customers WHERE id = @id AND ${customerIsProfileSql()} LIMIT 1`,
    ).get<{ id: number; name: string | null; membership_number: string | null }>({ id: account.contact_id })
    if (row) return row
  }
  const byMembership = await findCustomerByMembership(env, account.membership_id || '')
  return byMembership ? { id: byMembership.id, name: byMembership.name, membership_number: byMembership.membership_number } : null
}

app.post('/submissions', async (c) => {
  // Was: an UNAUTHENTICATED endpoint that accepted a membership number from
  // the request body, looked it up, and wrote whatever images came with it.
  // Membership numbers are a gap-filling LC-##### sequence (lib/
  // membershipNumber.ts) -- guessable in order -- so the only thing standing
  // between the open internet and an image-hosting write was counting. It
  // now needs a real session, and the customer comes from that session's
  // account, never from the body (N45).
  const submissionKey = await portalAbuseKey(c.env, 'portal:submissions:ip', getClientNetworkKey(c.req.raw))
  if (!submissionKey) return c.json({ error: 'Portal privacy protection is not configured.', code: 'portal_privacy_unavailable' }, 503)
  const rate = await checkRateLimit(c.env, 'portal:submissions', submissionKey, 12, 15 * 60 * 1000)
  if (!rate.allowed) {
    c.header('Retry-After', String(rate.retryAfterSeconds))
    return c.json({ error: `Too many requests. Try again in ${rate.retryAfterSeconds} seconds.` }, 429)
  }

  // Order is deliberate. The feature switch and the byte ceiling are
  // cheap and answer the same for everyone (/config already publishes
  // whether submissions are on), so they run before anything that costs a
  // database round-trip; the session check is what actually gates the write.
  const settings = await loadSettingsMap(c.env)
  const config = buildPortalConfig(settings, c.env)
  if (!config.submissionEnabled) return c.json({ error: 'Customer submissions are currently disabled' }, 403)

  const rejection = await admitRequestBody(c, PORTAL_SCREENSHOT_BODY_BYTES)
  if (rejection) return rejection

  const state = await getPortalAccountState(c)
  if (state.status === 'reconsent_required') {
    return c.json({
      error: 'Please agree to the current policies by signing in again before sharing a screenshot.',
      code: 'portal_consent_required',
      consentVersion: PORTAL_CONSENT_VERSION,
    }, 428)
  }
  const account = state.account
  if (!account) {
    return c.json({ error: 'Please sign in to your account before sharing a screenshot.', code: 'portal_unauthenticated' }, 401)
  }

  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  if (body.rightsConsent !== true || body.privacyConsent !== true) {
    return c.json({
      error: 'Please confirm both the content-rights and privacy statements before submitting.',
      code: 'submission_consent_required',
    }, 400)
  }
  if (!(await portalSubmissionConsentSchemaReady(c.env))) {
    return c.json({
      error: 'Submission consent storage is not ready. Please try again later.',
      code: 'submission_consent_storage_unavailable',
    }, 503)
  }

  const screenshots = sanitizeScreenshots(body.screenshots)
  if (!screenshots.length) return c.json({ error: 'At least one screenshot is required' }, 400)

  const customer = await resolveSubmissionCustomer(c.env, account)
  if (!customer) {
    // A signed-in account whose CRM row cannot be resolved (an unfolded
    // signup, a merged/deleted contact). Do not claim success when no durable
    // submission can be written; the account owner gets an actionable error.
    return c.json({
      error: 'Your account is not linked to a customer record yet. Please contact the store before submitting.',
      code: 'submission_account_unlinked',
    }, 409)
  }

  const db = getDb(c.env)
  const cutoff = new Date(Date.now() - PORTAL_SUBMISSION_CAP_WINDOW_MS).toISOString().slice(0, 19).replace('T', ' ')
  const recent = await db.prepare(
    'SELECT COUNT(*) AS n FROM customer_share_submissions WHERE customer_id = @cid AND created_at >= @cutoff',
  ).get<{ n: number }>({ cid: customer.id, cutoff })
  if (Number(recent?.n || 0) >= PORTAL_SUBMISSION_DAILY_CAP) {
    c.header('Retry-After', String(Math.ceil(PORTAL_SUBMISSION_CAP_WINDOW_MS / 1000)))
    return c.json({
      error: `You can share up to ${PORTAL_SUBMISSION_DAILY_CAP} screenshots a day. Please try again tomorrow.`,
      code: 'submission_daily_cap',
    }, 429)
  }

  const persistedScreenshots = await materializePortalScreenshots(c.env, screenshots)
  if (!persistedScreenshots.length) {
    return c.json({ error: 'Screenshot upload failed validation. Please upload a real image file.' }, 400)
  }

  const platform = String(body.platform || '').trim().slice(0, 120)
  const note = String(body.note || '').trim().slice(0, 4000)

  let result: Awaited<ReturnType<ReturnType<typeof db.prepare>['run']>>
  try {
    result = await db.prepare(`
      INSERT INTO customer_share_submissions (
        customer_id, membership_number, customer_name, platform, note, screenshots_json, status,
        rights_consent_version, privacy_consent_version, consent_at, consent_locale, loyalty_eligible
      ) VALUES (
        @customerId, @membershipNumber, @customerName, @platform, @note, @screenshotsJson, 'pending',
        @consentVersion, @consentVersion, CURRENT_TIMESTAMP, @consentLocale, ${loyaltyAccrualSql()}
      )
    `).run({
      customerId: customer.id,
      membershipNumber: customer.membership_number || account.membership_id || '',
      customerName: customer.name || '',
      platform: platform || null,
      note: note || null,
      screenshotsJson: JSON.stringify(persistedScreenshots),
      consentVersion: PORTAL_SUBMISSION_CONSENT_VERSION,
      consentLocale: String(body.consentLocale || 'und').slice(0, 16),
    })
  } catch (error) {
    await c.env.ASSETS.delete(persistedScreenshots).catch(() => undefined)
    throw error
  }

  c.executionCtx.waitUntil(broadcast(c.env, 'portalSubmissions', { action: 'create', id: result.lastInsertRowid }))
  return c.json({ success: true, id: result.lastInsertRowid })
})

// Submission moderation is "portal config" (Part 557 slice 8): the reviewer
// queue + approve/reject belong to the storefront-config grant. Reading the
// queue previously checked only requireAuth (any logged-in user could read the
// moderation queue -- a gap); it now requires the same grant as acting on it.
// `settings` no longer stands in for it (migration 0270 granted customer_portal to every Settings Full holder).
export function canManagePortalSubmissions(user: SessionUser): boolean {
  return hasPermission(user, 'customer_portal')
}

app.get('/submissions/review', requireAuth, async (c) => {
  if (!canManagePortalSubmissions(c.get('user'))) return c.json({ error: 'Forbidden' }, 403)
  const rows = await getDb(c.env).prepare(`
    SELECT id, customer_id, membership_number, customer_name, platform, note, screenshots_json,
           status, reward_points, review_note, reviewed_by_id, reviewed_by_name, reviewed_at, created_at
    FROM customer_share_submissions
    ORDER BY
      CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,
      created_at DESC
  `).all()
  return c.json(normalizePortalSubmissionRows(rows as unknown as Array<Record<string, unknown>>))
})

// The ONLY way a stored submission screenshot leaves the Worker. Staff-only,
// positional (the reviewer never learns the object key), and explicitly
// uncacheable -- the default in lib/r2.ts is a year of immutable public
// caching, which is right for a catalogue image and wrong for a photograph
// of somebody's phone screen (N45).
app.get('/submissions/:id/screenshot/:index', requireAuth, async (c) => {
  if (!canManagePortalSubmissions(c.get('user'))) return c.json({ error: 'Forbidden' }, 403)
  const id = Number(c.req.param('id'))
  const index = Number(c.req.param('index'))
  if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(index) || index < 0) {
    return c.json({ error: 'Not found' }, 404)
  }
  const row = await getDb(c.env).prepare(
    'SELECT screenshots_json FROM customer_share_submissions WHERE id = @id LIMIT 1',
  ).get<{ screenshots_json: string | null }>({ id })
  if (!row) return c.json({ error: 'Not found' }, 404)
  let keys: unknown[] = []
  try { keys = JSON.parse(String(row.screenshots_json || '[]')) } catch { keys = [] }
  const key = String(Array.isArray(keys) ? keys[index] ?? '' : '')
  // Only keys this route wrote are servable. A legacy `/uploads/...` value is
  // already public through index.ts and must not gain a second door here,
  // and the prefix check is what stops a crafted row addressing any other
  // object in the bucket.
  if (!key.startsWith(PORTAL_SUBMISSION_PREFIX)) return c.json({ error: 'Not found' }, 404)
  const response = await serveObject(c.env.ASSETS, key, c.req.raw)
  const headers = new Headers(response.headers)
  headers.set('cache-control', 'private, no-store')
  headers.set('x-content-type-options', 'nosniff')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
})

app.patch('/submissions/:id/review', requireAuth, async (c) => {
  const user = c.get('user')
  if (!canManagePortalSubmissions(user)) return c.json({ error: 'Forbidden' }, 403)

  const id = c.req.param('id')
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  const status = String(body.status || '').trim().toLowerCase()
  if (!['pending', 'approved', 'rejected'].includes(status)) return c.json({ error: 'Invalid status' }, 400)

  const rewardPoints = Math.max(0, toNumber(body.reward_points, 0))
  const reviewNote = String(body.review_note || '').trim().slice(0, 4000)

  const db = getDb(c.env)
  const existing = await db.prepare('SELECT id, status, reward_points, review_note FROM customer_share_submissions WHERE id = @id').get<Record<string, unknown>>({ id })
  if (!existing) return c.json({ error: 'Submission not found' }, 404)

  // A second review replaces the first one's note: the old note, decision and points go into the history in the same save, and a review
  // that somebody else replaced in between is refused, so the old values are the true ones.
  const reviewed = { status, reward_points: status === 'approved' ? rewardPoints : 0, review_note: reviewNote || null }
  try {
    const [saved] = await db.batch([{
      sql: `
        UPDATE customer_share_submissions
        SET status = @status, reward_points = @rewardPoints, review_note = @reviewNote,
            reviewed_by_id = @reviewedById, reviewed_by_name = @reviewedByName, reviewed_at = CURRENT_TIMESTAMP
        WHERE id = @id AND status IS @oldStatus AND reward_points IS @oldRewardPoints AND review_note IS @oldReviewNote
      `,
      params: {
        id,
        status,
        rewardPoints: reviewed.reward_points,
        reviewNote: reviewed.review_note,
        reviewedById: user?.id ?? null,
        reviewedByName: actorSnapshot(user),
        oldStatus: existing.status ?? null,
        oldRewardPoints: existing.reward_points ?? null,
        oldReviewNote: existing.review_note ?? null,
      },
    }, buildAuditStatement(user?.id ?? null, actorSnapshot(user), 'review', 'portal_submission', id ?? null, { status, rewardPoints },
      changedFields(existing, reviewed, { keys: ['status', 'reward_points', 'review_note'] }), { onlyAfterChange: true })])
    if (Number(saved.meta?.changes ?? 0) === 0) return c.json({ error: 'Somebody else reviewed this in the meantime. Refresh and try again.', code: 'write_conflict' }, 409)
  } catch (error) {
    if (String(error).includes(LOYALTY_DISABLED_CODE)) {
      return c.json({ error: LOYALTY_DISABLED_MESSAGE, code: LOYALTY_DISABLED_CODE }, 400)
    }
    throw error
  }

  await bumpVersion(c.env, 'customers')
  c.executionCtx.waitUntil(broadcast(c.env, 'portalSubmissions', { action: 'review', id }))
  return c.json({ success: true })
})

// Ported following the same pattern as ../routes/products.ts. The full
// version (signals, asset galleries, initials/brand/category facets) is
// documented in cloudflare/MIGRATION.md rather than duplicated here --
// same technique, more branches.
// Builds the WHERE/params for the public catalog search. Previously GET
// /catalog/products/search accepted page/pageSize only and silently
// dropped every other query param the frontend sent (query, brand,
// category, branchId, stockState, initial) -- CatalogProductsSection.tsx's
// filter pills toggled real state and re-fired the search, but the
// backend ran the exact same hardcoded WHERE clause every time, so the
// results never changed no matter what was selected.
//
// Same shape as routes/products.ts's buildSearchFilters, but this is a
// new function rather than a shared/ported one: this route is
// unauthenticated (no requireAuth), the stock-state vocabulary the
// frontend sends here (in_stock/low_stock/out_of_stock) differs from the
// admin catalog's (positive/low/out), and "sellable only" is the correct
// *default* here in a way it deliberately isn't for POS/Products (an
// admin needs to see everything they own; a customer shouldn't be offered
// something with zero stock to buy) -- while still letting an explicit
// stockState filter (e.g. a "low stock" pill, for a "notify me" flow)
// override that default.
// `allowStockStateFilter` mirrors config.showStockStatus (see
// buildPortalConfig above) -- when the merchant has turned the stock-status
// badge/filter off, an explicit ?stockState= query param is ignored
// entirely rather than just hiding the pills client-side, so a customer
// can't bring the filter back by calling this endpoint directly.
//
// `showOutOfStockProducts` mirrors config.showOutOfStockProducts. This used
// to be missing entirely: with no explicit stock pill selected, the
// fallback branch below unconditionally added a "sellable only" clause,
// so out-of-stock products never appeared in the real search/pagination
// results no matter what the merchant's "Show out-of-stock products"
// setting said (the setting was only ever applied as an extra
// *client-side* filter in CatalogPage.tsx, which can hide items further
// but can't un-hide items the server never sent). Now the fallback only
// excludes out-of-stock items when the merchant actually wants them
// hidden; an explicit stock-status pill (e.g. a "notify me" out-of-stock
// filter) still always overrides this default either way.
export function buildPortalProductFilters(query: Record<string, string>, allowStockStateFilter = true, showOutOfStockProducts = false, rule: PortalStockRule = DEFAULT_PORTAL_STOCK_RULE) {
  const level = portalStockLevelSql(rule)
  const where: string[] = ['p.is_active = 1']
  const params: Record<string, unknown> = {}
  const joins: string[] = []

  const branchIds = String(query.branchId || query.branch_id || '')
    .split(',')
    .map((v) => Number.parseInt(v.trim(), 10))
    .filter((n) => Number.isFinite(n) && n > 0)
  let stockExpr = 'COALESCE(p.stock_quantity, 0)'
  if (branchIds.length === 1) {
    params.branchId = branchIds[0]
    joins.push('LEFT JOIN branch_stock selected_bs ON selected_bs.product_id = p.id AND selected_bs.branch_id = @branchId')
    stockExpr = 'COALESCE(selected_bs.quantity, 0)'
  } else if (branchIds.length > 1) {
    // More than one branch selected: sellable if ANY selected branch has
    // it. EXISTS keeps one row per product regardless of match count,
    // instead of needing a JOIN + GROUP BY threaded through every query
    // in this function just to support the multi-branch case. Each list is
    // ONE bound JSON parameter, so no filter combination nears D1's 100.
    params.branchIds = JSON.stringify(branchIds)
    where.push(`EXISTS (SELECT 1 FROM branch_stock mb WHERE mb.product_id = p.id AND mb.branch_id IN (SELECT value FROM json_each(@branchIds)) AND mb.quantity > 0)`)
  }

  // The flat word list, kept for the JS fuzzy (typo-tolerant) fallback in
  // runPortalProductSearch below -- runFuzzyFallbackMatch takes words, not
  // the comma-separated GROUPS the SQL tail tokenizes into. It no longer
  // feeds the WHERE clause: buildProductSearchQuery does its own
  // tokenization (tokenizeSearchTermGroups over the same raw text, and the
  // two always agree on whether anything was typed at all -- both start
  // from normalizeSearchText, which reduces a comma to a space, so neither
  // can see a term the other cannot).
  //
  // History, since it explains the tokenizer choice: this used to be
  // `raw.toLowerCase()` split on whitespace, which never folded accents/
  // diacritics and never treated "+"/"&"/"-" as word boundaries, so a typed
  // "Cover+Concealer" (no spaces) and a stored "Cover + Concealer" (spaces
  // around the plus) landed as different single "words" and never matched.
  // This is the one search path that reaches real customers (GET
  // /api/portal/catalog/products/search), so it is the one place fuzzy/typo
  // tolerance matters most.
  const searchTerms = tokenizeSearchWords(query.query || query.q || '', 8)
  // The WHOLE search tail -- FTS5 MATCH over name/sku/barcode, both trigram
  // tables, the hybrid/short-word/partial-word fallbacks, the exact-barcode
  // equality probe, the bm25 relevance rank and the discrete relevance TIER
  // -- comes from lib/productSearchQuery.ts, the ONE implementation every
  // product picker in the app shares. This file carried the last hand-copy
  // of it: products.ts, inventory.ts and branches.ts moved onto the shared
  // module earlier in this lane and the storefront was left behind, which
  // is exactly how four copies of the same ~90 lines drifted apart in the
  // first place. See that module's header for the ordering contract and
  // why the tier is kept separate from the bm25 rank.
  //
  // Nothing about WHICH columns are searched changes: PRODUCT_SEARCH_COLUMNS
  // is name/sku/barcode, the same three this endpoint's own FTS5 column-set
  // filter already scoped to, and brand/category stay out for the reason
  // that constant's comment documents (the storefront's own brand/category
  // chips already cover exact brand/category lookup). The portal exposes no
  // AND/OR toggle and no "titles only" switch, so both stay at their
  // defaults (AND, everything in scope).
  //
  // What the storefront GAINS by adopting it, beyond ending the drift:
  //  - the exact-barcode disjunct with leading zeros folded on both sides,
  //    so a shopper scanning a GTIN-14 finds the EAN-13 twin this catalog
  //    also stores (and vice versa) instead of relying on the trigram
  //    table happening to contain the fragment;
  //  - the mixed word+code group clause, which neither FTS5 table resolves
  //    alone;
  //  - the discrete relevance TIER (exact barcode / exact name / name
  //    prefix / everything else), which is what the ORDER BY in
  //    runPortalProductSearch now leads with.
  //
  // paramPrefix 'portal' keeps every bound name this function produces
  // inside its own namespace, the same way the hand-copy prefixed its
  // own (@portalFtsQuery, @portalShortw0, ...) -- runPortalProductSearch
  // binds promotion-rule and pagination params into the SAME object after
  // this returns.
  const searchQuery = buildProductSearchQuery(query.query || query.q || '', params, { paramPrefix: 'portal', sharedCandidateList: true })
  const searchWhereClause = searchQuery.whereClause
  const matchRankSql = searchQuery.matchRankSql
  const rankCteSql = searchQuery.rankCteSql
  const matchTierSql = searchQuery.matchTierSql

  for (const field of ['brand', 'category']) {
    const values = String(query[field] || '')
      .split(',')
      .map((v) => v.trim())
      .filter((v) => v && v.toLowerCase() !== 'all')
    if (values.length === 1) {
      params[field] = values[0].toLowerCase()
      where.push(`lower(trim(COALESCE(p.${field}, ''))) = @${field}`)
    } else if (values.length > 1) {
      params[`${field}List`] = JSON.stringify(values.map((value) => value.toLowerCase()))
      where.push(`lower(trim(COALESCE(p.${field}, ''))) IN (SELECT value FROM json_each(@${field}List))`)
    }
  }

  const stockStates = allowStockStateFilter
    ? String(query.stockState || '')
      .split(',')
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean)
    : []
  if (stockStates.length) {
    const clauses = stockStates.map((state) => {
      if (state === 'out_of_stock') return `${stockExpr} <= ${level.out}`
      if (state === 'low_stock') return `${stockExpr} > ${level.out} AND ${stockExpr} <= ${level.low}`
      // Above the out threshold TOO: with an out threshold at or above the low one, a product can be past the low line and still be out of stock.
      if (state === 'in_stock') return `${stockExpr} > ${level.out} AND ${stockExpr} > ${level.low}`
      return '1=1'
    })
    where.push(`(${clauses.join(' OR ')})`)
  } else if (!showOutOfStockProducts) {
    // No explicit stock pill selected, and the merchant wants out-of-stock
    // products hidden by default: exclude them. When
    // showOutOfStockProducts is true, fall through without adding this
    // clause so out-of-stock items are included like everything else.
    // The same out level the badge and the Out pill use (see portalVisibleProductFilter).
    where.push(`${stockExpr} > ${level.out}`)
  }

  // Snapshot before the search clause is added -- every OTHER filter
  // (branch/brand/category/stock) already applies. Same "candidate list
  // for the JS fuzzy fallback" role as products.ts's buildSearchFilters --
  // see that file and lib/searchMatch.ts's runFuzzyFallbackMatch for why
  // this exists. The public storefront is the one search path that reaches
  // real customers, so it's the one place fuzzy/typo tolerance matters
  // most.
  const baseWhere = [...where]
  if (searchWhereClause) where.push(searchWhereClause)

  return { where, joins, params, stockExpr, baseWhere, searchTerms, matchRankSql, rankCteSql, matchTierSql, candidates: searchQuery.candidates, searchWhereClause }
}

// The storefront's highest-traffic endpoint, and the one that scales with
// visitors rather than with catalog size. Search results are high-cardinality
// (every distinct query string is its own key), which is precisely the shape
// cachedJsonResponse's own docstring says the Cache API suits and KV does not.
// `query` is canonicalPortalQuery's output -- the object the cache key was
// built from -- never the raw request.
const PORTAL_LETTER_SQL = 'upper(substr(trim(p.brand), 1, 1))'

async function runPortalProductSearch(env: Env, query: Record<string, string>, keep: PortalKeep): Promise<PortalBodyResult> {
  const db = getDb(env)
  const page = Math.max(1, Number.parseInt(query.page || '1', 10) || 1)
  // Default page size is 50 across the app (Part 151's decision, extended
  // here to the public portal's own search endpoint per Part 202 -- this
  // used to default to 20, out of step with every other page's default and
  // with buildPortalCatalog's own bootstrap-snapshot size below).
  // 20, matching CATALOG_DEFAULT_PAGE_SIZE on the storefront -- a request
  // that omits pageSize must get the same page the client would have asked
  // for, or the first load differs from every later one.
  const pageSize = Math.min(100, Math.max(1, Number.parseInt(query.pageSize || '50', 10) || 50))
  const offset = (page - 1) * pageSize

  // Targeted key lookup (not the full loadSettingsMap scan) since this runs
  // on every search/page/filter request -- see buildPortalConfig's
  // showStockStatus/showOutOfStockProducts for the same settings used to
  // drive the editor toggles and the badge/pill display.
  // The storefront stock rule's six rows (website levels + the shop's setting) ride along in the SAME read (no extra
  // call on a cold isolate): the stock-state pills must filter by the same levels the badges show.
  const stockSettingsRows = await db.prepare(
    `SELECT key, value FROM settings WHERE key IN ('customer_portal_show_stock_status', 'customer_portal_show_out_of_stock_products', 'customer_portal_show_prices', ${portalStockRuleKeysSql()})`
  ).all<{ key: string; value: string }>()
  const stockSettings: Record<string, string> = {}
  for (const row of stockSettingsRows || []) stockSettings[row.key] = row.value
  const stockRule = resolvePortalStockRule(stockSettings)
  const allowStockStateFilter = normalizeBoolean(stockSettings.customer_portal_show_stock_status, true)
  const showOutOfStockProducts = normalizeBoolean(stockSettings.customer_portal_show_out_of_stock_products, true)
  const showPrices = normalizeBoolean(stockSettings.customer_portal_show_prices, true)
  const browse = parsePortalBrowse(query, showPrices)
  const browseOrder = buildPortalBrowseOrder(browse.view, browse.sort)

  const filters = buildPortalProductFilters(query, allowStockStateFilter, showOutOfStockProducts, stockRule)
  const { where, joins, params } = filters
  // Kept as its own clause (not folded into buildPortalProductFilters/
  // baseWhere) since it's applied here, after the function returns -- but
  // it still needs to reach the fuzzy fallback's candidate query below, or
  // a fuzzy hit could surface a product outside the alphabet bar's
  // selected letter. See the `initialClause` use in the fallback block.
  const initial = String(query.initial || '').trim()
  const initialClause = initial && initial.toLowerCase() !== 'all'
    ? "upper(substr(trim(COALESCE(p.brand, '')), 1, 1)) = @initial"
    : undefined
  if (initialClause) params.initial = initial.toUpperCase()
  const joinSql = joins.join('\n')
  // G1 promoted ordering + the public promo facet (G1b), hoisted ABOVE
  // whereSql so the COUNT and the page query see the same condition. The
  // facet is 'promoted' (a live discount or any active rule) or
  // 'rule:<id>' -- the campaign chip on the storefront's promo strip
  // narrows the grid to that one rule's products. Only an id in the ACTIVE
  // rule set can match (singleRuleAppliesSql answers '0' for any other), so
  // nothing internal is reachable through it; supplier-style admin facets
  // still never reach the portal (standing surface rule).
  const [searchRules, promotionEdgeSeconds] = await Promise.all([loadActivePromotionRules(db), portalPromotionEdgeSeconds(env)])
  const ttl = cappedTtl(portalSearchDependsOnStock(query, showOutOfStockProducts, allowStockStateFilter) ? PORTAL_STOCK_TTL_SECONDS : PORTAL_BODY_TTL_SECONDS, promotionEdgeSeconds), startedAt = Date.now()
  const searchPromotedRankSql = `CASE WHEN ${productPromotedSql(searchRules, params)} THEN 1 ELSE 0 END`
  const promoFacet = String(query.promo || '').trim().toLowerCase()
  const promoClause = promoFacet === 'promoted'
    ? productPromotedSql(searchRules, params)
    : /^rule:\d+$/.test(promoFacet)
      ? singleRuleAppliesSql(searchRules, Number(promoFacet.slice('rule:'.length)), params)
      : undefined
  // One product by id: how the announcement strip and the promotion cards
  // open a product that is not on the loaded page. It goes through this
  // endpoint on purpose -- same visibility, stock and redaction rules as
  // every other hit -- rather than a by-id route with its own copy of them.
  const productId = Number.parseInt(String(query.productId || ''), 10)
  const productIdClause = Number.isFinite(productId) && productId > 0 ? 'p.id = @productId' : undefined
  if (productIdClause) params.productId = productId
  // Applied after buildPortalProductFilters returned (so not in its
  // baseWhere), which is why the fuzzy fallback below re-applies the same
  // list: a fuzzy hit must not surface a product outside the alphabet
  // letter, the promo facet or the requested id.
  const postFilterClauses = [initialClause, promoClause, productIdClause].filter((clause): clause is string => !!clause)
  where.push(...postFilterClauses)
  const whereSql = `WHERE ${where.join(' AND ')}`
  const candidateRead = searchCandidateRead(filters, where)

  // Same field set as buildPortalCatalog's initial (unfiltered, page-1)
  // load above -- this endpoint is what every page/page-size/filter
  // change actually hits, so leaving out stock_quantity/thresholds here
  // (as a previous version of this query did) meant every interaction
  // that re-ran the search -- including just changing page size --
  // dropped stock data entirely, and getStockStatus()'s `Number(qty || 0)`
  // fallback then read that as 0 and mislabeled every low-stock product
  // as out_of_stock.
  // Same customer-facing discount/taxonomy columns as buildPortalCatalog's
  // snapshot (G1) -- search results must price/badge identically to the
  // bootstrap grid they replace on screen.
  const selectColumnsSql = `p.id, p.name, p.category, p.brand, p.categories, p.brands, p.unit, p.description,
           p.selling_price_usd, p.selling_price_khr, p.stock_quantity,
           p.low_stock_threshold, p.out_of_stock_threshold, p.image_path,
           p.discount_enabled, p.discount_type, p.discount_percent,
           p.discount_amount_usd, p.discount_amount_khr, p.discount_label,
           p.discount_badge_color, p.discount_starts_at, p.discount_ends_at`
  // Ordering, through the ONE shared builder (lib/productSearchQuery.ts's
  // buildFamilyRelevanceOrderSql) that products.ts, inventory.ts and
  // branches.ts already order through:
  //
  //   match_tier ASC         exact barcode, then exact name, then name
  //                          prefix, then everything else
  //   family_promoted DESC   G1b, but only WITHIN a relevance tier
  //   match_rank ASC         bm25 among equally-tiered matches
  //   family_sort_value ASC  the storefront's own brand-first browse key
  //   family_name ASC        (+ family_root_id ASC, appended for every
  //                          caller by familyPagination.ts)
  //
  // This endpoint used to hardcode 'family_promoted DESC, match_rank ASC,
  // family_sort_value ASC, family_name ASC', and both halves of that were
  // wrong the same way products.ts's copy was. (1) The promoted key sat
  // ABOVE relevance, and because bm25 is continuous "promoted" became the
  // de-facto primary sort of every storefront search -- a discounted
  // product that merely shared a word with what the shopper typed outranked
  // the product they actually typed. (2) There was no discrete tier at all,
  // so an exact barcode or an exact name had nothing but its bm25 score to
  // carry it, and any product scoring well on the same words could sit
  // above it. Together that is the reported "it shows products not really
  // matched, top to bottom".
  //
  // The brand-first tail stays the tail, so within one relevance tier the
  // storefront's own browse order still applies -- that is the whole reason
  // the tail is passed in rather than baked into the builder. With no
  // search term typed, hasTier/hasRank are both false and the builder emits
  // the previous browse order byte for byte: 'family_promoted DESC,
  // family_sort_value ASC, family_name ASC'.
  // 6.5: paginate by GROUP (shared familyPagination helper), not by row --
  // the browser merges name groups into one card, so row-paged responses
  // thinned out and the pager promised pages that did not exist. total is
  // now a GROUP count (equal to the cards rendered and to what the A-Z
  // rail already counts), and a page carries every row of its window's
  // groups so the client merge yields exactly pageSize cards. Every
  // ordering key above is computed per FAMILY -- a family surfaces at its
  // best row's tier and rank -- not per row.
  // The letter rail (see its comment below) is built here so a search that carries a shared candidate list reads it once: the rail rides in the page statement when it names the same list and every
  // value it binds is the page's own.
  const initialsFilters = buildPortalProductFilters({ ...query, initial: 'all' }, allowStockStateFilter, showOutOfStockProducts, stockRule)
  const { where: initialsWhere, joins: initialsJoins, params: initialsParams } = initialsFilters
  const initialsCandidates = searchCandidateRead(initialsFilters, initialsWhere)
  const railSelectSql = `SELECT ${PORTAL_LETTER_SQL} AS value,
             COUNT(DISTINCT COALESCE(NULLIF(p.name_key, ''), CAST(p.id AS TEXT))) AS count
      FROM ${initialsCandidates ? `(${initialsCandidates.idsSql}) ${PRODUCT_SEARCH_CANDIDATE_ALIAS} CROSS JOIN products p ON p.id = ${PRODUCT_SEARCH_CANDIDATE_ALIAS}.id` : 'products p'}
      ${initialsJoins.join('\n')}
      WHERE ${(initialsCandidates ? initialsCandidates.where : initialsWhere).join(' AND ')} AND trim(COALESCE(p.brand, '')) <> ''
      GROUP BY value
      ORDER BY value ASC`
  const railParams = Object.entries(initialsParams).every(([key, value]) => Object.is(params[key], value))
  const railInPage = Boolean(candidateRead?.cteSql && candidateRead.cteSql === initialsCandidates?.cteSql && railParams)
  const railIsPage = railParams && !postFilterClauses.length && where.join(' AND ') === initialsWhere.join(' AND ') && joinSql === initialsJoins.join('\n')
  const listOptions: FamilyPaginationOptions = {
    db,
    selectColumns: selectColumnsSql,
    joinSql,
    whereSql: candidateRead ? `WHERE ${candidateRead.where.join(' AND ')}` : whereSql,
    params,
    page,
    pageSize,
    // A candidate read ranks from the ids the search names and fetches the page's rows by key; the rows it returns are
    // still the ones the full WHERE (search term included) admits, so a family's non-matching rows stay out as before.
    ...(candidateRead ? { candidateSql: candidateRead.idsSql, candidateCteSql: candidateRead.cteSql, familyMemberBaseWhereSql: candidateRead.memberWhere.join(' AND ') } : {}),
    // Every page ranks once and fetches its rows by key (the COUNT and the second walk of the catalogue are gone); same answer.
    seekPage: true, parentSeek: true, pastEndTotal: true,    // View + sort (see parsePortalBrowse). The default pair is byte-for-byte
    // the order this endpoint always had; an explicit sort drops the relevance
    // and promoted keys so it is a real sort rather than a tiebreak.
    familyOrderSql: buildFamilyRelevanceOrderSql(browseOrder.tail, {
      hasTier: browseOrder.relevanceLeads && Boolean(filters.matchTierSql),
      hasRank: browseOrder.relevanceLeads && Boolean(filters.matchRankSql),
      promotedFirst: browseOrder.relevanceLeads,
    }),
    intraFamilyOrderSql: 'lower(name) ASC, id ASC',
    matchRankSql: candidateRead ? candidateRead.matchRankSql : filters.matchRankSql,
    rankCteSql: candidateRead ? undefined : filters.rankCteSql,
    matchTierSql: filters.matchTierSql,
    promotedRankSql: searchPromotedRankSql,
    familySortValueSql: browseOrder.groupSortSql ?? undefined,
    familyNumericSortSql: browseOrder.numericSortSql ?? undefined,
  }
  const paginate = (withRail: boolean) => paginateProductFamilies<Record<string, unknown>>({ ...listOptions, ...(withRail ? { railSql: railSelectSql } : {}) })
  // Typed text and one product by id are read by their statements.
  const typed = Boolean(filters.searchWhereClause)
  const ordered = typed || productIdClause ? null : await orderedPortalList(env, keep, query, ttl, listOptions)
  // The letters stand above the whole list: under a letter, a promotion or one product they are those of the list without it, usually kept already.
  const { initial: _initial, promo: _promo, productId: _productId, ...wholeQuery } = query
  const whole = typed || !postFilterClauses.length ? ordered : await orderedPortalList(env, keep, wholeQuery, ttl, {
    ...listOptions, joinSql: initialsJoins.join('\n'), whereSql: `WHERE ${initialsWhere.join(' AND ')}`, params: initialsParams, promotedRankSql: `CASE WHEN ${productPromotedSql(searchRules, initialsParams)} THEN 1 ELSE 0 END`,
  })
  // A rail that cannot be answered inside the page statement never fails the page: the statement runs again without it and the rail is read on its own below.
  // web_list: the finds of a typed text are read once. Their letters are the bar's only while nothing narrows the page (a letter, a promotion, one product).
  const found = candidateRead && await readSwitch(env, 'web_list')
    ? await paginateFoundFamilies<Record<string, unknown>>({ ...listOptions, candidateSql: candidateRead.idsSql, foundOnce: { letterSql: PORTAL_LETTER_SQL } })
      .then(({ rail, ...rest }) => (railIsPage ? { ...rest, rail } : { ...rest, rail: undefined })).catch((error: unknown) => {
        console.error('[portal] the one pass over the finds failed, using the default statements', error instanceof Error ? error.message.slice(0, 200) : 'non-error throw')
        return null
      }) : null
  const paged = ordered ? await portalListPage(listOptions, ordered.list) : found ?? (railInPage ? await paginate(true).catch(() => paginate(false)) : await paginate(false))
  let items = paged.items
  let total = paged.total

  // JS fuzzy (typo-tolerant) fallback -- see lib/searchMatch.ts's
  // runFuzzyFallbackMatch header comment (the storefront is its only caller;
  // products.ts/inventory.ts dropped it for FTS5). This is the one search path that reaches real
  // customers, so it's the one place typo tolerance matters most. Only
  // runs when the strict SQL-folded search found literally nothing for a
  // real query -- the common case never pays this extra pair of queries.
  // Scoped to name/sku/barcode, matching this endpoint's own ftsMatch
  // column list above (brand/category dropped for the same reasoning --
  // see PRODUCT_SEARCH_COLUMNS's comment in lib/searchMatch.ts).
  if (total === 0 && filters.searchTerms.length && portalFuzzyFallbackAllowed(query.query || query.q || '')) {
    const fallbackBaseWhere = [...filters.baseWhere, ...postFilterClauses]
    const candidateRows = await db.prepare(`
      SELECT p.id AS id, p.name AS name, p.sku AS sku, p.barcode AS barcode
      FROM products p
      ${joinSql}
      WHERE ${fallbackBaseWhere.join(' AND ')}
      ORDER BY p.id ASC
      LIMIT ${PORTAL_FUZZY_FALLBACK_CANDIDATE_LIMIT}
    `).all<{ id: number; name: string; sku: string; barcode: string }>(params)
    const candidates = candidateRows.map((row) => ({
      id: row.id,
      haystack: [row.name, row.sku, row.barcode].filter(Boolean).join(' '),
    }))
    const fuzzyIds = runFuzzyFallbackMatch(candidates, filters.searchTerms, 'AND').slice(0, PORTAL_FUZZY_FALLBACK_MATCH_CAP)
    if (fuzzyIds.length) {
      // Inlined as literals rather than bound: this list is capped at 500
      // (PORTAL_FUZZY_FALLBACK_MATCH_CAP) against a D1 limit of 100 bound
      // parameters, and neither of the two queries below survives being
      // chunked -- one is a COUNT(*) over the whole list, the other a
      // LIMIT/OFFSET page through it. The ids are row ids this handler
      // just read back from D1, and inlineIntegerIds throws on anything
      // that is not a safe integer, so no user input reaches the SQL text.
      const fuzzyParams: Record<string, unknown> = { ...params }
      const fuzzyWhereSql = `WHERE ${[...fallbackBaseWhere, `p.id IN (${inlineIntegerIds(fuzzyIds)})`].join(' AND ')}`
      // p6/efficiency-3: COUNT then page used to run as two sequential
      // awaits against the identical WHERE -- same COUNT+page pattern as
      // familyPagination.ts's paginateProductFamilies, batched the same way.
      const [fuzzyTotalResult, fuzzyItemsResult] = await db.batch([
        { sql: `SELECT COUNT(*) AS count FROM products p ${joinSql} ${fuzzyWhereSql}`, params: fuzzyParams },
        {
          sql: `
            SELECT ${selectColumnsSql}
            FROM products p
            ${joinSql}
            ${fuzzyWhereSql}
            ORDER BY lower(p.name) ASC, p.id ASC
            LIMIT @pageSize OFFSET @offset
          `,
          params: { ...fuzzyParams, pageSize, offset },
        },
      ])
      total = (fuzzyTotalResult?.results?.[0] as { count?: number } | undefined)?.count || 0
      items = (fuzzyItemsResult?.results ?? []) as Record<string, unknown>[]
    }
  }

  // Same stock-status attachment (and raw-field REDACTION -- see the
  // SECURITY BOUNDARY comment on attachPortalStockStatus) as
  // buildPortalCatalog's initial load -- this is the endpoint every
  // filter/page/search change actually hits, so leaving it out here would
  // re-leak raw quantities/thresholds on every interaction after the first
  // page load.
  //
  // Alphabet-bar counts scoped to the SAME filters as the main query above
  // (with `initial` itself forced to 'all', so the bar shows every letter
  // reachable under the current brand/category/branch/stock/search
  // selection, not just whichever letter is currently picked) -- same
  // pattern as routes/products.ts's loadProductFilters, which exists
  // specifically because an unscoped alphabet bar shows non-zero counts
  // for letters that have zero real matches once filters are applied.
  //
  // p6/efficiency-3: this rail query does not depend on `items`/stock-status
  // at all -- buildPortalProductFilters() is pure JS -- so it used to run as
  // a second sequential await after attachPortalStockStatus for no reason.
  // Fan the two independent D1 round trips out together, same shape as
  // buildPortalCatalog's rail above.
  // The rail came back with the page rows, or the page is empty under the very same WHERE the rail uses (no letter, promo or product filter), so no product can be under any letter.
  const railFromPage = whole?.list.letters ?? paged.rail ?? (railInPage && paged.total === 0 && railIsPage ? [] : undefined)
  // Counts name GROUPS, not rows -- a group renders as ONE card on the
  // storefront, so counting rows would promise more products under a letter
  // than the grid can possibly show. Matches buildPortalCatalog's rail above
  // and loadProductFilters' rail in admin.
  // Same degrade-not-fail rule as buildPortalCatalog's rail above: a
  // rejected initials query must not turn a real search-results page into a
  // whole-request 500. Settle it independently and fall back to an empty
  // rail.
  const [itemsWithoutStock, initials] = await Promise.all([
    withoutPortalStockFields((items || []) as Array<Record<string, unknown>>, showPrices),
    // See buildPortalCatalog's rail above for why this is wrapped in
    // Promise.resolve() before .catch().
    railFromPage ? Promise.resolve(railFromPage) : Promise.resolve(db.prepare(`
      ${initialsCandidates?.cteSql ? `WITH ${initialsCandidates.cteSql}` : ''}
      ${railSelectSql}
    `).all<{ value: string; count: number }>(initialsParams)).catch(() => [] as { value: string; count: number }[]),
  ])

  return { ttl: bodyTtl(startedAt, ttl, ordered, whole), value: {
    items: itemsWithoutStock,
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    initials: initials || [],
    // The view/sort actually applied, so a fallback from an unknown value is
    // visible to the caller instead of silent.
    browse,
    // G1: the storefront prices/badges with the SAME kernel POS charges
    // with (frontend/src/utils/promotionRules.ts, hand-synced mirror of
    // lib/promotionRules.ts) -- the active rule set rides the catalog
    // payload so the portal never invents its own promotion math.
    promotion_rules: searchRules,
  } }
}

app.get('/catalog/products/search', (c) => servePortalPublic(c, 'search', true,
  (params, keep) => runPortalProductSearch(c.env, params, keep),
  async (body, versions) => ({ ...body, items: await withLivePortalStock(c, body.items, versions) })))

export default app
