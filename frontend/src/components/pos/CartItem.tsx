import { useState } from 'react'
import Minus from 'lucide-react/dist/esm/icons/minus.js'
import Plus from 'lucide-react/dist/esm/icons/plus.js'
import { normalizePriceValue } from '../../utils/pricing.ts'
import { getKhmerTextProps } from '../../utils/scriptTypography.ts'
import { computeCartLineSavings } from './posCore.ts'
import AppSelect from '../shared/AppSelect'
import SoleBranchLabel from '../shared/SoleBranchLabel.tsx'
import ProductNameRail from '../shared/ProductNameRail.tsx'
import { branchCanSellNow } from '../../utils/branchRoles.ts'
import { promotionLabelText } from '../../utils/saleItemNameLayout.ts'

type Translate = (key: string) => string | undefined
type CurrencyFormatter = (value: number) => string
type MoneyKind = 'usd' | 'khr'
type ManualDiscountType = 'percent' | 'fixed'

interface CartLineItem {
  id: string | number
  cart_line_id?: string | number
  name: string
  quantity: number
  branch_id?: string | number | null
  price_mode?: string
  display_price_mode?: 'selling' | 'wholesale'
  product_discount_label?: string | null
  applied_price_usd: number
  applied_price_khr: number
  base_price_usd?: number
  base_price_khr?: number
  // Ordinary selling price, kept on every cart line regardless of price
  // mode (see POS.tsx's addToCart, which spreads the source product onto
  // the line) -- used only to show the "was $X, save $Y" comparison below
  // when a special price or promotion is in effect.
  selling_price_usd?: string | number
  selling_price_khr?: string | number
  // The wholesale price carried from the source product onto the line, so the
  // cart can still offer the tier-tag toggle after it's been deselected back to
  // a plain 'selling' line (the price stays put; only the marker flips). See
  // onToggleTierTag below. The special_price_* pair that used to sit here went
  // with the "VIP" tier the 2026-09-04 ruling deleted.
  wholesale_price_usd?: string | number
  wholesale_price_khr?: string | number
  manual_discount_type?: ManualDiscountType | null
  manual_discount_value?: number
  manual_discount_usd?: number
  // Present only when this line was added via the batch/lot picker (see
  // POS.tsx's addToCart) -- was captured on the line but never actually
  // rendered anywhere in the cart, so a batch-tracked sale looked
  // identical to a plain one until the receipt.
  batch_id?: number | string | null
  batch_label?: string | null
  batch_expiry_date?: string | null
  // 11.9: this line draws from a damaged lot (see POS.tsx addToCart) --
  // shown in amber so a damage sale reads differently from a plain one.
  damaged_lot_label?: string | null
}

interface BranchOption {
  id: string | number
  name: string
  is_default?: boolean
  // Explicit operational role; NULL before the identity backfill (the name decides).
  role?: string | null
  is_active?: boolean | number | null
}

interface CartItemProps {
  pricingQuote?: { total_usd: number; total_khr: number; manual_discount_usd: number }
  moneyPrecisionVersion?: 0 | 1
  item: CartLineItem
  branches: BranchOption[]
  t?: Translate
  onQtyChange: (lineId: string | number, quantity: number) => void
  /** The box was left empty or on a number that is not above 0: the old number stays. */
  onQtyRefused?: () => void
  onPriceChange: (lineId: string | number, kind: MoneyKind, value: string) => void
  onDiscountChange: (lineId: string | number, type: ManualDiscountType | null, value: string) => void
  onBranchChange: (lineId: string | number, branchId: string) => void
  // Flips a line's WHOLESALE marker on/off (user). It only toggles whether the
  // line is recorded/printed as that tier -- the price is never touched -- so
  // deselecting leaves the exact number in place and just stops the tag
  // printing on the receipt. Only offered on lines that carry a wholesale
  // price. The `tier` argument is gone with the 2026-09-04 ruling: with exactly
  // one tier left there is no longer another tier to switch TO, so POS.tsx's
  // toggleTierTag now takes only the line. That handler also stamps
  // wholesale_auto:false / wholesale_auto_optout:true on the line, which is
  // what stops the "wholesale above N units" automation from instantly
  // re-applying the tier the cashier just tapped off (without it this chip
  // would look broken on any line over the threshold).
  onToggleTierTag: (lineId: string | number) => void
  onRemove: (lineId: string | number) => void
  onShowDetails: () => void
  fmtUSD: CurrencyFormatter
  fmtKHR: CurrencyFormatter
  usdSymbol: string
  khrSymbol: string
  // Controlled by Settings' "Show Discount in Cart" toggle
  // (pos_show_item_discount). Defaults to true (undefined === shown) so
  // existing behavior doesn't regress for anyone who hasn't touched the
  // setting. Only affects the before/after comparison below -- the
  // special/promotion text label above always shows regardless, and the
  // manual per-item discount editor further down is never hidden by this.
  showItemDiscount?: boolean
}

function translate(t: Translate | undefined, key: string, fallback: string): string {
  return t?.(key) || fallback
}

export default function CartItem({
  item,
  branches,
  t,
  onQtyChange,
  onQtyRefused,
  onPriceChange,
  onDiscountChange,
  onBranchChange,
  onToggleTierTag,
  onRemove,
  onShowDetails,
  fmtUSD,
  fmtKHR,
  usdSymbol,
  khrSymbol,
  showItemDiscount = true,
  moneyPrecisionVersion = 0,
  pricingQuote,
}: CartItemProps) {
  const lineId = item.cart_line_id || item.id
  const [moneyDraft, setMoneyDraft] = useState<{ field: 'usd' | 'khr' | 'discount'; text: string; original: string } | null>(null)
  const beginMoneyEdit = (field: 'usd' | 'khr' | 'discount', value: number) => {
    if (moneyPrecisionVersion === 1) setMoneyDraft({ field, text: String(value), original: String(value) })
  }
  const commitMoneyEdit = () => {
    if (!moneyDraft) return
    const draft = moneyDraft; setMoneyDraft(null)
    if (draft.text === draft.original) return
    if (draft.field === 'discount') onDiscountChange(lineId, item.manual_discount_type ?? 'fixed', draft.text)
    else onPriceChange(lineId, draft.field, draft.text)
  }
  // The quantity is a draft while its box is open, so an emptied box on the way to a new number never reads as 0, which removes the line. A number above 0
  // is sent when the box is left or on Enter; anything else puts the old number back. A scan into the box ends as one number the stock check refuses.
  const [quantityDraft, setQuantityDraft] = useState<string | null>(null)
  const readQuantity = (text: string) => moneyPrecisionVersion === 1 ? Number(text) : Number.parseInt(text, 10)
  const commitQuantity = () => {
    if (quantityDraft === null) return
    setQuantityDraft(null)
    const quantity = readQuantity(quantityDraft)
    if (!(quantity > 0)) onQtyRefused?.()
    else if (quantity !== item.quantity) onQtyChange(lineId, quantity)
  }
  // On a tablet a touched button does not leave the box: plus and minus count from the number typed there.
  const stepQuantity = (step: number) => {
    const typed = readQuantity(quantityDraft ?? '')
    setQuantityDraft(null)
    onQtyChange(lineId, (typed > 0 ? typed : item.quantity) + step)
  }
  // Wholesale is the only discounted tier a line can be marked with since the
  // 2026-09-04 ruling deleted the "VIP" tier -- it was the wholesale price
  // misnamed, and migration 0111 moved its values into wholesale_price_*. The
  // chip is kept separate from `price_mode` so it stays visible (just
  // unhighlighted) after the marker is switched off, and it uses the shared
  // wholesale_price key so it matches the POS grid/detail sheet.
  const hasWholesalePrice = Number(item.wholesale_price_usd || 0) > 0 || Number(item.wholesale_price_khr || 0) > 0
  const wholesaleTagActive = (item.display_price_mode ?? item.price_mode) === 'wholesale'
  // Capped to the SAME 40 characters as the receipt and sale detail (see
  // promotionLabelText in utils/saleItemNameLayout) -- a merchant's own
  // promotion rule title has no length limit of its own, and this label sits
  // on one line beside the product name in the cart just like it does on the
  // printed receipt. The untruncated title stays reachable on the div's
  // title= below, so a long rule name is never a dead end.
  const promotionPriceLabel = item.product_discount_label
    ? promotionLabelText(item.product_discount_label)
    : translate(t, 'promotion_price', 'Discount price')
  const savings = showItemDiscount ? computeCartLineSavings(item) : null

  return (
    <div
      className="cursor-pointer border-b border-gray-100 px-3 py-2.5 last:border-0 hover:bg-gray-50 dark:border-gray-700 dark:hover:bg-gray-800/60"
      role="button"
      tabIndex={0}
      onClick={onShowDetails}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onShowDetails()
        }
      }}
      title={translate(t, 'details', 'Details')}
    >
      <div className="mb-2 flex items-start justify-between gap-1.5">
        <div className="mr-1 min-w-0 flex-1">
          <div {...getKhmerTextProps(item.name, 'leading-snug text-sm font-semibold text-gray-900 dark:text-white')}>
            <ProductNameRail name={item.name} />
          </div>
          {/* The Wholesale tier tag, an on/off toggle (user): default
              selected/highlighted; deselecting only unhighlights the chip and
              drops the tag from the receipt -- the price never changes. Shown
              on any line that carries a wholesale price so it can be
              re-selected after being switched off. stopPropagation so tapping a
              chip doesn't open the line's detail sheet (the whole row is a
              button). The VIP chip that sat beside this one is deleted by the
              2026-09-04 ruling, so wholesale is now the only tier mark; the
              "only one tier can be active at a time" rule it shared with VIP
              still holds because price_mode remains a single value. */}
          {hasWholesalePrice ? (
            <div className="mt-0.5 flex flex-wrap items-center gap-1">
              {hasWholesalePrice ? (
                <button
                  type="button"
                  aria-pressed={wholesaleTagActive}
                  onClick={(event) => { event.stopPropagation(); onToggleTierTag(lineId) }}
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold leading-none transition-colors ${
                    wholesaleTagActive
                      ? 'border-indigo-500 bg-indigo-500 text-white shadow-sm'
                      : 'border-indigo-300 bg-transparent text-indigo-500 opacity-60 hover:opacity-100 dark:border-indigo-700 dark:text-indigo-400'
                  }`}
                >
                  {translate(t, 'wholesale_price', 'Wholesale price')}
                </button>
              ) : null}
            </div>
          ) : null}
          {item.price_mode === 'promotion' ? (
            <div
              {...getKhmerTextProps(promotionPriceLabel, 'mt-0.5 text-[10px] font-semibold text-rose-600 dark:text-rose-300')}
              title={item.product_discount_label ? String(item.product_discount_label) : undefined}
            >
              {promotionPriceLabel}
            </div>
          ) : null}
          {savings?.active ? (
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] text-gray-400 line-through">{fmtUSD(savings.compare_at_usd)}</span>
              <span {...getKhmerTextProps(translate(t, 'pos_you_save', 'You save'), 'text-[10px] font-semibold text-emerald-600 dark:text-emerald-400')}>
                {translate(t, 'pos_you_save', 'You save')} {fmtUSD(savings.savings_usd)} ({savings.savings_percent}%)
              </span>
            </div>
          ) : null}
          {/* Batch/lot the line was sold from -- captured on the cart line
              since the batch picker (ProductDetailSheet.tsx) but never
              actually shown here before, so a batch-tracked sale looked
              no different from a plain one until the receipt printed. */}
          {item.batch_label ? (
            <div {...getKhmerTextProps(item.batch_label, 'mt-0.5 detail-scroll-text text-[10px] font-medium text-sky-600 dark:text-sky-400')} title={item.batch_label}>
              {item.batch_label}
            </div>
          ) : null}
          {item.damaged_lot_label ? (
            <div className="mt-0.5 detail-scroll-text text-[10px] font-medium text-orange-500 dark:text-orange-400" title={item.damaged_lot_label}>
              🟠 {item.damaged_lot_label}
            </div>
          ) : null}
        </div>
        {/* Branch selector merged into the title row (was its own
            full-width row below the title before) -- same info, one row
            instead of two, kept compact so it never crowds the title. */}
        <div className="flex flex-shrink-0 items-center gap-1" onClick={(event) => event.stopPropagation()}>
          {branches.length > 1 ? (
            <AppSelect
              className="w-[100px]"
              buttonClassName="min-h-7 w-full rounded-lg py-1 pl-2 pr-1 text-[11px]"
              value={item.branch_id || ''}
              onChange={(nextValue) => onBranchChange(lineId, nextValue)}
              ariaLabel={translate(t, 'select_branch_placeholder', 'Select branch')}
              options={[
                { value: '', label: translate(t, 'select_branch_placeholder', 'Select branch') },
                ...branches.map((branch) => ({
                  value: branch.id,
                  label: `${branch.name}${branch.is_default ? ' *' : ''}`,
                  disabled: !branchCanSellNow(branch),
                })),
              ]}
            />
          ) : branches.length === 1 ? (
            <SoleBranchLabel name={branches[0].name} label={translate(t, 'branch', 'Branch')} className="max-w-[100px] text-[11px] text-gray-500 dark:text-gray-400" />
          ) : null}
          <button
            type="button"
            onClick={() => onRemove(lineId)}
            className="px-1 text-base leading-none text-red-400 hover:text-red-600"
            title={translate(t, 'remove', 'Remove')}
            aria-label={translate(t, 'remove', 'Remove')}
          >
            x
          </button>
        </div>
      </div>

      <div className="mb-1.5 flex flex-wrap items-center gap-1.5" onClick={(event) => event.stopPropagation()}>
        <div className="flex flex-shrink-0 items-center overflow-hidden rounded-lg border border-gray-200 [@media(pointer:coarse)]:overflow-visible dark:border-gray-600">
          <button type="button" className="flex h-7 w-7 items-center justify-center rounded-l-[7px] text-sm text-gray-600 [--hit-x:0px] hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700" title={translate(t, 'decrease_quantity', 'Decrease quantity')} aria-label={translate(t, 'decrease_quantity', 'Decrease quantity')} onClick={() => stepQuantity(-1)}><Minus className="h-3.5 w-3.5" aria-hidden="true" /></button>
          <input
            className="w-10 border-x border-gray-200 bg-transparent py-1 text-center text-xs text-gray-900 dark:border-gray-600 dark:text-white"
            type="number"
            min={moneyPrecisionVersion === 1 ? '0' : '1'}
            step={moneyPrecisionVersion === 1 ? 'any' : '1'}
            aria-label={translate(t, 'quantity', 'Quantity')}
            data-pos-quantity
            value={quantityDraft ?? item.quantity}
            onChange={(event) => setQuantityDraft(event.target.value)}
            onBlur={commitQuantity}
            onKeyDown={(event) => { if (event.key !== 'Enter') return; event.preventDefault(); event.stopPropagation(); event.currentTarget.blur() }}
          />
          <button type="button" className="flex h-7 w-7 items-center justify-center rounded-r-[7px] text-sm text-gray-600 [--hit-x:0px] hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700" title={translate(t, 'increase_quantity', 'Increase quantity')} aria-label={translate(t, 'increase_quantity', 'Increase quantity')} onClick={() => stepQuantity(1)}><Plus className="h-3.5 w-3.5" aria-hidden="true" /></button>
        </div>
        {/* Z2: the price input shows the line's SELLING/base price and stays
            put when a discount is applied -- the discount reduces the line
            total below, never this field. Editing it sets the selling price
            (POS.tsx updatePrice re-applies any manual discount against it). */}
        <div className="relative min-w-[70px] flex-1">
          <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-xs text-gray-400">{usdSymbol}</span>
          <input
            className="input w-full py-1 pl-5 text-xs"
            type="number"
            step="any"
            value={moneyPrecisionVersion === 1 ? moneyDraft?.field === 'usd' ? moneyDraft.text : String(item.base_price_usd ?? item.applied_price_usd) : normalizePriceValue((item.base_price_usd ?? item.applied_price_usd) || 0).toFixed(2)}
            onFocus={() => beginMoneyEdit('usd', item.base_price_usd ?? item.applied_price_usd)}
            onChange={(event) => moneyPrecisionVersion === 1 ? setMoneyDraft(current => ({ field: 'usd', text: event.target.value, original: current?.original ?? String(item.base_price_usd ?? item.applied_price_usd) })) : onPriceChange(lineId, 'usd', event.target.value)}
            onBlur={commitMoneyEdit}
          />
        </div>
        <div className="relative min-w-[70px] flex-1">
          <input
            className="input w-full py-1 pr-5 text-xs"
            type="number"
            step="any"
            // KHR is a whole-riel currency everywhere else in the app --
            // showing 4100.00 here was the one decimal-riel holdout.
            value={moneyPrecisionVersion === 1 ? moneyDraft?.field === 'khr' ? moneyDraft.text : String(item.base_price_khr ?? item.applied_price_khr) : normalizePriceValue((item.base_price_khr ?? item.applied_price_khr) || 0).toFixed(0)}
            onFocus={() => beginMoneyEdit('khr', item.base_price_khr ?? item.applied_price_khr)}
            onChange={(event) => moneyPrecisionVersion === 1 ? setMoneyDraft(current => ({ field: 'khr', text: event.target.value, original: current?.original ?? String(item.base_price_khr ?? item.applied_price_khr) })) : onPriceChange(lineId, 'khr', event.target.value)}
            onBlur={commitMoneyEdit}
          />
          <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-xs text-gray-400">{khrSymbol}</span>
        </div>
      </div>

      <div className="mb-1.5 flex flex-wrap items-center gap-1.5" onClick={(event) => event.stopPropagation()}>
        <span className="flex-shrink-0 text-[11px] text-gray-400">{translate(t, 'discount', 'Discount')}</span>
        <div className="flex flex-shrink-0 overflow-hidden rounded-lg border border-gray-200 text-sm font-medium dark:border-gray-600">
          <button
            type="button"
            className={`min-w-[2.25rem] px-2.5 py-1 ${item.manual_discount_type === 'percent' ? 'bg-blue-600 text-white' : 'text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700'}`}
            onClick={() => onDiscountChange(lineId, 'percent', String(item.manual_discount_type === 'percent' ? item.manual_discount_value || 0 : 0))}
          >
            %
          </button>
          <button
            type="button"
            className={`min-w-[2.25rem] border-l border-gray-200 px-2.5 py-1 dark:border-gray-600 ${item.manual_discount_type === 'fixed' ? 'bg-blue-600 text-white' : 'text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700'}`}
            onClick={() => onDiscountChange(lineId, 'fixed', String(item.manual_discount_type === 'fixed' ? item.manual_discount_value || 0 : 0))}
          >
            {usdSymbol}
          </button>
        </div>
        <input
          className="input min-w-0 flex-1 py-1 text-xs"
          type="number"
          min="0"
          step="any"
          disabled={!item.manual_discount_type}
          placeholder={item.manual_discount_type === 'percent' ? '0%' : '0.00'}
          value={moneyPrecisionVersion === 1 && moneyDraft?.field === 'discount' ? moneyDraft.text : item.manual_discount_type ? String(item.manual_discount_value ?? '') : ''}
          onFocus={() => beginMoneyEdit('discount', item.manual_discount_value ?? 0)}
          onChange={(event) => moneyPrecisionVersion === 1 ? setMoneyDraft(current => ({ field: 'discount', text: event.target.value, original: current?.original ?? String(item.manual_discount_value ?? 0) })) : onDiscountChange(lineId, item.manual_discount_type ?? 'fixed', event.target.value)}
          onBlur={commitMoneyEdit}
        />
        {item.manual_discount_type ? (
          <button
            type="button"
            className="flex-shrink-0 px-1 text-[11px] text-gray-400 hover:text-red-500"
            onClick={() => onDiscountChange(lineId, null, '0')}
            title={translate(t, 'clear_discount', 'Clear discount')}
          >
            {translate(t, 'clear', 'Clear')}
          </button>
        ) : null}
      </div>

      <div className="flex items-baseline justify-between">
        <span className="text-xs text-gray-400">{translate(t, 'line', 'Line')}</span>
        <div className="text-right">
          <span className="text-sm font-bold text-blue-600">{moneyPrecisionVersion === 1 ? pricingQuote ? fmtUSD(pricingQuote.total_usd) : '—' : fmtUSD(item.applied_price_usd * item.quantity)}</span>
          {(moneyPrecisionVersion === 1 ? pricingQuote && pricingQuote.total_khr > 0 : item.applied_price_khr > 0) ? <div className="text-xs text-gray-400">{fmtKHR(moneyPrecisionVersion === 1 ? pricingQuote!.total_khr : item.applied_price_khr * item.quantity)}</div> : null}
          {(moneyPrecisionVersion === 1 ? pricingQuote?.manual_discount_usd : item.manual_discount_usd) ? (
            <div {...getKhmerTextProps(translate(t, 'discount', 'Discount'), 'text-[10px] font-medium text-amber-600 dark:text-amber-400')}>
              -{fmtUSD(moneyPrecisionVersion === 1 ? pricingQuote!.manual_discount_usd : (item.manual_discount_usd || 0) * item.quantity)} {translate(t, 'discount', 'discount')}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
