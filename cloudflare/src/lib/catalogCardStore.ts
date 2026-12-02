import { FAMILY_ROOT_KEY_SQL, pageCandidatesSql } from './familyPagination'
import type { PlanLimits } from './planTier'

// The public catalogue ranking store (migration 0334): one row per name group ("family"), one per family x brand x category x rail key x listed flag ("segment"), and the count
// tables the triggers of the migration keep. It holds only what decides which families are on a page and in what order, and it is DERIVED: every row is a function of
// products and of the storefront's stock rule, written only here, never by a request. No reader uses it yet (slice C1).
//
// ONE derivation: catalogCardDeriveStatements(keySource) is the only place that turns products rows into segments and families. The first fill walks the family keys in chunks and recomputes
// each chunk, the recompute of a marked set claims keys and recomputes them, the recompute of an explicit list recomputes it: all three are the same statements over a different source of
// keys. A recompute is ONE db.batch (one transaction): a family is fully the old version or fully the new, whatever stops a visit. Rows are written only where a value changed.
//
// What the store lists follows the storefront's own rule (routes/portal.ts portalVisibleProductFilter): every active row in show mode, an active row above its out level in hide mode
// (the website's out level in website-wide mode when filled in, else the row's own). A hide-mode row that is sold out keeps its segment with sellable = 0 and counts in no aggregate;
// a family with no listed segment has no row. The state of the store is the system_flags row catalog_cards_state.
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

/** The storefront's two choices that decide what is listed, read from the settings map exactly as routes/portal.ts does (portalShowsOutOfStock, resolvePortalStockRule). */
export function catalogCardModeFromSettings(settings: Record<string, unknown>): CatalogCardMode {
  const raw = settings.customer_portal_show_out_of_stock_products
  const show = raw === null || raw === undefined ? true : SWITCH_ON_VALUES.includes(lowerTrim(raw))
  let outLevel: number | null = null
  if (String(settings.customer_portal_stock_threshold_mode || '') === 'global') {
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
 * candidate seeks, grouped by segment. Columns of cc_live: fk, bn, cn, nk, sell, family_name, price_max, rows_n, promo. Binds @hide and @outLevel.
 */
function liveWith(keySource: string): string {
  const bn = "lower(trim(COALESCE(p.brand, '')))"
  const cn = "lower(trim(COALESCE(p.category, '')))"
  return `WITH cc_keys AS MATERIALIZED (${keySource}),
    cc_cand AS MATERIALIZED (${pageCandidatesSql(true, 'cc_keys')}),
    cc_live AS MATERIALIZED (
      SELECT fk, bn, cn, nk, sell, MIN(fname) AS family_name, MAX(price) AS price_max, COUNT(*) AS rows_n, MAX(promo) AS promo FROM (
        SELECT ${FAMILY_ROOT_KEY_SQL} AS fk, ${bn} AS bn, ${cn} AS cn, COALESCE(NULLIF(p.name_key, ''), CAST(p.id AS TEXT)) AS nk,
               CASE WHEN @hide = 0 OR COALESCE(p.stock_quantity, 0) > COALESCE(@outLevel, COALESCE(p.out_of_stock_threshold, 0)) THEN 1 ELSE 0 END AS sell,
               lower(trim(COALESCE(parent.name, p.name))) AS fname, COALESCE(p.selling_price_usd, 0) AS price,
               CASE WHEN COALESCE(p.discount_enabled, 0) = 1 OR ${MULTI('brands', bn)} OR ${MULTI('categories', cn)} THEN 1 ELSE 0 END AS promo
        FROM cc_cand CROSS JOIN products p ON p.id = cc_cand.id LEFT JOIN products parent ON parent.id = p.parent_id
        WHERE p.is_active = 1)
      WHERE fk IN (SELECT family_root_id FROM cc_keys) GROUP BY fk, bn, cn, nk, sell)`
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
    { sql: `${live} DELETE FROM catalog_card_segments WHERE family_key IN (${KEY_LIST}) AND (family_key, brand_norm, category_norm, name_key, sellable) NOT IN (SELECT fk, bn, cn, nk, sell FROM cc_live)`, params: bound },
    { sql: `${live} INSERT INTO catalog_card_segments (family_key, brand_norm, category_norm, name_key, sellable, initial, family_name, price_max, rows_n, promo)
      SELECT fk, bn, cn, nk, sell, upper(substr(bn, 1, 1)), family_name, price_max, rows_n, promo FROM cc_live WHERE 1
      ON CONFLICT (family_key, brand_norm, category_norm, name_key, sellable) DO UPDATE SET family_name = excluded.family_name, price_max = excluded.price_max, rows_n = excluded.rows_n, promo = excluded.promo
      WHERE family_name IS NOT excluded.family_name OR price_max IS NOT excluded.price_max OR rows_n IS NOT excluded.rows_n OR promo IS NOT excluded.promo`, params: bound },
    { sql: `${keys} DELETE FROM catalog_card_families WHERE family_key IN (${KEY_LIST}) AND NOT EXISTS (
        SELECT 1 FROM catalog_card_segments s WHERE s.family_key = catalog_card_families.family_key AND s.sellable = 1)`, params: bound },
    { sql: `${keys} INSERT INTO catalog_card_families (family_key, family_name, brand_sort, category_sort, price_max, promo_candidate, segments)
      SELECT s.family_key, MIN(s.family_name), MIN(${BRAND_SORT}), MIN(${CATEGORY_SORT}), MAX(s.price_max), MAX(s.promo), COUNT(*)
      FROM cc_keys CROSS JOIN catalog_card_segments s ON s.family_key = cc_keys.family_root_id WHERE s.sellable = 1 GROUP BY s.family_key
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
 * did not fit. `extra` statements run in the same batch, ungated. One D1 call.
 */
export async function recomputeCatalogCardKeys(db: CatalogCardDb, keys: readonly string[], read: CatalogCardRead, limits: CatalogCardLimits, extra: CatalogCardStatement[] = []): Promise<CatalogCardRecompute> {
  const take = [...new Set(keys)].slice(0, limits.catalogCardRecomputeFamiliesPerRun)
  const rest = [...new Set(keys)].slice(limits.catalogCardRecomputeFamiliesPerRun)
  if (!take.length) return { families: 0, written: 0, read: 0, rest, refused: false }
  const statements = catalogCardDeriveStatements(CATALOG_CARD_KEYS_FROM_JSON, read.mode, { keys: JSON.stringify(take), ...catalogCardReadParams(read) })
  const results = await db.batch([...statements, ...extra, { ...READ_GATE_PROBE, params: catalogCardReadParams(read) }])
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
const NAME_KEYS_SQL = "SELECT name_key AS k FROM products WHERE name_key > @after AND name_key <> '' GROUP BY name_key ORDER BY name_key LIMIT @n"
const BLANK_IDS_SQL = "SELECT id AS k FROM products WHERE (name_key IS NULL OR name_key = '') AND id > @after ORDER BY id LIMIT @n"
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
 * THE HARD BOUND of a fill. The caps catalogCardFillWritesPerVisit and catalogCardFillWritesPerDay are checked BEFORE each chunk, so a visit or a day can pass its cap by the
 * last chunk it started: no visit writes more than cap + one chunk, and no day more than cap + one chunk + the state rows of its visits (those are not in the tally). Any figure the
 * owner is told must be this bound, never the bare cap.
 * One chunk is a clear batch (2 x catalogCardClearRowsPerBatch rows deleted) or a fill chunk (catalogCardFillFamiliesPerBatch families and their segments). A derived row costs at
 * most CATALOG_CARD_ROW_WRITES_MAX billed rows: a family is its row, its unique index, 4 indexes and 2 group-count upserts of 2 rows each (10); a segment is its row, its unique
 * index, 3 indexes and a rail upsert of 2 rows (7). A batch adds at most CATALOG_CARD_BATCH_STATE_WRITES for the state row.
 * The rows of a fill chunk are its families plus its segments, and a segment is at least one product, so the largest chunk is NOT bounded by a constant: it grows with the products of
 * the families a chunk holds (a family with very many products). The bound below takes that number from the data (`rowsInLargestFillChunk`); the durable form is to cut chunks by
 * product count, not by family count (proposed to the lead, not built).
 */
export const CATALOG_CARD_ROW_WRITES_MAX = 10
export const CATALOG_CARD_BATCH_STATE_WRITES = 4
export const CATALOG_CARD_VISIT_STATE_WRITES = 12

export function catalogCardChunkWritesMax(limits: Pick<CatalogCardLimits, 'catalogCardClearRowsPerBatch'>, rowsInLargestFillChunk: number): number {
  return CATALOG_CARD_ROW_WRITES_MAX * Math.max(rowsInLargestFillChunk, 2 * limits.catalogCardClearRowsPerBatch) + CATALOG_CARD_BATCH_STATE_WRITES
}

export function catalogCardFillHardBounds(limits: Pick<CatalogCardLimits, 'catalogCardClearRowsPerBatch' | 'catalogCardFillWritesPerVisit' | 'catalogCardFillWritesPerDay'>, rowsInLargestFillChunk: number): { chunk: number; visit: number; day: (visitsThatDay: number) => number } {
  const chunk = catalogCardChunkWritesMax(limits, rowsInLargestFillChunk)
  return { chunk, visit: limits.catalogCardFillWritesPerVisit + chunk + CATALOG_CARD_VISIT_STATE_WRITES, day: (visitsThatDay) => limits.catalogCardFillWritesPerDay + chunk + CATALOG_CARD_VISIT_STATE_WRITES * visitsThatDay }
}

export interface CatalogCardFillVisit {
  status: CatalogCardStatus | 'no_epoch'
  families: number
  written: number
  read: number
  calls: number
  chunks: number
  stopped?: 'calls' | 'visit_writes' | 'day_writes' | 'superseded'
}

/**
 * One visit of the first fill (and of every refill: an epoch, mode or out-level change, or `restart`). It clears the old rows (catalogCardClearRowsPerBatch at a time, none on a first
 * fill), then walks the family keys in chunks of catalogCardFillFamiliesPerBatch: the non-blank name keys in order, then the blank-named rows by id (their family key is 'id:' + id).
 * A chunk is ONE batch that recomputes its families and moves the cursor in the state row, behind the compare-and-set above: a visit that stops anywhere leaves every family fully old
 * or fully new and the next visit continues; two visits at once never apply a chunk twice, lose one or move the cursor back (the slower one ends `superseded`). A visit stops at its
 * budgets (catalogCardFillWritesPerVisit, the day's catalogCardFillWritesPerDay, the D1 calls under d1QueriesPerInvocation less catalogCardQueryReserve).
 * The state becomes `current` in the batch of the last chunk. Readers use the store only when it is current.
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
  const dayWrites = state?.writes?.day === today ? state.writes.n : 0
  if (same && !options.restart && state.cursor) stored = state.cursor
  let cursor = stored
  if (!(same && !options.restart && state.cursor)) {
    const begun: CatalogCardState = { ...base, status: 'building', at: nowIso, cursor: stored, writes: { day: today, n: dayWrites } }
    const start = await db.batch([startStatement(begun, previous, nowIso), outLevelStatement(mode, begun, nowIso), { sql: STORE_LEFT_SQL }])
    out.calls += 1
    if (changesOf(start[0]) < 1) return { ...out, stopped: 'superseded' }
    if (Number((start[2].results as Array<{ n: number }>)[0]?.n ?? 0) === 0) cursor = { phase: 'names', after: '' }
  }

  let visitWrites = 0
  const gateOf = (): FillGate => ({ epoch, mode, cursor: stored })
  const stateOf = (status: CatalogCardStatus, position: CatalogCardCursor): CatalogCardState => ({ ...base, status, at: nowIso, ...(status === 'building' ? { cursor: position } : {}), writes: { day: today, n: dayWrites + visitWrites } })
  for (;;) {
    if (out.calls + 2 > callLimit) { out.stopped = 'calls'; break }
    if (visitWrites >= limits.catalogCardFillWritesPerVisit) { out.stopped = 'visit_writes'; break }
    if (dayWrites + visitWrites >= limits.catalogCardFillWritesPerDay) { out.stopped = 'day_writes'; break }
    if (cursor.phase === 'clear') {
      const n = limits.catalogCardClearRowsPerBatch
      const gate = gateParams(gateOf())
      const cleared = await db.batch([
        { sql: `DELETE FROM catalog_card_segments WHERE id IN (SELECT id FROM catalog_card_segments ORDER BY id LIMIT @n) AND ${GATE_EXISTS}`, params: { n, ...gate } },
        { sql: `DELETE FROM catalog_card_families WHERE id IN (SELECT id FROM catalog_card_families ORDER BY id LIMIT @n) AND ${GATE_EXISTS}`, params: { n, ...gate } },
        { sql: STORE_LEFT_SQL },
      ])
      out.calls += 1
      out.chunks += 1
      const left = Number((cleared[2].results as Array<{ n: number }>)[0]?.n ?? 0)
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
    const picked = (await db.prepare(names ? NAME_KEYS_SQL : BLANK_IDS_SQL).all<{ k: string | number }>({ after: cursor.after, n: size })).map((row) => row.k)
    out.calls += 1
    const last = picked.length ? picked[picked.length - 1] : cursor.after
    const exhausted = picked.length < size
    const next: CatalogCardCursor = exhausted && names ? { phase: 'blank', after: 0 } : { phase: cursor.phase, after: last }
    const finished = exhausted && !names
    const keys = names ? picked.map(String) : picked.map((id) => `id:${id}`)
    const gate = gateOf()
    const statements = keys.length ? catalogCardDeriveStatements(CATALOG_CARD_KEYS_FROM_GATED_JSON, mode, { keys: JSON.stringify(keys), ...gateParams(gate) }) : []
    const results = await db.batch([...statements, casStatement(stateOf(finished ? 'current' : 'building', next), gate, nowIso)])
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
    if (finished) { out.status = 'current'; return out }
  }
  const saved = await db.batch([casStatement(stateOf('building', cursor), gateOf(), nowIso)])
  out.calls += 1
  if (changesOf(saved[0]) < 1) out.stopped = 'superseded'
  return out
}
