// Which shop this deployment belongs to. The Worker writes it into the
// <meta name="business-os-identity"> tag of every app document it serves
// (cloudflare/src/lib/documentIdentity.ts, from wrangler [vars]); a document it
// never saw (the Vite dev server, a test) keeps index.html's neutral one.
// tests/clientIdentity.test.ts pins both against the Worker's own resolver.

export type ShopIcons = {
  favicon: string
  icon192: string
  icon512: string
  maskable192: string
  maskable512: string
  appleTouch: string
}

export type ClientIdentity = {
  shopName: string
  shopNameKm: string
  shopAlias: string
  shopNames: string
  shopCategory: '' | 'beauty'
  shopDescription: string
  adminTitle: string
  adminShortName: string
  adminDescription: string
  organizationName: string
  membershipPrefix: string
  staffHost: string
  publicHost: string
  shopIcons: ShopIcons
}

export const NEUTRAL_CLIENT_IDENTITY: ClientIdentity = {
  shopName: 'FlexOS',
  shopNameKm: 'FlexOS',
  shopAlias: '',
  shopNames: 'FlexOS',
  shopCategory: '',
  shopDescription: 'Browse FlexOS products and contact the store.',
  adminTitle: 'FlexOS Admin',
  adminShortName: 'FlexOS Admin',
  adminDescription: 'Till, stock and sales for FlexOS staff',
  organizationName: 'FlexOS',
  membershipPrefix: 'M-',
  staffHost: '',
  publicHost: '',
  shopIcons: {
    favicon: '/admin-favicon-v1.ico',
    icon192: '/icon-192.png',
    icon512: '/icon-512.png',
    maskable192: '/icon-192-maskable-v2.png',
    maskable512: '/icon-512-maskable-v2.png',
    appleTouch: '/admin-apple-touch-icon-v1.png',
  },
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value : fallback
}

// Field by field, so a block written by an older or newer Worker can only
// ever contribute well-typed strings.
export function parseClientIdentity(raw: unknown): ClientIdentity {
  const source = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const icons = source.shopIcons && typeof source.shopIcons === 'object' ? source.shopIcons as Record<string, unknown> : {}
  const neutral = NEUTRAL_CLIENT_IDENTITY
  return {
    shopName: stringOr(source.shopName, neutral.shopName),
    shopNameKm: stringOr(source.shopNameKm, stringOr(source.shopName, neutral.shopNameKm)),
    shopAlias: stringOr(source.shopAlias, ''),
    shopNames: stringOr(source.shopNames, stringOr(source.shopName, neutral.shopNames)),
    shopCategory: source.shopCategory === 'beauty' ? 'beauty' : '',
    shopDescription: stringOr(source.shopDescription, neutral.shopDescription),
    adminTitle: stringOr(source.adminTitle, neutral.adminTitle),
    adminShortName: stringOr(source.adminShortName, neutral.adminShortName),
    adminDescription: stringOr(source.adminDescription, neutral.adminDescription),
    organizationName: stringOr(source.organizationName, neutral.organizationName),
    membershipPrefix: stringOr(source.membershipPrefix, neutral.membershipPrefix),
    staffHost: stringOr(source.staffHost, '').toLowerCase().trim(),
    publicHost: stringOr(source.publicHost, '').toLowerCase().trim(),
    shopIcons: {
      favicon: stringOr(icons.favicon, neutral.shopIcons.favicon),
      icon192: stringOr(icons.icon192, neutral.shopIcons.icon192),
      icon512: stringOr(icons.icon512, neutral.shopIcons.icon512),
      maskable192: stringOr(icons.maskable192, neutral.shopIcons.maskable192),
      maskable512: stringOr(icons.maskable512, neutral.shopIcons.maskable512),
      appleTouch: stringOr(icons.appleTouch, neutral.shopIcons.appleTouch),
    },
  }
}

let documentIdentity: ClientIdentity | null = null

export function getClientIdentity(): ClientIdentity {
  if (documentIdentity) return documentIdentity
  let raw: unknown = null
  try {
    const text = typeof document === 'undefined' ? '' : document.querySelector?.('meta[name="business-os-identity"]')?.getAttribute('content') || ''
    raw = text ? JSON.parse(text) : null
  } catch {
    raw = null
  }
  documentIdentity = parseClientIdentity(raw)
  return documentIdentity
}

// Copy that names the shop carries {shop} (the name), {shopNames} (the name
// and the alias it is also known by) or {shopAlias} (the alias, else the name).
export function withShopName(text: string, identity: ClientIdentity = getClientIdentity()): string {
  const values: Record<string, string> = {
    shopNames: identity.shopNames,
    shopAlias: identity.shopAlias || identity.shopName,
    shop: identity.shopName,
  }
  // One pass, so a name that itself contains a token is not expanded again.
  return text.replace(/\{(shopNames|shopAlias|shop)\}/g, (_, key: string) => values[key])
}
