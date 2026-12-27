// Turso only. A route that re-reads after a lost answer and finds nothing cannot say the write failed: it may still arrive.
// So a refused or failed answer to a request that lost one is replaced by "outcome unknown", at every route.

import { AsyncLocalStorage } from 'node:async_hooks'
import { withReadTrips } from './coalesce'
import { UNKNOWN_OUTCOME_BODY } from './databaseText'

const scope = new AsyncLocalStorage<{ lost: boolean; id: string }>()

// The facade calls this through a global hook, so it keeps its short import list for the tests that load it alone.
// It answers the request's id for the facade's log line.
;(globalThis as unknown as Record<symbol, (code: string) => string | undefined>)[Symbol.for('business-os.lost-answer.v1')] = (code) => {
  const request = scope.getStore()
  if (request && code === 'outcome_unknown') request.lost = true
  return request?.id
}

const SAYS_UNKNOWN = /outcome_unknown|unknown_outcome/

// The writes that recognise their own client_request_id inside the write itself (a unique key, or a guard in the same batch or a
// revision check), so a first attempt that arrives late cannot save twice. Anything not listed is told to check the record.
const RECOGNISES_ITS_ID = new RegExp(`^(?:${[
  'POST /api/sales',
  'POST /api/sales/bulk-(?:status|update)',
  'PATCH /api/sales/\\d+/(?:status|customer)',
  'POST /api/sales/\\d+/(?:items|amendments)',
  'POST /api/returns(?:/bulk|/supplier)?',
  'PATCH /api/returns/\\d+',
  'POST /api/fees',
  'POST /api/branches/transfer(?:-bulk)?',
  'POST /api/inventory/(?:adjust|move-row|transfer|sessions|tagged-lots/(?:dispose|restore))',
  // Not POST /api/products: its request id is optional without starting stock, so a repeat is not always recognised.
  'POST /api/products/variant',
  'POST /api/batches',
  'PATCH /api/batches/\\d+/branches/\\d+',
  'POST /api/customers/\\d+/points',
  'POST /api/products/\\d+/cost-review/confirm',
  'POST /api/promotions(?:/rules)?',
  '(?:PUT|DELETE) /api/promotions/(?:rules/)?\\d+',
  'PUT /api/promotions/reorder/all',
  'POST /api/shifts/close',
  'POST /api/shifts/\\d+/(?:close|cancel|reopen)',
].join('|')})$`)

/** Runs a request; the answer to send instead of its own, or null to keep it. */
export async function unknownOutcomeAnswer(method: string, path: string, requestId: string, run: () => Promise<void>, answer: () => Response, requestBody: () => Promise<unknown>): Promise<Response | null> {
  const request = { lost: false, id: requestId }
  // The request's reads also share trips from here (coalesce.ts).
  await withReadTrips(() => scope.run(request, run))
  const response = answer()
  if (!request.lost || response.status < 400 || method === 'GET' || method === 'HEAD') return null
  const own = (await response.clone().json().catch(() => null)) as { code?: unknown; action?: unknown } | null
  const recognised = RECOGNISES_ITS_ID.test(`${method} ${path}`)
  // The route's own "unknown" answer stands, unless it offers a retry the server could not recognise.
  if (SAYS_UNKNOWN.test(String(own?.code)) && (recognised || own?.action !== 'retry_same_request')) return null
  const sent = (await requestBody().catch(() => null)) as { client_request_id?: unknown } | null
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.set('content-type', 'application/json')
  return new Response(JSON.stringify({ success: false, ...UNKNOWN_OUTCOME_BODY, outcome: 'unknown', ...(recognised && sent?.client_request_id ? { action: 'retry_same_request' } : {}) }), { status: 503, headers })
}
