// Registers the hook lib/reviewGate.ts, lib/discountApproval.ts and the review, products and count routes look up. The alerts
// themselves (lib/reviewAlert.ts, with the Telegram code) are loaded with the first event. Called once, from index.ts.
import type { ReviewAlertHook } from './reviewAlert'
import { deferRequestWork } from './requestDefer'

export function installReviewAlerts(): void {
  const hook: ReviewAlertHook = {
    announce: (env, event) => deferRequestWork(async () => (await import('./reviewAlert')).announceReviewEvent(env, event)),
    nameBeforeChange: async (env, row) => (await import('./reviewAlert')).reviewNameBeforeChange(env, row),
  }
  ;(globalThis as unknown as Record<symbol, ReviewAlertHook>)[Symbol.for('business-os.review-alert.v1')] = hook
}
