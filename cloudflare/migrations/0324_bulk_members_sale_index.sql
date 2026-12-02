-- 0324: find a sale's bulk-action members by sale instead of scanning action_history.
--
-- Why: the sale-records count (lib/saleRecords.ts, run for every sales list page) looks up sale_bulk_members and return_bulk_members by sale_id.
-- Their primary keys start with operation_id (and return_id), so with table statistics (ANALYZE) the planner scanned the members or action_history
-- once per sale and built automatic indexes: about 125,000 rows per page instead of about 80. Two small indexes by sale_id make the lookup a seek in both modes.
--
-- Pre and post: neither index exists before; both exist after. No table, trigger or row changes.
-- Cost: one index entry per bulk-action member row (about 50 bytes), written with the member row (bulk actions only). Production holds tens of members, so the size is a few KB.
-- Append-only, LF-only, rowid kept, generic (no client data).
-- Rollback order: roll the Worker back FIRST (a Worker from 6.0.3178 on names both indexes with INDEXED BY, so the sales list fails without them), then drop the indexes. An older Worker never names them and runs unchanged on the new schema.
-- Pinned by scripts/test-sale-records-bulk-members-index-native.cjs (the plans and the counts).
-- RECOVERY: schema only, nothing to restore. Full undo, only after the Worker is rolled back: DROP INDEX IF EXISTS idx_sale_bulk_members_sale; DROP INDEX IF EXISTS idx_return_bulk_members_sale;
--   Not recorded in d1_migrations (a partial apply): rerun migrations apply, the statements are IF NOT EXISTS.

CREATE INDEX IF NOT EXISTS idx_sale_bulk_members_sale ON sale_bulk_members (sale_id, operation_id);

CREATE INDEX IF NOT EXISTS idx_return_bulk_members_sale ON return_bulk_members (sale_id, operation_id);
