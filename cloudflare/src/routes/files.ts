import { Hono } from 'hono'
import { enqueueImageNormalization } from '../lib/imageAudit'
import { optimizeImage, IMAGE_MAX_BYTES } from '../lib/imagePipeline'
import { getDb } from '../lib/db'
import { requireAuth, type SessionUser } from '../lib/auth'
import { hasPermission, getActionTier, getPermissionTier, isAdminControlUser } from '../lib/permissions'
import { checkRateLimit, getClientIp } from '../lib/rateLimit'
import { buildUniqueStoredName, normalizePhysicalStorageSummary, sanitizeOriginalFileName } from '../lib/fileAssets'
import { logicalLibraryName } from '../lib/libraryLogicalAssets'
import { sanitizeMediaPath } from '../lib/media'
import { findUploadReferences } from '../lib/uploadReferences'
import { UPLOAD_CONTENT_SECURITY_POLICY } from '../lib/r2'
import { chunkForBinding } from '../lib/sqlBinding'
import { classifyUploadedBuffer, extensionForImageMime, type DetectedUploadFormat } from '../lib/uploadSecurity'
import { deleteImageVariants, persistClientImageVariants } from '../lib/imageVariantStore'
import { audit } from '../lib/audit'
import { broadcast } from '../durable-objects/broadcastHub'
import { bumpVersion } from '../lib/cache'
import type { Env } from '../index'
import { actorSnapshot } from '../lib/actorSnapshot'
import { anyOfSql, filterWords } from '../lib/filterPicks'

const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()
app.use('*', requireAuth)

// Library view/manage split (this session, supersedes the Review-Required
// shape described in progress.md's older "Permissions UI redesign" library
// spec -- that spec is recorded in progress.md as superseded, not deleted,
// per this project's own convention). New rule, explicit user ask: browsing
// the Library (list/search/preview -- GET below) is available to ANY
// authenticated user, no `library` grant needed at all -- "can show by
// default... click to view." Uploading ("import"), downloading ("export"),
// renaming, and deleting are all management actions and now require real
// Full Access to `library` (the legacy `settings` fallback was removed by migration 0270,
// which wrote `library: true` for every Settings Full holder). Review Required tier
// no longer grants any of upload/rename/delete either -- narrower than the
// old spec, on purpose, per this session's explicit "only with full
// permission" instruction.
//
// The one deliberate exception: a user whose only route into product data
// is `products_image_only`, or who may change product images (full or review
// `products` with the image action on), can still use the upload endpoint specifically to wire a new
// image onto a product via the file picker -- that flow calls this same
// `/upload` route (FilePickerModal.tsx has no separate endpoint), so the
// gate below has to allow it explicitly rather than only checking
// `library`. This does not widen what that upload can be used for beyond
// "adds one asset to file_assets" -- it does not grant list/rename/delete,
// which stay Full-Access-only below.
// Exported so the offline chunked-upload path (routes/sync.ts) can enforce the
// EXACT same library gate this route does. The root cause of that path's
// library bypass (H2) was this logic living as a private helper here, so the
// sync entry point had nothing to share and silently omitted the check. files.ts
// stays the single owner of the rule; sync.ts imports it rather than re-deriving.
export function hasFullLibraryAccess(user: SessionUser): boolean {
  return getPermissionTier(user, 'library') === 'full'
}
function canChangeProductImages(user: SessionUser): boolean {
  return getActionTier(user, 'products', 'image') === 'full' || hasPermission(user, 'products_image_only')
}
/** May add a picture to put on a product, directly or for review. */
export function canWireProductImages(user: SessionUser): boolean {
  return getActionTier(user, 'products', 'image') !== 'none' || hasPermission(user, 'products_image_only')
}
/** Staff names belong to the Users page, which only an administrator opens. */
function maySeeStaffNames(user: SessionUser): boolean {
  return isAdminControlUser(user)
}
/** Product names belong to the pages that show products, and to who keeps the pictures. */
function maySeeProducts(user: SessionUser): boolean {
  return hasFullLibraryAccess(user) || canWireProductImages(user) || hasPermission(user, 'pos') || hasPermission(user, 'dashboard')
    || (['products', 'inventory', 'inventory_checks', 'sales', 'returns', 'branches'] as const).some((section) => getActionTier(user, section, 'view') !== 'none')
}
function withoutUploader<T extends object>(user: SessionUser, asset: T): T {
  return maySeeStaffNames(user) ? asset : { ...asset, created_by_id: null, created_by_name: null }
}

const ALLOWED_MEDIA_TYPES = new Set(['all', 'image', 'video', 'document', 'file'])
const MAX_FILE_SEARCH_LENGTH = 120
const DEFAULT_FILE_PAGE_SIZE = 24
// Shared pagination offers 20/50/100. Capping a requested 100 at 60 while
// echoing the filtered total made the client calculate the wrong page count.
const MAX_FILE_PAGE_SIZE = 100

// The library lists LOGICAL rows: one per (stored object, active product that shows it), or one per object nobody shows. It is built from file_assets outward
// (each reference is a seek on idx_products_image_path / idx_product_images_image_path) instead of materializing every product reference and probing it per
// asset, which read about 2.4M rows for an empty search. Two things are load-bearing: public_path is UNIQUE, so one row per (asset, product) equals the old one per
// (path, product, name); and +p.is_active keeps the planner from seeking idx_products_active_grouped_pg (is_active = ?) once per asset (15M rows a page).
// Pinned by scripts/test-files-library-logical-rows-native.cjs (old definition vs this one, row for row, plus EXPLAIN).
const LOGICAL_LIBRARY_CTE = `
  WITH logical_assets AS (
    SELECT fa.*, p.id AS reference_product_id, p.name AS reference_product_name
    FROM file_assets fa CROSS JOIN products p ON p.image_path = fa.public_path
    WHERE +p.is_active = 1 AND fa.public_path != ''
    UNION
    SELECT fa.*, p.id, p.name
    FROM file_assets fa CROSS JOIN product_images pi ON pi.image_path = fa.public_path CROSS JOIN products p ON p.id = pi.product_id
    WHERE +p.is_active = 1 AND fa.public_path != ''
    UNION ALL
    SELECT fa.*, NULL, NULL
    FROM file_assets fa
    WHERE NOT EXISTS (SELECT 1 FROM products p WHERE p.image_path = fa.public_path AND +p.is_active = 1 AND p.image_path != '')
      AND NOT EXISTS (SELECT 1 FROM product_images pi CROSS JOIN products p ON p.id = pi.product_id WHERE pi.image_path = fa.public_path AND pi.image_path != '' AND +p.is_active = 1)
  )
`

function isPathReferencedInSettings(values: readonly { value: string }[], publicPath: string): boolean {
  // Do this precise substring check in application code.  D1 can reject a
  // LIKE pattern as "too complex" when a setting happens to contain a large
  // JSON document; a file-library listing must not become unavailable merely
  // because an unrelated portal setting is large.
  return values.some((row) => String(row.value || '').includes(publicPath))
}

type PromotionImageReference = {
  id: number
  title: string | null
  is_active: number | null
  image_path: string | null
  sort_order: number | null
}

function decodedUploadPathCandidate(path: string): string {
  if (!path.startsWith('/uploads/')) return path
  try {
    return decodeURI(path)
  } catch (_) {
    return path
  }
}

function encodedUploadPathCandidate(path: string): string {
  if (!path.startsWith('/uploads/') && !path.startsWith('uploads/')) return path
  return path.split('/').map((part) => encodeURIComponent(part)).join('/')
}

// Promotion images predate the product-image ownership guard, so legacy/API
// callers can carry a cache-busted or encoded upload path. Resolve it as the
// product guard does: preserve an exact known asset first, then normalize a
// relative upload path and finally accept one URI decode only when it names a
// known asset. An existing literal `?`/`#` filename must never collapse onto
// its query/hash-stripped sibling.
function resolveKnownPromotionImagePath(value: unknown, knownPaths: ReadonlySet<string>): string {
  const raw = String(value || '').trim()
  if (!raw || knownPaths.has(raw)) return raw
  const normalized = sanitizeMediaPath(raw, '')
  if (knownPaths.has(normalized)) return normalized
  const decoded = decodedUploadPathCandidate(normalized)
  return decoded !== normalized && knownPaths.has(decoded) ? decoded : raw
}

function indexPromotionImageReferences(rows: readonly PromotionImageReference[], knownPaths: ReadonlySet<string>): Map<string, PromotionImageReference[]> {
  const references = new Map<string, PromotionImageReference[]>()
  for (const row of rows) {
    const publicPath = resolveKnownPromotionImagePath(row.image_path, knownPaths)
    if (!knownPaths.has(publicPath)) continue
    const existing = references.get(publicPath) || []
    existing.push(row)
    references.set(publicPath, existing)
  }
  return references
}

function promotionLookupCandidates(publicPaths: readonly string[]): string[] {
  const candidates = new Set<string>()
  for (const publicPath of publicPaths) {
    if (!publicPath) continue
    candidates.add(publicPath)
    const encoded = encodedUploadPathCandidate(publicPath)
    candidates.add(encoded)
    if (publicPath.startsWith('/uploads/')) {
      candidates.add(publicPath.slice(1))
      candidates.add(encoded.slice(1))
    }
  }
  return [...candidates]
}

async function loadKnownPromotionAssetPaths(db: ReturnType<typeof getDb>, paths: readonly string[]): Promise<Set<string>> {
  const knownPaths = new Set<string>()
  for (const pathsChunk of chunkForBinding([...new Set(paths.filter(Boolean))])) {
    const params: Record<string, string> = {}
    const placeholders = pathsChunk.map((path, index) => {
      const key = `promotionAssetPath${index}`
      params[key] = path
      return `@${key}`
    })
    const assetRows = await db.prepare(`SELECT public_path FROM file_assets WHERE public_path IN (${placeholders.join(', ')})`)
      .all<{ public_path: string }>(params)
    for (const row of assetRows) knownPaths.add(String(row.public_path || ''))
  }
  return knownPaths
}

// Query only the promotion paths that can resolve to the Library assets in
// this response. Each UNION arm is an indexable equality or binary prefix
// range over promotions.image_path. The exact file_assets lookup uses its
// unique public_path index, retaining a literal filename such as
// `banner.png?v=7` before its cache-busted sibling is normalized.
async function loadPromotionImageReferences(db: ReturnType<typeof getDb>, publicPaths: readonly string[]): Promise<Map<string, PromotionImageReference[]>> {
  const requestedPaths = [...new Set(publicPaths.map((path) => String(path || '')).filter(Boolean))]
  if (!requestedPaths.length) return new Map()

  const promotionRowsById = new Map<number, PromotionImageReference>()
  // Five bindings per candidate and three compound terms per query,
  // independent of candidate count. CROSS JOIN keeps the small candidate
  // table outermost so each promotion lookup uses its image-path index.
  for (const candidates of chunkForBinding(promotionLookupCandidates(requestedPaths), 0, 5)) {
    const params: Record<string, string> = {}
    const values = candidates.map((path, index) => {
      const key = `promotionLookupPath${index}`
      params[key] = path
      const queryStart = `promotionQueryStart${index}`
      const queryEnd = `promotionQueryEnd${index}`
      const hashStart = `promotionHashStart${index}`
      const hashEnd = `promotionHashEnd${index}`
      params[queryStart] = `${path}?`
      params[queryEnd] = `${path}@`
      params[hashStart] = `${path}#`
      params[hashEnd] = `${path}$`
      return `(@${key}, @${queryStart}, @${queryEnd}, @${hashStart}, @${hashEnd})`
    })
    const rows = await db.prepare(`
      WITH requested_promotion_paths(path,query_start,query_end,hash_start,hash_end) AS (VALUES ${values.join(', ')})
      SELECT p.id, p.title, p.is_active, p.image_path, p.sort_order
      FROM requested_promotion_paths r CROSS JOIN promotions p
      WHERE p.image_path = r.path
      UNION
      SELECT p.id, p.title, p.is_active, p.image_path, p.sort_order
      FROM requested_promotion_paths r CROSS JOIN promotions p
      WHERE p.image_path COLLATE BINARY >= r.query_start AND p.image_path COLLATE BINARY < r.query_end
      UNION
      SELECT p.id, p.title, p.is_active, p.image_path, p.sort_order
      FROM requested_promotion_paths r CROSS JOIN promotions p
      WHERE p.image_path COLLATE BINARY >= r.hash_start AND p.image_path COLLATE BINARY < r.hash_end
    `).all<PromotionImageReference>(params)
    for (const row of rows) promotionRowsById.set(Number(row.id), row)
  }
  const promotionRows = [...promotionRowsById.values()]
    .sort((left, right) => Number(left.sort_order || 0) - Number(right.sort_order || 0) || Number(left.id) - Number(right.id))
  const knownPaths = await loadKnownPromotionAssetPaths(db, [
    ...requestedPaths,
    ...promotionRows.map((row) => String(row.image_path || '').trim()),
  ])
  return indexPromotionImageReferences(promotionRows, knownPaths)
}

// The Docker path used to run `sharp` server-side to compress oversized
// images; `sharp` doesn't run in a Workers isolate (see
// lib/uploadSecurity.ts), so there's no equivalent server-side step here.
// Instead, the frontend now compresses/resizes images with Canvas before
// they're ever uploaded (frontend/src/utils/imageCompression.ts), targeting
// 180KB per image -- this limit is a tight safety net (1MB, not the old
// 8MB), not the primary size control: a source that genuinely ran
// compressImageFile's full plan never lands anywhere near 1MB, so
// crossing this line means compression didn't happen at all. Video still
// isn't transcoded anywhere in this stack (no ffmpeg/Container wired up
// -- see MIGRATION.md's ffmpeg section); video uploads are stored as-is,
// just renamed to a unique key and filed into the library like any other
// asset, and are NOT covered by this image-only cap.
const MAX_IMAGE_UPLOAD_BYTES = 1 * 1024 * 1024
// If browser-side Canvas cannot decode/compress a phone format, keep the
// interaction working. Oversized images first get an inline Cloudflare/
// Cloudinary normalization attempt; if no provider is currently available,
// accept a bounded original and let the existing media queue normalize it.
const MAX_IMAGE_FALLBACK_BYTES = 12 * 1024 * 1024
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024

// View is unconditional (see comment above) -- no permission check beyond
// requireAuth. Any authenticated user can browse/search/preview the
// library, they just can't upload/download/rename/delete without the
// gates the write routes below apply.
app.get('/', async (c) => {
  const db = getDb(c.env)
  const search = c.req.query('search')?.trim() || ''
  if (search.length > MAX_FILE_SEARCH_LENGTH) {
    return c.json({ error: `Search must be ${MAX_FILE_SEARCH_LENGTH} characters or fewer` }, 400)
  }
  const rawMediaType = (c.req.query('mediaType') || 'all').toLowerCase()
  let mediaTypes: string[]
  try {
    mediaTypes = filterWords(rawMediaType)
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return c.json({ error: error.message }, 400)
  }
  if (mediaTypes.some((type) => !ALLOWED_MEDIA_TYPES.has(type)) || (!mediaTypes.length && !rawMediaType.includes('all'))) {
    return c.json({ error: 'Invalid media type filter' }, 400)
  }
  const pageSize = Math.min(MAX_FILE_PAGE_SIZE, Math.max(1, Number.parseInt(c.req.query('pageSize') || String(DEFAULT_FILE_PAGE_SIZE), 10) || DEFAULT_FILE_PAGE_SIZE))
  const page = Math.max(1, Number.parseInt(c.req.query('page') || '1', 10) || 1)
  const offset = (page - 1) * pageSize
  // Storage totals are independent of the current search/page. The assets
  // page asks for them on initial load and after a file mutation, but not on
  // every debounced query. Keep the default true for existing callers.
  const includeMeta = c.req.query('includeStorageMeta') !== 'false'

  const where: string[] = []
  const params: Record<string, unknown> = { limit: pageSize, offset }
  if (search) {
    // A shared object is presented under each product name, so searching
    // must match that logical name as well as the physical upload name.
    where.push(`(lower(original_name) LIKE @search OR lower(COALESCE(reference_product_name, '')) LIKE @search)`)
    params.search = `%${search.toLowerCase()}%`
  }
  // Every type picked is no filter, so a row without a type is listed as before.
  if (mediaTypes.length && ![...ALLOWED_MEDIA_TYPES].every((type) => type === 'all' || mediaTypes.includes(type))) {
    where.push(anyOfSql('media_type', 'mediaType', mediaTypes, params))
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''

  // Count/page the logical rows, not physical objects. Otherwise a page can
  // render more cards than pageSize and its "x / total" indicator lies as
  // soon as one photo is shared by two products.
  // usage_count cross-references each asset's public_path against every place
  // a file can be referenced elsewhere in the app: a product's cover image,
  // its gallery, a user's avatar, a promotion banner, and any business/portal setting (logo,
  // favicon, cover, etc. -- settings is a generic key/value table, so a LIKE
  // scan of `value` catches all of those without hardcoding every key). This
  // used to be missing entirely, which left every asset's usage looking like
  // zero and the frontend's canDelete flag always undefined/false --
  // deleting was silently disabled for every file in the Library, in-use or
  // not.
  const [totalRow, rawItems, settingValues, physicalStorageRow] = await Promise.all([
    db.prepare(`${LOGICAL_LIBRARY_CTE} SELECT COUNT(*) AS count FROM logical_assets ${whereSql}`).get<{ count: number }>(params),
    db.prepare(`
    ${LOGICAL_LIBRARY_CTE}
    SELECT id, original_name, stored_name, public_path, mime_type, media_type, byte_size,
           width, height, source, created_by_id, created_by_name, created_at, updated_at,
           optimization_status, optimization_note, reference_product_id, reference_product_name,
           (SELECT COUNT(*) FROM products WHERE image_path = logical_assets.public_path) AS product_usage,
           (SELECT COUNT(*) FROM product_images WHERE image_path = logical_assets.public_path) AS gallery_usage,
           (SELECT COUNT(*) FROM users WHERE avatar_path = logical_assets.public_path) AS avatar_usage
    FROM logical_assets ${whereSql}
    ORDER BY id DESC, reference_product_name COLLATE NOCASE ASC, reference_product_id ASC
    LIMIT @limit OFFSET @offset
    `).all(params),
    db.prepare('SELECT value FROM settings').all<{ value: string }>(),
    // Physical storage is intentionally aggregated from file_assets, not
    // logical_assets: one R2 object can be presented under several product
    // names, but its bytes must be counted exactly once.
    includeMeta ? db.prepare(`
      SELECT
        COUNT(*) AS file_count,
        COALESCE(SUM(CASE WHEN byte_size > 0 THEN byte_size ELSE 0 END), 0) AS total_bytes,
        COALESCE(SUM(CASE WHEN media_type = 'image' THEN 1 ELSE 0 END), 0) AS image_count,
        COALESCE(SUM(CASE WHEN media_type = 'video' THEN 1 ELSE 0 END), 0) AS video_count,
        COALESCE(SUM(CASE WHEN media_type = 'document' THEN 1 ELSE 0 END), 0) AS document_count,
        COALESCE(SUM(CASE WHEN media_type NOT IN ('image', 'video', 'document') OR media_type IS NULL THEN 1 ELSE 0 END), 0) AS other_count
      FROM file_assets
    `).get<Record<string, unknown>>() : Promise.resolve(null),
  ])
  const promotionReferences = await loadPromotionImageReferences(db, rawItems.map((row) => String(row.public_path || '')))

  // User-reported gap: the delete lock previously gave no reason beyond a
  // generic "in use" -- surfaced now as a per-row breakdown (`usage`) so
  // the Library list can say exactly what's referencing a locked file
  // (e.g. "Used by 2 products") instead of leaving the person to guess.
  const items = rawItems.map((row) => {
    const settingsUsage = isPathReferencedInSettings(settingValues, String(row.public_path || '')) ? 1 : 0
    const usage = {
      products: Number(row.product_usage || 0),
      gallery: Number(row.gallery_usage || 0),
      avatars: Number(row.avatar_usage || 0),
      promotions: promotionReferences.get(String(row.public_path || ''))?.length || 0,
      settings: settingsUsage,
    }
    const usageCount = usage.products + usage.gallery + usage.avatars + usage.promotions + usage.settings
    const { product_usage: _p, gallery_usage: _g, avatar_usage: _a, ...rest } = row
    const referenceProductId = row.reference_product_id == null ? null : Number(row.reference_product_id)
    const referenceProductName = String(row.reference_product_name || '').trim() || null
    return {
      ...withoutUploader(c.get('user'), rest),
      logical_id: referenceProductId ? `${row.id}:product:${referenceProductId}` : `${row.id}:asset`,
      logical_name: logicalLibraryName(row.original_name, referenceProductName),
      physical_original_name: row.original_name,
      referenceProduct: referenceProductId ? { id: referenceProductId, name: referenceProductName } : null,
      usageCount,
      usage,
      canDelete: usageCount === 0,
    }
  })

  return c.json({
    items,
    total: totalRow?.count || 0,
    page,
    pageSize,
    ...(includeMeta ? { physicalStorage: normalizePhysicalStorageSummary(physicalStorageRow) } : {}),
  })
})

app.post('/upload', async (c) => {
  const user = c.get('user')
  if (!hasFullLibraryAccess(user) && !canWireProductImages(user)) {
    return c.json({ error: 'Adding a file needs the Images right of Products or Full Access to Library.' }, 403)
  }
  const rlKey = user?.id ? `user:${user.id}` : getClientIp(c.req.raw)
  const rl = await checkRateLimit(c.env, 'files:upload', rlKey, 30, 5 * 60 * 1000)
  if (!rl.allowed) return c.json({ error: 'Too many file uploads. Try again shortly.' }, 429)
  const form = await c.req.formData()
  const file = form.get('file')
  if (!(file instanceof File)) {
    return c.json({ error: 'No file uploaded' }, 400)
  }
  if (file.size === 0) {
    return c.json({ error: 'Uploaded file is empty' }, 400)
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return c.json({ error: `File is too large (max ${Math.floor(MAX_UPLOAD_BYTES / (1024 * 1024))}MB)` }, 400)
  }

  const originalName = sanitizeOriginalFileName(file.name || 'file')

  // S-uploads (compliance audit P1-2): the client's File.type and file-name
  // extension are ignored. The bytes are classified against the upload
  // allowlist (lib/uploadSecurity.ts) and the stored content-type,
  // extension and media_type all come from the detected format -- /uploads/*
  // serves the stored content-type on the admin origin, so a client-chosen
  // text/html or .svg would be stored XSS. Owner ruling: storage holds only
  // images (JPEG/PNG/WebP/GIF/AVIF) and videos (MP4/MOV/WebM); PDF, CSV,
  // XLSX, HTML, SVG, XML, JS and anything unrecognised -> 400.
  const buffer = new Uint8Array(await file.arrayBuffer())
  let detected: DetectedUploadFormat
  try {
    detected = classifyUploadedBuffer(buffer)
  } catch (error) {
    return c.json({ error: (error as Error).message, code: 'unsupported_file_type' }, 400)
  }
  const mimeType = detected.mime
  const mediaType = detected.kind

  let storedBuffer = buffer
  let storedMimeType = mimeType
  let storedExtension = detected.extension
  let normalizedInline = false
  if (mediaType === 'image' && buffer.byteLength > MAX_IMAGE_UPLOAD_BYTES) {
    if (buffer.byteLength > MAX_IMAGE_FALLBACK_BYTES) {
      return c.json({ error: 'Image exceeds the upload safety limit.' }, 400)
    }
    // Second-chance compression: browser Canvas may fail on HEIC/HEIF or on
    // a device under memory pressure. Try the server provider ladder before
    // deciding what to persist. This converts to AVIF/WebP and steps down
    // dimensions/quality until it fits the same ~900KB storage target.
    const optimized = await optimizeImage(c.env, buffer.buffer, originalName)
    if (optimized.ok && optimized.bytes && Number(optimized.byteSize || optimized.bytes.byteLength) <= IMAGE_MAX_BYTES) {
      storedBuffer = new Uint8Array(optimized.bytes)
      // The optimizer is server-side, but only an image type it names is
      // trusted; anything else keeps the detected type of the original.
      const optimizedExtension = extensionForImageMime(optimized.contentType)
      storedMimeType = optimizedExtension ? String(optimized.contentType) : mimeType
      storedExtension = optimizedExtension || storedExtension
      normalizedInline = true
    }
  }

  const storedName = buildUniqueStoredName(originalName, storedExtension)
  const objectKey = `uploads/${storedName}`
  await c.env.ASSETS.put(objectKey, storedBuffer, { httpMetadata: { contentType: storedMimeType } })
  // If inline normalization was unavailable, the existing queue gets another
  // chance asynchronously. Do not reject the user's photo merely because a
  // browser codec/provider was unavailable at this moment.
  if (mediaType === 'image' && !normalizedInline) await enqueueImageNormalization(c.env, objectKey)
  // The browser's 320 px and 640 px WebP thumbnails ride in the same request (lib/imageVariantStore.ts):
  // best effort, never fails the upload, and a missing one falls back to the original.
  if (mediaType === 'image') await persistClientImageVariants(c.env, storedName, form)

  const publicPath = `/uploads/${storedName}`
  const db = getDb(c.env)
  const insert = await db.prepare(`
    INSERT INTO file_assets (
      original_name, stored_name, public_path, mime_type, media_type, byte_size,
      source, created_by_id, created_by_name, optimization_status
    ) VALUES (@original_name, @stored_name, @public_path, @mime_type, @media_type, @byte_size,
      'upload', @created_by_id, @created_by_name, @optimization_status)
  `).run({
    original_name: originalName,
    stored_name: storedName,
    public_path: publicPath,
    mime_type: storedMimeType,
    media_type: mediaType,
    byte_size: storedBuffer.byteLength,
    created_by_id: user?.id ?? null,
    created_by_name: actorSnapshot(user),
    optimization_status: mediaType === 'image'
      ? (normalizedInline ? 'optimized_inline' : 'queued_for_normalization')
      : 'not_applicable',
  })

  const asset = await db.prepare('SELECT * FROM file_assets WHERE id = ?').get([insert.lastInsertRowid])
  await audit(c.env, user.id, user.username || null, 'upload', 'file', insert.lastInsertRowid, {
    original_name: originalName,
    media_type: mediaType,
    byte_size: storedBuffer.byteLength,
  })
  c.executionCtx.waitUntil(broadcast(c.env, 'files', { action: 'upload', id: insert.lastInsertRowid }))
  return c.json(asset)
})

// Streams the one stored object with a caller-selected logical filename.
// The filename is presentation only (Content-Disposition); R2 is never
// copied or renamed. Full Library access matches the existing bulk-download
// gate in FilesPage and prevents the public asset URL from becoming an
// alternate permission bypass for export actions.
app.get('/:id/download', async (c) => {
  const user = c.get('user')
  if (!hasFullLibraryAccess(user)) {
    return c.json({ error: 'Downloading a file requires Full Access to Library.' }, 403)
  }
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'Invalid file id' }, 400)

  const db = getDb(c.env)
  const asset = await db.prepare(`
    SELECT stored_name, original_name, mime_type FROM file_assets WHERE id = @id
  `).get<{ stored_name: string; original_name: string; mime_type: string | null }>({ id })
  if (!asset) return c.json({ error: 'File not found' }, 404)

  const object = await c.env.ASSETS.get(`uploads/${asset.stored_name}`)
  if (!object) return c.json({ error: 'Stored file object not found' }, 404)

  const requestedName = c.req.query('name') || asset.original_name
  const downloadName = sanitizeOriginalFileName(requestedName)
  const asciiFallback = downloadName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_') || 'download'
  const headers = new Headers()
  object.writeHttpMetadata(headers)
  headers.set('Content-Type', asset.mime_type || headers.get('Content-Type') || 'application/octet-stream')
  headers.set('Content-Length', String(object.size))
  headers.set('Content-Disposition', `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`)
  headers.set('X-Content-Type-Options', 'nosniff')
  // The stored mime_type can be text/html or SVG on legacy rows. Attachment
  // alone is a browser convention; the same sandbox CSP /uploads/* serves
  // with (lib/r2.ts applySafeUploadHeaders) keeps it inert if one renders.
  headers.set('Content-Security-Policy', UPLOAD_CONTENT_SECURITY_POLICY)
  headers.set('Cache-Control', 'private, no-store')
  return new Response(object.body, { headers })
})

// 8.1 (Part 418): the drill-in behind the list's usage COUNTS -- which
// products/rows/avatars/promotions/settings actually reference this asset, by NAME.
// Read-only, so it follows the list's own rule: any authenticated user can
// see it (no cost or money data lives here). Whose avatar it is stays with the
// administrator, and product names with those who may see products: everyone
// else gets one nameless entry for each, so the count and the "in use" answer
// are the same for all.
app.get('/:id/usage', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'Invalid file id' }, 400)
  const db = getDb(c.env)
  const asset = await db.prepare('SELECT id, public_path FROM file_assets WHERE id = ?').get<{ id: number; public_path: string }>([id])
  if (!asset) return c.json({ error: 'File not found' }, 404)
  const publicPath = String(asset.public_path || '')
  const [covers, gallery, avatars, settingRows, promotionReferences] = await Promise.all([
    db.prepare('SELECT id, name, barcode FROM products WHERE image_path = @path ORDER BY name COLLATE NOCASE ASC LIMIT 200')
      .all<{ id: number; name: string | null; barcode: string | null }>({ path: publicPath }),
    db.prepare(`
      SELECT pi.product_id AS product_id, p.name AS name, pi.sort_order AS sort_order
      FROM product_images pi LEFT JOIN products p ON p.id = pi.product_id
      WHERE pi.image_path = @path ORDER BY p.name COLLATE NOCASE ASC LIMIT 200
    `).all<{ product_id: number; name: string | null; sort_order: number | null }>({ path: publicPath }),
    db.prepare('SELECT id, name, username FROM users WHERE avatar_path = @path ORDER BY name COLLATE NOCASE ASC LIMIT 50')
      .all<{ id: number; name: string | null; username: string | null }>({ path: publicPath }),
    db.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>(),
    loadPromotionImageReferences(db, [publicPath]),
  ])
  const settingKeys = publicPath
    ? settingRows.filter((row) => String(row.value || '').includes(publicPath)).map((row) => row.key)
    : []
  const seesProducts = maySeeProducts(c.get('user'))
  return c.json({
    id,
    public_path: publicPath,
    covers: seesProducts ? covers : covers.map((row) => ({ ...row, name: null, barcode: null })),
    gallery: seesProducts ? gallery : gallery.map((row) => ({ ...row, name: null })),
    avatars: maySeeStaffNames(c.get('user')) ? avatars : avatars.map((_, index) => ({ id: -1 - index, name: '—', username: null })),
    promotions: (promotionReferences.get(publicPath) || []).map(({ id, title, is_active }) => ({ id, title, is_active })),
    settings: settingKeys,
  })
})

// 8.1 (Part 418): rewire -- repoint every product cover/gallery reference
// (and avatars) from this asset to another library asset, without copying
// bytes or touching either stored object. Settings references are
// deliberately NOT rewired: branding belongs to the Settings page, and
// silently swapping a logo from the Library would be surprising there.
// Management action -- Full Access to Library, same as rename/delete.
app.post('/:id/rewire', async (c) => {
  const user = c.get('user')
  if (!hasFullLibraryAccess(user)) {
    return c.json({ error: 'Rewiring file references requires Full Access to Library.' }, 403)
  }
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'Invalid file id' }, 400)
  const body = await c.req.json<{ to_file_id?: unknown }>().catch(() => ({} as Record<string, unknown>))
  const toId = Number(body.to_file_id)
  if (!Number.isInteger(toId) || toId <= 0) return c.json({ error: 'to_file_id is required' }, 400)
  if (toId === id) return c.json({ error: 'Pick a different file to rewire to.' }, 400)

  const db = getDb(c.env)
  const [source, target] = await Promise.all([
    db.prepare('SELECT id, public_path, original_name, media_type FROM file_assets WHERE id = ?').get<{ id: number; public_path: string; original_name: string; media_type: string | null }>([id]),
    db.prepare('SELECT id, public_path, original_name, media_type FROM file_assets WHERE id = ?').get<{ id: number; public_path: string; original_name: string; media_type: string | null }>([toId]),
  ])
  if (!source) return c.json({ error: 'File not found' }, 404)
  if (!target) return c.json({ error: 'Target file not found' }, 404)
  if (String(target.media_type || '') !== 'image') {
    return c.json({ error: 'Product images and avatars can only be rewired to another IMAGE.' }, 400)
  }
  const fromPath = String(source.public_path || '')
  const toPath = String(target.public_path || '')
  if (!fromPath || !toPath) return c.json({ error: 'Both files need a stored path.' }, 400)

  const productReferences = await db.prepare(`
    SELECT
      EXISTS(SELECT 1 FROM products WHERE image_path = @path) AS has_cover,
      EXISTS(SELECT 1 FROM product_images WHERE image_path = @path) AS has_gallery
  `).get<{ has_cover: number; has_gallery: number }>({ path: fromPath })
  const rewiresProductImages = Boolean(productReferences?.has_cover || productReferences?.has_gallery)
  const canChangeProducts = canChangeProductImages(user)
  if (rewiresProductImages && !canChangeProducts) {
    return c.json({ error: 'You do not have permission to change product images.' }, 403)
  }

  // A product whose gallery ALREADY holds the target image must not end up
  // with two identical rows -- drop the would-be duplicates first, then
  // repoint the rest. Covers are a single column, no such hazard.
  const statements = canChangeProducts ? [
    {
      sql: `DELETE FROM product_images WHERE image_path = @from AND product_id IN (
              SELECT product_id FROM product_images WHERE image_path = @to)`,
      params: { from: fromPath, to: toPath },
    },
    { sql: 'UPDATE product_images SET image_path = @to WHERE image_path = @from', params: { from: fromPath, to: toPath } },
    { sql: 'UPDATE products SET image_path = @to, updated_at = CURRENT_TIMESTAMP WHERE image_path = @from', params: { from: fromPath, to: toPath } },
  ] : []
  // Other people's avatars are account data: only an admin repoints them from the Library.
  const rewiresAvatars = isAdminControlUser(user)
  const avatarStatementIndex = statements.length
  if (rewiresAvatars) statements.push({ sql: 'UPDATE users SET avatar_path = @to WHERE avatar_path = @from', params: { from: fromPath, to: toPath } })
  const results = statements.length ? await db.batch(statements) : []
  const changesAt = (index: number) => Number((results[index] as { changes?: number; meta?: { changes?: number } })?.changes ?? (results[index] as { meta?: { changes?: number } })?.meta?.changes ?? 0)
  const rewired = {
    gallery_duplicates_removed: canChangeProducts ? changesAt(0) : 0,
    gallery: canChangeProducts ? changesAt(1) : 0,
    products: canChangeProducts ? changesAt(2) : 0,
    avatars: rewiresAvatars ? changesAt(avatarStatementIndex) : 0,
  }

  const settingRows = await db.prepare('SELECT value FROM settings').all<{ value: string }>()
  const settingsSkipped = isPathReferencedInSettings(settingRows, fromPath) ? 1 : 0

  await audit(c.env, user.id, user.username || null, 'rewire', 'file', id, {
    from: source.original_name,
    to: target.original_name,
    toFileId: toId,
    rewired,
    settingsSkipped,
  })
  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(broadcast(c.env, 'files', { action: 'rewire', id }))
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update' }))
  return c.json({ success: true, rewired, settingsSkipped })
})

// Renames only the display name (`original_name`) shown in the Library --
// the R2 storage key (`stored_name`) and the `public_path` every product
// image / avatar / setting actually references are left untouched, so a
// rename can never break something that links to this file. Management
// action -- Full Access to Library only, same as delete below.
app.patch('/:id', async (c) => {
  const user = c.get('user')
  if (!hasFullLibraryAccess(user)) {
    return c.json({ error: 'Renaming a file requires Full Access to Library.' }, 403)
  }
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: 'Invalid file id' }, 400)
  }
  const body = await c.req.json<{ original_name?: unknown }>().catch(() => ({} as Record<string, unknown>))
  const rawName = typeof body.original_name === 'string' ? body.original_name : ''
  const nextName = sanitizeOriginalFileName(rawName)
  if (!rawName.trim() || nextName === 'file') {
    return c.json({ error: 'A valid file name is required' }, 400)
  }

  const db = getDb(c.env)
  const existing = await db.prepare('SELECT * FROM file_assets WHERE id = ?').get<{ id: number; original_name: string }>([id])
  if (!existing) return c.json({ error: 'File not found' }, 404)

  await db.prepare(`
    UPDATE file_assets SET original_name = @original_name, updated_at = CURRENT_TIMESTAMP WHERE id = @id
  `).run({ id, original_name: nextName })

  const asset = await db.prepare('SELECT * FROM file_assets WHERE id = ?').get([id])
  await audit(c.env, user.id, user.username || null, 'rename', 'file', id, {
    from: existing.original_name,
    to: nextName,
  })
  c.executionCtx.waitUntil(broadcast(c.env, 'files', { action: 'rename', id }))
  return c.json(withoutUploader(user, asset as object))
})

app.delete('/:id', async (c) => {
  const user = c.get('user')
  // Management/export-adjacent action -- Full Access to Library only.
  // Neither Review Required nor the product-image-wiring exception
  // (canWireProductImages, see the top-of-file comment) grants delete --
  // that exception only ever covers the /upload route, on purpose.
  if (!hasFullLibraryAccess(user)) {
    return c.json({ error: 'Deleting a file requires Full Access to Library.' }, 403)
  }
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: 'Invalid file id' }, 400)
  }
  const db = getDb(c.env)
  const asset = await db.prepare('SELECT * FROM file_assets WHERE id = ?').get<{ id: number; stored_name: string; public_path: string; original_name: string }>([id])
  if (!asset) return c.json({ error: 'File not found' }, 404)

  // User-reported gap: the "in use" block was silent about WHY (no
  // breakdown of what's actually referencing it) and gave no way to
  // proceed even when the person deliberately wants to delete it anyway
  // ("make sure i can unlock this lock...just need reminder and confirm
  // text 'CONFIRM DELETE'"). This now (a) breaks the usage count down by
  // source so the list endpoint/frontend can say exactly what's using it,
  // and (b) accepts an explicit `force` override -- gated on the SAME
  // literal confirmation phrase the frontend now requires the user to
  // type ("CONFIRM DELETE"), checked here too so a force-delete can't
  // happen from a stale client that never actually showed that prompt.
  const body = await c.req.json<{ force?: boolean; confirmText?: string }>().catch(() => ({}) as { force?: boolean; confirmText?: string })
  // The one reference rule (lib/uploadReferences.ts): every table that can
  // hold an upload path, every stored form of it (`uploads/NAME` without the
  // slash, `?v=3`, an absolute URL, percent-encoded, JSON-escaped). The
  // canonical-only counts this used to run let a file referenced in any
  // other form be deleted as "not in use".
  const references = await findUploadReferences(db, asset)
  const { total: usageCount, ...usageBreakdown } = references
  if (usageCount > 0) {
    const forceRequested = body.force === true && String(body.confirmText || '').trim().toUpperCase() === 'CONFIRM DELETE'
    // Force-deleting a product's image is a product image change, same gate as rewire.
    if (forceRequested && (usageBreakdown.products > 0 || usageBreakdown.gallery > 0) && !canChangeProductImages(user)) {
      return c.json({ error: 'You do not have permission to change product images.' }, 403)
    }
    // A user's avatar is account data: only an admin deletes a file that is one (rewire's rule, above).
    if (forceRequested && usageBreakdown.avatars > 0 && !isAdminControlUser(user)) {
      return c.json({ error: 'Only an administrator can delete a file that is a user avatar.' }, 403)
    }
    if (!forceRequested) {
      return c.json({
        error: 'This file is still in use and cannot be deleted.',
        usage: usageBreakdown,
        forceable: true,
      }, 409)
    }
  }

  await c.env.ASSETS.delete(`uploads/${asset.stored_name}`)
  // Its persisted thumbnails go with it, so a deleted photo cannot keep answering from variants/.
  await deleteImageVariants(c.env, String(asset.stored_name), new URL(c.req.url).origin)
  await db.prepare('DELETE FROM file_assets WHERE id = ?').run([id])

  // `forced` records that the user typed the CONFIRM DELETE override past a
  // real usage count -- the one variant of this delete worth flagging later.
  await audit(c.env, user.id, user.username || null, 'delete', 'file', id, {
    original_name: asset.original_name,
    forced: usageCount > 0,
    usage: usageCount > 0 ? usageBreakdown : undefined,
  })
  c.executionCtx.waitUntil(broadcast(c.env, 'files', { action: 'delete', id }))
  return c.json(withoutUploader(user, asset))
})

export default app
