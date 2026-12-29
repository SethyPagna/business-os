import { useState } from 'react'
import Check from 'lucide-react/dist/esm/icons/check.js'
import PaginationControls, { TopPager } from '../shared/PaginationControls.tsx'
import ScanSearchButton from '../shared/ScanSearchButton.tsx'
import SuggestionTextInput from '../shared/SuggestionTextInput.tsx'
import type { ProductFillField, ProductMissingDetails, ProductMissingRow } from '../../api/productWriteTransport.ts'
import {
  PRODUCT_FILL_PAGE_SIZE, blurredValue, boxValue, fieldCounts, missingItems, missingRows, proposalOf, proposalSure, rowTicked, shownFields, typedValue,
  type FillOptions, type RowEdit,
} from '../../utils/productFillDetails.ts'
import type { useFillStep } from './ProductFillStep.tsx'

// Products -> Conflicts -> missing details: one line per product with only the boxes it lacks, a proposed value already in the box and
// tinted (blue: sure; amber: not sure). One button saves the ticked lines; only empty fields are written.

type TranslateFn = (key: string) => string | undefined

export const FIELD_LABELS: Record<ProductFillField, [string, string]> = {
  brand: ['brand', 'Brand'], category: ['category', 'Category'], unit: ['unit', 'Unit'], barcode: ['barcode', 'Barcode'],
}
const COUNT_LABELS: Record<ProductFillField, [string, string]> = {
  brand: ['product_fill_count_brands', 'Brands'], category: ['categories', 'Categories'], unit: ['units', 'Units'], barcode: ['product_fill_count_barcodes', 'Barcodes'],
}
const TINT = { sure: '[&_input]:!bg-blue-50 dark:[&_input]:!bg-blue-950/40', unsure: '[&_input]:!bg-amber-50 dark:[&_input]:!bg-amber-950/40' }

export function ProductFillRow({ row, fields, options, edit, canFill, canBarcode, onEdit, onDismiss, onOpen, t }: {
  row: ProductMissingRow
  fields: ProductFillField[]
  options: FillOptions
  edit?: RowEdit
  canFill: boolean
  canBarcode: boolean
  /** The next edit is built from the newest one: a box can report after the line was drawn. */
  onEdit: (id: number, change: (previous: RowEdit) => RowEdit) => void
  onDismiss?: (row: ProductMissingRow) => void
  onOpen?: (productId: number) => void
  t: TranslateFn
}) {
  const name = row.name || `#${row.id}`
  const set = (field: ProductFillField, value: string) => onEdit(row.id, (previous) => ({ ...previous, ticked: undefined, values: { ...previous.values, [field]: value } }))
  return (
    <div data-product-fill-row={row.id} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-gray-200 py-1.5 dark:border-zinc-700">
      {canFill ? (
        <input type="checkbox" className="h-4 w-4 shrink-0" checked={rowTicked(row, fields, edit)} aria-label={name}
          onChange={(event) => { const ticked = event.target.checked; onEdit(row.id, (previous) => ({ ...previous, ticked })) }} />
      ) : null}
      <button type="button" onClick={() => onOpen?.(row.id)} disabled={!onOpen} aria-label={`${t('product_preview_open') || 'Open product preview'}: ${name}`}
        className="min-w-0 flex-1 basis-[70%] text-left text-sm font-medium text-gray-900 [overflow-wrap:anywhere] disabled:cursor-default sm:basis-48 dark:text-white">
        {name}
      </button>
      {canFill ? fields.map((field) => {
        const value = boxValue(row, field, edit)
        const proposal = proposalOf(row, field)
        const label = t(FIELD_LABELS[field][0]) || FIELD_LABELS[field][1]
        const ariaLabel = `${label}: ${name}`
        const tint = proposal && value === proposal.value ? TINT[proposalSure(row, field) ? 'sure' : 'unsure'] : ''
        if (field === 'barcode') {
          if (!canBarcode) return null
          return (
            <span key={field} data-product-fill-box={field} className="flex min-w-0 flex-1 basis-[60%] items-center gap-1 sm:w-56 sm:flex-none sm:basis-auto">
              <input type="text" inputMode="numeric" className="input !h-9 min-w-0 flex-1" value={value} placeholder={label} aria-label={ariaLabel}
                onChange={(event) => set(field, event.target.value)} />
              <ScanSearchButton onDetected={(code) => set(field, code)} t={(key) => t(key) || key} className="!h-9 !w-9" />
            </span>
          )
        }
        return (
          <span key={field} data-product-fill-box={field} data-proposed={tint ? (proposalSure(row, field) ? 'sure' : 'unsure') : undefined}
            className={`flex min-w-0 flex-1 basis-[40%] items-center gap-1 sm:w-48 sm:flex-none sm:basis-auto ${tint}`}>
            <SuggestionTextInput id={`product-fill-${field}-${row.id}`} className="w-full min-w-0" value={value} placeholder={label} ariaLabel={ariaLabel}
              options={proposal && !options[field].includes(proposal.value) ? [proposal.value, ...options[field]] : [...options[field]]}
              onChange={(text) => set(field, typedValue(options[field], text))} onBlurCapture={() => onEdit(row.id, (previous) => {
                const typed = previous.values?.[field]
                return typed === undefined ? previous : { ...previous, values: { ...previous.values, [field]: blurredValue(options[field], typed) } }
              })} />
            {proposal?.is_new && value === proposal.value ? <span className="shrink-0 text-xs text-gray-500">{t('product_fill_new') || 'new'}</span> : null}
          </span>
        )
      }) : <span className="text-xs text-gray-500 dark:text-gray-400">{fields.map((field) => t(FIELD_LABELS[field][0]) || FIELD_LABELS[field][1]).join(' · ')}</span>}
      {onDismiss ? (
        <button type="button" data-product-fill-dismiss onClick={() => onDismiss(row)} title={t('product_fill_keep') || 'Right as it is'}
          aria-label={`${t('product_fill_keep') || 'Right as it is'}: ${name}`} className="ml-auto flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-gray-200 text-gray-500 dark:border-zinc-700">
          <Check aria-hidden="true" className="h-4 w-4" />
        </button>
      ) : null}
    </div>
  )
}

export default function ProductFillDetailsList({ data, chosen, step, t, canFill, canBarcode, dismissable, onDismiss, onPreviewProduct }: {
  data: ProductMissingDetails
  chosen: ReadonlySet<ProductFillField>
  step: ReturnType<typeof useFillStep>
  t: TranslateFn
  canFill: boolean
  canBarcode: boolean
  /** The fields of a line this account may call right as they are. */
  dismissable: (fields: ProductFillField[]) => ProductFillField[]
  onDismiss: (row: ProductMissingRow, fields: ProductFillField[]) => void
  onPreviewProduct?: (productId: number) => void
}) {
  const [edits, setEdits] = useState<ReadonlyMap<number, RowEdit>>(new Map())
  const [page, setPage] = useState(1)

  const options: FillOptions = { brand: data.brands, category: data.categories, unit: data.units }
  const rows = missingRows(data.products, chosen)
  const items = canFill ? missingItems(data.products, chosen, edits, options).filter((item) => canBarcode || item.barcode === undefined) : []
  const lastPage = Math.max(1, Math.ceil(rows.length / PRODUCT_FILL_PAGE_SIZE))
  const current = Math.min(page, lastPage)
  const edit = (id: number, change: (previous: RowEdit) => RowEdit) => setEdits((before) => new Map(before).set(id, change(before.get(id) ?? {})))

  const count = (text: string) => text.replace('{count}', String(items.length))
  const ask = () => step.ask({
    title: count(t('product_fill_confirm_title') || 'Fill {count} products'),
    rows: fieldCounts(items).map(({ field, count: total }) => ({ label: t(COUNT_LABELS[field][0]) || COUNT_LABELS[field][1], value: total })),
    note: t('product_fill_note') || 'Only empty fields are filled. History can undo it.',
    items,
  })

  if (!rows.length) {
    return (
      <div className="rounded-xl border border-dashed border-gray-200 px-4 py-6 text-center text-sm text-gray-400 dark:border-zinc-700">
        {t('product_data_gaps_none_missing') || 'No products with missing details.'}
      </div>
    )
  }
  const pager = (
    <PaginationControls compact editablePageInput={false} page={current} pageSize={PRODUCT_FILL_PAGE_SIZE} totalItems={rows.length}
      label={t('product_fill_heading') || 'Missing details'} t={t} onPageChange={setPage} />
  )
  return (
    <div data-product-fill className="space-y-2">
      <div className="flex flex-wrap items-center justify-center gap-2 sm:justify-between">
        <TopPager>{pager}</TopPager>
        {canFill ? (
          <button type="button" data-product-fill-button className="btn-primary ml-auto" disabled={!items.length || step.working} onClick={ask}>
            {(t('product_fill_save') || 'Save {count}').replace('{count}', String(items.length))}
          </button>
        ) : null}
      </div>
      <div>
        {rows.slice((current - 1) * PRODUCT_FILL_PAGE_SIZE, current * PRODUCT_FILL_PAGE_SIZE).map((row) => {
          const fields = shownFields(row, chosen)
          const keep = dismissable(fields)
          return (
            <ProductFillRow key={row.id} row={row} fields={fields} options={options} edit={edits.get(row.id)} canFill={canFill} canBarcode={canBarcode}
              onEdit={edit} onDismiss={keep.length ? () => onDismiss(row, keep) : undefined} onOpen={onPreviewProduct} t={t} />
          )
        })}
      </div>
      <div className="flex justify-center">{pager}</div>
    </div>
  )
}
