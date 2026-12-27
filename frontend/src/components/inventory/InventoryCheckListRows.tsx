import Sentences from '../shared/Sentences.tsx'
import { Fragment, useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import ClipboardPlus from 'lucide-react/dist/esm/icons/clipboard-plus.js'
import Clock from 'lucide-react/dist/esm/icons/clock.js'
import Hourglass from 'lucide-react/dist/esm/icons/hourglass.js'
import ArrowLeft from 'lucide-react/dist/esm/icons/arrow-left.js'
import Send from 'lucide-react/dist/esm/icons/send.js'
import X from 'lucide-react/dist/esm/icons/x.js'
import ProductImage from '../pos/ProductImage.tsx'
import PortalMenu from '../shared/PortalMenu.tsx'
import { swallowDismissClick } from './dismissClickSwallow.ts'
import ProductNameRail from '../shared/ProductNameRail.tsx'
import InfoHint from '../shared/InfoHint.tsx'
import { useCopyFloat } from '../shared/CopyFloat.tsx'
import { PriceValue, ProductDiscountBadge } from '../products/surfaces/ProductRowParts.tsx'
import CostValue from '../shared/CostValue.tsx'
import { computeExpiryStatus } from '../pos/posCore.ts'
import { fmtDateOnly, fmtDateTime24 } from '../../utils/formatters.ts'
import type { InventoryCheckId, InventoryCheckListMoment, InventoryCheckLotRow, InventoryCheckLotsAnswer, InventoryCheckProduct, InventoryCheckTranslator } from '../../types/inventoryChecks.ts'
import type { PromotionRule } from '../../utils/promotionRules.ts'
import { INVALID_INPUT_CLASS } from '../shared/fieldMarks.tsx'
import { seenIsNotNow } from './inventoryCheckRowSet.ts'
import { countCheck, countCheckText, countsByTotal, lotTotals, type LotDraft, type StockedDate } from './inventoryCheckLots.ts'
import { DEFAULT_COUNT_NOTE, DRAFT_ICON_TONE, isDraftKind, momentOf, rowStatusKind, ROW_STATUS_WORDS, type RowStatusKind } from './inventoryCheckStatus.ts'
import InventoryCheckCountPopover, { preloadLotEntries } from './InventoryCheckCountPopover.tsx'
import { costFact, priceFacts, type PriceMoney } from './inventoryPriceFacts.ts'
import { finiteQuantity, parseCount, signedDelta } from './InventoryCheckCountEditor.tsx'
import type { InventoryCheckFocusRequest } from './InventoryCheckRows.tsx'
import { rowHoldsAction, UNSAVED_ROW_CLASS } from './inventoryCheckGroups.ts'
import StockQty from './StockQty.tsx'
import { rowClickOpens } from './inventoryCheckRowClick.ts'
import { dayLabel } from './inventoryCheckDays.ts'
import ChipRail, { RailChip } from '../shared/kit/ChipRail.tsx'
import { SALES_COLUMNS, type SalesColumnKey, type SalesDays } from './config/inventoryCheckSalesColumns.ts'
import { useMeasureSalesFold, useSalesFolded } from './useInventoryCheckSalesFold.ts'

/** What a person has entered on one row of the list but not yet submitted. `checked`: the count was filled from Now (kept for drafts a device saved while the page had a mark button). */
export type ListDraft = { selected: boolean; count: string; checked: boolean; note: string; /** Counts typed per received date (ic_lot_counts); the row's count is their sum. */ lots?: LotDraft; /** The stocked received dates the row listed when a date was last typed on it (so Submit can check, on any page, that none was left out). */ stocked?: readonly StockedDate[]; /** The server refused this count because the stock moved after it was typed: the figure stays and the counter confirms it against the stock now. */ stockMoved?: boolean; /** The server refused this count by date: the product is counted as one total. */ totalOnly?: boolean }
export type ListDrafts = Readonly<Record<string, ListDraft | undefined>>

const makeTr = (t: InventoryCheckTranslator) => (key: string, fallback: string) => {
  const value = t(key)
  return value && value !== key ? value : fallback
}

// ---- Columns -----------------------------------------------------------------------------------------------------------------
// Phone: the image keeps its square on the left, the count button and input sit to the SIDE of the name (never on a row of their own), the facts wrap under the name. From `lg` the same cells line up as columns: every cell has one
// fixed width and one `order`, so rows and header agree without a shared grid. Last checked only fits beside the sidebar from `xl`.
// Before shows only on a checked row, Counted only on a waiting one; the Count cell holds the button that opens the count (left of the box).

export type ListField = 'before' | 'now' | 'counted' | 'count' | 'last'
export type ListFlags = { selecting: boolean; canViewStock: boolean; canViewCounts: boolean }

/** The columns that exist for this viewer: a column nobody may read is not drawn at all. */
export function listColumns(flags: ListFlags): ListField[] {
  const fields: ListField[] = []
  if (flags.canViewStock) fields.push('before', 'now')
  if (flags.canViewCounts) fields.push('counted')
  if (flags.selecting) fields.push('count')
  fields.push('last')
  return fields
}

const CELL_BOX: Record<ListField | SalesColumnKey, string> = {
  before: 'lg:order-2 lg:w-16', now: 'lg:order-3 lg:w-24', counted: 'lg:order-4 lg:w-16', count: 'lg:order-5 lg:w-[6.5rem]', last: 'lg:order-6 lg:w-40',
  netSold: 'lg:order-[7] lg:w-20', revenue: 'lg:order-[8] lg:w-24', cogs: 'lg:order-[9] lg:w-24', profit: 'lg:order-[10] lg:w-24',
}

/** The optional sales columns (the Columns control): the ones on, the period of their figures, and the text of one cell (a dash until loaded). */
export type ListSales = { columns: readonly SalesColumnKey[]; days: SalesDays; /** The list is too narrow for fixed sales columns: they are drawn under the product name instead (set by the list, not the page). */ folded?: boolean;/** The business days the figures cover, from the answer; named in the heading's tooltip. */ range?: { from: string; to: string } | null; text: (product: InventoryCheckProduct, key: SalesColumnKey) => string }
const salesHeading = (key: SalesColumnKey, days: SalesDays, tr: (key: string, fallback: string) => string): string => {
  const column = SALES_COLUMNS.find(candidate => candidate.key === key)
  return `${tr(column?.label ?? key, column?.fallback ?? key)} · ${tr('inventory_check_sales_days_short', '{days}d').replace('{days}', String(days))}`
}
/** Room at the right end of every row and of the header for the Columns button standing in the header row. */
const COLUMNS_SLOT = 'lg:pr-12'
const WIDE_FIELDS: ReadonlySet<ListField | SalesColumnKey> = new Set<ListField | SalesColumnKey>(['last'])
const NAME_BOX = 'lg:order-1 lg:min-w-0 lg:flex-1'
const FACT_ITEM = "relative min-w-0 pl-3 before:absolute before:left-0 before:w-3 before:text-center before:content-['·'] lg:contents lg:before:hidden"
/** Text read beside its figure on a phone; from 1024px the column header carries it and only screen readers keep it. */
const BELOW_SHEET_ONLY = 'sr-only max-lg:not-sr-only'
function cellClass(field: ListField | SalesColumnKey, placeholder = false): string {
  const show = WIDE_FIELDS.has(field) ? (placeholder ? 'hidden lg:hidden xl:block' : 'lg:hidden xl:block') : placeholder ? 'hidden lg:block' : ''
  return `lg:shrink-0 ${field === 'count' ? 'lg:text-center' : 'lg:text-right'} lg:tabular-nums ${CELL_BOX[field]} ${show}`
}
function fieldLabel(field: ListField, tr: (key: string, fallback: string) => string): string {
  switch (field) {
    case 'before': return tr('before_qty', 'Before')
    case 'now': return tr('inventory_check_now', 'Now')
    case 'counted': return tr('inventory_check_counted', 'Counted')
    case 'count': return tr('inventory_check_count', 'Count')
    case 'last': return tr('inventory_check_last_checked', 'Last checked')
  }
}

/** The column titles of the list, pinned with the controls. Draws nothing below 1024px. */
export function InventoryCheckListHeader({ t, className = '', sales, trailing, ...flags }: ListFlags & { t: InventoryCheckTranslator; className?: string; sales?: Pick<ListSales, 'columns' | 'days' | 'range'>; /** The Columns button, at the far right of the header row. */ trailing?: ReactNode }) {
  const tr = makeTr(t)
  const folded = useSalesFolded()
  const titles = <div aria-hidden="true" data-inventory-check-sheet-header className={`list-head hidden min-w-0 items-end gap-x-2 rounded-t-xl border-x border-l-2 border-l-transparent py-1 pl-2 pr-1 leading-relaxed lg:flex ${trailing ? COLUMNS_SLOT : ''} ${className}`}>
    <span className="w-10 shrink-0" />
    <span className={`${NAME_BOX} text-left`}>{tr('product', 'Product')}</span>
    {listColumns(flags).map(field => <span key={field} className={cellClass(field)}>{fieldLabel(field, tr)}</span>)}
    {folded ? null : sales?.columns.map(key => <span key={key} data-sales-heading={key} title={sales.range ? `${sales.range.from} – ${sales.range.to}` : undefined} className={cellClass(key)}>{salesHeading(key, sales.days, tr)}</span>)}
  </div>
  if (!trailing) return titles
  return <div data-inventory-check-header-row className="relative hidden lg:block lg:min-h-8">
    {titles}
    <div className="absolute bottom-0 right-0 flex">{trailing}</div>
  </div>
}

// ---- Small helpers -----------------------------------------------------------------------------------------------------------

const rowIconButton = 'inline-flex h-11 min-h-11 w-11 shrink-0 items-center justify-center rounded-full border-0 bg-transparent text-gray-600 hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50 lg:h-10 lg:min-h-10 lg:w-10 dark:text-gray-300 dark:hover:bg-zinc-800'

/** 'YYYY-MM-DD' expiry as the month-year it is printed with, and how close it is: the product's own alert window (30 days when unset), judged by POS's computeExpiryStatus like the detail modal. */
function expiryBadge(date: string | null | undefined, alertDays?: unknown): { text: string; tone: 'expired' | 'soon' | 'ok'; full: string } | null {
  const match = String(date ?? '').match(/^(\d{4})-(\d{2})-(\d{2})/)
  const info = match ? computeExpiryStatus(match[0], alertDays) : null
  if (!match || !info) return null
  return { text: `${match[2]}/${match[1]}`, tone: info.status === 'expiring' ? 'soon' : info.status, full: fmtDateOnly(match[0]) }
}

/** The left edge of a row by moment: only a waiting count is marked. */
const MOMENT_EDGE: Record<InventoryCheckListMoment, string> = { not_checked: 'border-l-transparent', in_check: 'border-l-sky-500', waiting: 'border-l-amber-500', checked: 'border-l-transparent' }

/** A grouped list: each section is a header line, then its rows (none while the group is collapsed), then an optional quiet line. */
export type ListSection = { key: string; header: ReactNode; products: readonly InventoryCheckProduct[]; footer?: ReactNode }

export type InventoryCheckListRowsProps = {
  products: readonly InventoryCheckProduct[]
  /** Grouped by the server (see InventoryCheckGroupedList): the rows are drawn under these headers, in this order. */
  sections?: readonly ListSection[]
  drafts: ListDrafts
  /** The viewer may count: rows get a status icon that opens the count popover, and a Count input. */
  selecting: boolean
  /** A submission is on its way: nothing on the list changes until it is answered. */
  locked?: boolean
  canViewStock: boolean
  canViewCounts: boolean
  /** Price details (selling, wholesale, promotion) of rows that carry prices, in the viewer's display currency. Absent: no price is drawn. */
  priceText?: (usd: unknown, khr?: unknown) => string
  promotionRules?: readonly PromotionRule[]
  exchangeRate?: number
  /** The viewer may see cost (canViewAcquisitionCosts, through the page's access): formats a cost like a price. Absent: no cost is drawn, whatever the row carries. */
  costText?: (usd: unknown, khr?: unknown) => string
  /** The red cost value was tapped: the page opens the calculated-cost float (a sibling of the list, so its clicks never reach a row). */
  onOpenCost?: (product: InventoryCheckProduct) => void
  /** Small badges after the barcode line, by product id (the Issues tab's "Open session" chip). */
  adornments?: Readonly<Record<string, ReactNode | undefined>>
  /** Products a direct Set changed in this visit: highlighted until the list is read again. */
  changedHere?: ReadonlySet<number>
  /** A line under a row that cannot be submitted as it stands (a received date left out), by product id. It clears as soon as the row no longer needs it. */
  rowRefusals?: Readonly<Record<string, string>>
  /** Scroll one row to the middle, ring it for a moment and focus its Count input or its check button. Send it with the render that shows the row. */
  focusRequest?: InventoryCheckFocusRequest
  /** After Enter in a Count input. Return true when the page handled what comes next; otherwise focus moves to the next row's Count input. */
  onCountEntered?: (id: InventoryCheckId) => boolean
  t: InventoryCheckTranslator
  onOpenProduct: (product: InventoryCheckProduct) => void
  onCount: (product: InventoryCheckProduct, value: string) => void
  onNote: (product: InventoryCheckProduct, value: string) => void
  /** The counter confirms a figure the server refused because the stock moved: it is now measured against the stock the row shows. */
  onConfirmMoved?: (product: InventoryCheckProduct) => void
  /** ic_lot_counts: the count is typed per received date (batch) in the row's popover, which reads that product's batches once when it opens. Absent: one total per row, exactly what it was. */
  lotCounts?: boolean
  loadLots?: (product: InventoryCheckProduct, signal: AbortSignal) => Promise<InventoryCheckLotsAnswer>
  onLotCount?: (product: InventoryCheckProduct, row: InventoryCheckLotRow, value: string) => void
  /** The popover's Reset. */
  onClear?: (product: InventoryCheckProduct) => void
  /** The Reset inside the received dates: clears the dates only, the total stays. */
  onClearLots?: (product: InventoryCheckProduct) => void
  /** Full stock adjusters: Set the product to this complete count. Resolves true when the count window should close. */
  onSetCount?: (product: InventoryCheckProduct) => Promise<boolean>
  /** Rows a Submit or a Set found without their reason. */
  needReason?: ReadonlySet<string>
  /** A question from the page is open: an open count window steps out of sight (it would draw over the dialog) and comes back when the question is answered. */
  questionOpen?: boolean
  /** The optional sales columns that are on. Absent: none is drawn. */
  sales?: ListSales
  /** The header row carries the Columns button, so every row leaves its width free at the right. */
  columnsSlot?: boolean
  /** Issue mode (picking products for a count task): countable rows get a tick before the image. The ids ticked are the page's own, so they survive paging. */
  picks?: ReadonlySet<number>
  onPick?: (product: InventoryCheckProduct) => void
}

type RowProps = Omit<InventoryCheckListRowsProps, 'products' | 'sections' | 'drafts' | 'focusRequest' | 'adornments'> & {
  product: InventoryCheckProduct
  draft: ListDraft | undefined
  adornment?: ReactNode
  refusal?: string
  columns: ListField[]
  /** The row itself can be counted (not a family header, not an uncheckable product); the viewer's right to count is `selecting`. */
  countable: boolean
  copy: ReturnType<typeof useCopyFloat>
  scanHit: boolean
  onAdvance: (id: InventoryCheckId) => void
}

/** The left end of the count box opens the rest of the count (owner, 27 Dec: no icon beside the box, one control). Only a count in progress elsewhere and one waiting for its approver have a picture of their own. */
function statusIconOf(kind: RowStatusKind): { Icon: typeof ChevronDown; tone: string } {
  switch (kind) {
    case 'not_checked': case 'waiting': case 'checked': return { Icon: ChevronDown, tone: 'text-gray-400 dark:text-gray-500' }
    case 'in_check': return { Icon: Clock, tone: 'text-sky-600 dark:text-sky-300' }
    case 'draft_ok': case 'draft_issue': case 'draft_counted': return { Icon: ChevronDown, tone: DRAFT_ICON_TONE }
    case 'draft_empty': return { Icon: ChevronDown, tone: 'text-amber-600 dark:text-amber-400' }
    case 'pending': return { Icon: Hourglass, tone: 'text-amber-600 dark:text-amber-400' }
  }
}

function ListRow({ product, draft: typedDraft, adornment, refusal, columns, sales, countable, copy, scanHit, onAdvance, selecting, locked = false, canViewStock, canViewCounts, priceText, promotionRules, exchangeRate = 4100, costText, onOpenCost, t, onOpenProduct, picks, onPick, changedHere, onCount, onNote, onConfirmMoved, onCountEntered, lotCounts = false, loadLots, onLotCount, onSetCount, needReason, onClear, onClearLots, questionOpen, columnsSlot }: RowProps) {
  const tr = makeTr(t)
  const id = String(product.id)
  const counting = selecting && countable
  // Where dates cannot tell the whole story the row is counted as one total only: any figures typed on dates are not shown or judged.
  const oneTotal = lotCounts && countsByTotal(product, typedDraft)
  const draft = oneTotal && typedDraft && Object.keys(typedDraft.lots ?? {}).length ? { ...typedDraft, lots: undefined } : typedDraft
  // Nothing is ticked by default: a row has a draft only after a person typed a count or used the page's mark button.
  const selected = counting && draft?.selected === true
  const held = countable && rowHoldsAction({ id }, { drafts: draft ? { [id]: draft } : {}, selecting, picks, changedHere, rowRefusals: refusal ? { [id]: refusal } : undefined })
  const entry = parseCount(draft?.count ?? '')
  const stockKnown = canViewStock && finiteQuantity(product.quantity)
  // Per received date (ic_lot_counts): the popover also takes the dates. The row's box is always the product's total.
  const byBatch = counting && lotCounts && canViewStock && !!loadLots && !oneTotal
  // One signed difference per product: the typed total minus Now. Typed dates are checked against the total (countCheck), never added into it.
  const check = counting && lotCounts && lotTotals(draft?.lots).dates > 0 ? countCheck(product, draft) : null
  const difference = stockKnown && entry.kind === 'valid' ? Math.round((entry.value - (product.quantity as number)) * 10000) / 10000 : null
  const datesDiffer = check?.kind === 'done' && check.datesDiffer
  const differs = difference !== null && (difference !== 0 || datesDiffer)
  const needTotal = check?.kind === 'no_total'
  // A count that differs needs a reason. Without the stock field nothing differs for the page, so it shows no field and asks nothing.
  const reasonShown = counting && selected && differs
  const [reasonLeft, setReasonLeft] = useState(false)
  const reasonMissing = reasonShown && !draft?.note.trim() && (reasonLeft || !!needReason?.has(id))
  const datesWords = countCheckText(tr, check)
  const moment = momentOf(product.check_status, product.check_approval)
  const waiting = moment === 'waiting'
  const wants = (field: ListField) => columns.includes(field)
  const nowText = stockKnown ? String(product.quantity) : ''
  const waitingWord = tr('inventory_check_approval_pending', 'Attention!')
  const countLabel = `${tr('inventory_check_count', 'Count')}: ${product.name}`
  const unknownStock = <span className="inline-flex items-center">—<InfoHint text={tr('inventory_check_stock_unknown_hint', 'Stock is not known for this product right now.')} label={tr('inventory_check_stock_unknown_hint', 'Stock is not known for this product right now.')} className="ml-0.5" triggerClassName="inline-flex h-4 w-4 items-center justify-center rounded-full text-slate-400" /></span>
  const named = (field: ListField | SalesColumnKey, text: string = fieldLabel(field as ListField, tr)) => <span className={BELOW_SHEET_ONLY}>{text}</span>
  const statusRef = useRef<HTMLButtonElement | null>(null)

  const facts: Array<[ListField | SalesColumnKey, ReactNode]> = []
  if (wants('before')) {
    const before = moment === 'checked' && finiteQuantity(product.check_before) ? product.check_before : null
    facts.push(['before', before === null ? null : <span data-check-before>{named('before')} {before}</span>])
  }
  if (wants('now')) {
    const unit = finiteQuantity(product.quantity) ? String(product.unit ?? '').trim() : ''
    facts.push(['now', <span>{named('now')} {finiteQuantity(product.quantity) ? <StockQty qty={product.quantity} product={product} className="font-semibold tabular-nums" /> : unknownStock}{unit ? <span data-check-unit className="text-gray-500 max-sm:hidden dark:text-gray-400">{' '}{unit}</span> : null}{finiteQuantity(product.damaged_quantity) && product.damaged_quantity > 0 ? <>{' '}<span data-damaged className="inline-flex items-center rounded bg-amber-50 px-1.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-950/40 dark:text-amber-200" title={`${tr('inventory_check_held', 'Held')}: ${product.damaged_quantity}`}>{tr('inventory_check_held', 'Held')} {product.damaged_quantity}</span></> : null}</span>])
  }
  if (wants('counted')) {
    // Counted shows only while the count waits; it is amber when the count differed from the stock it was made against.
    const recorded = waiting && canViewCounts && finiteQuantity(product.check_counted_quantity) ? product.check_counted_quantity : null
    facts.push(['counted', recorded === null ? null : <span data-check-counted data-differed={product.check_status === 'issue' ? '' : undefined} className={product.check_status === 'issue' ? 'font-semibold text-amber-700 dark:text-amber-300' : undefined}>{named('counted')} {recorded}</span>])
  }
  let last: ReactNode = null
  if (wants('last')) {
    const who = product.check_by ? `@${product.check_by}` : ''
    const when = product.check_at ? fmtDateTime24(product.check_at) : ''
    last = who || when ? <span title={[who, when].filter(Boolean).join(' · ')}><span className="sr-only">{tr('inventory_check_last_checked', 'Last checked')} </span>{[who, when].filter(Boolean).join('\u00a0· ')}</span> : null
  }
  // A family heading carries no figure: its members need not all be on this page, so any sum here could be short.
  if (sales && !sales.folded) for (const key of sales.columns) {
    const heading = salesHeading(key, sales.days, tr)
    facts.push([key, product.is_group ? null : <span data-sales-cell={key} title={sales.range ? `${sales.range.from} – ${sales.range.to}` : undefined}>{named(key, heading)} {sales.text(product, key)}</span>])
  }
  // Too narrow for fixed columns: the same label + value pairs the row shows on a phone, under the name, so the name keeps its width.
  const foldedSales = sales?.folded && !product.is_group ? <span data-inventory-check-sales-folded className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] leading-relaxed text-gray-600 dark:text-gray-300">
    {sales.columns.map(key => <span key={key} data-cell={key}><span data-sales-cell={key} title={sales.range ? `${sales.range.from} – ${sales.range.to}` : undefined}>{salesHeading(key, sales.days, tr)} {sales.text(product, key)}</span></span>)}
  </span> : null

  // The one status icon: what was recorded, or what the unsubmitted draft will be. With a date beside it (the day of the count session the status came from; the full date and time in the tooltip).
  // A row that can be counted always has its icon (no recorded status yet reads as not checked): it is the way into the popover. A heading or an uncheckable row has none.
  const kind = rowStatusKind({ recorded: product.check_status, approval: product.check_approval, pending: product.check_pending === true, draft: counting ? draft : undefined, stock: stockKnown ? product.quantity : undefined, check }) ?? (counting ? 'not_checked' : null)
  // Only a draft, a waiting count and a count waiting for Fix stock have words; a checked or not-counted row's button is named by the product alone.
  const worded = kind !== null && kind !== 'checked' && kind !== 'not_checked' && kind !== 'in_check'
  const statusWords = kind && kind !== 'checked' ? tr(ROW_STATUS_WORDS[kind].key, ROW_STATUS_WORDS[kind].fallback) : ''
  const popoverWord = worded ? statusWords : undefined
  const statusGlyph = kind ? (() => { const { Icon, tone } = statusIconOf(kind); return <Icon className={`h-4 w-4 ${tone}`} aria-hidden="true" /> })() : null
  const openLabel = tr('inventory_check_open_count', 'Check and count: {name}').replace('{name}', product.name)
  const statusButtonClass = 'relative inline-flex h-full w-8 shrink-0 items-center justify-center rounded-l-lg border-0 bg-transparent hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 disabled:opacity-50 dark:hover:bg-zinc-800'
  const statusNode = kind === null || !counting ? null : <PortalMenu align="auto" menuClassName="!rounded-xl" closeOnContentClick={false} triggerWrapperClassName="h-full" closeAbove={tr('close', 'Close')} onOutsidePress={swallowDismissClick} hidden={questionOpen}
      trigger={<button ref={statusRef} type="button" data-check-action="status" data-check-status-kind={kind} aria-label={openLabel} title={popoverWord ?? openLabel} className={statusButtonClass}>{statusGlyph}</button>}
      content={({ closeMenu }) => <InventoryCheckCountPopover product={product} draft={draft} byBatch={byBatch} loadLots={loadLots} canViewStock={canViewStock} canViewCounts={canViewCounts} locked={locked} t={t} statusIcon={kind === 'in_check' || kind === 'pending' ? statusGlyph : null} statusText={popoverWord ?? product.name} statusWord={popoverWord}
        onClose={closeMenu} returnFocus={() => statusRef.current?.focus()} onAdvance={() => onAdvance(product.id)} onCount={onCount} onLotCount={(item, row, value) => onLotCount?.(item, row, value)} onClear={item => onClear?.(item)} onClearLots={item => onClearLots?.(item)} refused={!!refusal} onSet={onSetCount} />} />

  const barcode = product.barcode || product.sku
  const expiry = expiryBadge(product.next_expiry_date, product.expiry_alert_days)
  const expiryName = expiry ? expiry.tone === 'expired' ? tr('expired', 'Expired') : expiry.tone === 'soon' ? tr('expiring_soon', 'Expiring soon') : tr('expiry', 'Expiry') : ''
  // Brand and category are not on the row (owner, 24 Dec): a press opens the product, which shows both.
  // The prices follow the barcode on one wrapping line, as one group that never breaks inside. The VALUE carries the colour (the Products tones, ProductRowParts VALUE_TONE) and its name only invisibly:
  // sr-only text and a tooltip (owner, 17 Nov: drop the words "Selling price" and "Wholesale price", keep the values, highlighted).
  const money: Array<[string, ReactNode]> = []
  const prices = priceText ? priceFacts(product as unknown as Record<string, unknown>, promotionRules, exchangeRate) : null
  const priceFact = (key: 'selling' | 'wholesale', label: string, value: PriceMoney | null) => {
    if (value && priceText) money.push([key, <PriceValue data-price={key} tone={key} label={label} className="tabular-nums">{priceText(value.usd, value.khr ?? undefined)}</PriceValue>])
  }
  if (prices) {
    priceFact('selling', tr('selling_price', 'Selling price'), prices.selling)
    priceFact('wholesale', tr('wholesale_price', 'Wholesale price'), prices.wholesale)
    // The promotion is Products' own badge, squared here; its word is dropped like the others and kept for screen readers and the tooltip.
    if (prices.promotion && priceText) {
      const promotion = prices.promotion
      const promotionLabel = tr('promotion', 'Promotion')
      money.push(['promotion', <span data-price="promotion" className="[&>span:last-child]:rounded" title={promotionLabel}><span className="sr-only">{promotionLabel} </span><ProductDiscountBadge product={{}} promotion={{ active: true, applied_price_usd: promotion.usd }} fmtUSD={usd => priceText(usd, promotion.khr ?? undefined)} label="" /></span>])
    }
  }
  // Cost: only for a viewer who may see it AND only when the row carries it (the server sends it to nobody else). It is a button: the tap opens the calculated-cost float (the page owns it).
  const cost = costText && onOpenCost ? costFact(product as unknown as Record<string, unknown>) : null
  if (cost && costText && onOpenCost) {
    const costLabel = tr('label_cost', 'Cost price')
    money.push(['cost', <button type="button" data-price="cost" data-check-cost onClick={() => onOpenCost(product)} title={tr('cost_breakdown_title', 'Calculated cost price')} aria-label={`${costLabel}: ${tr('cost_breakdown_title', 'Calculated cost price')}`}
      className="inline-flex min-h-6 items-center rounded border-0 bg-transparent p-0 text-left decoration-dotted underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">
      <PriceValue tone="cost" className="tabular-nums">{cost.usd === null ? <CostValue value={null} fmt={value => costText(value)} t={key => tr(key, '')} /> : costText(cost.usd, cost.khr ?? undefined)}</PriceValue></button>])
  }
  const edge = moment ? MOMENT_EDGE[moment] : 'border-l-transparent'
  // A note the counter typed shows while the count waits; the server's own default sentence is never shown on the list, and a checked row has no note line.
  const note = waiting && product.check_note && product.check_note !== DEFAULT_COUNT_NOTE ? product.check_note : null
  const waitingTag = waiting ? <span data-check-waiting-tag className="whitespace-nowrap rounded bg-amber-50 px-0.5 text-[10px] font-semibold leading-4 text-amber-800 lg:hidden dark:bg-amber-950/40 dark:text-amber-200">{waitingWord}</span> : null
  const waitingPill = waiting ? <span data-check-waiting className="hidden items-center gap-1 lg:inline-flex rounded bg-amber-50 px-1.5 font-semibold text-amber-800 dark:bg-amber-950/40 dark:text-amber-200"><Hourglass className="h-3 w-3" aria-hidden="true" />{waitingWord}</span> : null

  // A press anywhere in the count box opens the count window at once (owner, 27 Dec): total, Reset and the dates. The keyboard still types straight into the box.
  function openCount(event: MouseEvent<HTMLElement>) {
    event.stopPropagation()
    const button = statusRef.current
    if (locked || !button || button.contains(event.target as Node) || button.getAttribute('aria-expanded') === 'true') return
    button.click()
  }
  function onCountKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || locked) return
    if (event.key === 'Enter') {
      event.preventDefault()
      if (byBatch) { statusRef.current?.click(); return }
      if (entry.kind === 'valid' && onCountEntered?.(product.id) !== true) onAdvance(product.id)
    } else if (event.key === 'Escape') { event.preventDefault(); if (!byBatch) onCount(product, '') }
  }

  // The whole row opens the detail (owner, 17 Nov: "can only click to view details of the product when clicked on image, can expand it"). It is focusable and Enter opens it; the keydown of a control inside bubbles here too, so only Enter ON the row counts.
  const openDetail = () => onOpenProduct(product)
  // In Issue mode a tap on the row ticks it, as in Products' select mode (the checkbox is a 44 px target, the row a bigger one); the image button still opens the product.
  const tickable = !!(picks && onPick && countable)
  const rowAction = tickable ? () => onPick(product) : openDetail
  // The row is a focus stop that opens the product on Enter and on a press: its name says what it does AND which product and status it is (a list item with no name is announced as nothing, and a bare
  // action label would hide the row's content). It stays a list item, not a button: the row holds real buttons and inputs of its own, and a button may not contain them.
  const rowOpenLabel = `${tickable ? '' : `${tr('open_product', 'Open product')}: `}${product.name}${waiting ? ` — ${waitingWord}` : ''}`
  function onRowKeyDown(event: KeyboardEvent<HTMLLIElement>) {
    if (event.key === 'Enter' && event.target === event.currentTarget && !event.nativeEvent?.isComposing) { event.preventDefault(); rowAction() }
  }

  return <li data-inventory-check-row={id} data-check-list-status={moment ?? undefined} data-selected={selected ? '' : undefined} data-unsaved={counting && draft ? '' : undefined} data-refused={refusal ? '' : undefined} data-scan-hit={scanHit ? '' : undefined}
    tabIndex={0} onClick={event => rowClickOpens(event, rowAction)} onKeyDown={onRowKeyDown} aria-label={rowOpenLabel}
    className={`list-row relative min-w-0 max-w-full cursor-pointer border-l-2 py-2 pl-2 pr-1 max-sm:py-1.5 ${columnsSlot ? COLUMNS_SLOT : ''} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 ${edge} ${held ? UNSAVED_ROW_CLASS : ''} ${scanHit ? 'rounded-sm ring-2 ring-primary-400 dark:ring-primary-300' : ''}`}>
    {/* A count waiting for an approver (ic_fix_stock) is shown ONCE on this surface: the status icon (the hourglass). The gutter mini tag of the review queue would repeat it. */}
    {/* One compact line where the width allows: the image keeps its square, the name takes the room, the status icon and the count input sit beside it. Below 640px it is a grid: the name and code line reach the
        right edge, and the icon and input sit beside the facts lines only. */}
    <div className={`flex min-w-0 items-center gap-2 max-lg:flex-wrap max-lg:gap-y-0.5 max-sm:grid max-sm:gap-y-0 ${picks && onPick && countable ? 'max-sm:grid-cols-[auto_auto_minmax(0,1fr)_auto]' : 'max-sm:grid-cols-[auto_minmax(0,1fr)_auto]'}`} data-inventory-check-main>
      {picks && onPick && countable ? <label className="inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center max-sm:row-span-2 lg:h-10 lg:w-10">
        <input type="checkbox" data-check-pick className="h-5 w-5 cursor-pointer accent-slate-800" checked={picks.has(Number(product.id))} aria-label={product.name} onChange={() => onPick(product)} />
      </label> : null}
      <span data-check-picture className="flex w-12 shrink-0 flex-col items-center gap-0.5 max-sm:row-span-2 max-sm:self-start lg:w-10">
      {waitingTag}
      <button type="button" tabIndex={-1} onClick={openDetail} data-check-image data-row-open className="relative block aspect-square h-12 w-12 shrink-0 overflow-hidden rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 lg:h-10 lg:w-10" aria-label={product.name} title={product.name}>
        <ProductImage src={product.image_path || undefined} alt="" className="absolute inset-0 h-full w-full rounded-lg object-cover" />
      </button>
      </span>
      <div className="min-w-0 flex-1 max-sm:contents lg:contents">
        <span className={`block min-w-0 max-sm:col-span-2 ${NAME_BOX}`} data-check-name>
          <span className="block min-w-0" {...copy(product.name)}><ProductNameRail name={product.name} className="text-xs font-semibold leading-5 text-gray-800 dark:text-gray-100" /></span>
          {barcode || money.length || adornment || expiry || waitingPill ? <span data-check-identity className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] leading-relaxed text-gray-500">
            {barcode ? <span {...copy(barcode)} className="break-all">{barcode}</span> : null}
            {money.length ? <span data-check-prices className="scroll-x-clean inline-flex max-w-full flex-nowrap items-center gap-x-1.5 whitespace-nowrap">{money.map(([key, node], index) => <Fragment key={key}>{index > 0 ? <span aria-hidden="true" className="text-gray-300 dark:text-gray-600">|</span> : null}{node}</Fragment>)}</span> : null}
            {adornment}{waitingPill}
            {expiry ? <span data-expiry={expiry.tone} title={`${expiryName}: ${expiry.full}`} className={`inline-flex items-center rounded px-1.5 font-semibold ${expiry.tone === 'expired' ? 'bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300' : expiry.tone === 'soon' ? 'bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200' : 'bg-gray-100 text-gray-600 dark:bg-zinc-800 dark:text-gray-300'}`}>{expiryName} {expiry.text}</span> : null}
          </span> : null}
          {foldedSales}
        </span>
        {/* Below the sheet width every fact draws its dot in its own left gap, and the list starts one gap left of a line that clips there: the first fact of any wrapped line shows none. */}
        <div data-check-facts className={`min-w-0 [clip-path:inset(-4px_0)] lg:contents ${counting ? '' : 'max-sm:col-span-2'} ${counting || facts.some(([, node]) => node !== null) ? '' : 'max-lg:hidden'}`}>
          <div className="-ml-3 mt-0.5 flex min-w-0 flex-wrap items-center gap-y-1 text-[11px] leading-relaxed text-gray-600 lg:contents lg:text-xs dark:text-gray-300" data-inventory-check-meta>
            {facts.map(([field, node]) => {
              if (node === null) return <span key={field} aria-hidden="true" data-cell={field} className={cellClass(field, true)} />
              return <span key={field} data-check-fact className={FACT_ITEM}><span data-cell={field} className={cellClass(field)}>{node}</span></span>
            })}
          </div>
        </div>
      </div>
      {wants('last') ? <span data-cell="last" data-check-last className={`${cellClass('last', last === null)} ${last === null ? '' : 'order-last min-w-0 text-[11px] leading-relaxed text-gray-600 max-lg:basis-full max-lg:whitespace-nowrap max-sm:row-start-3 max-sm:self-start lg:text-xs dark:text-gray-300'} ${counting ? 'max-sm:col-[1/-2]' : 'max-sm:col-span-full'}`}>{last}</span> : null}
      <div className={`flex shrink-0 items-center gap-1 max-sm:col-start-[-2] max-sm:row-span-2 max-sm:row-start-2 lg:contents ${counting ? '' : 'max-sm:hidden'}`} data-inventory-check-side>
        {selecting && !countable ? <span aria-hidden="true" data-cell="count-input" className={`hidden lg:block ${CELL_BOX.count} lg:shrink-0`} /> : null}
        {counting ? <span data-cell="count-input" className={`inline-flex items-center ${CELL_BOX.count} lg:shrink-0 lg:justify-end`}>
          <span data-count-box onClick={openCount} className={`relative inline-flex h-9 cursor-text items-center rounded-lg border bg-white before:absolute before:-inset-1 before:content-[''] focus-within:ring-2 focus-within:ring-blue-500 dark:bg-gray-900 ${entry.kind === 'invalid' || needTotal ? 'border-red-500' : differs ? 'border-amber-500' : kind && isDraftKind(kind) ? 'border-blue-400 dark:border-blue-600' : 'border-gray-300 dark:border-gray-600'}`}>
          {statusNode}
          <input data-check-count type="text" inputMode="decimal" autoComplete="off" value={draft?.count ?? ''} readOnly={locked} placeholder={nowText} aria-label={countLabel} aria-invalid={entry.kind === 'invalid' || needTotal ? true : undefined}
            className="relative h-full w-12 min-w-0 rounded-r-lg border-0 bg-transparent pl-0 pr-2 text-right text-xs tabular-nums focus-visible:outline-none read-only:opacity-60 lg:w-14"
            onChange={event => onCount(product, event.target.value)} onFocus={event => event.currentTarget.select()} onKeyDown={onCountKeyDown} />
          </span>
        </span> : null}
      </div>
    </div>
    {note ? <p className="mt-1 break-words text-xs leading-relaxed text-gray-600 lg:pl-12 dark:text-gray-300" data-check-note>{note}</p> : null}
    {reasonShown ? <label className="mt-1 flex min-w-0 items-center gap-2 text-xs text-amber-800 lg:pl-12 dark:text-amber-200" data-check-draft-note>
      {difference !== 0 ? <span data-check-difference className="shrink-0 font-semibold tabular-nums">{signedDelta(difference!)}</span> : null}
      {datesDiffer ? <span data-check-dates-differ className="shrink-0 font-semibold">{tr('inventory_check_dates_differ', 'Dates differ')}</span> : null}
      <input data-check-reason type="text" value={draft?.note ?? ''} maxLength={500} readOnly={locked} placeholder={`${tr('inventory_check_reason', 'Reason')} *`} aria-label={`${tr('inventory_check_reason', 'Reason')}: ${product.name}`}
        aria-required="true" aria-invalid={reasonMissing ? true : undefined} onBlur={() => setReasonLeft(true)}
        className={`lg:max-w-md ${reasonMissing ? INVALID_INPUT_CLASS : ''} h-11 min-w-0 flex-1 rounded-lg border border-gray-300 px-2 text-xs lg:h-9 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:border-gray-600 dark:bg-gray-900`} onChange={event => onNote(product, event.target.value)} />
    </label> : null}
    {counting && selected && needTotal ? <p data-check-need-total className="mt-1 text-xs font-semibold leading-relaxed text-red-700 lg:pl-12 dark:text-red-300">{tr('inventory_check_popover_total', 'Total')} *</p> : null}
    {counting && selected && datesWords ? <p data-check-dates-left className="mt-1 text-xs font-semibold leading-relaxed text-red-700 lg:pl-12 dark:text-red-300">{datesWords}</p> : null}
    {counting && (draft?.stockMoved || check?.kind === 'moved' || (selected && !!draft && seenIsNotNow(product, draft as { seen?: number | null }))) && stockKnown ? <p data-check-stock-moved className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-relaxed text-amber-800 lg:pl-12 dark:text-amber-200">
      <span>{tr('inventory_check_stock_now', 'Stock now {n}').replace('{n}', String(product.quantity))}</span>
      {onConfirmMoved ? <button type="button" data-check-confirm-moved className="min-h-11 rounded-lg border border-amber-500 bg-transparent px-3 text-xs font-semibold text-amber-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 lg:min-h-9 dark:text-amber-200" onClick={() => onConfirmMoved(product)}>{tr('inventory_check_count_is_right', 'Count is right')}</button> : null}
    </p> : null}
    {refusal ? <p role="alert" data-check-refusal className="ui-error-field mt-1 lg:ml-12"><Sentences text={refusal} /></p> : null}
    {entry.kind === 'invalid' ? <p role="alert" className="ui-error-field mt-1 lg:ml-12">{tr('inventory_check_invalid_count', 'Enter a valid non-negative quantity.')}</p> : null}
  </li>
}

export default function InventoryCheckListRows({ products, sections, drafts, adornments = {}, rowRefusals = {}, focusRequest, ...props }: InventoryCheckListRowsProps) {
  const columns = listColumns({ selecting: props.selecting, canViewStock: props.canViewStock, canViewCounts: props.canViewCounts })
  // Per received date (ic_lot_counts only): the entries' code starts loading when the list draws, so it is there before the first tap. With the switch off it is never requested.
  useEffect(() => { if (props.lotCounts && props.selecting) preloadLotEntries() }, [props.lotCounts, props.selecting])
  const listRef = useRef<HTMLUListElement | null>(null)
  const folded = useMeasureSalesFold(listRef, { fields: columns, sales: props.sales?.columns ?? [], picks: !!(props.picks && props.onPick), slot: !!props.columnsSlot, lastShown: typeof window !== 'undefined' && window.matchMedia('(min-width: 1280px)').matches })
  const sales = props.sales ? { ...props.sales, folded } : undefined
  const translate = props.t
  const copyTranslate = useCallback((key: string, fallback: string) => { const value = translate(key); return value && value !== key ? value : fallback }, [translate])
  const copy = useCopyFloat(copyTranslate)
  const rowElements = () => Array.from(listRef.current?.children ?? [])

  // A scan brings its row forward: scroll to the middle, ring it for 1.6s, focus its Count input or its check button. Nothing is entered.
  const [hitId, setHitId] = useState<string | null>(null)
  useEffect(() => {
    if (!focusRequest) return
    const id = String(focusRequest.id)
    const row = rowElements().find(element => element.getAttribute('data-inventory-check-row') === id)
    if (!row) return
    row.scrollIntoView({ block: 'center' })
    setHitId(id)
    const timer = setTimeout(() => setHitId(null), 1600)
    const field = focusRequest.target === 'count' ? row.querySelector<HTMLInputElement>('[data-check-count]') : focusRequest.target === 'action' ? row.querySelector<HTMLElement>('[data-check-action="status"]') : null
    field?.focus()
    return () => { clearTimeout(timer); setHitId(null) }
  }, [focusRequest?.token])

  // Enter in a Count input moves to the next row's Count input.
  const [advance, setAdvance] = useState<{ from: string; turn: number } | null>(null)
  const onAdvance = useCallback((id: InventoryCheckId) => setAdvance(previous => ({ from: String(id), turn: (previous?.turn ?? 0) + 1 })), [])
  useEffect(() => {
    if (!advance) return
    const rows = rowElements()
    const at = rows.findIndex(element => element.getAttribute('data-inventory-check-row') === advance.from)
    for (const row of at < 0 ? [] : rows.slice(at + 1)) {
      const input = row.querySelector<HTMLInputElement>('[data-check-count]')
      if (input) { input.focus(); input.select(); break }
    }
  }, [advance])

  const label = props.t('inventory_check_products')
  return <div className="min-w-0 max-w-full">
    <ul ref={listRef} className="list-frame min-w-0 max-w-full" aria-label={label && label !== 'inventory_check_products' ? label : 'Inventory checks'}>
      {(sections ?? [{ key: '', header: null, products }]).map(section => <Fragment key={section.key}>
        {section.header ? <li data-inventory-check-group={section.key} className="min-w-0 max-w-full border-b border-b-gray-200 bg-slate-100/90 px-2 py-1 dark:border-b-gray-700 dark:bg-slate-800/80">{section.header}</li> : null}
        {section.products.map(product => <ListRow key={product.id} product={product} draft={drafts[String(product.id)]} adornment={adornments[String(product.id)]} refusal={rowRefusals[String(product.id)]}
          columns={columns} copy={copy} scanHit={hitId === String(product.id)} onAdvance={onAdvance} {...props} sales={sales} countable={product.checkable !== false && !product.is_group} />)}
        {section.footer ? <li className="list-row min-w-0 px-2 py-0.5 text-[11px] leading-relaxed text-gray-500 dark:text-gray-400">{section.footer}</li> : null}
      </Fragment>)}
    </ul>
  </div>
}

// ---- The bar above the list --------------------------------------------------------------------------------------------------

export type InventoryCheckSelectionBarProps = {
  /** How many products on the list have a count (or an answer) that is not submitted yet. */
  selectedCount: number
  /** Nothing can be submitted yet: the reason, in words. */
  blocked: string
  busy: boolean
  /** A word for the main action when it is not Submit (Retry after an unconfirmed attempt). */
  submitLabel?: string
  onClear: () => void
  onSubmit: () => void
  /** false: a viewer who cannot count gets the date rail alone (no mark, clear or Submit). Default true. */
  counting?: boolean
  /** The dates products were last counted on, newest first, each with how many (the server's summary.days). Empty: no rail. */
  days?: ReadonlyArray<{ day: string; count?: number }>
  /** The chosen date ('YYYY-MM-DD'), or '' for every date. */
  checkedOn?: string
  /** A chip was tapped: its date, or '' for "All". Absent: no rail. */
  onCheckedOn?: (day: string) => void
  /** The list is changing: the chips wait like every other control. */
  daysDisabled?: boolean
  t: InventoryCheckTranslator
}

/**
 * The row of the page's counting actions: clear as an icon, the main action (Submit, which keeps its word and carries how many are counted as a pill), and in the space between them the DATE CHIPS
 * (owner, 17 Nov): "All" then each day products were last counted on, newest first, each with its count, in one rail that scrolls sideways (fades, drag, arrow keys; the chosen chip scrolls into view).
 * There is no select-all: nothing is ticked until a person answers a row. A viewer who cannot count still gets the chips.
 */
export function InventoryCheckSelectionBar({ selectedCount, blocked, busy, submitLabel, counting = true, days = [], checkedOn = '', onCheckedOn, daysDisabled = false, onClear, onSubmit, t }: InventoryCheckSelectionBarProps) {
  const tr = makeTr(t)
  const clear = tr('inventory_check_clear_selection', 'Clear selection')
  const submit = submitLabel || tr('inventory_check_submit', 'Submit')
  const countText = selectedCount > 0 ? tr('inventory_check_counted_rows', '{count} counted').replace('{count}', String(selectedCount)) : ''
  const dayTip = tr('inventory_check_day_tooltip', '{count} products last checked on {date}')
  const rail = days.length > 0 && onCheckedOn
    ? <ChipRail label={tr('inventory_check_days_label', 'Last checked on')} className="min-w-0 flex-1" data-inventory-check-days-rail>
      <RailChip selected={checkedOn === ''} disabled={daysDisabled} data-day-chip="" onClick={() => onCheckedOn('')}>{tr('all', 'All')}</RailChip>
      {days.map(entry => <RailChip key={entry.day} selected={checkedOn === entry.day} disabled={daysDisabled} data-day-chip={entry.day} title={entry.count === undefined ? dayLabel(entry.day) : dayTip.replace('{count}', String(entry.count)).replace('{date}', dayLabel(entry.day))} onClick={() => onCheckedOn(entry.day)}
        badge={entry.count === undefined ? undefined : <span className="tabular-nums opacity-70">{entry.count}</span>}>{dayLabel(entry.day)}</RailChip>)}
    </ChipRail>
    : <span className="min-w-0 flex-1" aria-hidden="true" />
  if (!counting && !(days.length > 0 && onCheckedOn)) return null
  return <div data-inventory-check-selection-bar className="flex min-w-0 items-center gap-1 pl-2">
    {rail}
    {counting ? <>
      {/* The count is announced as words for a screen reader; the sighted see the pill on Submit. */}
      <span data-selected-count aria-live="polite" className="sr-only">{countText}</span>
      {selectedCount > 0 ? <button type="button" data-selection-action="clear" className={rowIconButton} aria-label={clear} title={clear} disabled={busy} onClick={onClear}><X className="h-5 w-5" aria-hidden="true" /></button> : null}
      {blocked && selectedCount > 0 ? <InfoHint text={blocked} label={blocked} /> : null}
      <button type="button" data-selection-action="submit" className="btn-primary inline-flex min-h-11 shrink-0 items-center gap-1 px-3 text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-60 lg:min-h-10"
        aria-disabled={blocked || busy || selectedCount === 0 ? true : undefined} title={blocked || submit} onClick={() => { if (!blocked && !busy && selectedCount > 0) onSubmit() }}><Send className="h-4 w-4" aria-hidden="true" />{submit}
        {selectedCount > 0 ? <span data-selected-pill aria-hidden="true" className="rounded-full bg-white/25 px-1.5 text-[10px] font-semibold leading-relaxed tabular-nums">{selectedCount}</span> : null}</button>
    </> : null}
  </div>
}

/**
 * The bar of Issue mode (picking products for a count task): leave, clear the picks, and the one main action, Issue (icon + one word, with how many are picked as a pill).
 * With nothing picked the filters on screen are what is issued; with neither the button says why it cannot be used.
 */
export function InventoryCheckIssueBar({ pickedCount, blocked, busy, issueLabel, onExit, onClear, onIssue, t }: {
  pickedCount: number
  /** Why Issue cannot be used right now, in words (nothing chosen, too many products). */
  blocked: string
  busy: boolean
  /** A word for the main action when it is not Issue (Retry after an unconfirmed attempt). */
  issueLabel?: string
  onExit: () => void
  onClear: () => void
  onIssue: () => void
  t: InventoryCheckTranslator
}) {
  const tr = makeTr(t)
  const clear = tr('inventory_check_clear_selection', 'Clear selection')
  const exit = tr('cancel', 'Cancel')
  const issue = issueLabel || tr('inventory_check_task_issue', 'Issue')
  return <div data-inventory-check-issue-bar className="flex min-w-0 items-center gap-1 pl-2">
    <button type="button" data-issue-action="exit" className={rowIconButton} aria-label={exit} title={exit} disabled={busy} onClick={onExit}><ArrowLeft className="h-5 w-5" aria-hidden="true" /></button>
    {pickedCount > 0 ? <button type="button" data-issue-action="clear" className={rowIconButton} aria-label={clear} title={clear} disabled={busy} onClick={onClear}><X className="h-5 w-5" aria-hidden="true" /></button> : null}
    <span className="min-w-0 flex-1" aria-hidden="true" />
    {blocked ? <InfoHint text={blocked} label={blocked} /> : null}
    <button type="button" data-issue-action="issue" className="btn-primary inline-flex min-h-11 shrink-0 items-center gap-1 px-3 text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-60 lg:min-h-10"
      aria-label={pickedCount > 0 ? `${issue} (${pickedCount})` : issue} aria-disabled={blocked || busy ? true : undefined} title={blocked || issue} onClick={() => { if (!blocked && !busy) onIssue() }}><ClipboardPlus className="h-4 w-4" aria-hidden="true" />{issue}
      {pickedCount > 0 ? <span data-picked-pill aria-hidden="true" className="rounded-full bg-white/25 px-1.5 text-[10px] font-semibold leading-relaxed tabular-nums">{pickedCount}</span> : null}</button>
  </div>
}
