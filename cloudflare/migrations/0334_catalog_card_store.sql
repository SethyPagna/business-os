-- 0334: the public catalogue ranking store (slice C1 of the F29 catalogue cards; lib/catalogCardStore.ts fills and recomputes it, no reader uses it yet).
--
-- A storefront card is a name group (a "family", key = lib/familyPagination.ts FAMILY_ROOT_KEY_SQL). This store holds only what decides WHICH families are on a page and in
-- WHAT ORDER; it never holds a name, a price or an image that a page shows (a page still reads its product rows from products by key). It is DERIVED: written only by the
-- fill and the recompute of lib/catalogCardStore.ts, never by a request and never by a user write, and rebuilt from products at any time. No private field enters it.
--
--   catalog_card_families  one row per family that has at least one LISTED row: the family's name, brand and category sort keys, highest price, and whether a promotion rule could reach it.
--   catalog_card_segments  one row per family x brand x category x rail key, over the LISTED rows only (every active row in show mode; an active row above its out level in hide
--                          mode, so a sold-out row of hide mode has no segment and no reader can list its brand, category or name): every filter of the storefront is a predicate on a
--                          segment, so every aggregate stays exact under a filter. promo = 1 when a row of the segment has discount_enabled = 1 or a multi-value brands / categories
--                          that is not just its primary value.
--   catalog_card_groups    exact family counts per group of the brand and category views, kept by the triggers below (never by the writer).
--   catalog_card_rail      the unfiltered letter rail: distinct rail keys per initial, kept by the triggers below.
--   catalog_card_dirty     families a writer touched since their last recompute (claim 0 = waiting, otherwise the claim generation); the mark triggers on products are a later migration.
--
-- The count triggers follow the rows of the store inside the statement that changes them, so a recompute cannot leave a count behind. The state of the store (epoch, kernel, mode,
-- status) is one system_flags row, catalog_cards_state, written by the code, not by this migration.
--
-- The tables keep their rowid (no WITHOUT ROWID): backups and the d1 table census rely on it. LF-only, trigger bodies included. Derived data: not in backups (see
-- test-backup-tables-completeness-pure.cjs). Every integer column carries CHECK (typeof(col) = 'integer'); family_name and price_max carry no affinity on purpose, so the aggregates
-- pass through untouched (a NULL name stays NULL, a price stays the number it was).
--
-- Eight indexes plus five unique keys, each read by a statement of lib/catalogCardStore.ts or by a later reader of the design: idx_ccf_brand, idx_ccf_category, idx_ccf_name and
-- idx_ccf_promo give the four orders of the families; idx_ccs_brand, idx_ccs_category and idx_ccs_initial serve the filters and the rail; idx_ccd_claim (claim, family_key) is what the
-- recompute claims and reads its keys by, so claiming N families costs about N index entries however long the dirty table is.
--
-- The count triggers follow INSERT, DELETE and the UPDATE of the group columns of a family only. Two guards keep every other statement from corrupting them silently: an UPDATE that
-- names a key column of a segment (family_key, brand_norm, category_norm, name_key, initial) or the family_key of a family aborts. INSERT OR REPLACE cannot be guarded here (SQLite
-- runs no delete trigger for a replaced row while recursive_triggers is off, D1's default): no statement of the code uses it, pinned by test-migration-0334-catalog-card-store-pure.cjs.
--
-- PRE:  none of the five tables, eight indexes or seven triggers exists.
-- POST: the five tables, eight indexes and seven triggers exist, empty. No existing table, trigger or row changes.
-- RECOVERY: DROP TABLE catalog_card_dirty, catalog_card_rail, catalog_card_groups, catalog_card_segments, catalog_card_families (their indexes and triggers go with them). Workers
--       before this change never name them; the new Worker writes them only behind the read switch catalog_cards, so switch it off first, then drop the tables.
CREATE TABLE IF NOT EXISTS catalog_card_families (
  id INTEGER PRIMARY KEY,
  family_key TEXT NOT NULL UNIQUE,
  family_name,
  brand_sort TEXT NOT NULL,
  category_sort TEXT NOT NULL,
  price_max,
  promo_candidate INTEGER NOT NULL DEFAULT 0 CHECK (typeof(promo_candidate) = 'integer'),
  segments INTEGER NOT NULL CHECK (typeof(segments) = 'integer')
);
CREATE INDEX IF NOT EXISTS idx_ccf_brand ON catalog_card_families(brand_sort, family_name, family_key);
CREATE INDEX IF NOT EXISTS idx_ccf_category ON catalog_card_families(category_sort, family_name, family_key);
CREATE INDEX IF NOT EXISTS idx_ccf_name ON catalog_card_families(family_name, family_key);
CREATE INDEX IF NOT EXISTS idx_ccf_promo ON catalog_card_families(brand_sort, family_name, family_key) WHERE promo_candidate = 1;
CREATE TABLE IF NOT EXISTS catalog_card_segments (
  id INTEGER PRIMARY KEY,
  family_key TEXT NOT NULL,
  brand_norm TEXT NOT NULL,
  category_norm TEXT NOT NULL,
  name_key TEXT NOT NULL,
  initial TEXT NOT NULL,
  family_name,
  price_max,
  rows_n INTEGER NOT NULL CHECK (typeof(rows_n) = 'integer'),
  promo INTEGER NOT NULL DEFAULT 0 CHECK (typeof(promo) = 'integer'),
  UNIQUE (family_key, brand_norm, category_norm, name_key)
);
CREATE INDEX IF NOT EXISTS idx_ccs_brand ON catalog_card_segments(brand_norm, family_key);
CREATE INDEX IF NOT EXISTS idx_ccs_category ON catalog_card_segments(category_norm, family_key);
CREATE INDEX IF NOT EXISTS idx_ccs_initial ON catalog_card_segments(initial, name_key);
CREATE TABLE IF NOT EXISTS catalog_card_groups (
  id INTEGER PRIMARY KEY,
  view TEXT NOT NULL,
  group_sort TEXT NOT NULL,
  families INTEGER NOT NULL CHECK (typeof(families) = 'integer'),
  UNIQUE (view, group_sort)
);
CREATE TABLE IF NOT EXISTS catalog_card_rail (
  id INTEGER PRIMARY KEY,
  initial TEXT NOT NULL UNIQUE,
  keys INTEGER NOT NULL CHECK (typeof(keys) = 'integer')
);
CREATE TABLE IF NOT EXISTS catalog_card_dirty (
  id INTEGER PRIMARY KEY,
  family_key TEXT NOT NULL UNIQUE,
  claim INTEGER NOT NULL DEFAULT 0 CHECK (typeof(claim) = 'integer')
);
CREATE INDEX IF NOT EXISTS idx_ccd_claim ON catalog_card_dirty(claim, family_key);
CREATE TRIGGER IF NOT EXISTS catalog_card_groups_family_insert AFTER INSERT ON catalog_card_families
BEGIN
  INSERT INTO catalog_card_groups(view, group_sort, families) VALUES ('brand', NEW.brand_sort, 1) ON CONFLICT(view, group_sort) DO UPDATE SET families = families + 1;
  INSERT INTO catalog_card_groups(view, group_sort, families) VALUES ('category', NEW.category_sort, 1) ON CONFLICT(view, group_sort) DO UPDATE SET families = families + 1;
END;
CREATE TRIGGER IF NOT EXISTS catalog_card_groups_family_delete AFTER DELETE ON catalog_card_families
BEGIN
  UPDATE catalog_card_groups SET families = families - 1 WHERE view = 'brand' AND group_sort = OLD.brand_sort;
  UPDATE catalog_card_groups SET families = families - 1 WHERE view = 'category' AND group_sort = OLD.category_sort;
  DELETE FROM catalog_card_groups WHERE view IN ('brand', 'category') AND group_sort IN (OLD.brand_sort, OLD.category_sort) AND families <= 0;
END;
CREATE TRIGGER IF NOT EXISTS catalog_card_groups_family_move AFTER UPDATE OF brand_sort, category_sort ON catalog_card_families
WHEN OLD.brand_sort IS NOT NEW.brand_sort OR OLD.category_sort IS NOT NEW.category_sort
BEGIN
  UPDATE catalog_card_groups SET families = families - 1 WHERE (view = 'brand' AND group_sort = OLD.brand_sort AND OLD.brand_sort IS NOT NEW.brand_sort) OR (view = 'category' AND group_sort = OLD.category_sort AND OLD.category_sort IS NOT NEW.category_sort);
  INSERT INTO catalog_card_groups(view, group_sort, families) SELECT 'brand', NEW.brand_sort, 1 WHERE OLD.brand_sort IS NOT NEW.brand_sort ON CONFLICT(view, group_sort) DO UPDATE SET families = families + 1;
  INSERT INTO catalog_card_groups(view, group_sort, families) SELECT 'category', NEW.category_sort, 1 WHERE OLD.category_sort IS NOT NEW.category_sort ON CONFLICT(view, group_sort) DO UPDATE SET families = families + 1;
  DELETE FROM catalog_card_groups WHERE view IN ('brand', 'category') AND group_sort IN (OLD.brand_sort, OLD.category_sort) AND families <= 0;
END;
CREATE TRIGGER IF NOT EXISTS catalog_card_rail_segment_insert AFTER INSERT ON catalog_card_segments
WHEN NEW.brand_norm <> '' AND NOT EXISTS (SELECT 1 FROM catalog_card_segments s WHERE s.initial = NEW.initial AND s.name_key = NEW.name_key AND s.brand_norm <> '' AND s.id <> NEW.id)
BEGIN
  INSERT INTO catalog_card_rail(initial, keys) VALUES (NEW.initial, 1) ON CONFLICT(initial) DO UPDATE SET keys = keys + 1;
END;
CREATE TRIGGER IF NOT EXISTS catalog_card_rail_segment_delete AFTER DELETE ON catalog_card_segments
WHEN OLD.brand_norm <> '' AND NOT EXISTS (SELECT 1 FROM catalog_card_segments s WHERE s.initial = OLD.initial AND s.name_key = OLD.name_key AND s.brand_norm <> '')
BEGIN
  UPDATE catalog_card_rail SET keys = keys - 1 WHERE initial = OLD.initial;
  DELETE FROM catalog_card_rail WHERE initial = OLD.initial AND keys <= 0;
END;
CREATE TRIGGER IF NOT EXISTS catalog_card_segments_key_immutable BEFORE UPDATE OF family_key, brand_norm, category_norm, name_key, initial ON catalog_card_segments
BEGIN
  SELECT RAISE(ABORT, 'catalog_card_segments key columns are immutable');
END;
CREATE TRIGGER IF NOT EXISTS catalog_card_families_key_immutable BEFORE UPDATE OF family_key ON catalog_card_families
BEGIN
  SELECT RAISE(ABORT, 'catalog_card_families.family_key is immutable');
END;
