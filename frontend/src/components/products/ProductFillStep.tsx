import { useState, type ReactNode } from 'react'
import Undo2 from 'lucide-react/dist/esm/icons/undo-2.js'
import ConfirmDialog, { type ConfirmReviewItem } from '../shared/ConfirmDialog.tsx'
import { fillProductDetails, type ProductFillItem, type ProductPromotionName } from '../../api/productWriteTransport.ts'
import { undoActionHistory } from '../../api/actionHistoryTransport.ts'
import { carriedUndo, itemMoves, keptSentence, promoWarning, saveInChunks, undoRecords, type FillDone } from '../../utils/productFillDetails.ts'

// One press of Save on the missing details and category names: one confirmation, batches with a visible count, then Undo for the
// whole step. A cut leaves whole batches saved and says how many; Save again goes on with what is left.

type TranslateFn = (key: string) => string | undefined
type Ask = { title: string; rows: ConfirmReviewItem[]; items: ProductFillItem[]; note?: string }
type Done = FillDone & { text: string }

export function useFillStep({ t, notify, reload, busy, promotions = [] }: {
  t: TranslateFn
  promotions?: ProductPromotionName[]
  notify: (message: string, tone?: string) => void
  reload: () => void
  /** Set while batches are sent, so the page does not read the whole list again after each one. */
  busy: { current: boolean }
}): { ask: (request: Ask) => void; finished: (done: Done) => void; working: boolean; view: ReactNode } {
  const [asking, setAsking] = useState<Ask | null>(null)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [done, setDone] = useState<Done | null>(null)
  const [undoing, setUndoing] = useState(false)

  const run = async () => {
    if (!asking) return
    const { items } = asking
    setAsking(null)
    const before = done
    setDone(null)
    setProgress({ done: 0, total: items.length })
    busy.current = true
    const result = await saveInChunks(items, fillProductDetails, (count) => setProgress({ done: count, total: items.length }))
    busy.current = false
    setProgress(null)
    const skipped = result.skipped.length ? (t('product_fill_skipped') || 'Skipped: {names}').replace('{names}', result.skipped.slice(0, 5).join(', ') + (result.skipped.length > 5 ? ' …' : '')) : ''
    const saved = (t('product_fill_saved') || '{count} saved').replace('{count}', String(result.saved))
    if (result.error) notify((t('product_fill_stopped') || '{count} saved. Press Save again to go on. See History.').replace('{count}', String(result.saved)), 'error')
    else notify([saved, skipped].filter(Boolean).join(' · '), skipped ? 'warning' : undefined)
    const covered = carriedUndo(before, result)
    if (covered) setDone({ ...covered, text: (t('product_fill_saved') || '{count} saved').replace('{count}', String(covered.saved)) })
    reload()
  }

  const undo = async () => {
    if (!done) return
    setUndoing(true)
    busy.current = true
    try {
      const kept = await undoRecords(done.historyIds, undoActionHistory, (left) => setDone(left.length ? { ...done, historyIds: left } : null))
      if (kept.length) notify(keptSentence(kept, t), 'warning')
      else notify(t('product_fill_undone') || 'Undone')
    } catch (error) {
      notify((error as Error)?.message || t('product_fill_undo_failed') || 'Could not undo', 'error')
    } finally {
      busy.current = false
      setUndoing(false)
      reload()
    }
  }

  const promo = asking ? promoWarning(promotions, itemMoves(asking.items), t) : ''
  const view = (
    <>
      {progress ? (
        <div role="status" data-product-fill-progress className="space-y-1 rounded-lg border border-gray-200 px-2 py-1.5 text-sm dark:border-zinc-700">
          <span>{(t('product_fill_progress') || '{done} of {total}').replace('{done}', String(progress.done)).replace('{total}', String(progress.total))}</span>
          <progress className="h-1.5 w-full" value={progress.done} max={progress.total} />
        </div>
      ) : null}
      {done ? (
        <div data-product-fill-done className="flex items-center justify-between gap-2 rounded-lg border border-gray-200 px-2 py-1 text-sm dark:border-zinc-700">
          <span className="min-w-0 break-words">{done.text}</span>
          <button type="button" data-product-fill-undo className="btn-secondary inline-flex shrink-0 items-center gap-1" disabled={undoing} onClick={() => void undo()}>
            <Undo2 aria-hidden="true" className="h-4 w-4" />{t('undo') || 'Undo'}
          </button>
        </div>
      ) : null}
      {asking ? (
        <ConfirmDialog title={asking.title} items={asking.rows} note={asking.note} confirmLabel={t('confirm') || 'Confirm'}
          onConfirm={() => void run()} onClose={() => setAsking(null)} t={t}>
          {promo ? <p data-product-fill-promo className="font-medium text-amber-700 dark:text-amber-400">{promo}</p> : null}
        </ConfirmDialog>
      ) : null}
    </>
  )
  return { ask: setAsking, finished: setDone, working: Boolean(progress), view }
}
