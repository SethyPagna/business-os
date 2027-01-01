import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.js'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import PortalMenu from '../shared/PortalMenu.tsx'
import { useApp, useSync } from '../../AppContext'
import { ConflictIcon, CONFLICT_ICON_CLASS } from '../shared/ConflictIcon.ts'
import ConfirmDialog from '../shared/ConfirmDialog.tsx'
import PaginationControls, { TopPager } from '../shared/PaginationControls.tsx'
import ChipRail, { RailChip } from '../shared/kit/ChipRail.tsx'
import { canEditAcquisitionCosts, canViewAcquisitionCosts } from '../../utils/acquisitionCostAccess.ts'
import { isAdminControlUser, type PermissionUser } from '../../utils/permissions.ts'
import { noteQueuedForReview } from '../../utils/pendingReviewTargets.ts'
import { createDataGapsPager, dataGapRefusalText, dataGapsPagerTotal, type DataGapsState } from '../../utils/productDataGapsPager.ts'
import { ProductDataGapRowCard } from './ProductDataGapRowCard.tsx'
import {
  PRODUCT_DATA_GAP_PAGE_SIZE,
  getProductDataGapCounts,
  getProductDataGaps,
  getProductMissingDetails,
  dismissMissingDetails,
  loadProductProposals,
  removeProductProposals,
  setProductConflictMark,
  type ProductDataGapRow,
  type ProductFillField,
  type ProductMissingDetails,
  type ProductMissingRow,
} from '../../api/productWriteTransport.ts'
import { PRODUCT_FILL_FIELDS } from '../../utils/productFillDetails.ts'
import ProductFillDetailsList, { FIELD_LABELS } from './ProductFillDetailsList.tsx'
import ProductCategoryNames from './ProductCategoryNames.tsx'
import ProductBrandDoubles from './ProductBrandDoubles.tsx'
import NoSupplierDatesList from './NoSupplierDatesList.tsx'
import { canViewSupplier } from '../../utils/supplierAccess.ts'
import { useFillStep } from './ProductFillStep.tsx'

// Products -> Conflicts, second block: the gaps no merge can settle, only an edit or a decision (owner, 14-15 Oct 2026, A277).
//   Unknown cost   every unknown-cost item: a catalog cost never recorded, received dates with units and no cost, held damaged lots
//                  with no cost, and an old $0 nobody has proven (a $0 on a newer product is a recorded $0 and is not listed).
//                  "Confirm $0" proves a real $0 and rewrites nothing.
//   No brand, No category, No unit, No barcode (only zeros is none)  one line per product with only the boxes it lacks.
//   Category names  a category's new name.
//   Brand names     brands written two ways, merged into one.
//   No supplier     received dates of any product that name none (lib/noSupplierDates.ts on the Worker).
// The flag is per product row (a name group's child row): the row carries its own cost and barcode and is what gets edited. A tap opens
// the same product preview a Products row opens, which has Edit; every decision is audited and undoable from History.

type TranslateFn = (key: string) => string | undefined

const MISSING_CHIPS: Record<ProductFillField, [string, string]> = {
  brand: ['conflict_type_no_brand', 'No brand'], category: ['conflict_type_no_category', 'No category'],
  unit: ['conflict_type_no_unit', 'No unit'], barcode: ['conflict_type_empty_barcode', 'No barcode'],
}
const PROPOSAL_REFUSALS: Record<string, [string, string]> = {
  proposals_invalid: ['product_proposals_invalid', 'This file is not a proposals file'],
  proposals_too_many: ['product_proposals_too_many', 'At most 5,000 lines'],
  proposals_unknown_products: ['product_proposals_unknown', 'Some lines name products this shop does not have'],
}

type View = 'cost' | 'missing' | 'names' | 'brands' | 'supplier'

export default function ProductDataGapsSection({ t, notify, onPreviewProduct, refreshToken = 0 }: {
  t: TranslateFn
  notify: (message: string, tone?: string) => void
  onPreviewProduct?: (productId: number) => void
  /** The tab's own Refresh bumps this; the section re-reads instead of carrying a second Refresh button. */
  refreshToken?: number
}) {
  const { user, can, getPermissionTier } = useApp() as { user: PermissionUser; can?: (permissionKey: string, actionKey: string) => boolean; getPermissionTier?: (key: string) => string }
  const { syncChannel } = useSync() as { syncChannel?: { channel?: string; reason?: string; ts?: number } }
  const canSeeCost = canViewAcquisitionCosts(user)
  const canEditProduct = can ? can('products', 'edit') : false
  const canConfirmZero = canEditProduct && canEditAcquisitionCosts(user)
  // A Review-tier account may ask for a decision; an admin approves it from the review queue (owner, 27 Oct 2026).
  const queuesForReview = getPermissionTier?.('products') === 'review'
  const canFill = Boolean(can?.('products', 'manage_lookups')) && !queuesForReview
  const admin = isAdminControlUser(user)
  const firstView: View = canSeeCost ? 'cost' : 'missing'
  const [chosenView, setView] = useState<View>(firstView)
  // No chip chosen means all four.
  const [chosen, setChosen] = useState<ReadonlySet<ProductFillField>>(new Set())
  // One pager per mount (created in the effect, so a StrictMode re-run gets a fresh, undisposed one). Only the unknown-cost list pages.
  const pagerRef = useRef<ReturnType<typeof createDataGapsPager> | null>(null)
  const [state, setState] = useState<DataGapsState>({ kind: 'unknown_cost', page: 1, rows: [], hasMore: false, status: 'loading', counts: null })
  const [pending, setPending] = useState<ProductDataGapRow | null>(null)
  const [dismissing, setDismissing] = useState<{ row: ProductMissingRow; fields: ProductFillField[] } | null>(null)
  const [saving, setSaving] = useState(false)
  // The missing details, the category names and their counts come from one read, made when the section opens.
  const [missing, setMissing] = useState<ProductMissingDetails | null>(null)
  const [missingFailed, setMissingFailed] = useState(false)
  const [missingReload, setMissingReload] = useState(0)
  const busy = useRef(false)
  const fileInput = useRef<HTMLInputElement | null>(null)
  useEffect(() => {
    let current = true
    setMissingFailed(false)
    getProductMissingDetails()
      .then((result) => { if (current) setMissing(result) })
      .catch(() => { if (current) setMissingFailed(true) })
    return () => { current = false }
  }, [missingReload])
  const reload = () => { setMissingReload((n) => n + 1); void pagerRef.current?.reload() }
  const step = useFillStep({ t, notify, reload, busy, promotions: missing?.promotions })

  useEffect(() => {
    if (!canSeeCost) return
    const pager = createDataGapsPager({ fetchPage: getProductDataGaps, fetchCounts: getProductDataGapCounts }, 'unknown_cost')
    pagerRef.current = pager
    setState(pager.getState())
    pager.subscribe(() => setState(pager.getState()))
    void pager.start()
    return () => { pager.dispose(); pagerRef.current = null }
  }, [canSeeCost])

  // The tab's Refresh, and any products change (an edit saved from the preview, a decision, another device): re-read.
  const firstRefresh = useRef(refreshToken)
  useEffect(() => {
    if (firstRefresh.current === refreshToken) return
    firstRefresh.current = refreshToken
    setMissingReload((n) => n + 1)
    void pagerRef.current?.start()
  }, [refreshToken])
  const syncTs = Number(syncChannel?.ts || 0)
  const handledSync = useRef(syncTs)
  useEffect(() => {
    if (syncTs === handledSync.current) return
    handledSync.current = syncTs
    if (!busy.current && syncChannel?.channel === 'products' && syncChannel?.reason !== 'cache-refresh') reload()
  }, [syncTs, syncChannel?.channel, syncChannel?.reason])

  const total = dataGapsPagerTotal(state, PRODUCT_DATA_GAP_PAGE_SIZE)

  const confirmZero = async () => {
    if (!pending) return
    setSaving(true)
    try {
      // A queued decision refreshes the waiting tags at once; the transport stays free of the review store (bundle budget).
      const result = noteQueuedForReview(await setProductConflictMark(pending.id, 'zero_cost_confirmed', true))
      setPending(null)
      // Queued: nothing changed yet, so the row stays listed (with its waiting tag) until an admin approves.
      notify(result?.pending
        ? t('reason_submitted_for_review') || 'Submitted for review -- changes will appear once approved.'
        : t('conflict_issue_saved') || 'Saved — removed from Conflicts')
      void pagerRef.current?.reload()
    } catch (error) {
      notify(dataGapRefusalText(error, t, 'Could not save this decision'), 'error')
      void pagerRef.current?.reload()
    } finally {
      setSaving(false)
    }
  }

  // "Right as it is": brand, category and unit need the save right; a barcode uses the "no barcode" mark, which a Review-tier account may ask for.
  const dismissable = (fields: ProductFillField[]): ProductFillField[] =>
    fields.filter((field) => (field === 'barcode' ? canEditProduct : canFill))
  const confirmDismiss = async () => {
    if (!dismissing) return
    const { row, fields } = dismissing
    const others = fields.filter((field) => field !== 'barcode')
    setSaving(true)
    try {
      const ids: number[] = []
      if (others.length) ids.push((await dismissMissingDetails(row.id, others)).action_history_id)
      const result = fields.includes('barcode') ? noteQueuedForReview(await setProductConflictMark(row.id, 'no_barcode', true)) : null
      ids.push(Number(result?.action_history_id ?? 0))
      const text = result?.pending
        ? t('reason_submitted_for_review') || 'Submitted for review -- changes will appear once approved.'
        : t('conflict_issue_saved') || 'Saved — removed from Conflicts'
      if (ids.some(Boolean)) step.finished({ text, historyIds: ids.filter(Boolean) })
      else notify(text)
    } catch (error) {
      notify(dataGapRefusalText(error, t, 'Could not save this decision'), 'error')
    } finally {
      setSaving(false)
      setDismissing(null)
      reload()
    }
  }

  const loadFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      let lines: unknown
      try { lines = JSON.parse(await file.text()) } catch { lines = null }
      const result = await loadProductProposals(lines)
      notify((t('product_proposals_loaded') || '{count} lines loaded').replace('{count}', String(result.loaded)))
      reload()
    } catch (error) {
      const known = PROPOSAL_REFUSALS[(error as { code?: string })?.code || '']
      notify(known ? t(known[0]) || known[1] : t('product_proposals_failed') || 'Could not load the file', 'error')
    }
  }
  const removeFile = async () => {
    try {
      await removeProductProposals()
      notify(t('product_proposals_removed') || 'Proposals removed')
      reload()
    } catch {
      notify(t('product_proposals_failed') || 'Could not load the file', 'error')
    }
  }

  const chooseField = (field: ProductFillField) => {
    if (view !== 'missing') { setView('missing'); setChosen(new Set([field])); return }
    setChosen((before) => { const next = new Set(before); if (!next.delete(field)) next.add(field); return next })
  }
  const counts = PRODUCT_FILL_FIELDS.map((field) => ({ field, count: missing ? missing.products.filter((row) => row.need.includes(field)).length : undefined }))
  const doubles = missing?.brand_doubles ?? []
  const nameCount = missing?.names?.length ?? 0
  // The Brand names chip leaves with its last pair, so its view does too.
  const view = chosenView === 'brands' && missing && !doubles.length ? firstView : chosenView

  const pager = (
    <PaginationControls
      compact
      editablePageInput={false}
      page={state.page}
      pageSize={PRODUCT_DATA_GAP_PAGE_SIZE}
      totalItems={total}
      label={t('conflict_type_unknown_cost') || 'Unknown cost'}
      t={t}
      onPageChange={(page) => void pagerRef.current?.goTo(page)}
    />
  )
  const loading = <div className="py-6 text-center text-sm text-gray-400">{t('loading') || 'Loading...'}</div>
  const failure = (retry: () => void) => (
    <div role="alert" data-product-data-gap-error className="ui-error flex items-center justify-center gap-2 py-4">
      <span>{t('product_data_gaps_load_failed') || 'Could not load these products'}</span>
      <button type="button" onClick={retry} title={t('retry') || 'Retry'} aria-label={t('retry') || 'Retry'}
        className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-black/5 dark:hover:bg-white/10">
        <RefreshCw aria-hidden="true" className="h-4 w-4" />
      </button>
    </div>
  )
  const unknownCost = state.status === 'error' ? failure(() => void pagerRef.current?.retry())
    : state.status === 'loading' && !state.rows.length ? loading
      : state.rows.length === 0 ? (
        <div className="rounded-xl border border-dashed border-gray-200 px-4 py-6 text-center text-sm text-gray-400 dark:border-zinc-700">
          {t('product_data_gaps_none_unknown_cost') || 'No products with an unknown cost.'}
        </div>
      ) : (
        <>
          <div className="flex justify-center"><TopPager>{pager}</TopPager></div>
          <div className={`grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 ${state.status === 'loading' ? 'opacity-60' : ''}`}>
            {state.rows.map((row) => (
              <ProductDataGapRowCard key={row.id} row={row} kind="unknown_cost" t={t} onOpen={onPreviewProduct}
                onConfirmZero={canConfirmZero ? setPending : undefined} />
            ))}
          </div>
          <div className="flex justify-center">{pager}</div>
        </>
      )

  return (
    <section data-product-data-gaps className="space-y-2 border-t border-gray-100 pt-3 dark:border-zinc-800">
      <div className="flex min-w-0 items-center gap-1.5">
        <ConflictIcon aria-hidden="true" className={`h-4 w-4 shrink-0 ${CONFLICT_ICON_CLASS}`} />
        <ChipRail label={t('type') || 'Type'} className="flex-1" multiple>
          {/* The name chips first: on a phone what does not fit folds away, and these are work to do. */}
          {nameCount || view === 'names' ? (
            <RailChip data-product-data-gap-kind="names" selected={view === 'names'} onClick={() => setView('names')}>
              {t('product_names_chip') || 'Category names'}{nameCount ? ` · ${nameCount}` : ''}
            </RailChip>
          ) : null}
          {doubles.length ? (
            <RailChip data-product-data-gap-kind="brands" selected={view === 'brands'} onClick={() => setView('brands')}>
              {t('product_brand_names_chip') || 'Brand names'} · {doubles.length}
            </RailChip>
          ) : null}
          {canSeeCost ? (
            <RailChip data-product-data-gap-kind="unknown_cost" selected={view === 'cost'} onClick={() => setView('cost')}>
              {t('conflict_type_unknown_cost') || 'Unknown cost'}{state.counts?.unknown_cost ? ` · ${state.counts.unknown_cost}` : ''}
            </RailChip>
          ) : null}
          {/* No count: nothing of this list is read until it is chosen. */}
          {canViewSupplier(user) ? (
            <RailChip data-product-data-gap-kind="no_supplier" selected={view === 'supplier'} onClick={() => setView('supplier')}>
              {t('conflict_type_no_supplier') || 'No supplier'}
            </RailChip>
          ) : null}
          {counts.map(({ field, count }) => (count === 0 && !chosen.has(field) ? null : (
            <RailChip key={field} data-product-data-gap-kind={`no_${field}`} selected={view === 'missing' && chosen.has(field)} onClick={() => chooseField(field)}>
              {t(MISSING_CHIPS[field][0]) || MISSING_CHIPS[field][1]}{count ? ` · ${count}` : ''}
            </RailChip>
          )))}
        </ChipRail>
        {admin ? (
          <>
            <input ref={fileInput} type="file" accept=".json,application/json" className="hidden" onChange={(event) => void loadFile(event)} />
            <PortalMenu
              align="right"
              compact
              triggerWrapperClassName="shrink-0"
              trigger={<button type="button" data-product-proposals-menu className="flex h-8 items-center gap-1 rounded-lg border border-gray-200 px-2 text-xs font-medium text-gray-600 dark:border-zinc-700 dark:text-gray-300">{t('product_proposals_menu') || 'Proposals'}<ChevronDown aria-hidden="true" className="h-3.5 w-3.5" /></button>}
              items={[
                { label: t('product_proposals_load') || 'Load proposals', onClick: () => fileInput.current?.click() },
                missing?.proposals ? { label: t('product_proposals_remove') || 'Remove proposals', onClick: () => void removeFile() } : null,
              ]}
            />
          </>
        ) : null}
      </div>

      {step.view}

      {view === 'cost' ? unknownCost
        : view === 'supplier' ? <NoSupplierDatesList t={t} notify={notify} onPreviewProduct={onPreviewProduct} refreshToken={refreshToken} />
        : missingFailed ? failure(reload)
          : !missing ? loading
            : view === 'missing' ? (
              <ProductFillDetailsList data={missing} chosen={chosen} step={step} t={t} canFill={canFill} canBarcode={canEditProduct} onPreviewProduct={onPreviewProduct}
                dismissable={dismissable} onDismiss={(row, fields) => setDismissing({ row, fields })} />
            ) : view === 'brands' ? (
              <ProductBrandDoubles groups={doubles} t={t} notify={notify} canMerge={canFill} onMerged={reload} promotions={missing.promotions} />
            ) : (
              <ProductCategoryNames data={missing} step={step} t={t} canFill={canFill} onPreviewProduct={onPreviewProduct} />
            )}

      {pending ? (
        <ConfirmDialog
          title={t('conflict_confirm_zero') || 'Confirm $0 (free)'}
          message={`${pending.name || `#${pending.id}`} — ${t('conflict_confirm_zero_message') || 'Keep the cost at $0. Nothing is rewritten, and History can undo it.'}`}
          items={[
            { label: t('before') || 'Before', value: t('cost_zero_unconfirmed') || '$0 not confirmed' },
            { label: t('after') || 'After', value: queuesForReview ? t('conflict_sent_for_review_state') || 'Pending approval' : t('conflict_zero_confirmed_state') || '$0 confirmed' },
          ]}
          confirmLabel={t('confirm') || 'Confirm'}
          working={saving}
          onConfirm={() => void confirmZero()}
          onClose={() => { if (!saving) setPending(null) }}
          t={t}
        />
      ) : null}
      {dismissing ? (
        <ConfirmDialog
          title={t('product_fill_keep') || 'Right as it is'}
          message={`${dismissing.row.name || `#${dismissing.row.id}`} — ${t('product_fill_keep_message') || 'It will not be asked again. History can undo it.'}`}
          items={dismissing.fields.map((field) => ({ label: t(FIELD_LABELS[field][0]) || FIELD_LABELS[field][1], value: queuesForReview ? t('conflict_sent_for_review_state') || 'Pending approval' : t('product_fill_empty') || 'Stays empty' }))}
          confirmLabel={t('confirm') || 'Confirm'}
          working={saving}
          onConfirm={() => void confirmDismiss()}
          onClose={() => { if (!saving) setDismissing(null) }}
          t={t}
        />
      ) : null}
    </section>
  )
}
