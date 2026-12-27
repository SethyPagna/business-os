-- sale-contact-details-census-20261227: how many sales were made before their customer's phone or address was changed, or were moved by a merge of customers (counts only, no names, no numbers).
-- Until 28 Dec 2026 such a change was also written into those sales. Merges are in the history for good; edits only as far back as the history of contact edits reaches, so the edit counts are a lower bound.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 900000
WITH edits AS (
  SELECT CAST(a.entity_id AS INTEGER) AS id, MAX(a.created_at) AS changed_at, COUNT(*) AS n
  FROM audit_logs a
  WHERE a.entity='customer' AND a.action='update' AND json_valid(a.old_value)
    AND (json_type(a.old_value,'$.phone') IS NOT NULL OR json_type(a.old_value,'$.address') IS NOT NULL)
    AND NOT (json_valid(a.details) AND json_extract(a.details,'$.source') IS NOT NULL)
  GROUP BY CAST(a.entity_id AS INTEGER)
), merges AS (
  SELECT COALESCE(json_array_length(a.old_value,'$.moved.sales'),0) AS moved
  FROM audit_logs a WHERE a.entity='customer' AND a.action='merge' AND json_valid(a.old_value)
)
SELECT
  (SELECT COALESCE(SUM(n),0) FROM edits) AS edits_in_history,
  (SELECT COUNT(*) FROM edits) AS customers_edited,
  (SELECT COUNT(*) FROM edits e JOIN sales s ON s.customer_id=e.id WHERE s.created_at<e.changed_at) AS sales_older_than_an_edit,
  (SELECT COUNT(*) FROM merges) AS merges,
  (SELECT COALESCE(SUM(moved),0) FROM merges) AS sales_moved_by_a_merge
