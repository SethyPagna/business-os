// The organization's name/slug must be CONFIGURED, and must stay configured.
//
// Reported: "the lock organization is LeangCosmetics not Business OS" -- and,
// more importantly, "why whenever you fix it gets broken again and again".
//
// Those were the same bug. lib/coreDataInvariants.ts hardcoded
//
//   const orgName = 'Business OS'
//   ...
//   UPDATE organizations SET name = @name ... WHERE id = @id
//
// and ensureCoreDataInvariants runs on request. Renaming the organization in
// the database worked, and then the very next request renamed it straight
// back. No one was undoing the fix; the code was.
//
// The two properties that keep it fixed:
//   1. the configured identity wins and is written through
//   2. an EXISTING row carrying the old identity is adopted and renamed in
//      place -- never left behind while a second organization is inserted
//      beside it, which would put a real choice on the login screen of a
//      deployment that is supposed to be pinned to one
//
// Run: node scripts/test-org-identity-pure.cjs

const assert = require('assert')
const Database = require('better-sqlite3')

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`PASS ${name}`)
}

// Mirrors coreDataInvariants' PREVIOUS_IDENTITIES: every prior identity the
// production row may still carry, so a newly configured slug adopts and
// renames it in place instead of inserting a second, empty organization.
const PREVIOUS_IDENTITIES = [
  { slug: 'leangcosmetics', publicId: 'org_leangcosmetics' },
  { slug: 'business-os', publicId: 'org_business_os' },
  { slug: 'leang-cosmetics', publicId: 'leang-cosmetics' },
]

// Mirrors ensureCoreDataInvariants' organization half.
function resolveIdentity(env) {
  const orgName = String(env.BUSINESS_OS_ORGANIZATION_NAME || '').trim() || 'Business OS'
  const orgSlug = String(env.BUSINESS_OS_ORGANIZATION_SLUG || '').trim().toLowerCase() || 'business-os'
  const publicId = `org_${orgSlug.replace(/-/g, '_')}`
  return { orgName, orgSlug, publicId }
}

function ensureOrganization(db, env) {
  const { orgName, orgSlug, publicId } = resolveIdentity(env)
  const prevIdPlaceholders = PREVIOUS_IDENTITIES.map((_, i) => `:previousId${i}`).join(', ')
  const prevSlugPlaceholders = PREVIOUS_IDENTITIES.map((_, i) => `:previousSlug${i}`).join(', ')
  const prevParams = {}
  PREVIOUS_IDENTITIES.forEach(({ slug, publicId: pid }, i) => {
    prevParams[`previousId${i}`] = pid
    prevParams[`previousSlug${i}`] = slug
  })
  const existing = db.prepare(`
    SELECT id FROM organizations
    WHERE public_id = :publicId OR slug = :slug
       OR public_id IN (${prevIdPlaceholders}) OR slug IN (${prevSlugPlaceholders})
    ORDER BY CASE WHEN public_id = :publicId THEN 0 WHEN slug = :slug THEN 1 ELSE 2 END,
             CASE WHEN EXISTS (SELECT 1 FROM users u WHERE u.organization_id = organizations.id) THEN 0 ELSE 1 END,
             id ASC
    LIMIT 1
  `).get({ publicId, slug: orgSlug, ...prevParams })

  if (existing) {
    db.prepare(`
      UPDATE organizations
      SET name = :name, slug = :slug, public_id = :publicId, is_active = 1, setup_enabled = 0
      WHERE id = :id
    `).run({ name: orgName, slug: orgSlug, publicId, id: existing.id })
    return existing.id
  }
  const info = db.prepare(
    'INSERT INTO organizations (name, slug, public_id, is_active, setup_enabled) VALUES (?, ?, ?, 1, 0)',
  ).run(orgName, orgSlug, publicId)
  return info.lastInsertRowid
}

function freshDb(rows = []) {
  const db = new Database(':memory:')
  db.exec(`CREATE TABLE organizations (
    id INTEGER PRIMARY KEY, name TEXT, slug TEXT, public_id TEXT,
    is_active INTEGER DEFAULT 1, setup_enabled INTEGER DEFAULT 0
  )`)
  db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, organization_id INTEGER)')
  const ins = db.prepare('INSERT INTO organizations (id, name, slug, public_id) VALUES (@id, @name, @slug, @public_id)')
  for (const { users, ...r } of rows) {
    ins.run(r)
    if (users) db.prepare('INSERT INTO users (organization_id) VALUES (?)').run(r.id)
  }
  return db
}

const LEGACY_ROW = { id: 1, name: 'Business OS', slug: 'business-os', public_id: 'org_business_os' }
const CONFIGURED = {
  BUSINESS_OS_ORGANIZATION_NAME: 'LeangCosmetics',
  BUSINESS_OS_ORGANIZATION_SLUG: 'leangcosmetics',
}

// --- the reported bug --------------------------------------------------

check('an existing "Business OS" row is RENAMED in place, not duplicated', () => {
  const db = freshDb([LEGACY_ROW])
  ensureOrganization(db, CONFIGURED)
  const all = db.prepare('SELECT id, name, slug, public_id FROM organizations').all()
  assert.strictEqual(all.length, 1, 'must not insert a second organization beside the old one')
  assert.deepStrictEqual(all[0], {
    id: 1, name: 'LeangCosmetics', slug: 'leangcosmetics', public_id: 'org_leangcosmetics',
  })
  db.close()
})

check('the rename STICKS across repeated runs -- the actual regression', () => {
  // This is the whole point. The old code re-applied 'Business OS' on every
  // invocation, so the name reverted on the next request after any fix.
  const db = freshDb([LEGACY_ROW])
  for (let i = 0; i < 5; i += 1) ensureOrganization(db, CONFIGURED)
  const row = db.prepare('SELECT name, slug FROM organizations WHERE id = 1').get()
  assert.strictEqual(row.name, 'LeangCosmetics', 'the name must not revert on a later run')
  assert.strictEqual(row.slug, 'leangcosmetics')
  db.close()
})

check('a leangcosmetics row is RENAMED to leangbeauty in place, not duplicated', () => {
  // The Aug 28 2026 rename. Production's single row is
  // LeangCosmetics/leangcosmetics; configuring leangbeauty must adopt and
  // rename THAT row, never insert a second empty organization beside it.
  const db = freshDb([{ id: 1, name: 'LeangCosmetics', slug: 'leangcosmetics', public_id: 'org_leangcosmetics' }])
  ensureOrganization(db, { BUSINESS_OS_ORGANIZATION_NAME: 'LeangBeauty', BUSINESS_OS_ORGANIZATION_SLUG: 'leangbeauty' })
  const all = db.prepare('SELECT id, name, slug, public_id FROM organizations').all()
  assert.strictEqual(all.length, 1, 'must not insert a second organization for the new name')
  assert.deepStrictEqual(all[0], { id: 1, name: 'LeangBeauty', slug: 'leangbeauty', public_id: 'org_leangbeauty' })
  db.close()
})

check('a database seeded by 0030 before 22 Oct 2026 is adopted and renamed in place', () => {
  // 0030 used to seed every new database as Leang Cosmetics / leang-cosmetics. A
  // deployment with another slug must rename that row, never add a second one.
  const db = freshDb([{ id: 1, name: 'Leang Cosmetics', slug: 'leang-cosmetics', public_id: 'leang-cosmetics' }])
  ensureOrganization(db, { BUSINESS_OS_ORGANIZATION_NAME: 'Example Shop', BUSINESS_OS_ORGANIZATION_SLUG: 'example-shop' })
  const all = db.prepare('SELECT id, name, slug, public_id FROM organizations').all()
  assert.deepStrictEqual(all, [{ id: 1, name: 'Example Shop', slug: 'example-shop', public_id: 'org_example_shop' }])
  db.close()
})

check('production: the configured leangbeauty row is kept and a stray old-seed row is left alone', () => {
  const production = { id: 2, name: 'LeangBeauty', slug: 'leangbeauty', public_id: 'org_leangbeauty' }
  const stray = { id: 1, name: 'Leang Cosmetics', slug: 'leang-cosmetics', public_id: 'leang-cosmetics' }
  const leang = { BUSINESS_OS_ORGANIZATION_NAME: 'LeangBeauty', BUSINESS_OS_ORGANIZATION_SLUG: 'leangbeauty' }
  for (const rows of [[production], [stray, production]]) {
    const db = freshDb(rows)
    assert.strictEqual(Number(ensureOrganization(db, leang)), 2, 'the configured row wins over every previous identity')
    assert.deepStrictEqual(db.prepare('SELECT id, name, slug, public_id FROM organizations ORDER BY id').all(), rows)
    db.close()
  }
})

const OLD_SEED = { id: 1, name: 'Leang Cosmetics', slug: 'leang-cosmetics', public_id: 'leang-cosmetics' }
const NEUTRAL_SEED = { id: 1, name: 'Business OS', slug: 'business-os', public_id: 'org_business_os' }
const EXAMPLE = { BUSINESS_OS_ORGANIZATION_NAME: 'Example Shop', BUSINESS_OS_ORGANIZATION_SLUG: 'example-shop' }

check('two previous-identity rows and no configured row: the one that owns the users is adopted, either id order', () => {
  // State of a database created before 22 Oct 2026: 0030 seeded an empty row (id 1) and the runtime later
  // created 'business-os' (id 2) which holds the users and the group.
  for (const rows of [
    [OLD_SEED, { id: 2, name: 'Business OS', slug: 'business-os', public_id: 'org_business_os', users: true }],
    [{ ...OLD_SEED, users: true }, { id: 2, name: 'Business OS', slug: 'business-os', public_id: 'org_business_os' }],
  ]) {
    const db = freshDb(rows)
    const owner = rows.find((r) => r.users).id
    assert.strictEqual(Number(ensureOrganization(db, EXAMPLE)), owner, 'the row with users is the one that is renamed')
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM organizations WHERE slug = ?').get('example-shop').n, 1)
    db.close()
  }
})

check('two previous-identity rows, none with users: the lowest id is adopted', () => {
  const db = freshDb([OLD_SEED, { id: 2, name: 'Business OS', slug: 'business-os', public_id: 'org_business_os' }])
  assert.strictEqual(Number(ensureOrganization(db, EXAMPLE)), 1)
  db.close()
})

check('production unchanged: the configured row wins even when a previous-identity row owns the users', () => {
  const production = { id: 2, name: 'LeangBeauty', slug: 'leangbeauty', public_id: 'org_leangbeauty' }
  const db = freshDb([{ ...OLD_SEED, users: true }, production])
  assert.strictEqual(Number(ensureOrganization(db, { BUSINESS_OS_ORGANIZATION_NAME: 'LeangBeauty', BUSINESS_OS_ORGANIZATION_SLUG: 'leangbeauty' })), 2)
  db.close()
})

check('a database created before the change (old seed) and one created after (neutral seed) both end as one renamed row', () => {
  for (const seed of [OLD_SEED, NEUTRAL_SEED]) {
    const db = freshDb([seed])
    ensureOrganization(db, EXAMPLE)
    assert.deepStrictEqual(db.prepare('SELECT id, slug, public_id FROM organizations').all(), [{ id: 1, slug: 'example-shop', public_id: 'org_example_shop' }])
    db.close()
  }
})

check('slug and public_id move with the name, so the login pin can match', () => {
  // Renaming only the NAME would leave slug 'business-os', so
  // BUSINESS_OS_ORGANIZATION_SLUG would still match nothing and
  // routes/organizations.ts's pin would go on falling back to first-by-id.
  const db = freshDb([LEGACY_ROW])
  ensureOrganization(db, CONFIGURED)
  const row = db.prepare('SELECT slug, public_id FROM organizations WHERE id = 1').get()
  assert.strictEqual(row.slug, CONFIGURED.BUSINESS_OS_ORGANIZATION_SLUG)
  assert.strictEqual(row.public_id, 'org_leangcosmetics')
  db.close()
})

// --- defaults and edge cases ------------------------------------------

check('an unconfigured deployment keeps the historical identity exactly', () => {
  const db = freshDb([])
  ensureOrganization(db, {})
  const row = db.prepare('SELECT name, slug, public_id FROM organizations').get()
  assert.deepStrictEqual(row, { name: 'Business OS', slug: 'business-os', public_id: 'org_business_os' })
  db.close()
})

check('a fresh database seeds the CONFIGURED identity, not the default', () => {
  const db = freshDb([])
  ensureOrganization(db, CONFIGURED)
  const row = db.prepare('SELECT name, slug, public_id FROM organizations').get()
  assert.deepStrictEqual(row, { name: 'LeangCosmetics', slug: 'leangcosmetics', public_id: 'org_leangcosmetics' })
  db.close()
})

check('re-running against an ALREADY-configured row is a no-op', () => {
  const db = freshDb([{ id: 1, name: 'LeangCosmetics', slug: 'leangcosmetics', public_id: 'org_leangcosmetics' }])
  ensureOrganization(db, CONFIGURED)
  const all = db.prepare('SELECT id, name, slug FROM organizations').all()
  assert.strictEqual(all.length, 1)
  assert.strictEqual(all[0].name, 'LeangCosmetics')
  db.close()
})

check('the configured row is preferred when both it and a legacy row exist', () => {
  const db = freshDb([
    LEGACY_ROW,
    { id: 2, name: 'LeangCosmetics', slug: 'leangcosmetics', public_id: 'org_leangcosmetics' },
  ])
  const id = ensureOrganization(db, CONFIGURED)
  assert.strictEqual(Number(id), 2, 'must adopt the configured row, not the lower-id legacy one')
  db.close()
})

check('slug is lower-cased and trimmed, and public_id is derived from it', () => {
  const db = freshDb([])
  ensureOrganization(db, { BUSINESS_OS_ORGANIZATION_SLUG: '  Leang-Cosmetics  ', BUSINESS_OS_ORGANIZATION_NAME: ' Leang ' })
  const row = db.prepare('SELECT name, slug, public_id FROM organizations').get()
  assert.strictEqual(row.slug, 'leang-cosmetics')
  assert.strictEqual(row.public_id, 'org_leang_cosmetics', 'hyphens become underscores in public_id')
  assert.strictEqual(row.name, 'Leang', 'name is trimmed')
  db.close()
})

check('a blank config value falls back rather than writing an empty name', () => {
  const db = freshDb([])
  ensureOrganization(db, { BUSINESS_OS_ORGANIZATION_NAME: '   ', BUSINESS_OS_ORGANIZATION_SLUG: '' })
  const row = db.prepare('SELECT name, slug FROM organizations').get()
  assert.strictEqual(row.name, 'Business OS')
  assert.strictEqual(row.slug, 'business-os')
  db.close()
})

// --- source guard ------------------------------------------------------

const fs = require('fs')
const path = require('path')
const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'coreDataInvariants.ts'), 'utf8')

check('the PREVIOUS_IDENTITIES mirror above equals the list in coreDataInvariants.ts', () => {
  const block = /const PREVIOUS_IDENTITIES = \[([\s\S]*?)\]/.exec(src)
  assert.ok(block, 'PREVIOUS_IDENTITIES not found in coreDataInvariants.ts')
  const entries = [...block[1].matchAll(/\{ slug: '([^']+)', publicId: '([^']+)' \}/g)].map((m) => ({ slug: m[1], publicId: m[2] }))
  assert.deepStrictEqual(entries, PREVIOUS_IDENTITIES)
})

check('the ORDER BY of the adoption query in coreDataInvariants.ts is the one mirrored above', () => {
  const m = /ORDER BY CASE WHEN public_id = @publicId THEN 0 WHEN slug = @slug THEN 1 ELSE 2 END,\s*CASE WHEN EXISTS \(SELECT 1 FROM users u WHERE u\.organization_id = organizations\.id\) THEN 0 ELSE 1 END,\s*id ASC/.exec(src)
  assert.ok(m, 'adoption order: configured identity, then the row that owns users, then lowest id')
  assert.doesNotMatch(src, /most\s+recent first/, 'the comment must not claim an order the SQL does not have')
})

check('coreDataInvariants no longer hardcodes the organization name', () => {
  assert.doesNotMatch(
    src,
    /const orgName = 'Business OS'/,
    "the name must come from env, or renaming the organization silently reverts again",
  )
  assert.match(src, /env\.BUSINESS_OS_ORGANIZATION_NAME/)
  assert.match(src, /env\.BUSINESS_OS_ORGANIZATION_SLUG/)
})

console.log(`\n${passed} organization-identity checks passed`)
