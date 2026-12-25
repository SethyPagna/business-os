-- count-by-date-evidence: how far a count typed by received date can differ from
-- the whole product, as one row of counts (read-only, no names).
--   pairs_two_or_more_dates             product-branch pairs with two or more stocked active dates (rows
--                                       that can show a count of some dates against the whole product)
--   pairs_over_count_cap                pairs with more stocked dates than one count carries on Paid
--                                       (planTier inventoryCheckLotLinesPerProduct = 100; Free carries 50)
--   pairs_over_50_dates                 pairs with more than 50 active dates that have a row at the branch,
--                                       empty ones included
--   rows_over_list_date_limit           products whose list row holds more dates than it carries on Paid
--                                       (planTier productListLotsPerRow = 50; Free carries 20), by the list's
--                                       rule: active dates with any branch row, empty and other branches' too
--   pairs_dates_not_branch             pairs with a stocked active date whose active dates do not add
--                                       up to branch_stock (either direction)
--   waiting_dated_counts_not_branch     items of a waiting count (session or approval) typed by date, the
--                                       newest of their product, whose shown figures do not add up to
--                                       the branch quantity now
--   zero_and_raised_pairs_60d           (count, product) of the last 60 days with one line counted above
--                                       shown and another counted 0 with shown above 0
--   date_sets_from_count_60d / date_sets_products_60d
--                                       audit stock_set of one received date (setScope lot) with the count
--                                       page's reason, English or Khmer: the count window and the Set
--                                       offered after an approval write the same record
-- Counts only; values stay in the encrypted file.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 500000
WITH pairs AS MATERIALIZED (
  SELECT pb.variant_product_id AS product_id, bbs.branch_id AS branch_id, SUM(bbs.quantity) AS dates_qty,
    SUM(bbs.quantity > 0) AS stocked, COUNT(*) AS dates
  FROM branch_batch_stock bbs
  JOIN product_batches pb ON pb.id = bbs.batch_id
  WHERE pb.is_active = 1
  GROUP BY pb.variant_product_id, bbs.branch_id
),
long_rows AS MATERIALIZED (
  SELECT pb.variant_product_id AS product_id
  FROM branch_batch_stock bbs
  JOIN product_batches pb ON pb.id = bbs.batch_id
  WHERE pb.is_active = 1
  GROUP BY pb.variant_product_id
  HAVING COUNT(DISTINCT pb.id) > 50
),
waiting_sessions AS MATERIALIZED (
  SELECT s.id AS session_id FROM inventory_check_sessions s WHERE s.status = 'closed' AND s.approval_state = 'waiting'
  UNION
  SELECT a.session_id FROM inventory_check_approvals a WHERE a.status = 'pending'
),
waiting AS MATERIALIZED (
  SELECT i.product_id, i.branch_id, SUM(l.seen_quantity) AS shown
  FROM waiting_sessions w
  JOIN inventory_check_items i ON i.session_id = w.session_id
  JOIN inventory_check_lot_lines l ON l.session_id = i.session_id AND l.product_id = i.product_id AND l.scope = 'lot'
  WHERE NOT EXISTS (SELECT 1 FROM inventory_check_items x INDEXED BY inventory_check_items_product_latest
    JOIN inventory_check_sessions xs ON xs.id = x.session_id AND xs.status = 'closed'
    WHERE x.product_id = i.product_id AND x.branch_id = i.branch_id AND x.state <> 'unstarted' AND x.updated_at > i.updated_at)
  GROUP BY i.session_id, i.product_id, i.branch_id
),
raised AS MATERIALIZED (
  SELECT l.session_id, l.product_id
  FROM inventory_check_lot_lines l
  WHERE l.scope = 'lot' AND julianday(l.created_at) >= julianday('now', '-60 days')
  GROUP BY l.session_id, l.product_id
  HAVING SUM(l.counted_quantity > l.seen_quantity) > 0 AND SUM(l.counted_quantity = 0 AND l.seen_quantity > 0) > 0
),
sets AS MATERIALIZED (
  SELECT a.entity_id AS product_id
  FROM audit_logs a
  WHERE a.action = 'stock_set' AND a.created_at >= datetime('now', '-60 days') AND json_valid(a.details)
    AND json_extract(a.details, '$.setScope') = 'lot'
    AND json_extract(a.details, '$.reason') IN ('Inventory check', 'ការរាប់ស្តុក')
)
SELECT
  (SELECT COUNT(*) FROM pairs WHERE stocked >= 2) AS pairs_two_or_more_dates,
  (SELECT COUNT(*) FROM pairs WHERE stocked > 100) AS pairs_over_count_cap,
  (SELECT COUNT(*) FROM pairs WHERE dates > 50) AS pairs_over_50_dates,
  (SELECT COUNT(*) FROM long_rows) AS rows_over_list_date_limit,
  (SELECT COUNT(*) FROM pairs p LEFT JOIN branch_stock b ON b.product_id = p.product_id AND b.branch_id = p.branch_id
     WHERE p.stocked > 0 AND ABS(p.dates_qty - COALESCE(b.quantity, 0)) > 0.000000001) AS pairs_dates_not_branch,
  (SELECT COUNT(*) FROM waiting w LEFT JOIN branch_stock b ON b.product_id = w.product_id AND b.branch_id = w.branch_id
     WHERE ABS(w.shown - COALESCE(b.quantity, 0)) > 0.000000001) AS waiting_dated_counts_not_branch,
  (SELECT COUNT(*) FROM raised) AS zero_and_raised_pairs_60d,
  (SELECT COUNT(*) FROM sets) AS date_sets_from_count_60d,
  (SELECT COUNT(DISTINCT product_id) FROM sets) AS date_sets_products_60d
