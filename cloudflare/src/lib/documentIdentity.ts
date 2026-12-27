/**
 * App document identity, for the shop host and the staff host.
 *
 * One built index.html serves every deployment and names no shop: its static
 * head carries the neutral FlexOS identity. The Worker writes the deployment's
 * own identity into the raw bytes of every app document it serves, because iOS
 * "Add to Home Screen" and link previews read the HTML before any script runs.
 *
 * FREE PLAN RULES apply (10 ms CPU): src/index.ts pipes the asset response
 * through HTMLRewriter, which streams, and these rules only set a handful of
 * attributes and texts. No KV, D1 or subrequest: a pure function of [vars].
 *
 * The rules use a minimal element shape rather than HTMLRewriter's own type so
 * that the pure test runs the real handlers on a stub element.
 */
import { STAFF_ICONS, clientIdentityJson, type ClientIdentity } from './clientIdentity'
import { isStaffHostname } from './publicHostGate'

// Everything src/index.ts needs for the app document and the manifests, in one import.
export { MANIFEST_ROUTES, resolveClientIdentity } from './clientIdentity'
export { isAppPageRequest, isMissingFileRequest } from './documentRoutes'

export const ADMIN_DOCUMENT_THEME_COLOR = '#fffdf8'
export const ADMIN_DOCUMENT_MANIFEST_HREF = '/manifest.json'
// The staff app is a till, not a page to pinch: the locked viewport index.html's
// bootstrap sets on admin routes. The storefront keeps the zoomable static one.
export const ADMIN_DOCUMENT_VIEWPORT = 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover'

/**
 * Is this request/response pair an app DOCUMENT? A wildcard or missing Accept
 * counts: the service worker precaches the shell with one, and excluding it
 * would cache the neutral identity as the app's offline shell.
 */
export function shouldRewriteAppDocument(input: {
  method: unknown
  accept: unknown
  contentType: unknown
  ok: unknown
}): boolean {
  if (String(input.method || '').toUpperCase() !== 'GET') return false
  if (input.ok !== true) return false
  if (!String(input.contentType || '').toLowerCase().includes('text/html')) return false
  const accept = String(input.accept || '').toLowerCase().trim()
  if (!accept) return true
  return accept.includes('text/html') || accept.includes('*/*')
}

export type RewritableElement = {
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  setInnerContent(content: string): void
}

export type DocumentElementRewrite = {
  selector: string
  element(element: RewritableElement): void
}

type IconSet = { favicon: string; icon192: string; icon512: string }

// HTMLRewriter escapes the quote in an attribute value but not the ampersand,
// so "&lt;" typed in a shop name would be read back as "<".
function setText(element: RewritableElement, name: string, value: string): void {
  element.setAttribute(name, value.replace(/&/g, '&amp;'))
}

// Keyed by the <link rel="icon"> tag's sizes attribute, as index.html's
// bootstrap keys it. No sizes is the favicon.
function iconRewrite(icons: IconSet): DocumentElementRewrite {
  return {
    selector: 'link[rel="icon"]',
    element(element) {
      const sizes = element.getAttribute('sizes') || ''
      const href = sizes === '192x192' ? icons.icon192 : sizes === '512x512' ? icons.icon512 : icons.favicon
      setText(element, 'href', href)
      element.setAttribute('type', sizes ? 'image/png' : 'image/x-icon')
    },
  }
}

function contentRewrite(selector: string, value: string): DocumentElementRewrite {
  return { selector, element(element) { setText(element, 'content', value) } }
}

function hrefRewrite(selector: string, value: string): DocumentElementRewrite {
  return { selector, element(element) { setText(element, 'href', value) } }
}

function textRewrite(selector: string, value: string): DocumentElementRewrite {
  return { selector, element(element) { element.setInnerContent(value) } }
}

// Both hosts: the identity tag the start script, the app and the service worker
// read, and the loading shell's two names (CSS shows the one for the route). The
// Worker never adds or changes a script: the page policy knows the start script
// by the fingerprint of the built text.
function identityRewrites(identity: ClientIdentity): DocumentElementRewrite[] {
  return [
    contentRewrite('meta[name="business-os-identity"]', clientIdentityJson(identity)),
    textRewrite('h1.business-os-initial-title > span[data-business-os-admin]', identity.adminTitle),
    textRewrite('h1.business-os-initial-title > span[data-business-os-public]', identity.shopName),
  ]
}

// Open Graph and canonical are RELATIVE on the staff host on purpose: the admin
// app is never previewed or indexed, they only must not be the shop's.
function staffRewrites(identity: ClientIdentity): DocumentElementRewrite[] {
  return [
    textRewrite('title', identity.adminTitle),
    contentRewrite('meta[name="apple-mobile-web-app-title"]', identity.adminShortName),
    contentRewrite('meta[name="theme-color"]', ADMIN_DOCUMENT_THEME_COLOR),
    contentRewrite('meta[name="viewport"]', ADMIN_DOCUMENT_VIEWPORT),
    contentRewrite('meta[name="description"]', identity.adminDescription),
    hrefRewrite('link[rel="manifest"]', ADMIN_DOCUMENT_MANIFEST_HREF),
    hrefRewrite('link[rel="apple-touch-icon"]', STAFF_ICONS.appleTouch),
    iconRewrite(STAFF_ICONS),
    contentRewrite('meta[property="og:site_name"]', identity.adminTitle),
    contentRewrite('meta[property="og:title"]', identity.adminTitle),
    contentRewrite('meta[property="og:description"]', identity.adminDescription),
    contentRewrite('meta[property="og:image"]', STAFF_ICONS.icon512),
    contentRewrite('meta[property="og:url"]', '/'),
    hrefRewrite('link[rel="canonical"]', '/'),
    ...identityRewrites(identity),
  ]
}

// The shop's canonical and preview values are ABSOLUTE: crawlers do not resolve
// relative URLs, and an alias host folds into the primary one. The static head
// already carries the shop's manifest, theme colour and zoomable viewport.
function shopRewrites(identity: ClientIdentity, shopOrigin: string): DocumentElementRewrite[] {
  const home = `${shopOrigin}/`
  return [
    textRewrite('title', identity.shopName),
    contentRewrite('meta[name="apple-mobile-web-app-title"]', identity.shopName),
    contentRewrite('meta[name="description"]', identity.shopDescription),
    hrefRewrite('link[rel="apple-touch-icon"]', identity.shopIcons.appleTouch),
    iconRewrite(identity.shopIcons),
    contentRewrite('meta[property="og:site_name"]', identity.shopName),
    contentRewrite('meta[property="og:title"]', identity.shopName),
    contentRewrite('meta[property="og:description"]', identity.shopDescription),
    contentRewrite('meta[property="og:image"]', new URL(identity.shopIcons.icon512, home).toString()),
    contentRewrite('meta[property="og:url"]', home),
    hrefRewrite('link[rel="canonical"]', home),
    ...identityRewrites(identity),
  ]
}

/** The configured public origin, or the request's own when none is usable. */
export function shopOriginFrom(publicUrl: unknown, requestUrl: string): string {
  try {
    const url = new URL(String(publicUrl || ''))
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin
  } catch { /* fall back to the request */ }
  return new URL(requestUrl).origin
}

// The asset's ETag names the file only, but the written document also depends on
// the settings. Its ETag carries both, so a 304 never keeps a browser on a
// document written under other settings (the neutral name, say).
export function identityTag(identity: ClientIdentity, shopOrigin: string): string {
  let hash = 0x811c9dc5
  for (const char of clientIdentityJson(identity) + shopOrigin) hash = Math.imul(hash ^ (char.codePointAt(0) as number), 0x01000193)
  return `-${(hash >>> 0).toString(16)}`
}

/** The request for the asset layer: a condition on our ETag becomes one on the file's; any other is dropped. */
export function documentAssetRequest(request: Request, tag: string): Request {
  const condition = request.headers.get('if-none-match')
  if (condition === null) return request
  const headers = new Headers(request.headers)
  if (condition.includes(`${tag}"`)) headers.set('if-none-match', condition.split(`${tag}"`).join('"'))
  else headers.delete('if-none-match')
  return new Request(request, { headers })
}

export function withIdentityTag(response: Response, tag: string): Response {
  const etag = response.headers.get('etag')
  if (!etag) return response
  const headers = new Headers(response.headers)
  headers.set('etag', etag.replace(/"$/, `${tag}"`))
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

// The staff identity on a staff host (the API gate's own rule), the shop's everywhere else.
export function documentRewrites(input: {
  identity: ClientIdentity
  hostname: string
  shopOrigin: string
}): DocumentElementRewrite[] {
  return isStaffHostname(input.hostname)
    ? staffRewrites(input.identity)
    : shopRewrites(input.identity, input.shopOrigin)
}
