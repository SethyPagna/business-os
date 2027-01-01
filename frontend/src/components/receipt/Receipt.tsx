import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { priceText } from '../../utils/pricing.ts'
import { receiptRoundingDisplay } from '../../utils/receiptRoundingDisplay.ts'
import ArrowLeft from 'lucide-react/dist/esm/icons/arrow-left.js'
import FileText from 'lucide-react/dist/esm/icons/file-text.js'
import ImageDown from 'lucide-react/dist/esm/icons/image-down.js'
import Printer from 'lucide-react/dist/esm/icons/printer.js'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import Undo2 from 'lucide-react/dist/esm/icons/undo-2.js'
import MoreHorizontal from 'lucide-react/dist/esm/icons/more-horizontal.js'
import { useApp as useAppHook } from '../../AppContext.tsx'
import { fmtDateTime24 } from '../../utils/formatters.ts'
import { receiptDeliveryFigures, receiptLineFigures, receiptLineSavingsUsd } from '../../utils/receiptLineMath'
import { receiptTotalsFigures } from '../../utils/receiptTotals'
import { refundPartsText, storedRefundParts } from '../returns/helpers/refundPartsText.ts'
import { parseReceiptTemplate } from '../receipt-settings/template'
import { RECEIPT_LANGUAGE_OPTIONS } from '../receipt-settings/constants'
import { buildAppliedReceiptConfig, isReceiptCardPaper, receiptRenditionPrintSettings } from '../../utils/receiptAppliedConfig.ts'
import ReceiptQrCodes, { ReceiptPaymentQr, normalizeQrSocialLinksForReceipt, type ReceiptQrEntry } from './ReceiptQrCodes.tsx'
import ActionListMenu from './ActionListMenu.tsx'
import { useReceiptToolbarLevel } from './receiptToolbarFold.ts'
import InfoHint from '../shared/InfoHint.tsx'
import { RECEIPT_CONTRAST_ATTR, normalizeReceiptTextContrast } from '../../utils/receiptTextContrast.ts'
import { contactDisplayAddress, deliveryDisplayAddress } from '../contacts/contactOptionUtils.ts'
import {
  RECEIPT_ITEM_COLUMN_GAP_EM,
  RECEIPT_ITEM_NUMERIC_FONT_EM,
  RECEIPT_ROW_GRID_TEMPLATE,
  receiptItemGridTemplate,
  receiptSheetCardMaxWidth,
} from '../../utils/receiptItemColumns.ts'
import { promotionLabelText } from '../../utils/saleItemNameLayout.ts'
import { customerDisplayName as displayCustomerName, isAnonymousCustomerIdentity } from '../../utils/customerIdentity.ts'
import { openPrintPreviewWindow, printFrameReleased } from '../../utils/printSurface.ts'
import { scheduleIdleWarmup } from '../../utils/idleWarmup.ts'
import { isReceiptQrError, type ReceiptQrError } from '../../utils/receiptQrReadiness.ts'

type LanguageMode = 'en' | 'km' | 'both'
// PDF is a deterministic physical-size artifact. Unlike the HTML Print
// preview, its MediaBox cannot be re-laid out by Chrome when the selected
// printer advertises a different paper size (the driver may still scale it
// unless the operator selects Actual size).
type ReceiptExportMode = 'print' | 'pdf' | 'image'
type ReceiptLabelKey = keyof typeof LABELS.en
type ReceiptPrintModule = typeof import('../../utils/printReceipt')
type TranslateFn = (key: string) => string | undefined
type MoneyFormatter = (value: number | string) => string

interface ReceiptItem {
  pricing_snapshot_json?: string | null
  total_usd?: number | string | null
  total_khr?: number | string | null
  id?: number | string | null
  product_id?: number | string | null
  product_name?: string | null
  name?: string | null
  sku?: string | null
  quantity?: number | string | null
  applied_price_usd?: number | string | null
  applied_price_khr?: number | string | null
  price_usd?: number | string | null
  price_khr?: number | string | null
  price?: number | string | null
  // Z2: the line's selling/base price (before the manual discount) and any
  // product-level (promotion/special) cut, so the receipt can show the full
  // per-line discount (list − charged) as (-$x.xx).
  base_price_usd?: number | string | null
  base_price_khr?: number | string | null
  product_discount_usd?: number | string | null
  product_discount_khr?: number | string | null
  // The line's price tier -- comes straight through on the stored sale_items
  // row (the list query SELECTs si.*) and on the POS in-memory checkout
  // payload, so the receipt can print a small "Wholesale" tier tag beside the
  // item name. Absent or 'selling' -> no tag. Toggled per line in the cart, so
  // a deselected line arrives here as 'selling'. A legacy 'special' value also
  // prints the wholesale tag -- see the tierTag derivation below.
  price_mode?: string | null
  product_discount_label?: string | null
}

interface ReceiptSale {
  id?: number | string | null
  pricing_identity_bindings?: unknown
  money_precision_version?: number | null
  calculated_total_usd?: number | string | null
  rounding_adjustment_usd?: number | string | null
  receiptNumber?: string | null
  receipt_number?: string | null
  created_at?: string | number | Date | null
  items?: ReceiptItem[] | string | null
  exchange_rate?: number | string | null
  subtotal_usd?: number | string | null
  subtotal?: number | string | null
  discount_usd?: number | string | null
  discount?: number | string | null
  discount_khr?: number | string | null
  membership_discount_usd?: number | string | null
  membership_discount_khr?: number | string | null
  membership_points_redeemed?: number | string | null
  tax_usd?: number | string | null
  tax?: number | string | null
  tax_khr?: number | string | null
  delivery_fee_usd?: number | string | null
  delivery_fee_khr?: number | string | null
  // Who the fee fell on. Only ever meaningful with is_delivery: `store`
  // means the shop absorbed it and the customer was NOT charged, so it is
  // absent from total_usd. Anything else (including missing, which is the
  // column's default) means the customer paid it.
  delivery_fee_paid_by?: string | null
  total_usd?: number | string | null
  total?: number | string | null
  total_khr?: number | string | null
  amount_paid_usd?: number | string | null
  amount_paid?: number | string | null
  amount_paid_khr?: number | string | null
  change_usd?: number | string | null
  change_returned?: number | string | null
  change_khr?: number | string | null
  refund_usd?: number | string | null
  refund_khr?: number | string | null
  refund_payments?: string | null
  sale_status?: string | null
  cashier_name?: string | null
  payment_method?: string | null
  payment_details?: string | Array<{ method?: string | null; amount_usd?: number | string | null; amount_khr?: number | string | null }> | null
  customer_name?: string | null
  customer_phone?: string | null
  customer_address?: string | null
  customer_membership_number?: string | null
  customer_is_anonymous?: number | boolean | null
  is_delivery?: boolean | number | string | null
  delivery_contact_name?: string | null
  delivery_contact_phone?: string | null
  delivery_contact_address?: string | null
}

type ReceiptSettings = Record<string, unknown> & {
  business_name?: string
  business_address?: string
  business_phone?: string
  business_email?: string
  tax_id?: string
  license_number?: string
  receipt_footer?: string
  exchange_rate?: number | string
}

interface ReceiptProps {
  sale: ReceiptSale
  settings?: ReceiptSettings
  onClose: () => void
  // "also has the returns button right in the sales receipt directly" (user,
  // Sep 3 2026). Supplied by Sales.tsx only when the signed-in user holds
  // `returns:add`; omitted everywhere else (POS's post-sale receipt, the
  // Receipt Settings preview), so the action simply does not render there.
  onReturn?: () => void
  returnLabel?: string
  // Non-empty when the sale cannot be returned (cancelled / already fully
  // returned): the More list shows Return inert, with this reason under it.
  returnDisabledReason?: string
  _previewMode?: boolean
}

interface RowProps {
  label: ReactNode
  value: ReactNode
  subValue?: ReactNode
  bold?: boolean
  tone?: string
  breakAll?: boolean
}

const useApp = useAppHook as () => {
  fmtUSD: MoneyFormatter
  fmtKHR: MoneyFormatter
  khrSymbol: string
  t?: TranslateFn
  notify?: (message: unknown, type?: string) => void
}

let receiptPrintModulePromise: Promise<ReceiptPrintModule> | null = null

function loadReceiptPrintModule(): Promise<ReceiptPrintModule> {
  if (!receiptPrintModulePromise) {
    receiptPrintModulePromise = import('../../utils/printReceipt')
    // Not memoized on failure: the idle warm-up below runs this before any
    // tap, and a chunk fetch that failed then (offline for a moment) must not
    // make every later Print tap fail with it.
    receiptPrintModulePromise.catch(() => { receiptPrintModulePromise = null })
  }
  return receiptPrintModulePromise
}

function toNumber(value: number | string | null | undefined): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function stripEmoji(text: string): string
function stripEmoji<T>(text: T): T
function stripEmoji(text: unknown): unknown {
  if (typeof text !== 'string') return text
  return text.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FEFF}]/gu, '').replace(/\s{2,}/g, ' ').trim()
}

function parseItems(raw: ReceiptSale['items']): ReceiptItem[] {
  if (Array.isArray(raw)) return raw
  if (typeof raw !== 'string') return []
  try {
    const parsed = JSON.parse(raw || '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

// `refund_credit` marks the tender row that is an exchange's refund credit (not money handed over): the receipt names it, it is never printed as the cash method.
function parsePaymentDetails(raw: ReceiptSale['payment_details']): Array<{ method: string; amount_usd: number; amount_khr: number; refund_credit: boolean }> {
  const candidate = Array.isArray(raw) ? raw : (() => {
    if (typeof raw !== 'string') return []
    try { return JSON.parse(raw) } catch { return [] }
  })()
  if (!Array.isArray(candidate)) return []
  return candidate.map((detail) => ({
    method: String(detail?.method || '').trim(),
    amount_usd: toNumber(detail?.amount_usd),
    amount_khr: toNumber(detail?.amount_khr),
    refund_credit: (detail as { refund_credit?: unknown } | null)?.refund_credit === true,
  })).filter((detail) => detail.method && (detail.amount_usd > 0 || detail.amount_khr > 0))
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

function getReceiptPaperWidthMm(printSettings: { paperSize?: unknown; customWidth?: unknown }, fallback = 80): number {
  const paperSize = String(printSettings.paperSize || '').toLowerCase()
  if (paperSize === 'custom') return Math.max(40, Number.parseFloat(String(printSettings.customWidth || fallback)) || fallback)
  if (paperSize === '58mm') return 58
  if (paperSize === '72mm') return 72
  if (paperSize === '80mm') return 80
  if (paperSize === '80x50mm') return 80
  if (paperSize === 'a4') return 210
  if (paperSize === 'letter') return 216
  return Math.max(40, fallback)
}

const LABELS = {
  en: {
    receipt: 'RECEIPT',
    receiptNum: 'Receipt #:',
    date: 'Date:',
    cashier: 'Cashier:',
    payment: 'Payment:',
    status: 'Status:',
    customer: 'Customer:',
    phone: 'Phone:',
    address: 'Address:',
    membership: 'Membership:',
    delivery: 'Delivery Fee:',
    free: 'Free',
    driver: 'Delivery:',
    subtotal: 'Subtotal:',
    discount: 'Discount:',
    membershipDiscount: 'Membership discount:',
    pointsRedeemed: 'Points redeemed:',
    tax: 'Tax:',
    total: 'TOTAL',
    netTotal: 'Net total:',
    paid: 'Paid:',
    balanceDue: 'Balance due:',
    change: 'Change:',
    refunded: 'Refunded:',
    refundPaidWith: 'Paid back with:',
    thankYou: 'Thank you for your patronage!',
    qty: 'Qty',
    item: 'Item',
    unitPrice: 'Price',
    lineTotal: 'Total',
    itemDiscount: 'Item Discount:',
    totalDiscount: 'Total Discount:',
    visitWebsite: 'Visit our website',
    followUs: 'Follow us',
    taxId: 'Tax ID:',
    licenseNumber: 'Licence No:',
    receivedPayment: 'Received payment',
    refundCredit: 'Refund credit',
  },
  km: {
    receipt: 'បង្កាន់ដៃ',
    receiptNum: 'លេខបង្កាន់ដៃ:',
    date: 'កាលបរិច្ឆេទ:',
    cashier: 'អ្នកគិតលុយ:',
    payment: 'ការទូទាត់:',
    status: 'ស្ថានភាព:',
    customer: 'អតិថិជន:',
    phone: 'ទូរស័ព្ទ:',
    address: 'អាសយដ្ឋាន:',
    membership: 'លេខសមាជិក:',
    delivery: 'ថ្លៃដឹក:',
    free: 'ឥតគិតថ្លៃ',
    driver: 'ដឹកជញ្ជូន:',
    subtotal: 'សរុបរង:',
    discount: 'បញ្ចុះតម្លៃ:',
    membershipDiscount: 'បញ្ចុះតម្លៃសមាជិក:',
    pointsRedeemed: 'ពិន្ទុបានប្រើ:',
    tax: 'ពន្ធ:',
    total: 'សរុប',
    netTotal: 'សរុបសុទ្ធ:',
    paid: 'បានបង់:',
    balanceDue: 'នៅជំពាក់:',
    change: 'ប្រាក់អាប់:',
    refunded: 'បានសងវិញ:',
    refundPaidWith: 'សងវិញតាម:',
    thankYou: 'សូមអរគុណសម្រាប់ការទិញទំនិញ!',
    qty: 'ចំនួន',
    item: 'ទំនិញ',
    unitPrice: 'តម្លៃ',
    lineTotal: 'សរុប',
    itemDiscount: 'សរុបបញ្ចុះលើទំនិញ:',
    totalDiscount: 'សរុបបញ្ចុះតម្លៃ:',
    visitWebsite: 'ទស្សនាគេហទំព័ររបស់យើង',
    followUs: 'តាមដានពួកយើង',
    taxId: 'លេខអត្តសញ្ញាណកម្មពន្ធ:',
    licenseNumber: 'លេខអាជ្ញាបណ្ណ:',
    receivedPayment: 'បានទទួលប្រាក់',
    refundCredit: 'ប្រាក់សងវិញ',
  },
}

const RECEIPT_KHMER_LABELS = LABELS.km satisfies Record<ReceiptLabelKey, string>

function stripTrailingColon(value: string): string {
  return value.endsWith(':') ? value.slice(0, -1) : value
}

function labelFor(mode: LanguageMode, key: ReceiptLabelKey): string {
  if (mode === 'km') return RECEIPT_KHMER_LABELS[key]
  if (mode !== 'both') return LABELS.en[key]
  // Bilingual labels: join the Khmer/English terms with a single trailing
  // colon instead of concatenating two colon-terminated strings (which
  // produced "Receipt #: / លេខបង្កាន់ដៃ:" -- two colons for one label).
  // Khmer comes FIRST (user, Sep 3 2026): the shop's customers read Khmer,
  // English is the secondary reading, so "លេខបង្កាន់ដៃ / Receipt #:".
  const enLabel = LABELS.en[key]
  const kmLabel = RECEIPT_KHMER_LABELS[key]
  const endsWithColon = enLabel.endsWith(':')
  return `${stripTrailingColon(kmLabel)} / ${stripTrailingColon(enLabel)}${endsWithColon ? ':' : ''}`
}

function Row({ label, value, subValue, bold = false, tone = '', breakAll = false }: RowProps) {
  return (
    // The value track comes from utils/receiptItemColumns, the ONE place that
    // owns the receipt's grid geometry, so printReceipt.ts's paper re-layout
    // cannot drift from what the screen shows (it carried 4.25rem against this
    // row's 4.6rem). `em`, not `rem`: a receipt printed at 9px must not pay a
    // 16px-rooted value column.
    <div data-receipt-line="true" style={{ gridTemplateColumns: RECEIPT_ROW_GRID_TEMPLATE }} className={`my-1 grid items-start gap-x-3 gap-y-1 ${tone}`}>
      <span className={`min-w-0 overflow-visible whitespace-normal break-words pr-1 leading-snug ${bold ? 'font-semibold' : ''}`}>{label}</span>
      {/* `breakAll` is for identifiers: a receipt number has no spaces to
          wrap at, so on a narrow paper width (or a phone) `break-words`
          alone can leave it overflowing the column. It must wrap onto a
          second line -- never clip, never scroll. Every other structured
          value may also wrap when its complete token is wider than the value
          track. `overflow-wrap:anywhere` makes that width pressure visible to
          grid sizing; the printable clone then grows its implicit row. */}
      <div className={`min-w-0 whitespace-normal text-right leading-snug [overflow-wrap:anywhere] ${breakAll ? 'break-all' : 'break-words'}`}>
        <div className={`${bold ? 'font-semibold' : ''}`}>{value}</div>
        {subValue ? <div className="whitespace-normal break-words text-[10px] text-gray-500 [overflow-wrap:anywhere]">{subValue}</div> : null}
      </div>
    </div>
  )
}

export default function Receipt({ sale, settings = {}, onClose, onReturn, returnLabel, returnDisabledReason = '', _previewMode }: ReceiptProps) {
  const { fmtUSD, fmtKHR, khrSymbol, t, notify } = useApp()
  const printRef = useRef<HTMLDivElement | null>(null)
  const compactPrintRef = useRef<HTMLDivElement | null>(null)
  const appliedConfig = useMemo(() => buildAppliedReceiptConfig({ settings }), [settings])
  const tpl = parseReceiptTemplate(appliedConfig.serializedTemplate)
  const appliedPrintSettings = appliedConfig.printSettings
  // Two independent controls, kept side by side rather than one replacing
  // the other. highContrastBold is the older per-print switch: it darkens and
  // BOLDS, and thickens dividers. text_contrast = maximum is the newer
  // root-level switch: it forces pure black on every descendant including
  // borders, and never touches weight. A weak-ink thermal printer wants both.
  const highContrastBold = appliedPrintSettings.highContrastBold
  // Text contrast: ONE root-level switch (styles/main.css's
  // `[data-receipt-contrast="maximum"] *` override does the rest -- forcing
  // every descendant's color/opacity/border-color, never font size/weight).
  // Applied to every shell wrapper below so it covers the on-screen preview,
  // the interactive receipt view, and -- because printReceipt.ts bakes
  // computed styles into the print/PDF/image export clones from this live,
  // already-styled DOM -- the printed and exported receipt too.
  const contrastMode = normalizeReceiptTextContrast(tpl.text_contrast)
  const contrastAttrs = { [RECEIPT_CONTRAST_ATTR]: contrastMode }
  const contrastTextColor = contrastMode === 'maximum' ? '#000000' : undefined
  const compactSalesReceipt = tpl.sales_receipt_enabled === true || isReceiptCardPaper(appliedPrintSettings)
  // B5: enabling the 80x50 card must not make the FULL receipt unreachable
  // -- with it on, BOTH renditions preview and Print offers BOTH sizes, each
  // with its own print settings (receiptRenditionPrintSettings).
  const compactPrintSettings = receiptRenditionPrintSettings(appliedPrintSettings, 'card')
  const fullPrintSettings = receiptRenditionPrintSettings(appliedPrintSettings, 'full')
  const effectivePrintSettings = compactSalesReceipt ? compactPrintSettings : appliedPrintSettings
  const receiptWidthMm = getReceiptPaperWidthMm(effectivePrintSettings, tpl.width || 80)
  const fullReceiptWidthMm = getReceiptPaperWidthMm(fullPrintSettings, tpl.width || 80)
  const [lang, setLang] = useState<LanguageMode>((tpl.receipt_language as LanguageMode) || 'en')
  const [pdfBusy, setPdfBusy] = useState<ReceiptExportMode | ''>('')
  // Q13: true while the running export waits for a QR code; the busy control
  // then says so and offers Cancel, which aborts this controller.
  const [waitingForQr, setWaitingForQr] = useState(false)
  const exportAbortRef = useRef<AbortController | null>(null)
  useEffect(() => () => exportAbortRef.current?.abort(), [])
  const returnText = returnLabel || t?.('return') || 'Return'
  const { rowRef, level } = useReceiptToolbarLevel([
    t?.('back'), t?.('print'), t?.('receipt_image_short'), t?.('english'), t?.('khmer'), t?.('both'),
    compactSalesReceipt, onReturn ? returnText : '', returnDisabledReason !== '',
  ].join('|'))

  useEffect(() => {
    if (_previewMode) setLang((tpl.receipt_language as LanguageMode) || 'en')
  }, [_previewMode, tpl.receipt_language])

  // Prepare ahead (I8, Sep 26 2026): a mounted receipt is about to be printed,
  // so fetch the print chunk while the browser is idle instead of inside the
  // tap. Only the import is warmed -- the preview window is still opened
  // synchronously in the tap (exportReceiptPdf), which iOS requires. The QR
  // images are generated by the QR tiles as this preview mounts.
  useEffect(() => scheduleIdleWarmup(() => loadReceiptPrintModule()), [])

  const em = (text: string): string => (tpl.show_emojis === false ? stripEmoji(text) : text)
  const items = useMemo(() => parseItems(sale.items), [sale.items])
  const paymentDetails = useMemo(() => parsePaymentDetails(sale.payment_details), [sale.payment_details])
  const paymentMethodText = useMemo(() => {
    const detailMethods = Array.from(new Set(paymentDetails.map((detail) => detail.refund_credit ? labelFor(lang, 'refundCredit') : detail.method)))
    return detailMethods.join(' + ') || String(sale.payment_method || '').trim() || 'Cash'
  }, [paymentDetails, sale.payment_method, lang])
  const rNum = sale.receiptNumber || sale.receipt_number || 'Receipt'
  const createdAt = sale.created_at
  // Route every supported timestamp shape through the shared formatter:
  // Date objects, epoch numbers, ISO values, and SQLite's timezone-less UTC
  // all resolve to the same dd/mm/yyyy HH:mm Phnom Penh wall clock.
  const dateStr = fmtDateTime24(createdAt || new Date())
  const showItemDiscount = tpl.show_item_discount !== false
  // ONE derivation of this sale's money column, shared with the admin sale
  // detail (utils/receiptTotals.ts). Each surface used to read the raw row
  // for itself, with its own `?? sale.total` coalescing, which is how they
  // came to disagree about who paid the delivery fee, about what a refund
  // does to the Total, and about whether riel counts as payment.
  // receiptTotals.test.ts asserts the printed column reconciles to
  // sale.total_usd on real fixtures rather than a reader trusting that it does.
  //
  // The composition lines below are spelled out as receiptLineMath.test.ts
  // pins them (Sep 4 2026); their inputs come from the shared read so the two
  // surfaces cannot drift on the same row.
  // The sale's own rate only (owner rule, 24 Sep 2026): today's Settings rate
  // never reaches a printed or reprinted sale.
  const totals = useMemo(() => receiptTotalsFigures(sale, { showItemDiscount }), [sale, showItemDiscount])
  const roundingDisplay = totals.calculatedTotalUsd === null ? null : receiptRoundingDisplay(totals.roundingAdjustmentUsd, fmtUSD)
  const exchangeRate = totals.exchangeRate
  const subtotalUsd = totals.subtotalUsd
  const discountUsd = totals.discountUsd
  const discountKhr = totals.discountKhr
  const membershipDiscountUsd = totals.membershipDiscountUsd
  const membershipDiscountKhr = totals.membershipDiscountKhr
  const membershipPointsRedeemed = toNumber(sale.membership_points_redeemed)
  const taxUsd = totals.taxUsd
  const taxKhr = totals.taxKhr
  const delivery = receiptDeliveryFigures(sale, exchangeRate)
  const deliveryFeeUsd = delivery.faceUsd
  const deliveryFeeKhr = delivery.faceKhr
  const deliveryPaidByStore = delivery.printsAsFree
  // The owner's rule (Sep 4 2026): a line prints its SELLING price, and every
  // discount is carried in the Discount row -- "selling price (-discount)",
  // not "discounted price (-discount)".
  //
  // sales.subtotal_usd is the sum of CHARGED line totals, so before this the
  // per-line cut appeared beside its line and then vanished: Subtotal already
  // had it removed and Discount never mentioned it. Production carries 24,085
  // such lines across 11,974 sales and $99,534.40 of discount the totals never
  // showed.
  //
  // Both displayed figures move by the SAME amount, so the total is provably
  // unchanged: (subtotal + savings) - (discount + savings) = subtotal - total.
  // That is what lets every historical receipt reprint to the same money, and
  // it is why nothing here touches sale.total_usd or the tax base.
  //
  // Every per-line cut on the sale. It is printed on its OWN row (Item
  // Discount, per the owner’s Sep-4 photo) rather than folded into Subtotal
  // and Discount, so it is named rather than merely included -- and, unlike
  // before the Sep-4 line fix, it can no longer vanish from the totals.
  const lineSavingsUsd = receiptLineSavingsUsd(items.filter(item => totals.moneyPrecisionVersion === 1 || (item.applied_price_usd !== null && item.total_usd !== null)), showItemDiscount, exchangeRate, totals.moneyPrecisionVersion, sale)
  // The lines now print their NET totals, so their sum IS sales.subtotal_usd
  // and Subtotal needs no adjustment. Discount goes back to meaning the
  // order-level cut alone.
  const displayedSubtotalUsd = subtotalUsd
  const displayedDiscountUsd = discountUsd
  const displayedDiscountKhr = discountKhr
  // Every cut on the sale in one figure: per line, order-level, and the
  // membership tier. This is the owner’s "total discount". A RECAP of rows
  // printed above it, never a further subtraction: subtotal_usd already
  // excludes the per-line cut, and the Total below already has the other two
  // taken off. receiptTotals.test.ts states the size of that gap.
  const totalDiscountUsd = lineSavingsUsd + discountUsd + membershipDiscountUsd
  // The item table’s column track, defined ONCE -- in
  // utils/receiptItemColumns, which printReceipt.ts reads for the paper
  // re-layout too -- so the header, the rows and the export cannot drift
  // apart. Four columns by default (item, qty, price, total), three when a
  // shop turns the price column off.
  //
  // N33 (owner, Sep 6 2026): "for the items, qty, price, total make them
  // compact... especially name, it is being pushed two rows." See that
  // module's header for the two causes -- `auto` money tracks taking their
  // max-content width, and `rem` sizing that ignored the receipt's own font
  // size -- and why fit-content in em fixes both.
  const showUnitPriceCol = tpl.show_item_unit_price !== false
  const itemGridStyle: CSSProperties = {
    gridTemplateColumns: receiptItemGridTemplate(showUnitPriceCol),
    columnGap: `${RECEIPT_ITEM_COLUMN_GAP_EM}em`,
  }
  // Qty, Price and Total print a touch smaller than the product name: the
  // name is what a customer reads, the figures only have to be legible.
  const itemNumericStyle: CSSProperties = { fontSize: `${RECEIPT_ITEM_NUMERIC_FONT_EM}em` }
  const totalUsd = toNumber(sale.total_usd ?? sale.total)
  const totalKhr = totals.totalKhr
  const paidUsd = totals.paidUsd
  const paidKhr = totals.paidKhr
  const changeUsd = totals.changeUsd
  const changeKhr = totals.changeKhr
  const refundUsd = totals.refundUsd
  const refundKhr = totals.refundKhr
  const refundPaidWith = refundPartsText(storedRefundParts(sale.refund_payments), fmtUSD, fmtKHR)
  // A return is a later event against the sale, so total_usd does not net it:
  // the refund prints BELOW the Total with the net beneath it, or the minus
  // sign describes a subtraction no printed row ever makes.
  const netTotalUsd = totals.netTotalUsd
  const netTotalKhr = totals.netTotalKhr
  // Still owed. A cancelled sale owes nothing; riel tendered counts as
  // payment, converted at the rate the sale was booked at (receiptTotals.ts).
  const outstandingUsd = String(sale.sale_status || '') === 'cancelled' ? 0 : totals.outstandingUsd
  const outstandingKhr = outstandingUsd > 0 ? totals.outstandingKhr : 0
  const actualFont =
    lang === 'km' || lang === 'both'
      ? `"Khmer OS", "Noto Sans Khmer", "Segoe UI", sans-serif`
      : tpl.font_family === 'serif'
        ? 'Georgia, "Times New Roman", serif'
        : tpl.font_family === 'sans'
          ? 'system-ui, -apple-system, sans-serif'
          : '"Courier New", Courier, monospace'
  const fs = tpl.font_size || 12
  const divider = (tpl.line_char || '-').repeat(28)
  const headerDivider = (tpl.header_separator || '=').repeat(28)
  const footerDivider = (tpl.footer_separator || '-').repeat(28)
  const headerAlignClass = tpl.align_header === 'left' ? 'text-left' : tpl.align_header === 'right' ? 'text-right' : 'text-center'

  // The rate, as the owner asked for it: the bare value, no label. Empty
  // when the template hides it, which is also what decides whether the
  // cashier row carries it at all.
  const exchangeRateText = tpl.show_exchange_rate ? `1 USD = ${Number(exchangeRate).toLocaleString()} ${khrSymbol}` : ''
  const showMembershipId = tpl.show_customer_membership !== false
  const customerIsAnonymous = isAnonymousCustomerIdentity(sale)
  const customerDisplayName = displayCustomerName(sale, lang === 'km' ? 'អតិថិជនទូទៅ' : 'General')
  // N21: sales.customer_address may hold the Contact Options JSON that was
  // snapshotted raw out of customers.address. Rendering it through the shared
  // kernel (contactOptionUtils.ts, twinned in cloudflare/src/lib/contactOptions.ts)
  // is what stops the receipt printing "[]" -- and gating the section on the
  // RESOLVED value stops a row that resolves to nothing forcing an empty
  // customer block onto the paper.
  const customerAddress = contactDisplayAddress(sale.customer_address)
  const hasCustomer = customerDisplayName || sale.customer_phone || customerAddress || (!customerIsAnonymous && showMembershipId && sale.customer_membership_number)
  const deliveryAddress = deliveryDisplayAddress(sale.delivery_contact_address)
  const showDeliveryAddress = tpl.delivery_show_address !== false && !!deliveryAddress
  const hasDelivery = !!sale.is_delivery && (sale.delivery_contact_name || sale.delivery_contact_phone || deliveryAddress)
  const showDeliveryContactSection = tpl.delivery_show_contact !== false
  const showDeliveryDriverName = showDeliveryContactSection && tpl.delivery_show_driver_name !== false
  const showDeliveryDriverPhone = showDeliveryContactSection && tpl.delivery_show_driver_phone !== false
  // With the fee heading gone the section is nothing but its driver rows, so
  // it must not render when every one of them is switched off -- an empty
  // block still prints its dashed rule, and a divider with nothing under it
  // is exactly the kind of stray line the owner is asking us to remove.
  const hasDeliveryContactRows = Boolean(
    (showDeliveryDriverName && sale.delivery_contact_name)
    || (showDeliveryDriverPhone && sale.delivery_contact_phone)
    || (showDeliveryContactSection && showDeliveryAddress),
  )

  const sectionMap: Record<string, ReactNode> = {
    header: (
      <div key="header">
        {tpl.custom_header ? <div data-receipt-line="true" className={`${headerAlignClass} font-semibold`}>{em(tpl.custom_header)}</div> : null}
        {tpl.show_business_name && settings?.business_name ? <div data-receipt-line="true" className={`${headerAlignClass} break-words text-lg font-bold`}>{settings.business_name}</div> : null}
        {tpl.show_address && settings?.business_address ? <div data-receipt-line="true" className={`${headerAlignClass} break-words text-[11px]`}>{settings.business_address}</div> : null}
        {tpl.show_phone && settings?.business_phone ? <div data-receipt-line="true" className={`${headerAlignClass} break-words text-[11px]`}>{settings.business_phone}</div> : null}
        {tpl.show_email && settings?.business_email ? <div data-receipt-line="true" className={`${headerAlignClass} break-all text-[11px]`}>{settings.business_email}</div> : null}
        {tpl.show_tax_id && settings?.tax_id ? <div data-receipt-line="true" className={`${headerAlignClass} break-words text-[11px]`}>{labelFor(lang, 'taxId')} {settings.tax_id}</div> : null}
        {tpl.show_license_number && settings?.license_number ? <div data-receipt-line="true" className={`${headerAlignClass} break-words text-[11px]`}>{labelFor(lang, 'licenseNumber')} {String(settings.license_number)}</div> : null}
        <div data-receipt-line="true" data-receipt-align="center" className="my-1 text-center text-[11px] text-gray-500">{headerDivider}</div>
      </div>
    ),
    order_info: (
      <div key="order_info">
        {tpl.show_receipt_number ? <Row label={labelFor(lang, 'receiptNum')} value={rNum} bold breakAll /> : null}
        {tpl.show_date ? <Row label={labelFor(lang, 'date')} value={dateStr} /> : null}
        {/* N33 (owner, Sep 6 2026, reading a printed 80mm receipt): "the
            exchange rate just show the rate, no need 'Exchange Rate: n' just
            'n' ... and merge into same row as cashier." So the rate is no
            longer a labelled row of its own -- it rides the cashier row as a
            bare value, which is also one printed line fewer on the roll. With
            the cashier row switched off it still prints, unlabelled, so
            hiding the cashier cannot silently take the rate with it. */}
        {tpl.show_cashier || exchangeRateText ? (
          <Row
            label={tpl.show_cashier ? labelFor(lang, 'cashier') : ''}
            value={tpl.show_cashier ? (
              <>
                {sale.cashier_name || '-'}
                {/* A REAL space, not `ml-1`: a margin is not a soft wrap
                    opportunity, so the nowrap rate span had nowhere to break
                    and stayed welded to the cashier's name. On 58mm paper --
                    and in `both` mode, whose label is twice as long -- the row
                    then had to overflow or break the LABEL. With the space the
                    rate drops whole onto a second line under the name:
                    "Rath" / "· 1 USD = 4,065 ៛". */}
                {exchangeRateText ? <>{' '}<span className="whitespace-nowrap text-[0.85em] font-normal">· {exchangeRateText}</span></> : null}
              </>
            ) : <span className="whitespace-nowrap">{exchangeRateText}</span>}
          />
        ) : null}
      </div>
    ),
    customer: hasCustomer ? (
      <div key="customer" className="mt-2 border-t border-dashed border-gray-300 pt-2">
        {tpl.show_customer_name && customerDisplayName ? <Row label={labelFor(lang, 'customer')} value={customerDisplayName} /> : null}
        {tpl.show_customer_phone && sale.customer_phone ? <Row label={labelFor(lang, 'phone')} value={sale.customer_phone} /> : null}
        {tpl.show_customer_address && customerAddress ? <Row label={labelFor(lang, 'address')} value={customerAddress} /> : null}
        {!customerIsAnonymous && showMembershipId && sale.customer_membership_number ? <Row label={labelFor(lang, 'membership')} value={sale.customer_membership_number} /> : null}
      </div>
    ) : null,
    // N33 (owner, Sep 6 2026): "the delivery fee is shown twice in a row, by
    // the delivery driver and phone number and the mid to bottom ... remove
    // the by the delivery driver and phone ... keep near the mid to bottom."
    // The heading that used to open this section was the SAME "Delivery Fee:"
    // label the totals row prints, so the phrase appeared twice on one
    // receipt. The fee now has exactly one home -- the totals block below --
    // and this section is what it always described: the driver's name, phone
    // and address rows, each under its own flag.
    delivery: hasDelivery && showDeliveryContactSection && hasDeliveryContactRows ? (
      <div key="delivery" className="mt-2 border-t border-dashed border-gray-300 pt-2">
        {showDeliveryDriverName && sale.delivery_contact_name ? <Row label={labelFor(lang, 'driver') || 'Delivery:'} value={sale.delivery_contact_name} /> : null}
        {showDeliveryDriverPhone && sale.delivery_contact_phone ? <Row label={labelFor(lang, 'phone')} value={sale.delivery_contact_phone} /> : null}
        {showDeliveryContactSection && showDeliveryAddress ? <Row label={labelFor(lang, 'address')} value={deliveryAddress} /> : null}
      </div>
    ) : null,
    items: (
      <div key="items" className="mt-2 border-t border-dashed border-gray-300 pt-2">
        {/* FOUR columns (owner, Sep 4 2026, from a photo of a printed
            receipt): item, qty, unit price, line total. The two money
            columns are narrower than the old single one was, because there
            are now two of them on the same 58mm paper -- the item column
            still takes every pixel the other three leave. */}
        {/* `text-[10px]` sits on the CELLS, never on this grid container. The
            tracks and the column gap are `em`, so a 10px container resolved
            them against 10px while the item rows below resolved the same
            template against the receipt's own font size -- the header lined up
            with nothing underneath it. One em base for the header and the rows
            is what gives the Price figures a shared right edge down the page. */}
        <div data-receipt-line="true" style={itemGridStyle} className="mb-1 grid border-b border-dashed border-gray-300 pb-1 font-semibold text-gray-500">
          {/* P10 (owner, photo of a printed receipt): "for the items do n
              items. as in total items" -- the item column's header states
              the printed LINE count (items.length), never the summed
              quantity, and stays the one literal-English caption the row
              above already pins across every receipt_language (Qty/Price/
              Total do the same) rather than acquiring a fourth Khmer string
              a Khmer-language receipt would have to fit beside three others
              already excluded from translation. */}
          <span data-receipt-cell="name" className="text-[10px]">{`Items (${items.length})`}</span>
          <span data-receipt-cell="qty" className="whitespace-normal text-center text-[10px] leading-tight">Qty</span>
          {showUnitPriceCol ? <span data-receipt-cell="price" className="text-right text-[10px] leading-tight">Price</span> : null}
          <span data-receipt-cell="line-total" className="text-right text-[10px] leading-tight">Total</span>
        </div>
        {items.map((item, index) => {
          // Every figure on this line comes from the shared calculation, so the
          // printed price and the Discount row can never disagree.
          const figures = receiptLineFigures(item, showItemDiscount, exchangeRate, totals.moneyPrecisionVersion, sale)
          const unknownRecordedUnit = totals.moneyPrecisionVersion === 0 && item.applied_price_usd === null
          const unknownRecordedTotal = totals.moneyPrecisionVersion === 0 && item.total_usd === null
          const unknownRecordedKhr = totals.moneyPrecisionVersion === 0 && item.total_khr === null
          const qty = figures.qty
          // Price column = the SELLING unit price with the unit cut beside it.
          // Total column = what the line actually came to. 28.00 (-7.00) then
          // 21.00, which is the owner’s photo read left to right.
          const unitUsd = figures.sellingUnitUsd
          const lineUsd = figures.lineUsd
          const lineKhr = figures.lineKhr
          // Per-line discount = the line's LIST price minus what was actually
          // charged. Both come from receiptLineFigures above; see
          // utils/receiptLineMath for the derivation and its fallbacks.
          const hasItemDiscount = !unknownRecordedUnit && !unknownRecordedTotal && figures.hasDiscount
          const unitSavingsUsd = figures.unitSavingsUsd
          // The promotion's own title, capped to the shared 40 characters (see
          // promotionLabelText) so a long rule title cannot widen the line.
          const promotionLabel = hasItemDiscount ? promotionLabelText(item.product_discount_label) : ''
          // Price-tier tag printed beside the item name (user). Derived from
          // the persisted price_mode, so a wholesale line the cashier left
          // marked prints the tag and one they deselected (recorded as
          // 'selling') prints nothing.
          //
          // 'special' is accepted here as a DEFENSIVE legacy alias and prints
          // the WHOLESALE label, not "VIP". The 2026-09-04 ruling established
          // that the tier this app called VIP was the wholesale price all
          // along, so any historical row still carrying 'special' means
          // wholesale and must be reprinted as such -- a receipt reprint has to
          // say the same thing today that the sale meant. (Production was
          // checked: zero sale_items rows carry price_mode='special', only
          // 'custom' and 'selling'. This branch exists so an unreprinted or
          // imported old row can never resurrect the deleted VIP wording.)
          const displayMode = figures.displayPriceMode ?? item.price_mode
          const tierTag = (displayMode === 'wholesale' || displayMode === 'special')
            ? (lang === 'km' ? 'បោះដុំ' : 'Wholesale')
            : ''
          return (
            <div key={`${item.product_id || item.id || index}-${index}`} className="py-1.5">
              <div data-receipt-line="true" style={itemGridStyle} className="grid items-start">
                <div data-receipt-cell="name" className="min-w-0 overflow-visible whitespace-normal break-words font-semibold leading-snug">
                  <div data-receipt-main="true">
                    {/* P10 (owner, photo of a printed receipt): "i want a
                        numbered list for each products as well just before
                        each products." The number is the FIRST inline run of
                        text inside the flexible name column (receiptItemColumns
                        .ts: minmax(0,1fr)) -- never its own column or its own
                        row -- so it costs the name only the few px of "20. ",
                        the same trade the qty/price/total floors already make
                        for their own figures. */}
                    <span data-receipt-cell="item-number" className="mr-1">{`${index + 1}.`}</span>
                    {item.product_name || item.name}
                    {/* Tier tag kept INLINE with the name (user: compact, don't
                        take extra space) -- a tiny marker beside the title, like
                        the SKU chip, not its own line. */}
                    {tierTag ? <span className="ml-1 text-[10px] font-semibold text-emerald-700">{tierTag}</span> : null}
                    {/* The promotion that produced the cut, captured on the
                        line at sale time (product_discount_label -- the rule's
                        title, only when the rule shows it). Same tiny inline
                        marker as the tier tag, in the savings colour, so the
                        customer can read WHICH offer the "(-$x)" below is;
                        beside the name and not in the Price cell, because that
                        cell's width is pinned to one figure (N33 above). */}
                    {promotionLabel ? <span className="ml-1 text-[10px] font-semibold text-red-600" title={String(item.product_discount_label || '')}>{promotionLabel}</span> : null}
                    {tpl.show_item_sku && item.sku ? <span className="ml-1 text-[10px] text-gray-500">[{item.sku}]</span> : null}
                  </div>
                </div>
                <div data-receipt-cell="qty" style={itemNumericStyle} className="whitespace-nowrap text-center leading-snug">{tpl.show_item_qty ? qty : ''}</div>
                {/* Savings describe the price, so they sit in the Price
                    column -- not as a second block under the product name.
                    A discounted row reads "$28.00 (-$7.00)" at a glance.
                    The old "qty × unit" subline is gone: the unit price is
                    its own column now, so the subline only repeated it.

                    N33: the cut is its own BLOCK under the price, not an
                    inline span beside it. Inline, this cell's max-content was
                    "$21.00 (-$3.00)" on one line -- ~95px of an 80mm receipt's
                    ~270px content box -- so the discounted row's price track
                    grew past its floor and stopped matching the plain rows and
                    the header. As a block the cell's max-content is the widest
                    SINGLE figure, both figures are nowrap, and no number is
                    ever broken across lines. */}
                {showUnitPriceCol ? (
                  <div data-receipt-cell="price" style={itemNumericStyle} className="min-w-0 text-right leading-snug">
                    <div className="whitespace-nowrap">{unknownRecordedUnit ? '—' : priceText(fmtUSD, unitUsd)}</div>
                    {hasItemDiscount ? <div className="whitespace-nowrap font-normal text-red-600">(-{fmtUSD(unitSavingsUsd)})</div> : null}
                  </div>
                ) : null}
                <div data-receipt-cell="line-total" style={itemNumericStyle} className="min-w-0 whitespace-nowrap text-right font-semibold leading-snug">
                  <div>{unknownRecordedTotal ? '—' : fmtUSD(lineUsd)}</div>
                  {tpl.show_item_khr && !unknownRecordedKhr && !unknownRecordedTotal && lineKhr > 0 ? <div className="text-[0.85em] font-normal text-gray-500">{fmtKHR(lineKhr)}</div> : null}
                </div>
              </div>
              {tpl.item_separator && index < items.length - 1 ? <div aria-hidden="true" className="mt-1.5 border-t border-gray-200/80" /> : null}
            </div>
          )
        })}
      </div>
    ),
    // The per-line cut, by name. Hidden when there is none, so an
    // undiscounted sale does not print a row of zeroes.
    item_discount: showItemDiscount && lineSavingsUsd > 0 ? (
      <Row key="item_discount" label={labelFor(lang, 'itemDiscount')} value={`-${fmtUSD(lineSavingsUsd)}`} tone="text-red-600" />
    ) : null,
    subtotal: tpl.show_subtotal ? <Row key="subtotal" label={labelFor(lang, 'subtotal')} value={fmtUSD(displayedSubtotalUsd)} /> : null,
    // Every cut on the sale in one figure. Only printed when it says
    // something the rows above did not already say on their own -- i.e.
    // when more than one kind of discount is present.
    total_discount: tpl.show_discount !== false && totalDiscountUsd > 0
      && [lineSavingsUsd, displayedDiscountUsd, membershipDiscountUsd].filter((v) => v > 0).length > 1 ? (
      <Row key="total_discount" label={labelFor(lang, 'totalDiscount')} value={`-${fmtUSD(totalDiscountUsd)}`} tone="text-red-600" bold />
    ) : null,
    discount: tpl.show_discount !== false && displayedDiscountUsd > 0 ? (
      <Row key="discount" label={labelFor(lang, 'discount')} value={`-${fmtUSD(displayedDiscountUsd)}`} subValue={tpl.show_discount_khr !== false && displayedDiscountKhr > 0 ? `-${fmtKHR(displayedDiscountKhr)}` : ''} tone="text-red-600" />
    ) : null,
    membership_discount: tpl.show_membership_discount !== false && membershipDiscountUsd > 0 ? (
      <Row
        key="membership_discount"
        label={labelFor(lang, 'membershipDiscount')}
        value={`-${fmtUSD(membershipDiscountUsd)}`}
        subValue={tpl.show_membership_discount_khr !== false && membershipDiscountKhr > 0 ? `-${fmtKHR(membershipDiscountKhr)}` : ''}
        tone="text-emerald-600"
      />
    ) : null,
    membership_points: tpl.show_membership_points !== false && membershipPointsRedeemed > 0 ? (
      <Row key="membership_points" label={labelFor(lang, 'pointsRedeemed')} value={membershipPointsRedeemed.toLocaleString()} />
    ) : null,
    tax: tpl.show_tax && taxUsd > 0 ? (
      <Row key="tax" label={labelFor(lang, 'tax')} value={fmtUSD(taxUsd)} subValue={taxKhr > 0 ? fmtKHR(taxKhr) : ''} />
    ) : null,
    delivery_fee: tpl.show_delivery !== false && tpl.delivery_show_fee !== false && deliveryFeeUsd > 0 ? (
      <Row
        key="delivery_fee"
        label={labelFor(lang, 'delivery')}
        value={deliveryPaidByStore ? (
          <>
            {labelFor(lang, 'free')} <span className="text-gray-500 line-through">{fmtUSD(deliveryFeeUsd)}</span>
          </>
        ) : fmtUSD(deliveryFeeUsd)}
        subValue={tpl.show_delivery_khr !== false && deliveryFeeKhr > 0 ? (
          deliveryPaidByStore ? <span className="line-through">{fmtKHR(deliveryFeeKhr)}</span> : fmtKHR(deliveryFeeKhr)
        ) : ''}
      />
    ) : null,
    total: (
      <div key="total" className="my-2 border-y-2 border-black py-2">
        {roundingDisplay ? <Row label={t?.(roundingDisplay.labelKey) || 'Rounding adjustment'} value={roundingDisplay.amount} /> : null}
        <Row label={labelFor(lang, 'total')} value={fmtUSD(totalUsd)} subValue={tpl.show_total_khr ? fmtKHR(totalKhr) : ''} bold />
      </div>
    ),
    // Returns booked against this sale, then what the customer is left with.
    // BELOW the Total, never above it: sale.total_usd is what the sale rang up
    // and does not net a refund, so a minus row printed above that line
    // described a subtraction the line beneath it never made. Underneath it,
    // Net total states the result so both halves foot.
    refund: refundUsd > 0 ? (
      <div key="refund">
        <Row label={labelFor(lang, 'refunded')} value={`-${fmtUSD(refundUsd)}`} subValue={refundKhr > 0 ? `-${fmtKHR(refundKhr)}` : ''} tone="text-orange-600" />
        {refundPaidWith ? <Row label={labelFor(lang, 'refundPaidWith')} value={refundPaidWith} /> : null}
        <Row label={labelFor(lang, 'netTotal')} value={fmtUSD(netTotalUsd)} subValue={tpl.show_total_khr && netTotalKhr > 0 ? fmtKHR(netTotalKhr) : ''} bold />
      </div>
    ) : null,
    payment: tpl.show_amount_paid ? (
      <div key="payment">
        {paidUsd > 0 || paidKhr > 0 ? (
          <Row
            label={`${labelFor(lang, 'paid')}${tpl.show_payment_method ? ` ${paymentMethodText}` : ''}`}
            value={paidUsd > 0 ? fmtUSD(paidUsd) : fmtKHR(paidKhr)}
            subValue={paidUsd > 0 && paidKhr > 0 ? fmtKHR(paidKhr) : ''}
          />
        ) : null}
        {/* What is still owed. A credit / awaiting-payment sale printed a
            Total and a smaller Paid and then simply stopped, leaving the
            customer to do the subtraction on a receipt that never named the
            balance. Riel tendered counts against it -- see receiptTotals.ts. */}
        {outstandingUsd > 0 ? (
          <Row
            label={labelFor(lang, 'balanceDue')}
            value={fmtUSD(outstandingUsd)}
            subValue={tpl.show_total_khr && outstandingKhr > 0 ? fmtKHR(outstandingKhr) : ''}
            bold
            tone="text-red-600"
          />
        ) : null}
      </div>
    ) : null,
    change: tpl.show_change && (changeUsd > 0 || changeKhr > 0) ? (
      <Row key="change" label={labelFor(lang, 'change')} value={changeUsd > 0 ? fmtUSD(changeUsd) : fmtKHR(changeKhr)} subValue={changeUsd > 0 && changeKhr > 0 ? fmtKHR(changeKhr) : ''} bold />
    ) : null,
    footer: (
      <div key="footer" className="mt-2">
        <div data-receipt-line="true" data-receipt-align="center" className="text-center text-[11px] text-gray-500">{footerDivider}</div>
        <div data-receipt-line="true" className="mt-1 text-center text-[11px]">
          {tpl.custom_footer || settings?.receipt_footer || (lang === 'both' ? (
            <><div>{RECEIPT_KHMER_LABELS.thankYou}</div><div className="mt-0.5">{LABELS.en.thankYou}</div></>
          ) : labelFor(lang, 'thankYou'))}
        </div>
        <div data-receipt-line="true" data-receipt-align="center" className="text-center text-[11px] text-gray-500">{footerDivider}</div>
      </div>
    ),
  }

  const fieldOrderBase = Array.isArray(tpl.field_order) && tpl.field_order.length
    ? tpl.field_order
    : ['header', 'order_info', 'customer', 'delivery', 'items', 'subtotal', 'discount', 'tax', 'total', 'payment', 'change', 'footer']

  const fieldOrder: string[] = []
  for (const key of fieldOrderBase) {
    if (key === 'items') {
      fieldOrder.push('items')
      fieldOrder.push('item_discount')
      continue
    }
    if (key === 'discount') {
      fieldOrder.push('discount')
      fieldOrder.push('membership_discount')
      fieldOrder.push('membership_points')
      fieldOrder.push('total_discount')
      continue
    }
    fieldOrder.push(key)
  }
  if ((tpl.delivery_fee_position || 'totals') === 'after_items') {
    const withoutDeliveryFee = fieldOrder.filter((key) => key !== 'delivery_fee')
    const itemsIndex = withoutDeliveryFee.indexOf('items')
    if (itemsIndex >= 0) withoutDeliveryFee.splice(itemsIndex + 1, 0, 'delivery_fee')
    else withoutDeliveryFee.push('delivery_fee')
    fieldOrder.length = 0
    fieldOrder.push(...withoutDeliveryFee)
  }
  if (!fieldOrder.includes('membership_discount')) fieldOrder.push('membership_discount')
  if (!fieldOrder.includes('membership_points')) fieldOrder.push('membership_points')
  // A hand-edited field_order that dropped `items` or `discount` still gets
  // the new rows rather than silently losing them.
  for (const key of ['item_discount', 'total_discount']) {
    if (!fieldOrder.includes(key)) fieldOrder.push(key)
  }
  // AFTER the total, never before it: the refund row carries the Net total
  // with it, and that pair only reads correctly under the figure they net.
  if (!fieldOrder.includes('refund')) {
    const totalIndex = fieldOrder.indexOf('total')
    if (totalIndex >= 0) fieldOrder.splice(totalIndex + 1, 0, 'refund')
    else fieldOrder.push('refund')
  }

  const renderedSections = fieldOrder
    .map((key, index) => (key === '---divider---' || key.startsWith('divider_')
      ? <div key={`divider-${index}`} className="text-center text-[11px] text-gray-400">{divider}</div>
      : sectionMap[key]))
    .filter(Boolean)

  const qrEntries: ReceiptQrEntry[] = tpl.show_qr_codes ? [
    ...(tpl.qr_show_portal !== false && tpl.qr_portal_url ? [{
      key: 'portal',
      label: tpl.qr_portal_label || t?.('qr_scan_shop') || 'Shop Online',
      url: String(tpl.qr_portal_url),
    }] : []),
    ...(tpl.qr_show_social ? normalizeQrSocialLinksForReceipt(tpl.qr_social_links) : []),
  ] : []
  const qrBlock = qrEntries.length ? (
    <ReceiptQrCodes
      key="qr_codes"
      entries={qrEntries}
      scanLabel={t?.('qr_scan_to_visit') || 'Scan to visit'}
      failedLabel={t?.('receipt_qr_tile_failed') || 'QR code failed'}
      retryLabel={t?.('retry') || 'Retry'}
    />
  ) : null
  const compactReceiptBlock = compactSalesReceipt ? (
    <div className="space-y-1 text-[10px] leading-snug">
      {settings.business_name ? <div className="text-center text-sm font-bold">{settings.business_name}</div> : null}
      {settings.business_phone ? <div className="text-center">{settings.business_phone}</div> : null}
      <div className="border-t border-gray-300 pt-1">
        <Row label={labelFor(lang, 'date')} value={dateStr} />
        {sale.customer_phone ? <Row label={labelFor(lang, 'phone')} value={sale.customer_phone} /> : null}
        {customerAddress ? <Row label={labelFor(lang, 'address')} value={customerAddress} /> : null}
      </div>
      <div className="border-y border-gray-900 py-1">
        <Row label={labelFor(lang, 'total')} value={fmtUSD(totalUsd)} subValue={fmtKHR(totalKhr)} bold />
      </div>
      {tpl.sales_receipt_aba_account_name || tpl.sales_receipt_aba_account_number ? (
        <div className="text-center">
          <div className="font-semibold">{tpl.sales_receipt_aba_account_name || 'ABA'}</div>
          {tpl.sales_receipt_aba_account_number ? <div>{tpl.sales_receipt_aba_account_number}</div> : null}
        </div>
      ) : null}
      {tpl.sales_receipt_aba_qr_image ? <ReceiptPaymentQr key={tpl.sales_receipt_aba_qr_image} src={tpl.sales_receipt_aba_qr_image} alt={t?.('receipt_aba_payment_qr_alt') || 'ABA payment QR'} /> : null}
      {tpl.sales_receipt_note === 'received_payment' ? <div className="text-center font-semibold">{labelFor(lang, 'receivedPayment')}</div> : null}
    </div>
  ) : null

  const receiptTitle = `Receipt ${rNum}`
  // Which rendition an action targets. Export must mirror the detailed
  // receipt the cashier is looking at, even when the optional 80x50 summary
  // card is enabled. The compact card remains an explicit Print-menu choice;
  // silently exporting it made Image show different data and a fixed 80x50
  // page instead of the complete continuous receipt.
  type ReceiptVariant = 'full' | 'compact'
  const defaultVariant: ReceiptVariant = 'full'
  const variantTitle = (variant: ReceiptVariant) => `${receiptTitle} - ${variant === 'compact' ? '80x50mm' : `${fullReceiptWidthMm}mm`}`

  // Q13: every export waits for the receipt's QR codes inside printReceipt.ts.
  // What the cashier sees of that wait is wired here: the label, Cancel, the
  // refusal message, and the warning when the payment QR had to be left out.
  type QrExportHooks = { signal: AbortSignal; onWaitingForQr: (waiting: boolean) => void; onPaymentQrOmitted: () => void }
  const startQrExport = () => {
    exportAbortRef.current?.abort()
    const controller = new AbortController()
    exportAbortRef.current = controller
    let paymentQrOmitted = false
    const hooks: QrExportHooks = {
      signal: controller.signal,
      onWaitingForQr: (waiting) => { if (!controller.signal.aborted) setWaitingForQr(waiting) },
      onPaymentQrOmitted: () => { paymentQrOmitted = true },
    }
    return {
      hooks,
      // Warn only after the receipt really went out without the payment QR.
      afterSuccess: () => {
        if (paymentQrOmitted) notify?.(t?.('receipt_payment_qr_omitted') || 'Payment QR image could not be loaded — printed without it', 'warning')
      },
      finish: () => {
        if (exportAbortRef.current === controller) exportAbortRef.current = null
        setWaitingForQr(false)
      },
    }
  }
  const cancelQrWait = () => exportAbortRef.current?.abort()
  // null: the cashier cancelled, so there is nothing to report.
  const qrRefusalMessage = (error: ReceiptQrError): string | null => {
    if (error.code === 'cancelled') return null
    if (error.code === 'generation-timeout') return t?.('receipt_qr_still_generating') || 'The QR codes are still being generated. Try printing again.'
    return t?.('receipt_qr_generation_failed') || 'A QR code could not be generated, so nothing was printed. Tap Retry on the QR code, then print again.'
  }
  const reportExportFailure = (error: unknown) => {
    const message = isReceiptQrError(error)
      ? qrRefusalMessage(error)
      : getErrorMessage(error, t?.('unable_generate_receipt_pdf') || 'Unable to generate receipt PDF')
    if (message) notify?.(message, 'error')
  }

  const exportReceiptVariant = async (printTools: ReceiptPrintModule, mode: ReceiptExportMode, variant: ReceiptVariant, qrHooks: QrExportHooks, previewWindow?: Window | null) => {
    const target = variant === 'compact' ? compactPrintRef.current : printRef.current
    const variantSettings = variant === 'compact' ? compactPrintSettings : fullPrintSettings
    if (!target) {
      // Nothing to print: do not leave the blank tab opened in the tap behind.
      try { previewWindow?.close?.() } catch { /* already closed */ }
      return
    }
    const title = variantTitle(variant)
    if (mode === 'image') {
      await printTools.downloadReceiptImage(target, {
        ...qrHooks,
        title,
        fileName: title,
        printSettings: variantSettings,
        // Only reached by the rare text-only canvas fallback (the primary
        // html2canvas render already carries the CSS-forced #000 through its
        // computed styles); keeps that fallback pure black too when Maximum
        // is set.
        textColor: contrastTextColor,
      })
    } else if (mode === 'pdf') {
      await printTools.downloadReceiptPdf(target, {
        ...qrHooks,
        previewTranslate: t,
        title,
        fileName: title,
        printSettings: variantSettings,
      })
    } else {
      await printTools.printReceipt(target, {
        ...qrHooks,
        title,
        printSettings: variantSettings,
        previewTranslate: t,
        previewWindow,
      })
    }
  }

  const exportReceiptPdf = async (mode: ReceiptExportMode, variant: ReceiptVariant = defaultVariant) => {
    // Opened HERE, still inside the tap that triggered this handler: the
    // module load below is a dynamic import, and once it has been awaited iOS
    // and Safari no longer accept window.open as user-initiated. null (an
    // installed iOS app, or a blocked popup) is not an error -- printReceipt
    // then prints from a hidden iframe in this document instead.
    const previewWindow = mode === 'print' ? openPrintPreviewWindow() : null
    setPdfBusy(mode)
    const qrExport = startQrExport()
    try {
      const printTools = await loadReceiptPrintModule()
      await exportReceiptVariant(printTools, mode, variant, qrExport.hooks, previewWindow)
      qrExport.afterSuccess()
    } catch (error) {
      // printReceipt closes the window on ITS failures; a failed module load
      // happens before it ever sees the window, so close it here.
      try { previewWindow?.close?.() } catch { /* already closed */ }
      reportExportFailure(error)
    } finally {
      qrExport.finish()
      setPdfBusy('')
    }
  }

  // "All" keeps the 80x50 card and the full receipt as separate exports. It
  // works for Print, PDF, and Image so a cashier can deliberately choose the
  // compact version, the detailed version, or both without a hidden default.
  const exportBothSeparately = async (mode: ReceiptExportMode) => {
    if (!compactPrintRef.current || !printRef.current) return
    setPdfBusy(mode)
    const qrExport = startQrExport()
    try {
      const printTools = await loadReceiptPrintModule()
      // One after the other: only one print frame exists at a time
      // (printSurface.ts), and the second print, started while the first was
      // still being prepared, replaced its frame -- the installed app printed
      // one of the two and left Print disabled (Sep 23 2026). The full receipt
      // also waits until the card's print sheet has closed: its print replaces
      // the card's frame, and on iOS that cancels a sheet still on screen.
      // A failed rendition still lets the other one through -- but Cancel
      // stops both.
      let failure: unknown = null
      for (const variant of ['compact', 'full'] as const) {
        if (qrExport.hooks.signal.aborted) break
        try {
          if (mode === 'print' && variant === 'full') await printFrameReleased()
          await exportReceiptVariant(printTools, mode, variant, qrExport.hooks)
        } catch (error) {
          failure = failure ?? error
        }
      }
      qrExport.afterSuccess()
      if (failure) throw failure
    } catch (error) {
      reportExportFailure(error)
    } finally {
      qrExport.finish()
      setPdfBusy('')
    }
  }

  const shellStyleFor = (widthMm: number): CSSProperties => ({
    fontFamily: actualFont,
    fontSize: fs,
    width: `${widthMm}mm`,
    maxWidth: '100%',
    minWidth: 0,
    background: '#ffffff',
    color: highContrastBold ? '#000000' : '#111827',
    fontWeight: highContrastBold ? 700 : 400,
    padding: '18px 16px 20px',
    borderRadius: 12,
    lineHeight: 1.45,
    whiteSpace: 'normal',
    overflow: 'hidden',
    overflowWrap: 'break-word',
    wordBreak: 'normal',
    boxSizing: 'border-box',
  })
  const shellStyle = shellStyleFor(receiptWidthMm)
  // The one way a sheet is shown on screen, in the receipt window and in the
  // settings preview: centred, the same card all round.
  const sheetCard = (widthMm: number, sheet: ReactNode) => (
    <div className="mx-auto rounded-[18px] border border-gray-200 bg-white p-2 shadow-[0_22px_48px_rgba(15,23,42,0.14)] dark:border-zinc-700 dark:bg-white" style={{ maxWidth: receiptSheetCardMaxWidth(widthMm) }}>
      {sheet}
    </div>
  )

  if (_previewMode) {
    // Z4: enabling the 80x50 card must not REPLACE the full-receipt preview
    // in Receipt Settings -- the settings preview now stacks BOTH renditions
    // (each labeled with the size its Print button uses), the same way the
    // receipt view has since B5. Non-compact configs preview the single full
    // receipt exactly as before. Each rendition names itself, so the test
    // prints in Print Settings print the one the configured paper prints (the
    // card only was marked, so a roll test printed the card, Sep 23 2026).
    if (compactSalesReceipt) {
      return (
        <div>
          <p className="mb-1 text-center text-[11px] font-semibold uppercase tracking-wide text-gray-400">80 × 50 mm</p>
          {sheetCard(receiptWidthMm, <div data-receipt-export-root="true" data-receipt-rendition="card" data-receipt-high-contrast={highContrastBold ? 'true' : 'false'} {...contrastAttrs} style={shellStyle}>{compactReceiptBlock}</div>)}
          <p className="mb-1 mt-4 text-center text-[11px] font-semibold uppercase tracking-wide text-gray-400">{fullReceiptWidthMm} mm</p>
          {sheetCard(fullReceiptWidthMm, <div data-receipt-export-root="true" data-receipt-rendition="full" data-receipt-high-contrast={highContrastBold ? 'true' : 'false'} {...contrastAttrs} style={shellStyleFor(fullReceiptWidthMm)}>{renderedSections}{qrBlock}</div>)}
        </div>
      )
    }
    return sheetCard(receiptWidthMm, <div data-receipt-export-root="true" data-receipt-rendition="full" data-receipt-high-contrast={highContrastBold ? 'true' : 'false'} {...contrastAttrs} style={shellStyle}>{renderedSections}{qrBlock}</div>)
  }

  // Drawn either in the row or in More, never both.
  const languageChoices = RECEIPT_LANGUAGE_OPTIONS.map((option) => ({
    value: option.value,
    code: option.code,
    label: t?.(option.labelKey) || option.label,
    checked: lang === option.value,
    onSelect: () => setLang(option.value),
  }))
  const pdfChoices = compactSalesReceipt
    ? [
        { label: `${fullReceiptWidthMm} mm`, onSelect: () => { void exportReceiptPdf('pdf', 'full') } },
        { label: '80 × 50 mm', onSelect: () => { void exportReceiptPdf('pdf', 'compact') } },
        { label: t?.('all') || 'All', onSelect: () => { void exportBothSeparately('pdf') } },
      ]
    : [{ label: t?.('download_pdf') || 'Download PDF', onSelect: () => { void exportReceiptPdf('pdf') } }]
  const words = level <= 1

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-gray-100 dark:bg-zinc-900">
      {/* One row at every width, folded by the room it has (owner, Dec 23
          2026; receiptToolbarFold.ts). What fits is in the row; only what does
          not is in More. Return stays with Back: both leave the screen. */}
      <div ref={rowRef} data-receipt-toolbar="" data-receipt-toolbar-level={level} className={`flex flex-shrink-0 items-center border-b border-gray-200 bg-white py-2 dark:border-zinc-700 dark:bg-zinc-800 ${words ? 'gap-2 px-3' : 'gap-1.5 px-2'}`}>
        <div className="flex shrink-0 items-center">
          <button
            type="button"
            className="btn-secondary h-11 min-w-11 justify-center px-2.5 py-0 text-sm"
            onClick={onClose}
            title={t?.('back') || 'Back'}
            aria-label={t?.('back') || 'Back'}
          >
            <span className="inline-flex items-center justify-center gap-1.5">
              <ArrowLeft className="h-4 w-4 shrink-0" />
              {words ? <span className="whitespace-nowrap">{t?.('back') || 'Back'}</span> : null}
            </span>
          </button>
        </div>
        {level < 3 ? (
          <div role="group" aria-label={t?.('language') || 'Language'} className="flex h-11 shrink-0 items-center rounded-lg bg-gray-100 px-0.5 ring-1 ring-inset ring-slate-300 dark:bg-zinc-700 dark:ring-slate-600">
            {languageChoices.map((choice) => (
              <button
                key={choice.value}
                type="button"
                onClick={choice.onSelect}
                aria-pressed={choice.checked}
                aria-label={choice.label}
                title={choice.label}
                className="group flex h-11 min-w-11 items-center justify-center px-0.5"
              >
                <span className={`flex h-9 w-full items-center justify-center whitespace-nowrap rounded-md px-2 text-xs font-medium leading-normal ${choice.checked ? 'border border-blue-500 bg-white font-semibold text-blue-700 shadow-sm dark:bg-zinc-900 dark:text-blue-300' :'text-gray-600 group-hover:bg-gray-200 dark:text-gray-300 dark:group-hover:bg-zinc-600'}`}>
                  {words ? choice.label : choice.code}
                </span>
              </button>
            ))}
          </div>
        ) : null}
        {onReturn && level === 0 ? (
          <span className="inline-flex shrink-0 items-center gap-1">
            <button
              type="button"
              className="btn-secondary h-11 justify-center px-3 py-0 text-sm text-orange-700 disabled:cursor-not-allowed disabled:opacity-50 dark:text-orange-300"
              onClick={onReturn}
              disabled={returnDisabledReason !== ''}
              title={returnText}
              aria-label={returnText}
            >
              <span className="inline-flex items-center justify-center gap-1.5">
                <Undo2 className="h-4 w-4 shrink-0" />
                <span className="whitespace-nowrap">{returnText}</span>
              </span>
            </button>
            {returnDisabledReason ? <InfoHint text={returnDisabledReason} label={returnText} triggerClassName="inline-flex h-11 w-11 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700" /> : null}
          </span>
        ) : null}
        <div className={`ml-auto flex shrink-0 items-center justify-end ${words ? 'gap-2' : 'gap-1.5'}`}>
          {compactSalesReceipt ? (
            // The 80x50 card and the full receipt are two print formats, so
            // Print asks which: All / 80×50 / Default. "All" prints the two as
            // separate files, never one combined print.
            <ActionListMenu
              label={t?.('print') || 'Print'}
              className={`btn-primary h-11 min-w-11 justify-center py-0 text-sm ${words ? 'px-3' : 'px-2.5'}`}
              disabled={pdfBusy !== ''}
              groups={[{ items: [
                { label: t?.('all') || 'All', onSelect: () => { void exportBothSeparately('print') } },
                { label: '80 × 50 mm', onSelect: () => { void exportReceiptPdf('print', 'compact') } },
                { label: `${t?.('print_default') || 'Default'} · ${fullReceiptWidthMm} mm`, onSelect: () => { void exportReceiptPdf('print', 'full') } },
              ] }]}
            >
              <span className="inline-flex items-center justify-center gap-1.5">
                <Printer className="h-4 w-4 shrink-0" />
                <span className="whitespace-nowrap">{t?.('print') || 'Print'}</span>
                <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-80" />
              </span>
            </ActionListMenu>
          ) : (
            <button
              type="button"
              className={`btn-primary h-11 min-w-11 justify-center py-0 text-sm ${words ? 'px-3' : 'px-2.5'}`}
              onClick={() => exportReceiptPdf('print')}
              disabled={pdfBusy !== ''}
              title={t?.('print') || 'Print'}
              aria-label={t?.('print') || 'Print'}
            >
              <span className="inline-flex items-center justify-center gap-1.5">
                <Printer className="h-4 w-4 shrink-0" />
                <span className="whitespace-nowrap">{t?.('print') || 'Print'}</span>
              </span>
            </button>
          )}
          {level === 0 ? (
            compactSalesReceipt ? (
              <ActionListMenu
                label={t?.('download_pdf') || 'Download PDF'}
                className="btn-secondary h-11 min-w-11 justify-center px-3 py-0 text-sm"
                disabled={pdfBusy !== ''}
                groups={[{ items: pdfChoices }]}
              >
                <span className="inline-flex items-center justify-center gap-1.5">
                  <FileText className="h-4 w-4 shrink-0" />
                  <span className="whitespace-nowrap">PDF</span>
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-80" />
                </span>
              </ActionListMenu>
            ) : (
              <button
                type="button"
                className="btn-secondary h-11 min-w-11 justify-center px-3 py-0 text-sm"
                onClick={() => exportReceiptPdf('pdf')}
                disabled={pdfBusy !== ''}
                title={t?.('download_pdf') || 'Download PDF'}
                aria-label={t?.('download_pdf') || 'Download PDF'}
              >
                <span className="inline-flex items-center justify-center gap-1.5">
                  <FileText className="h-4 w-4 shrink-0" />
                  <span className="whitespace-nowrap">PDF</span>
                </span>
              </button>
            )
          ) : null}
          {compactSalesReceipt ? (
            <ActionListMenu
              label={t?.('receipt_image_short') || 'Image'}
              className={`btn-secondary h-11 min-w-11 justify-center py-0 text-sm ${words ? 'px-3' : 'px-2.5'}`}
              disabled={pdfBusy !== ''}
              groups={[{ items: [
                { label: `${fullReceiptWidthMm} mm`, onSelect: () => { void exportReceiptPdf('image', 'full') } },
                { label: '80 × 50 mm', onSelect: () => { void exportReceiptPdf('image', 'compact') } },
                { label: t?.('all') || 'All', onSelect: () => { void exportBothSeparately('image') } },
              ] }]}
            >
              <span className="inline-flex items-center justify-center gap-1.5">
                <ImageDown className="h-4 w-4 shrink-0" />
                {words ? <span className="whitespace-nowrap">{t?.('receipt_image_short') || 'Image'}</span> : null}
                {level === 0 ? <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-80" /> : null}
              </span>
            </ActionListMenu>
          ) : (
            <button
              type="button"
              className={`btn-secondary h-11 min-w-11 justify-center py-0 text-sm ${words ? 'px-3' : 'px-2.5'}`}
              onClick={() => exportReceiptPdf('image')}
              disabled={pdfBusy !== ''}
              title={t?.('receipt_image_short') || 'Image'}
              aria-label={t?.('receipt_image_short') || 'Image'}
            >
              <span className="inline-flex items-center justify-center gap-1.5">
                <ImageDown className="h-4 w-4 shrink-0" />
                {words ? <span className="whitespace-nowrap">{t?.('receipt_image_short') || 'Image'}</span> : null}
              </span>
            </button>
          )}
          {level > 0 ? (
            <ActionListMenu
              label={t?.('more') || 'More'}
              className="btn-secondary inline-flex h-11 w-11 items-center justify-center p-0"
              groups={[
                {
                  heading: compactSalesReceipt ? (t?.('download_pdf') || 'Download PDF') : undefined,
                  items: pdfChoices.map((item) => ({ ...item, icon: <FileText className="h-4 w-4" />, disabled: pdfBusy !== '' })),
                },
                ...(level === 3 ? [{ heading: t?.('language') || 'Language', items: languageChoices }] : []),
                ...(onReturn ? [{ items: [{
                  label: returnText,
                  icon: <Undo2 className="h-4 w-4" />,
                  tone: 'warning' as const,
                  onSelect: onReturn,
                  disabled: returnDisabledReason !== '',
                  note: returnDisabledReason || undefined,
                }] }] : []),
              ]}
            >
              <MoreHorizontal className="h-5 w-5" />
            </ActionListMenu>
          ) : null}
        </div>
      </div>

      {pdfBusy !== '' ? (
        // Print and Image keep their own words while busy; this line says what
        // is happening. A slow payment QR is waited for up to 30 s (Q13), and
        // Cancel is the way out of that wait.
        <div role="status" aria-live="polite" className="flex flex-shrink-0 flex-wrap items-center justify-center gap-2 bg-blue-50 px-3 py-1.5 text-sm leading-relaxed text-blue-800 dark:bg-blue-900/30 dark:text-blue-200">
          <span>
            {waitingForQr
              ? (t?.('receipt_qr_waiting') || 'Waiting for QR codes...')
              : pdfBusy === 'image' ? (t?.('saving_image') || 'Saving image...') : (t?.('preparing_pdf') || 'Preparing PDF...')}
          </span>
          {waitingForQr ? (
            <button type="button" className="btn-secondary h-11 px-3 py-0 text-sm" onClick={cancelQrWait}>
              {t?.('cancel') || 'Cancel'}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-1 justify-center overflow-auto p-4">
        <div style={{ width: '100%', maxWidth: `calc(${Math.max(receiptWidthMm, compactSalesReceipt ? fullReceiptWidthMm : 0)}mm + 32px)` }}>
          {compactSalesReceipt ? (
            // B5: BOTH renditions preview -- the 80x50 card first (it is the
            // configured primary), the full roll receipt under it, each
            // labeled with the size its Print button uses.
            <>
              <p className="mb-1 text-center text-[11px] font-semibold uppercase tracking-wide text-gray-400">80 × 50 mm</p>
              {sheetCard(receiptWidthMm, (
                <div ref={compactPrintRef} data-receipt-export-root="true" data-receipt-high-contrast={highContrastBold ? 'true' : 'false'} {...contrastAttrs} style={shellStyle}>
                  {compactReceiptBlock}
                </div>
              ))}
              <p className="mb-1 mt-4 text-center text-[11px] font-semibold uppercase tracking-wide text-gray-400">{fullReceiptWidthMm} mm</p>
              {sheetCard(fullReceiptWidthMm, (
                <div ref={printRef} data-receipt-export-root="true" data-receipt-high-contrast={highContrastBold ? 'true' : 'false'} {...contrastAttrs} style={shellStyleFor(fullReceiptWidthMm)}>
                  {renderedSections}{qrBlock}
                </div>
              ))}
            </>
          ) : sheetCard(receiptWidthMm, (
            <div ref={printRef} data-receipt-export-root="true" data-receipt-high-contrast={highContrastBold ? 'true' : 'false'} {...contrastAttrs} style={shellStyle}>
              {renderedSections}{qrBlock}
            </div>
          ))}
          <p className="mt-3 inline-flex w-full items-center justify-center gap-2 text-center text-xs text-gray-400">
            <FileText className="h-3.5 w-3.5" />
            {t?.('receipt_pdf_layout_note') || 'PDF export uses this exact receipt layout.'}
          </p>
        </div>
      </div>
    </div>
  )
}
