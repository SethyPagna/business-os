import { useCallback, useEffect, useRef, useState } from 'react'
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.js'
import ConfirmDialog from '../shared/ConfirmDialog.tsx'
import PaginationControls, { TopPager } from '../shared/PaginationControls.tsx'
import { ProductImg } from './shared/primitives.tsx'
import ProductBrandDoubles from './ProductBrandDoubles.tsx'
import { PRODUCT_DATA_GAP_PAGE_SIZE, fillProductDetails, getProductMissingDetails, type ProductFillField, type ProductMissingDetails, type ProductMissingRow } from '../../api/productWriteTransport.ts'
import { fillChoice, fillChunks, fillCounts, fillItems, fillRows, fillSure, type FillOverride } from '../../utils/productFillDetails.ts'

// Products -> Conflicts -> no brand / no category: each product with the value its name or the shop's other products suggest. The left edge
// says how sure it is (green: the name starts with the brand; blue: learned from other products; none: no suggestion). One button fills
// the ticked rows; only empty fields are written, and History can undo it.

type TranslateFn = (key: string) => string | undefined

const EDGE: Record<'start' | 'learned' | '', string> = {
  start: 'border-l-4 border-l-emerald-500',
  learned: 'border-l-4 border-l-blue-500',
  '': 'border-l-4 border-l-transparent',
}

export function ProductFillRowCard({ row, field, options, override, canFill, onChange, onOpen, t }: {
  row: ProductMissingRow
  field: ProductFillField
  options: string[]
  override?: FillOverride
  canFill: boolean
  onChange: (id: number, next: FillOverride) => void
  onOpen?: (productId: number) => void
  t: TranslateFn
}) {
  const { value, ticked } = fillChoice(row, field, override)
  const sure = fillSure(row, field, value)
  const sureText = sure === 'start' ? t('product_fill_from_name') || 'Name starts with it' : sure === 'learned' ? t('product_fill_learned') || 'From your other products' : ''
  const choose = field === 'brand' ? t('product_fill_choose_brand') || 'Choose brand' : t('product_fill_choose_category') || 'Choose category'
  const name = row.name || `#${row.id}`
  return (
    <div data-product-fill-row={row.id} data-product-fill-sure={sure || 'none'}
      className={`min-w-0 space-y-1.5 rounded-xl border border-gray-200 bg-white px-2 py-2 dark:border-zinc-700 dark:bg-zinc-900 ${EDGE[sure]}`}>
      <div className="flex min-w-0 items-start gap-2">
        {canFill ? (
          <input type="checkbox" className="mt-2 h-4 w-4 shrink-0" checked={ticked && Boolean(value)} disabled={!value} aria-label={name}
            onChange={(event) => onChange(row.id, { value, ticked: event.target.checked })} />
        ) : null}
        <button type="button" onClick={() => onOpen?.(row.id)} disabled={!onOpen} aria-label={`${t('product_preview_open') || 'Open product preview'}: ${name}`}
          className="flex min-w-0 flex-1 items-start gap-2 text-left disabled:cursor-default">
          <ProductImg src={row.image_path || ''} alt="" className="h-8 w-8 flex-shrink-0 rounded-lg object-cover" />
          <span className="min-w-0 flex-1">
            <span className="block whitespace-normal break-words text-sm font-medium leading-relaxed text-gray-900 [overflow-wrap:anywhere] dark:text-white">{name}</span>
            {row.sku ? <span className="block text-[11px] leading-relaxed text-gray-500 dark:text-gray-400">{row.sku}</span> : null}
          </span>
        </button>
      </div>
      <select className="input w-full min-w-0 text-sm" value={value} disabled={!canFill} title={sureText || undefined} aria-label={`${choose}: ${name}`}
        onChange={(event) => onChange(row.id, { value: event.target.value, ticked: Boolean(event.target.value) })}>
        <option value="">{choose}</option>
        {options.map((option) => <option key={option} value={option}>{option}</option>)}
      </select>
      {sureText ? <span className="sr-only">{sureText}</span> : null}
    </div>
  )
}

export default function ProductFillDetailsList({ field, t, notify, canFill, onPreviewProduct, reloadKey, onFilled }: {
  field: ProductFillField
  t: TranslateFn
  notify: (message: string, tone?: string) => void
  canFill: boolean
  onPreviewProduct?: (productId: number) => void
  /** A change bumps it and the list is read again. */
  reloadKey: number
  onFilled: () => void
}) {
  const [data, setData] = useState<ProductMissingDetails | null>(null)
  const [failed, setFailed] = useState(false)
  const [overrides, setOverrides] = useState<ReadonlyMap<number, FillOverride>>(new Map())
  const [page, setPage] = useState(1)
  const [reviewing, setReviewing] = useState(false)
  const [saving, setSaving] = useState(false)
  const request = useRef(0)

  const load = useCallback(async () => {
    const mine = ++request.current
    setFailed(false)
    try {
      const result = await getProductMissingDetails()
      if (mine === request.current) setData(result)
    } catch {
      if (mine === request.current) setFailed(true)
    }
  }, [])

  useEffect(() => { void load(); return () => { request.current++ } }, [load, reloadKey])
  useEffect(() => { setOverrides(new Map()); setPage(1) }, [field])

  const rows = data ? fillRows(data.products, field) : []
  const items = data ? fillItems(data.products, field, overrides) : []
  const lastPage = Math.max(1, Math.ceil(rows.length / PRODUCT_DATA_GAP_PAGE_SIZE))
  const current = Math.min(page, lastPage)
  const options = data ? (field === 'brand' ? data.brands : data.categories) : []

  const fill = async () => {
    setSaving(true)
    let filled = 0
    const skipped: string[] = []
    try {
      for (const chunk of fillChunks(items)) {
        const result = await fillProductDetails(chunk)
        filled += result.filled
        skipped.push(...result.skipped.map((entry) => entry.name))
      }
      notify([
        (t('product_fill_done') || '{count} filled').replace('{count}', String(filled)),
        skipped.length ? (t('product_fill_skipped') || 'Skipped: {names}').replace('{names}', skipped.join(', ')) : '',
      ].filter(Boolean).join(' · '), skipped.length ? 'warning' : undefined)
    } catch {
      notify(t('product_fill_failed') || 'Could not fill these products', 'error')
    } finally {
      setSaving(false)
      setReviewing(false)
      void load()
      onFilled()
    }
  }

  if (failed) {
    return (
      <div role="alert" data-product-data-gap-error className="ui-error flex items-center justify-center gap-2 py-4">
        <span>{t('product_data_gaps_load_failed') || 'Could not load these products'}</span>
        <button type="button" onClick={() => void load()} title={t('retry') || 'Retry'} aria-label={t('retry') || 'Retry'}
          className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-black/5 dark:hover:bg-white/10">
          <RefreshCw aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>
    )
  }
  if (!data) return <div className="py-6 text-center text-sm text-gray-400">{t('loading') || 'Loading...'}</div>
  const doubles = field === 'brand' ? (
    <ProductBrandDoubles groups={data.brand_doubles ?? []} t={t} notify={notify} canMerge={canFill} onMerged={() => { void load(); onFilled() }} />
  ) : null
  if (!rows.length) {
    return (
      <div className="space-y-2">
        {doubles}
        <div className="rounded-xl border border-dashed border-gray-200 px-4 py-6 text-center text-sm text-gray-400 dark:border-zinc-700">
          {field === 'brand' ? t('product_data_gaps_none_no_brand') || 'No products without a brand.' : t('product_data_gaps_none_no_category') || 'No products without a category.'}
        </div>
      </div>
    )
  }
  const pager = (
    <PaginationControls compact editablePageInput={false} page={current} pageSize={PRODUCT_DATA_GAP_PAGE_SIZE} totalItems={rows.length}
      label={field === 'brand' ? t('conflict_type_no_brand') || 'No brand' : t('conflict_type_no_category') || 'No category'} t={t} onPageChange={setPage} />
  )
  return (
    <div data-product-fill={field} className="space-y-2">
      {doubles}
      <div className="flex flex-wrap items-center justify-center gap-2 sm:justify-between">
        <TopPager>{pager}</TopPager>
        {canFill ? (
          <button type="button" data-product-fill-button className="btn-primary ml-auto" disabled={!items.length || saving} onClick={() => setReviewing(true)}>
            {(t('product_fill_button') || 'Fill {count}').replace('{count}', String(items.length))}
          </button>
        ) : null}
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {rows.slice((current - 1) * PRODUCT_DATA_GAP_PAGE_SIZE, current * PRODUCT_DATA_GAP_PAGE_SIZE).map((row) => (
          <ProductFillRowCard key={row.id} row={row} field={field} options={options} override={overrides.get(row.id)} canFill={canFill}
            onChange={(id, next) => setOverrides((before) => new Map(before).set(id, next))} onOpen={onPreviewProduct} t={t} />
        ))}
      </div>
      <div className="flex justify-center">{pager}</div>
      {reviewing ? (
        <ConfirmDialog
          title={field === 'brand' ? t('product_fill_title_brand') || 'Fill brands' : t('product_fill_title_category') || 'Fill categories'}
          items={fillCounts(items, field).map((entry) => ({ label: entry.value, value: entry.count }))}
          note={t('product_fill_note') || 'Only empty fields are filled. History can undo it.'}
          confirmLabel={(t('product_fill_button') || 'Fill {count}').replace('{count}', String(items.length))}
          working={saving}
          onConfirm={() => void fill()}
          onClose={() => { if (!saving) setReviewing(false) }}
          t={t}
        />
      ) : null}
    </div>
  )
}
