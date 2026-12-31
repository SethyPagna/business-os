// Family-aware stock stats -- companion to familyPagination.ts.
//
// Why this exists: paginateProductFamilies made every product LISTING treat
// a grouped product (parent_id family) as ONE item for paging purposes. But
// three separate stats surfaces -- Dashboard's summary tile (compat.ts
// dashboardSummary), Inventory's /bootstrap stats block, and Inventory's
// /stats endpoint -- all kept computing total_products/in_stock/low_stock/
// out_of_stock as a plain `COUNT(*) FROM products`, counting every variant
// row separately (and even counting group-header placeholder rows, which
// aren't sellable products at all -- the same exclusion the dead
// lib/businessMetrics.ts applied in its own sellableProductWhere, and never
// to these three live endpoints; that file is gone, this helper is the one
// place it lives now). Net effect: any catalog with grouped/variant
// products shows a bigger "total products" on Dashboard/Inventory stat
// cards than the pagination footer on the listing right below them, and
// stakeholders comparing the two pages get two different answers to
// "how many products do we have".
//
// This helper re-derives those same four counts (+ stock quantity/value)
// the same way paginateProductFamilies derives `total`: group rows into
// families by FAMILY_ROOT_KEY_SQL (name_key, see familyPagination.ts --
// NAME is the grouping axis, not parent_id), one row per family toward the
// count. Stock status is then rolled up per family using a documented
// "best status wins" rule -- a family counts as in_stock if ANY member has
// healthy stock, low_stock if none are healthy but at least one still has
// some (low) stock, and out_of_stock only if EVERY member is out. This
// mirrors the same "any variant in stock counts as in stock" logic POS's
// product-card badge already uses for grouped products, extended with the
// low tier for stats' finer-grained buckets. Group-header placeholder rows
// (is_group=1 AND parent_id=0) are excluded from the stock classification
// itself (they typically hold no real stock and would otherwise drag a
// healthy family down to "out of stock"), with a fallback to including them
// if a family somehow has no other members, so a family is never dropped
// from the count entirely.
import type { D1Compat } from './db'
import { FAMILY_ROOT_KEY_SQL, LIST_ORDER_INDEX, pageCandidatesSql } from './familyPagination'
import { lowStockThresholdSql, type LowStockConfig } from './lowStockSettings'
import { removedWithStockSql, stockVisibleProductSql } from './productStockGuard'

export interface FamilyStockStatsOptions {
  db: D1Compat
  // The owner's low-stock switch/amount/scope (lowStockSettings.ts), read
  // once per request by the route. REQUIRED rather than defaulted on purpose:
  // this one helper feeds the Dashboard tile, the Inventory stats block and
  // the Branches stats, and a default here is exactly how one of those three
  // would go on counting by the old hardcoded 10 while the list beside it
  // counted by the owner's number.
  lowStock: LowStockConfig
  // Extra JOINs beyond the family self-join this helper already adds
  // (e.g. a branch_stock join used by filters). Must only reference `p.`.
  joinSql: string
  // Full `WHERE ...` clause (including the `WHERE` keyword), referencing
  // only `p.` columns.
  whereSql: string
  // Named params for joinSql/whereSql (translated via `@name` -> D1 bind).
  params: Record<string, unknown>
  // SQL expression for a row's quantity, e.g. 'COALESCE(p.stock_quantity, 0)'
  // or a branch-scoped 'COALESCE(selected_bs.quantity, 0)'.
  qtyExpr: string
  // The branch stock list's "has any stock" figures (positive_products, positive_value_usd, positive_stock_value_unknown_products) read from the same matched rows,
  // instead of a second statement over the same population. The SQL is the unit cost of a row (references `p.` only).
  positiveUnitCostSql?: string
}

export interface FamilyStockStats {
  total_products: number
  in_stock: number
  healthy: number
  low_stock: number
  out_of_stock: number
  stock_quantity: number
  stock_value_usd: number
  stock_value_khr: number
  // Products with stock on hand and no recorded cost. They are NOT in the
  // value above (an unknown cost is never priced), so the value is "known
  // cost only" and these two say how much of the shelf it leaves out.
  stock_value_unknown_products: number
  stock_value_unknown_quantity: number
  // Only with positiveUnitCostSql.
  positive_products?: number
  positive_value_usd?: number
  positive_stock_value_unknown_products?: number
}

export type FamilyStockAlertState = 'low' | 'out'

export interface FamilyStockAlertRow {
  id: number
  name: string | null
  category: string | null
  unit: string | null
  stock_quantity: number
  low_stock_threshold: number | null
  out_of_stock_threshold: number | null
  family_stock_quantity: number
  family_size: number
}

export interface FamilyStockAlertPage {
  items: FamilyStockAlertRow[]
  total: number
  page: number
  pageSize: number
  totalPages: number
  hasMore: boolean
}

export async function getFamilyStockStats(opts: FamilyStockStatsOptions): Promise<FamilyStockStats> {
  const { db, joinSql, whereSql, params, qtyExpr, lowStock, positiveUnitCostSql } = opts
  const positiveColumn = positiveUnitCostSql ? `,\n        ${positiveUnitCostSql} AS positive_unit_cost` : ''
  const positiveSelect = positiveUnitCostSql ? ', MAX(pos.positive_products) AS positive_products, MAX(pos.positive_value_usd) AS positive_value_usd, MAX(pos.positive_stock_value_unknown_products) AS positive_stock_value_unknown_products' : ''
  const positiveFrom = positiveUnitCostSql ? `, (
      SELECT
        SUM(CASE WHEN qty > 0 THEN 1 ELSE 0 END) AS positive_products,
        COALESCE(SUM(CASE WHEN qty > 0 AND positive_unit_cost IS NOT NULL THEN qty * positive_unit_cost END), 0) AS positive_value_usd,
        SUM(CASE WHEN qty > 0 AND positive_unit_cost IS NULL THEN 1 ELSE 0 END) AS positive_stock_value_unknown_products
      FROM matched
    ) pos` : ''
  // Alerts off yields '-1' here, so `qty <= low_threshold` matches nothing and
  // `qty > low_threshold` matches everything: the low_stock bucket empties into
  // healthy without this query growing a branch, and out_of_stock is untouched.
  const lowThresholdSql = lowStockThresholdSql(lowStock, 'p.low_stock_threshold')
  const row = await db.prepare(`
    WITH matched AS ${positiveUnitCostSql ? 'MATERIALIZED ' : ''}(
      SELECT
        ${FAMILY_ROOT_KEY_SQL} AS family_root_id,
        COALESCE(p.is_group, 0) AS is_group,
        COALESCE(p.parent_id, 0) AS parent_id,
        ${qtyExpr} AS qty,
        COALESCE(p.out_of_stock_threshold, 0) AS out_threshold,
        ${lowThresholdSql} AS low_threshold,
        p.cost_price_usd AS unit_cost_usd,
        p.cost_price_khr AS unit_cost_khr${positiveColumn}
      FROM products p
      LEFT JOIN products parent ON parent.id = p.parent_id
      ${joinSql}
      ${whereSql}
    ),
    non_header_families AS (
      SELECT DISTINCT family_root_id FROM matched WHERE NOT (is_group = 1 AND parent_id = 0)
    ),
    members AS (
      SELECT m.* FROM matched m
      WHERE NOT (m.is_group = 1 AND m.parent_id = 0)
         OR m.family_root_id NOT IN (SELECT family_root_id FROM non_header_families)
    ),
    family_agg AS (
      SELECT
        family_root_id,
        MAX(CASE WHEN qty > out_threshold AND qty > low_threshold THEN 1 ELSE 0 END) AS has_healthy,
        MAX(CASE WHEN qty > out_threshold AND qty <= low_threshold THEN 1 ELSE 0 END) AS has_low,
        SUM(qty) AS total_qty,
        SUM(CASE WHEN unit_cost_usd IS NOT NULL THEN MAX(qty, 0) * unit_cost_usd END) AS value_usd,
        SUM(CASE WHEN unit_cost_khr IS NOT NULL THEN MAX(qty, 0) * unit_cost_khr END) AS value_khr,
        SUM(CASE WHEN unit_cost_usd IS NULL AND qty > 0 THEN 1 ELSE 0 END) AS unknown_products,
        SUM(CASE WHEN unit_cost_usd IS NULL AND qty > 0 THEN qty ELSE 0 END) AS unknown_quantity
      FROM members
      GROUP BY family_root_id
    )
    SELECT
      COUNT(*) AS total_products,
      -- 'in_stock' is "any positive stock" (healthy OR low) -- matches the
      -- row-level 'in_stock'/'positive' stock-state filter every other
      -- route already uses (appendInventoryProductFilters in this same
      -- file, routes/branches.ts's own stockState handling, POS/Products/
      -- Inventory's shared 'in_stock' filter option): qty above the
      -- out-of-stock threshold, full stop, no upper bound. Previously this
      -- column was 'has_healthy = 1' alone -- silently the *strict* subset
      -- (now split out as its own 'healthy' column below), which meant the
      -- in_stock number on every stat card that reads this (Dashboard,
      -- Inventory, Branches) undercounted relative to what clicking the
      -- "In Stock" filter pill actually returned directly below it.
      COALESCE(SUM(CASE WHEN has_healthy = 1 OR has_low = 1 THEN 1 ELSE 0 END), 0) AS in_stock,
      -- Strict subset of in_stock, above the low-stock threshold -- the
      -- distinct "Healthy" bucket the stats cards were missing (everything
      -- in_stock that ISN'T also counted in low_stock below).
      COALESCE(SUM(CASE WHEN has_healthy = 1 THEN 1 ELSE 0 END), 0) AS healthy,
      COALESCE(SUM(CASE WHEN has_healthy = 0 AND has_low = 1 THEN 1 ELSE 0 END), 0) AS low_stock,
      COALESCE(SUM(CASE WHEN has_healthy = 0 AND has_low = 0 THEN 1 ELSE 0 END), 0) AS out_of_stock,
      COALESCE(SUM(total_qty), 0) AS stock_quantity,
      COALESCE(SUM(value_usd), 0) AS stock_value_usd,
      COALESCE(SUM(value_khr), 0) AS stock_value_khr,
      COALESCE(SUM(unknown_products), 0) AS stock_value_unknown_products,
      COALESCE(SUM(unknown_quantity), 0) AS stock_value_unknown_quantity${positiveSelect}
    FROM family_agg${positiveFrom}
  `).get<Record<string, number>>(params)

  return {
    total_products: Number(row?.total_products || 0),
    in_stock: Number(row?.in_stock || 0),
    healthy: Number(row?.healthy || 0),
    low_stock: Number(row?.low_stock || 0),
    out_of_stock: Number(row?.out_of_stock || 0),
    stock_quantity: Number(row?.stock_quantity || 0),
    stock_value_usd: Number(row?.stock_value_usd || 0),
    stock_value_khr: Number(row?.stock_value_khr || 0),
    stock_value_unknown_products: Number(row?.stock_value_unknown_products || 0),
    stock_value_unknown_quantity: Number(row?.stock_value_unknown_quantity || 0),
    ...(positiveUnitCostSql ? {
      positive_products: Number(row?.positive_products || 0),
      positive_value_usd: Number(row?.positive_value_usd || 0),
      positive_stock_value_unknown_products: Number(row?.positive_stock_value_unknown_products || 0),
    } : {}),
  }
}

/**
 * Pages one representative row per low/out family using the same
 * best-status-wins classification as getFamilyStockStats. Filtering raw
 * product rows first would incorrectly report a low variant from a family
 * that also has a healthy variant, so classification happens before paging.
 */
export async function getFamilyStockAlertPage(opts: {
  db: D1Compat
  lowStock: LowStockConfig
  state: FamilyStockAlertState
  page: number
  pageSize: number
  /** Read switch list_walk: the page comes from the index walk of the overview (familyStockOverviewWalkSql); a walk that fails runs the statements below. */
  listWalk?: boolean
  removed?: string | null
}): Promise<FamilyStockAlertPage> {
  const { db, lowStock, state, removed = null } = opts
  const page = Math.max(1, Math.trunc(opts.page) || 1)
  const pageSize = Math.max(1, Math.trunc(opts.pageSize) || 1)
  const offset = (page - 1) * pageSize
  const lowThresholdSql = lowStockThresholdSql(lowStock, 'p.low_stock_threshold')
  const pageOf = (items: FamilyStockAlertRow[], total: number): FamilyStockAlertPage => ({
    items,
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    hasMore: offset + items.length < total,
  })
  if (opts.listWalk) {
    const read = async () => db.prepare(familyStockOverviewWalkSql(lowThresholdSql, removed !== null, state))
      .all<Record<string, unknown>>({ previewSize: pageSize, offset, ...(removed === null ? {} : { removed }) })
    const walked = await read().catch((error: unknown) => {
      console.error('[dashboard] stock list by index failed, using the default statements', error instanceof Error ? error.message.slice(0, 200) : 'non-error throw')
      return null
    })
    if (walked) {
      const stats = walked.find((row) => row.row_kind === 'stats')
      return pageOf(alertRowsOf(walked, state), Number(stats?.[state === 'low' ? 'low_stock' : 'out_of_stock'] || 0))
    }
  }
  const eligibleSql = state === 'low'
    ? 'has_healthy = 0 AND has_low = 1'
    : 'has_healthy = 0 AND has_low = 0'
  const ctes = `
    WITH matched AS (
      SELECT
        ${FAMILY_ROOT_KEY_SQL} AS family_root_id,
        p.id, p.name, p.category, p.unit,
        COALESCE(p.stock_quantity, 0) AS qty,
        p.low_stock_threshold,
        p.out_of_stock_threshold,
        COALESCE(p.out_of_stock_threshold, 0) AS out_threshold,
        ${lowThresholdSql} AS low_threshold,
        COALESCE(p.is_group, 0) AS is_group,
        COALESCE(p.parent_id, 0) AS parent_id
      FROM products p
      LEFT JOIN products parent ON parent.id = p.parent_id
      WHERE ${stockVisibleProductSql()}
    ),
    non_header_families AS (
      SELECT DISTINCT family_root_id FROM matched WHERE NOT (is_group = 1 AND parent_id = 0)
    ),
    members AS (
      SELECT m.* FROM matched m
      WHERE NOT (m.is_group = 1 AND m.parent_id = 0)
         OR m.family_root_id NOT IN (SELECT family_root_id FROM non_header_families)
    ),
    family_agg AS (
      SELECT
        family_root_id,
        MIN(lower(trim(COALESCE(name, '')))) AS family_name,
        MIN(qty) AS minimum_qty,
        SUM(qty) AS total_qty,
        COUNT(*) AS family_size,
        MAX(CASE WHEN qty > out_threshold AND qty > low_threshold THEN 1 ELSE 0 END) AS has_healthy,
        MAX(CASE WHEN qty > out_threshold AND qty <= low_threshold THEN 1 ELSE 0 END) AS has_low
      FROM members
      GROUP BY family_root_id
    ),
    eligible AS (
      SELECT * FROM family_agg WHERE ${eligibleSql}
    )
  `
  const params = {
    __familyOffset: offset,
    __familyOffsetEnd: offset + pageSize,
    __alertState: state,
  }
  const totalRow = await db.prepare(`${ctes} SELECT COUNT(*) AS count FROM eligible`).get<{ count: number }>(params)
  const total = Number(totalRow?.count || 0)
  const items = await db.prepare(`
    ${ctes},
    ranked AS (
      SELECT family_root_id,
             ROW_NUMBER() OVER (ORDER BY minimum_qty ASC, family_name ASC, family_root_id ASC) AS family_rank
      FROM eligible
    ),
    representatives AS (
      SELECT m.*,
             ROW_NUMBER() OVER (
               PARTITION BY m.family_root_id
               ORDER BY
                 CASE
                   WHEN @__alertState = 'low' AND m.qty > m.out_threshold AND m.qty <= m.low_threshold THEN 0
                   WHEN @__alertState = 'out' AND m.qty <= m.out_threshold THEN 0
                   ELSE 1
                 END ASC,
                 m.qty ASC, lower(trim(COALESCE(m.name, ''))) ASC, m.id ASC
             ) AS representative_rank
      FROM members m
      JOIN eligible e ON e.family_root_id = m.family_root_id
    )
    SELECT
      r.id, r.name, r.category, r.unit,
      r.qty AS stock_quantity,
      r.low_stock_threshold,
      r.out_of_stock_threshold,
      e.total_qty AS family_stock_quantity,
      e.family_size
    FROM representatives r
    JOIN eligible e ON e.family_root_id = r.family_root_id
    JOIN ranked ON ranked.family_root_id = r.family_root_id
    WHERE r.representative_rank = 1
      AND ranked.family_rank > @__familyOffset
      AND ranked.family_rank <= @__familyOffsetEnd
    ORDER BY ranked.family_rank ASC
  `).all<FamilyStockAlertRow>(params)
  const normalizedItems = (Array.isArray(items) ? items : []).map((row) => ({
    ...row,
    stock_quantity: Number(row.stock_quantity || 0),
    family_stock_quantity: Number(row.family_stock_quantity || 0),
    family_size: Number(row.family_size || 1),
  }))
  return pageOf(normalizedItems, total)
}

/** The alert rows of one state out of the overview statements' result, in rank order. */
function alertRowsOf(rows: Record<string, unknown>[], state: FamilyStockAlertState): FamilyStockAlertRow[] {
  return rows
    .filter((row) => row.row_kind === 'alert' && row.alert_state === state)
    .sort((a, b) => Number(a.family_rank) - Number(b.family_rank))
    .map((row) => ({
      id: row.id as number,
      name: row.name as string | null,
      category: row.category as string | null,
      unit: row.unit as string | null,
      stock_quantity: Number(row.stock_quantity || 0),
      low_stock_threshold: row.low_stock_threshold as number | null,
      out_of_stock_threshold: row.out_of_stock_threshold as number | null,
      family_stock_quantity: Number(row.family_stock_quantity || 0),
      family_size: Number(row.family_size || 1),
    }))
}

export interface FamilyStockOverview {
  stats: FamilyStockStats
  low: FamilyStockAlertPage
  out: FamilyStockAlertPage
}

const OVERVIEW_QTY_SQL = 'COALESCE(p.stock_quantity, 0)'

/** Every family figure of the overview, over the rows of one family (alias p), twice: without header rows (nh_) and over all rows (all_). */
function overviewAggregateSql(lowThresholdSql: string): string {
  const header = '(COALESCE(p.is_group, 0) = 1 AND COALESCE(p.parent_id, 0) = 0)'
  const both = (agg: string, expr: string, name: string) => `${agg}(CASE WHEN NOT ${header} THEN ${expr} END) AS nh_${name}, ${agg}(${expr}) AS all_${name}`
  const qty = OVERVIEW_QTY_SQL
  return `SUM(CASE WHEN NOT ${header} THEN 1 ELSE 0 END) AS nh_count,
        COUNT(*) AS all_count,
        ${both('MIN', "lower(trim(COALESCE(p.name, '')))", 'family_name')},
        ${both('MIN', qty, 'minimum_qty')},
        ${both('SUM', qty, 'total_qty')},
        ${both('MAX', `CASE WHEN ${qty} > COALESCE(p.out_of_stock_threshold, 0) AND ${qty} > ${lowThresholdSql} THEN 1 ELSE 0 END`, 'has_healthy')},
        ${both('MAX', `CASE WHEN ${qty} > COALESCE(p.out_of_stock_threshold, 0) AND ${qty} <= ${lowThresholdSql} THEN 1 ELSE 0 END`, 'has_low')},
        ${both('SUM', `CASE WHEN p.cost_price_usd IS NOT NULL THEN MAX(${qty}, 0) * p.cost_price_usd END`, 'value_usd')},
        ${both('SUM', `CASE WHEN p.cost_price_khr IS NOT NULL THEN MAX(${qty}, 0) * p.cost_price_khr END`, 'value_khr')},
        ${both('SUM', `CASE WHEN p.cost_price_usd IS NULL AND ${qty} > 0 THEN 1 ELSE 0 END`, 'unknown_products')},
        ${both('SUM', `CASE WHEN p.cost_price_usd IS NULL AND ${qty} > 0 THEN ${qty} ELSE 0 END`, 'unknown_quantity')}`
}

// The "members" rule applied to those pairs: a header row counts only in a family that has no other row.
const OVERVIEW_FAMILY_COLUMNS_SQL = `family_root_id, nh_count,
        CASE WHEN nh_count > 0 THEN nh_family_name ELSE all_family_name END AS family_name,
        CASE WHEN nh_count > 0 THEN nh_minimum_qty ELSE all_minimum_qty END AS minimum_qty,
        CASE WHEN nh_count > 0 THEN nh_total_qty ELSE all_total_qty END AS total_qty,
        CASE WHEN nh_count > 0 THEN nh_count ELSE all_count END AS family_size,
        CASE WHEN nh_count > 0 THEN nh_has_healthy ELSE all_has_healthy END AS has_healthy,
        CASE WHEN nh_count > 0 THEN nh_has_low ELSE all_has_low END AS has_low,
        CASE WHEN nh_count > 0 THEN nh_value_usd ELSE all_value_usd END AS value_usd,
        CASE WHEN nh_count > 0 THEN nh_value_khr ELSE all_value_khr END AS value_khr,
        CASE WHEN nh_count > 0 THEN nh_unknown_products ELSE all_unknown_products END AS unknown_products,
        CASE WHEN nh_count > 0 THEN nh_unknown_quantity ELSE all_unknown_quantity END AS unknown_quantity`

// The statement after its families: `previewed` holds the alert families to show (family_root_id, alert_state, family_rank, nh_count, e_total_qty, e_family_size); their rows are found by key.
function overviewAlertCtesSql(lowThresholdSql: string): string {
  return `candidates AS MATERIALIZED (
      ${pageCandidatesSql(true, 'previewed')}
    ),
    members AS (
      SELECT
        ${FAMILY_ROOT_KEY_SQL} AS family_root_id,
        p.id, p.name, p.category, p.unit,
        ${OVERVIEW_QTY_SQL} AS qty,
        p.low_stock_threshold,
        p.out_of_stock_threshold,
        COALESCE(p.out_of_stock_threshold, 0) AS out_threshold,
        ${lowThresholdSql} AS low_threshold,
        COALESCE(p.is_group, 0) AS is_group,
        COALESCE(p.parent_id, 0) AS parent_id
      FROM candidates cand
      CROSS JOIN products p ON p.id = cand.id
      LEFT JOIN products parent ON parent.id = p.parent_id
      WHERE ${stockVisibleProductSql()}
    ),
    representatives AS (
      SELECT m.*, v.alert_state, v.family_rank, v.e_total_qty, v.e_family_size,
             ROW_NUMBER() OVER (
               PARTITION BY m.family_root_id
               ORDER BY
                 CASE
                   WHEN v.alert_state = 'low' AND m.qty > m.out_threshold AND m.qty <= m.low_threshold THEN 0
                   WHEN v.alert_state = 'out' AND m.qty <= m.out_threshold THEN 0
                   ELSE 1
                 END ASC,
                 m.qty ASC, lower(trim(COALESCE(m.name, ''))) ASC, m.id ASC
             ) AS representative_rank
      FROM members m
      JOIN previewed v ON v.family_root_id = m.family_root_id
      WHERE NOT (m.is_group = 1 AND m.parent_id = 0) OR v.nh_count = 0
    )`
}

const OVERVIEW_TOTALS_SQL = `COUNT(*) AS total_products,
      COALESCE(SUM(CASE WHEN has_healthy = 1 OR has_low = 1 THEN 1 ELSE 0 END), 0) AS in_stock,
      COALESCE(SUM(CASE WHEN has_healthy = 1 THEN 1 ELSE 0 END), 0) AS healthy,
      COALESCE(SUM(CASE WHEN has_healthy = 0 AND has_low = 1 THEN 1 ELSE 0 END), 0) AS low_stock,
      COALESCE(SUM(CASE WHEN has_healthy = 0 AND has_low = 0 THEN 1 ELSE 0 END), 0) AS out_of_stock,
      COALESCE(SUM(total_qty), 0) AS total_stock_quantity,
      COALESCE(SUM(value_usd), 0) AS stock_value_usd,
      COALESCE(SUM(value_khr), 0) AS stock_value_khr,
      COALESCE(SUM(unknown_products), 0) AS stock_value_unknown_products,
      COALESCE(SUM(unknown_quantity), 0) AS stock_value_unknown_quantity`

// The result rows: one 'stats' row (totalsSql reads it) and one 'alert' row per previewed family.
function overviewResultSql(totalsSql: string): string {
  return `SELECT
      'stats' AS row_kind, NULL AS alert_state, NULL AS family_rank,
      NULL AS id, NULL AS name, NULL AS category, NULL AS unit,
      NULL AS stock_quantity, NULL AS low_stock_threshold, NULL AS out_of_stock_threshold,
      NULL AS family_stock_quantity, NULL AS family_size,
      ${totalsSql}
    UNION ALL
    SELECT
      'alert', r.alert_state, r.family_rank,
      r.id, r.name, r.category, r.unit,
      r.qty, r.low_stock_threshold, r.out_of_stock_threshold,
      r.e_total_qty, r.e_family_size,
      NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
    FROM representatives r
    WHERE r.representative_rank = 1`
}

/**
 * The overview statement (see getFamilyStockOverview), ONE scan of the stock-visible catalogue.
 *
 * Every family aggregate is computed twice in the one grouped scan, over the NON-header rows (CASE WHEN NOT header THEN x END) and over ALL rows, plus the count of non-header rows
 * (nh_count); a family takes the non-header figures when nh_count > 0, else the all-rows figures. That is exactly the "members" rule of the earlier statement (a header row counts only in a
 * family that has no other row) without a second pass over the catalogue for NOT IN (non_header_families), and SUM / MIN / MAX skip the non-member NULLs, so a value SUM with no costed
 * member stays NULL in both forms. The previewed families' rows (the representatives) are then found by key, through the same four index seeks the Products page reads a page's rows by
 * (familyPagination.pageCandidatesSql), filtered by the same stock-visible predicate, joined on the exact family key, with the header rule applied per family; the candidate set is only a
 * superset, so a stray candidate (a product literally named 'id:5') never reaches a family it does not belong to. Requires idx_products_parent_pg (a database without it fails loudly,
 * it does not miscount). The float sums add the same values in the same scan order as before; the test compares exact rows and money sums to 1e-9.
 */
export function familyStockOverviewSql(lowThresholdSql: string): string {
  return `
    WITH agg AS MATERIALIZED (
      SELECT
        ${FAMILY_ROOT_KEY_SQL} AS family_root_id,
        ${overviewAggregateSql(lowThresholdSql)}
      FROM products p
      LEFT JOIN products parent ON parent.id = p.parent_id
      WHERE ${stockVisibleProductSql()}
      GROUP BY 1
    ),
    family_agg AS (
      SELECT ${OVERVIEW_FAMILY_COLUMNS_SQL}
      FROM agg
    ),
    eligible AS (
      SELECT family_agg.*, CASE WHEN has_low = 1 THEN 'low' ELSE 'out' END AS alert_state
      FROM family_agg
      WHERE has_healthy = 0
    ),
    ranked AS (
      SELECT family_root_id, alert_state, nh_count, total_qty AS e_total_qty, family_size AS e_family_size,
             ROW_NUMBER() OVER (PARTITION BY alert_state ORDER BY minimum_qty ASC, family_name ASC, family_root_id ASC) AS family_rank
      FROM eligible
    ),
    previewed AS MATERIALIZED (
      SELECT * FROM ranked WHERE family_rank <= @previewSize
    ),
    ${overviewAlertCtesSql(lowThresholdSql)}
    ${overviewResultSql(`${OVERVIEW_TOTALS_SQL}
    FROM family_agg`)}
  `
}

const OVERVIEW_ROW_COLUMNS_SQL = 'p.id, p.name, p.stock_quantity, p.out_of_stock_threshold, p.low_stock_threshold, p.cost_price_usd, p.cost_price_khr, p.is_group, p.parent_id'
// A quantity as text that reads back as the same number (json_array keeps 15 digits only).
const exactSql = (column: string) => `format('%!.17g', ${column})`

/**
 * The same rows as familyStockOverviewSql, for a catalogue with idx_products_list_order (migration 0339). An active product without a parent and with a name is its name_key's family, and that index
 * holds those products by name_key, so their families are totalled as they are read: nothing is sorted and nothing is stored. The few other rows (products with a parent, products without a name, removed
 * products that still have stock: those of the list @removed, or every removed product without it) are read apart; a family that has one of them is taken out of the walk and totalled from all its rows. The walk returns one row: the totals, and the families that are low
 * or out as two JSON lists, from which the previews are picked. Requires idx_products_list_order: without it the statement fails and getFamilyStockOverview runs the one above.
 */
export function familyStockOverviewWalkSql(lowThresholdSql: string, removedListed = false, only?: FamilyStockAlertState): string {
  // One state: a page of it (@offset) for the stock list; both: the first rows of each for the overview.
  const skip = only ? ' OFFSET @offset' : ''
  const states: FamilyStockAlertState[] = only ? [only] : ['low', 'out']
  const walk = `products p INDEXED BY ${LIST_ORDER_INDEX}`
  const flagged = "json_array(family_root_id, family_name, " + exactSql('minimum_qty') + ", " + exactSql('total_qty') + ", family_size, nh_count)"
  const preview = (state: FamilyStockAlertState, column: string) => `SELECT * FROM (
        SELECT j.value ->> 0 AS family_root_id, '${state}' AS alert_state, CAST(j.value ->> 5 AS INTEGER) AS nh_count, CAST(j.value ->> 3 AS NUMERIC) AS e_total_qty, CAST(j.value ->> 4 AS INTEGER) AS e_family_size,
               CAST(j.value ->> 2 AS NUMERIC) AS minimum_qty, j.value ->> 1 AS family_name
        FROM totals, json_each(totals.${column}) j
        ORDER BY minimum_qty ASC, family_name ASC, family_root_id ASC LIMIT @previewSize${skip})`
  return `
    WITH apart AS MATERIALIZED (
      SELECT ${FAMILY_ROOT_KEY_SQL} AS k, ${OVERVIEW_ROW_COLUMNS_SQL}
        FROM products p INDEXED BY idx_products_parent_pg LEFT JOIN products parent ON parent.id = p.parent_id
        WHERE p.parent_id IS NOT NULL AND ${stockVisibleProductSql('p', false)}
      UNION ALL SELECT 'id:' || p.id, ${OVERVIEW_ROW_COLUMNS_SQL} FROM ${walk} WHERE p.is_active = 1 AND p.parent_id IS NULL AND p.name_key = ''
      UNION ALL SELECT 'id:' || p.id, ${OVERVIEW_ROW_COLUMNS_SQL} FROM ${walk} WHERE p.is_active = 1 AND p.parent_id IS NULL AND p.name_key IS NULL
      UNION ALL SELECT COALESCE(NULLIF(p.name_key, ''), 'id:' || p.id), ${OVERVIEW_ROW_COLUMNS_SQL} FROM products p WHERE +p.parent_id IS NULL AND ${removedWithStockSql(removedListed)}
    ),
    agg AS NOT MATERIALIZED (
      SELECT p.name_key AS family_root_id, ${overviewAggregateSql(lowThresholdSql)}
        FROM ${walk} WHERE p.is_active = 1 AND p.parent_id IS NULL AND p.name_key > '' AND p.name_key NOT IN (SELECT k FROM apart)
        GROUP BY p.name_key
      UNION ALL
      SELECT p.k, ${overviewAggregateSql(lowThresholdSql)}
        FROM (
          SELECT * FROM apart
          UNION ALL SELECT p.name_key, ${OVERVIEW_ROW_COLUMNS_SQL} FROM (SELECT DISTINCT k FROM apart) keys CROSS JOIN ${walk} ON p.name_key = keys.k WHERE p.is_active = 1 AND p.parent_id IS NULL AND p.name_key > ''
        ) p GROUP BY p.k
    ),
    totals AS MATERIALIZED (
      SELECT ${OVERVIEW_TOTALS_SQL},
        json_group_array(${flagged}) FILTER (WHERE has_healthy = 0 AND has_low = 1) AS low_families,
        json_group_array(${flagged}) FILTER (WHERE has_healthy = 0 AND has_low = 0) AS out_families
      FROM (SELECT ${OVERVIEW_FAMILY_COLUMNS_SQL} FROM agg)
    ),
    previewed AS MATERIALIZED (
      SELECT f.*, ROW_NUMBER() OVER (PARTITION BY alert_state ORDER BY minimum_qty ASC, family_name ASC, family_root_id ASC) AS family_rank
      FROM (${states.map((name) => preview(name, `${name}_families`)).join(' UNION ALL ')}) f
    ),
    ${overviewAlertCtesSql(lowThresholdSql)}
    ${overviewResultSql(`total_products, in_stock, healthy, low_stock, out_of_stock, total_stock_quantity, stock_value_usd, stock_value_khr, stock_value_unknown_products, stock_value_unknown_quantity
    FROM totals`)}
  `
}

/**
 * The Dashboard's whole stock block in ONE statement and ONE pass over the
 * active catalog (G39 efficiency item 1).
 *
 * Exactly equal to these three calls, which the Dashboard used to make:
 *   getFamilyStockStats({ lowStock, joinSql: '', whereSql: 'WHERE p.is_active = 1',
 *                         qtyExpr: 'COALESCE(p.stock_quantity, 0)', params })
 *   getFamilyStockAlertPage({ lowStock, state: 'low', page: 1, pageSize: previewSize })
 *   getFamilyStockAlertPage({ lowStock, state: 'out', page: 1, pageSize: previewSize })
 * Those ran the matched/members/family_agg CTE five times (stats once, each
 * alert page twice: COUNT + items), i.e. five full-catalog passes with a parent
 * probe per row. Here `matched` is referenced several times, so SQLite
 * materializes it once, and every number is derived from that one pass:
 *   - the stats row aggregates family_agg exactly as getFamilyStockStats does;
 *   - an alert page's total IS that row's low_stock / out_of_stock count (the
 *     eligibility predicates are the same two expressions), so no COUNT pass;
 *   - each alert family's representative row is ranked with the same ORDER BY
 *     as getFamilyStockAlertPage, per family, using the family's own state.
 * scripts/test-dashboard-stock-overview-pure.cjs pins the equality against
 * the three helpers on fixtures that exercise every rule above.
 */
export async function getFamilyStockOverview(opts: {
  db: D1Compat
  lowStock: LowStockConfig
  previewSize: number
  /** Read switch list_walk: total the families in index order (familyStockOverviewWalkSql). */
  listWalk?: boolean
  /** The removed products that may hold stock (lib/removedStock.ts), used by the walk only. */
  removed?: string | null
}): Promise<FamilyStockOverview> {
  const { db, lowStock, removed = null } = opts
  const pageSize = Math.max(1, Math.trunc(opts.previewSize) || 1)
  const lowThresholdSql = lowStockThresholdSql(lowStock, 'p.low_stock_threshold')
  const read = async (sql: string, extra: Record<string, unknown> = {}) => db.prepare(sql).all<Record<string, unknown>>({ previewSize: pageSize, ...extra })
  const walked = opts.listWalk ? await read(familyStockOverviewWalkSql(lowThresholdSql, removed !== null), removed === null ? {} : { removed }).catch((error: unknown) => {
    // The figures must not wait for an index: without it the statement below answers, as with the switch off.
    console.error('[dashboard] stock figures by index failed, using the default statement', error instanceof Error ? error.message.slice(0, 200) : 'non-error throw')
    return null
  }) : null
  const rows = walked ?? await read(familyStockOverviewSql(lowThresholdSql))

  const list = Array.isArray(rows) ? rows : []
  const statsRow = list.find((row) => row.row_kind === 'stats') || {}
  const stats: FamilyStockStats = {
    total_products: Number(statsRow.total_products || 0),
    in_stock: Number(statsRow.in_stock || 0),
    healthy: Number(statsRow.healthy || 0),
    low_stock: Number(statsRow.low_stock || 0),
    out_of_stock: Number(statsRow.out_of_stock || 0),
    stock_quantity: Number(statsRow.total_stock_quantity || 0),
    stock_value_usd: Number(statsRow.stock_value_usd || 0),
    stock_value_khr: Number(statsRow.stock_value_khr || 0),
    stock_value_unknown_products: Number(statsRow.stock_value_unknown_products || 0),
    stock_value_unknown_quantity: Number(statsRow.stock_value_unknown_quantity || 0),
  }
  const page = (state: FamilyStockAlertState, total: number): FamilyStockAlertPage => {
    const items = alertRowsOf(list, state)
    return {
      items,
      total,
      page: 1,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      hasMore: items.length < total,
    }
  }
  return { stats, low: page('low', stats.low_stock), out: page('out', stats.out_of_stock) }
}
