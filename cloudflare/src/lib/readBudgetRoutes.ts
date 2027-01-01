// The daily allowance governor's route classes (owner 2 Nov 2026), one for every /api route template this Worker registers, and the pure rule that turns a
// class and the day's stage into "serve" or a refusal code. P keeps working at the black stage (selling, payments, returns, shifts, sign-in, receipts, POS
// lookups, receiving stock); H (big reports, long ranges, exports, the stock-check sort) pauses from red; N (everything else) pauses at black. Amber pauses no route.
// A template with no entry is served as N; scripts/test-read-budget-coverage-pure.cjs fails when a registered template has none.
import type { PlanLimits } from './planTier'
import type { GovernorZone } from './readBudget'

export type RouteReadClass = 'P' | 'N' | 'H'
// The two codes the page knows (frontend api/readBudgetShed.ts): it shows one banner with the end of the pause and does not ask the same again.
export const DAILY_LIMIT_REPORTS_PAUSED = 'read_budget_shed'
export const DAILY_LIMIT_SALES_ONLY = 'read_budget_reserved'

// Each entry is 'VERB' (the group's own path) or 'VERB /sub/path'.
const group = (prefix: string, entries: string[]): string[] => entries.map((entry) => {
  const [verb, sub = ''] = entry.split(' ')
  return `${verb} /api/${prefix}${sub}`
})

export const P_ROUTES: string[] = [
  ...group('auth', ['GET /bootstrap', 'POST /device-status', 'POST /login', 'POST /logout', 'GET /me', 'GET /oauth/callback', 'POST /oauth/complete', 'POST /oauth/start', 'POST /otp/recover', 'GET /otp/status/:id', 'POST /otp/verify', 'POST /password-reset/complete', 'POST /password-reset/email', 'POST /password-reset/otp', 'GET /verification-capabilities', 'GET /devices/pending', 'POST /devices/:id/approve', 'POST /devices/:id/approve-replacing', 'POST /devices/:id/reject', 'POST /password-reset/admin-request']),
  ...group('organizations', ['GET /bootstrap', 'GET /current', 'GET /search']),
  ...group('runtime', ['GET /read-switches', 'PUT /read-switches', 'GET /version']),
  ...group('users', ['GET', 'POST /:id/change-password', 'POST /:id/reset-password', 'GET /password-reset-requests']),
  ...group('sales', ['POST', 'POST /bulk-status', 'GET /discount-approvers', 'GET /discount-requests', 'POST /discount-requests', 'GET /discount-requests/:id', 'POST /discount-requests/:id/end', 'GET /:id/amendments','POST /:id/amendments', 'POST /:id/confirm-return', 'PATCH /:id/customer', 'POST /:id/items', 'POST /:id/line-receipt/:kind', 'GET /:id/records', 'POST /:id/status-receipt', 'PATCH /:id/status', 'GET /create-receipt', 'GET /delivery-options', 'GET /money-precision-capability']),
  ...group('returns', ['POST', 'GET /:id', 'GET /:id/records', 'PATCH /:id', 'POST /bulk', 'GET /capabilities', 'GET /damaged-lots', 'POST /quote', 'GET /reason-presets', 'GET /receipt-lookup']),
  ...group('shifts', ['GET', 'POST /:id/cancel', 'POST /:id/close', 'GET /:id/history', 'POST /:id/reopen', 'PATCH /:id', 'POST /close', 'GET /current', 'POST /open', 'GET /policy']),
  ...group('products', ['GET /bootstrap', 'GET /filters', 'GET /search', 'GET /search-index', 'POST', 'POST /variant', 'POST /receiving-cost-preview']),
  ...group('batches', ['GET', 'GET /damaged-lots', 'GET /picker-lots', 'POST']),
  ...group('customers', ['GET', 'POST', 'PUT /:id', 'GET /check-duplicate', 'GET /membership/:membershipNumber']),
  ...group('delivery-contacts', ['GET', 'POST', 'PUT /:id', 'GET /check-duplicate']),
  // The database move's operator calls: `abort` and `unlock` are the way out of a locked shop, so no stage refuses them.
  ...group('internal', ['POST /database-copy/:action']),
  ...group('settings', ['GET', 'POST', 'GET /meta']),
  ...group('sync', ['GET /owner']),
  ...group('branches', ['GET']),
  ...group('categories', ['GET']),
  ...group('units', ['GET']),
  ...group('promotions', ['GET /rules/active']),
  // An expense paid from the drawer is part of what the shift's close expects in it.
  ...group('fees', ['GET', 'POST', 'GET /labels', 'GET /types']),
  ...group('pos', ['GET /address-presets']),
  ...group('inventory', ['POST /sessions', 'POST /fast-stock-in/commit', 'POST /stock-in-lines/:movementId/edit', 'GET /products/search']),
  ...group('suppliers', ['GET', 'POST', 'GET /check-duplicate']),
]

export const H_ROUTES: string[] = [
  ...group('analytics', ['GET']),
  ...group('reports', ['GET /business-summary/expenses', 'GET /business-summary/returns', 'GET /business-summary/sales', 'GET /grouped', 'GET /overview', 'GET /periods']),
  ...group('dashboard', ['GET', 'GET /insight-list', 'GET /startup', 'GET /stock-alerts']),
  ...group('notifications', ['GET /summary', 'GET /summary/items']),
  ...group('sales', ['GET /customer-report', 'GET /daily-report', 'GET /day-report', 'GET /delivery-contact-report', 'GET /export']),
  ...group('returns', ['GET /export', 'GET /report']),
  ...group('fees', ['GET /report']),
  ...group('customers', ['GET /reports/ar-invoices', 'GET /duplicates', 'GET /export']),
  ...group('delivery-contacts', ['GET /duplicates', 'GET /export']),
  ...group('suppliers', ['GET /reports/ap-invoices', 'GET /reports/stock-in-invoice-lines', 'GET /reports/stock-in-invoices', 'GET /duplicates', 'GET /export']),
  ...group('branches', ['GET /:id/stock', 'GET /stock-integrity', 'GET /summary']),
  ...group('inventory', ['GET /bootstrap', 'GET /stats', 'GET /summary', 'GET /products/:id/sales-figures']),
  ...group('products', ['GET /:id/sales-detail', 'GET /data-gaps', 'GET /data-gaps/counts', 'GET /data-gaps/missing','GET /no-supplier-dates','GET /merge-duplicates/preview', 'POST /possible-duplicates/merge-batch/preview', 'GET /possible-duplicates', 'GET /possible-duplicates/merge-preview', 'GET /stock-in-session-lines', 'GET /stock-in-sessions', 'GET /zero-quantity-candidates']),
  ...group('settings', ['GET /payment-methods/impact']),
  ...group('inventory-checks', ['GET /sales-figures']),
  ...group('runtime', ['GET /catalog-integrity']),
  ...group('import-jobs', ['POST /:id/preflight']),
  ...group('system', ['GET /verify-integrity']),
]

export const N_ROUTES: string[] = [
  ...group('action-history', ['GET', 'POST', 'GET /:id/details', 'POST /:id/redo', 'POST /:id/undo', 'PATCH /:id', 'GET /movements/:id/revert-preview']),
  ...group('ai', ['GET /providers', 'POST /providers', 'POST /providers/:id/test', 'DELETE /providers/:id', 'PUT /providers/:id', 'GET /responses']),
  ...group('auth', ['POST /devices/:id/mark-shop', 'POST /devices/:id/reset', 'POST /devices/:id/revoke', 'POST /devices/sessions/:id/revoke', 'POST /devices/sessions/revoke-user', 'GET /devices/sessions', 'PUT /devices/session-idle', 'POST /devices/shop/:shopId/unmark', 'GET /devices/shop', 'GET /devices', 'POST /oauth/unlink', 'POST /otp/confirm', 'POST /otp/disable', 'POST /otp/setup', 'POST /session-duration']),
  ...group('backups', ['GET', 'POST', 'GET /maintenance', 'POST /maintenance/clear']),
  ...group('batches', ['PATCH /:id', 'DELETE /:id', 'PATCH /:id/branches/:branchId', 'GET /tracked-product-ids']),
  ...group('branches', ['POST', 'PUT /:id', 'DELETE /:id', 'POST /stock-integrity/repair', 'POST /transfer', 'POST /transfer-bulk']),
  ...group('categories', ['POST', 'PUT /:id', 'PATCH /:id', 'DELETE /:id']),
  ...group('customers', ['POST /:id/points', 'POST /:id/portal-reset', 'GET /:id/rename-impact', 'DELETE /:id', 'POST /bulk-delete-jobs', 'GET /bulk-delete-jobs/:id', 'POST /bulk-delete-jobs/:id/cancel', 'POST /duplicates/dismiss', 'POST /duplicates/undismiss', 'POST /gender-restoration/apply', 'POST /gender-restoration/preview', 'GET /gender-restoration/status', 'GET /link-conflicts', 'POST /link-conflicts/dismiss', 'POST /link-conflicts/relink', 'POST /link-conflicts/resolve-missing', 'POST /link-conflicts/undismiss', 'POST /merge', 'GET /points-summary']),
  ...group('delivery-contacts', ['GET /:id/rename-impact', 'DELETE /:id', 'POST /bulk-delete-jobs', 'GET /bulk-delete-jobs/:id', 'POST /bulk-delete-jobs/:id/cancel', 'POST /duplicates/dismiss', 'POST /duplicates/undismiss', 'POST /merge']),
  ...group('fees', ['GET /:id', 'PUT /:id', 'DELETE /:id', 'POST /labels', 'POST /labels/archive', 'POST /labels/classify', 'GET /labels/impact', 'POST /labels/replace', 'POST /labels/restore', 'GET /labels/type-impact', 'POST /types', 'POST /types/archive', 'GET /types/impact', 'POST /types/rename', 'POST /types/restore']),
  ...group('files', ['GET', 'POST /upload', 'GET /:id/download', 'POST /:id/rewire', 'GET /:id/usage', 'DELETE /:id', 'PATCH /:id']),
  ...group('import-jobs', ['GET', 'POST', 'GET /:id', 'DELETE /:id', 'POST /:id/approve', 'POST /:id/cancel', 'POST /:id/csv', 'PATCH /:id/decisions', 'POST /:id/delete', 'POST /:id/dismiss', 'GET /:id/errors.csv', 'POST /:id/images', 'POST /:id/images/:fileId/recompress', 'PATCH /:id/images/assign-existing', 'PATCH /:id/images/assign', 'PATCH /:id/images/resolve-limit', 'POST /:id/images/wire', 'GET /:id/report', 'POST /:id/retry', 'GET /:id/review', 'POST /:id/start', 'GET /:id/stock-plan', 'POST /:id/zip', 'GET /queue/status']),
  ...group('internal', ['POST /branch-cutover/:action']),
  ...group('inventory-checks', ['GET /list', 'GET /lots', 'GET /overlay', 'GET /products', 'GET /sessions', 'POST /sessions', 'GET /sessions/:id', 'PATCH /sessions/:id', 'GET /sessions/:id/history', 'PATCH /sessions/:id/items/:productId', 'POST /sessions/:id/approval', 'POST /sessions/:id/approval/lines', 'POST /sessions/:id/approve', 'POST /sessions/:id/recount', 'GET /sessions/:id/units', 'POST /submissions', 'GET /tasks', 'GET /tasks/:id', 'POST /tasks', 'POST /tasks/:id/pickup', 'POST /tasks/:id/approve', 'POST /tasks/:id/release', 'POST /tasks/:id/recount']),
  ...group('inventory', ['POST /adjust', 'POST /clear', 'POST /dated-stock-count/apply', 'POST /dated-stock-count/preview', 'POST /dated-stock-count/resolve', 'POST /dated-stock-count/resolve/apply-decisions', 'POST /move-row', 'GET /movements', 'GET /movements/:id/balance', 'PATCH /movements/:id/reason', 'POST /movements/:id/revert', 'GET /reasons', 'PUT /reasons', 'GET /reasons/impact', 'POST /reasons/replace', 'GET /rfid/sessions/:id/review', 'POST /rfid/sessions', 'POST /rfid/sessions/:id/apply', 'POST /rfid/sessions/:id/events', 'GET /rfid/status', 'GET /rfid/tags/search', 'POST /rfid/tags', 'GET /tagged-lots', 'POST /tagged-lots/dispose', 'POST /tagged-lots/restore', 'POST /transfer', 'GET /unsorted-losses', 'POST /unsorted-losses']),
  ...group('notes', ['GET', 'POST', 'PUT /:id', 'DELETE /:id', 'PATCH /reorder']),
  ...group('portal', ['GET /account/devices', 'POST /account/devices/sign-out-others', 'POST /auth/telegram/poll', 'POST /auth/telegram/start', 'POST /telegram/webhook']),
  ...group('portal-members', ['GET', 'POST /:id/actions', 'GET /:id/history']),
  ...group('portal-telegram', ['GET', 'POST /connect', 'GET /try', 'POST /try']),
  ...group('portal', ['GET /account/cart', 'PUT /account/cart', 'POST /account/consent/renew', 'GET /account/wishlist', 'PUT /account/wishlist', 'POST /ai/chat', 'GET /ai/status', 'GET /auth/me', 'POST /auth/signin', 'POST /auth/signout', 'POST /auth/signup', 'GET /bootstrap', 'GET /catalog/meta', 'GET /catalog/products', 'GET /catalog/products/search', 'GET /config', 'GET /membership/:membershipNumber', 'GET /promotions', 'POST /submissions', 'GET /submissions/review', 'PATCH /submissions/:id/review', 'GET /submissions/:id/screenshot/:index']),
  ...group('pos', ['PUT /address-presets']),
  ...group('products', ['GET', 'PUT /:id', 'DELETE /:id', 'GET /:id/cost-breakdown', 'POST /:id/cost-review/confirm', 'GET /:id/detail-report', 'GET /:id/supplier-purchases', 'POST /:id/suppliers/backfill', 'GET /auto-merges/:productId', 'POST /bulk-delete-jobs', 'GET /bulk-delete-jobs/:id', 'POST /bulk-delete-jobs/:id/cancel', 'POST /bulk-import', 'POST /bulk-price-adjust', 'POST /data-gaps/marks', 'POST /data-gaps/fill', 'POST /data-gaps/dismiss', 'POST /data-gaps/proposals', 'DELETE /data-gaps/proposals', 'POST /data-gaps/merge-brands', 'GET /duplicate-dismissals', 'POST /lookups/replace', 'GET /lookups/usage', 'POST /merge-duplicates', 'POST /possible-duplicates/dismiss', 'POST /possible-duplicates/merge', 'POST /possible-duplicates/merge-batch', 'GET /possible-duplicates/merge-batch/reviews/:reviewId', 'POST /possible-duplicates/merge-batch/reviews/:reviewId/finalize', 'POST /rename-brand', 'GET /rename-impact', 'POST /resolve/cost-preview', 'GET /stock-ledger', 'GET /stock-ledger/:id/balance', 'POST /unwire-images', 'POST /upload-image', 'POST /wire-images', 'POST /wire-images/preview', 'POST /zero-quantity-delete']),
  ...group('promotions', ['GET', 'POST', 'PUT /:id', 'DELETE /:id', 'PUT /reorder/all', 'GET /rules', 'POST /rules', 'PUT /rules/:id', 'DELETE /rules/:id']),
  ...group('returns', ['GET', 'POST /legacy-convert', 'POST /legacy-convert/preview', 'POST /reason-presets', 'GET /reasons/impact', 'POST /reasons/replace', 'POST /supplier']),
  ...group('review', ['GET', 'GET /:id', 'GET /mine', 'GET /waiting-count', 'POST /:id/approve', 'POST /:id/reject', 'POST /:id/resubmit', 'POST /:id/send-back', 'POST /:id/withdraw']),
  ...group('roles', ['GET', 'POST', 'PUT /:id', 'DELETE /:id', 'GET /defaults']),
  ...group('runtime', ['GET /cron-health']),
  ...group('sales', ['GET', 'GET /stats', 'GET /stats-strip', 'POST /bulk-update']),
  ...group('settings', ['PUT /audit-log-retention', 'POST /payment-methods/backfill', 'POST /payment-methods/replace', 'GET /payment-methods/unregistered']),
  ...group('shifts', ['GET /people']),
  ...group('suppliers', ['POST /attribute-lots', 'GET /:id/purchases', 'GET /:id/rename-impact', 'PUT /:id', 'DELETE /:id', 'POST /bulk-delete-jobs', 'GET /bulk-delete-jobs/:id', 'POST /bulk-delete-jobs/:id/cancel', 'POST /duplicates/dismiss', 'POST /duplicates/undismiss', 'POST /merge']),
  ...group('system', ['GET /audit-logs', 'DELETE /audit-logs/retention', 'GET /bootstrap', 'POST /browse-dir', 'POST /client-error', 'GET /config', 'GET /data-path', 'POST /data-path', 'DELETE /data-path', 'GET /debug/log', 'POST /drive-sync/disconnect', 'POST /drive-sync/forget-credentials', 'POST /drive-sync/jobs', 'GET /drive-sync/oauth/callback', 'POST /drive-sync/oauth/start', 'POST /drive-sync/preferences', 'POST /drive-sync/restore-stage/jobs', 'GET /drive-sync/status', 'POST /factory-reset', 'POST /finalize-migration', 'POST /import-retention/orphans', 'GET /integration-doctor', 'POST /integration-doctor', 'GET /jobs', 'GET /jobs/:id', 'POST /jobs/:id/cancel', 'GET /legacy-deleted-sales', 'GET /legacy-subtotal-repair/preview', 'POST /open-path', 'POST /pick-folder', 'POST /repair-integrity', 'POST /reset-data', 'GET /reset-figures', 'POST /reset-section', 'POST /sale-not-paid-stock-recovery-20260909/apply', 'GET /sale-not-paid-stock-recovery-20260909/preview', 'POST /sales-daily/rebuild', 'POST /scale-migration/prepare', 'POST /scale-migration/run', 'GET /scale-migration/status', 'POST /shared-general-customer-membership-repair/apply', 'GET /shared-general-customer-membership-repair/preview', 'GET /shared-general-customer-repair/preview']),
  ...group('telegram', ['POST /connect-commands', 'GET /status', 'POST /test', 'POST /today-summary', 'POST /webhook']),
  ...group('transfers', ['GET']),
  ...group('units', ['POST', 'PUT /:id', 'PATCH /:id', 'DELETE /:id']),
  ...group('users', ['POST', 'PUT /:id', 'GET /:id/auth-methods', 'DELETE /:id/avatar', 'PUT /:id/avatar', 'GET /:id/profile', 'PUT /:id/profile', 'POST /avatar-upload', 'GET /password-hash-status', 'POST /password-reset-requests/:requestId/dismiss']),
]

export const ROUTE_READ_CLASS: Readonly<Record<string, RouteReadClass>> = Object.freeze(Object.fromEntries([
  ...N_ROUTES.map((key): [string, RouteReadClass] => [key, 'N']),
  ...H_ROUTES.map((key): [string, RouteReadClass] => [key, 'H']),
  ...P_ROUTES.map((key): [string, RouteReadClass] => [key, 'P']),
]))

// A listing that can run over months of rows is N until the request names a range; a missing or longer-than-plan range moves it to H.
const LONG_RANGE_ROUTES = new Set(['GET /api/sales', 'GET /api/sales/stats', 'GET /api/sales/stats-strip', 'GET /api/returns', 'GET /api/inventory/movements', 'GET /api/products/stock-ledger', 'GET /api/products/:id/detail-report'])
// The lists behind the Sales page and the Returns page. Somebody has to find the unpaid sale before it can be paid, and the receipt before it can be returned.
const SALE_LISTS = new Set(['GET /api/sales', 'GET /api/returns'])
const STOCK_SORT_ROUTES = new Set(['GET /api/inventory-checks/products', 'GET /api/inventory-checks/list'])

type Pattern = { key: string; regex: RegExp; params: number }
const patterns = new Map<string, Pattern[]>()
for (const key of Object.keys(ROUTE_READ_CLASS)) {
  const [method, template] = key.split(' ')
  const regex = new RegExp('^' + template.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/:\w+/g, '[^/]+') + '/?$')
  const bucket = `${method} ${template.split('/')[2] || ''}`
  const list = patterns.get(bucket) || []
  list.push({ key, regex, params: (template.match(/:\w+/g) || []).length })
  patterns.set(bucket, list)
}

/** The registered template a request belongs to (fewest parameters wins, as Hono's own order does), or null. */
export function templateOf(method: string, path: string): string | null {
  const verb = String(method || '').toUpperCase()
  let best: Pattern | null = null
  for (const pattern of patterns.get(`${verb} ${path.split('/')[2] || ''}`) || []) {
    if (pattern.regex.test(path) && (!best || pattern.params < best.params)) best = pattern
  }
  return best ? best.key : null
}

const dayNumber = (value: unknown): number | null => {
  const text = String(value ?? '').trim().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null
  const ms = Date.parse(`${text}T00:00:00Z`)
  return Number.isFinite(ms) ? ms / 86_400_000 : null
}

/** Mirrors routes/sales.ts parseSaleIdFilter: the comma list, each part trimmed, kept when Number() is finite. True when at least one id survives. */
export const saleIdFilterKeepsAnId = (raw: unknown): boolean =>
  String(raw ?? '').split(',').map((v) => v.trim()).filter(Boolean).some((v) => Number.isFinite(Number(v)))

const text = (value: unknown): string => String(value ?? '').trim()

/**
 * True when the query names no usable start and end date, or they span more days than the plan's governorLongRangeDays. Only the keys the route itself reads
 * count: every long-range route reads startDate/endDate (never from/to). GET /api/inventory/movements (routes/inventory.ts :1014, :1084-1099) also reads the
 * spellings start_date/end_date, and when createdFrom AND createdTo are both given they win and startDate/endDate are ignored (lib/continuousReadWindow.ts).
 */
export function isLongRange(query: Record<string, string | undefined>, plan: Pick<PlanLimits, 'governorLongRangeDays'>, readsCreatedWindow = false): boolean {
  const createdWindow = readsCreatedWindow && text(query.createdFrom) !== '' && text(query.createdTo) !== ''
  const start = dayNumber(createdWindow ? query.createdFrom : (query.startDate || (readsCreatedWindow ? query.start_date : undefined)))
  const end = dayNumber(createdWindow ? query.createdTo : (query.endDate || (readsCreatedWindow ? query.end_date : undefined)))
  if (start === null || end === null) return true
  return end - start + 1 > plan.governorLongRangeDays
}

/** The class of one request: its template's class, N -> H when it is a long range or the stock-check stock sort, N -> P for what a payment or a return has to read first, N for a template this build does not know. */
export function routeClassOf(method: string, path: string, query: Record<string, string | undefined>, plan: Pick<PlanLimits, 'governorLongRangeDays'>): RouteReadClass {
  const template = templateOf(method, path)
  const base = template ? ROUTE_READ_CLASS[template] : 'N'
  if (base !== 'N' || !template) return base
  // The Sales page re-reads one sale by id after a status change or a payment: that read confirms money already taken, so it is protected, never a long range.
  // Only when the id filter the route itself applies (routes/sales.ts parseSaleIdFilter: the comma list, numbers only) keeps at least one id; `?id=x` lists everything.
  if (template === 'GET /api/sales' && saleIdFilterKeepsAnId(query.id)) return 'P'
  // The return form asks for the earlier returns of the one sale before it can save.
  if (template === 'GET /api/returns' && text(query.saleId)) return 'P'
  if (template === 'GET /api/sales' && text(query.status) === 'awaiting_payment') return 'P'
  if (SALE_LISTS.has(template) && !isLongRange(query, plan)) return 'P'
  if (LONG_RANGE_ROUTES.has(template) && isLongRange(query, plan, template === 'GET /api/inventory/movements')) return 'H'
  if (STOCK_SORT_ROUTES.has(template) && String(query.sortBy ?? '').trim() === 'stock') return 'H'
  return 'N'
}

export type Admission = { serve: true } | { serve: false; code: typeof DAILY_LIMIT_REPORTS_PAUSED | typeof DAILY_LIMIT_SALES_ONLY }

/** What the day's stage says about a request of this class. Amber refuses nothing; red pauses H; black pauses H and N; P is never refused. */
export function admissionOf(routeClass: RouteReadClass, zone: GovernorZone): Admission {
  if (routeClass === 'P') return { serve: true }
  if (zone === 'black') return { serve: false, code: DAILY_LIMIT_SALES_ONLY }
  if (zone === 'red' && routeClass === 'H') return { serve: false, code: DAILY_LIMIT_REPORTS_PAUSED }
  return { serve: true }
}
