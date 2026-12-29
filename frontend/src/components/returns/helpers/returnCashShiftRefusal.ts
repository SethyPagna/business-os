import type { PendingReturnCreateV1, ReturnCreateRecovery } from '../../../api/returnsTransport.ts'

export type AttemptedReturnRequest = { pending: PendingReturnCreateV1; recovery: ReturnCreateRecovery | undefined }

/** What a refused return is called on this page. A price refused at the save comes under a code that older pages let go of, with its own name in `params`. */
export function returnRefusalCode(error: unknown): string {
  const { code, params } = (error && typeof error === 'object' ? error : {}) as { code?: unknown; params?: { refusal?: unknown } | null }
  return String(params?.refusal || code || '')
}

/**
 * A return or exchange the Worker refused with 409 shift_required_for_cash (owner R40: cash needs an open shift) or for the price of a replacement.
 * The Worker answers after its receipt lookup and before any write, so the saved request never committed and is released: the cashier can switch the
 * tender, have a shift opened or change the price. Anything else (a lost network, a timeout, another refusal) keeps the saved request, because an earlier attempt may have committed.
 * Returns true only when the request was cleared.
 */
export async function releaseRefusedReturnRequest(
  error: unknown,
  attempted: AttemptedReturnRequest | null,
  clear: (pending: PendingReturnCreateV1, recovery: ReturnCreateRecovery | undefined) => Promise<void>,
): Promise<boolean> {
  if (!['shift_required_for_cash', 'return_replacement_price_forbidden'].includes(returnRefusalCode(error)) || !attempted) return false
  try {
    await clear(attempted.pending, attempted.recovery)
    return true
  } catch {
    return false
  }
}
