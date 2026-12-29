import { useState } from 'react'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import ChevronRight from 'lucide-react/dist/esm/icons/chevron-right.js'
import PaginationControls, { TopPager } from '../shared/PaginationControls.tsx'
import SuggestionTextInput from '../shared/SuggestionTextInput.tsx'
import type { ProductMissingDetails, ProductNameChange } from '../../api/productWriteTransport.ts'
import {
  PRODUCT_FILL_PAGE_SIZE, blurredValue, nameGroups, nameItems, nameTarget, namesLeave, nameTicked, targetCounts, typedValue, type NameEdits, type NameGroup,
} from '../../utils/productFillDetails.ts'
import type { useFillStep } from './ProductFillStep.tsx'

// Products -> Conflicts -> category names: a whole old name that moves is one line (open it to see its products); products sorted one
// by one stand under their new name, unsure ones first and not ticked. Save renames only the category, and only while it is still the old one.

type TranslateFn = (key: string) => string | undefined

export default function ProductCategoryNames({ data, step, t, canFill, onPreviewProduct }: {
  data: ProductMissingDetails
  step: ReturnType<typeof useFillStep>
  t: TranslateFn
  canFill: boolean
  onPreviewProduct?: (productId: number) => void
}) {
  const [ticks, setTicks] = useState<ReadonlyMap<number, boolean>>(new Map())
  const [targets, setTargets] = useState<ReadonlyMap<number, string>>(new Map())
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const [page, setPage] = useState(1)
  const edits: NameEdits = { ticks, targets }
  const options = [...new Set([...data.categories, ...data.names.map((change) => change.to)])].sort((a, b) => a.localeCompare(b))
  const groups = nameGroups(data.names, data.name_counts)
  const items = canFill ? nameItems(data.names, edits, options) : []
  const lastPage = Math.max(1, Math.ceil(groups.length / PRODUCT_FILL_PAGE_SIZE))
  const current = Math.min(page, lastPage)

  const tick = (changes: ProductNameChange[], value: boolean) => setTicks((before) => { const next = new Map(before); for (const change of changes) next.set(change.id, value); return next })
  const retarget = (changes: ProductNameChange[], value: string) => setTargets((before) => { const next = new Map(before); for (const change of changes) next.set(change.id, value); return next })
  const toggle = (key: string) => setOpen((before) => { const next = new Set(before); if (!next.delete(key)) next.add(key); return next })

  const picker = (id: string, changes: ProductNameChange[], label: string) => {
    const value = nameTarget(changes[0], edits)
    return (
      <SuggestionTextInput id={id} className="w-full min-w-0" value={value} options={options} disabled={!canFill} ariaLabel={label}
        placeholder={t('category') || 'Category'} onChange={(text) => retarget(changes, typedValue(options, text))}
        onBlurCapture={() => retarget(changes, blurredValue(options, value))} />
    )
  }

  const count = (text: string) => text.replace('{count}', String(items.length))
  const ask = () => step.ask({
    title: count(t('product_names_confirm_title') || 'Change the category of {count} products'),
    rows: targetCounts(items).map((entry) => ({ label: entry.value, value: entry.count })),
    note: [t('product_names_note') || 'Only products that still have the old name change. History can undo it.',
      ...(namesLeave(items, data.name_counts, data.held_names) ? [t('product_names_leave') || 'The old names leave the category list.'] : [])].join(' '),
    items,
  })

  if (!groups.length) {
    return (
      <div className="rounded-xl border border-dashed border-gray-200 px-4 py-6 text-center text-sm text-gray-400 dark:border-zinc-700">
        {t('product_names_none') || 'No category names to change.'}
      </div>
    )
  }
  const pager = (
    <PaginationControls compact editablePageInput={false} page={current} pageSize={PRODUCT_FILL_PAGE_SIZE} totalItems={groups.length}
      label={t('product_names_chip') || 'Category names'} t={t} onPageChange={setPage} />
  )
  const groupView = (group: NameGroup) => {
    const chosen = group.changes.filter((change) => nameTicked(change, edits)).length
    const expanded = open.has(group.key)
    const heading = group.from ?? nameTarget(group.changes[0], edits)
    return (
      <div key={group.key} data-product-name-group={group.from ? 'whole' : 'sorted'} className="border-b border-gray-200 py-1.5 dark:border-zinc-700">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {canFill ? (
            <input type="checkbox" className="h-4 w-4 shrink-0" checked={chosen === group.changes.length} aria-label={heading}
              ref={(node) => { if (node) node.indeterminate = chosen > 0 && chosen < group.changes.length }}
              onChange={(event) => tick(group.changes, event.target.checked)} />
          ) : null}
          <button type="button" aria-expanded={expanded} onClick={() => toggle(group.key)} className="flex min-w-0 flex-1 basis-[70%] items-center gap-1 text-left text-sm font-medium text-gray-900 sm:basis-auto sm:flex-none dark:text-white">
            {expanded ? <ChevronDown aria-hidden="true" className="h-4 w-4 shrink-0" /> : <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0" />}
            <span className="min-w-0 [overflow-wrap:anywhere]">{group.from ?? group.to}</span>
            <span className="shrink-0 text-gray-500 dark:text-gray-400">({group.changes.length})</span>
          </button>
          {group.from ? (
            <span className="flex min-w-0 flex-1 basis-full items-center gap-1 sm:max-w-xs sm:basis-48">
              <span aria-hidden="true">→</span>{picker(`product-name-${group.key}`, group.changes, `${t('category') || 'Category'}: ${group.from}`)}
            </span>
          ) : null}
        </div>
        {expanded ? (
          <div className="mt-1 space-y-1 pl-6">
            {group.changes.map((change) => (
              <div key={change.id} data-product-name-row={change.id} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                {canFill ? <input type="checkbox" className="h-4 w-4 shrink-0" checked={nameTicked(change, edits)} aria-label={change.name} onChange={(event) => tick([change], event.target.checked)} /> : null}
                <button type="button" onClick={() => onPreviewProduct?.(change.id)} disabled={!onPreviewProduct}
                  className="min-w-0 flex-1 basis-[70%] text-left text-sm [overflow-wrap:anywhere] disabled:cursor-default sm:basis-48">
                  {change.name}
                  {!change.sure ? <span className="block text-xs text-amber-700 dark:text-amber-400">{t('product_fill_unsure') || 'Not sure'}{change.note ? ` · ${change.note}` : ''}</span> : null}
                </button>
                {!group.from ? (
                  <span className="flex min-w-0 basis-full items-center gap-1 sm:w-64 sm:basis-auto">
                    <span className="shrink-0 text-xs text-gray-500 [overflow-wrap:anywhere] dark:text-gray-400">{change.from} →</span>
                    {picker(`product-name-row-${change.id}`, [change], `${t('category') || 'Category'}: ${change.name}`)}
                  </span>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div data-product-names className="space-y-2">
      <div className="flex flex-wrap items-center justify-center gap-2 sm:justify-between">
        <TopPager>{pager}</TopPager>
        {canFill ? (
          <button type="button" data-product-names-button className="btn-primary ml-auto" disabled={!items.length || step.working} onClick={ask}>
            {(t('product_fill_save') || 'Save {count}').replace('{count}', String(items.length))}
          </button>
        ) : null}
      </div>
      <div>{groups.slice((current - 1) * PRODUCT_FILL_PAGE_SIZE, current * PRODUCT_FILL_PAGE_SIZE).map(groupView)}</div>
      <div className="flex justify-center">{pager}</div>
    </div>
  )
}
