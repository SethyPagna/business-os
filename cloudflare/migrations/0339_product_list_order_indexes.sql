-- 0339: four partial indexes. Two let the unfiltered product list (the till's grid, the Products page) be ordered without sorting the catalogue; two let the bell and the Dashboard warn about the
-- expiry of received dates without reading every one of them.
--
-- The list shows name families, promoted ones first, then by name or newest first. Ranking them read every active product, sorted the rows to group them and sorted the families again
-- (D1 counts the rows of a sort as rows read), and read every product a second time to learn when the next discount starts or ends: 22,885 + 8,652 rows on the read-budget catalogue.
--
--   idx_products_list_order        the active products without a parent, by name_key. name_key is lower(trim(name)) on every row (triggers of migration 0010), which is both the key and the
--                                  sort name of such a product's family, so one walk of this index is the list in order; created_at rides along for the newest-first list.
--   idx_products_discount_enabled  the products with their own discount switched on: the families that lead the list, and the next start or end of a discount.
--
-- With them the same ranking reads 8,307 rows (lib/productListOrder.ts, behind the read switch products_list_walk), and the discount boundary is read from its few products on every list.
--
-- An expiry typed on Add stock is saved on the received date, which the alerts did not read (lib/expiryAlerts.ts does):
--
--   idx_product_batches_expiry_day  the received dates that have a readable expiry, by day: only those inside the alert window are read. Plain text, no date function: a date function refuses
--                                   the text 'now' in an index, and one such row would have stopped this migration.
--   idx_products_long_expiry_alert  the few products that ask to be warned more than 30 days ahead.
--
-- PRE:  products has name_key, created_at, is_active, parent_id, discount_enabled and expiry_alert_days; product_batches has expiry_date; none of the four indexes exists.
-- POST: the four indexes exist. No table, trigger or row changes.
-- Cost: one entry per active product in the first (about 8,800 x 60 bytes, about 0.6 MB), one per discounted product in the second. A new product writes one more index row; a save that sets the name
--       (also an import row, changed or not), an activation or a change of parent rewrites it; a sale, a stock move, a price or a cost edit writes nothing here.
--       A received date saved with an expiry writes one more index row, one without writes none.
-- Deploy order: free. The Worker names idx_products_list_order only with the switch on, and answers with the sorted statement when that read fails; it names none of the others.
-- Do not run ANALYZE afterwards: the read plans are pinned without statistics.
-- RECOVERY: schema only. Full undo: DROP INDEX IF EXISTS idx_products_list_order; DROP INDEX IF EXISTS idx_products_discount_enabled;
--           DROP INDEX IF EXISTS idx_product_batches_expiry_day; DROP INDEX IF EXISTS idx_products_long_expiry_alert;

CREATE INDEX IF NOT EXISTS idx_products_list_order ON products (name_key, created_at) WHERE is_active = 1 AND parent_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_products_discount_enabled ON products (discount_enabled) WHERE discount_enabled = 1;
CREATE INDEX IF NOT EXISTS idx_product_batches_expiry_day ON product_batches (substr(expiry_date, 1, 10)) WHERE expiry_date GLOB '[12][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]*';
CREATE INDEX IF NOT EXISTS idx_products_long_expiry_alert ON products (expiry_alert_days) WHERE expiry_alert_days > 30;
