-- 0327: one index in grouping order, so the stock-in invoice report groups the lots of its window straight from the index.
--
-- GET /api/suppliers/reports/stock-in-invoices groups the lots of its window by received_at, supplier id, supplier name and receiving branch.
-- With the index in that order the lot grouping (the g step) reads the window's lots once, in order, and its plan has no temporary B-tree
-- (about 29,400 rows for a year, 37,500 for all history) instead of reading them and then reading them again from a temporary sort (about 58,400 and 74,000).
-- The report's later GROUP BY over those groups (by supplier key and day) still uses temporary B-trees; they sort groups, not lots.
--
-- PRE:  product_batches has received_at, supplier_id, supplier_name, received_branch_id and received_branch_name; the index does not exist.
-- POST: the index exists. No table, trigger or row changes.
-- Cost: one entry per lot (about 37,300 x 70 bytes, 2.6 MB). A lot insert, or an update of any of those five columns, writes one more index row.
-- Rollback-safe: the Workers before 6.0.3181 never name this index and run unchanged on the new schema. Workers from 6.0.3181 on name it with INDEXED BY,
-- so roll the Worker back first, then drop the index; dropping it while such a Worker is live makes the report fail with "no such index".
-- RECOVERY: schema only. Full undo: DROP INDEX IF EXISTS idx_product_batches_invoice_groups;

CREATE INDEX IF NOT EXISTS idx_product_batches_invoice_groups ON product_batches (received_at, supplier_id, supplier_name, received_branch_id, received_branch_name);

