import { Hono, type Context } from 'hono'
import { getDb } from '../lib/db'
import { requireAuth, type SessionUser } from '../lib/auth'
import { audit } from '../lib/audit'
import { buildLiveLookupMutationPlan, computeRenameImpact } from '../lib/renameCascade'
import { assertUpdatedAtMatch, getExpectedUpdatedAt, writeConflictResponse, WriteConflictError } from '../lib/conflictControl'
import { getActionTier } from '../lib/permissions'
import { assertCatalogTextIntegrity, normalizeCatalogText } from '../lib/catalogText'
import { mergeLookupSuggestionRows, usedLookupValuesSql, type UsedLookupValue } from '../lib/lookupSuggestions'
import { broadcast } from '../durable-objects/broadcastHub'
import { bumpVersions, cacheIdentity, cachedJsonResponse, getVersionsWithFallback, isUnsafeVersion } from '../lib/cache'
import { getPlanLimits } from '../lib/planTier'
import type { Env } from '../index'
import { actorSnapshot } from '../lib/actorSnapshot'

// Categories and units ("lookups"), ported from backend/src/routes/categories.ts
// and backend/src/routes/units.ts. Both admin pages were 404ing on Cloudflare
// because only GET existed (in routes/compat.ts) -- create/rename/delete never
// had a route at all. This file replaces that stub with the real thing,
// including the rename-merges-into-duplicate behavior the Docker backend has
// (renaming "Drinks" to an existing "Beverages" merges the two instead of
// erroring), and reassigns/clears the matching text on every product row so
// the catalog never points at a deleted category/unit.

type LookupKind = 'category' | 'unit'

// The cache version of the category and unit lists. Every writer of a lookup ROW (create, the rename "copy" path, rename or merge, delete) advances it.
// The lists also carry the values products use, which only a product write can introduce or retire (create, edit, deactivate, import, merge, restore), and every
// one of those already advances `products`; the cached list is keyed on both, so it is never older than the actor's own write.
export const LOOKUP_CACHE_NAMESPACE = 'lookups'
export const LOOKUP_LIST_VERSION_NAMESPACES = ['products', LOOKUP_CACHE_NAMESPACE] as const

const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()
// Scoped to the two path prefixes this router actually owns, NOT '*'.
// See index.ts: this router is mounted at the bare `/api` prefix, so a
// `app.use('*', ...)` here registers as `/api/*` middleware and runs for
// every OTHER `/api/...` route mounted after it too. Confirmed live
// against a local Worker: that leak made `/api/organizations/search` and
// `/api/organizations/bootstrap` -- both deliberately public, both called
// by the LOGIN screen before anyone has a session -- return
// 401 invalid_session, so the organization picker could never load and
// login was impossible on a fresh browser.
// routes/compat.ts already had exactly this fix (see its own NOTE about
// the same 401-everything symptom); it was simply never applied to this
// file, contacts.ts, or users.ts, which share the identical mount + `'*'`
// shape.
// Registered as an exact path AND a subtree wildcard per prefix. Hono does
// not treat a bare trailing `*` (`/categories*`) as a wildcard -- verified
// live: that form matched nothing at all and silently left these routes
// completely UNAUTHENTICATED, which is worse than the leak it was meant to
// fix. `/categories` + `/categories/*` is the form Hono actually matches.
for (const prefix of ['/categories', '/units']) {
  app.use(prefix, requireAuth)
  app.use(`${prefix}/*`, requireAuth)
}
// Both backend/src/routes/units.ts and categories.ts gate every *write*
// route behind requirePermission('products') (categories/units are catalog
// metadata, same permission bucket as products) -- kept as a per-route
// check below, not a blanket one, for a real reason found this session:
// a blanket `app.use('*', ...)` here previously gated GET too, so any
// authenticated user without the 'products' permission (a cashier-only
// role, for instance) got a 403 reading the plain category/unit list --
// not just a 404/empty result, a hard failure that loadCategoryOptions
// (POS.tsx) quietly swallowed into "the Category filter section just
// never appears" (its `categories.length > 0` guard in FilterPanel.tsx
// never becomes true). Read access to "what categories/units exist" isn't
// sensitive the way create/rename/delete is -- POS, Inventory, and the
// public portal's own product listings all already expose category names
// to any authenticated (POS) or even anonymous (portal) reader; the only
// thing that actually needs gating is *writing* to this shared lookup
// table. GET stays open to any authenticated user (requireAuth above);
// every mutating verb gets its own `requireManageLookups` check. That is the Full products:manage_lookups action
// (security audit P2-e), the same grant as POST /products/rename-brand and /products/lookups/replace: a plain products
// grant, or an Employee preset with manage_lookups off, can no longer rename, merge or delete a category or unit.
function requireManageLookups(c: Context<{ Bindings: Env; Variables: { user: SessionUser } }>): Response | null {
  if (getActionTier(c.get('user'), 'products', 'manage_lookups') !== 'full') {
    return c.json({ success: false, error: 'No permission', code: 'forbidden', permission: 'products:manage_lookups' }, 403)
  }
  return null
}

const DEFAULT_COLOR = '#6366f1'

function normalizeLookupText(value: unknown): string {
  return normalizeCatalogText(value) || ''
}

function normalizeLower(value: unknown): string {
  return normalizeLookupText(value).toLowerCase()
}

function normalizeColor(value: unknown): string {
  const raw = String(value ?? '').trim()
  return /^#[0-9a-fA-F]{6}$/.test(raw) ? raw.toLowerCase() : DEFAULT_COLOR
}

function conflict(error: unknown) {
  if (error instanceof WriteConflictError) {
    const { body, status } = writeConflictResponse(error)
    return { body, status }
  }
  return null
}

function isNormalizedNameCollision(error: unknown): boolean {
  return /unique constraint failed.*(?:categories|units)|normalized_name_unique/i.test(error instanceof Error ? error.message : String(error))
}

function registerLookupRoutes(kind: LookupKind, table: 'categories' | 'units') {
  // Read = the MANAGED vocabulary union the values products actually carry.
  //
  // This used to be `SELECT * FROM ${table}` alone, and production's
  // `categories` table holds ZERO rows while products carry 42 distinct
  // category strings -- so every product form (Products edit, the
  // create-products session item form, the fast stock-in inline create)
  // offered an empty Category list on a catalog full of categories. Merging
  // here rather than in each caller is what lets every host benefit without
  // per-host plumbing.
  //
  // Rows are tagged `source`; the manager modals keep source === 'lookup'
  // only, so a used-but-unmanaged name never becomes renameable/deletable.
  // See lib/lookupSuggestions.ts for the ordering rule and
  // scripts/test-lookup-suggestions-pure.cjs for the pins.
  const readList = async (env: Env) => {
    const db = getDb(env)
    const column = kind === 'category' ? 'category' : 'unit'
    const [rows, used] = await Promise.all([
      db.prepare(`SELECT * FROM ${table} ORDER BY lower(name) ASC`).all<Record<string, unknown>>(),
      db.prepare(usedLookupValuesSql(column)).all<UsedLookupValue>(),
    ])
    return mergeLookupSuggestionRows(rows || [], used || [])
  }

  // The used-values half is a GROUP BY over every product row (about 17k reads), so the list is cached under the lookup and products versions for the plan's
  // vocabulary lifetime. A version that cannot be read computes the list uncached rather than serving a body nothing can invalidate.
  app.get(`/${table}`, async (c) => {
    let version: string | null = null
    try {
      const tokens = await getVersionsWithFallback(c.env, LOOKUP_LIST_VERSION_NAMESPACES)
      if (!tokens.some(isUnsafeVersion)) version = tokens.map((token, index) => `${LOOKUP_LIST_VERSION_NAMESPACES[index]}:${token}`).join('|')
    } catch { /* unreadable: no safe key */ }
    if (!version) return c.json(await readList(c.env))
    const keyed = new URL(c.req.url)
    keyed.search = ''
    return c.json(await cachedJsonResponse(new Request(keyed.toString(), { method: 'GET' }), c.executionCtx, version, getPlanLimits(c.env).catalogVocabularyCacheSeconds,
      () => readList(c.env), cacheIdentity(c)))
  })

  app.post(`/${table}`, async (c) => {
    const denied = requireManageLookups(c)
    if (denied) return denied
    const user = c.get('user')
    const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
    const name = normalizeLookupText(body.name)
    if (!name) return c.json({ error: 'Name required' }, 400)
    try {
      assertCatalogTextIntegrity({ name }, ['name'], kind === 'category' ? 'Category name' : 'Unit name')
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Name looks corrupted' }, 400)
    }

    const db = getDb(c.env)
    const color = normalizeColor(body.color)
    // One atomic statement closes the check-then-insert race: two devices
    // creating the same normalized wording cannot both pass an earlier SELECT.
    let result: { changes: number; lastInsertRowid: number }
    try {
      result = await db.prepare(`
        INSERT INTO ${table} (name, color, updated_at)
        SELECT @name, @color, CURRENT_TIMESTAMP
        WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE lower(trim(name)) = lower(trim(@name)))
      `).run({ name, color })
    } catch (error) {
      if (isNormalizedNameCollision(error)) return c.json({ error: `${kind === 'category' ? 'Category' : 'Unit'} already exists`, code: 'normalized_name_collision' }, 409)
      throw error
    }
    if (!Number(result.changes || 0)) return c.json({ error: `${kind === 'category' ? 'Category' : 'Unit'} already exists`, code: 'normalized_name_collision' }, 409)
    const id = result.lastInsertRowid
    await audit(c.env, user?.id ?? null, actorSnapshot(user), 'create', kind, id, { name })
    const item = await db.prepare(`SELECT * FROM ${table} WHERE id = @id`).get({ id })
    await bumpVersions(c.env, [LOOKUP_CACHE_NAMESPACE])
    c.executionCtx.waitUntil(broadcast(c.env, table, { action: 'create', id }))
    return c.json(item)
  })

  async function updateHandler(c: Context<{ Bindings: Env; Variables: { user: SessionUser } }>) {
    const denied = requireManageLookups(c)
    if (denied) return denied
    const user = c.get('user')
    const id = Number(c.req.param('id'))
    const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
    const name = normalizeLookupText(body.name)
    if (!id) return c.json({ error: `Invalid ${kind}` }, 400)
    if (!name) return c.json({ error: 'Name required' }, 400)
    try {
      assertCatalogTextIntegrity({ name }, ['name'], kind === 'category' ? 'Category name' : 'Unit name')
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Name looks corrupted' }, 400)
    }

    const db = getDb(c.env)
    const current = await db.prepare(`SELECT * FROM ${table} WHERE id = @id`).get<Record<string, unknown>>({ id })
    if (!current) return c.json({ error: `${kind === 'category' ? 'Category' : 'Unit'} not found` }, 404)
    try {
      assertUpdatedAtMatch(kind, current, getExpectedUpdatedAt(body))
    } catch (error) {
      const result = conflict(error)
      if (result) return c.json(result.body, result.status)
      throw error
    }

    const color = normalizeColor(body.color)
    const renamed = normalizeLower(current.name) !== normalizeLower(name)
    // D6: the rename dialog's third choice -- "keep a copy, new is new" --
    // creates the NEW name as a fresh row and leaves the old one (and
    // every product on it) untouched.
    if (body.cascade === 'copy') {
      let inserted: { changes: number; lastInsertRowid: number }
      try {
        inserted = await db.prepare(`INSERT INTO ${table} (name, color, updated_at) VALUES (@name, @color, CURRENT_TIMESTAMP)`).run({ name, color })
      } catch (error) {
        if (isNormalizedNameCollision(error)) return c.json({ error: `${kind === 'category' ? 'Category' : 'Unit'} already exists`, code: 'normalized_name_collision' }, 409)
        throw error
      }
      const copyId = inserted.lastInsertRowid
      await audit(c.env, user?.id ?? null, actorSnapshot(user), 'create', kind, copyId, { name, copied_from_id: id })
      const copyRow = await db.prepare(`SELECT * FROM ${table} WHERE id = @id`).get({ id: copyId })
      await bumpVersions(c.env, [LOOKUP_CACHE_NAMESPACE])
      c.executionCtx.waitUntil(broadcast(c.env, table, { action: 'create', id: copyId }))
      return c.json({ ...copyRow, copied: true, copied_from_id: id })
    }
    if (renamed && body.cascade !== 'carry') {
      return c.json({
        error: `Choose whether to carry linked products to the new ${kind} or keep the current ${kind} and create a copy.`,
        code: 'rename_choice_required',
      }, 409)
    }
    const duplicate = await db.prepare(`SELECT * FROM ${table} WHERE id != @id AND lower(trim(name)) = lower(trim(@name)) LIMIT 1`).get<Record<string, unknown>>({ id, name })
    let responseRow: Record<string, unknown> | undefined
    let mergedIntoId: number | null = null

    // Products may already carry the new name though the list does not hold it: the rename then joins them, and renaming
    // back would take them along, so the page offers no Undo.
    let targetInUse = false
    if (renamed && !duplicate) {
      const held = await computeRenameImpact(db, kind, name, name)
      targetInUse = held.products_primary + held.products_secondary > 0
    }

    const aliases = [String(current.name || '')]
    if (duplicate) aliases.push(String(duplicate.name || ''))
    const carry = await buildLiveLookupMutationPlan(db, kind, aliases, name, new Date().toISOString())
    const lookupStatements = duplicate
      ? [
          { sql: `UPDATE ${table} SET name = @name, color = @color, updated_at = CURRENT_TIMESTAMP WHERE id = @id`, params: { name, color, id: duplicate.id } },
          { sql: `DELETE FROM ${table} WHERE id = @id`, params: { id } },
        ]
      : [
          { sql: `UPDATE ${table} SET name = @name, color = @color, updated_at = CURRENT_TIMESTAMP WHERE id = @id`, params: { name, color, id } },
        ]
    try {
      // Lookup row + primary products + secondary memberships commit or roll
      // back together. A concurrent normalized target insert hits 0102's
      // unique index and cannot leave a half-carried catalog.
      await db.batch([...lookupStatements, ...carry.statements])
    } catch (error) {
      if (isNormalizedNameCollision(error)) return c.json({ error: `${kind === 'category' ? 'Category' : 'Unit'} already exists`, code: 'normalized_name_collision' }, 409)
      throw error
    }
    if (duplicate) {
      responseRow = await db.prepare(`SELECT * FROM ${table} WHERE id = @id`).get({ id: duplicate.id })
      mergedIntoId = Number(duplicate.id)
    } else {
      responseRow = await db.prepare(`SELECT * FROM ${table} WHERE id = @id`).get({ id })
    }
    await audit(c.env, user?.id ?? null, actorSnapshot(user), duplicate ? 'merge' : 'update', kind, mergedIntoId || id, { name, merged_from_id: duplicate ? id : null })
    // Carry/merge rewrites products.category/categories or products.unit.
    // /api/products/search and every derived filter payload are keyed on the
    // products version, not the lookup-table broadcast, so advance it before
    // clients refetch or the Worker Cache API can return the old label.
    await bumpVersions(c.env, ['products', LOOKUP_CACHE_NAMESPACE])
    c.executionCtx.waitUntil(broadcast(c.env, table, { action: duplicate ? 'merge' : 'update', id: mergedIntoId || id }))
    c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: `${kind}_ripple`, id: mergedIntoId || id }))
    return c.json({ ...responseRow, merged: !!duplicate, merged_from_id: duplicate ? id : null, target_in_use: targetInUse })
  }

  app.put(`/${table}/:id`, updateHandler)
  app.patch(`/${table}/:id`, updateHandler)

  app.delete(`/${table}/:id`, async (c) => {
    const denied = requireManageLookups(c)
    if (denied) return denied
    const user = c.get('user')
    const id = c.req.param('id')
    const db = getDb(c.env)
    const current = await db.prepare(`SELECT * FROM ${table} WHERE id = @id`).get<Record<string, unknown>>({ id })
    if (!current) return c.json({ error: `${kind === 'category' ? 'Category' : 'Unit'} not found` }, 404)

    const query = Object.fromEntries(new URL(c.req.url).searchParams)
    let bodyForConflict: Record<string, unknown> = query
    try {
      bodyForConflict = (await c.req.json<Record<string, unknown>>().catch(() => query)) as Record<string, unknown>
    } catch (_) {
      // no body sent -- fall back to query params, matching the Docker backend
    }
    try {
      assertUpdatedAtMatch(kind, current, getExpectedUpdatedAt(bodyForConflict))
    } catch (error) {
      const result = conflict(error)
      if (result) return c.json(result.body, result.status)
      throw error
    }

    const cleared = await buildLiveLookupMutationPlan(db, kind, [String(current.name || '')], null, new Date().toISOString())
    await db.batch([
      ...cleared.statements,
      { sql: `DELETE FROM ${table} WHERE id = @id`, params: { id } },
    ])
    await audit(c.env, user?.id ?? null, actorSnapshot(user), 'delete', kind, id, { name: current.name, cleared_products: cleared.products })
    await bumpVersions(c.env, ['products', LOOKUP_CACHE_NAMESPACE])
    c.executionCtx.waitUntil(broadcast(c.env, table, { action: 'delete', id }))
    c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: `${kind}_ripple`, id }))
    return c.json({})
  })
}

registerLookupRoutes('category', 'categories')
registerLookupRoutes('unit', 'units')

export default app
