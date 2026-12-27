import type { AppliedReceiptConfig, NormalizedReceiptTemplate, ReceiptPrintSettings } from '../types/receiptContracts'
import { DEFAULT_RECEIPT_TEXT_CONTRAST, normalizeReceiptTextContrast } from './receiptTextContrast.ts'

export const RECEIPT_PRINT_SETTINGS_STORAGE_KEY = 'bos_print_settings'

// Revision 2 (Sep 2026): KHR is a Grand-Total-only line. Per-item, discount,
// membership-discount and delivery KHR sub-lines are off. Because a saved
// template overrides the defaults, the upgrade in normalizeReceiptTemplate()
// below is what actually clears these for businesses that already saved one.
export const RECEIPT_TEMPLATE_REVISION = 2

export const DEFAULT_RECEIPT_TEMPLATE: NormalizedReceiptTemplate = {
  font_family: 'monospace',
  font_size: 12,
  width: 80,
  line_char: '-',
  align_header: 'center',
  show_logo: false,
  show_business_name: true,
  show_address: true,
  show_phone: true,
  show_email: false,
  show_tax_id: true,
  show_license_number: true,
  show_receipt_number: true,
  show_date: true,
  show_cashier: true,
  show_payment_method: true,
  show_exchange_rate: true,
  show_customer_name: true,
  show_customer_phone: true,
  show_customer_address: true,
  show_customer_membership: true,
  show_item_sku: false,
  show_item_qty: true,
  show_item_unit_price: true,
  show_item_khr: false,
  show_item_discount: true,
  show_discount_khr: false,
  show_membership_discount_khr: false,
  show_delivery_khr: false,
  show_subtotal: true,
  show_discount: true,
  show_membership_discount: true,
  show_membership_points: true,
  show_tax: true,
  show_delivery: true,
  show_total_khr: true,
  show_amount_paid: true,
  show_change: true,
  custom_header: '',
  custom_footer: '',
  header_separator: '=',
  footer_separator: '-',
  item_separator: true,
  receipt_language: 'en',
  delivery_show_contact: true,
  delivery_show_driver_name: true,
  delivery_show_driver_phone: true,
  delivery_show_address: true,
  delivery_show_fee: true,
  delivery_fee_position: 'totals',
  discount_position: 'before_tax',
  show_emojis: false,
  text_contrast: DEFAULT_RECEIPT_TEXT_CONTRAST,
  field_order: [
    'header', 'order_info', 'customer', 'delivery', 'items', 'subtotal',
    'discount', 'tax', 'delivery_fee', 'total', 'payment', 'change', 'footer',
  ],
  show_qr_codes: false,
  qr_show_portal: true,
  qr_portal_url: '',
  qr_portal_label: '',
  qr_show_social: false,
  qr_social_links: [],
  sales_receipt_enabled: false,
  sales_receipt_aba_account_name: '',
  sales_receipt_aba_account_number: '',
  sales_receipt_aba_qr_image: '',
  sales_receipt_note: 'none',
  template_revision: RECEIPT_TEMPLATE_REVISION,
}

// The owner's photographed Chrome print dialog for their 72mm-head thermal
// printer listed only 72mm-wide forms (2026-09-16). Used as the driver-forms
// fallback both here and in cloudflare/src/routes/settings.ts (duplicated
// there for the same cross-package reason as RECEIPT_PAGE_SIZE_MODES).
export const DEFAULT_DRIVER_FORM_WIDTH_MM = 72

export const DEFAULT_RECEIPT_PRINT_SETTINGS: ReceiptPrintSettings = {
  paperSize: '80mm',
  highContrastBold: true,
  marginTop: '4',
  marginRight: '4',
  marginBottom: '4',
  marginLeft: '4',
  scale: '100',
  customWidth: '80',
  customHeight: '297',
  // 2026-09-16 (owner report + two Chrome print-dialog photos): a saved
  // settings blob with NO pageSizeMode field -- exactly the production
  // shape at the time of the report -- now resolves to 'driver-forms', not
  // 'measured'. A measured page a driver's own registered forms don't match
  // is the root cause the owner photographed: Chrome cannot auto-select a
  // form, forcing a manual pick and a scale-driven side margin.
  pageSizeMode: 'driver-forms',
  fixedPageLengthMm: '100',
  driverFormWidthMm: String(DEFAULT_DRIVER_FORM_WIDTH_MM),
}

const RECEIPT_PAGE_SIZE_MODES = new Set(['measured', 'fixed', 'driver', 'auto-longest', 'driver-forms'])

function parseObject(value: unknown): Record<string, unknown> {
  if (!value) return {}
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {}
    } catch {
      return {}
    }
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function normalizeQrSocialLinks(value: unknown): NormalizedReceiptTemplate['qr_social_links'] {
  if (!Array.isArray(value)) return []
  return value
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
    .map((entry, index) => ({
      id: String(entry.id || `qr-social-${index}`),
      label: String(entry.label || '').trim(),
      url: String(entry.url || '').trim(),
    }))
    .filter((entry) => entry.url !== '')
    .slice(0, 8)
}

export function normalizeReceiptTemplate(value: unknown): NormalizedReceiptTemplate {
  const saved = parseObject(value)
  const merged = {
    ...DEFAULT_RECEIPT_TEMPLATE,
    ...saved,
  }
  merged.qr_social_links = normalizeQrSocialLinks(merged.qr_social_links)

  // One-time upgrade. A template saved before revision 2 carries the old
  // KHR sub-line defaults as EXPLICIT true values, so merging new defaults
  // underneath them changes nothing -- the saved value always wins. Force the
  // four sub-lines off once, then stamp the revision so this never re-runs and
  // a later deliberate re-enable by the user is preserved.
  const savedRevision = Number(saved.template_revision) || 0
  if (savedRevision < RECEIPT_TEMPLATE_REVISION) {
    merged.show_item_khr = false
    merged.show_discount_khr = false
    merged.show_membership_discount_khr = false
    merged.show_delivery_khr = false
  }
  merged.template_revision = RECEIPT_TEMPLATE_REVISION

  // Any value other than the literal 'maximum' collapses to 'normal' -- a
  // corrupted/pre-feature record must never render as anything but the
  // default receipt colours.
  merged.text_contrast = normalizeReceiptTextContrast(merged.text_contrast)
  return merged
}

export function normalizeReceiptPrintSettings(value: unknown): ReceiptPrintSettings {
  const parsed = parseObject(value)
  const storedHighContrast = parsed.highContrastBold
  return {
    paperSize: String(parsed.paperSize || DEFAULT_RECEIPT_PRINT_SETTINGS.paperSize),
    highContrastBold: storedHighContrast === undefined
      ? DEFAULT_RECEIPT_PRINT_SETTINGS.highContrastBold
      : storedHighContrast === true || storedHighContrast === 1 || String(storedHighContrast).toLowerCase() === 'true',
    // Zero is a valid physical margin. Settings UI writes strings, but API,
    // import and older clients may send numeric 0; `||` silently changed
    // that to the 4mm default on the next normalize/save cycle.
    marginTop: String(parsed.marginTop ?? DEFAULT_RECEIPT_PRINT_SETTINGS.marginTop),
    marginRight: String(parsed.marginRight ?? DEFAULT_RECEIPT_PRINT_SETTINGS.marginRight),
    marginBottom: String(parsed.marginBottom ?? DEFAULT_RECEIPT_PRINT_SETTINGS.marginBottom),
    marginLeft: String(parsed.marginLeft ?? DEFAULT_RECEIPT_PRINT_SETTINGS.marginLeft),
    scale: String(parsed.scale || DEFAULT_RECEIPT_PRINT_SETTINGS.scale),
    customWidth: String(parsed.customWidth || DEFAULT_RECEIPT_PRINT_SETTINGS.customWidth),
    customHeight: String(parsed.customHeight || DEFAULT_RECEIPT_PRINT_SETTINGS.customHeight),
    // A record saved before this field existed (or any unrecognized value)
    // resolves to DEFAULT_RECEIPT_PRINT_SETTINGS.pageSizeMode -- 'driver-forms'
    // as of 2026-09-16 -- so an old saved settings blob with no explicit mode
    // (the exact production shape the owner's report was filed against) now
    // auto-fits the printer's own registered forms instead of repeating the
    // measured/driver mismatch. A record that DID save an explicit mode keeps
    // it untouched, same as before.
    pageSizeMode: RECEIPT_PAGE_SIZE_MODES.has(String(parsed.pageSizeMode))
      ? (String(parsed.pageSizeMode) as ReceiptPrintSettings['pageSizeMode'])
      : DEFAULT_RECEIPT_PRINT_SETTINGS.pageSizeMode,
    fixedPageLengthMm: (() => {
      const parsedLength = Number.parseFloat(String(parsed.fixedPageLengthMm ?? ''))
      return Number.isFinite(parsedLength) && parsedLength > 0
        ? String(parsedLength)
        : DEFAULT_RECEIPT_PRINT_SETTINGS.fixedPageLengthMm
    })(),
    driverFormWidthMm: (() => {
      const parsedWidth = Number.parseFloat(String(parsed.driverFormWidthMm ?? ''))
      return Number.isFinite(parsedWidth) && parsedWidth > 0
        ? String(parsedWidth)
        : DEFAULT_RECEIPT_PRINT_SETTINGS.driverFormWidthMm
    })(),
  }
}

export type ReceiptRendition = 'card' | 'full'

/** 80 x 50 paper prints the card; every other paper prints the full receipt. */
export function isReceiptCardPaper(printSettings: { paperSize?: unknown }): boolean {
  return String(printSettings.paperSize || '').toLowerCase() === '80x50mm'
}

// B5: the settings each rendition prints with -- one rule for the sale's Print
// menu and the Receipt Settings test prints, so a test prints what a sale
// prints. The card prints on its fixed 80x50 sheet with zero margins (the
// sheet IS the layout) and keeps the named preset: that is the explicit
// single-card intent, while an arbitrary custom 80 x 50 document remains a
// normal paginated document. The full receipt prints on the roll: an
// '80x50mm' paper setting maps to the 80mm roll, any other size is kept as
// the operator set it.
export function receiptRenditionPrintSettings(printSettings: ReceiptPrintSettings, rendition: ReceiptRendition): ReceiptPrintSettings {
  if (rendition === 'card') {
    return { ...printSettings, paperSize: '80x50mm', customWidth: '80', customHeight: '50', marginTop: '0', marginRight: '0', marginBottom: '0', marginLeft: '0' }
  }
  return isReceiptCardPaper(printSettings) ? { ...printSettings, paperSize: '80mm' } : printSettings
}

export function readReceiptPrintSettingsFromSettings(settings: Record<string, unknown> = {}): ReceiptPrintSettings {
  return normalizeReceiptPrintSettings(settings.receipt_print_settings)
}

export function buildAppliedReceiptConfig({
  settings = {},
  template = undefined,
  printSettings = undefined,
}: {
  settings?: Record<string, unknown>
  template?: unknown
  printSettings?: unknown
} = {}): AppliedReceiptConfig {
  const normalizedTemplate = normalizeReceiptTemplate(
    template === undefined ? settings.receipt_template : template,
  )
  const normalizedPrintSettings = normalizeReceiptPrintSettings(
    printSettings === undefined ? settings.receipt_print_settings : printSettings,
  )
  const serializedTemplate = JSON.stringify(normalizedTemplate)
  const serializedPrintSettings = JSON.stringify(normalizedPrintSettings)
  return {
    template: normalizedTemplate,
    printSettings: normalizedPrintSettings,
    serializedTemplate,
    serializedPrintSettings,
    settings: {
      ...settings,
      receipt_template: serializedTemplate,
      receipt_print_settings: serializedPrintSettings,
    },
  }
}
