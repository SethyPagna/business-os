// Goods of a product that was removed from the catalog can still come back: a return, a cancelled sale, an Undo. What stands on the shelf must be in the books,
// so the same write brings the product back exactly as it was, and taking the goods away again removes it again while nothing else has happened to it.
// It is no product right: nobody can change anything on the product this way.
//
// The first attempt runs as it always did and costs nothing extra. Only when the database refuses it because a product is removed, the same statements run once
// more with the bring-back in front of them. Everything that decides it is asked inside that batch, so two people at once cannot come between.
import type { SessionUser } from './auth'
import type { D1Compat } from './db'
import { actorSnapshot } from './actorSnapshot'
import { identityBarcodeIsRealSql, identityBarcodeKeySql } from './productIdentity'
import { ProductStockGuardError, productHasStockSql, productStockGuardError } from './productStockGuard'
import { executeStockTransaction } from './stockTransaction'

type Statement = { sql: string; params?: Record<string, unknown> }

/** One sale or return whose goods move: the products (and received dates) it gives units to, or takes units from. */
export type GoodsOrigin = {
  /** 'sale:7' or 'return:12'; null for a return this very write creates (then `newReturnIdSql`). */
  source: string | null
  receipt: string | null
  products: number[]
  dates?: number[]
}

export type GoodsMove = {
  user: Pick<SessionUser, 'id'> & Partial<SessionUser>
  back: GoodsOrigin[]
  away: GoodsOrigin[]
  policy: 'once' | 'retry'
  newReturnIdSql?: { sql: string; params: Record<string, unknown> }
  /** Asked before the second attempt, with its number of statements: may refuse it for the query budget. */
  again?: (statements: number) => void
}

/** The products and dates of one sale or return in a group, from its signed stock moves: which get units and which give them. */
export function goodsOrigins(source: string, receipt: string | null, moves: ReadonlyArray<{ product: unknown; date?: unknown; quantity: number }>): { back: GoodsOrigin[]; away: GoodsOrigin[] } {
  const side = (chosen: typeof moves): GoodsOrigin[] => (chosen.length ? [{
    source, receipt, products: chosen.map((move) => Number(move.product)), dates: chosen.map((move) => Number(move.date)).filter((date) => date > 0),
  }] : [])
  return { back: side(moves.filter((move) => move.quantity > 0)), away: side(moves.filter((move) => move.quantity < 0)) }
}

/** The stock moves among a plan's own statements: each one writes its movement row. */
export const movementsIn = (statements: readonly Statement[]) => statements.filter((statement) => /^\s*INSERT INTO\s+inventory_movements/.test(statement.sql))
  .map(({ params = {} }) => ({ product: params.product_id, date: params.batch_id, quantity: Number(params.quantity) }))

/** What the answer tells the person, by name. Empty when no removed product was touched. */
export type ProductNotes = { products_back?: string[]; products_removed_again?: string[]; products_kept?: string[] }

/**
 * The kept product lists have to go when a product came back or went again; any other write of the same kind leaves them (lib/cache.ts bumpVersions).
 * Without notes: a stored answer, which does not say it. Then they go to be sure.
 */
export const productListVersions = (notes?: ProductNotes): string[] => (!notes || notes.products_back?.length || notes.products_removed_again?.length ? ['products'] : [])

export const REMOVED_PRODUCT_MERGED = 'removed_product_merged'
export const REMOVED_PRODUCT_TWIN = 'removed_product_twin'
const REFUSALS = {
  [REMOVED_PRODUCT_MERGED]: 'was merged into another product. Return it without restocking, then add the stock to the product you sell now.',
  [REMOVED_PRODUCT_TWIN]: 'was removed, and another product now has the same name and barcode. Return it without restocking, then add the stock to that product.',
} as const

/** Travels through every catch that already answers a ProductStockGuardError. */
export class RemovedProductError extends ProductStockGuardError {
  constructor(code: keyof typeof REFUSALS, names: string[]) {
    super()
    this.code = code
    this.params = { names: names.join(', ') }
    this.message = `${this.params.names} ${REFUSALS[code]}`
  }
}

// The history lines. The retention keeps a product's _undo and _redo rows for ever (lib/audit.ts): the cancel of a return asks for them however late it comes.
const BACK = 'product_removal_undo'
const AGAIN = 'product_removal_redo'
const FLAG = 'bring_back'
const flagged = (what: string) => `SELECT CAST(substr(key,length(@${what})+1) AS INTEGER) FROM system_flags WHERE key>@${what} AND key<@${what} || '~'`
const ids = (values: readonly number[]) => JSON.stringify([...new Set(values.map(Number).filter((id) => id > 0))])

/** Removed by a merge: the last thing on record is the merge, or it still holds a date the merge switched off (migration 0311; an undone merge clears the mark). */
const mergedAwaySql = (p: string) => `(EXISTS(SELECT 1 FROM product_batches WHERE variant_product_id=${p}.id AND merge_deactivated_at IS NOT NULL)
  OR COALESCE((SELECT a.action FROM audit_logs a WHERE a.entity='product' AND a.entity_id=CAST(${p}.id AS TEXT)
    AND a.action IN ('merge_duplicate','delete','zero_quantity_delete','${BACK}','${AGAIN}') ORDER BY a.id DESC LIMIT 1),'')='merge_duplicate')`
/**
 * The product rule for "the same product" (lib/productIdentity.ts): the same name, and barcodes that do not contradict each other. The + makes SQLite look
 * among the products of that name; without it, it reads every product on sale.
 */
export const twinSql = (p: string) => `EXISTS(SELECT 1 FROM products t WHERE t.name_key=${p}.name_key AND +t.is_active=1 AND t.id<>${p}.id
  AND (NOT ${identityBarcodeIsRealSql('t.barcode')} OR NOT ${identityBarcodeIsRealSql(`${p}.barcode`)} OR ${identityBarcodeKeySql('t.barcode')}=${identityBarcodeKeySql(`${p}.barcode`)})
  AND NOT ${keptApartSql(p, 't')})`
// A pair a person marked "Keep both" is two products (lib/productIdentity.ts readKeptApart): neither stands for the other.
const keptApartSql = (p: string, t: string) => `EXISTS(SELECT 1 FROM product_duplicate_dismissals d WHERE (d.cluster_type='name' AND d.cluster_value=${p}.name_key)
    OR (d.cluster_type='barcode' AND d.cluster_value<>'' AND d.cluster_value=trim(COALESCE(${p}.barcode,'')) AND d.cluster_value=trim(COALESCE(${t}.barcode,'')))
    OR (d.cluster_type='leadingzero' AND d.cluster_value=${identityBarcodeKeySql(`${p}.barcode`)} AND d.cluster_value=${identityBarcodeKeySql(`${t}.barcode`)}))`
/** A received date that stayed behind on another, removed product: the line moved to the kept one. */
const strandedDateSql = `pb.id IN (SELECT value FROM json_each(@dates)) AND dp.is_active IS NOT 1
  AND (pb.merge_deactivated_at IS NOT NULL OR pb.variant_product_id NOT IN (SELECT value FROM json_each(@products)))`

function bringBackStatements(move: GoodsMove, stamp: string): { front: Statement[]; end: Statement[] } {
  const op = `${FLAG}:${crypto.randomUUID()}:`
  const base = { op, stamp, products: ids(move.back.flatMap((origin) => origin.products)), dates: ids(move.back.flatMap((origin) => origin.dates ?? [])) }
  const links = move.back.flatMap((origin) => [...new Set(origin.products)].map((product) => ({ product, source: origin.source, receipt: origin.receipt })))
  const link = (field: string) => `json((SELECT json_group_array(${field}) FROM json_each(@links) l WHERE json_extract(l.value,'$.product')=p.id))`
  const source = move.newReturnIdSql ? `COALESCE(json_extract(l.value,'$.source'),'return:' || ${move.newReturnIdSql.sql})` : "json_extract(l.value,'$.source')"
  const last = (table: string, column: string) => `(SELECT COALESCE(MAX(id),0) FROM ${table} WHERE ${column}=p.id)`
  return {
    front: [{
      sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM product_batches pb JOIN products dp ON dp.id=pb.variant_product_id WHERE ${strandedDateSql})
        THEN json_extract('[]','$[${REMOVED_PRODUCT_MERGED}]') ELSE 1 END`,
      params: { products: base.products, dates: base.dates },
    }, {
      // How each one was, kept until the end of this batch and then written into its history line.
      sql: `INSERT INTO system_flags(key,value) SELECT @op || p.id, CASE WHEN ${mergedAwaySql('p')} THEN json_extract('[]','$[${REMOVED_PRODUCT_MERGED}]')
          WHEN ${twinSql('p')} THEN json_extract('[]','$[${REMOVED_PRODUCT_TWIN}]')
          ELSE json_object('updated_at',p.updated_at,
            'dates',json((SELECT json_group_array(json_object('id',id,'on',is_active,'at',updated_at)) FROM product_batches WHERE variant_product_id=p.id)),
            'held',json((SELECT json_group_array(json_object('id',s.id,'at',s.updated_at)) FROM branch_batch_stock s JOIN product_batches b ON b.id=s.batch_id WHERE b.variant_product_id=p.id))) END
        FROM products p WHERE p.id IN (SELECT value FROM json_each(@products)) AND p.is_active IS NOT 1`,
      params: { op, products: base.products },
    }, {
      sql: `UPDATE products SET is_active=1,updated_at=@stamp WHERE id IN (${flagged('op')}) RETURNING name`, params: { op, stamp },
    }, {
      // A single removal switches the product's received dates off as well (lib/productDelete.ts); its plan says which of them were on.
      sql: `UPDATE product_batches SET is_active=1,updated_at=@stamp WHERE variant_product_id IN (${flagged('op')}) AND is_active=0 AND id IN (
        SELECT json_extract(b.value,'$.id') FROM product_remove_operations o,json_each(o.plan_json,'$.batches') b
        WHERE o.product_id IN (${flagged('op')}) AND o.status='undo_ready' AND json_extract(b.value,'$.is_active')=1)`,
      params: { op, stamp },
    }],
    end: [{
      // From here on any other write to the product shows: each one stamps updated_at.
      sql: `UPDATE products SET updated_at=@stamp WHERE id IN (${flagged('op')})`, params: { op, stamp },
    }, {
      sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,table_name,record_id,details)
        SELECT @actor,@actorName,'product_removal_undo','product',CAST(p.id AS TEXT),'products',CAST(p.id AS TEXT),
          json_object('productName',p.name,'reason','Its goods came back','receipt',${link("json_extract(l.value,'$.receipt')")},'sources',${link(source)},
            'stamp',p.updated_at,'movement',${last('inventory_movements', 'product_id')},'saleLine',${last('sale_items', 'product_id')},'was',json(f.value))
        FROM system_flags f JOIN products p ON p.id=CAST(substr(f.key,length(@op)+1) AS INTEGER) WHERE f.key>@op AND f.key<@op || '~'`,
      params: { op, actor: move.user.id ?? null, actorName: actorSnapshot(move.user as SessionUser), links: JSON.stringify(links), ...move.newReturnIdSql?.params },
    }, { sql: "DELETE FROM system_flags WHERE key>@op AND key<@op || '~'", params: { op } }],
  }
}

type BroughtBack = { id: number; name: string }

/** The products these sales and returns brought back, as long as each is still on sale and that was the last word on it. */
async function broughtBackBy(db: D1Compat, origins: readonly GoodsOrigin[]): Promise<BroughtBack[]> {
  const sources = origins.map((origin) => origin.source).filter((source): source is string => !!source)
  if (!sources.length) return []
  return await db.prepare(`SELECT a.id,p.name FROM audit_logs a JOIN products p ON p.id=CAST(a.entity_id AS INTEGER)
    WHERE a.action='${BACK}' AND p.is_active=1 AND EXISTS(SELECT 1 FROM json_each(a.details,'$.sources') s WHERE s.value IN (SELECT value FROM json_each(@sources)))
      AND NOT EXISTS(SELECT 1 FROM audit_logs x WHERE x.entity='product' AND x.entity_id=a.entity_id AND x.id>a.id AND x.action IN ('${BACK}','${AGAIN}'))
    ORDER BY a.id`).all<BroughtBack>({ sources: JSON.stringify(sources) })
}

function removeAgainStatements(move: GoodsMove, broughtBack: readonly BroughtBack[], stamp: string): { front: Statement[]; end: Statement[] } {
  const out = `${FLAG}_out:${crypto.randomUUID()}:`
  // The history line of the bring-back, found again through the flag's value.
  const line = (id: string, path: string) => `(SELECT json_extract(a.details,'${path}') FROM audit_logs a JOIN system_flags f ON a.id=CAST(f.value AS INTEGER) WHERE f.key=@out || ${id})`
  const saved = (list: string, field: string, product: string, row: string) => `(SELECT json_extract(j.value,'$.${field}')
    FROM json_each((SELECT a.details FROM audit_logs a JOIN system_flags f ON a.id=CAST(f.value AS INTEGER) WHERE f.key=@out || ${product}),'$.was.${list}') j WHERE json_extract(j.value,'$.id')=${row})`
  const gone = `${flagged('out')} AND NOT EXISTS(SELECT 1 FROM products WHERE id=CAST(substr(key,length(@out)+1) AS INTEGER) AND is_active=1)`
  return {
    // Asked before this write moves anything: nobody sold, moved or changed the product since it came back.
    front: [{
      sql: `INSERT INTO system_flags(key,value) SELECT @out || p.id,CAST(a.id AS TEXT) FROM audit_logs a JOIN products p ON p.id=CAST(a.entity_id AS INTEGER)
        WHERE a.id IN (SELECT value FROM json_each(@lines)) AND p.is_active=1 AND p.updated_at=json_extract(a.details,'$.stamp')
          AND (SELECT COALESCE(MAX(id),0) FROM inventory_movements WHERE product_id=p.id)=json_extract(a.details,'$.movement')
          AND (SELECT COALESCE(MAX(id),0) FROM sale_items WHERE product_id=p.id)=json_extract(a.details,'$.saleLine')
          AND NOT EXISTS(SELECT 1 FROM audit_logs x WHERE x.entity='product' AND x.entity_id=a.entity_id AND x.id>a.id AND x.action IN ('${BACK}','${AGAIN}'))`,
      params: { out, lines: ids(broughtBack.map((row) => row.id)) },
    }],
    end: [{
      sql: `UPDATE products SET is_active=0,updated_at=${line('products.id', '$.was.updated_at')} WHERE id IN (${flagged('out')}) AND NOT ${productHasStockSql('products')} RETURNING name`, params: { out },
    }, {
      sql: `UPDATE branch_batch_stock SET updated_at=COALESCE(${saved('held', 'at', '(SELECT variant_product_id FROM product_batches WHERE id=batch_id)', 'branch_batch_stock.id')},updated_at)
        WHERE batch_id IN (SELECT id FROM product_batches WHERE variant_product_id IN (${gone}))`, params: { out },
    }, {
      sql: `UPDATE product_batches SET is_active=COALESCE(${saved('dates', 'on', 'variant_product_id', 'product_batches.id')},0),
          updated_at=COALESCE(${saved('dates', 'at', 'variant_product_id', 'product_batches.id')},@stamp)
        WHERE variant_product_id IN (${gone})`, params: { out, stamp },
    }, {
      // Still units left of it (another sale of the same group, an edit of the same return): only its own goods moved, so a later one can still remove it.
      sql: `UPDATE products SET updated_at=@stamp WHERE is_active=1 AND id IN (${flagged('out')})`, params: { out, stamp },
    }, {
      sql: `UPDATE audit_logs SET details=json_set(details,'$.stamp',@stamp,'$.movement',(SELECT COALESCE(MAX(id),0) FROM inventory_movements WHERE product_id=CAST(entity_id AS INTEGER)),
          '$.saleLine',(SELECT COALESCE(MAX(id),0) FROM sale_items WHERE product_id=CAST(entity_id AS INTEGER)))
        WHERE id IN (SELECT CAST(f.value AS INTEGER) FROM system_flags f JOIN products p ON p.id=CAST(substr(f.key,length(@out)+1) AS INTEGER) WHERE f.key>@out AND f.key<@out || '~' AND p.is_active=1)`,
      params: { out, stamp },
    }, {
      sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,table_name,record_id,details)
        SELECT @actor,@actorName,'product_removal_redo','product',CAST(p.id AS TEXT),'products',CAST(p.id AS TEXT),
          json_object('productName',p.name,'reason','Its goods were taken away again','receipt',json(@receipts)) FROM products p WHERE p.id IN (${gone})`,
      params: { out, actor: move.user.id ?? null, actorName: actorSnapshot(move.user as SessionUser), receipts: JSON.stringify([...new Set(move.away.map((origin) => origin.receipt).filter(Boolean))]) },
    }, { sql: "DELETE FROM system_flags WHERE key>@out AND key<@out || '~'", params: { out } }],
  }
}

/** The names behind a refusal, read after the write was refused. */
async function refusal(db: D1Compat, code: keyof typeof REFUSALS | null, origins: readonly GoodsOrigin[]): Promise<RemovedProductError | null> {
  const params = { products: ids(origins.flatMap((origin) => origin.products)), dates: ids(origins.flatMap((origin) => origin.dates ?? [])) }
  const rows = await db.prepare(`SELECT p.name,CASE WHEN ${mergedAwaySql('p')} THEN 1 ELSE 0 END AS merged,CASE WHEN ${twinSql('p')} THEN 1 ELSE 0 END AS twin
      FROM products p WHERE p.id IN (SELECT value FROM json_each(@products)) AND p.is_active IS NOT 1
    UNION SELECT dp.name,1,0 FROM product_batches pb JOIN products dp ON dp.id=pb.variant_product_id WHERE ${strandedDateSql}`)
    .all<{ name: string; merged: number; twin: number }>(params)
  const merged = rows.filter((row) => row.merged)
  if (merged.length && code !== REMOVED_PRODUCT_TWIN) return new RemovedProductError(REMOVED_PRODUCT_MERGED, merged.map((row) => row.name))
  const twins = rows.filter((row) => row.twin)
  return twins.length ? new RemovedProductError(REMOVED_PRODUCT_TWIN, twins.map((row) => row.name)) : null
}

/** For a writer that refuses before it writes: the merge refusal when one of these dates stayed behind on a merged product. */
export const strandedDateRefusal = (db: D1Compat, origins: readonly GoodsOrigin[]) => refusal(db, REMOVED_PRODUCT_MERGED, origins)

// The bring-back goes in directly before the first thing that touches stock: the guards before it compare the products as they were read.
const TOUCHES_STOCK = /\$\[product_has_stock\]|(?:INTO|UPDATE)\s+(?:branch_stock|branch_batch_stock|product_batches|damaged_stock_lots|products)\b/i

/** executeStockTransaction for goods that come back or go again: see the top of this file. `results` are those of `statements`, in their order. */
export async function executeGoodsMove(db: D1Compat, statements: Statement[], move: GoodsMove): Promise<{ results: D1Result[]; notes: ProductNotes }> {
  const stamp = new Date().toISOString()
  const broughtBack = move.away.length ? await broughtBackBy(db, move.away) : []
  const out = broughtBack.length ? removeAgainStatements(move, broughtBack, stamp) : { front: [], end: [] }
  const run = async (back: { front: Statement[]; end: Statement[] }) => {
    const at = back.front.length ? Math.max(0, statements.findIndex((statement) => TOUCHES_STOCK.test(statement.sql))) : 0
    const all = [...out.front, ...statements.slice(0, at), ...back.front, ...statements.slice(at), ...out.end, ...back.end]
    const answers = await executeStockTransaction(db, all, move.policy)
    const names = (statement: Statement | undefined) => (statement ? (answers[all.indexOf(statement)]?.results as Array<{ name: string }> | undefined) ?? [] : []).map((row) => String(row.name))
    const again = names(out.end[0])
    const came = names(back.front[2])
    const kept = broughtBack.map((row) => row.name).filter((name) => !again.includes(name))
    return {
      results: statements.map((statement) => answers[all.indexOf(statement)]),
      notes: { ...(came.length ? { products_back: came } : {}), ...(again.length ? { products_removed_again: again } : {}), ...(kept.length ? { products_kept: kept } : {}) },
    }
  }
  try {
    return await run({ front: [], end: [] })
  } catch (error) {
    if (!productStockGuardError(error) || !move.back.length) throw error
    const back = bringBackStatements(move, stamp)
    move.again?.(statements.length + out.front.length + out.end.length + back.front.length + back.end.length)
    try {
      return await run(back)
    } catch (second) {
      const code = String(second instanceof Error ? second.message : second).match(/\$\[(removed_product_(?:merged|twin))\]/)?.[1] as keyof typeof REFUSALS | undefined
      if (code || productStockGuardError(second)) throw await refusal(db, code ?? null, move.back) ?? second
      throw second
    }
  }
}
