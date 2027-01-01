// The Stock Session model (UI-STOCK spec sections 4, 5): the persisted draft,
// the mode a reopened float starts in, and the pure rules the float and its
// tests share. React-free on purpose.
import { adjustBranchQuantity, receiptDeclaresFree, scopedSetPreview, STOCK_RECEIPT_GATE_FALLBACKS, STOCK_RECEIPT_GATE_KEYS, stockReceiptGateCode, type StockReceiptGateCode } from './stockReceiptFields.ts'
import { multiplyMoney4, roundMoney4, sellingPriceCeilCent, subtractMoney4 } from './moneyPrecision.ts'
import { matchCostsToPaid, paidItemsTotal, supplierTotalMatches } from './stockSessionMath.ts'
import { formatBatchReceivedDate, lotCodeAsDate } from './batchLabel.ts'
import { batchReceivedInstant, sortLotsForDisplay } from './lotDisplayOrder.ts'
import type { ProductRecord } from './productGrouping.ts'
import { stockKindNoteAsks, stockKindNoteRefusal, stockKindNoteWire, withServerAsk, type StockKindNoteAsks, type StockRuleAsk } from './stockKindNote.ts'
import type { FastStockInCommitLine } from '../api/inventoryWriteTransport.ts'
import type { HeldStep } from './heldStock.ts'

export type StockMode = 'add' | 'remove' | 'set'
export const STOCK_MODES: readonly StockMode[] = ['add', 'remove', 'set']
export type StockSessionStep = 'items' | 'payment' | 'review'
export type StockLineStatus = 'queued' | 'saving' | 'saved' | 'error'
/** 'new' = a new received date (Add); 'none' = no dated lot, the branch total; a number = that lot. */
export type LotChoice = 'new' | 'none' | number
export type SessionSupplier = { supplierId: number | null; supplierName: string }
export type PaymentStatus = 'paid' | 'credit'

export interface StockSessionProduct extends ProductRecord {
  id: number | string
  name?: string | null
  barcode?: string | null
  brand?: string | null
  stock_quantity?: number | string | null
  cost_price_usd?: number | string | null
  purchase_price_usd?: number | string | null
  selling_price_usd?: number | string | null
  selling_price_khr?: number | string | null
  wholesale_price_usd?: number | string | null
  branch_stock?: Array<{ branch_id?: number | string | null; branch_name?: string | null; quantity?: number | string | null }>
}

export type StockSessionLine = {
  key: string
  // Migration 0192 per-line dedup id: minted once when queued, never regenerated.
  requestId: string
  // A 0192 guard refusal this line cannot recover from under its own id.
  needsRemoval?: boolean
  /** quantityOnly: the branch figure read since the line was entered, when it differs. Not sent until the person confirms it. */
  stockNow?: number
  product: StockSessionProduct
  productName: string
  mode: StockMode
  /** Add: paid units. Remove: units out. Set: the target. */
  quantity: number
  /** Add only: units the supplier gave at no cost. */
  freeQuantity: number
  /** Add: the unit cost PAID (4 dp), before free units dilute it. Set with a new received date: the cost of the units it adds. */
  unitCost: string
  /** The cost as typed on the Items step, so Payment's reset can restore it. */
  typedUnitCost?: string
  /** Add only: the selling price for the product; equal to the current one = unchanged. */
  sellingPrice: string
  /** Add only: the wholesale price, by the same rule. A line queued before 30 Dec 2026 has none. */
  wholesalePrice?: string
  /** Add by a person who may not edit costs: units put on an existing received date, saved as a count correction. No cost, price or payment. */
  quantityOnly?: true
  /** v1 lines carried an explicit $0 declaration; kept so an old draft commits as queued. */
  freeGoods: boolean
  expiryDate: string
  batchChoice: LotChoice
  batchLabel: string
  /** Add onto an existing lot: the supplier it already names (first attribution sticks). */
  lotSupplierName?: string
  /** False: that lot names no supplier, so one is asked for even of a person who cannot see suppliers. */
  lotSourceKnown?: boolean
  setScope?: 'lot' | 'branch'
  /** The lot figure the line was previewed against (Set guard, Remove/Set review). */
  expectedLotQuantity?: number
  /** Set: what all received dates of the product held at the branch then. */
  datesQuantity?: number
  /** Set: changes of the held (damaged) figure, sent just before the Set. expectedLotQuantity, datesQuantity and branchShift describe the stock after them; lotBefore is the date as it is now. */
  held?: { steps: HeldStep[]; lotBefore: number; branchShift: number }
  /** Remove, and a Set that lowers: the saved Reason, by its label. '' on a line queued before it was asked: it stays, but cannot be sent until one is chosen. */
  savedReason: string
  /** Remove and Set: the Note. Add: the reason, which may be blank. */
  reason: string
  conditionTag: string
  createdProduct: boolean
  /** Add of a product created in this session: the held ProductForm payload. */
  createPayload?: Record<string, unknown> | null
  createRequestId?: string
  /** What the server asked for when it refused this line by the stock rule. It is asked here from then on, whatever this page's own figures say. */
  asked?: StockRuleAsk[]
  status: StockLineStatus
  detail: string
}

export type StockSessionDraft = {
  version: 2
  sessionId: number
  mode: StockMode
  step: StockSessionStep
  brand: string
  branchId: string
  receivedDate: string
  supplier: SessionSupplier
  paymentStatus: PaymentStatus
  creditDueDate: string
  /** '' follows the items total; anything else is what the operator typed. */
  paidAmount: string
  query: string
  picked: StockSessionProduct | null
  quantity: string
  unitCost: string
  sellingPrice: string
  wholesalePrice: string
  /** Add: the units given at no cost, as typed. */
  freeUnits: string
  expiryDate: string
  savedReason: string
  reason: string
  conditionTag: string
  batchChoice: LotChoice
  createPayload: Record<string, unknown> | null
  createRequestId: string
  scannedBarcode: string
  createdProductIds: string[]
  /** The listed line that stands in the window: without it a reload would take the correction for a second line. */
  editingKey?: string
  lines: StockSessionLine[]
}

const asString = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback)
/** A draft of the page before 6.0.5050 has no wholesale price of its own: the one its new product or its product carries. */
const heldWholesale = (from: unknown): string => String(Number((from as { wholesale_price_usd?: unknown } | null | undefined)?.wholesale_price_usd) || '')
const isMode = (value: unknown): value is StockMode => value === 'add' || value === 'remove' || value === 'set'
const isStep = (value: unknown): value is StockSessionStep => value === 'items' || value === 'payment' || value === 'review'

function normalizeLotChoice(value: unknown): LotChoice {
  if (value === 'none') return 'none'
  const id = Number(value)
  return typeof value === 'number' && Number.isSafeInteger(id) && id > 0 ? id : 'new'
}

function normalizeLine(raw: unknown, mintRequestId: () => string): StockSessionLine | null {
  if (!raw || typeof raw !== 'object') return null
  const line = raw as Partial<StockSessionLine> & Record<string, unknown>
  if (!line.product || typeof line.product !== 'object') return null
  const mode = isMode(line.mode) ? line.mode : 'add'
  const status: StockLineStatus = line.status === 'saved' || line.status === 'error' ? line.status : 'queued'
  const quantity = Number(line.quantity)
  const free = Number(line.freeQuantity)
  return {
    key: asString(line.key) || `${String(line.product.id)}-${mintRequestId()}`,
    requestId: asString(line.requestId) || mintRequestId(),
    ...(line.needsRemoval ? { needsRemoval: true } : {}),
    ...(mode === 'add' && line.quantityOnly === true ? { quantityOnly: true as const } : {}),
    ...(mode === 'add' && typeof line.stockNow === 'number' && Number.isFinite(line.stockNow) ? { stockNow: line.stockNow } : {}),
    product: line.product as StockSessionProduct,
    productName: asString(line.productName) || String(line.product.name || `#${line.product.id}`),
    mode,
    quantity: Number.isFinite(quantity) ? quantity : 0,
    freeQuantity: mode === 'add' && Number.isSafeInteger(free) && free > 0 ? free : 0,
    unitCost: mode === 'add' || (mode === 'set' && line.batchChoice === 'new') ? asString(line.unitCost) : '',
    ...(typeof line.typedUnitCost === 'string' ? { typedUnitCost: line.typedUnitCost } : {}),
    sellingPrice: mode === 'add' ? asString(line.sellingPrice) : '',
    wholesalePrice: mode === 'add' ? asString(line.wholesalePrice ?? heldWholesale(line.createPayload)) : '',
    freeGoods: mode === 'add' && line.freeGoods === true,
    expiryDate: mode === 'add' ? asString(line.expiryDate) : '',
    batchChoice: normalizeLotChoice(line.batchChoice),
    batchLabel: asString(line.batchLabel),
    ...(asString(line.lotSupplierName).trim() ? { lotSupplierName: asString(line.lotSupplierName).trim() } : {}),
    ...(line.lotSourceKnown === false ? { lotSourceKnown: false } : {}),
    ...(line.setScope === 'lot' || line.setScope === 'branch' ? { setScope: line.setScope } : {}),
    ...(Number.isFinite(Number(line.expectedLotQuantity)) && line.expectedLotQuantity != null ? { expectedLotQuantity: Number(line.expectedLotQuantity) } : {}),
    ...(line.datesQuantity != null && Number.isFinite(Number(line.datesQuantity)) ? { datesQuantity: Number(line.datesQuantity) } : {}),
    ...(mode === 'set' && line.held && Array.isArray(line.held.steps) && line.held.steps.length ? { held: line.held } : {}),
    savedReason: mode === 'add' ? '' : asString(line.savedReason),
    reason: asString(line.reason),
    conditionTag: asString(line.conditionTag),
    createdProduct: Boolean(line.createdProduct),
    ...(line.createPayload && typeof line.createPayload === 'object' ? { createPayload: line.createPayload } : {}),
    ...(typeof line.createRequestId === 'string' && line.createRequestId ? { createRequestId: line.createRequestId } : {}),
    ...(Array.isArray(line.asked) && line.asked.length ? { asked: line.asked.filter((ask) => ask === 'reason' || ask === 'note' || ask === 'date') } : {}),
    // A line caught mid-save by a reload was never answered; it is queued again.
    status: line.status === 'saving' ? 'queued' : status,
    detail: asString(line.detail),
  }
}

/** Every field a fresh session starts with; the caller's header seeds branch/date/supplier/payment. */
export function emptyStockSessionDraft(seed: {
  sessionId: number
  mode: StockMode
  branchId: string
  receivedDate: string
  supplier?: SessionSupplier
  paymentStatus?: PaymentStatus
  creditDueDate?: string
}): StockSessionDraft {
  return {
    version: 2,
    sessionId: seed.sessionId,
    mode: seed.mode,
    step: 'items',
    brand: '',
    branchId: seed.branchId,
    receivedDate: seed.receivedDate,
    supplier: seed.supplier || { supplierId: null, supplierName: '' },
    paymentStatus: seed.paymentStatus || 'paid',
    creditDueDate: seed.creditDueDate || '',
    paidAmount: '',
    query: '',
    picked: null,
    quantity: '1',
    unitCost: '',
    sellingPrice: '',
    wholesalePrice: '',
    freeUnits: '',
    expiryDate: '',
    savedReason: '',
    reason: '',
    conditionTag: '',
    batchChoice: seed.mode === 'add' ? 'new' : 'none',
    createPayload: null,
    createRequestId: '',
    scannedBarcode: '',
    createdProductIds: [],
    lines: [],
  }
}

/**
 * A stored fast_stockin draft (v1 from before the Stock Session, or v2) as a
 * v2 draft, or null when it is not one. v1 lines keep their frozen mode and
 * gain the v2 fields at their neutral defaults.
 */
export function normalizeStockSessionDraft(raw: unknown, mintRequestId: () => string): StockSessionDraft | null {
  if (!raw || typeof raw !== 'object') return null
  const draft = raw as Record<string, unknown>
  const supplier = draft.supplier && typeof draft.supplier === 'object' ? draft.supplier as Partial<SessionSupplier> : {}
  const lines = Array.isArray(draft.lines)
    ? draft.lines.flatMap((line) => { const normalized = normalizeLine(line, mintRequestId); return normalized ? [normalized] : [] })
    : []
  const mode = isMode(draft.mode) ? draft.mode : (lines[0]?.mode || 'add')
  const picked = draft.picked && typeof draft.picked === 'object' ? draft.picked as StockSessionProduct : null
  return {
    version: 2,
    sessionId: Number.isSafeInteger(Number(draft.sessionId)) && Number(draft.sessionId) > 0 ? Number(draft.sessionId) : Date.now(),
    mode,
    step: isStep(draft.step) ? draft.step : 'items',
    brand: asString(draft.brand),
    branchId: draft.branchId == null ? '' : String(draft.branchId),
    receivedDate: asString(draft.receivedDate),
    supplier: {
      supplierId: supplier.supplierId == null || !Number.isFinite(Number(supplier.supplierId)) ? null : Number(supplier.supplierId),
      supplierName: asString(supplier.supplierName),
    },
    paymentStatus: draft.paymentStatus === 'credit' ? 'credit' : 'paid',
    creditDueDate: asString(draft.creditDueDate),
    paidAmount: asString(draft.paidAmount),
    query: asString(draft.query),
    picked,
    quantity: asString(draft.quantity, '1'),
    unitCost: asString(draft.unitCost),
    sellingPrice: asString(draft.sellingPrice),
    wholesalePrice: asString(draft.wholesalePrice ?? (heldWholesale(draft.createPayload) || heldWholesale(picked))),
    freeUnits: asString(draft.freeUnits),
    expiryDate: asString(draft.expiryDate),
    savedReason: asString(draft.savedReason),
    reason: asString(draft.reason),
    conditionTag: asString(draft.conditionTag),
    batchChoice: normalizeLotChoice(draft.batchChoice),
    createPayload: draft.createPayload && typeof draft.createPayload === 'object' ? draft.createPayload as Record<string, unknown> : null,
    createRequestId: asString(draft.createRequestId),
    scannedBarcode: asString(draft.scannedBarcode),
    createdProductIds: Array.isArray(draft.createdProductIds) ? draft.createdProductIds.map(String) : [],
    ...(picked && lines.some((line) => line.key === draft.editingKey && line.status !== 'saved') ? { editingKey: String(draft.editingKey) } : {}),
    lines,
  }
}

/**
 * The mode the float opens in (S1). A draft that holds Items is that session,
 * so it keeps its own mode; otherwise the caller's choice wins and a leftover
 * draft mode is ignored.
 */
export function resolveOpeningMode(draft: Pick<StockSessionDraft, 'mode' | 'lines'> | null | undefined, initialMode?: StockMode | null): StockMode {
  if (draft && draft.lines.length > 0) return isMode(draft.mode) ? draft.mode : (draft.lines[0]?.mode || 'add')
  return isMode(initialMode) ? initialMode : 'add'
}

/**
 * The draft the float actually opens with. Without Items, an entry row typed
 * for another mode (a Set target, a Remove lot) means nothing in the resolved
 * mode, so it is dropped; the shared details stay.
 */
export function openingDraft(draft: StockSessionDraft, initialMode?: StockMode | null): StockSessionDraft {
  const mode = resolveOpeningMode(draft, initialMode)
  if (mode === draft.mode) return draft
  const fresh = emptyStockSessionDraft({
    sessionId: draft.sessionId, mode, branchId: draft.branchId, receivedDate: draft.receivedDate,
    supplier: draft.supplier, paymentStatus: draft.paymentStatus, creditDueDate: draft.creditDueDate,
  })
  return { ...fresh, brand: draft.brand, createdProductIds: draft.createdProductIds }
}

/** Mode is session-level: once Items holds a line the other modes wait (owner Q1 default). */
export function modeSwitchBlocked(lines: readonly unknown[]): boolean {
  return lines.length > 0
}

/** Payment is asked for received goods only: not for Remove, Set, or an Add that only puts units on an existing date. */
export function sessionSteps(mode: StockMode, lines: readonly Pick<StockSessionLine, 'mode' | 'quantityOnly'>[]): StockSessionStep[] {
  const adds = lines.filter((line) => line.mode === 'add')
  return (adds.length ? adds.some((line) => !line.quantityOnly) : mode === 'add') ? ['items', 'payment', 'review'] : ['items', 'review']
}

const toNumber = (value: unknown): number => {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/** A product created in this session that has not been written yet. */
export function lineNeedsCreate(line: Pick<StockSessionLine, 'createPayload' | 'product'>): boolean {
  return Boolean(line.createPayload) && !(Number(line.product.id) > 0)
}

/** A new product by someone who cannot give a cost: the product alone, with no units and no received date. */
export function lineIsProductOnly(line: Pick<StockSessionLine, 'quantityOnly' | 'createPayload' | 'quantity'>): boolean {
  return Boolean(line.quantityOnly && line.createPayload) && line.quantity === 0
}

// A quantity-only Add carries no figure the server can check, so the branch figure is read again before it is sent.

export function linesToLookAt(lines: readonly StockSessionLine[]): StockSessionLine[] {
  return lines.filter((line) => line.quantityOnly && !lineIsProductOnly(line) && line.status !== 'saved' && !line.needsRemoval && Number(line.product.id) > 0)
}

/** Each such line with the figure it must still be confirmed for. `unread`: the lines whose product `read` does not hold. */
export function markStockChanged(lines: StockSessionLine[], branchId: string, read: readonly StockSessionProduct[]): { lines: StockSessionLine[]; unread: string[] } {
  const now = new Map(read.map((product) => [Number(product.id), product]))
  const looked = new Set(linesToLookAt(lines))
  const unread: string[] = []
  let changed = false
  const next = lines.map((line) => {
    if (!looked.has(line)) return line
    const product = now.get(Number(line.product.id))
    if (!product) { unread.push(line.key); return line }
    const figure = adjustBranchQuantity(product.branch_stock, branchId, product.stock_quantity)
    // Handed over without a figure: nobody saw one, so the figure read is the first and nothing has changed.
    if (!Array.isArray(line.product.branch_stock)) { changed = true; return withStockNow({ ...line, stockNow: figure }, branchId) }
    const stockNow = figure === adjustBranchQuantity(line.product.branch_stock, branchId, line.product.stock_quantity) ? undefined : figure
    if (stockNow === line.stockNow) return line
    changed = true
    const { stockNow: _was, ...rest } = line
    return stockNow === undefined ? rest : { ...rest, stockNow }
  })
  return { lines: changed ? next : lines, unread }
}

/** The figure the person confirmed is the line's own from here on. */
export function withStockNow(line: StockSessionLine, branchId: string): StockSessionLine {
  if (line.stockNow === undefined) return line
  const { stockNow, ...rest } = line
  const others = (line.product.branch_stock || []).filter((row) => Number(row.branch_id) !== Number(branchId))
  return { ...rest, product: { ...line.product, branch_stock: [...others, { branch_id: Number(branchId), quantity: stockNow }] } }
}

/** Owner "qty 0 + free = declared free": the gate reads it as the $0 declaration. */
export function lineDeclaresFree(line: Pick<StockSessionLine, 'quantity' | 'freeQuantity' | 'freeGoods'>): boolean {
  return receiptDeclaresFree({ freeGoods: line.freeGoods, quantity: line.quantity, freeQuantity: line.freeQuantity })
}

/** The unit cost the wire carries for an Add line: the paid cost, 0 for a fully free line. */
export function lineWireUnitCost(line: Pick<StockSessionLine, 'quantity' | 'freeQuantity' | 'unitCost'>): number | null {
  if (toNumber(line.quantity) === 0 && toNumber(line.freeQuantity) > 0) return 0
  const typed = String(line.unitCost ?? '').trim()
  if (typed === '') return null
  const cost = Number(typed)
  return Number.isFinite(cost) && cost >= 0 ? roundMoney4(cost) : null
}

/** What the supplier is paid for this line: paid units x paid cost; free units cost nothing. */
export function linePaidTotal(line: Pick<StockSessionLine, 'mode' | 'quantity' | 'unitCost'>): number {
  if (line.mode !== 'add') return 0
  return multiplyMoney4(Math.max(0, toNumber(line.unitCost)), Math.max(0, toNumber(line.quantity)))
}

export function sessionItemsTotal(lines: readonly Pick<StockSessionLine, 'mode' | 'quantity' | 'unitCost'>[]): number {
  return paidItemsTotal(lines.filter((line) => line.mode === 'add').map((line) => ({ qty: Math.max(0, toNumber(line.quantity)), unitCost: Math.max(0, toNumber(line.unitCost)) })))
}

function priceChange(typedPrice: string | undefined, stored: number | string | null | undefined): number | null {
  const typed = String(typedPrice ?? '').trim()
  if (typed === '') return null
  const next = Number(typed)
  if (!Number.isFinite(next) || next < 0) return null
  const entered = sellingPriceCeilCent(next)
  const current = stored == null || String(stored).trim() === '' ? null : sellingPriceCeilCent(toNumber(stored))
  return current === entered ? null : entered
}

/** The selling price a line would write, or null when it leaves the product's price alone. */
export function lineSellingPriceChange(line: Pick<StockSessionLine, 'mode' | 'sellingPrice' | 'product'>): number | null {
  return line.mode === 'add' ? priceChange(line.sellingPrice, line.product.selling_price_usd) : null
}

/** The wholesale price a line would write. A product without one stores 0. */
export function lineWholesalePriceChange(line: Pick<StockSessionLine, 'mode' | 'wholesalePrice' | 'product'>): number | null {
  return line.mode === 'add' ? priceChange(line.wholesalePrice, line.product.wholesale_price_usd ?? 0) : null
}

export type LineRequestContext = {
  branchId: string
  receivedDate: string
  supplier: SessionSupplier
  paymentStatus: PaymentStatus
  creditDueDate: string
  sessionId: number
  canEditPrice: boolean
  /** Add with a condition tag: the typed reason, else the session label (utils/stockLineReason.ts). Remove and Set send the person's own Note and nothing else. */
  reasonFor: (line: StockSessionLine) => string
}

/** What this line has to say about itself: Reason and Note, only the Note, or neither. Read from the same before and after as its review. */
export function stockLineAsks(line: StockSessionLine, branchId: string): StockKindNoteAsks | null {
  // Units put on a date without a receipt say why, as a higher Set does.
  if (line.quantityOnly) return lineIsProductOnly(line) ? null : 'note'
  const { stockBefore, stockAfter, asks } = reviewStockLine(line, branchId)
  // A change of the held figure is written with the Note, even where the Set itself changes nothing.
  return withServerAsk(stockKindNoteAsks({ mode: line.mode, ...(asks ?? { from: stockBefore, to: stockAfter }), conditionTag: line.conditionTag }), line.held ? ['note', ...(line.asked || [])] : line.asked)
}

/** The requests a Set sends before itself, one per changed held figure (utils/heldStock.ts). Each has its own saved id, so a repeat of the save answers it again. */
export function buildHeldStepRequests(line: StockSessionLine, ctx: Pick<LineRequestContext, 'branchId' | 'sessionId'>): FastStockInCommitLine[] {
  if (line.mode !== 'set' || !line.held) return []
  const productId = Number(line.product.id)
  const branchId = Number(ctx.branchId)
  const reason = line.reason.trim()
  return line.held.steps.map((step, index) => {
    const key = `${line.key}#held${index}`
    // The id says what the step starts from: sent again it repeats nothing; the same change asked after the figures moved is new.
    const client_request_id = `${line.requestId}-${step.action}${index}-${step.quantity}-${step.after}-${line.expectedLotQuantity ?? 0}`.replace(/[^A-Za-z0-9_-]/g, '_')
    return step.action === 'hold'
      ? { key, wire: 'adjust', body: { productId, type: 'remove', quantity: step.quantity, conditionTag: step.tag, reason, branchId, batchId: line.batchChoice, sessionId: ctx.sessionId, client_request_id } }
      : { key, wire: 'tagged', body: { action: step.action, productId, branchId, quantity: step.quantity, conditionTag: step.tag, reason, client_request_id } }
  })
}

/**
 * One line's wire request. The frozen mode decides the writer: Add goes to the
 * batch-receipt kernel (POST /api/batches), a tagged Add, Remove and Set to
 * POST /api/inventory/adjust. Fields that only some lines use are left off
 * rather than sent empty, so an older line's retry keeps its 0192 fingerprint.
 */
export function buildStockLineRequest(line: StockSessionLine, ctx: LineRequestContext): FastStockInCommitLine {
  const productId = Number(line.product.id)
  const branchId = Number(ctx.branchId)
  const batchId = typeof line.batchChoice === 'number' ? line.batchChoice : null
  const kindNote = stockKindNoteWire({ reason: line.savedReason, note: line.reason }, stockLineAsks(line, ctx.branchId))
  if (line.mode === 'remove') {
    return { key: line.key, wire: 'adjust', body: {
      productId, type: 'remove', quantity: line.quantity,
      conditionTag: line.conditionTag || undefined,
      ...kindNote, branchId,
      batchId,
      sessionId: ctx.sessionId,
      client_request_id: line.requestId,
    } }
  }
  if (line.mode === 'set') {
    return { key: line.key, wire: 'adjust', body: {
      productId, type: 'set', quantity: line.quantity,
      ...kindNote, branchId,
      // A lot-scoped count correction; without a dated lot, the branch total.
      ...(batchId != null ? { setScope: line.setScope || 'lot', batchId, expectedLotQuantity: line.expectedLotQuantity } : {}),
      // A new date: the units the figure adds are a receipt, with its date, supplier and cost. The server refuses it to a person who may not add stock with cost.
      ...(line.batchChoice === 'new' ? {
        receivedDate: ctx.receivedDate.trim() || null, attribution: 'receipt',
        supplierId: ctx.supplier.supplierId, supplierName: ctx.supplier.supplierName.trim() || null,
        unitCostUsd: lineWireUnitCost(line), paymentStatus: 'paid',
      } : {}),
      conditionTag: line.conditionTag || undefined,
      sessionId: ctx.sessionId,
      client_request_id: line.requestId,
    } }
  }
  if (line.quantityOnly) {
    return { key: line.key, wire: 'adjust', body: {
      productId, type: 'add', quantity: line.quantity, attribution: 'correction',
      ...kindNote, branchId,
      batchId,
      conditionTag: line.conditionTag || undefined,
      sessionId: ctx.sessionId,
      client_request_id: line.requestId,
    } }
  }
  const free = line.freeQuantity > 0 ? { freeQuantity: line.freeQuantity } : {}
  const price = ctx.canEditPrice ? lineSellingPriceChange(line) : null
  const wholesale = ctx.canEditPrice ? lineWholesalePriceChange(line) : null
  const newPrice = { ...(price != null ? { sellingPriceUsd: price } : {}), ...(wholesale != null ? { wholesalePriceUsd: wholesale } : {}) }
  const supplierName = ctx.supplier.supplierName.trim() || null
  const creditDueDate = ctx.paymentStatus === 'credit' ? ctx.creditDueDate.trim() : null
  if (line.conditionTag) {
    return { key: line.key, wire: 'adjust', body: {
      productId, type: 'add', quantity: line.quantity,
      reason: ctx.reasonFor(line), branchId,
      conditionTag: line.conditionTag,
      batchId,
      receivedDate: ctx.receivedDate.trim() || null, expiryDate: line.expiryDate.trim() || null,
      supplierId: ctx.supplier.supplierId, supplierName,
      unitCostUsd: lineWireUnitCost(line),
      freeGoods: lineDeclaresFree(line), paymentStatus: ctx.paymentStatus,
      creditDueDate,
      ...free,
      ...newPrice,
      sessionId: ctx.sessionId,
      client_request_id: line.requestId,
    } }
  }
  return { key: line.key, wire: 'receive', body: {
    clientRequestId: line.requestId,
    productId, branchId, quantity: line.quantity,
    // A chosen lot is topped up by id and keeps its own date; only 'new' takes the session date.
    batchId,
    receivedDate: line.batchChoice === 'new' ? (ctx.receivedDate.trim() || null) : null,
    expiryDate: line.expiryDate.trim() || null,
    supplierId: ctx.supplier.supplierId, supplierName,
    unitCostUsd: lineWireUnitCost(line),
    freeGoods: lineDeclaresFree(line),
    // Typed text or null: a blank keeps the Worker's own "Stock received (<lot>)" label.
    reason: line.reason.trim() || null,
    paymentStatus: ctx.paymentStatus, creditDueDate,
    sessionId: ctx.sessionId,
    ...free,
    ...newPrice,
  } }
}

/** The pack key for a session-level refusal the Worker names by code (spec 11). */
export const STOCK_SESSION_FAILURE_KEYS: Record<string, string> = {
  supplier_total_mismatch: 'supplier_total_mismatch',
  price_edit_required: 'price_edit_required',
  free_quantity_not_receipt: 'free_quantity_not_receipt',
  stock_reason_required: 'stock_reason_required',
  stock_note_required: 'stock_note_required',
  stock_date_required: 'stock_date_required',
  stock_new_date_not_allowed: 'stock_new_date_not_allowed',
}

export type SessionBlock = { supplierTotalUsd: number; paymentStatus: PaymentStatus; creditDueDate?: string }

/**
 * The commit's session block (spec 11.3): what the supplier was paid for the
 * lines THIS attempt sends. Lines saved by an earlier attempt already hold
 * their share of the paid amount, so it is taken off. Null when there is no
 * receipt to check or the operator cannot see costs.
 */
export function commitSessionBlock(input: {
  lines: readonly StockSessionLine[]
  paidAmount: string
  paymentStatus: PaymentStatus
  creditDueDate: string
  canViewCosts: boolean
}): SessionBlock | null {
  if (!input.canViewCosts) return null
  const pendingAdds = input.lines.filter((line) => line.status !== 'saved' && line.mode === 'add' && !line.quantityOnly && (line.quantity > 0 || line.freeQuantity > 0))
  if (!pendingAdds.length) return null
  const all = sessionItemsTotal(input.lines)
  const typed = String(input.paidAmount ?? '').trim()
  const paid = typed === '' || !Number.isFinite(Number(typed)) ? all : roundMoney4(Number(typed))
  const saved = sessionItemsTotal(input.lines.filter((line) => line.status === 'saved'))
  return {
    supplierTotalUsd: roundMoney4(subtractMoney4(paid, saved)),
    paymentStatus: input.paymentStatus,
    ...(input.paymentStatus === 'credit' && input.creditDueDate.trim() ? { creditDueDate: input.creditDueDate.trim() } : {}),
  }
}

/** The Add lines Payment may reprice: not yet saved, with paid units. */
function repriceable(line: StockSessionLine): boolean {
  return line.mode === 'add' && !line.quantityOnly && line.status !== 'saved' && line.quantity > 0
}

const costText = (value: number): string => String(roundMoney4(value))

/**
 * Payment's auto-adjust (spec 5.4): rescale the unit costs of the lines still
 * to be written so they add up to what was paid, less what saved lines already
 * account for. The cost typed on the Items step is kept for reset.
 */
export function applyPaidToLines(lines: readonly StockSessionLine[], paidAmount: string): { ok: true; lines: StockSessionLine[] } | { ok: false; code: 'items_total_zero' | 'paid_zero' } {
  const typed = String(paidAmount ?? '').trim()
  if (typed === '' || !Number.isFinite(Number(typed))) return { ok: true, lines: [...lines] }
  const targets = lines.filter(repriceable)
  const saved = sessionItemsTotal(lines.filter((line) => line.status === 'saved'))
  const result = matchCostsToPaid(targets.map((line) => ({ qty: line.quantity, unitCost: Math.max(0, toNumber(line.unitCost)) })), roundMoney4(subtractMoney4(Number(typed), saved)))
  if (!result.ok) return result
  const costByKey = new Map(targets.map((line, index) => [line.key, result.costs[index]]))
  return {
    ok: true,
    lines: lines.map((line) => {
      const cost = costByKey.get(line.key)
      if (cost == null) return line
      return { ...line, typedUnitCost: line.typedUnitCost ?? line.unitCost, unitCost: costText(cost) }
    }),
  }
}

/** Payment's reset: every repriced line back to the cost typed on the Items step. */
export function resetLineCosts(lines: readonly StockSessionLine[]): StockSessionLine[] {
  return lines.map((line) => {
    if (line.typedUnitCost == null || line.status === 'saved') return line
    const { typedUnitCost, ...rest } = line
    return { ...rest, unitCost: typedUnitCost }
  })
}

export function paymentDifference(itemsTotal: number, paidAmount: string): number {
  const typed = String(paidAmount ?? '').trim()
  if (typed === '' || !Number.isFinite(Number(typed))) return 0
  return roundMoney4(subtractMoney4(Number(typed), itemsTotal))
}

/** Payment's Next: the due date when Not Yet Paid, and the paid amount within half a cent. */
export function paymentStepRefusal(input: {
  itemsTotal: number
  paidAmount: string
  paymentStatus: PaymentStatus
  creditDueDate: string
  canViewCosts: boolean
}): '' | 'fast_stockin_credit_due' | 'supplier_total_mismatch' {
  if (input.paymentStatus === 'credit' && !input.creditDueDate.trim()) return 'fast_stockin_credit_due'
  if (!input.canViewCosts) return ''
  const typed = String(input.paidAmount ?? '').trim()
  if (typed === '') return ''
  const paid = Number(typed)
  if (!Number.isFinite(paid) || paid < 0) return 'supplier_total_mismatch'
  return supplierTotalMatches(input.itemsTotal, paid) ? '' : 'supplier_total_mismatch'
}

// ---- received dates (lots) ----

export type SessionLot = {
  id: number | string
  quantity: number | string
  received_at?: string | null
  lot_code?: string | null
  batch_number?: number | null
  supplier_id?: number | null
  supplier_name?: string | null
  source_known?: boolean
}

/** The lot's received date as ISO, read the way it is displayed (business day). */
export function lotIsoDate(lot: SessionLot): string {
  const shown = formatBatchReceivedDate(lot.received_at) || lotCodeAsDate(lot.lot_code)
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(shown || ''))
  return match ? `${match[3]}-${match[2]}-${match[1]}` : ''
}

const supplierKey = (name: unknown): string => String(name ?? '').trim().replace(/\s+/g, ' ').toLowerCase()

/**
 * Remove and Set: the shared Supplier narrows the lots to that supplier's (blank = all). The Worker leaves the supplier out for a
 * person without "View supplier": such a lot stays offered, or the line would fall back to the branch total and change other dates.
 */
export function lotMatchesSupplier(lot: SessionLot, supplier: SessionSupplier): boolean {
  const typed = supplierKey(supplier.supplierName)
  if (!typed || (lot.supplier_id === undefined && lot.supplier_name === undefined)) return true
  if (supplier.supplierId != null && lot.supplier_id != null) return Number(lot.supplier_id) === Number(supplier.supplierId)
  return supplierKey(lot.supplier_name) === typed
}

/** The lots a line may name, newest received first (the one order every lot list uses, lotDisplayOrder.ts): Remove only lots holding stock; Set every lot. */
export function sessionLotChoices<T extends SessionLot>(mode: StockMode, lots: readonly T[], supplier: SessionSupplier): T[] {
  const offered = mode === 'remove' ? lots.filter((lot) => toNumber(lot.quantity) > 0) : [...lots]
  const narrowed = mode === 'add' ? offered : offered.filter((lot) => lotMatchesSupplier(lot, supplier))
  return sortLotsForDisplay(narrowed)
}

/** Which lot was received first (negative = `lot`), read from the lots and never from list position: day, time of day, batch number, id. */
function compareReceiptOrder(lot: SessionLot, other: SessionLot): number {
  const day = lotIsoDate(lot)
  const otherDay = lotIsoDate(other)
  if (day !== otherDay) return day < otherDay ? -1 : 1
  const gap = (batchReceivedInstant(lot) ?? 0) - (batchReceivedInstant(other) ?? 0)
  if (gap !== 0) return gap
  // A merge gives the lots it moves later numbers but keeps their older ids, so the number comes first (the sale FIFO does too).
  const numberGap = (Number(lot.batch_number) || 0) - (Number(other.batch_number) || 0)
  return numberGap !== 0 ? numberGap : Number(lot.id) - Number(other.id)
}

/**
 * The lot a new line starts on: the option sheet's pick, else the oldest (Remove) or newest (Set) lot of the shared
 * received date, else of all dated lots. A lot holding stock always beats an empty one. Add starts new; no lots = 'none'.
 */
export function defaultLotChoice(input: {
  mode: StockMode
  choices: readonly SessionLot[]
  sheetBatchId?: number | null
  sharedDate?: string
}): LotChoice {
  const { mode, choices } = input
  if (mode === 'add') {
    const sheet = input.sheetBatchId != null ? choices.find((lot) => Number(lot.id) === Number(input.sheetBatchId)) : null
    return sheet ? Number(sheet.id) : 'new'
  }
  if (!choices.length) return 'none'
  const sheet = input.sheetBatchId != null ? choices.find((lot) => Number(lot.id) === Number(input.sheetBatchId)) : null
  if (sheet) return Number(sheet.id)
  const stocked = choices.filter((lot) => toNumber(lot.quantity) > 0)
  const pool = stocked.length ? stocked : choices
  const onSharedDate = input.sharedDate ? pool.filter((lot) => lotIsoDate(lot) === input.sharedDate) : []
  const dated = pool.filter((lot) => lotIsoDate(lot))
  const candidates = onSharedDate.length ? onSharedDate : dated.length ? dated : pool
  const selected = candidates.reduce((best, lot) => {
    const order = compareReceiptOrder(lot, best)
    return (mode === 'remove' ? order < 0 : order > 0) ? lot : best
  })
  return Number(selected.id)
}

/** The lot-scope Set preview for the entry row, or null while the target is not a count. */
/** `lots`: every received date of the product at the branch. */
export function scopedSetPreviewForLot(quantity: string, lot: SessionLot, branchQuantity: number, lots: readonly Pick<SessionLot, 'quantity'>[] = []) {
  const raw = String(quantity ?? '').trim()
  if (raw === '' || !Number.isFinite(Number(raw))) return null
  const datesQuantity = lots.reduce((sum, entry) => sum + toNumber(entry.quantity), 0)
  return { ...scopedSetPreview({ scope: 'lot', targetQuantity: Number(raw), lotQuantity: lot.quantity, branchQuantity, datesQuantity }), datesQuantity }
}

// ---- line entry ----

export type LineEntryField = 'product' | 'branch' | 'qty' | 'cost' | 'supplier' | 'lot' | 'price' | 'held'
export type LineEntryRefusal = { key: string; fallback: string; field: LineEntryField; gate?: StockReceiptGateCode; params?: Record<string, string | number> }

/**
 * Why the entry row cannot become an item yet, or null. One reading, used both
 * to mark the offending control and to refuse the Add; the Worker re-checks all
 * of it (routes/inventory.ts, routes/batches.ts, lib/stockReceiptGate.ts).
 */
export function lineEntryRefusal(input: {
  mode: StockMode
  hasProduct: boolean
  branchId: string
  quantity: string
  unitCost: string
  supplierName: string
  lotChoice: LotChoice
  lot: SessionLot | null
  canReceive: boolean
  canEditCosts: boolean
  branchQuantity: number
}): LineEntryRefusal | null {
  if (!input.hasProduct) return { key: 'fast_stockin_pick_product', fallback: 'Pick a product first', field: 'product' }
  if (!(Number(input.branchId) > 0)) return { key: 'fast_stockin_pick_branch', fallback: 'Pick a branch', field: 'branch' }
  const rawQty = String(input.quantity ?? '').trim()
  const qty = rawQty === '' ? Number.NaN : Number(rawQty)
  if (input.mode === 'set') {
    if (!Number.isSafeInteger(qty) || qty < 0) return { key: 'fast_stockin_set_qty', fallback: 'Quantity must be 0 or more', field: 'qty' }
    if (input.lotChoice === 'new') {
      if (qty <= input.branchQuantity) return { key: 'stock_set_new_date_higher', fallback: 'A new received date is only for a higher figure.', field: 'qty' }
      const gate = stockReceiptGateCode({ isStockIn: true, supplierName: input.supplierName, unitCostUsd: input.unitCost, quantity: qty - input.branchQuantity })
      if (gate === 'free_goods_required') return { key: 'stock_set_new_date_free', fallback: 'Enter a cost above $0, or put free goods in with Add.', field: 'cost' }
      if (gate) return { key: gate, fallback: gate, field: gate === 'supplier_required' ? 'supplier' : 'cost', gate }
    }
    return null
  }
  if (input.mode === 'remove') {
    if (!Number.isSafeInteger(qty) || qty <= 0) return { key: 'fast_stockin_qty', fallback: 'Quantity must be at least 1', field: 'qty' }
    const available = input.lot ? toNumber(input.lot.quantity) : input.branchQuantity
    if (qty > available) return { key: 'transfer_only_available', fallback: 'Only {n} available', field: 'qty', params: { n: available } }
    return null
  }
  // products.add without inventory.adjust: a create-only item that receives nothing.
  if (!input.canReceive) {
    return Number.isSafeInteger(qty) && qty === 0
      ? null
      : { key: 'product_cost_edit_required', fallback: 'Entering costs on received stock needs Edit product costs.', field: 'qty' }
  }
  if (!Number.isSafeInteger(qty) || qty < 0) return { key: 'fast_stockin_qty', fallback: 'Quantity must be at least 1', field: 'qty' }
  // Without Edit product costs: units go on a received date that exists, which has its own cost. A new date is a receipt.
  if (!input.canEditCosts) {
    if (typeof input.lotChoice !== 'number' || !input.lot) return { key: 'stock_date_required', fallback: 'Choose the received date.', field: 'lot' }
    return qty > 0 ? null : { key: 'fast_stockin_qty', fallback: 'Quantity must be at least 1', field: 'qty' }
  }
  const lotSupplier = typeof input.lotChoice === 'number' ? String(input.lot?.supplier_name || '').trim() : ''
  // Qty 0: every unit of this item comes from its free row, which is the free declaration.
  // Without "View supplier" a date arrives with no supplier name: the Worker reads the date's own, unless the list says it has none.
  const lotAttributionDeferred = typeof input.lotChoice === 'number' && Boolean(input.lot) && input.lot?.supplier_name === undefined && input.lot?.source_known !== false
  const gate = stockReceiptGateCode(qty === 0
    ? { isStockIn: true, supplierName: input.supplierName, lotSupplierName: lotSupplier, lotAttributionDeferred, unitCostUsd: 0, freeGoods: true }
    : { isStockIn: true, supplierName: input.supplierName, lotSupplierName: lotSupplier, lotAttributionDeferred, unitCostUsd: input.unitCost, quantity: qty })
  if (!gate) return null
  return { key: gate, fallback: gate, field: gate === 'supplier_required' ? 'supplier' : 'cost', gate }
}

/** `savedReason` and `note` only for Remove and Set, where clearing the row drops them. */
export type LineEntryValues = { quantity: string; unitCost: string; sellingPrice: string; wholesalePrice?: string; freeUnits?: string; expiryDate: string; savedReason?: string; note?: string }

const sameEntryValue = (typed: string, filled: string): boolean => {
  const a = String(typed ?? '').trim()
  const b = String(filled ?? '').trim()
  return a === b || (a !== '' && b !== '' && Number.isFinite(Number(a)) && Number(a) === Number(b))
}

/**
 * Whether clearing the entry row would throw away something a person typed: a quantity, cost, price or date that is
 * not what the row was loaded with (`loaded`: what picking the product filled in, or the line being edited), or a
 * product made in this session that is not an item yet. The condition tag and the reason of an Add are not counted:
 * clearing the row keeps both for the next item. A scan clears a picked row, so it asks this first.
 */
export function lineEntryHasTypedValues(entry: LineEntryValues & { holdsNewProduct: boolean }, loaded: Partial<LineEntryValues>): boolean {
  if (entry.holdsNewProduct) return true
  return (['quantity', 'unitCost', 'sellingPrice', 'wholesalePrice', 'freeUnits', 'expiryDate', 'savedReason', 'note'] as const).some((field) => !sameEntryValue(entry[field] ?? '', loaded[field] ?? ''))
}

export type SessionLinesRefusal = { key: string; messageKey: string; fallback: string; field: 'qty' | 'supplier' | 'cost' | 'words' | 'date' }

/** A line the server refused by the stock rule waits again, with everything in it, and says what is missing. */
export function askedLine(line: StockSessionLine, ask: StockRuleAsk, detail: string): StockSessionLine {
  return { ...line, asked: [...new Set([...(line.asked ?? []), ask])], status: 'queued', detail }
}

/**
 * Next, and Complete: a Remove or Set item says its Reason and Note, also when it was queued before they were
 * asked or came from another page. `wasSent`: a line whose request went out goes again exactly as it was, to get
 * its saved answer.
 */
export function kindNoteLinesRefusal(lines: readonly StockSessionLine[], branchId: string, wasSent: (key: string) => boolean): SessionLinesRefusal | null {
  for (const line of lines) {
    if (line.status === 'saved' || (line.mode === 'add' && !line.quantityOnly) || lineIsProductOnly(line) || wasSent(line.key)) continue
    if (line.quantityOnly && typeof line.batchChoice !== 'number') return { key: line.key, messageKey: 'stock_date_required', fallback: 'Choose the received date.', field: 'date' }
    const code = stockKindNoteRefusal({ reason: line.savedReason, note: line.reason }, stockLineAsks(line, branchId))
    if (code) return { key: line.key, messageKey: code, fallback: code === 'stock_reason_required' ? 'Choose a reason.' : 'Write a note.', field: 'words' }
    if (line.asked?.includes('date') && line.batchChoice === 'none') return { key: line.key, messageKey: 'stock_date_required', fallback: 'Choose the received date.', field: 'date' }
  }
  return null
}

/**
 * Next (Items and Payment): an Add item with no units has nothing to receive,
 * and every Add item passes the receipt gate with the shared Supplier as it is
 * now -- it can be cleared after the items were added (spec 4.1).
 */
export function sessionLinesRefusal(lines: readonly StockSessionLine[], shared: { supplierName: string; supplierHidden?: boolean }): SessionLinesRefusal | null {
  // A Set with a new received date is a receipt of the units it adds, so it needs the shared Supplier too.
  const pending = lines.filter((line) => line.status !== 'saved' && ((line.mode === 'add' && !line.quantityOnly) || (line.mode === 'set' && line.batchChoice === 'new')))
  const empty = pending.find((line) => line.mode === 'add' && !line.createPayload && line.quantity + line.freeQuantity <= 0)
  if (empty) return { key: empty.key, messageKey: 'fast_stockin_qty', fallback: 'Quantity must be at least 1', field: 'qty' }
  for (const line of pending) {
    if (line.quantity + line.freeQuantity <= 0) continue
    const gate = stockReceiptGateCode({
      isStockIn: true,
      supplierName: shared.supplierName,
      lotSupplierName: typeof line.batchChoice === 'number' ? line.lotSupplierName : '',
      lotAttributionDeferred: typeof line.batchChoice === 'number' && shared.supplierHidden === true && line.lotSourceKnown !== false,
      unitCostUsd: lineWireUnitCost(line) ?? '',
      freeGoods: line.freeGoods,
      quantity: line.quantity,
      freeQuantity: line.freeQuantity,
    })
    if (gate) return { key: line.key, messageKey: STOCK_RECEIPT_GATE_KEYS[gate], fallback: STOCK_RECEIPT_GATE_FALLBACKS[gate], field: gate === 'supplier_required' ? 'supplier' : 'cost' }
  }
  return null
}

/** The free row of an Add item (owner, 30 Sep): only its quantity is typed. */
export function setLineFreeQuantity(lines: readonly StockSessionLine[], key: string, value: string): StockSessionLine[] {
  return lines.map((line) => {
    if (line.key !== key || line.mode !== 'add' || line.status === 'saved' || line.needsRemoval) return line
    const parsed = Math.floor(Number(String(value ?? '').trim() || 0))
    return { ...line, freeQuantity: Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0 }
  })
}

/** "2 × $3.50 (−$3.50) = $0.00": the free units as a fully discounted line. */
export function freeRowText(line: Pick<StockSessionLine, 'freeQuantity' | 'unitCost'>, usdSymbol: string): string {
  const cost = Math.max(0, toNumber(line.unitCost)).toFixed(2)
  return `${line.freeQuantity} × ${usdSymbol}${cost} (−${usdSymbol}${cost}) = ${usdSymbol}0.00`
}

/** The message after Complete: what the saved lines did. */
export function stockSessionDoneText(saved: Pick<StockSessionLine, 'mode'>[], tr: (key: string, fallback: string) => string): string {
  if (saved.every((line) => line.mode === 'add')) return tr('stock_session_completed', 'Received {count} stock-in line(s) successfully.').replace('{count}', String(saved.length))
  const words = { add: tr('received_on', 'Received'), remove: tr('stock_line_removed', 'Removed'), set: tr('stock_line_set', 'Set') }
  return (['add', 'remove', 'set'] as const)
    .map((mode) => ({ mode, count: saved.filter((line) => line.mode === mode).length }))
    .filter((part) => part.count > 0)
    .map((part) => `${words[part.mode]} · ${tr('lines', 'Lines')}: ${part.count}`)
    .join(' | ')
}

// ---- review (before -> after) ----

export type StockLineReview = {
  key: string
  name: string
  barcode: string
  mode: StockMode
  stockBefore: number
  stockAfter: number
  lotLabel: string
  lotBefore: number | null
  lotAfter: number | null
  costBefore: number | null
  costAfter: number | null
  costPreview?: ReceivingCostEstimate
  priceBefore: number | null
  priceAfter: number | null
  wholesaleBefore: number | null
  wholesaleAfter: number | null
  tag: string
  savedReason: string
  reason: string
  freeQuantity: number
  /** A tagged Add: units that arrive set aside as not sellable. */
  heldAdded?: number
  /** A Set that puts its units on a new received date (lotLabel): their unit cost. */
  newUnitCost: number | null
  /** An Add that only puts units on an existing date: no cost or price to show. */
  quantityOnly?: true
  /** A Set of one received date (utils/stockReceiptFields.ts ScopedSetPreview). */
  otherDates?: number | null
  asks?: { from: number; to: number }
  /** A Set that changes the held (damaged) figure. */
  held?: HeldStep[]
}

export type ReceivingCostEstimate =
  | { status: 'calculating' | 'unavailable' }
  | { status: 'ready'; beforeUsd: number | null; afterUsd: number | null }

export function catalogCostOf(product: StockSessionProduct): number | null {
  const raw = product.cost_price_usd !== undefined ? product.cost_price_usd : product.purchase_price_usd
  if (raw == null || String(raw).trim() === '') return null
  const cost = Number(raw)
  return Number.isFinite(cost) && cost >= 0 ? cost : null
}

export function reviewStockLine(line: StockSessionLine, branchId: string, costPreview: ReceivingCostEstimate = { status: 'unavailable' }): StockLineReview {
  const stockBefore = adjustBranchQuantity(line.product.branch_stock, branchId, line.product.stock_quantity)
  const base = {
    key: line.key, name: line.productName, barcode: String(line.product.barcode || ''), mode: line.mode, stockBefore, lotLabel: line.batchLabel,
    tag: line.conditionTag, savedReason: line.savedReason, reason: line.reason, freeQuantity: line.freeQuantity,
    costBefore: null, costAfter: null, priceBefore: null, priceAfter: null, wholesaleBefore: null, wholesaleAfter: null,
    newUnitCost: line.mode === 'set' && line.batchChoice === 'new' ? toNumber(line.unitCost) : null,
    ...(line.quantityOnly ? { quantityOnly: true as const } : {}),
  }
  if (line.mode === 'add') {
    const added = Math.max(0, line.quantity) + Math.max(0, line.freeQuantity)
    const currentCost = catalogCostOf(line.product)
    const price = lineSellingPriceChange(line), wholesale = lineWholesalePriceChange(line)
    return {
      ...base,
      // Tagged units are received and held at once (routes/inventory.ts), so the sellable figure does not move.
      stockAfter: line.conditionTag ? stockBefore : stockBefore + added,
      heldAdded: line.conditionTag ? added : 0,
      lotBefore: null,
      lotAfter: null,
      costBefore: costPreview.status === 'ready' ? costPreview.beforeUsd : currentCost,
      costAfter: costPreview.status === 'ready' ? costPreview.afterUsd : null,
      costPreview,
      priceBefore: price == null ? null : (line.product.selling_price_usd == null ? null : toNumber(line.product.selling_price_usd)),
      priceAfter: price,
      wholesaleBefore: wholesale == null ? null : toNumber(line.product.wholesale_price_usd),
      wholesaleAfter: wholesale,
    }
  }
  const lotBefore = typeof line.batchChoice === 'number' && line.expectedLotQuantity != null ? line.expectedLotQuantity : null
  if (line.mode === 'remove') {
    return {
      ...base,
      stockAfter: Math.max(0, stockBefore - line.quantity),
      lotBefore,
      lotAfter: lotBefore == null ? null : Math.max(0, lotBefore - line.quantity),
    }
  }
  if (lotBefore == null) return { ...base, stockAfter: line.quantity, lotBefore: null, lotAfter: null }
  const preview = scopedSetPreview({ scope: 'lot', targetQuantity: line.quantity, lotQuantity: lotBefore, branchQuantity: stockBefore + (line.held?.branchShift || 0), datesQuantity: line.datesQuantity })
  // With a held change the row reads from the figures as they are now, not from those the Set will find.
  return { ...base, stockAfter: preview.afterBranchQuantity, lotBefore: line.held ? line.held.lotBefore : lotBefore, lotAfter: preview.afterLotQuantity, otherDates: preview.otherDates, asks: preview.asks, ...(line.held ? { held: line.held.steps } : {}) }
}
