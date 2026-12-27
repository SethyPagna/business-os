// Which requests are answered with the app document. A leaf module (no imports):
// src/index.ts reads it, and frontend tests import it directly.

// The SPA's document routes: the segments of frontend/src/app/pathRouting.ts's
// admin routes. Each must also be in run_worker_first in both wrangler configs.
export const ADMIN_DOCUMENT_SEGMENTS: readonly string[] = [
  'admin', 'app', 'login',
  'audit', 'audit-log', 'backup', 'backups', 'branches', 'catalog', 'contacts',
  'dashboard', 'delivery-contacts', 'fees', 'files', 'inventory', 'library',
  'loyalty', 'loyalty-points', 'notes', 'point-of-sale', 'pos', 'product',
  'products', 'promos', 'promotions', 'receipt-settings', 'receipts', 'returns',
  'review', 'review-queue', 'sales', 'server', 'settings', 'users',
]

export const APP_DOCUMENT_ROUTES: readonly string[] = [
  '/',
  '/index.html',
  ...ADMIN_DOCUMENT_SEGMENTS.flatMap((segment) => ['/' + segment, '/' + segment + '/*']),
]

// Paths that have their own handler or must answer 404 as data, never as a page.
const NOT_A_PAGE = /^\/(?:api|uploads|assets|ws|health|robots\.txt|sitemap\.xml)(?:\/|$)/i
const FILE_NAME = /\.[a-z0-9]+\/*$/i

/**
 * The last part of the path ends like a file (.php, .env, .map, .js ...) and it
 * is not the built document itself. No app address does: the app keeps what it
 * opens in the query and the hash, and a shop's own public path cannot hold a
 * dot. So it is answered 404 at once, never with the document. Scanners ask for
 * thousands of these.
 */
export function isMissingFileRequest(path: string): boolean {
  return path !== '/index.html' && !NOT_A_PAGE.test(path) && FILE_NAME.test(path)
}

/**
 * For an address no route and no asset file matches (a typed or mistyped URL):
 * is it someone opening a page? A browser says so itself (Sec-Fetch-Mode); a
 * client that sends no such header (link previews, crawlers, old Safari) says
 * it with Accept.
 */
export function isAppPageRequest(input: { method: string; path: string; fetchMode?: string; accept?: string }): boolean {
  if (input.method !== 'GET' && input.method !== 'HEAD') return false
  if (NOT_A_PAGE.test(input.path) || isMissingFileRequest(input.path)) return false
  if (input.fetchMode) return input.fetchMode === 'navigate'
  const accept = String(input.accept || '').toLowerCase()
  return !accept || accept.includes('text/html') || accept.includes('*/*')
}
