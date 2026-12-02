-- 0329: three indexes of the active products' brand, category and brand letter, so the storefront's brand list, category list and A-Z rail are each read from an index in group order.
--
-- GET /api/portal/bootstrap and GET /api/portal/catalog/meta list the brands and the categories of every active product, and the rail counts the name groups under each brand letter.
-- Each of the three statements read every active product through idx_products_active_grouped_pg and then the product row (two reads per product), and sorted the rows to group them.
-- Each index holds the expressions its statement groups and counts by, in that order, so the statement reads one index entry per product and no row: the bootstrap measured about
-- 125,700 rows and now measures about 62,000 (the first page's ranking is the rest). SQLite uses an expression index only when the statement spells the same expression, and a partial index
-- only when the statement carries the same WHERE term: routes/portal.ts spells both exactly (scripts/test-migration-0329-products-portal-facets-index-pure.cjs pins the text and the plans).
--
-- PRE:  products has brand, category, name_key and is_active; none of the three indexes exists.
-- POST: the three indexes exist. No table, trigger or row changes.
-- Cost: one entry in each index per active product with that field filled (about 8,800 x 40 bytes each, about 1 MB in all). A product insert writes up to three more index rows. An UPDATE that
-- names brand, category or name_key in its SET list rewrites the matching entries (two rows each; SQLite decides by the columns named, not by whether the value changed), so a full-row product edit
-- writes up to six more rows; a sale, a stock move or an edit that leaves those three columns out writes nothing here.
-- Deploy order: apply this migration BEFORE the Worker ships. The new Worker names all three indexes with INDEXED BY (routes/portal.ts), so without them the bootstrap and the catalog meta answer 500.
-- The Workers before this change never name the indexes and run unchanged on the new schema, so applying the migration first is safe for them.
-- RECOVERY: schema only. Roll the Worker back FIRST to a build that does not name the indexes, and only then drop them. Dropping them while the new Worker is live makes the bootstrap and the catalog meta answer 500.
-- Full undo, after that rollback: DROP INDEX IF EXISTS idx_products_portal_brands; DROP INDEX IF EXISTS idx_products_portal_categories; DROP INDEX IF EXISTS idx_products_portal_letters;

CREATE INDEX IF NOT EXISTS idx_products_portal_brands ON products (lower(trim(brand)), trim(brand)) WHERE is_active = 1 AND trim(COALESCE(brand, '')) <> '';
CREATE INDEX IF NOT EXISTS idx_products_portal_categories ON products (lower(trim(category)), trim(category)) WHERE is_active = 1 AND trim(COALESCE(category, '')) <> '';
CREATE INDEX IF NOT EXISTS idx_products_portal_letters ON products (upper(substr(trim(brand), 1, 1)), COALESCE(NULLIF(name_key, ''), CAST(id AS TEXT))) WHERE is_active = 1 AND trim(COALESCE(brand, '')) <> '';
