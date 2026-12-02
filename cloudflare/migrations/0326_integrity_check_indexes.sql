-- 0326: let the integrity check count unknown-cost lines and movements without reading the whole table.
--
-- Why: GET /api/system/verify-integrity counted sale_items with a NULL cost and inventory_movements with a NULL cost of type sale or return by scanning
-- both tables (about 38,000 and 34,000 rows read for a count that is normally 0). Each partial index below holds only the rows that match its predicate, so
-- the same COUNT reads the offending rows only. The statements are unchanged and their WHERE is exactly the index WHERE, so SQLite uses the index with and without ANALYZE.
--
-- Pre and post: neither index exists before and both exist after. No table, trigger or row changes.
-- Cost: a partial index writes an entry only when the row matches the predicate. A sale line is written with its cost snapshot (NULL only for an unknown cost), a return
-- movement with the cost of the line it returns, an import with the cost its file gives. A normal sale, return or import writes 0 extra rows, and a line or movement
-- with an unknown cost writes 1 (about 10 bytes). Setting a cost on such a row removes its entry (1 write). Production holds few or no such rows, so the size is a few KB.
-- Append-only, LF-only, rowid kept, generic (no client data).
-- Rollback: an older Worker never names either index and runs unchanged on the new schema. The new Worker does not name them either (the planner picks them), so they may be dropped at any time.
-- Pinned by scripts/test-integrity-check-cursor-pure.cjs (the plans and the counts) and scripts/test-migration-0326-integrity-check-indexes-pure.cjs (the statements).
-- RECOVERY: schema only, nothing to restore. Full undo is dropping the two indexes by name, idx_sale_items_unknown_cost and idx_inventory_movements_unknown_cost.
--   Not recorded in d1_migrations (a partial apply): rerun migrations apply, the statements are IF NOT EXISTS.

CREATE INDEX IF NOT EXISTS idx_sale_items_unknown_cost ON sale_items (id) WHERE cost_price_usd IS NULL;

CREATE INDEX IF NOT EXISTS idx_inventory_movements_unknown_cost ON inventory_movements (id) WHERE unit_cost_usd IS NULL AND movement_type IN ('sale', 'return');
