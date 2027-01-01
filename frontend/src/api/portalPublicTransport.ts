type PortalPayload = Record<string, unknown>
type QueryPrimitive = string | number | boolean | null | undefined
type QueryValue = QueryPrimitive | QueryPrimitive[]
type QueryParams = Record<string, QueryValue>

const PORTAL_HEADERS = { 'bypass-tunnel-reminder': 'true' }
const PORTAL_JSON_HEADERS = {
  'Content-Type': 'application/json',
  ...PORTAL_HEADERS,
}

function readJsonObject(response: Response): Promise<PortalPayload> {
  return response.json().catch(() => ({})) as Promise<PortalPayload>
}

function getPortalBaseUrl(): string {
  return (typeof window !== 'undefined' ? (window.location?.origin || '') : '').replace(/\/$/, '')
}

function buildQueryString(params: QueryParams | null | undefined = {}): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params || {})) {
    if (Array.isArray(value)) {
      for (const item of value) appendQueryValue(query, key, item)
      continue
    }
    appendQueryValue(query, key, value)
  }
  return query.toString()
}

function appendQuery(path: string, query: string): string {
  return query ? `${path}?${query}` : path
}

function appendQueryValue(query: URLSearchParams, key: string, value: QueryPrimitive): void {
  if (value == null || value === '') return
  query.append(key, String(value))
}

async function fetchJsonWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs = 10_000,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    })
  } catch (error) {
    if ((error as { name?: string })?.name === 'AbortError') {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`)
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function readPortalAnswer(res: Response, errorLabel: string): Promise<unknown> {
  if (!res.ok) throw Object.assign(new Error(`${errorLabel} failed: ${res.status}`), { code: (await readJsonObject(res)).code })
  return res.json()
}

async function fetchPortalJson(path: string, errorLabel: string): Promise<unknown> {
  const base = getPortalBaseUrl()
  const res = await fetchJsonWithTimeout(`${base}${path}`, {
    headers: PORTAL_HEADERS,
  })
  return readPortalAnswer(res, errorLabel)
}

export function getPortalConfig(): Promise<unknown> {
  return fetchPortalJson('/api/portal/config', 'Portal config')
}

export function getPortalBootstrap(): Promise<unknown> {
  return fetchPortalJson('/api/portal/bootstrap', 'Portal bootstrap')
}

export function getPortalCatalogMeta(): Promise<unknown> {
  return fetchPortalJson('/api/portal/catalog/meta', 'Portal catalog meta')
}

export function getPortalCatalogProducts(): Promise<unknown> {
  return fetchPortalJson('/api/portal/catalog/products', 'Portal catalog products')
}

// The banner remounts on every Products-tab visit; it reads once per page load
// and again only after a minute. A failed read is not kept.
const PORTAL_PROMOTIONS_REUSE_MS = 60_000
let portalPromotionsRead: { at: number; promise: Promise<unknown> } | null = null

export function getPortalPromotions(now = Date.now()): Promise<unknown> {
  if (portalPromotionsRead && now - portalPromotionsRead.at < PORTAL_PROMOTIONS_REUSE_MS) return portalPromotionsRead.promise
  const read = { at: now, promise: fetchPortalJson('/api/portal/promotions', 'Portal promotions') }
  portalPromotionsRead = read
  read.promise.catch(() => {
    if (portalPromotionsRead === read) portalPromotionsRead = null
  })
  return read.promise
}

// The Worker refuses a search text longer than this (routes/portal.ts
// PORTAL_QUERY_MAX_CHARS), so a pasted essay searches its start instead of failing.
export const PORTAL_SEARCH_MAX_CHARS = 200

export function boundPortalSearchParams(params: QueryParams): QueryParams {
  return typeof params.query === 'string' && params.query.length > PORTAL_SEARCH_MAX_CHARS
    ? { ...params, query: params.query.slice(0, PORTAL_SEARCH_MAX_CHARS) }
    : params
}

export async function searchPortalCatalogProducts(params: QueryParams = {}): Promise<unknown> {
  const base = getPortalBaseUrl()
  const query = buildQueryString(boundPortalSearchParams(params))
  const res = await fetchJsonWithTimeout(`${base}${appendQuery('/api/portal/catalog/products/search', query)}`, {
    headers: PORTAL_HEADERS,
  })
  return readPortalAnswer(res, 'Portal catalog search')
}

export async function lookupPortalMembership(membershipNumber: string | number): Promise<unknown | null> {
  // The anonymous membership lookup is DISABLED (§2). The endpoint now returns
  // 403 feature_disabled; treat that (and 404) as "no data" so any legacy
  // caller degrades gracefully instead of throwing. The storefront no longer
  // calls this — the Account section (CatalogAccountSection) replaces it.
  const base = getPortalBaseUrl()
  const value = encodeURIComponent(String(membershipNumber || '').trim())
  const res = await fetchJsonWithTimeout(`${base}/api/portal/membership/${value}`, {
    headers: PORTAL_HEADERS,
  })
  if (res.status === 404 || res.status === 403) return null
  if (!res.ok) throw new Error(`Membership lookup failed: ${res.status}`)
  return res.json()
}

// ---- Customer accounts (§2) ------------------------------------------------
// All account calls are same-origin and must carry the bos_portal session
// cookie, so they send credentials and read/return the JSON body (which
// carries a friendly `error` string on failure).
async function portalAuthRequest(path: string, method: 'GET' | 'POST' | 'PUT', body?: PortalPayload): Promise<PortalPayload> {
  const base = getPortalBaseUrl()
  const res = await fetchJsonWithTimeout(`${base}${path}`, {
    method,
    headers: body ? PORTAL_JSON_HEADERS : PORTAL_HEADERS,
    credentials: 'include',
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const json = await readJsonObject(res)
  if (!res.ok) {
    const error = new Error(String(json.error || `Request failed: ${res.status}`)) as Error & { status?: number; code?: unknown }
    error.status = res.status
    error.code = json.code
    throw error
  }
  return json
}

export function signupPortalAccount(payload: PortalPayload): Promise<unknown> {
  return portalAuthRequest('/api/portal/auth/signup', 'POST', payload)
}

export function signinPortalAccount(payload: PortalPayload): Promise<unknown> {
  return portalAuthRequest('/api/portal/auth/signin', 'POST', payload)
}

export function signoutPortalAccount(): Promise<unknown> {
  return portalAuthRequest('/api/portal/auth/signout', 'POST', {})
}

export function renewPortalConsent(payload: PortalPayload): Promise<unknown> {
  return portalAuthRequest('/api/portal/account/consent/renew', 'POST', payload)
}

export function getPortalAccountMe(): Promise<unknown> {
  return portalAuthRequest('/api/portal/auth/me', 'GET')
}

// Continue with Telegram. Pressing the button is the consent, so the start carries it.
export type PortalTelegramStart = { token: string; link: string; code: number; retryAfterMs: number; pollForMs: number }
export type PortalTelegramPoll = { status: 'signed_in' | 'restart' } | { status: 'waiting'; retryAfterMs: number }

// A sign-in this browser still waits for goes on with the same number, also after a reload; `fresh` asks for another one.
export function startPortalTelegram(locale: 'en' | 'km', fresh = false): Promise<PortalTelegramStart> {
  return portalAuthRequest('/api/portal/auth/telegram/start', 'POST', { acceptTerms: true, ageConfirmed: true, locale, fresh }) as Promise<PortalTelegramStart>
}

export function pollPortalTelegram(token: string, attempt: number): Promise<PortalTelegramPoll> {
  return portalAuthRequest('/api/portal/auth/telegram/poll', 'POST', { token, attempt }) as Promise<PortalTelegramPoll>
}

export function getPortalDevices(): Promise<{ count: number }> {
  return portalAuthRequest('/api/portal/account/devices', 'GET') as Promise<{ count: number }>
}

export function signOutOtherPortalDevices(): Promise<unknown> {
  return portalAuthRequest('/api/portal/account/devices/sign-out-others', 'POST', {})
}

export function getPortalCart(): Promise<unknown> {
  return portalAuthRequest('/api/portal/account/cart', 'GET')
}

export function savePortalCart(items: unknown[]): Promise<unknown> {
  return portalAuthRequest('/api/portal/account/cart', 'PUT', { items })
}

export function getPortalWishlist(): Promise<unknown> {
  return portalAuthRequest('/api/portal/account/wishlist', 'GET')
}

export function savePortalWishlist(items: unknown[]): Promise<unknown> {
  return portalAuthRequest('/api/portal/account/wishlist', 'PUT', { items })
}

// N45: this endpoint is no longer public. It requires a bos_portal session
// and reads the customer off that account, so the request MUST carry the
// cookie and no longer sends a membership number of its own.
export async function createPortalSubmission(payload: PortalPayload = {}): Promise<unknown> {
  const base = getPortalBaseUrl()
  const res = await fetchJsonWithTimeout(`${base}/api/portal/submissions`, {
    method: 'POST',
    headers: PORTAL_JSON_HEADERS,
    credentials: 'include',
    body: JSON.stringify(payload || {}),
  })
  const json = await readJsonObject(res)
  if (!res.ok) throw new Error(String(json.error || `Submission failed: ${res.status}`))
  return json
}

export function getPortalAiStatus(): Promise<unknown> {
  return fetchPortalJson('/api/portal/ai/status', 'Portal AI status')
}

export async function askPortalAi(payload: PortalPayload = {}): Promise<unknown> {
  const base = getPortalBaseUrl()
  const res = await fetchJsonWithTimeout(`${base}/api/portal/ai/chat`, {
    method: 'POST',
    headers: PORTAL_JSON_HEADERS,
    body: JSON.stringify(payload || {}),
  })
  const json = await readJsonObject(res)
  if (!res.ok) throw Object.assign(new Error(String(json.error || `Portal AI failed: ${res.status}`)), { code: json.code })
  return json
}
