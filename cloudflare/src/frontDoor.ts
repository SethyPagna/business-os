// The addresses that need neither the database nor the app: the pages, the build files, robots.txt, sitemap.xml and /health. src/entry.ts answers
// them from this file alone, before the app is loaded; src/index.ts mounts it too, so that the app is whole without the entry.
import { Hono, type Context } from 'hono'
import { TrieRouter } from 'hono/router/trie-router'
import { ADMIN_DOCUMENT_REWRITES, APP_DOCUMENT_ROUTES, shouldRewriteAdminDocument } from './lib/adminDocumentIdentity'
import { robotsTxt, sitemapXml } from './lib/publicSeo'
import { isBlockedOnStorefrontHost } from './lib/publicHostGate'
import type { Env } from './index'

export const frontDoor = new Hono<{ Bindings: Env }>({ router: new TrieRouter() })

/** Whether `app` has an answer of its own for this request, beside what it runs for every address (Hono asks a HEAD as a GET). */
export function hasAnswer(app: Hono<{ Bindings: Env }>, request: Request): boolean {
  const [found] = app.router.match(request.method === 'HEAD' ? 'GET' : request.method, app.getPath(request))
  return found.some(([[, route]]) => route.method !== 'ALL' || !route.path.endsWith('*'))
}

// Baseline security headers on every response. Previously none of these
// were set at all -- the app relied entirely on Cloudflare's own edge
// defaults. These are conservative (won't break the SPA/API split this
// Worker serves) rather than a maximally strict CSP, since a wrong CSP
// directive here would silently break the admin app or public portal in
// production with no easy local repro:
// - X-Content-Type-Options: stops browsers from MIME-sniffing an
//   uploaded/served asset into executing as something it isn't.
// - Referrer-Policy: avoids leaking full internal URLs (which can contain
//   membership numbers, org paths) to third-party origins on outbound
//   links/images.
// - Permissions-Policy: opts out of browser features this app never
//   needs, at zero functional cost -- EXCEPT camera, which stays allowed
//   for same-origin use only (`self`). This app's barcode/RFID scanning
//   flow (cameraPolicy.ts, BarcodeScannerModal.tsx, cameraPermission.ts)
//   genuinely calls getUserMedia for the camera; blocking it here would
//   have silently broken that feature in production with no console error
//   pointing at this file.
// - Strict-Transport-Security: Cloudflare already terminates TLS and this
//   app has no non-HTTPS routes, so HSTS is a safe, standard addition.
// - X-Frame-Options is deliberately NOT set to DENY/SAMEORIGIN here for
//   the admin app: `/uploads/*` also serves through this Worker and other
//   deployments occasionally need to preview an uploaded receipt/image in
//   a modal iframe from the same origin, which SAMEORIGIN would already
//   allow anyway -- so it's set to SAMEORIGIN rather than left unset,
//   which is the safe middle ground (blocks third-party framing/
//   clickjacking, doesn't block the app's own same-origin usage).
frontDoor.use('*', async (c, next) => {
  await next()
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('X-Frame-Options', 'SAMEORIGIN')
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin')
  c.header('Permissions-Policy', 'geolocation=(), microphone=(), camera=(self), payment=(), usb=()')
  c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
})
// G38 P0: the public site never shows admin -- on the shop host only the
// storefront's own API answers; staff endpoints and the live-update socket are
// 404 there (lib/publicHostGate.ts). Before any body, seeding or DB work.
frontDoor.use('*', async (c, next) => {
  if (isBlockedOnStorefrontHost(c.req.url)) return c.json({ error: 'Not found' }, 404)
  return next()
})

// G4: the app document itself, for the SPA routes wrangler.toml's
// run_worker_first sends here.
//
// One built index.html serves both hosts with a storefront-first <head> and
// an inline script that swaps in the admin identity before first paint. On
// iOS that script is not always early enough: Add to Home Screen can read the
// raw HTML, so installing the ADMIN app could produce a home-screen icon
// called Leang Beauty pointing at the storefront manifest. Rewriting the tags
// here means the bytes iOS reads are already correct, on every SPA route
// someone can be sitting on when they install, without touching index.html or
// the storefront host.
//
// Mounted ABOVE the body-guard/seeding middleware of index.ts on purpose: a static
// document must not carry a D1 bootstrap, and Hono runs matched handlers in
// registration order, so this terminal handler keeps the security headers set
// above and skips everything below. Anything it cannot rewrite -- a 304, a
// non-HTML response, the storefront host -- is passed through untouched.
const APP_DOCUMENT_CACHE_CONTROL = 'public, max-age=0, must-revalidate'

async function serveAppDocument(c: Context<{ Bindings: Env }>): Promise<Response> {
  const assets = c.env.STATIC_ASSETS
  // Only reachable if run_worker_first routes a document here on a deployment
  // whose [assets] block has no binding; say so instead of serving a 404 page.
  if (!assets) return c.text('Static assets are not bound to this Worker deployment.', 503)

  let response = await assets.fetch(c.req.raw)
  // Workers Assets normalises an app document with a redirect of its own:
  // /index.html answers 301 -> / (html_handling). Passing that redirect
  // through is what blanked the app on Sep 17. The service worker
  // precaches /index.html, the Cache API stores the response with its
  // `redirected` flag set, and serving a redirected response to a
  // NAVIGATION request is a network error by spec -- the owner saw "the
  // response served by the service worker has redirections" and a blank
  // page that survived every reload, because the poison was in the cache.
  // Following it here means no client can store a redirected app document
  // in the first place. One hop only, same origin only.
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location')
    const origin = new URL(c.req.url).origin
    const target = location ? new URL(location, c.req.url) : null
    if (target && target.origin === origin) {
      response = await assets.fetch(new Request(target.toString(), c.req.raw))
    }
  }
  const shouldRewrite = shouldRewriteAdminDocument({
    hostname: new URL(c.req.url).hostname,
    method: c.req.method,
    accept: c.req.header('accept'),
    contentType: response.headers.get('content-type'),
    ok: response.ok,
  })
  // The storefront, a HEAD probe, a 304, an error page: returned exactly as
  // the asset layer produced it, with no body handling at all.
  if (!shouldRewrite) return response

  // Everything from here on is best-effort identity polish. The document
  // itself must never depend on it: before this handler existed the asset
  // layer answered these routes on its own, and a throw here would turn the
  // storefront's front page into Hono's JSON 500. So any failure in the
  // rewrite set-up hands back the asset response exactly as produced.
  try {
    return rewriteAdminDocument(response)
  } catch {
    return response
  }
}

function rewriteAdminDocument(response: Response): Response {
  const headers = new Headers(response.headers)
  // The rewritten body has a different length, and the asset layer already
  // set one for the original.
  headers.delete('content-length')
  // Mirrors frontend/public/_headers for '/' and '/index.html'. Set here
  // explicitly because this response is produced by the Worker rather than by
  // the asset layer that applies that file; the pure test fails if the two
  // ever disagree. It matters at deploy time: a client still running the old
  // build revalidates its navigation instead of replaying a cached shell, and
  // so picks up this rewritten document.
  headers.set('Cache-Control', APP_DOCUMENT_CACHE_CONTROL)

  // STREAMED, never buffered: on the free plan this handler has 10 ms of CPU,
  // and HTMLRewriter parses the document as it passes through instead of
  // materialising it. It also cannot touch the inline bootstrap script, which
  // names the same URLs inside quoted selectors -- those are text, not tags.
  let rewriter = new HTMLRewriter()
  for (const rule of ADMIN_DOCUMENT_REWRITES) rewriter = rewriter.on(rule.selector, { element: rule.element })
  return rewriter.transform(new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  }))
}

// GET and HEAD: run_worker_first hands this Worker every method on these
// paths, and a HEAD that fell through to Hono's 404 would report the app's
// own pages as missing.
for (const route of APP_DOCUMENT_ROUTES) frontDoor.on(['GET', 'HEAD'], route, serveAppDocument)

// Sep 17 outage. [assets] sets not_found_handling = "single-page-application",
// which is right for app ROUTES and catastrophic for hashed build chunks: a
// deploy replaces /assets/*, and any client still holding an older shell --
// a service worker serves its cached index.html, and iOS keeps a PWA shell
// for days -- asks for a chunk that no longer exists and gets index.html back
// with status 200. The browser refuses to parse HTML as a module, the page
// stays blank, and every recovery path the app has (the worker's
// recoverStaleShell, utils/chunkReloadGuard.ts) is written against a 404 that
// never arrives. So this prefix is served by the Worker and a miss is an
// honest 404. Costs one Worker invocation per uncached chunk; the asset
// layer's own immutable Cache-Control is passed through untouched, so a
// warm client still pays nothing.
frontDoor.on(['GET', 'HEAD'], '/assets/*', async (c) => {
  const assets = c.env.STATIC_ASSETS
  if (!assets) return c.text('Static assets are not bound to this Worker deployment.', 503)
  const response = await assets.fetch(c.req.raw)
  const contentType = String(response.headers.get('content-type') || '').toLowerCase()
  // The fallback document is the ONLY thing that arrives here as HTML: no
  // real build asset is text/html. Anything else -- a 304, a range response,
  // an error from the asset layer -- is passed through exactly as produced.
  if (response.ok && contentType.includes('text/html')) {
    return c.text('Not found', 404, { 'Cache-Control': 'no-store' })
  }
  return response
})

// P3-L3 (E): robots.txt and sitemap.xml, split by host (lib/publicSeo.ts).
// The storefront is indexable and points at a minimal sitemap; the admin
// host answers "Disallow: /" and has no sitemap. Mounted above the
// D1 middleware, for the same reason as the document handler: a crawler's
// probe must never cost a database round trip. Both paths are in
// run_worker_first (wrangler.toml and wrangler.free.toml) or the asset
// layer would answer them with the SPA document instead.
const PUBLIC_SEO_CACHE_CONTROL = 'public, max-age=3600'
frontDoor.on(['GET', 'HEAD'], '/robots.txt', (c) => {
  const url = new URL(c.req.url)
  return c.text(robotsTxt(url.hostname, url.origin), 200, { 'Cache-Control': PUBLIC_SEO_CACHE_CONTROL })
})
frontDoor.on(['GET', 'HEAD'], '/sitemap.xml', (c) => {
  const url = new URL(c.req.url)
  const body = sitemapXml(url.hostname, url.origin)
  if (body === null) return c.notFound()
  return c.body(body, 200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': PUBLIC_SEO_CACHE_CONTROL })
})

frontDoor.get('/health', (c) => c.json({ status: 'ok', version: 'cloudflare-portal-bootstrap-20260728', time: new Date().toISOString() }))
