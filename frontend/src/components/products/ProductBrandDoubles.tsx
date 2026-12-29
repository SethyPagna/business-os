import { useState } from 'react'
import AppSelect from '../shared/AppSelect.tsx'
import ConfirmDialog from '../shared/ConfirmDialog.tsx'
import { mergeBrandSpellings, type ProductBrandDouble, type ProductPromotionName } from '../../api/productWriteTransport.ts'
import { mergeChoice, mergePlan, promoWarning, type MergeOverride } from '../../utils/productFillDetails.ts'

// "Same brand, two spellings": one line per group, merged into the spelling most products use. A tie is not ticked and asks which to keep.

type TranslateFn = (key: string) => string | undefined

export default function ProductBrandDoubles({ groups, t, notify, canMerge, onMerged, promotions = [] }: {
  groups: ProductBrandDouble[]
  promotions?: ProductPromotionName[]
  t: TranslateFn
  notify: (message: string, tone?: string) => void
  canMerge: boolean
  onMerged: () => void
}) {
  const [overrides, setOverrides] = useState<ReadonlyMap<number, MergeOverride>>(new Map())
  const [reviewing, setReviewing] = useState(false)
  const [saving, setSaving] = useState(false)
  if (!groups.length) return null
  const plan = mergePlan(groups, overrides)
  const mergeLabel = (t('product_merge_button') || 'Merge {count}').replace('{count}', String(plan.length))
  const set = (index: number, next: MergeOverride) => setOverrides((before) => new Map(before).set(index, next))
  const promo = promoWarning(promotions, plan.flatMap((step) => step.from.map((from) => ({ field: 'brand' as const, from, to: step.to }))), t)

  const merge = async () => {
    setSaving(true)
    let moved = 0
    try {
      for (const step of plan) moved += (await mergeBrandSpellings(step.from, step.to)).products
      notify((t('product_merge_done') || '{count} products updated').replace('{count}', String(moved)))
    } catch {
      notify(t('product_merge_failed') || 'Could not merge these spellings', 'error')
    } finally {
      setSaving(false)
      setReviewing(false)
      setOverrides(new Map())
      onMerged()
    }
  }

  return (
    <div data-product-brand-doubles className="space-y-1.5 rounded-xl border border-gray-200 px-3 py-2 dark:border-zinc-700">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white">{t('product_merge_heading') || 'Same brand, two spellings'}</h3>
        {canMerge ? (
          <button type="button" data-product-merge-button className="btn-primary ml-auto" disabled={!plan.length || saving} onClick={() => setReviewing(true)}>{mergeLabel}</button>
        ) : null}
      </div>
      <ul className="grid grid-cols-1 gap-x-4 gap-y-1 lg:grid-cols-2">
        {groups.map((group, index) => {
          const { target, ticked } = mergeChoice(group, overrides.get(index))
          const text = group.spellings.filter((spelling) => spelling.value !== target).map((spelling) => `${spelling.value} ${spelling.count}`).join(', ')
          const kept = group.spellings.find((spelling) => spelling.value === target)
          return (
            <li key={group.spellings.map((spelling) => spelling.value).join('|')} data-product-brand-double className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
              {canMerge ? (
                <input type="checkbox" className="h-4 w-4 shrink-0" checked={ticked && Boolean(target)} disabled={!target} aria-label={text}
                  onChange={(event) => set(index, { target, ticked: event.target.checked })} />
              ) : null}
              <span className="min-w-0 break-words [overflow-wrap:anywhere]">{text} → {kept ? `${kept.value} ${kept.count}` : null}</span>
              {!group.target && canMerge ? (
                <AppSelect className="min-w-0 max-w-full" value={target} ariaLabel={`${t('product_merge_keep') || 'Keep which spelling'}: ${text}`}
                  onChange={(value) => set(index, { target: value, ticked: Boolean(value) })}
                  options={[{ value: '', label: t('product_merge_keep') || 'Keep which spelling' }, ...group.spellings.map((spelling) => ({ value: spelling.value, label: spelling.value }))]} />
              ) : null}
            </li>
          )
        })}
      </ul>
      {reviewing ? (
        <ConfirmDialog
          title={t('product_merge_title') || 'Merge spellings'}
          items={plan.map((step) => ({ label: `${step.from.join(', ')} → ${step.to}`, value: step.moved }))}
          note={t('product_merge_note') || 'History can undo it.'}
          confirmLabel={mergeLabel}
          working={saving}
          onConfirm={() => void merge()}
          onClose={() => { if (!saving) setReviewing(false) }}
          t={t}
        >
          {promo ? <p data-product-merge-promo className="font-medium text-amber-700 dark:text-amber-400">{promo}</p> : null}
        </ConfirmDialog>
      ) : null}
    </div>
  )
}
