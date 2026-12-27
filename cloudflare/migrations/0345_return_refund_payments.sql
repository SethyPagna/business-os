-- 0345: a refund names how it was paid back (owner, 27 Dec 2026): one method or several, in dollars, riel or both.
--   refund_payments  JSON list of the parts: [{"method":"ABA","amount_usd":10,"amount_khr":0,"cash":0},{"method":"Cash","amount_usd":0,"amount_khr":20500,"cash":1}].
--                    "cash" is what the method was when it was written. A part with "credit":1 paid for the goods of an exchange and never left the drawer:
--                    the new receipt carries the same amount as money in. An empty list: nothing was paid back, the return only lowered a debt.
--   refund_rate      riel per dollar the parts were counted at: the rate of the sale.
--   refund_cash_usd, refund_cash_khr  the cash parts added up, so the drawer never opens the list.
-- NULL in all four = recorded before this file, or by a page from before it: read as until now, the whole refund less owed_reduction_usd is cash in refund_currency.
-- Debt lowered (owed_reduction_usd) + the parts = total_refund_usd; less than 100 riel may be left over when riel was paid.
--
-- PRE (read-only):  SELECT COUNT(*) AS n, ROUND(SUM(total_refund_usd),4) AS usd, ROUND(SUM(owed_reduction_usd),4) AS owed FROM returns;
-- POST:             the same three values; SELECT COUNT(*) FROM returns WHERE refund_payments IS NOT NULL;  -- 0 right after apply
-- ORDER: before the Worker. The previous Worker leaves the columns NULL and never writes them.
-- RECOVERY: a Worker rolled back reads refund_currency and owed_reduction_usd, which are still written. Nothing here changes a stored row.
ALTER TABLE returns ADD COLUMN refund_payments TEXT CHECK (refund_payments IS NULL OR (json_valid(refund_payments) AND json_type(refund_payments) = 'array'));
ALTER TABLE returns ADD COLUMN refund_rate REAL CHECK (refund_rate IS NULL OR refund_rate > 0);
ALTER TABLE returns ADD COLUMN refund_cash_usd REAL CHECK (refund_cash_usd IS NULL OR refund_cash_usd >= 0);
ALTER TABLE returns ADD COLUMN refund_cash_khr REAL CHECK ((refund_cash_khr IS NULL OR refund_cash_khr >= 0)
  AND (refund_payments IS NULL) = (refund_rate IS NULL) AND (refund_payments IS NULL) = (refund_cash_usd IS NULL) AND (refund_payments IS NULL) = (refund_cash_khr IS NULL));
