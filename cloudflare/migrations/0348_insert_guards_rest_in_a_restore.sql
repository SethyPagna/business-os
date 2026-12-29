-- 0348: three guards that check a new row rest while a backup is being restored.
--
-- A restore inserts rows that came to their present state by an UPDATE. These three let the UPDATE through and refuse the same row as an INSERT, so a restore stopped after it had emptied the tables:
--   sales_money_precision_insert          a sale from before the four-decimal money that was edited later keeps version 0 and has a calculated total (0161 allows it on an UPDATE)
--   returns_money_precision_insert        the same rule for returns, kept in step with sales
--   product_cost_review_insert_guard_0255 a product merged from two, whose cost still waits for a yes
--
-- Each is made again under its own name with one more condition: not while the maintenance flag holds mode 'restore' (the guard of 0124, 0268 and 0340). The rest of each condition is 0158's and 0255's,
-- word for word; scripts/test-restore-asks-every-guard-pure.cjs holds that. A new sale, return or product is checked as before.
--
-- PRE:  the three triggers exist as 0158 and 0255 made them.
-- POST: the same three triggers, each with the added condition. No row, table or index is changed.
-- Cost: none for a sale or a return that passes; the flag is one row read by its key.
-- Deploy order: before the Worker. The Worker before it restores as it did.
-- RECOVERY: drop the three triggers and run their CREATE TRIGGER statements from 0158 and 0255 again.

DROP TRIGGER IF EXISTS sales_money_precision_insert;
CREATE TRIGGER sales_money_precision_insert
BEFORE INSERT ON sales
WHEN NOT COALESCE((typeof(NEW.money_precision_version) = 'integer' AND (
    (NEW.money_precision_version = 0 AND NEW.calculated_total_usd IS NULL AND NEW.rounding_adjustment_usd = 0)
    OR (NEW.money_precision_version = 1
      AND typeof(NEW.calculated_total_usd) IN ('integer', 'real') AND NEW.calculated_total_usd BETWEEN -100000000000 AND 100000000000 AND NEW.calculated_total_usd = CAST(ROUND(NEW.calculated_total_usd * 10000) AS INTEGER) / 10000.0
      AND typeof(NEW.total_usd) IN ('integer', 'real') AND NEW.total_usd BETWEEN -100000000000 AND 100000000000 AND NEW.total_usd = CAST(ROUND(NEW.total_usd * 10000) AS INTEGER) / 10000.0
      AND typeof(NEW.rounding_adjustment_usd) IN ('integer', 'real') AND NEW.rounding_adjustment_usd BETWEEN -100000000000 AND 100000000000 AND NEW.rounding_adjustment_usd = CAST(ROUND(NEW.rounding_adjustment_usd * 10000) AS INTEGER) / 10000.0
      AND NEW.calculated_total_usd >= 0 AND NEW.total_usd >= 0
      AND CAST(ROUND(NEW.total_usd * 10000) AS INTEGER) % 100 = 0
      AND CAST(ROUND(NEW.calculated_total_usd * 10000) AS INTEGER) + CAST(ROUND(NEW.rounding_adjustment_usd * 10000) AS INTEGER) = CAST(ROUND(NEW.total_usd * 10000) AS INTEGER)
      AND ABS(CAST(ROUND(NEW.rounding_adjustment_usd * 10000) AS INTEGER)) <= 50
      AND ((CAST(ROUND(NEW.calculated_total_usd * 10000) AS INTEGER) + 50) / 100) * 100 = CAST(ROUND(NEW.total_usd * 10000) AS INTEGER)
    )
  )), 0)
  AND NOT EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance' AND json_extract(value, '$.mode') = 'restore')
BEGIN
  SELECT RAISE(ABORT, 'money_precision_invalid_sales');
END;

DROP TRIGGER IF EXISTS returns_money_precision_insert;
CREATE TRIGGER returns_money_precision_insert
BEFORE INSERT ON returns
WHEN NOT COALESCE((typeof(NEW.money_precision_version) = 'integer' AND (
    (NEW.money_precision_version = 0 AND NEW.calculated_refund_usd IS NULL AND NEW.rounding_adjustment_usd = 0)
    OR (NEW.money_precision_version = 1
      AND typeof(NEW.calculated_refund_usd) IN ('integer', 'real') AND NEW.calculated_refund_usd BETWEEN -100000000000 AND 100000000000 AND NEW.calculated_refund_usd = CAST(ROUND(NEW.calculated_refund_usd * 10000) AS INTEGER) / 10000.0
      AND typeof(NEW.total_refund_usd) IN ('integer', 'real') AND NEW.total_refund_usd BETWEEN -100000000000 AND 100000000000 AND NEW.total_refund_usd = CAST(ROUND(NEW.total_refund_usd * 10000) AS INTEGER) / 10000.0
      AND typeof(NEW.rounding_adjustment_usd) IN ('integer', 'real') AND NEW.rounding_adjustment_usd BETWEEN -100000000000 AND 100000000000 AND NEW.rounding_adjustment_usd = CAST(ROUND(NEW.rounding_adjustment_usd * 10000) AS INTEGER) / 10000.0
      AND NEW.calculated_refund_usd >= 0 AND NEW.total_refund_usd >= 0
      AND CAST(ROUND(NEW.total_refund_usd * 10000) AS INTEGER) % 100 = 0
      AND CAST(ROUND(NEW.calculated_refund_usd * 10000) AS INTEGER) + CAST(ROUND(NEW.rounding_adjustment_usd * 10000) AS INTEGER) = CAST(ROUND(NEW.total_refund_usd * 10000) AS INTEGER)
      AND ABS(CAST(ROUND(NEW.rounding_adjustment_usd * 10000) AS INTEGER)) < 100
    )
  )), 0)
  AND NOT EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance' AND json_extract(value, '$.mode') = 'restore')
BEGIN
  SELECT RAISE(ABORT, 'money_precision_invalid_returns');
END;

DROP TRIGGER IF EXISTS product_cost_review_insert_guard_0255;
CREATE TRIGGER product_cost_review_insert_guard_0255
BEFORE INSERT ON products
WHEN NEW.cost_review_key IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance' AND json_extract(value, '$.mode') = 'restore')
BEGIN
  SELECT RAISE(ABORT, 'product_cost_review_write_refused');
END;
