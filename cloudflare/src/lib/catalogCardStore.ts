import { FAMILY_ROOT_KEY_SQL, pageCandidatesSql } from './familyPagination'
import type { PlanLimits } from './planTier'

// The public catalogue ranking store (migration 0334): one row per name group ("family"), one per family x brand x category x rail key ("segment"), and the count
// tables the triggers of the migration keep. It holds only what decides which families are on a page and in what order, and it is DERIVED: every row is a function of
// products and of the storefront's stock rule, written only here, never by a request. No reader uses it yet (slice C1).
//
// ONE derivation: catalogCardDeriveStatements(keySource) is the only place that turns products rows into segments and families. The first fill walks the family keys in chunks and recomputes
// each chunk, the recompute of a marked set claims keys and recomputes them, the recompute of an explicit list recomputes it: all three are the same statements over a different source of
// keys. A recompute is ONE db.batch (one transaction): a family is fully the old version or fully the new, whatever stops a visit. Rows are written only where a value changed.
//
// What the store lists follows the storefront's own rule (routes/portal.ts portalVisibleProductFilter): every active row in show mode, an active row above its out level in hide mode
// (the website's out level in website-wide mode when filled in, else the row's own). The store is built over the LISTED rows only: a hide-mode row that is sold out has no segment, so no
// reader can ever list its brand, category or name; a family with no segment has no row. The state of the store is the system_flags row catalog_cards_state.
export const CATALOG_CARDS_STATE_KEY = 'catalog_cards_state'
export const CATALOG_CARDS_OUT_LEVEL_KEY = 'catalog_cards_out_level'
export const CATALOG_CARDS_KERNEL = 1
const DATA_EPOCH_FLAG = 'data_epoch'
export const CATALOG_CARD_SETTING_KEYS = ['customer_portal_show_out_of_stock_products', 'customer_portal_stock_threshold_mode', 'customer_portal_out_of_stock_threshold'] as const

export interface CatalogCardMode { hide: boolean; outLevel: number | null }
export type CatalogCardStatus = 'building' | 'current' | 'quarantined'
export type CatalogCardPhase = 'clear' | 'names' | 'blank'
export interface CatalogCardCursor { phase: CatalogCardPhase; after: string | number | null }
export interface CatalogCardState {
  epoch: string
  kernel: number
  status: CatalogCardStatus
  at: string
  listed: 'active' | 'sellable'
  outLevel: number | null
  cursor?: CatalogCardCursor
  writes?: { day: string; n: number }
  oversize?: string[]
}
export type CatalogCardLimits = Pick<PlanLimits, 'd1QueriesPerInvocation' | 'catalogCardRecomputeFamiliesPerRun' | 'catalogCardFillFamiliesPerBatch' | 'catalogCardClearRowsPerBatch' | 'catalogCardFillWritesPerVisit' | 'catalogCardFillWritesPerDay' | 'catalogCardQueryReserve' | 'catalogCardClaimStaleSeconds'>
export interface CatalogCardStatement { sql: string; params: Record<string, unknown> }
export interface CatalogCardResult { results?: unknown[]; meta?: { changes?: number; rows_written?: number; rows_read?: number } }
export interface CatalogCardDb {
  prepare(sql: string): { all<T = Record<string, unknown>>(params?: Record<string, unknown>): Promise<T[]>; run(params?: Record<string, unknown>): Promise<{ changes: number }> }
  batch(statements: Array<{ sql: string; params?: Record<string, unknown> }>): Promise<CatalogCardResult[]>
}

const SWITCH_ON_VALUES = ['1', 'true', 'yes', 'on']
const lowerTrim = (value: unknown): string => String(value ?? '').trim().toLowerCase()

/** The storefront's two choices that decide what is listed, read from the settings map exactly as routes/portal.ts does (portalShowsOutOfStock, resolvePortalStockRule). Show mode ignores the out level, so it is not part of that mode. */
export function catalogCardModeFromSettings(settings: Record<string, unknown>): CatalogCardMode {
  const raw = settings.customer_portal_show_out_of_stock_products
  const show = raw === null || raw === undefined ? true : SWITCH_ON_VALUES.includes(lowerTrim(raw))
  let outLevel: number | null = null
  if (!show && String(settings.customer_portal_stock_threshold_mode || '') === 'global') {
    const text = String(settings.customer_portal_out_of_stock_threshold ?? '').trim()
    const value = Number(text)
    if (text !== '' && Number.isFinite(value) && value >= 0) outLevel = value
  }
  return { hide: !show, outLevel }
}

const listedOf = (mode: CatalogCardMode): 'active' | 'sellable' => (mode.hide ? 'sellable' : 'active')
const modeParams = (mode: CatalogCardMode): Record<string, unknown> => ({ hide: mode.hide ? 1 : 0, outLevel: mode.outLevel })

// A row of a segment reaches a rule's other brands or categories when its multi-value column (values joined by '||', the rule matcher's own format) is not just its primary value.
const MULTI = (multi: string, primary: string): string => `(COALESCE(p.${multi}, '') <> '' AND ('||' || lower(p.${multi}) || '||') <> ('||' || ${primary} || '||'))`

/**
 * The WITH clause that derives the live segments of the families named by `keySource` (a SELECT of one column, family_root_id): the rows of those families by the storefront's own
 * candidate seeks, grouped by segment, LISTED rows only (every active row in show mode, an active row above its out level in hide mode). Columns of cc_live: fk, bn, cn, nk,
 * family_name, price_max, rows_n, promo. Binds @hide and @outLevel.
 */
function liveWith(keySource: string): string {
  const bn = "lower(trim(COALESCE(p.brand, '')))"
  const cn = "lower(trim(COALESCE(p.category, '')))"
  return `WITH cc_keys AS MATERIALIZED (${keySource}),
    cc_cand AS MATERIALIZED (${pageCandidatesSql(true, 'cc_keys')}),
    cc_live AS MATERIALIZED (
      SELECT fk, bn, cn, nk, MIN(fname) AS family_name, MAX(price) AS price_max, COUNT(*) AS rows_n, MAX(promo) AS promo FROM (
        SELECT ${FAMILY_ROOT_KEY_SQL} AS fk, ${bn} AS bn, ${cn} AS cn, COALESCE(NULLIF(p.name_key, ''), CAST(p.id AS TEXT)) AS nk,
               lower(trim(COALESCE(parent.name, p.name))) AS fname, COALESCE(p.selling_price_usd, 0) AS price,
               CASE WHEN COALESCE(p.discount_enabled, 0) = 1 OR ${MULTI('brands', bn)} OR ${MULTI('categories', cn)} THEN 1 ELSE 0 END AS promo
        FROM cc_cand CROSS JOIN products p ON p.id = cc_cand.id LEFT JOIN products parent ON parent.id = p.parent_id
        WHERE p.is_active = 1 AND (@hide = 0 OR COALESCE(p.stock_quantity, 0) > COALESCE(@outLevel, COALESCE(p.out_of_stock_threshold, 0))))
      WHERE fk IN (SELECT family_root_id FROM cc_keys) GROUP BY fk, bn, cn, nk)`
}

const KEYS_ONLY = (keySource: string): string => `WITH cc_keys AS MATERIALIZED (${keySource})`
const KEY_LIST = 'SELECT family_root_id FROM cc_keys'
const BRAND_SORT = "CASE WHEN s.brand_norm = '' THEN '1' ELSE '0' END || s.brand_norm"
const CATEGORY_SORT = "CASE WHEN s.category_norm = '' THEN '1' ELSE '0' END || s.category_norm"

// A recompute applies only while the state row still says the data epoch, kernel, listed mode and out level the recompute read its mode under, and the store is current or filling.
// The gate sits in the key source, in the batch that writes: a recompute that read an older state has no keys, writes nothing and leaves its marks.
export interface CatalogCardRead { epoch: string; mode: CatalogCardMode }
export const catalogCardReadParams = (read: CatalogCardRead): Record<string, unknown> => ({ rEpoch: read.epoch, rListed: listedOf(read.mode), rOutLevel: read.mode.outLevel })
export const CATALOG_CARD_READ_GATE = `EXISTS (SELECT 1 FROM system_flags g WHERE g.key = '${CATALOG_CARDS_STATE_KEY}' AND json_extract(g.value, '$.epoch') = @rEpoch
  AND json_extract(g.value, '$.kernel') = ${CATALOG_CARDS_KERNEL} AND json_extract(g.value, '$.listed') = @rListed AND json_extract(g.value, '$.outLevel') IS @rOutLevel
  AND json_extract(g.value, '$.status') IN ('current', 'building'))`

/** Where the keys of a recompute come from: an explicit list (one JSON parameter) or the dirty marks a claim took; both behind the state gate. */
export const CATALOG_CARD_KEYS_FROM_JSON = `SELECT value AS family_root_id FROM json_each(@keys) WHERE ${CATALOG_CARD_READ_GATE}`
export const CATALOG_CARD_KEYS_FROM_CLAIM = `SELECT family_key AS family_root_id FROM catalog_card_dirty INDEXED BY idx_ccd_claim WHERE claim = @claim AND ${CATALOG_CARD_READ_GATE}`

/**
 * The statements that bring the store's rows of the families named by `keySource` to exactly what products says now: delete the segments that no longer exist, write the segments
 * whose value changed or are new (a count trigger follows every insert and delete), delete the families with no listed segment, write the families whose value changed or are new.
 * The caller puts them in ONE db.batch. `params` carry the key source's own parameters.
 */
export function catalogCardDeriveStatements(keySource: string, mode: CatalogCardMode, params: Record<string, unknown>): CatalogCardStatement[] {
  const bound = { ...modeParams(mode), ...params }
  const live = liveWith(keySource)
  const keys = KEYS_ONLY(keySource)
  return [
    { sql: `${live} DELETE FROM catalog_card_segments WHERE family_key IN (${KEY_LIST}) AND (family_key, brand_norm, category_norm, name_key) NOT IN (SELECT fk, bn, cn, nk FROM cc_live)`, params: bound },
    { sql: `${live} INSERT INTO catalog_card_segments (family_key, brand_norm, category_norm, name_key, initial, family_name, price_max, rows_n, promo)
      SELECT fk, bn, cn, nk, upper(substr(bn, 1, 1)), family_name, price_max, rows_n, promo FROM cc_live WHERE 1
      ON CONFLICT (family_key, brand_norm, category_norm, name_key) DO UPDATE SET family_name = excluded.family_name, price_max = excluded.price_max, rows_n = excluded.rows_n, promo = excluded.promo
      WHERE family_name IS NOT excluded.family_name OR price_max IS NOT excluded.price_max OR rows_n IS NOT excluded.rows_n OR promo IS NOT excluded.promo`, params: bound },
    { sql: `${keys} DELETE FROM catalog_card_families WHERE family_key IN (${KEY_LIST}) AND NOT EXISTS (
        SELECT 1 FROM catalog_card_segments s WHERE s.family_key = catalog_card_families.family_key)`, params: bound },
    { sql: `${keys} INSERT INTO catalog_card_families (family_key, family_name, brand_sort, category_sort, price_max, promo_candidate, segments)
      SELECT s.family_key, MIN(s.family_name), MIN(${BRAND_SORT}), MIN(${CATEGORY_SORT}), MAX(s.price_max), MAX(s.promo), COUNT(*)
      FROM cc_keys CROSS JOIN catalog_card_segments s ON s.family_key = cc_keys.family_root_id GROUP BY s.family_key
      ON CONFLICT (family_key) DO UPDATE SET family_name = excluded.family_name, brand_sort = excluded.brand_sort, category_sort = excluded.category_sort, price_max = excluded.price_max,
        promo_candidate = excluded.promo_candidate, segments = excluded.segments
      WHERE family_name IS NOT excluded.family_name OR brand_sort IS NOT excluded.brand_sort OR category_sort IS NOT excluded.category_sort OR price_max IS NOT excluded.price_max
        OR promo_candidate IS NOT excluded.promo_candidate OR segments IS NOT excluded.segments`, params: bound },
  ]
}

// The compare-and-set of a fill step: it applies only while the state row is still the building state this visit last saw (same data epoch, same mode, same cursor). A visit that
// read the cursor before another visit moved it finds the gate shut: its key source is empty, its deletes match nothing, its state update changes no row, and it stops. Because the
// gate sits in the very batch that writes, no stale visit can write a family the current state did not ask for, move the cursor back, or mark the store current.
const gateCondition = (value: string): string => `json_extract(${value}, '$.status') = 'building' AND json_extract(${value}, '$.epoch') = @gEpoch AND json_extract(${value}, '$.listed') = @gListed
  AND json_extract(${value}, '$.outLevel') IS @gOutLevel AND json_extract(${value}, '$.cursor.phase') IS @gPhase AND json_extract(${value}, '$.cursor.after') IS @gAfter`
const GATE_EXISTS = `EXISTS (SELECT 1 FROM system_flags g WHERE g.key = '${CATALOG_CARDS_STATE_KEY}' AND ${gateCondition('g.value')})`
const CATALOG_CARD_KEYS_FROM_GATED_JSON = `SELECT value AS family_root_id FROM json_each(@keys) WHERE ${GATE_EXISTS}`
interface FillGate { epoch: string; mode: CatalogCardMode; cursor: CatalogCardCursor }
const gateParams = (gate: FillGate): Record<string, unknown> => ({ gEpoch: gate.epoch, gListed: listedOf(gate.mode), gOutLevel: gate.mode.outLevel, gPhase: gate.cursor.phase, gAfter: gate.cursor.after })

const stateJson = (state: CatalogCardState): string => JSON.stringify(state)
const UPSERT_STATE_SQL = `INSERT INTO system_flags (key, value, updated_at) VALUES ('${CATALOG_CARDS_STATE_KEY}', @state, @now)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
// The start of a fill replaces the state only if it still holds the text this visit read (a first fill: no row).
const startStatement = (state: CatalogCardState, previous: string | null, nowIso: string): CatalogCardStatement => ({ sql: `${UPSERT_STATE_SQL} WHERE system_flags.value IS @previous`, params: { state: stateJson(state), previous, now: nowIso } })
const casStatement = (state: CatalogCardState, gate: FillGate, nowIso: string): CatalogCardStatement => ({
  sql: `UPDATE system_flags SET value = @state, updated_at = @now WHERE key = '${CATALOG_CARDS_STATE_KEY}' AND ${gateCondition('value')}`, params: { state: stateJson(state), now: nowIso, ...gateParams(gate) },
})
// The day tally of a clear batch (a fill chunk carries its tally in its own state write): gated like the deletes, so a visit that lost the gate changes nothing.
const tallyStatement = (day: string, n: number, gate: FillGate): CatalogCardStatement => ({
  sql: `UPDATE system_flags SET value = json_set(value, '$.writes', json_object('day', @tDay, 'n', @tN)) WHERE key = '${CATALOG_CARDS_STATE_KEY}' AND ${gateCondition('value')}`,
  params: { tDay: day, tN: n, ...gateParams(gate) },
})
// The out level the store was built for, mirrored for the later mark trigger: written only when the state row is the one this visit just wrote.
const OWN_STATE = `EXISTS (SELECT 1 FROM system_flags g WHERE g.key = '${CATALOG_CARDS_STATE_KEY}' AND g.value = @state)`
const outLevelStatement = (mode: CatalogCardMode, state: CatalogCardState, nowIso: string): CatalogCardStatement => (mode.outLevel === null
  ? { sql: `DELETE FROM system_flags WHERE key = '${CATALOG_CARDS_OUT_LEVEL_KEY}' AND ${OWN_STATE}`, params: { state: stateJson(state) } }
  : { sql: `INSERT INTO system_flags (key, value, updated_at) SELECT '${CATALOG_CARDS_OUT_LEVEL_KEY}', @level, @now WHERE ${OWN_STATE}
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, params: { level: String(mode.outLevel), now: nowIso, state: stateJson(state) } })

const writtenOf = (results: readonly CatalogCardResult[]): number => results.reduce((sum, r) => sum + Number(r.meta?.rows_written ?? r.meta?.changes ?? 0), 0)
const readOf = (results: readonly CatalogCardResult[]): number => results.reduce((sum, r) => sum + Number(r.meta?.rows_read ?? 0), 0)
const changesOf = (result: CatalogCardResult | undefined): number => Number(result?.meta?.changes ?? 0)

const READ_GATE_PROBE: CatalogCardStatement = { sql: `SELECT ${CATALOG_CARD_READ_GATE} AS ok`, params: {} }
const gateOpen = (result: CatalogCardResult | undefined): boolean => Number((result?.results as Array<{ ok: number }> | undefined)?.[0]?.ok ?? 0) === 1

/** `refused`: the state row no longer said the state the recompute read, so it wrote nothing and left its marks. */
export interface CatalogCardRecompute { families: number; written: number; read: number; rest: string[]; refused: boolean }

/**
 * Recompute an explicit list of family keys (at most catalogCardRecomputeFamiliesPerRun in one batch) under the state `read` (the data epoch and the mode the caller read); `rest` is what
 * did not fit. `extra` builds statements that run in the same batch UNDER THE SAME GATE: each is given the gate's SQL text (CATALOG_CARD_READ_GATE) and must put it in its WHERE, so a refused
 * recompute changes nothing at all (an extra without the gate is refused before anything runs). One D1 call.
 */
export async function recomputeCatalogCardKeys(db: CatalogCardDb, keys: readonly string[], read: CatalogCardRead, limits: CatalogCardLimits, extra: Array<(gate: string) => CatalogCardStatement> = []): Promise<CatalogCardRecompute> {
  const take = [...new Set(keys)].slice(0, limits.catalogCardRecomputeFamiliesPerRun)
  const rest = [...new Set(keys)].slice(limits.catalogCardRecomputeFamiliesPerRun)
  if (!take.length) return { families: 0, written: 0, read: 0, rest, refused: false }
  const gated = extra.map((build) => {
    const statement = build(CATALOG_CARD_READ_GATE)
    if (!statement.sql.includes(CATALOG_CARD_READ_GATE)) throw new Error('an extra statement of a recompute must carry the read gate it is given')
    return { sql: statement.sql, params: { ...catalogCardReadParams(read), ...statement.params } }
  })
  const statements = catalogCardDeriveStatements(CATALOG_CARD_KEYS_FROM_JSON, read.mode, { keys: JSON.stringify(take), ...catalogCardReadParams(read) })
  const results = await db.batch([...statements, ...gated, { ...READ_GATE_PROBE, params: catalogCardReadParams(read) }])
  const refused = !gateOpen(results[results.length - 1])
  return { families: refused ? 0 : take.length, written: writtenOf(results), read: readOf(results), rest, refused }
}

export interface CatalogCardClaimed { claimed: number; written: number; read: number; calls: number; refused: boolean }

/**
 * Claim up to catalogCardRecomputeFamiliesPerRun marked families, then recompute them under the state `read` and delete their marks in one batch (a refused recompute deletes none: the
 * claims are opened again after catalogCardClaimStaleSeconds). Claims older than catalogCardClaimStaleSeconds are opened
 * again first (a visit that died between its claim and its commit). A mark made during the claim re-opens its row (claim 0) and stays. Two D1 calls, one when nothing is marked.
 */
export async function recomputeCatalogCardMarks(db: CatalogCardDb, read: CatalogCardRead, limits: CatalogCardLimits, nowMs: number): Promise<CatalogCardClaimed> {
  const claim = nowMs
  const taken = await db.batch([
    { sql: 'UPDATE catalog_card_dirty SET claim = 0 WHERE claim > 0 AND claim < @staleBefore', params: { staleBefore: nowMs - limits.catalogCardClaimStaleSeconds * 1000 } },
    { sql: `UPDATE catalog_card_dirty SET claim = @claim WHERE id IN (SELECT id FROM catalog_card_dirty WHERE claim = 0 ORDER BY family_key LIMIT @limit)`, params: { claim, limit: limits.catalogCardRecomputeFamiliesPerRun } },
  ])
  const claimed = changesOf(taken[1])
  if (claimed < 1) return { claimed: 0, written: 0, read: 0, calls: 1, refused: false }
  const params = { claim, ...catalogCardReadParams(read) }
  const results = await db.batch([
    ...catalogCardDeriveStatements(CATALOG_CARD_KEYS_FROM_CLAIM, read.mode, params),
    { sql: `DELETE FROM catalog_card_dirty INDEXED BY idx_ccd_claim WHERE claim = @claim AND ${CATALOG_CARD_READ_GATE}`, params },
    { ...READ_GATE_PROBE, params: catalogCardReadParams(read) },
  ])
  return { claimed, written: writtenOf(results), read: readOf(results), calls: 2, refused: !gateOpen(results[results.length - 1]) }
}

const FLAGS_SQL = `SELECT key, value FROM system_flags WHERE key IN ('${CATALOG_CARDS_STATE_KEY}', '${DATA_EPOCH_FLAG}')`
const SETTINGS_SQL = `SELECT key, value FROM settings WHERE key IN (${CATALOG_CARD_SETTING_KEYS.map((key) => `'${key}'`).join(', ')})`
// The next family keys in order with `n`: the rows that can become segments of the key (the rows of the name key and their children: the two index seeks of pageCandidatesSql).
// A safe over-estimate: inactive rows and rows of another family are counted, and identical rows share one segment.
export const NAME_KEYS_SQL = `SELECT g.k AS k, g.own + (SELECT COUNT(*) FROM products r CROSS JOIN products c INDEXED BY idx_products_parent_pg ON c.parent_id = r.id WHERE r.name_key = g.k) AS n
  FROM (SELECT name_key AS k, COUNT(*) AS own FROM products WHERE name_key > @after AND name_key <> '' GROUP BY name_key ORDER BY name_key LIMIT @n) g ORDER BY g.k`
export const BLANK_IDS_SQL = `SELECT p.id AS k, 1 + (SELECT COUNT(*) FROM products c INDEXED BY idx_products_parent_pg WHERE c.parent_id = p.id) AS n
  FROM products p WHERE (p.name_key IS NULL OR p.name_key = '') AND p.id > @after ORDER BY p.id LIMIT @n`
const STORE_LEFT_SQL = 'SELECT (SELECT COUNT(*) FROM (SELECT 1 FROM catalog_card_segments LIMIT 1)) + (SELECT COUNT(*) FROM (SELECT 1 FROM catalog_card_families LIMIT 1)) AS n'

export function parseCatalogCardState(text: unknown): CatalogCardState | null {
  try {
    const value = JSON.parse(String(text)) as Partial<CatalogCardState> | null
    if (!value || typeof value !== 'object' || typeof value.epoch !== 'string' || typeof value.kernel !== 'number') return null
    if (value.status !== 'building' && value.status !== 'current' && value.status !== 'quarantined') return null
    if (value.listed !== 'active' && value.listed !== 'sellable') return null
    return value as CatalogCardState
  } catch {
    return null
  }
}

/** The store (built or being built) is for today's data epoch, this kernel and the mode and out level the storefront runs now: a store built for the other mode is not. */
export function catalogCardStateMatches(state: CatalogCardState | null, epoch: string, mode: CatalogCardMode): state is CatalogCardState {
  return state !== null && state.epoch === epoch && state.kernel === CATALOG_CARDS_KERNEL && state.listed === listedOf(mode) && state.outLevel === mode.outLevel
}

/** Read rule 2 and 4 of the design: a reader may use the store only when this is true. */
export function catalogCardStateIsCurrent(state: CatalogCardState | null, epoch: string, mode: CatalogCardMode): boolean {
  return catalogCardStateMatches(state, epoch, mode) && state.status === 'current'
}

/**
 * THE HARD BOUNDS of a fill: constants of the two caps, never data. Before every batch the fill adds the LARGEST write that batch can make to what the visit and the day have written,
 * and stops if that would pass the cap; so with V = catalogCardFillWritesPerVisit and D = catalogCardFillWritesPerDay (billed rows, indexes and trigger rows included):
 *   a visit writes at most V + CATALOG_CARD_VISIT_STATE_WRITES   (the start batch and the closing save write the state row outside the tally)
 *   a UTC day writes at most D + V + CATALOG_CARD_VISIT_STATE_WRITES x (the visits of that day)   (= catalogCardFillBounds(limits).day(visits); the V is one visit that began before midnight
 *     and goes on writing after it: its batches are counted in the day it began)
 * The tally is the one number per UTC day in the state row, written INSIDE the batch it counts as that batch's planned maximum (a crash after a batch cannot lose it; the tally can only be
 * too high, never too low, and the next batch or the closing save puts it back to what was really written). A visit whose clock reads before the stored day keeps the stored (later) day
 * and its tally. A batch is either
 *   a clear batch: clearRows rows of each table, at most CATALOG_CARD_CLEAR_PAIR_WRITES_MAX per pair (a segment delete 8: row, unique index, 3 indexes, rail update and delete; a family
 *   delete 12: row, unique index, 4 indexes, 2 group updates, 2 group deletes of 2 rows) + the tally update CATALOG_CARD_BATCH_STATE_WRITES, clearRows = catalogCardClearRows(limits), a
 *   quarter of the smaller cap at most; or
 *   a fill chunk: its families x CATALOG_CARD_FAMILY_WRITES_MAX (row, unique index, 4 indexes, 2 group upserts of 2) + the rows that can become its segments x
 *   CATALOG_CARD_SEGMENT_WRITES_MAX (row, unique index, 3 indexes, a rail upsert of 2) + CATALOG_CARD_BATCH_STATE_WRITES. The chunk is cut by those rows (a safe over-estimate: the rows
 *   of the name keys and their children), a quarter of the smaller cap at most. One family that alone needs more than the smaller cap is never written: it is listed in the state
 *   (`oversize`) and the fill ends `quarantined`, never `current`.
 */
export const CATALOG_CARD_FAMILY_WRITES_MAX = 10
export const CATALOG_CARD_SEGMENT_WRITES_MAX = 7
export const CATALOG_CARD_CLEAR_PAIR_WRITES_MAX = 20
export const CATALOG_CARD_BATCH_STATE_WRITES = 4
export const CATALOG_CARD_VISIT_STATE_WRITES = 12
export const CATALOG_CARD_CHUNK_SHARE = 4
export const CATALOG_CARD_OVERSIZE_LISTED = 20

const smallerCap = (limits: Pick<CatalogCardLimits, 'catalogCardFillWritesPerVisit' | 'catalogCardFillWritesPerDay'>): number => Math.min(limits.catalogCardFillWritesPerVisit, limits.catalogCardFillWritesPerDay)

/** Rows of each table one clear batch deletes: the plan's size, cut so that a clear batch is at most a quarter of the smaller cap. */
export function catalogCardClearRows(limits: Pick<CatalogCardLimits, 'catalogCardClearRowsPerBatch' | 'catalogCardFillWritesPerVisit' | 'catalogCardFillWritesPerDay'>): number {
  return Math.max(1, Math.min(limits.catalogCardClearRowsPerBatch, Math.floor(smallerCap(limits) / CATALOG_CARD_CHUNK_SHARE / CATALOG_CARD_CLEAR_PAIR_WRITES_MAX)))
}

/** The largest write of a clear batch of `rows` rows of each table, with its tally update. */
export const catalogCardClearWritesMax = (rows: number): number => rows * CATALOG_CARD_CLEAR_PAIR_WRITES_MAX + CATALOG_CARD_BATCH_STATE_WRITES

/** The largest write of a fill chunk of `families` families whose rows that can become segments number `candidateRows`. */
export const catalogCardChunkWritesMax = (families: number, candidateRows: number): number => CATALOG_CARD_FAMILY_WRITES_MAX * families + CATALOG_CARD_SEGMENT_WRITES_MAX * candidateRows + CATALOG_CARD_BATCH_STATE_WRITES

export function catalogCardFillBounds(limits: Pick<CatalogCardLimits, 'catalogCardClearRowsPerBatch' | 'catalogCardFillWritesPerVisit' | 'catalogCardFillWritesPerDay'>): { chunkBudget: number; clearBatch: number; visit: number; day: (visitsThatDay: number) => number } {
  return {
    chunkBudget: Math.floor(smallerCap(limits) / CATALOG_CARD_CHUNK_SHARE),
    clearBatch: catalogCardClearWritesMax(catalogCardClearRows(limits)),
    visit: limits.catalogCardFillWritesPerVisit + CATALOG_CARD_VISIT_STATE_WRITES,
    day: (visitsThatDay) => limits.catalogCardFillWritesPerDay + limits.catalogCardFillWritesPerVisit + CATALOG_CARD_VISIT_STATE_WRITES * visitsThatDay,
  }
}

export interface CatalogCardFillVisit {
  status: CatalogCardStatus | 'no_epoch'
  families: number
  written: number
  read: number
  calls: number
  chunks: number
  stopped?: 'calls' | 'visit_writes' | 'day_writes' | 'superseded'
  oversize?: string[]
}

/**
 * One visit of the first fill (and of every refill: an epoch, mode or out-level change, or `restart`). It clears the old rows (catalogCardClearRows(limits) rows of each table at a
 * time, none on a first fill), then walks the family keys in chunks of at most catalogCardFillFamiliesPerBatch families and at most a quarter of the smaller write cap (see the hard
 * bounds above): the non-blank name keys in order, then the blank-named rows by id (their family key is 'id:' + id).
 * A chunk is ONE batch that recomputes its families and moves the cursor in the state row, behind the compare-and-set above: a visit that stops anywhere leaves every family fully old
 * or fully new and the next visit continues; two visits at once never apply a chunk twice, lose one or move the cursor back (the slower one ends `superseded`). A visit stops BEFORE a
 * batch whose largest write would pass what is left of catalogCardFillWritesPerVisit or of the day's catalogCardFillWritesPerDay, and when the D1 calls reach d1QueriesPerInvocation
 * less catalogCardQueryReserve.
 * The state becomes `current` in the batch of the last chunk, `quarantined` when a family was too large to write. Readers use the store only when it is current.
 * `afterRead` is a test hook that runs once between the visit's first read and its first write.
 */
export async function runCatalogCardFill(db: CatalogCardDb, limits: CatalogCardLimits, nowMs: number, options: { restart?: boolean; afterRead?: () => Promise<void> } = {}): Promise<CatalogCardFillVisit> {
  const nowIso = new Date(nowMs).toISOString()
  const today = nowIso.slice(0, 10)
  const out: CatalogCardFillVisit = { status: 'building', families: 0, written: 0, read: 0, calls: 0, chunks: 0 }
  const callLimit = limits.d1QueriesPerInvocation - limits.catalogCardQueryReserve
  const [flagResult, settingResult] = await db.batch([{ sql: FLAGS_SQL }, { sql: SETTINGS_SQL }])
  out.calls += 1
  const flags = new Map((flagResult.results as Array<{ key: string; value: string }>).map((row) => [row.key, row.value]))
  const epoch = flags.get(DATA_EPOCH_FLAG)
  if (!epoch) return { ...out, status: 'no_epoch' }
  const mode = catalogCardModeFromSettings(Object.fromEntries((settingResult.results as Array<{ key: string; value: string }>).map((row) => [row.key, row.value])))
  const previous = flags.get(CATALOG_CARDS_STATE_KEY) ?? null
  const state = parseCatalogCardState(previous)
  const same = catalogCardStateMatches(state, epoch, mode)
  if (same && !options.restart && state.status !== 'building') return { ...out, status: state.status }
  if (options.afterRead) await options.afterRead()

  const base = { epoch, kernel: CATALOG_CARDS_KERNEL, listed: listedOf(mode), outLevel: mode.outLevel } as const
  let stored: CatalogCardCursor = { phase: 'clear', after: null }
  const tallyDay = state?.writes?.day && state.writes.day > today ? state.writes.day : today
  const dayWrites = state?.writes?.day === tallyDay ? state.writes.n : 0
  if (same && !options.restart && state.cursor) stored = state.cursor
  let cursor = stored
  if (!(same && !options.restart && state.cursor)) {
    const begun: CatalogCardState = { ...base, status: 'building', at: nowIso, cursor: stored, writes: { day: tallyDay, n: dayWrites } }
    const start = await db.batch([startStatement(begun, previous, nowIso), outLevelStatement(mode, begun, nowIso), { sql: STORE_LEFT_SQL }])
    out.calls += 1
    if (changesOf(start[0]) < 1) return { ...out, stopped: 'superseded' }
    if (Number((start[2].results as Array<{ n: number }>)[0]?.n ?? 0) === 0) cursor = { phase: 'names', after: '' }
  }

  let visitWrites = 0
  const oversize = same && !options.restart && state.cursor ? [...(state.oversize ?? [])] : []
  const gateOf = (): FillGate => ({ epoch, mode, cursor: stored })
  const stateOf = (status: CatalogCardStatus, position: CatalogCardCursor, planned = 0): CatalogCardState => ({ ...base, status, at: nowIso, ...(status === 'building' ? { cursor: position } : {}), writes: { day: tallyDay, n: dayWrites + visitWrites + planned }, ...(oversize.length ? { oversize } : {}) })
  const fits = (largest: number): 'visit_writes' | 'day_writes' | null => {
    if (visitWrites + largest > limits.catalogCardFillWritesPerVisit) return 'visit_writes'
    return dayWrites + visitWrites + largest > limits.catalogCardFillWritesPerDay ? 'day_writes' : null
  }
  const cap = smallerCap(limits)
  const bounds = catalogCardFillBounds(limits)
  for (;;) {
    if (out.calls + 2 > callLimit) { out.stopped = 'calls'; break }
    if (cursor.phase === 'clear') {
      const n = catalogCardClearRows(limits)
      const planned = catalogCardClearWritesMax(n)
      const blocked = fits(planned)
      if (blocked) { out.stopped = blocked; break }
      const gate = gateParams(gateOf())
      const cleared = await db.batch([
        { sql: `DELETE FROM catalog_card_segments WHERE id IN (SELECT id FROM catalog_card_segments ORDER BY id LIMIT @n) AND ${GATE_EXISTS}`, params: { n, ...gate } },
        { sql: `DELETE FROM catalog_card_families WHERE id IN (SELECT id FROM catalog_card_families ORDER BY id LIMIT @n) AND ${GATE_EXISTS}`, params: { n, ...gate } },
        tallyStatement(tallyDay, dayWrites + visitWrites + planned, gateOf()),
        { sql: STORE_LEFT_SQL },
      ])
      out.calls += 1
      out.chunks += 1
      const left = Number((cleared[3].results as Array<{ n: number }>)[0]?.n ?? 0)
      const removed = changesOf(cleared[0]) + changesOf(cleared[1])
      visitWrites += writtenOf(cleared)
      out.written += writtenOf(cleared)
      out.read += readOf(cleared)
      if (left > 0 && removed === 0) { out.stopped = 'superseded'; return out }
      if (left === 0) cursor = { phase: 'names', after: '' }
      continue
    }
    const size = limits.catalogCardFillFamiliesPerBatch
    const names = cursor.phase === 'names'
    const fetched = await db.prepare(names ? NAME_KEYS_SQL : BLANK_IDS_SQL).all<{ k: string | number; n: number }>({ after: cursor.after, n: size })
    out.calls += 1
    let taken = 0
    let rows = 0
    while (taken < fetched.length) {
      const add = Number(fetched[taken].n)
      if (taken > 0 && catalogCardChunkWritesMax(taken + 1, rows + add) > bounds.chunkBudget) break
      taken += 1
      rows += add
    }
    const picked = fetched.slice(0, taken).map((row) => row.k)
    const tooLarge = taken === 1 && catalogCardChunkWritesMax(1, rows) > cap
    const last = picked.length ? picked[picked.length - 1] : cursor.after
    const exhausted = taken === fetched.length && fetched.length < size
    const next: CatalogCardCursor = exhausted && names ? { phase: 'blank', after: 0 } : { phase: cursor.phase, after: last }
    const finished = exhausted && !names
    const keys = tooLarge ? [] : names ? picked.map(String) : picked.map((id) => `id:${id}`)
    const planned = keys.length ? catalogCardChunkWritesMax(keys.length, rows) : CATALOG_CARD_BATCH_STATE_WRITES
    const blocked = fits(planned)
    if (blocked) { out.stopped = blocked; break }
    if (tooLarge && oversize.length < CATALOG_CARD_OVERSIZE_LISTED) oversize.push(names ? String(picked[0]) : `id:${picked[0]}`)
    const finalStatus: CatalogCardStatus = oversize.length || tooLarge ? 'quarantined' : 'current'
    const gate = gateOf()
    const statements = keys.length ? catalogCardDeriveStatements(CATALOG_CARD_KEYS_FROM_GATED_JSON, mode, { keys: JSON.stringify(keys), ...gateParams(gate) }) : []
    const results = await db.batch([...statements, casStatement(stateOf(finished ? finalStatus : 'building', next, planned), gate, nowIso)])
    out.calls += 1
    out.chunks += 1
    const wrote = writtenOf(results)
    visitWrites += wrote
    out.written += wrote
    out.read += readOf(results)
    if (changesOf(results[results.length - 1]) < 1) { out.stopped = 'superseded'; return out }
    out.families += keys.length
    stored = next
    cursor = next
    if (finished) { out.status = finalStatus; if (oversize.length) out.oversize = oversize; return out }
  }
  if (oversize.length) out.oversize = oversize
  const saved = await db.batch([casStatement(stateOf('building', cursor), gateOf(), nowIso)])
  out.calls += 1
  if (changesOf(saved[0]) < 1) out.stopped = 'superseded'
  return out
}
