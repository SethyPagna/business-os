-- 0340: the order of the product list has a version the database raises itself.
--
-- The till's grid and the Products page keep the ordered list (lib/productListOrder.ts, read switch products_list_walk). Its version used to be the products version, which every save raises: a price or
-- a photo threw the order away although it cannot change it, and a writer that raised the version late (an import still running, a raise that failed) left a renamed product at its old place for a minute.
--
-- system_flags 'product_list_stamp'  one row, a random 16-hex text. Triggers on products write a new one on INSERT, on DELETE and on an UPDATE that really changes a column the order reads: the name,
-- active, the parent, the day it was made, the product's own discount, category and brand (a promotion can name one). Any writer raises it in the same write; none can forget it.
--
-- A backup restore holds the maintenance flag in mode 'restore' and the triggers stand down (the guard of 0124); it ends with a new data epoch, which is part of every kept list's key.
--
-- Two small indexes beside it hold only the expiry dates that cannot be read ("31/12/2026", "soon", 46387): the alerts show them to be checked (lib/expiryAlerts.ts) without reading every date.
--   idx_product_batches_expiry_unreadable  on received dates
--   idx_products_expiry_unreadable         on the products' own dates
--
-- PRE:  products has the columns below, product_batches has expiry_date; system_flags has no row product_list_stamp; neither index exists.
-- POST: that row, three triggers and two indexes. No product, stock or history row is changed.
-- Cost: a product created, removed or put back, renamed, moved to another parent, category or brand, or given another discount writes 1 or 2 more rows; an import writes them per product that really
--       changes one of these. A sale, a stock move, a price, a cost, a photo or a barcode writes nothing more.
--       The indexes read both tables once when they are made; afterwards only a date that cannot be read writes one row.
-- Deploy order: before the Worker that reads it. Without the row that Worker keeps the order under the products version.
-- RECOVERY: DROP TRIGGER IF EXISTS product_list_stamp_insert; DROP TRIGGER IF EXISTS product_list_stamp_delete; DROP TRIGGER IF EXISTS product_list_stamp_update;
--           DELETE FROM system_flags WHERE key = 'product_list_stamp';
--           DROP INDEX IF EXISTS idx_product_batches_expiry_unreadable; DROP INDEX IF EXISTS idx_products_expiry_unreadable;

INSERT OR IGNORE INTO system_flags (key, value) VALUES ('product_list_stamp', lower(hex(randomblob(8))));

CREATE TRIGGER IF NOT EXISTS product_list_stamp_insert AFTER INSERT ON products
WHEN NOT EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance' AND json_extract(value, '$.mode') = 'restore')
BEGIN
  UPDATE system_flags SET value = lower(hex(randomblob(8))) WHERE key = 'product_list_stamp';
END;

CREATE TRIGGER IF NOT EXISTS product_list_stamp_delete AFTER DELETE ON products
WHEN NOT EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance' AND json_extract(value, '$.mode') = 'restore')
BEGIN
  UPDATE system_flags SET value = lower(hex(randomblob(8))) WHERE key = 'product_list_stamp';
END;

CREATE TRIGGER IF NOT EXISTS product_list_stamp_update AFTER UPDATE OF id, name, name_key, is_active, parent_id, created_at,
  discount_enabled, discount_type, discount_percent, discount_amount_usd, discount_amount_khr, discount_starts_at, discount_ends_at, category, categories, brand, brands ON products
WHEN (OLD.id IS NOT NEW.id OR OLD.name IS NOT NEW.name OR OLD.name_key IS NOT NEW.name_key OR OLD.is_active IS NOT NEW.is_active OR OLD.parent_id IS NOT NEW.parent_id
    OR OLD.created_at IS NOT NEW.created_at OR OLD.discount_enabled IS NOT NEW.discount_enabled OR OLD.discount_type IS NOT NEW.discount_type OR OLD.discount_percent IS NOT NEW.discount_percent
    OR OLD.discount_amount_usd IS NOT NEW.discount_amount_usd OR OLD.discount_amount_khr IS NOT NEW.discount_amount_khr OR OLD.discount_starts_at IS NOT NEW.discount_starts_at
    OR OLD.discount_ends_at IS NOT NEW.discount_ends_at OR OLD.category IS NOT NEW.category OR OLD.categories IS NOT NEW.categories OR OLD.brand IS NOT NEW.brand OR OLD.brands IS NOT NEW.brands)
  AND NOT EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance' AND json_extract(value, '$.mode') = 'restore')
BEGIN
  UPDATE system_flags SET value = lower(hex(randomblob(8))) WHERE key = 'product_list_stamp';
END;

CREATE INDEX IF NOT EXISTS idx_product_batches_expiry_unreadable ON product_batches (variant_product_id, expiry_date) WHERE trim(expiry_date) <> '' AND (expiry_date NOT GLOB '[12][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]*' OR substr(expiry_date, 6, 2) NOT BETWEEN '01' AND '12' OR substr(expiry_date, 9, 2) NOT BETWEEN '01' AND '31');

CREATE INDEX IF NOT EXISTS idx_products_expiry_unreadable ON products (is_active) WHERE trim(expiry_date) <> '' AND (expiry_date NOT GLOB '[12][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]*' OR substr(expiry_date, 6, 2) NOT BETWEEN '01' AND '12' OR substr(expiry_date, 9, 2) NOT BETWEEN '01' AND '31');
