const ABOUT_BLOCK_TYPES = new Set(['text', 'image', 'video'])

type AboutBlockType = 'text' | 'image' | 'video'

interface AboutBlockInput {
  id?: unknown
  type?: unknown
  title?: unknown
  body?: unknown
  mediaUrl?: unknown
}

interface AboutBlock {
  id: unknown
  type: AboutBlockType
  title: string
  body: string
  mediaUrl: string
}

interface PromoItemInput {
  id?: unknown
  eyebrow?: unknown
  title?: unknown
  subtitle?: unknown
  body?: unknown
  mediaUrl?: unknown
  ctaLabel?: unknown
  linkUrl?: unknown
  linkProductId?: unknown
  linkProductName?: unknown
}

interface PromoItem {
  id: unknown
  eyebrow: string
  title: string
  subtitle: string
  body: string
  mediaUrl: string
  ctaLabel: string
  linkUrl: string
  linkProductId: string
  linkProductName: string
}

interface NormalizeCollectionOptions {
  keepEmpty?: boolean
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function toTrimmedString(value: unknown): string {
  return String(value || '').trim()
}

function safeJsonParse<TFallback>(value: string, fallback: TFallback): unknown | TFallback {
  try {
    return JSON.parse(value)
  } catch (_) {
    return fallback
  }
}

export function createAboutBlock(type: unknown = 'text', overrides: AboutBlockInput = {}): AboutBlock {
  const blockType = ABOUT_BLOCK_TYPES.has(String(type)) ? String(type) as AboutBlockType : 'text'
  const suffix = Math.random().toString(36).slice(2, 8)
  return {
    id: overrides.id || `about-${Date.now()}-${suffix}`,
    type: blockType,
    title: toTrimmedString(overrides.title),
    body: String(overrides.body || ''),
    mediaUrl: toTrimmedString(overrides.mediaUrl),
  }
}

export function normalizeAboutBlocks(value: unknown, options: NormalizeCollectionOptions = {}): AboutBlock[] {
  const keepEmpty = !!options.keepEmpty
  const source = Array.isArray(value)
    ? value
    : typeof value === 'string' && value.trim()
      ? safeJsonParse(value, [])
      : []

  if (!Array.isArray(source)) return []

  return source
    .map((item, index) => createAboutBlock(item?.type, {
      id: isPlainObject(item) ? item.id || `about-${index + 1}` : `about-${index + 1}`,
      title: isPlainObject(item) ? item.title : '',
      body: isPlainObject(item) ? item.body : '',
      mediaUrl: isPlainObject(item) ? item.mediaUrl : '',
    }))
    .filter((item) => keepEmpty || item.title || item.body || item.mediaUrl)
}

export function serializeAboutBlocks(value: unknown): string {
  return JSON.stringify(normalizeAboutBlocks(value, { keepEmpty: true }))
}

export function createPromoItem(overrides: PromoItemInput = {}): PromoItem {
  const suffix = Math.random().toString(36).slice(2, 8)
  const linkProductId = toTrimmedString(overrides.linkProductId)
  return {
    id: overrides.id || `promo-${Date.now()}-${suffix}`,
    eyebrow: toTrimmedString(overrides.eyebrow || 'Promotion'),
    title: toTrimmedString(overrides.title),
    subtitle: toTrimmedString(overrides.subtitle),
    body: String(overrides.body || ''),
    mediaUrl: toTrimmedString(overrides.mediaUrl),
    ctaLabel: toTrimmedString(overrides.ctaLabel || 'Learn more'),
    // A card links to a product OR a custom URL, never both -- linking to a
    // product takes precedence if somehow both were set on the same item.
    linkUrl: linkProductId ? '' : toTrimmedString(overrides.linkUrl),
    linkProductId,
    // Denormalized at edit-time (when the admin picks a product), not looked
    // up at render-time -- the public page only ever sees a filtered/paged
    // slice of the catalog, which the linked product might not be in.
    linkProductName: linkProductId ? toTrimmedString(overrides.linkProductName) : '',
  }
}

export function normalizePromoItems(value: unknown, options: NormalizeCollectionOptions = {}): PromoItem[] {
  const keepEmpty = !!options.keepEmpty
  const source = Array.isArray(value)
    ? value
    : typeof value === 'string' && value.trim()
      ? safeJsonParse(value, [])
      : []

  if (!Array.isArray(source)) return []

  return source
    .map((item, index) => createPromoItem({
      id: isPlainObject(item) ? item.id || `promo-${index + 1}` : `promo-${index + 1}`,
      eyebrow: isPlainObject(item) ? item.eyebrow : '',
      title: isPlainObject(item) ? item.title : '',
      subtitle: isPlainObject(item) ? item.subtitle : '',
      body: isPlainObject(item) ? item.body : '',
      mediaUrl: isPlainObject(item) ? item.mediaUrl : '',
      ctaLabel: isPlainObject(item) ? item.ctaLabel : '',
      linkUrl: isPlainObject(item) ? item.linkUrl : '',
      linkProductId: isPlainObject(item) ? item.linkProductId : '',
      linkProductName: isPlainObject(item) ? item.linkProductName : '',
    }))
    .filter((item) => keepEmpty || item.title || item.subtitle || item.body || item.mediaUrl || item.linkUrl || item.linkProductId)
}

export function serializePromoItems(value: unknown): string {
  return JSON.stringify(normalizePromoItems(value, { keepEmpty: true }))
}

export function moveListItem<TItem>(list: TItem[], startIndex: number, endIndex: number): TItem[] {
  if (!Array.isArray(list)) return []
  if (startIndex === endIndex) return [...list]
  if (startIndex < 0 || endIndex < 0 || startIndex >= list.length || endIndex >= list.length) {
    return [...list]
  }

  const next = [...list]
  const [item] = next.splice(startIndex, 1)
  next.splice(endIndex, 0, item)
  return next
}

export function extractGoogleMapsEmbedUrl(value: unknown): string {
  const raw = String(value || '').trim()
  if (!raw) return ''
  const iframeMatch = raw.match(/<iframe[^>]+src=(['"])(.*?)\1/i)
  if (iframeMatch?.[2]) return iframeMatch[2].trim()
  return raw
}

// Exact hosts, never a suffix pattern: google.<anything> also matches google.evil.com and
// google.com.evil.io. Keep this list identical to cloudflare/src/routes/portal.ts (a pure test pins the parity).
const GOOGLE_MAPS_DOMAIN_SUFFIXES = ['com', 'com.kh', 'co.th', 'com.sg', 'co.uk', 'com.au', 'de', 'fr', 'co.jp']
const GOOGLE_MAPS_EMBED_HOSTS = new Set(
  GOOGLE_MAPS_DOMAIN_SUFFIXES.flatMap((suffix) => [`google.${suffix}`, `www.google.${suffix}`, `maps.google.${suffix}`]),
)
const GOOGLE_MAPS_SHARE_HOSTS = new Set(['share.google', 'maps.app.goo.gl', 'goo.gl'])

// The one pair of attributes every Google map frame wears (the storefront About map and the Website Editor preview): Google Maps needs
// scripts and its own origin, it must never navigate the page out from under the visitor, and it gets the origin only, never the page path.
export const PORTAL_MAP_FRAME_SANDBOX = 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox'
export const PORTAL_MAP_FRAME_REFERRER = 'strict-origin-when-cross-origin'

export function normalizeGoogleMapsEmbed(value: unknown): string {
  const raw = extractGoogleMapsEmbedUrl(value)
  if (!raw) return ''
  if (!/^https?:\/\//i.test(raw)) return ''

  try {
    const url = new URL(raw)
    const host = String(url.hostname || '').toLowerCase()
    const embedHost = GOOGLE_MAPS_EMBED_HOSTS.has(host)
    if (!embedHost && !GOOGLE_MAPS_SHARE_HOSTS.has(host)) return ''
    if (url.username || url.password) return ''

    const path = String(url.pathname || '').toLowerCase()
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
