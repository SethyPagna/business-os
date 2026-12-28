-- 0347: a product that was moved between branches can be removed (soft delete) like any other.
-- 0151 refused every change of is_active on a product that a transfer record names, so more than half of a shop that once
-- moved its stock could not be removed. The record needs the product's id and row, not that it is on sale: the row stays,
-- and an undo or redo of the transfer checks stock and is_active inside its own batch. The id stays fixed, the row and the
-- received dates stay undeletable and unmovable.
--
-- PRE (read-only):  SELECT COUNT(*) AS products, SUM(is_active=1) AS on_sale FROM products;
--                   SELECT COUNT(*) AS members FROM transfer_operation_members;
--                   SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name='transfer_product_identity_update';  -- 1
-- POST:             the same values, and SELECT sql FROM sqlite_master WHERE name='transfer_product_identity_update';  -- UPDATE OF id
-- ORDER: before the Worker. The previous Worker needs no change: its removal then works for these products too.
-- RECOVERY: recreate the trigger of 0151. No row is changed by this file.
DROP TRIGGER IF EXISTS transfer_product_identity_update;
CREATE TRIGGER transfer_product_identity_update BEFORE UPDATE OF id ON products
WHEN NEW.id IS NOT OLD.id
 AND EXISTS(SELECT 1 FROM transfer_operation_members WHERE source_product_id=OLD.id OR destination_product_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'product has immutable transfer provenance'); END;
