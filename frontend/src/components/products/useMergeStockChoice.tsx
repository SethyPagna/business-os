import {captureActorReadScope,assertActorReadScope} from '../../api/actorReadScope.ts'
import { useCallback, useState } from 'react'
import MergeStockChoiceDialog, {
  type MergeIdentityDiff, type MergePricingChange, type MergeStockChoice, type MergeStockImpact,
} from './MergeStockChoiceDialog'
import { getTwinDismissals, mergeCrossesKeepBoth } from '../../utils/productTwinDismissals.ts'
import { getMergePreview, getMergeCostPreview, type MergeCostQuotation, type MergeCostReview, type MergeRemovalWords, mergePossiblySameProducts } from '../../api/productWriteTransport.ts'

type TranslateFn = (key: string) => string | undefined
type Product = { id: number; name?: string | null; barcode?: unknown }

type PendingAsk = {
  keeperName: string
  discardedName: string
  impact: MergeStockImpact
  pricing: MergePricingChange | null
  identity: MergeIdentityDiff | null
  needsChoice: boolean
  keptBoth: boolean
  mayRemoveStock: boolean
  closesMergeUndo: number
  loadCost?: (choice: MergeStockChoice, signal: AbortSignal) => Promise<MergeCostQuotation>
  resolve: (choice: MergeAnswer | null) => void
}
type MergeAnswer = { choice: MergeStockChoice; costReview?: MergeCostReview; removal?: MergeRemovalWords }

const EMPTY_IMPACT = (productId: number): MergeStockImpact => ({
  productId, totalQuantity: 0, lotCount: 0, branches: [],
})

function nameOf(product: Product): string {
  return String(product.name || '').trim() || `#${product.id}`
}

function errorCode(error: unknown): string {
  return String((error as { code?: unknown } | null)?.code || '')
}

// Named for the idiom the rest of the app uses (CatalogPage.replaceVars): a
// pack value is returned verbatim by t(), so every {mark} in it has to be
// substituted at the call site or it reaches the operator with braces intact.
function replaceVars(template: string, values: Record<string, unknown>): string {
  return template.replace(/\{(\w+)\}/g, (_m, key) => String(values[key] ?? ''))
}

// A refusal that is a DECISION, not a failure: the server declines to invent a
// cost out of two figures that cannot both be one product's cost. It reaches
// the caller as an ordinary throw -- every merge surface already reports
// error.message -- so the message has to be the translated one, not the
// server's English. Any other error passes through untouched.
function localizeRefusal(t: TranslateFn, error: unknown): unknown {
  const code = errorCode(error)
  if (code === 'cost_outlier_review') {
    const outlier = (error as { costOutlier?: { min?: number; max?: number } } | null)?.costOutlier
    const template = t('merge_cost_outlier_refused')
      || 'These two costs are too far apart to be one product\u2019s cost ({min} and {max}). Averaging them would store a cost nobody paid, so nothing was merged \u2014 correct whichever figure is wrong, then merge.'
    return new Error(replaceVars(template, { min: outlier?.min ?? '', max: outlier?.max ?? '' }))
  }
  if (code === 'stock_remove_not_allowed') {
    return Object.assign(new Error(t('merge_remove_needs_inventory') || 'Removing the stock needs the Inventory right.'), { code })
  }
  // Both leave every table untouched; the operator's next move is to try again.
  if (code === 'merge_conflict_retry') {
    return Object.assign(new Error(t('resolve_refusal_retry') || 'Stock changed while merging. Nothing was saved. Try again.'), { code })
  }
  if (code === 'merge_case_exceeds_safe_limit') {
    return Object.assign(new Error(t('resolve_refusal_too_large') || 'This product has too many linked records for one safe merge. Nothing was saved.'), { code })
  }
  return error
}

export function useMergeStockChoice(t: TranslateFn) {
  const [pending, setPending] = useState<PendingAsk | null>(null)
  const [working, setWorking] = useState(false)

  const ask = useCallback((request: Omit<PendingAsk, 'resolve'>) => new Promise<MergeAnswer | null>((resolve) => {
    setPending({ ...request, resolve })
  }), [])

  // Merge `other` into `keeper`, asking first whenever the decision is not the
  // operator's to skip. Resolves 'merged' or 'cancelled'; real failures throw so
  // the caller can report them the way it already does.
  const mergeWithChoice = useCallback(async (keeper: Product, other: Product): Promise<'merged' | 'cancelled'> => {
    const actorScope=captureActorReadScope('products')
    const keeperName = nameOf(keeper)
    const discardedName = nameOf(other)

    let impact: MergeStockImpact | null = null
    let pricing: MergePricingChange | null = null
    let identity: MergeIdentityDiff | null = null
    let reviewedDigest = ''
    let needsChoice: boolean | null = null
    // A server from before these two answers neither: removing stays offered and nothing is said.
    let mayRemoveStock = true
    let closesMergeUndo = 0
    try {
      const preview = await getMergePreview(keeper.id, other.id) as {
        reviewedDigest?: string
        stockImpact?: MergeStockImpact
        pricing?: MergePricingChange
        identity?: MergeIdentityDiff
        needsStockChoice?: boolean
        mayRemoveStock?: boolean
        closesMergeUndo?: number
      }
      mayRemoveStock = preview?.mayRemoveStock !== false
      closesMergeUndo = Number(preview?.closesMergeUndo || 0)
      reviewedDigest = String(preview?.reviewedDigest ?? '')
      impact = preview?.stockImpact ?? EMPTY_IMPACT(other.id)
      pricing = preview?.pricing ?? null
      identity = preview?.identity ?? null
      needsChoice = Boolean(preview?.needsStockChoice)
    } catch {
      needsChoice = null
    }

    if (needsChoice !== null) {
      assertActorReadScope(actorScope)
      setWorking(false)
      const answer = await ask({ keeperName, discardedName, impact: impact!, pricing, identity, needsChoice, keptBoth: mergeCrossesKeepBoth(getTwinDismissals(), keeper, other), mayRemoveStock, closesMergeUndo, loadCost: async (stock, signal) => { assertActorReadScope(actorScope); return getMergeCostPreview({ keepId: keeper.id, reviewedDigest, steps: [{ mergeId: other.id, stock }] }, signal) } })
      if (!answer) return 'cancelled'
      setWorking(true)
      try {
        assertActorReadScope(actorScope)
        await mergePossiblySameProducts(keeper.id, other.id, answer.choice, undefined, answer.costReview, answer.removal)
        return 'merged'
      } catch (error) {
        throw localizeRefusal(t, error)
      } finally {
        setWorking(false)
        setPending(null)
      }
    }

    throw new Error(t('merge_cost_preview_unavailable') || 'Cost preview unavailable')
  }, [ask, t])

  const mergeStockChoiceDialog = pending ? (
    <MergeStockChoiceDialog
      t={t}
      keeperName={pending.keeperName}
      discardedName={pending.discardedName}
      impact={pending.impact}
      pricing={pending.pricing}
      identity={pending.identity}
      needsChoice={pending.needsChoice}
      keptBoth={pending.keptBoth}
      mayRemoveStock={pending.mayRemoveStock}
      closesMergeUndo={pending.closesMergeUndo}
      loadCost={pending.loadCost}
      working={working}
      onConfirm={(choice, costReview, removal) => pending.resolve({ choice, costReview, removal })}
      onClose={() => { if (!working) { setPending(null); pending.resolve(null) } }}
    />
  ) : null

  return { mergeWithChoice, mergeStockChoiceDialog }
}
