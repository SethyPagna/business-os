-- 0327: one index in grouping order, so the stock-in invoice report aggregates the lots without a sort.
--
-- GET /api/suppliers/reports/stock-in-invoices groups the lots of its window by received_at, supplier id, supplier name and receiving branch.
-- With the index in that order the group-by reads the window's lots once, in order (about 29,400 rows for a year, 37,500 for all history)
-- instead of reading them and then reading them again from a temporary sort (about 58,400 and 74,000).
--
-- PRE:  product_batches has received_at, supplier_id, supplier_name, received_branch_id and received_branch_name; the index does not exist.
-- POST: the index exists. No table, trigger or row changes.
-- Cost: one entry per lot (about 37,300 x 70 bytes, 2.6 MB). A lot insert, or an update of any of those five columns, writes one more index row.
-- Rollback-safe: the previous Worker never names this index and runs unchanged on the new schema.
-- RECOVERY: schema only. Full undo: DROP INDEX IF EXISTS idx_product_batches_invoice_groups;

CREATE INDEX IF NOT EXISTS idx_product_batches_invoice_groups ON product_batches (received_at, supplier_id, supplier_name, received_branch_id, received_branch_name);

