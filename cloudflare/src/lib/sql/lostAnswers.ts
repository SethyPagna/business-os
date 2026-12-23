// Turso only. A route that re-reads after a lost answer and finds nothing cannot say the write failed: it may still arrive.
// So a refused or failed answer to a request that lost one is replaced by "outcome unknown", at every route.

import { AsyncLocalStorage } from 'node:async_hooks'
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

/** Runs a request; the answer to send instead of its own, or null to keep it. */
export async function unknownOutcomeAnswer(method: string, requestId: string, run: () => Promise<void>, answer: () => Response, requestBody: () => Promise<unknown>): Promise<Response | null> {
  const request = { lost: false, id: requestId }
  await scope.run(request, run)
  const response = answer()
  if (!request.lost || response.status < 400 || method === 'GET' || method === 'HEAD') return null
  const said = await response.clone().json().then((body) => (body as { code?: unknown } | null)?.code, () => undefined)
  if (SAYS_UNKNOWN.test(String(said))) return null
  const sent = (await requestBody().catch(() => null)) as { client_request_id?: unknown } | null
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.set('content-type', 'application/json')
  // Only a request that carries its own id can be sent again without saving twice.
  return new Response(JSON.stringify({ success: false, ...UNKNOWN_OUTCOME_BODY, outcome: 'unknown', ...(sent?.client_request_id ? { action: 'retry_same_request' } : {}) }), { status: 503, headers })
}
