-- 0331: a covering index of the receipt lines, so the Stock-in Sessions list reads its session keys from the index alone.
--
-- GET /api/products/stock-in-sessions reads the page's session keys and the total from every receipt line (movement type add or stock_in): the key is the
-- reference id (or, for a legacy line, its date, user, branch and lot supplier) and the order is the earliest created_at of the key. No index led with the
-- type, so the read walked every movement (sales included) and measured about 79,400 rows at 33,500 movements, growing with all movements. With the index
-- the read walks only the receipt lines and takes the key columns from the index: about 53,400 rows at the same size, growing with receipts.
--
-- PRE:  inventory_movements has reference_id, created_at, user_id, branch_id, batch_id and movement_type; the index does not exist.
-- POST: the index exists. No table, trigger or row changes.
-- Cost: one entry per receipt line (about 8,400 x 45 bytes, 0.4 MB at the measured size); a sale, return, transfer or removal writes nothing to it.
-- A receipt insert, or an update of any of those five columns on a receipt line, writes one more index row.
-- Rollback-safe: Workers before this change never name the index and run unchanged on the new schema. The new Worker names it with INDEXED BY, so roll the
-- Worker back first, then drop the index; dropping it while the new Worker is live makes the list fail with "no such index".
-- RECOVERY: schema only. Full undo: DROP INDEX IF EXISTS idx_inventory_movements_receipt_key;

CREATE INDEX IF NOT EXISTS idx_inventory_movements_receipt_key ON inventory_movements (reference_id, created_at, user_id, branch_id, batch_id) WHERE movement_type IN ('add', 'stock_in');
