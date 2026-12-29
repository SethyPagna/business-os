import { divideMoney4, multiplyMoney4, percentageMoney4, roundMoney4, sellingPriceCeilCent, subtractMoney4, sumMoney4 } from './moneyPrecision'
import { explicitWindowBound, legacyWindowBound } from './businessDateWindow'
import { evaluateCartPromotionAdjustments, type PromotionRule } from './promotionRules'

/** Pure server-owned capture evaluator. Routes must supply authorized captured
 * rows and guard those rows/rule membership in their mutation transaction.
 * This is deliberately not an admission parser for client snapshot JSON. */
export const SALE_ITEM_PRICING_VERSION = 1
export const MAX_PRICING_LINES = 200
export const MAX_PRICING_RULES = 100
export const MAX_PRICING_UNITS = 10_000
export const MAX_PRICING_SNAPSHOT_BYTES = 128_000

export type PricingSource = 'selling' | 'wholesale' | 'promotion' | 'manual'
export type ManualPricing = { type: 'none' | 'fixed' | 'percent'; value: number }
export type CapturedPricingLine = {
  line_key: string
  source: PricingSource
  display_price_mode?: 'selling'|'wholesale'
  product: Record<string, unknown>
  selling_price_input_usd: number | null
  manual: ManualPricing
}
export type CapturedPricingPool = {
  version: 1
  pool_key: string
  evaluation_time: string
  exchange_rate: number
  rules: PromotionRule[]
  lines: CapturedPricingLine[]
}
export type ExactLinePricing = {
  gross_usd: number
  product_discount_usd: number
  manual_discount_usd: number
  total_usd: number
  total_khr: number
  base_price_usd: number
  applied_price_usd: number
  base_price_khr: number
  applied_price_khr: number
  rule_id: number | null
}
export type SaleItemPricingSnapshot = {
  version: 1
  line_key: string
  pool: CapturedPricingPool
  quantities: Record<string, number>
  amounts: ExactLinePricing
  allocation_context: ReceiptAllocationContext
  receipt_allocation: ReceiptLineAllocation
}
export type ReceiptAllocationContext = {version:1;lines:{line_key:string;amount:number}[];discount_usd:number;membership_discount_usd:number;tax_usd:number}
export type ReceiptLineAllocation = {discount_usd:number;membership_discount_usd:number;tax_usd:number;net_entitlement_usd:number}

/** Persist only evaluator inputs. Full SELECT * rows belong exclusively to the
 * transaction guard, never to cashier-visible pricing response snapshots. */
export function capturePricingProduct(row: Record<string,unknown>): Record<string,unknown> {
  const fields=['id','category','categories','brand','brands','selling_price_usd','selling_price_khr','wholesale_price_usd',
    'discount_enabled','discount_type','discount_percent','discount_amount_usd','discount_amount_khr','discount_starts_at','discount_ends_at',
    'discount_label','discount_badge_color']
  // A new capture stores date-only discount bounds as explicit instants, so it is never read as an older one.
  return Object.fromEntries(fields.filter(field=>Object.prototype.hasOwnProperty.call(row,field)).map(field=>[field,
    field==='discount_starts_at' ? explicitWindowBound(row[field],false) : field==='discount_ends_at' ? explicitWindowBound(row[field],true) : row[field]]))
}

/** The captured form of a live promotion rule. */
export function capturePricingRule<T extends {starts_at?:string|null;ends_at?:string|null}>(rule: T): T {
  return {...rule,starts_at:explicitWindowBound(rule.starts_at,false),ends_at:explicitWindowBound(rule.ends_at,true)}
}

/** A pool captured before date-only bounds meant a whole business day keeps the reading it was priced with. */
function legacyBounds(line: CapturedPricingPool['lines'][number]): CapturedPricingPool['lines'][number] {
  const product = line.product
  if (!product || typeof product !== 'object') return line
  return {...line,product:{...product,
    ...('discount_starts_at' in product ? {discount_starts_at:legacyWindowBound(product.discount_starts_at)} : {}),
    ...('discount_ends_at' in product ? {discount_ends_at:legacyWindowBound(product.discount_ends_at)} : {})}}
}

export class SaleItemPricingError extends Error {
  readonly code: string='sale_item_pricing_invalid'
  constructor(message='Captured item pricing needs review.') { super(message); this.name='SaleItemPricingError' }
}
/** A discount larger than the money it discounts is refused, never silently capped
 * to a $0 line (owner, 5 Oct 2026). Stable codes; the till restates them from the
 * language pack (api/saleSubmitErrors.ts). Subclasses SaleItemPricingError so every
 * existing catch keeps answering {error, code}. */
export type SaleDiscountRefusalCode = 'sale_discount_exceeds_price' | 'sale_discount_exceeds_subtotal'
export class SaleDiscountRefusedError extends SaleItemPricingError {
  readonly code: SaleDiscountRefusalCode
  /** The pool line a price refusal is about, so a till can name the cart line. */
  readonly lineKey: string | null
  constructor(code: SaleDiscountRefusalCode, lineKey: string | null = null) {
    super(code === 'sale_discount_exceeds_price'
      ? 'A fixed discount cannot be larger than the item price.'
      : 'The sale discount cannot be larger than the subtotal.')
    this.code = code
    this.lineKey = lineKey
    this.name = 'SaleDiscountRefusedError'
  }
}
function invalid(): never { throw new SaleItemPricingError() }
function key(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(value)) invalid()
}
function nonnegative(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) invalid()
  roundMoney4(value)
  return value
}
function canonical(value: unknown): number {
  const number = nonnegative(value)
  if (roundMoney4(number) !== number) invalid()
  return number
}
function canonicalUsdProduct(line: CapturedPricingLine, rate: number): Record<string, unknown> {
  const product = { ...line.product }
  const original = line.source === 'wholesale' ? product.wholesale_price_usd : product.selling_price_usd
  const selling = line.selling_price_input_usd == null
    ? canonical(original) : sellingPriceCeilCent(nonnegative(line.selling_price_input_usd))
  // Captured historical catalogue values are never silently ceiling-normalized.
  // The evaluator currently ceilings its fresh base; refuse ambiguous >cent bases.
  if (sellingPriceCeilCent(selling) !== selling) invalid()
  product.selling_price_usd = selling
  product.selling_price_khr = multiplyMoney4(selling, rate)
  if (line.source !== 'promotion') product.discount_enabled = false
  const fixed = nonnegative(product.discount_amount_usd ?? 0)
  const fixedKhr = nonnegative(product.discount_amount_khr ?? 0)
  product.discount_amount_usd = fixed || (fixedKhr ? divideMoney4(fixedKhr, rate) : 0)
  product.discount_amount_khr = multiplyMoney4(Number(product.discount_amount_usd), rate)
  nonnegative(product.discount_percent ?? 0)
  return product
}

/** Quantities are not money-rounded. Work is bounded before the promotion
 * evaluator expands whole units for next-item allocation. Stable key sorting
 * makes equal-price allocation independent of request/DB row ordering.
 *
 * A fixed manual discount larger than the line (after any promotion) is refused
 * with SaleDiscountRefusedError for the lines named by `refuseOversizedFixed`
 * (true = every line). Left off it still clamps to a $0 line, and that is
 * deliberate: this function also replays RECORDED snapshots (parseSaleItemPricing,
 * validateCapturedSaleBasket, repricing the untouched lines of a pool), and a sale
 * saved before the rule existed must keep reading, returning and undoing. Every
 * path that accepts a NEW or CHANGED discount passes the option. */
export function evaluateCapturedPricingPool(pool: CapturedPricingPool, quantities: Record<string, number>,
  options: { refuseOversizedFixed?: boolean | ReadonlySet<string> } = {}): Map<string, ExactLinePricing> {
  if (new TextEncoder().encode(JSON.stringify({pool,quantities})).length > MAX_PRICING_SNAPSHOT_BYTES) invalid()
  if (!pool || pool.version !== 1 || !Array.isArray(pool.lines) || !Array.isArray(pool.rules)
    || pool.lines.length < 1 || pool.lines.length > MAX_PRICING_LINES || pool.rules.length > MAX_PRICING_RULES) invalid()
  key(pool.pool_key)
  if (typeof pool.evaluation_time !== 'string' || !Number.isFinite(Date.parse(pool.evaluation_time))) invalid()
  if (typeof pool.exchange_rate !== 'number' || !Number.isFinite(pool.exchange_rate) || pool.exchange_rate <= 0) invalid()
  const rate = pool.exchange_rate
  const lines = [...pool.lines].sort((a,b) => a.line_key < b.line_key ? -1 : a.line_key > b.line_key ? 1 : 0)
  const seen = new Set<string>()
  let units = 0
  const prepared = lines.map(line => {
    key(line.line_key)
    if (seen.has(line.line_key) || !['selling','wholesale','promotion','manual'].includes(line.source)) invalid()
    if (Object.prototype.hasOwnProperty.call(line,'display_price_mode')&&!['selling','wholesale'].includes(line.display_price_mode as string)) invalid()
    seen.add(line.line_key)
    if (!line.product || typeof line.product !== 'object' || !Number.isSafeInteger(line.product.id) || Number(line.product.id) <= 0) invalid()
    const quantity = quantities[line.line_key]
    if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity <= 0 || quantity > MAX_PRICING_UNITS) invalid()
    units += Math.ceil(quantity)
    if (units > MAX_PRICING_UNITS) invalid()
    if (!line.manual || !['none','fixed','percent'].includes(line.manual.type)) invalid()
    nonnegative(line.manual.value)
    if (line.manual.type === 'fixed') canonical(line.manual.value)
    if ((line.manual.type === 'none' && line.manual.value !== 0) || (line.manual.type === 'percent' && line.manual.value > 100)) invalid()
    return { line_id: line.line_key, product: canonicalUsdProduct(legacyBounds(line),rate), quantity }
  })
  if (Object.keys(quantities).length !== seen.size || Object.keys(quantities).some(k => !seen.has(k))) invalid()
  const ruleIds = new Set<number>()
  const rules = pool.rules.map(rule => {
    if (!Number.isSafeInteger(rule.id) || rule.id <= 0 || ruleIds.has(rule.id)) invalid()
    ruleIds.add(rule.id)
    if (!['quantity_save','percent_off','fixed_off','spend_save','quantity_percent','next_item'].includes(rule.rule_type)
      || !['products','category','brand'].includes(rule.scope_type) || typeof rule.is_active !== 'boolean') invalid()
    for (const value of [rule.save_usd,rule.save_khr,rule.min_spend_usd,rule.min_spend_khr,rule.min_quantity,rule.percent_off]) nonnegative(value)
    if (rule.percent_off > 100 || rule.min_quantity > MAX_PRICING_UNITS || !Array.isArray(rule.product_ids) || rule.product_ids.length > 10_000) invalid()
    const save = rule.save_usd || (rule.save_khr ? divideMoney4(rule.save_khr,rate) : 0)
    const spend = rule.min_spend_usd || (rule.min_spend_khr ? divideMoney4(rule.min_spend_khr,rate) : 0)
    return { ...rule, starts_at:legacyWindowBound(rule.starts_at), ends_at:legacyWindowBound(rule.ends_at), save_usd:save, save_khr:multiplyMoney4(save,rate), min_spend_usd:spend, min_spend_khr:multiplyMoney4(spend,rate) }
  })
  const promotions = evaluateCartPromotionAdjustments(prepared.filter((_,i) => lines[i].source === 'promotion'),rules,rate,pool.evaluation_time,1)
  const result = new Map<string, ExactLinePricing>()
  prepared.forEach((line,i) => {
    const gross = multiplyMoney4(Number(line.product.selling_price_usd),line.quantity)
    const promo = promotions.get(line.line_id)
    const productDiscount = Math.min(gross,canonical(promo?.line_discount_usd ?? 0))
    const afterProduct = subtractMoney4(gross,productDiscount)
    const manual = lines[i].manual
    const requestedManual = manual.type === 'fixed'
      ? multiplyMoney4(manual.value,line.quantity) : manual.type === 'percent' ? percentageMoney4(afterProduct,manual.value) : 0
    const refuse = options.refuseOversizedFixed === true
      || (options.refuseOversizedFixed instanceof Set && options.refuseOversizedFixed.has(line.line_id))
    if (refuse && manual.type === 'fixed' && requestedManual > afterProduct) throw new SaleDiscountRefusedError('sale_discount_exceeds_price', line.line_id)
    const manualDiscount = Math.min(afterProduct, requestedManual)
    const total = subtractMoney4(afterProduct,manualDiscount)
    const base = divideMoney4(afterProduct,line.quantity), applied = divideMoney4(total,line.quantity)
    result.set(line.line_id,{ gross_usd:gross, product_discount_usd:productDiscount, manual_discount_usd:manualDiscount,
      total_usd:total,total_khr:multiplyMoney4(total,rate),base_price_usd:base,applied_price_usd:applied,
      base_price_khr:multiplyMoney4(base,rate),applied_price_khr:multiplyMoney4(applied,rate),rule_id:promo?.rule_id ?? null })
  })
  return result
}

/** What was taken off each line by hand: its discount, and for a typed price what is missing to the price that line would show, which is the wholesale price on a
 * wholesale line and the promotion price while one runs. A typed price above it takes nothing off. */
export function takenOffByHand(pool: CapturedPricingPool, quantities: Record<string, number>, priced: ReadonlyMap<string, ExactLinePricing>): Map<string, number> {
  const isTyped = (line: CapturedPricingLine) => line.selling_price_input_usd != null
  const shown = pool.lines.some(isTyped) ? evaluateCapturedPricingPool({ ...pool, lines: pool.lines.map((line) => !isTyped(line) ? line : {
    ...line, selling_price_input_usd: null, manual: { type: 'none', value: 0 }, source: line.display_price_mode === 'wholesale' && line.product.wholesale_price_usd != null ? 'wholesale' : 'promotion' }) }, quantities) : null
  return new Map(pool.lines.map((line) => {
    const amounts = priced.get(line.line_key)!
    return [line.line_key, isTyped(line) ? Math.max(0, subtractMoney4(shown!.get(line.line_key)!.total_usd, amounts.total_usd)) : amounts.manual_discount_usd]
  }))
}

export function serializeSaleItemPricing(pool: CapturedPricingPool, quantities: Record<string,number>, lineKey: string, allocation: ReceiptAllocationContext): string {
  const amounts = evaluateCapturedPricingPool(pool,quantities).get(lineKey)
  if (!amounts) invalid()
  const receiptAllocation=allocateReceiptLines(allocation).get(lineKey)
  if (!receiptAllocation || allocation.lines.find(line=>line.line_key===lineKey)?.amount!==amounts.total_usd) invalid()
  const json = JSON.stringify({version:1,line_key:lineKey,pool,quantities,amounts,allocation_context:allocation,receipt_allocation:receiptAllocation} satisfies SaleItemPricingSnapshot)
  if (new TextEncoder().encode(json).length > MAX_PRICING_SNAPSHOT_BYTES) invalid()
  return json
}

// A basket of n lines stores n snapshots that all embed the SAME pool, and parsing each one re-evaluates that pool and re-allocates the same
// receipt context (about 30 ms per line at 200 lines, so seconds for one validation). Both are pure functions of their JSON text, so the
// results are kept by that text for the next few snapshots. A parsed snapshot is still a fresh object every call; only these two
// results, which parseSaleItemPricing reads and never returns, are shared.
const parseMemo = { evaluations: new Map<string, Map<string, ExactLinePricing>>(), allocations: new Map<string, Map<string, ReceiptLineAllocation>>() }
function memoized<T>(memo: Map<string, T>, key: string, compute: () => T): T {
  const hit = memo.get(key)
  if (hit !== undefined) { memo.delete(key); memo.set(key, hit); return hit }
  const value = compute()
  memo.set(key, value)
  if (memo.size > 4) memo.delete(memo.keys().next().value as string)
  return value
}

/** Call only for trusted persisted snapshots, never client-provided authority. */
export function parseSaleItemPricing(json: string | null | undefined): SaleItemPricingSnapshot | null {
  if (json == null) return null
  if (typeof json !== 'string' || new TextEncoder().encode(json).length > MAX_PRICING_SNAPSHOT_BYTES) invalid()
  let value: SaleItemPricingSnapshot
  try { value = JSON.parse(json) } catch { return invalid() }
  if (value?.version !== 1) invalid()
  const evaluated = memoized(parseMemo.evaluations,JSON.stringify([value.pool,value.quantities]),()=>evaluateCapturedPricingPool(value.pool,value.quantities)).get(value.line_key)
  if (!evaluated || !value.amounts || Object.keys(evaluated).some(k => evaluated[k as keyof ExactLinePricing] !== value.amounts[k as keyof ExactLinePricing])) invalid()
  const allocated=memoized(parseMemo.allocations,JSON.stringify(value.allocation_context),()=>allocateReceiptLines(value.allocation_context)).get(value.line_key)
  if (!allocated || !value.receipt_allocation || value.allocation_context.lines.find(line=>line.line_key===value.line_key)?.amount!==evaluated.total_usd
    || Object.keys(allocated).some(k=>allocated[k as keyof ReceiptLineAllocation]!==value.receipt_allocation[k as keyof ReceiptLineAllocation])) invalid()
  return value
}

/** Exact largest-remainder allocation at the four-place integer scale.
 * The supplied total is a captured canonical amount, not a new pricing input. */
export function allocateLineMoney4(total: number, weights: readonly { line_key:string; amount:number }[]): Map<string,number> {
  canonical(total)
  if (!weights.length || weights.length > MAX_PRICING_LINES) invalid()
  const seen = new Set<string>()
  const scale = (amount:number) => BigInt(amount.toFixed(4).replace('.',''))
  const rows = weights.map(row => {
    key(row.line_key); canonical(row.amount)
    if (seen.has(row.line_key)) invalid()
    seen.add(row.line_key)
    return {key:row.line_key,weight:scale(row.amount),units:0n,remainder:0n}
  })
  const denominator = rows.reduce((sum,row) => sum+row.weight,0n), units=scale(total)
  if (!denominator && units) invalid()
  if (denominator) for (const row of rows) { const value=units*row.weight; row.units=value/denominator; row.remainder=value%denominator }
  let left=units-rows.reduce((sum,row) => sum+row.units,0n)
  rows.sort((a,b) => a.remainder > b.remainder ? -1 : a.remainder < b.remainder ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  for (const row of rows) if (left > 0n) { row.units++; left-- }
  const result = new Map(rows.map(row => [row.key,roundMoney4(`${row.units/10000n}.${(row.units%10000n).toString().padStart(4,'0')}`)]))
  if (sumMoney4([...result.values()]) !== total || left !== 0n) invalid()
  return result
}

export function allocateReceiptLines(context: ReceiptAllocationContext): Map<string,ReceiptLineAllocation> {
  if (!context || context.version!==1 || !Array.isArray(context.lines)) invalid()
  const original=sumMoney4(context.lines.map(line=>canonical(line.amount)))
  const discount=canonical(context.discount_usd), member=canonical(context.membership_discount_usd), tax=canonical(context.tax_usd)
  if (discount>original) throw new SaleDiscountRefusedError('sale_discount_exceeds_subtotal')
  const discounts=allocateLineMoney4(discount,context.lines)
  const afterStore=context.lines.map(line=>({line_key:line.line_key,amount:subtractMoney4(line.amount,discounts.get(line.line_key)!)}))
  if (member>sumMoney4(afterStore.map(line=>line.amount))) invalid()
  const memberships=allocateLineMoney4(member,afterStore)
  const afterMember=afterStore.map(line=>({line_key:line.line_key,amount:subtractMoney4(line.amount,memberships.get(line.line_key)!)}))
  const taxes=allocateLineMoney4(tax,afterMember)
  return new Map(afterMember.map(line=>[line.line_key,{discount_usd:discounts.get(line.line_key)!,membership_discount_usd:memberships.get(line.line_key)!,
    tax_usd:taxes.get(line.line_key)!,net_entitlement_usd:sumMoney4([line.amount,taxes.get(line.line_key)!])}]))
}

/** A v1 parent never permits a partial/mixed snapshot cohort. This validates
 * saved line identity, quantities, pool membership and receipt inputs together,
 * not merely a self-consistent JSON document detached from its owning row. */
export function capturedPricingMetadata(pool:CapturedPricingPool,lineKey:string,amounts:ExactLinePricing): {price_mode:PricingSource;product_discount_type:string|null;product_discount_label:string|null} {
  const capture=pool.lines.find(line=>line.line_key===lineKey)
  if (!capture) invalid()
  if (amounts.product_discount_usd===0) return {price_mode:capture.source,product_discount_type:null,product_discount_label:null}
  if (capture.source!=='promotion') invalid()
  const rule=amounts.rule_id===null?null:pool.rules.find(rule=>rule.id===amounts.rule_id)
  if (amounts.rule_id!==null && !rule) invalid()
  const type=rule?.rule_type ?? (String(capture.product.discount_type||'percent').toLowerCase()==='fixed'?'fixed':'percent')
  const label=String(rule?.title ?? capture.product.discount_label ?? '').trim() || null
  return {price_mode:capture.source,product_discount_type:type,product_discount_label:label}
}

/** A presentation tag is never an input to pricing, discount or pool rules. */
export function capturedDisplayPriceMode(snapshot:SaleItemPricingSnapshot):PricingSource {
  const line=snapshot.pool.lines.find(line=>line.line_key===snapshot.line_key)
  if(!line)invalid()
  return line.display_price_mode??line.source
}

export type CapturedProductIdentityBinding={sale_id:number;sale_item_id:number;captured_product_id:number;current_product_id:number}
export function validateCapturedSaleBasket(lines: readonly Record<string,unknown>[], header: Record<string,unknown>, identityBindings:readonly CapturedProductIdentityBinding[]=[]): SaleItemPricingSnapshot[] {
  if (!lines.length || lines.length>MAX_PRICING_LINES) invalid()
  const snapshots=lines.map(line=>{
    const snapshot=parseSaleItemPricing(line.pricing_snapshot_json as string|null)
    if (!snapshot || snapshot.pool.exchange_rate!==header.exchange_rate) invalid()
    const capture=snapshot.pool.lines.find(row=>row.line_key===snapshot.line_key)
    const binding=identityBindings.filter(binding=>binding.sale_item_id===line.id&&binding.sale_id===header.id
      &&binding.sale_id===line.sale_id&&binding.captured_product_id===capture?.product.id&&binding.current_product_id===line.product_id)
    if (!capture || (capture.product.id!==line.product_id&&binding.length!==1) || snapshot.quantities[snapshot.line_key]!==line.quantity) invalid()
    for (const [key,value] of Object.entries(capturedPricingMetadata(snapshot.pool,snapshot.line_key,snapshot.amounts)))
      if ((line[key]??null)!==value) invalid()
    for (const field of ['total_usd','total_khr','base_price_usd','base_price_khr','applied_price_usd','applied_price_khr'] as const)
      if (line[field]!==snapshot.amounts[field]) invalid()
    if ((line.manual_discount_type ?? 'none')!==capture.manual.type || line.manual_discount_value!==capture.manual.value) invalid()
    for (const [field,amount] of [['product_discount_usd',snapshot.amounts.product_discount_usd],['manual_discount_usd',snapshot.amounts.manual_discount_usd]] as const) {
      const unit=divideMoney4(amount,Number(line.quantity))
      if (line[field]!==unit || line[field.replace('_usd','_khr')]!==multiplyMoney4(unit,snapshot.pool.exchange_rate)) invalid()
    }
    return snapshot
  })
  const byKey=new Map(snapshots.map(snapshot=>[snapshot.line_key,snapshot]))
  if (byKey.size!==snapshots.length) invalid()
  const allocation=snapshots[0].allocation_context
  if (allocation.discount_usd!==header.discount_usd || allocation.membership_discount_usd!==header.membership_discount_usd || allocation.tax_usd!==header.tax_usd
    || allocation.lines.length!==lines.length) invalid()
  for (const entry of allocation.lines) if (byKey.get(entry.line_key)?.amounts.total_usd!==entry.amount) invalid()
  // Every snapshot embeds its whole pool, so comparing them pairwise by re-serializing is O(n^3) bytes (a 62-line sale: ~240 MB).
  // Each distinct text is serialized once and interned to a number; equal text is equal number.
  const interned=new Map<string,number>()
  const intern=(text:string)=>{let id=interned.get(text);if(id===undefined){id=interned.size;interned.set(text,id)}return id}
  const texts=new Map(snapshots.map(snapshot=>[snapshot,{pool:intern(JSON.stringify(snapshot.pool)),quantities:intern(JSON.stringify(snapshot.quantities)),
    allocation:intern(JSON.stringify(snapshot.allocation_context))}]))
  const poolContexts=new Map<string,string>()
  for (const snapshot of snapshots) {
    const text=texts.get(snapshot)!
    const context=`${text.pool}:${text.quantities}`
    if (poolContexts.has(snapshot.pool.pool_key) && poolContexts.get(snapshot.pool.pool_key)!==context) invalid()
    poolContexts.set(snapshot.pool.pool_key,context)
    if (text.allocation!==texts.get(snapshots[0])!.allocation) invalid()
    for (const member of snapshot.pool.lines) {
      const other=byKey.get(member.line_key)
      if (!other || texts.get(other)!.pool!==text.pool || texts.get(other)!.quantities!==text.quantities) invalid()
    }
  }
  if (sumMoney4(snapshots.map(snapshot=>snapshot.amounts.total_usd))!==header.subtotal_usd) invalid()
  return snapshots
}

export function materializeCapturedPricingRow(row: Record<string,unknown>, pool: CapturedPricingPool, quantities: Record<string,number>, lineKey:string, allocation:ReceiptAllocationContext): Record<string,unknown> {
  const json=serializeSaleItemPricing(pool,quantities,lineKey,allocation), snapshot=parseSaleItemPricing(json)!
  const capture=pool.lines.find(line=>line.line_key===lineKey)!, amounts=snapshot.amounts, quantity=quantities[lineKey]
  const productDiscount=divideMoney4(amounts.product_discount_usd,quantity), manualDiscount=divideMoney4(amounts.manual_discount_usd,quantity)
  return {...row,...capturedPricingMetadata(pool,lineKey,amounts),quantity,pricing_snapshot_json:json,
    applied_price_usd:amounts.applied_price_usd,applied_price_khr:amounts.applied_price_khr,
    base_price_usd:amounts.base_price_usd,base_price_khr:amounts.base_price_khr,total_usd:amounts.total_usd,total_khr:amounts.total_khr,
    product_discount_usd:productDiscount,product_discount_khr:multiplyMoney4(productDiscount,pool.exchange_rate),
    manual_discount_usd:manualDiscount,manual_discount_khr:multiplyMoney4(manualDiscount,pool.exchange_rate),
    manual_discount_type:capture.manual.type==='none'?null:capture.manual.type,manual_discount_value:capture.manual.value,price_mode:capture.source}
}

/** Guard the exact authorized SELECT * capture, including newly inserted active
 * rules. Execute in the same batch BEFORE any sale/stock/audit mutation. The
 * caller must read all live rules (LIVE_RULES_SQL, not just the winner or currently
 * in-window rules); omission would make a newly applicable discount invisible.
 * `since` is the value that read was given; '' counts every switched-on rule. */
export function pricingSourceGuard(products: readonly Record<string,unknown>[], activeRules: readonly Record<string,unknown>[], since = ''): {sql:string;params:Record<string,unknown>} {
  if (!products.length || products.length > MAX_PRICING_LINES || activeRules.length > MAX_PRICING_RULES) invalid()
  if (activeRules.some(row => row.is_active !== 1)) invalid()
  const productConflict=capturedRowsConflict(products,'products','pricing_products'), ruleConflict=capturedRowsConflict(activeRules,'promotion_rules','pricing_rules')
  const params={pricing_products:JSON.stringify(products),pricing_rules:JSON.stringify(activeRules),pricing_rule_count:activeRules.length,rules_since:since}
  if (new TextEncoder().encode(params.pricing_products+params.pricing_rules).length>512_000) invalid()
  return {sql:`SELECT CASE WHEN ${productConflict} OR ${ruleConflict} OR (SELECT COUNT(*) FROM promotion_rules WHERE ${LIVE_RULE_SQL})<>@pricing_rule_count THEN json_extract('sale_pricing_source_conflict','$') ELSE 1 END`,params}
}

/** All live rules together. They are part of every sale's capture, so without a limit of their own they fill the 128,000 bytes and large baskets are refused; with it a basket of 100 lines has room (90 when every product has a discount, a Khmer category and a Khmer label of its own). */
export const MAX_PRICING_RULES_BYTES = 50_000
/** What one rule adds to a capture: its texts and product list as they are written there, and never more than this for everything else. `of` names a value of the rule: a column, or a bound value. */
export const ruleBytesSql = (of: (name: string) => string): string =>
  `(430+${['title', 'category', 'brand'].map((name) => `length(CAST(json_quote(COALESCE(${of(name)},'')) AS BLOB))`).join('+')}+length(CAST(COALESCE(${of('product_ids')},'') AS BLOB)))`

// Which promotion rules can still price a sale. A rule that has ended stays switched on (the page shows it as Ended), so counting every switched-on rule let the promotions of past years fill the limit,
// and the rule past the limit stopped every sale.
//
// Ended is judged here by the day alone, two days late, so no clock on earth can still have the rule open; lib/promotionRules.ts decides the exact minute. Only a plain date, as the form stores it, can
// count as ended: any other text may never close the rule there.
export const LIVE_RULE_SQL = 'is_active=1 AND (ends_at IS NULL OR date(ends_at) IS NOT ends_at OR ends_at>=@rules_since)'
/** One row past the limit, so a reader can tell a full list from one that was cut. */
export const LIVE_RULES_SQL = `SELECT * FROM promotion_rules WHERE ${LIVE_RULE_SQL} ORDER BY id LIMIT ${MAX_PRICING_RULES + 1}`
/** The value of @rules_since. A sale takes it once and gives the same one to its read and to its guard. */
export const liveRulesSince = (now: number = Date.now()): string => new Date(now - 2 * 86_400_000).toISOString().slice(0, 10)

// D1 limits expression depth to 100. Keep every captured column comparison but balance the boolean AST instead of growing a
// left-deep OR chain.
function anyOf(terms: readonly string[]): string {
  if(!terms.length)return '0'
  if(terms.length===1)return terms[0]
  const midpoint=Math.floor(terms.length/2)
  return `(${anyOf(terms.slice(0,midpoint))} OR ${anyOf(terms.slice(midpoint))})`
}
/** EXISTS(a captured row whose stored row is gone or differs in any captured column) over the rows bound as JSON in @param. */
function capturedRowsConflict(rows: readonly Record<string,unknown>[], table: string, param: string): string {
  if (!rows.length) return '0'
  const keys=Object.keys(rows[0]).sort(), ids=new Set<number>()
  if (!keys.includes('id') || keys.some(name => !/^[a-z][a-z0-9_]*$/.test(name))) invalid()
  for (const row of rows) {
    if (!Number.isSafeInteger(row.id) || Number(row.id)<=0 || ids.has(Number(row.id))
      || JSON.stringify(Object.keys(row).sort()) !== JSON.stringify(keys)) invalid()
    ids.add(Number(row.id))
  }
  return `EXISTS (SELECT 1 FROM json_each(@${param}) expected LEFT JOIN ${table} current ON current.id=json_extract(expected.value,'$.id') WHERE ${anyOf(['current.id IS NULL',...keys.map(name => `current.${name} IS NOT json_extract(expected.value,'$.${name}')`)])})`
}

/** The refusal a sale write answers when a stock movement (and nothing that prices a line) landed between its reads and its write. */
export const SALE_STOCK_CHANGED_ERROR = 'Stock changed while this sale was being saved. Nothing was recorded. Try again.'
export const SALE_STOCK_CHANGED_CODE = 'sale_stock_changed'

/** Why a sale write whose batch opened with pricingSourceGuard aborted. That guard compares EVERY column of the product rows
 * read before the write, so it also fires when only the stock moved (a Remove, another till's sale: stock_quantity,
 * updated_at) -- and the routes answered "Pricing changed" for that too. This is the same comparison as ONE read-only
 * statement that answers instead of raising: 'pricing' when a column that prices a line (capturePricingProduct's subset) or the
 * active rules differ, 'stock' when only the other columns differ, null when nothing differs any more (the abort came from
 * another guard of the batch). One statement, so a refused sale costs the D1 budget it always did. */
export async function classifyPricingSourceConflict(
  db: { prepare(sql: string): { get(params?: Record<string,unknown>): Promise<unknown> } }, products: readonly Record<string,unknown>[], activeRules: readonly Record<string,unknown>[], since = '',
): Promise<'pricing' | 'stock' | null> {
  try {
    // The pricing column names, with the stored values: a captured date bound is rewritten and would always differ.
    const priced=products.map(row=>Object.fromEntries(Object.keys(capturePricingProduct(row)).map(field=>[field,row[field]])))
    const row=await db.prepare(`SELECT CASE
        WHEN ${capturedRowsConflict(priced,'products','pricing_columns')} OR ${capturedRowsConflict(activeRules,'promotion_rules','pricing_rules')}
          OR (SELECT COUNT(*) FROM promotion_rules WHERE ${LIVE_RULE_SQL})<>@pricing_rule_count THEN 'pricing'
        WHEN ${capturedRowsConflict(products,'products','pricing_products')} THEN 'stock'
        ELSE 'none' END AS verdict`).get({pricing_columns:JSON.stringify(priced),pricing_products:JSON.stringify(products),pricing_rules:JSON.stringify(activeRules),pricing_rule_count:activeRules.length,rules_since:since}) as {verdict?: string} | null
    return row?.verdict==='pricing' ? 'pricing' : row?.verdict==='stock' ? 'stock' : null
  } catch { return null }
}

/** Quantity/stock changes are separate guarded plans. This updates only the
 * captured financial fields, after those plans, in that same transaction. */
export function pricingRowsStatement(saleId:number, rows:readonly Record<string,unknown>[]):{sql:string;params:Record<string,unknown>} {
  const {fields,projected}=projectPricingRows(saleId,rows)
  const json=JSON.stringify(projected)
  if (new TextEncoder().encode(json).length>500_000) invalid()
  return pricingRowsUpdate(saleId,fields,json)
}

/** The same update for a basket of any size: one statement per group of rows whose JSON stays under `maxBytes`, so no bound value nears
 * D1's 2,000,000-byte cap (a 62-line sale carries 2.6 MB of snapshots). Same atomic batch, same rows, same columns as pricingRowsStatement. */
export function pricingRowsStatements(saleId:number, rows:readonly Record<string,unknown>[], maxBytes=900_000):{sql:string;params:Record<string,unknown>}[] {
  const {fields,projected}=projectPricingRows(saleId,rows)
  const encoder=new TextEncoder(), groups:Record<string,unknown>[][]=[]
  let current:Record<string,unknown>[]=[], bytes=2
  for (const row of projected) {
    const size=encoder.encode(JSON.stringify(row)).length+1
    if (current.length && bytes+size>maxBytes) { groups.push(current); current=[]; bytes=2 }
    current.push(row); bytes+=size
  }
  if (current.length) groups.push(current)
  return groups.map(group=>pricingRowsUpdate(saleId,fields,JSON.stringify(group)))
}

function projectPricingRows(saleId:number, rows:readonly Record<string,unknown>[]):{fields:string[];projected:Record<string,unknown>[]} {
  const fields=['applied_price_usd','applied_price_khr','base_price_usd','base_price_khr','total_usd','total_khr',
    'product_discount_usd','product_discount_khr','product_discount_type','product_discount_label','manual_discount_usd','manual_discount_khr','manual_discount_type','manual_discount_value','price_mode','pricing_snapshot_json']
  if (!rows.length || rows.length>MAX_PRICING_LINES || !Number.isSafeInteger(saleId) || saleId<=0) invalid()
  const ids=new Set<number>()
  const projected=rows.map(row=>{
    if (!Number.isSafeInteger(row.id) || Number(row.id)<=0 || ids.has(Number(row.id)) || !parseSaleItemPricing(row.pricing_snapshot_json as string)) invalid()
    ids.add(Number(row.id))
    if (fields.some(field=>!Object.prototype.hasOwnProperty.call(row,field))) invalid()
    return Object.fromEntries(['id',...fields].map(field=>[field,row[field]]))
  })
  return {fields,projected}
}

function pricingRowsUpdate(saleId:number, fields:string[], json:string):{sql:string;params:Record<string,unknown>} {
  return {sql:`UPDATE sale_items SET ${fields.map(field=>`${field}=(SELECT json_extract(value,'$.${field}') FROM json_each(@pricing_rows) WHERE json_extract(value,'$.id')=sale_items.id)`).join(',')}
    WHERE sale_id=@pricing_sale AND id IN (SELECT json_extract(value,'$.id') FROM json_each(@pricing_rows))`,params:{pricing_sale:saleId,pricing_rows:json}}
}

// ---- Bounded copies of a basket's snapshots (backend only; below the parity marker above nothing here is mirrored in the frontend) ----
/**
 * Every line of a money-v1 sale stores `pricing_snapshot_json`, and each snapshot embeds the WHOLE basket's pool, so a sale's
 * snapshots are O(n^2) bytes (62 lines: 2.6 MB, 200 lines: about 24 MB) while D1 refuses any single string, BLOB or row value
 * above 2,000,000 bytes. The lines themselves stay as they are (one row each, always far below the cap). What must not grow
 * without bound is every COPY made of all lines at once: the mutation receipt's before/after images, the undo payload of an
 * added-items action, the stored response, and the JSON parameters of the guards that prove a basket is unchanged.
 *
 * Two tools, both lossless:
 *   - pack/unpack: a canonical snapshot is stored as {line_key, amounts, receipt_allocation} plus an index into a shared table of
 *     pools and allocation contexts, kept ONCE per copy. A snapshot is packed only when rebuilding it reproduces the original
 *     string byte for byte; anything else (an older shape, another key order) stays the raw string, so nothing is ever altered.
 *     Unpacking is tolerant: a string, a null or a missing field passes through, so a copy made before this module existed reads
 *     exactly as it always did.
 *   - chunking: a statement that compares all lines takes them in groups whose JSON stays under STORED_COPY_CHUNK_BYTES.
 */

export const STORED_COPY_CHUNK_BYTES = 900_000

/**
 * A copy is packed only when it has to be. Below the thresholds (every ordinary sale) the stored text is exactly what it was before this
 * module existed: the common case does not change shape, a receipt written now still reads under the previous Worker version, and the
 * packed paths run only where the raw copy would approach D1's 2,000,000-byte value cap.
 *   - PACK_ABOVE_BYTES: an undo payload is packed when its raw text is larger than this.
 *   - PACK_IMAGES_ABOVE_BYTES: a mutation receipt's two images (before and after) share ONE row with the stored response, so they are packed
 *     TOGETHER once their combined raw text passes this: unpacked they are at most 1.1 MB and the response (unpacked up to about 0.7 MB when it
 *     is not packed) leaves the row under 1.9 MB; packed, the row is a few hundred KB. Packed one by one at 1,000,000 bytes each, a 33-line
 *     amend stored a 2,013,933-byte row, over D1's documented 2,000,000-byte row cap (workerd accepts about 2.2 MB, so only a margin sees it).
 *   - PACK_RESPONSE_ABOVE_BYTES: the stored response is aggregated in SQL, so its raw size is not known up front; it is packed when the
 *     basket's snapshots total more than this. The unpacked aggregate is the snapshots with their quotes escaped plus about 800 bytes a
 *     line, so a basket under the threshold aggregates to at most about 1.4 MB (nearer 0.8 MB in practice), under the cap.
 */
export const PACK_ABOVE_BYTES = 1_000_000
export const PACK_IMAGES_ABOVE_BYTES = 1_100_000
export const PACK_RESPONSE_ABOVE_BYTES = 600_000

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

export type PricingPacks = { version: 1; pools: Array<{ pool: unknown; quantities: unknown }>; contexts: unknown[] }
export type PackedPricingSnapshot = { packed_snapshot: 1; line_key: string; pool: number; context: number; amounts: unknown; receipt_allocation: unknown }

export class PackedSnapshotError extends Error {
  readonly code = 'packed_snapshot_unavailable'
  constructor() { super('A saved pricing snapshot could not be rebuilt.'); this.name = 'PackedSnapshotError' }
}

const PACKED_SNAPSHOT_KEYS = 'version,line_key,pool,quantities,amounts,allocation_context,receipt_allocation'

/** The exact text serializeSaleItemPricing writes, from its parts. */
export function snapshotText(part: { line_key: string; pool: unknown; quantities: unknown; amounts: unknown; allocation_context: unknown; receipt_allocation: unknown }): string {
  return JSON.stringify({ version: 1, line_key: part.line_key, pool: part.pool, quantities: part.quantities, amounts: part.amounts,
    allocation_context: part.allocation_context, receipt_allocation: part.receipt_allocation })
}

export function isPackedSnapshot(value: unknown): value is PackedPricingSnapshot {
  return !!value && typeof value === 'object' && !Array.isArray(value) && (value as Record<string, unknown>).packed_snapshot === 1
}

export class PackTable {
  readonly packs: PricingPacks = { version: 1, pools: [], contexts: [] }
  private readonly poolIndex = new Map<string, number>()
  private readonly contextIndex = new Map<string, number>()
  poolSlot(pool: unknown, quantities: unknown): number {
    const text = JSON.stringify([pool, quantities])
    let slot = this.poolIndex.get(text)
    if (slot === undefined) { slot = this.packs.pools.length; this.packs.pools.push({ pool, quantities }); this.poolIndex.set(text, slot) }
    return slot
  }
  contextSlot(context: unknown): number {
    const text = JSON.stringify(context)
    let slot = this.contextIndex.get(text)
    if (slot === undefined) { slot = this.packs.contexts.length; this.packs.contexts.push(context); this.contextIndex.set(text, slot) }
    return slot
  }
}

function packOneSnapshot(json: string, table: PackTable): PackedPricingSnapshot | string {
  let value: Record<string, unknown>
  try { value = JSON.parse(json) } catch { return json }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).join(',') !== PACKED_SNAPSHOT_KEYS || value.version !== 1
    || typeof value.line_key !== 'string') return json
  const part = value as { line_key: string; pool: unknown; quantities: unknown; amounts: unknown; allocation_context: unknown; receipt_allocation: unknown }
  if (snapshotText(part) !== json) return json
  return { packed_snapshot: 1, line_key: part.line_key, pool: table.poolSlot(part.pool, part.quantities), context: table.contextSlot(part.allocation_context),
    amounts: part.amounts, receipt_allocation: part.receipt_allocation }
}

/** Packs `field` of every row that holds a canonical snapshot string. `table` lets several lists of one copy share their pools. */
export function packSnapshotField<T extends Record<string, unknown>>(rows: readonly T[], field: string, table: PackTable = new PackTable()): { rows: T[]; table: PackTable } {
  return { table, rows: rows.map((row) => {
    const raw = row[field]
    if (typeof raw !== 'string') return row
    const packed = packOneSnapshot(raw, table)
    return typeof packed === 'string' ? row : { ...row, [field]: packed }
  }) }
}

/** The packs of a copy, or undefined when nothing in it was packed (the copy then has the exact shape it always had). */
export function packsOf(table: PackTable): PricingPacks | undefined {
  return table.packs.pools.length ? table.packs : undefined
}

export function newPackTable(): PackTable { return new PackTable() }

function rebuildPackedSnapshot(value: PackedPricingSnapshot, packs: PricingPacks | undefined): string {
  const pool = packs?.pools?.[value.pool], context = packs?.contexts?.[value.context]
  if (!pool || context === undefined || typeof value.line_key !== 'string') throw new PackedSnapshotError()
  return snapshotText({ line_key: value.line_key, pool: pool.pool, quantities: pool.quantities, amounts: value.amounts, allocation_context: context, receipt_allocation: value.receipt_allocation })
}

/** Inverse of packSnapshotField. A row whose field is a string, null or absent is returned as it is. */
export function unpackSnapshotField<T extends Record<string, unknown>>(rows: readonly T[] | undefined, field: string, packs: PricingPacks | undefined): T[] | undefined {
  if (!rows) return undefined
  return rows.map((row) => {
    const value = row[field]
    return isPackedSnapshot(value) ? { ...row, [field]: rebuildPackedSnapshot(value, packs) } : row
  })
}

/** A SQL-built stored response (canonicalMutationResponseSql) carries the pools once and a packed core per line. Rebuilds the wire form. */
export function expandStoredSaleResponse(response: Record<string, unknown>): Record<string, unknown> {
  const sale = response?.sale as Record<string, unknown> | undefined
  const packs = sale?.pricing_packs as { allocation_context?: unknown; pools?: Record<string, { pool: unknown; quantities: unknown }> } | undefined
  if (!sale || !packs) return response
  const items = Array.isArray(sale.items) ? sale.items as Array<Record<string, unknown>> : []
  const expanded = items.map((item) => {
    const core = item.pricing_snapshot_packed as { line_key?: string; pool_key?: string; amounts?: unknown; receipt_allocation?: unknown } | undefined
    if (!core) return item
    const pool = core.pool_key === undefined ? undefined : packs.pools?.[core.pool_key]
    if (!pool || typeof core.line_key !== 'string' || packs.allocation_context === undefined) throw new PackedSnapshotError()
    const { pricing_snapshot_packed: _core, ...rest } = item
    return { ...rest, pricing_snapshot_json: snapshotText({ line_key: core.line_key, pool: pool.pool, quantities: pool.quantities, amounts: core.amounts,
      allocation_context: packs.allocation_context, receipt_allocation: core.receipt_allocation }) }
  })
  const { pricing_packs: _packs, ...saleRest } = sale
  return { ...response, sale: { ...saleRest, items: expanded } }
}

/** Groups rows so the JSON of each group stays within `maxBytes` (a single row larger than that still forms its own group). */
export function chunkRowsByJsonBytes<T>(rows: readonly T[], maxBytes: number = STORED_COPY_CHUNK_BYTES): T[][] {
  const encoder = new TextEncoder()
  const chunks: T[][] = []
  let current: T[] = [], bytes = 2
  for (const row of rows) {
    const size = encoder.encode(JSON.stringify(row)).length + 1
    if (current.length && bytes + size > maxBytes) { chunks.push(current); current = []; bytes = 2 }
    current.push(row); bytes += size
  }
  if (current.length) chunks.push(current)
  return chunks
}

/** The undo payload of an added-items action, read back: packed snapshots are rebuilt as the strings they were. A payload written before
 * packing existed has no `pricing_packs` and passes through untouched, so undoing an old action behaves exactly as it always did. */
export function unpackAddItemsReversal<T extends Record<string, unknown>>(payload: T): T {
  const packs = payload?.pricing_packs as PricingPacks | undefined
  if (!packs) return payload
  const { pricing_packs: _packs, ...rest } = payload
  const out: Record<string, unknown> = { ...rest }
  for (const [list, field] of [['lines', 'pricingSnapshotJson'], ['lineMoneyBefore', 'pricing_snapshot_json'], ['lineMoneyAfter', 'pricing_snapshot_json']] as const) {
    if (Array.isArray(rest[list])) out[list] = unpackSnapshotField(rest[list] as Record<string, unknown>[], field, packs)
  }
  return out as T
}

/** True only for a LARGE basket (its snapshots total more than PACK_RESPONSE_ABOVE_BYTES; a smaller one keeps the full per-line text exactly as
 * before, byte for byte) in which every line holds a canonical v1 snapshot, all lines share ONE allocation context, and a pool_key names
 * ONE pool and quantity map. "Canonical" is checked line by line: the stored text must equal its own rebuild from version 1 and the six
 * parts in serializeSaleItemPricing's order (a line with an extra key, whitespace, another version or reordered keys is NOT packed, because
 * the expansion would rewrite it). Then the packed form loses nothing; otherwise the response keeps the full per-line text (which, for a
 * basket this large, D1 refuses loudly instead of storing a rewritten copy). The size test comes first so an ordinary sale pays nothing for
 * the checks after it. */
export function packedItemsCondition(): string {
  return `(SELECT COALESCE(SUM(length(CAST(pricing_snapshot_json AS BLOB))),0) FROM sale_items WHERE sale_id=s.id)>${PACK_RESPONSE_ABOVE_BYTES}
    AND NOT EXISTS (SELECT 1 FROM sale_items WHERE sale_id=s.id AND (pricing_snapshot_json IS NULL OR json_valid(pricing_snapshot_json)=0
        OR json_extract(pricing_snapshot_json,'$.pool.pool_key') IS NULL OR json_extract(pricing_snapshot_json,'$.allocation_context') IS NULL))
    AND (SELECT COUNT(DISTINCT json_extract(pricing_snapshot_json,'$.allocation_context')) FROM sale_items WHERE sale_id=s.id)=1
    AND (SELECT COUNT(*) FROM (SELECT DISTINCT json_extract(pricing_snapshot_json,'$.pool.pool_key') AS k,json_extract(pricing_snapshot_json,'$.pool') AS p,
        json_extract(pricing_snapshot_json,'$.quantities') AS q FROM sale_items WHERE sale_id=s.id))
      =(SELECT COUNT(DISTINCT json_extract(pricing_snapshot_json,'$.pool.pool_key')) FROM sale_items WHERE sale_id=s.id)
    AND NOT EXISTS (SELECT 1 FROM sale_items WHERE sale_id=s.id AND pricing_snapshot_json IS NOT json_object('version',1,
        'line_key',json_extract(pricing_snapshot_json,'$.line_key'),'pool',json(json_extract(pricing_snapshot_json,'$.pool')),
        'quantities',json(json_extract(pricing_snapshot_json,'$.quantities')),'amounts',json(json_extract(pricing_snapshot_json,'$.amounts')),
        'allocation_context',json(json_extract(pricing_snapshot_json,'$.allocation_context')),
        'receipt_allocation',json(json_extract(pricing_snapshot_json,'$.receipt_allocation'))))`
}
