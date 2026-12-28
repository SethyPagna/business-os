import type { D1Compat } from './db'
import { parseImportNumericValue } from './importNumbers'
import { saleStoredState } from './saleStatusResolution'

// A sales file may name receipts the shop already has: its own export, or a file that was sent before. Such a receipt is
// never booked a second time. With the same content it is left out; with other content the person has to look at it.

export interface PresentReceipt {
  receipt_number: string | null
  created_at: string | null; sale_status: string | null; payment_method: string | null
  discount_usd: number | null; tax_usd: number | null; amount_paid_usd: number | null; amount_paid_khr: number | null
  lines: Array<{ name: string | null; sku: string | null; barcode: string | null; quantity: number; price: number | null }>
}

const HOUR = 3_600_000
const SHOP_CLOCK = 7 * HOUR
const text = (value: unknown) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ')

export const salesReceiptPresent = (receipt: string) => ({ code: 'sales_import_receipt_present', params: { receipt }, message: `Receipt ${receipt} is already in the shop.` })
export const salesReceiptDiffers = (receipt: string) => ({
  code: 'sales_import_receipt_differs', params: { receipt },
  message: `Receipt ${receipt} is already in the shop with other content. Nothing was written. If it is another sale, change its number in the file, for example add the month.`,
})
export const salesNumberOnTwoDates = (receipt: string, row: number) => ({
  code: 'sales_import_number_on_two_dates', params: { receipt, row },
  message: `Receipt ${receipt} has two dates in the file, see row ${row}. Give each sale its own number, for example add the day.`,
})
/** One number given to the first of several sales must not join them: a line that has its own date may be a sale of its own. */
export const salesLineWithOwnDate = (row: number, receipt: string) => ({
  code: 'sales_import_line_with_own_date', params: { row, receipt },
  message: `Row ${row} has its own date but no receipt number. Write the number on it: ${receipt}, or another one if it is a sale of its own. Leave the row out if the shop has that sale already.`,
})
export const salesLineWithoutReceipt =(row: number) => ({
  code: 'sales_import_line_without_receipt', params: { row },
  message: `Row ${row} has no receipt number and no date, so its receipt is not known. Put it below the row with its receipt number.`,
})
export const salesSalePresent = (receipt: string) => ({
  code: 'sales_import_sale_present', params: { receipt },
  message: `This sale is already in the shop as receipt ${receipt}, with the same time, products and prices. Nothing was written. If it is another sale, give it a receipt number in the file.`,
})
export const salesReceiptArrived =(receipt: string) => `Receipt ${receipt} came into the shop while this file was applied. Nothing was written for it. Import the file again.`

/** The sales of the shop that carry one of these numbers, now or in the system they came from. What this import wrote itself is not among them. */
export async function readPresentReceipts(db: D1Compat, jobId: string, numbers: readonly string[]): Promise<Map<string, PresentReceipt[]>> {
  return readSales(db, jobId, numbers, `SELECT wanted.value AS name, s.id FROM json_each(@names) wanted CROSS JOIN sales s ON s.receipt_number=wanted.value
      UNION SELECT wanted.value, s.id FROM json_each(@names) wanted CROSS JOIN sales s ON s.legacy_receipt_number=wanted.value`)
}

const minuteOf = (saleAt: string) => saleAt.slice(0, 16)
/** The sales of the shop at these moments, by their minute: a sale without a number is known by its time and its lines. */
export async function readSalesAtMinutes(db: D1Compat, jobId: string, moments: readonly string[]): Promise<(saleAt: string) => PresentReceipt[]> {
  // A sale's time is stored with a T or with a space, by who wrote it.
  const minutes = [...new Set(moments.map(minuteOf))].flatMap((minute) => [minute, minute.replace('T', ' ')])
  const present = await readSales(db, jobId, minutes, "SELECT wanted.value AS name, s.id FROM json_each(@names) wanted CROSS JOIN sales s ON s.created_at>=wanted.value AND s.created_at<wanted.value||';'")
  return (saleAt) => [minuteOf(saleAt), minuteOf(saleAt).replace('T', ' ')].flatMap((minute) => present.get(minute) ?? [])
}

/** `found`: which sales belong to each of the names. What this import wrote itself is left out. */
async function readSales(db: D1Compat, jobId: string, names: readonly string[], found: string): Promise<Map<string, PresentReceipt[]>> {
  const present = new Map<string, PresentReceipt[]>()
  if (!names.length) return present
  const rows = await db.prepare(`WITH found AS (${found})
    SELECT found.name AS found_name, s.receipt_number, s.created_at, s.sale_status, s.payment_method, s.discount_usd, s.tax_usd, s.amount_paid_usd, s.amount_paid_khr,
      (SELECT json_group_array(json_object('name',si.product_name,'sku',si.sku,'barcode',p.barcode,'quantity',si.quantity,'price',si.applied_price_usd))
        FROM sale_items si LEFT JOIN products p ON p.id=si.product_id WHERE si.sale_id=s.id) AS lines
    FROM found CROSS JOIN sales s ON s.id=found.id
    WHERE substr(COALESCE(s.client_request_id,''),1,length(@own))<>@own`)
    .all<Omit<PresentReceipt, 'lines'> & { found_name: string; lines: string }>({ names: JSON.stringify(names), own: `sales-import:${jobId}:` })
  for (const row of rows) present.set(String(row.found_name), [...(present.get(String(row.found_name)) ?? []), { ...row, lines: JSON.parse(row.lines) }])
  return present
}

/** A cell the file leaves empty says nothing. */
const agrees = (cell: unknown, stored: number | null, step: number) => text(cell) === '' || Math.abs(parseImportNumericValue(cell, Number.NaN) - Number(stored || 0)) < step

function sameProduct(row: Record<string, unknown>, line: PresentReceipt['lines'][number]): boolean {
  const [sku, barcode, name] = [text(row.sku || row.product_sku), text(row.barcode), text(row.name || row.product_name)]
  if (sku && sku === text(line.sku)) return true
  if (barcode && line.barcode) return barcode === text(line.barcode) && (!name || name === text(line.name))
  return Boolean(name) && name === text(line.name) && !(sku && line.sku)
}

const momentOf = (stored: string | null) => Date.parse(/[zZ]$|[+-]\d\d:\d\d$/.test(String(stored)) ? String(stored) : `${String(stored).replace(' ', 'T')}Z`)

function sameMoment(cell: unknown, given: string | null, stored: string | null): boolean {
  if (!given) return true
  const [file, shop] = [Date.parse(given), momentOf(stored)]
  if (!/\d:\d\d/.test(String(cell))) return Math.floor((file + SHOP_CLOCK) / (24 * HOUR)) === Math.floor((shop + SHOP_CLOCK) / (24 * HOUR))
  // A spreadsheet drops the seconds; a file written in the other clock is seven hours off and still the same sale.
  return [0, SHOP_CLOCK].some((shift) => Math.abs(file + shift - shop) < 60_000)
}

/** Whether these rows of one receipt say what the shop has: the day and time, the products with their quantity and price, and the money. */
export function isSameReceipt(rows: ReadonlyArray<Record<string, unknown>>, saleAt: string | null, status: string, stored: PresentReceipt): boolean {
  const first = rows[0]
  return sameMoment(first.sale_date, saleAt, stored.created_at)
    && saleStoredState({ sale_status: status }).saleStatus === saleStoredState({ sale_status: stored.sale_status }).saleStatus
    && (text(first.payment_method) === '' || text(first.payment_method) === text(stored.payment_method))
    && agrees(first.discount_usd, stored.discount_usd, 0.0051) && agrees(first.tax_usd, stored.tax_usd, 0.0051)
    && agrees(first.amount_paid_usd, stored.amount_paid_usd, 0.0051) && agrees(first.amount_paid_khr, stored.amount_paid_khr, 1)
    && hasSameLines(rows, stored)
}

/** The same products with the same quantity and price, in any order. */
export function hasSameLines(rows: ReadonlyArray<Record<string, unknown>>, stored: PresentReceipt): boolean {
  const lines = [...stored.lines]
  return rows.length === lines.length && rows.every((row) => {
    const at = lines.findIndex((line) => sameProduct(row, line) && text(row.quantity) !== '' && agrees(row.quantity, line.quantity, 1e-6) && agrees(row.unit_price_usd, line.price, 0.0051))
    if (at < 0) return false
    lines.splice(at, 1)
    return true
  })
}

/**
 * The app's own receipt number names the shop's clock at the sale, so it shows in which clock a file wrote its dates: the
 * shop's, or UTC as the sales export does. Null when the number or the date does not say.
 */
export function clockOfSaleDate(receipt: string, cell: unknown, saleAt: string | null): 'shop' | 'utc' | null {
  const stamp = receipt.match(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)(?:-[A-Z0-9]{1,4})?$/i)
  if (!stamp || !saleAt || !/\d:\d\d/.test(String(cell))) return null
  const [year, month, day, hour, minute, second] = stamp.slice(1).map(Number)
  const minted = Date.UTC(year, month - 1, day, hour, minute, second) - SHOP_CLOCK
  const near = (shift: number) => Math.abs(Date.parse(saleAt) + shift - minted) <= HOUR / 6
  return near(0) ? 'shop' : near(SHOP_CLOCK) ? 'utc' : null
}

export const fromUtcClock = (saleAt: string) => new Date(Date.parse(saleAt) + SHOP_CLOCK).toISOString()
