-- insert-guard-counts: one row per rule (name, n). Every n should be 0; send any other to whoever keeps the backups before a release.
-- Written by cloudflare/scripts/test-restore-asks-every-guard-pure.cjs --write. Reads products, stock, received dates, damaged stock, shifts and branches once each; writes nothing.
-- ops:min-rows 1
-- ops:max-rows 60
-- ops:max-rows-read 4000000
SELECT j.key AS name, j.value AS n FROM json_each(json_object(
  'batch_stock_insert_active_0242', (SELECT COUNT(*) FROM branch_batch_stock AS NEW WHERE (NEW.quantity<>0 AND EXISTS(SELECT 1 FROM product_batches b JOIN products p ON p.id=b.variant_product_id WHERE b.id=NEW.batch_id AND p.is_active IS NOT 1))),
  'positive_lot_require_active_insert_0154', (SELECT COUNT(*) FROM branch_batch_stock AS NEW WHERE (NEW.quantity>0) AND (NOT EXISTS (SELECT 1 FROM product_batches WHERE id=NEW.batch_id AND is_active=1))),
  'branch_stock_insert_active_0242', (SELECT COUNT(*) FROM branch_stock AS NEW WHERE (NEW.quantity<>0 AND EXISTS(SELECT 1 FROM products WHERE id=NEW.product_id AND is_active IS NOT 1))),
  'damaged_stock_insert_active_0242', (SELECT COUNT(*) FROM damaged_stock_lots AS NEW WHERE (NEW.quantity_remaining<>0 AND EXISTS(SELECT 1 FROM products WHERE id=NEW.product_id AND is_active IS NOT 1))),
  'batch_product_insert_active_0242', (SELECT COUNT(*) FROM product_batches AS NEW WHERE (EXISTS(SELECT 1 FROM products WHERE id=NEW.variant_product_id AND is_active IS NOT 1) AND EXISTS(SELECT 1 FROM branch_batch_stock WHERE batch_id=NEW.id AND quantity<>0))),
  'positive_lot_reject_inactive_insert_0154', (SELECT COUNT(*) FROM product_batches AS NEW WHERE (NEW.is_active IS NOT 1 AND EXISTS (SELECT 1 FROM branch_batch_stock WHERE batch_id=NEW.id AND quantity>0))),
  'product_insert_stock_0242', (SELECT COUNT(*) FROM products AS NEW WHERE (NEW.is_active IS NOT 1 AND (COALESCE(NEW.stock_quantity,0)<>0 OR EXISTS(SELECT 1 FROM products WHERE id=NEW.id AND stock_quantity<>0) OR EXISTS(SELECT 1 FROM branch_stock WHERE product_id=NEW.id AND quantity<>0) OR EXISTS(SELECT 1 FROM product_batches b JOIN branch_batch_stock s ON s.batch_id=b.id WHERE b.variant_product_id=NEW.id AND s.quantity<>0) OR EXISTS(SELECT 1 FROM damaged_stock_lots WHERE product_id=NEW.id AND quantity_remaining<>0)))),
  'shift_cancel_validate_insert', (SELECT COUNT(*) FROM shift_sessions AS NEW WHERE (NEW.cancelled_at IS NOT NULL AND ( NEW.cancelled_by_user_id IS NULL OR TRIM(COALESCE(NEW.cancel_reason, '')) = '' OR LENGTH(TRIM(NEW.cancel_reason)) > 500 ))),
  'shift_reopen_root_has_no_provenance', (SELECT COUNT(*) FROM shift_sessions AS NEW WHERE (NEW.parent_shift_id IS NULL AND ( NEW.reopen_reason IS NOT NULL OR NEW.reopened_by_user_id IS NOT NULL OR NEW.reopened_by_user_name IS NOT NULL ))),
  'branches_successor_branch_id_higher', (SELECT COUNT(*) FROM branches WHERE successor_branch_id > id),
  'shift_sessions_parent_shift_id_higher', (SELECT COUNT(*) FROM shift_sessions WHERE parent_shift_id > id)
)) AS j;
