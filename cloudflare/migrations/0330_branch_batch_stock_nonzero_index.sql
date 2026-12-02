-- 0330: a partial index of the lots that hold stock, so a question "which lots are not at zero" reads those rows only.
--
-- GET /api/products/zero-quantity-candidates must know every product that has a lot with a non-zero branch quantity. `quantity <> 0` cannot be seeked in an
-- ordinary index, so the read walked all of branch_batch_stock (about 49,000 rows) to find about 4,000. With this index it reads those 4,000 entries:
-- the request measured about 133,000 rows and now measures about 48,600 (the products, their branch stock rows and last movements make up the rest).
--
-- PRE:  branch_batch_stock has batch_id and quantity; the index does not exist.
-- POST: the index exists. No table, trigger or row changes.
-- Cost: one entry per non-zero lot row (about 4,000 x 16 bytes). A lot quantity change writes one index row only when it moves the quantity to or from zero
-- or changes it while non-zero; a sale that leaves a lot non-zero updates one entry, one that empties it removes the entry, a stock-in into a new lot adds one.
-- Rollback-safe: Workers before this change never name the index and run unchanged on the new schema. The new Worker names it with INDEXED BY, so roll the
-- Worker back first, then drop the index; dropping it while the new Worker is live makes the candidates list fail with "no such index".
-- RECOVERY: schema only. Full undo: DROP INDEX IF EXISTS idx_branch_batch_stock_nonzero;

CREATE INDEX IF NOT EXISTS idx_branch_batch_stock_nonzero ON branch_batch_stock (batch_id) WHERE quantity <> 0;
