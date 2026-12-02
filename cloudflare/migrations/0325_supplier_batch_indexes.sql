-- 0325: two indexes so the supplier purchases read follows one supplier's lots instead of walking every lot.
--
-- GET /api/suppliers/:id/purchases matched a lot with "supplier_id = ? OR (supplier_id IS NULL AND lower(trim(supplier_name)) = ?)" and no index led with the supplier,
-- so the page and the totals each read every lot (about 133,000 rows at 36,870 lots).
--   idx_product_batches_supplier_received: lots by supplier and received date (the id match, already in the order the page sorts).
--   idx_product_batches_supplier_name_key: name-only lots (supplier_id IS NULL) by lower(trim(supplier_name)); the expression and both conditions are exactly the ones the read uses.
--
-- PRE:  product_batches has supplier_id, supplier_name and received_at; neither index exists.
-- POST: both indexes exist. No table, trigger or row changes.
-- Cost: one entry per lot with a supplier id, one per name-only lot (about 37,000 x 25 bytes, and a few hundred x 20 bytes). A lot insert, or an update of supplier_id, supplier_name or received_at, writes one more index row.
-- Rollback-safe: the Workers before 6.0.3174 never name these indexes and run unchanged on the new schema. Workers from 6.0.3174 on name them with INDEXED BY
-- (the purchases read, the invoice report and its supplier options), so roll the Worker back first, then drop the indexes; dropping them while such a Worker is live makes those reads fail with "no such index".
-- RECOVERY: schema only. Full undo: DROP INDEX IF EXISTS idx_product_batches_supplier_received; DROP INDEX IF EXISTS idx_product_batches_supplier_name_key;

CREATE INDEX IF NOT EXISTS idx_product_batches_supplier_received ON product_batches (supplier_id, received_at);

CREATE INDEX IF NOT EXISTS idx_product_batches_supplier_name_key ON product_batches (lower(trim(supplier_name))) WHERE supplier_id IS NULL AND supplier_name IS NOT NULL;

