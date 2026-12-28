// What the server says an import is about to change (cloudflare/src/lib/importStockPlan.ts), and when a person has to see it.
export interface StockChange { productId: number; name: string; branch: string; from: number; to: number }
export interface StockChangeSummary {
  lines: StockChange[]
  lineCount: number
  totals: { from: number; to: number }
  zero: { count: number; key: string; lines: StockChange[] }
  fraction?: { count: number; lines: StockChange[] }
}
/** `redacted`: a field this person may not see (supplier, costs). Only its name arrives, no count and no values. */
export interface ImportFieldChange { field: string; count?: number; examples?: Array<{ name: string; from: unknown; to: unknown }>; redacted?: boolean }
export interface RefusedRow { rowNumber: number; identifier?: string | null; code?: string | null; params?: Record<string, unknown> | null; message?: string | null }
export interface RefusedRows { count: number; rows: RefusedRow[] }
export interface ImportPlan extends StockChangeSummary {
  created?: number
  /** The import that already applied this same file with the same action: applying it again moves the stock again. */
  sameFile?: { id: string; at: string; by: string; counted?: boolean; sales?: boolean }
  /** Rows an earlier import wrote already, and which one. They are left out unless the person has them written again. */
  known?: { count: number; imports: Array<{ id: string; at: string; by: string; count: number }>; rows: Array<{ rowNumber: number; name: string; id: string; set?: number; now?: number }> }
  /** A sales file only: the receipts the shop has already. They are left out. */
  present?: { count: number; rows: Array<{ rowNumber: number; receipt: string }> }
  /** Lines of a sales file without a receipt number, with the new receipt they count to. */
  attached?: { count: number; rows: Array<{ rowNumber: number; name: string; receipt: string }> }
  /** A stock sheet only: products booked as a sale and for how much, and products whose stock is corrected downward. */
  sold?: { count: number; usd: number }
  lowered?: { count: number }
  refused?: RefusedRows
  /** Rows that bring goods and leave the received date empty. */
  receivedToday?: { count: number }
  fields?: ImportFieldChange[]
  /** Values in the file that stay unwritten: `from` is what the product keeps, `to` what the file says. */
  unused?: ImportFieldChange[]
}

type Translate = (key: string, fallback: string) => string

/** How many values stay unwritten; a field without a count stands for one. */
export const importUnusedCount = (unused: readonly ImportFieldChange[]): number => unused.reduce((sum, entry) => sum + (entry.count ?? 1), 0)

/** An import that only adds new products, or changes nothing, goes on by itself. */
export function importPlanNeedsALook(plan: ImportPlan | null | undefined): boolean {
  return Boolean(plan && (plan.lineCount || plan.sameFile || plan.known?.count || plan.present?.count || plan.attached?.count || plan.zero?.count || plan.refused?.count || plan.fields?.length || plan.unused?.length))
}

/** What the person has said yes to by confirming the plan as it is shown. */
export function importApprovalAnswers(plan: ImportPlan | null | undefined, zeroConfirmed: string): { confirmZeroKey?: string; confirmSameFile?: string } {
  return { ...(zeroConfirmed ? { confirmZeroKey: zeroConfirmed } : {}), ...(plan?.sameFile ? { confirmSameFile: plan.sameFile.id } : {}) }
}

/**
 * For a file that was sent to apply by itself: it stops only for something a person has to say yes to. Stock and details that
 * change as the file says are no such thing.
 */
export function importPlanNeedsAYes(plan: ImportPlan | null | undefined): boolean {
  return Boolean(plan && (plan.sameFile || plan.known?.count || plan.zero?.count || plan.refused?.count || plan.unused?.length || plan.fraction?.count))
}

/** The answer of GET /:id/stock-plan, or null when it is not one (an older server has no such page). */
export function readImportPlan(value: unknown): ImportPlan | null {
  const plan = (value as { plan?: ImportPlan } | null)?.plan
  return plan && Array.isArray(plan.lines) && plan.zero && plan.totals ? plan : null
}

/** What a finished import left out though its step showed it as to be written: another import wrote it meanwhile. */
export interface ImportLeftOutSince { count: number; skipped: number; rows: Array<{ row: number; name: string; at: string; by: string }> }

/** The server reads the file once more: after an update of the app, or with the rows the person has written again. */
export const isImportReadAgain = (error: unknown): boolean => ['import_read_again', 'import_rows_again'].includes(String((error as { code?: string } | null)?.code))

/** Why the server did not apply an import, in the person's language where this page knows the reason. */
export function importApprovalErrorText(error: unknown, translate: Translate): string {
  const { code, params } = (error ?? {}) as { code?: string; params?: { row_numbers?: unknown; date?: unknown; person?: unknown; file?: unknown } | null }
  if (code === 'import_sheet_running') {
    return fillCount(translate('import_sheet_running', '{person} is importing the stock sheet {file} since {date}. Nothing was changed. Wait until it is finished, then confirm again.'),
      { person: '', file: '', date: '', ...params })
  }
  if (code === 'import_same_file') {
    return translate('import_same_file', 'This file was already imported on {date} by {person}. Look at the import and confirm it again.')
      .replace('{date}', String(params?.date ?? '')).replace('{person}', String(params?.person ?? ''))
  }
  if (code === 'import_stock_to_zero') return translate('import_stock_to_zero', 'The products that go to 0 have changed. Look at the list again and confirm.')
  if (code === 'import_read_again') return translate('import_read_again', 'The app was updated after this file was read. It is being read again now. Look at it in a moment and confirm.')
  if (code === 'import_rows_again') return translate('import_rows_again', 'The file is being read again with these rows. Look at it in a moment and confirm.')
  if (code === 'product_price_edit_required' && params?.row_numbers) return translate('import_price_rows', 'You do not have permission to change product prices. Leave the price empty or ask someone who may. Rows: {row_numbers}').replace('{row_numbers}', String(params.row_numbers))
  return error instanceof Error && error.message ? error.message : translate('import_apply_failed', 'Could not approve import')
}

const FIELD_LABELS: Record<string, readonly [string, string]> = {
  name: ['name', 'Name'], sku: ['sku', 'SKU'], barcode: ['barcode', 'Barcode'], category: ['category', 'Category'], categories: ['categories', 'Categories'], brand: ['brand', 'Brand'],
  brands: ['import_field_brands', 'Brands'], unit: ['unit', 'Unit'], supplier: ['supplier', 'Supplier'], description: ['description', 'Description'], selling_price_usd: ['selling_price_usd', 'Selling price (USD)'],
  selling_price_khr: ['selling_price_khr', 'Selling price (KHR)'], wholesale_price_usd: ['wholesale_price_usd_full', 'Wholesale price (USD)'], wholesale_price_khr: ['wholesale_price_khr_full', 'Wholesale price (KHR)'],
  cost_price_usd: ['cost_price_usd', 'Cost price (USD)'], cost_price_khr: ['cost_price_khr', 'Cost price (KHR)'], low_stock_threshold: ['low_stock_threshold', 'Low Stock Alert At'],
  out_of_stock_threshold: ['out_of_stock_threshold', 'No Stock At'], expiry_date: ['expiry_date', 'Expiry date'], expiry_alert_days: ['product_expiry_alert_days', 'Expiry alert days'],
  discount_enabled: ['promo_discount_enabled', 'Discount enabled'], discount_type: ['discount_type', 'Discount Type'], discount_percent: ['discount_percent', 'Percent off'],
  discount_amount_usd: ['discount_amount_usd', 'Discount amount (USD)'], discount_amount_khr: ['discount_amount_khr', 'Discount amount (KHR)'], discount_label: ['discount_label', 'Badge label'],
  discount_badge_color: ['import_field_badge_color', 'Badge color'], discount_starts_at: ['import_field_discount_starts', 'Discount starts'], discount_ends_at: ['import_field_discount_ends', 'Discount ends'],
  image_path: ['image', 'Image'],
  // Only among the values that are not used: a known product's stock is written in the branch the row names.
  stock_quantity: ['import_unused_stock', 'Stock, no branch named'],
  received_date: ['import_unused_received', 'Received date, no stock in the row'],
}

export function importFieldLabel(field: string, translate: Translate): string {
  const label = Object.prototype.hasOwnProperty.call(FIELD_LABELS, field) ? FIELD_LABELS[field] : null
  return label ? translate(label[0], label[1]) : field.replaceAll('_', ' ')
}

export function importFieldValue(field: string, value: unknown, translate: Translate): string {
  if (field === 'discount_enabled') return Number(value) ? translate('yes', 'Yes') : translate('no', 'No')
  const text = String(value ?? '').trim()
  if (!text) return translate('import_plan_empty', 'empty')
  if (field === 'categories' || field === 'brands') return text.split('||').join(', ')
  if (typeof value === 'number') return importQuantityText(value)
  return text.length > 60 ? `${text.slice(0, 60)}…` : text
}

export function importQuantityText(value: number): string {
  return (Math.round(Number(value) * 1e4) / 1e4).toLocaleString('en-US', { maximumFractionDigits: 4 })
}

export function fillCount(text: string, values: Record<string, unknown>): string {
  return text.replace(/\{(\w+)\}/g, (token, name) => (Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : token))
}
