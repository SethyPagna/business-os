import { keepRowInSight, releaseRow } from './rowBesideWindow.ts'
import { useScannerWedge, type ScanOrigin } from '../shared/useScannerWedge.ts'
import { draftAsCounted } from './inventoryCheckLots.ts'
import InventoryCheckCountPanel, { type InventoryCheckCountPanelProps } from './InventoryCheckCountPanel.tsx'
import Sentences from '../shared/Sentences.tsx'
import { useCallback, useEffect, useRef, type ReactNode } from 'react'
import BarChart3 from 'lucide-react/dist/esm/icons/bar-chart-3.js'
import ClipboardList from 'lucide-react/dist/esm/icons/clipboard-list.js'
import Wrench from 'lucide-react/dist/esm/icons/wrench.js'
import Boxes from 'lucide-react/dist/esm/icons/boxes.js'
import ProductDetailModal, { type ProductDetailVisible } from '../products/surfaces/ProductDetailModal.tsx'
import type { EntityNavigate } from '../shared/EntityLink.tsx'
import { calculateProductDiscount } from '../../utils/pricing.ts'
import { fmtDateOnly, fmtDateTime24 } from '../../utils/formatters.ts'
import type { InventoryCheckAccess } from '../../utils/inventoryCheckAccess.ts'
import type { InventoryCheckObservation, InventoryCheckProduct, InventoryCheckTranslator } from '../../types/inventoryChecks.ts'
import type { PromotionRule } from '../../utils/promotionRules.ts'
import { finiteQuantity, signedDelta } from './InventoryCheckCountEditor.tsx'
import { COST_KEYS, costFact, PRICE_KEYS, priceFacts } from './inventoryPriceFacts.ts'
import { STOCK_THRESHOLD_KEYS } from './inventoryStockFacts.ts'
import { countReasonWords, momentOf } from './inventoryCheckStatus.ts'

/** What counting needs: the panel's own props, except those this window gives it. */
export type InventoryCheckDetailCount = Omit<InventoryCheckCountPanelProps, 'product' | 'stockLine' | 'byBatch' | 'canViewStock' | 't' | 'onClose'> & { lotCounts: boolean }

type Props = {
  product: InventoryCheckProduct
  /** This product's check in the open session, if any. Its stock figures are present only for viewers who may see stock. */
  observation?: InventoryCheckObservation
  /** The original session product that no longer exists: only its saved snapshot and check remain. */
  unavailable: boolean
  fields: InventoryCheckAccess['fields']
  /** The rules behind a promotion price (a rule can make a price the product's own discount does not). */
  promotionRules?: readonly PromotionRule[]
  exchangeRate?: number
  /** Money in the display currency, for the one row this component draws itself (a rule's promotion price). */
  priceText?: (usd: unknown, khr?: unknown) => string
  fmtUSD: (value: unknown) => string
  fmtKHR: (value: unknown) => string
  navigateTo?: EntityNavigate
  t: InventoryCheckTranslator
  onClose: () => void
  /** Counting this product here, in the same draft as its row in the list. Absent when this viewer cannot count it. */
  count?: InventoryCheckDetailCount
  /** The page's own question stands over this window. */
  covered?: boolean
  /** A barcode scanned while this window is open: the count box gets its figure back and the code goes to the page's search, as with the window shut. */
  onScan?: (code: string, origin: ScanOrigin) => void
  /** Fix stock (ic_fix_stock): opens the Set session with the counted quantity. Absent when the viewer may not, or the product has no counted issue. */
  onFixStock?: () => void
  /** Opens the stock window for this product, on Set; Add and Remove are in it. Absent without the right to adjust stock. */
  onAdjustStock?: () => void
  /** Opens this product's sales in Reports. Absent without Sales view. */
  onSales?: () => void
  /** Opens the count request this product is waiting on, in its session. Present only for a product whose count waits for approval. */
  onOpenRequest?: () => void
}

const STATE_LABELS = {
  unstarted: ['inventory_check_unstarted', 'Not started'],
  done: ['inventory_check_done', 'Done'],
  issue: ['inventory_check_issue', 'Differs'],
} as const
const LIST_LABELS = { not_checked: ['inventory_check_status_not_checked', 'Not checked'], in_check: ['inventory_check_status_in_check', 'In check'], waiting: ['inventory_check_approval_pending', 'Attention!'], checked: ['', ''] } as const

/** The fields of the Inventory row that ProductDetailModal reads, in the shape it reads them. Only what the viewer's grants left on the row crosses: nothing is guessed, nothing is re-read. */
export function detailRecord(product: InventoryCheckProduct, fields: InventoryCheckAccess['fields']): Record<string, unknown> {
  const row = product as unknown as Record<string, unknown>
  // Each group of fields crosses only with its grant, even if the row arrived carrying more (the page projects the row first; this is the wall behind it, for a caller that does not).
  const record: Record<string, unknown> = {
    id: product.id, name: product.name, sku: fields.barcode ? product.sku ?? undefined : undefined, barcode: fields.barcode ? product.barcode ?? undefined : undefined,
    category: fields.category ? product.category ?? undefined : undefined, brand: fields.brand ? product.brand ?? undefined : undefined,
    unit: product.unit ?? undefined, image_path: product.image_path ?? undefined,
    stock_quantity: fields.stock && finiteQuantity(product.quantity) ? product.quantity : undefined,
    expiry_date: fields.received && product.next_expiry_date ? String(product.next_expiry_date).slice(0, 10) : undefined,
  }
  if (fields.price) for (const key of PRICE_KEYS) if (Object.hasOwn(row, key)) record[key] = row[key]
  if (fields.cost) for (const key of COST_KEYS) if (Object.hasOwn(row, key)) record[key] = row[key]
  // The product's own stock thresholds, so the modal's badge says what Products says (the global Settings mode still overrides inside the modal, as on Products). Only with the stock grant.
  // The expiry window travels with the expiry date (the received grant), so the detail tiers the date on this product's own window.
  if (fields.received && Object.hasOwn(row, 'expiry_alert_days')) record.expiry_alert_days = row.expiry_alert_days
  if (fields.stock) for (const key of STOCK_THRESHOLD_KEYS) if (Object.hasOwn(row, key)) record[key] = row[key]
  return record
}

/** What the viewer may see on this record: a field the grants cut, or the row never carried, is not drawn at all (the modal would print a false 0 or $0). */
export function detailVisibility(product: InventoryCheckProduct, fields: InventoryCheckAccess['fields']): ProductDetailVisible {
  const row = product as unknown as Record<string, unknown>
  return {
    stock: fields.stock && finiteQuantity(product.quantity),
    price: fields.price && Object.hasOwn(row, 'selling_price_usd'),
    cost: fields.cost && costFact(row) !== null,
    barcode: fields.barcode, brand: fields.brand, category: fields.category,
  }
}

/**
 * The Inventory product detail: Products' own detail modal (name as the title, brand · category and barcode in the header, coloured prices, cost for a viewer who may see it) with
 * Inventory's facts in its children slot, and its report switched off: opening a product re-reads nothing (no detail report, no stock ledger).
 */
export default function InventoryCheckDetail({ product, observation, unavailable, fields, promotionRules, exchangeRate = 4100, priceText, fmtUSD, fmtKHR, navigateTo, t, onClose, count, covered, onScan, onFixStock, onAdjustStock, onSales, onOpenRequest }: Props) {
  const tr = useCallback((key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }, [t])
  const now = fields.stock && finiteQuantity(product.quantity) ? product.quantity : null
  const start = fields.stock && observation && finiteQuantity(observation.baseline_quantity) ? observation.baseline_quantity : null
  const moment = !observation ? momentOf(product.check_status, product.check_approval) : null
  // The list's rows: Counted only while the count waits (against Before, the stock it was made against); Before only once it is checked.
  const before = fields.stock && finiteQuantity(product.check_before) ? product.check_before : null
  const counted = observation ? (finiteQuantity(observation.counted_quantity) ? observation.counted_quantity : null) : (moment === 'waiting' && finiteQuantity(product.check_counted_quantity) ? product.check_counted_quantity : null)
  // A waiting count typed by date has as its Before the figures its dates showed. When those are not the product's stock, "counted - before" is a difference against part of it, so none is printed.
  const dates = product.check_lines?.filter(line => line.scope === 'lot') ?? []
  const partOfStock = dates.length > 0 && !(now !== null && Math.abs(dates.reduce((sum, line) => sum + (line.seen ?? Number.NaN), 0) - now) <= 1e-9)
  const received = String(product.latest_received_at ?? '').match(/^\d{4}-\d{2}-\d{2}/)?.[0]
  const amber = 'text-amber-700 dark:text-amber-300'
  const state = observation?.state
  const listStatus = moment
  const lastBy = product.check_by ? `@${product.check_by}` : ''
  // A promotion the product's own discount does not make (a rule's): the modal draws only the product's own, so this is the one price row Inventory adds, with the same rose tone.
  const row = product as unknown as Record<string, unknown>
  const ruleOnly = fields.price && priceText && !calculateProductDiscount(row).active ? priceFacts(row, promotionRules, exchangeRate).promotion : null

  const rows: Array<[string, ReactNode] | null> = [
    start !== null ? [tr('inventory_check_starting_stock', 'Starting stock'), start] : null,
    start !== null && now !== null ? [tr('inventory_check_difference', 'Difference'), <span key="difference" className={now !== start ? amber : undefined}>{signedDelta(now - start)}</span>] : null,
    fields.stock && finiteQuantity(product.damaged_quantity) ? [tr('inventory_check_held', 'Held'), product.damaged_quantity] : null,
    counted !== null ? [tr('inventory_check_counted', 'Counted'), !observation && !partOfStock && before !== null && counted !== before ? <span key="counted">{counted} <span className={amber}>({signedDelta(counted - before)})</span></span> : observation && now !== null && counted !== now ? <span key="counted">{counted} <span className={amber}>({signedDelta(counted - now)})</span></span> : counted] : null,
    listStatus === 'checked' && before !== null ? [tr('before_qty', 'Before'), before] : null,
    state ? [tr('inventory_check_state', 'Check status'), <span key="state">{tr(STATE_LABELS[state][0], STATE_LABELS[state][1])}{state === 'issue' && countReasonWords(observation?.reason, tr) ? <> · <span className={amber}>{countReasonWords(observation?.reason, tr)}</span></> : null}</span>] : null,
    listStatus && listStatus !== 'checked' ? [tr('inventory_check_state', 'Check status'), <span key="status">{tr(LIST_LABELS[listStatus][0], LIST_LABELS[listStatus][1])}{listStatus === 'waiting' && countReasonWords(product.check_note, tr) ? <> · {countReasonWords(product.check_note, tr)}</> : null}</span>] : null,
    listStatus && product.check_at ? [tr('inventory_check_last_checked', 'Last checked'), <span key="last" className="scroll-x-clean block whitespace-nowrap">{[lastBy, fmtDateTime24(product.check_at)].filter(Boolean).join(' · ')}</span>] : null,
    // The overlay already computes the last recorded stock movement; until now nothing showed it. Only for a viewer who sees stock.
    fields.stock && product.last_change_at ? [tr('inventory_check_last_change', 'Last stock change'), fmtDateTime24(product.last_change_at)] : null,
    ruleOnly && priceText ? [tr('product_discount', 'Discounts'), <span key="promotion" className="text-rose-600 dark:text-rose-300">{priceText(ruleOnly.usd, ruleOnly.khr ?? undefined)}</span>] : null,
    fields.received && received ? [tr('received_date', 'Received date'), fmtDateOnly(received)] : null,
  ]
  const shown = rows.flatMap(entry => entry ? [entry] : [])
  const { lotCounts, loadLots, draft: typedDraft, ...counting } = count ?? {}
  const { draft, oneTotal } = draftAsCounted(product, typedDraft, lotCounts === true)
  const anchorRef = useRef<HTMLDivElement | null>(null)
  useScannerWedge({ enabled: !!onScan, searchRef: anchorRef, onScan: (code, origin) => onScan?.(code, origin) })
  // The product's row stays in sight above the window: again when the window grows, and when the phone keyboard takes its part of the screen (the window itself moves up over it first).
  useEffect(() => {
    let frame = 0
    const show = () => {
      const top = (selector: string) => document.querySelector(selector)?.getBoundingClientRect?.().top
      const close = top('.window-close'), panel = top('.window-close-above')
      if (typeof close === 'number' && typeof panel === 'number') keepRowInSight(String(product.id), close - 4, panel - 4)
    }
    const later = () => { window.cancelAnimationFrame(frame); frame = window.requestAnimationFrame(() => { frame = window.requestAnimationFrame(show) }) }
    show()
    const screen = window.visualViewport
    screen?.addEventListener('resize', later)
    const panel = document.querySelector('.window-close-above')
    const grows = typeof ResizeObserver === 'undefined' || !panel ? null : new ResizeObserver(later)
    if (panel) grows?.observe(panel)
    return () => { screen?.removeEventListener('resize', later); grows?.disconnect(); if (frame) window.cancelAnimationFrame(frame); releaseRow() }
  }, [product.id])

  return <ProductDetailModal p={detailRecord(product, fields)} visible={detailVisibility(product, fields)} report={false} fmtUSD={fmtUSD} fmtKHR={fmtKHR} navigateTo={navigateTo} t={key => t(key) ?? undefined} onClose={onClose}
    covered={covered} holdsPage={Boolean(count)}
    renderStock={stock => <div ref={anchorRef} className="min-w-0">{count ? <InventoryCheckCountPanel key={String(product.id)} product={product} stockLine={stock} draft={draft} byBatch={lotCounts === true && fields.stock && !!loadLots && !oneTotal} loadLots={loadLots} canViewStock={fields.stock} t={t} onClose={onClose} {...counting as Omit<InventoryCheckDetailCount, 'draft' | 'lotCounts' | 'loadLots'>} /> : stock}</div>}
    fold={shown.length || unavailable ? <>
      {/* Each fact is its word and its value side by side; short ones share a line. */}
      {shown.length ? <dl className="flex min-w-0 flex-wrap gap-x-4 gap-y-0.5 text-xs leading-relaxed" data-inventory-check-detail>
        {shown.map(([label, value]) => <div key={label} className="flex min-w-0 max-w-full items-baseline gap-1.5"><dt className="shrink-0 leading-relaxed text-gray-500 dark:text-gray-400">{label}</dt><dd className="min-w-0 break-words font-medium tabular-nums text-gray-800 dark:text-gray-100">{value}</dd></div>)}
      </dl> : null}
    </> : null}>
    {unavailable ? <p className={`mb-2 text-xs leading-relaxed ${amber}`}><Sentences text={tr('inventory_check_unavailable_member_hint', 'This original product is unavailable. Its saved check remains read-only.')} /></p> : null}
    {onFixStock || onAdjustStock || onSales || onOpenRequest ? <div className="flex min-w-0 flex-wrap items-center justify-end gap-2" data-inventory-check-detail-actions>
      {onOpenRequest ? <button type="button" data-check-open-request onClick={onOpenRequest} className="mr-auto inline-flex min-h-8 max-w-full items-center gap-1 rounded-full bg-slate-100 px-3 text-[11px] font-semibold leading-relaxed text-slate-700 dark:bg-zinc-800 dark:text-slate-200"
        aria-label={tr('inventory_check_open_request', 'Open request')} title={tr('inventory_check_open_request', 'Open request')}><ClipboardList className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /><span className="min-w-0 break-words">{tr('inventory_check_open_request', 'Open request')}</span></button> : null}
      {onSales ? <button type="button" data-check-sales-link onClick={onSales} aria-label={tr('inventory_check_sales_tooltip', 'Sales of this product, last 30 days')} title={tr('inventory_check_sales_tooltip', 'Sales of this product, last 30 days')}
        className="btn-secondary inline-flex h-11 min-h-11 w-11 shrink-0 items-center justify-center rounded-lg p-0 lg:h-10 lg:min-h-10 lg:w-10"><BarChart3 className="h-5 w-5" aria-hidden="true" /></button> : null}
      {/* Beside Fix stock or an open request a phone has room for the icon only. */}
      {onAdjustStock ? <button type="button" data-check-adjust-stock onClick={onAdjustStock} aria-label={tr('adjust_stock', 'Adjust stock')} title={tr('adjust_stock', 'Adjust stock')}
        className="btn-secondary inline-flex h-11 min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 px-3 text-xs lg:h-10 lg:min-h-10"><Boxes className="h-4 w-4" aria-hidden="true" /><span className={onFixStock || onOpenRequest ? 'max-sm:hidden' : undefined}>{tr('adjust_stock', 'Adjust stock')}</span></button> : null}
      {onFixStock ? <button type="button" data-check-fix-stock onClick={onFixStock} className="btn-primary inline-flex h-11 min-h-11 shrink-0 items-center gap-1 px-3 text-xs lg:h-10 lg:min-h-10"><Wrench className="h-4 w-4" aria-hidden="true" />{tr('inventory_check_fix_stock', 'Fix stock')}</button> : null}
    </div> : null}
  </ProductDetailModal>
}
