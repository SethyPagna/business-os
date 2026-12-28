-- word-groups-20261228: words in stock notes (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 200000
SELECT COUNT(*) AS removals,
  SUM(reason LIKE '%សំរាប់%') AS khmer_for_read_as_count,
  SUM(reason LIKE '%បាត់ដំបង%') AS battambang_read_as_lost,
  SUM(reason LIKE '%បំបែក%') AS split_read_as_broken,
  SUM(reason LIKE '%មិន%' OR reason LIKE '%អត់%') AS khmer_not,
  SUM(' ' || lower(reason) || ' ' GLOB '*[^a-z]no[^a-z]*' OR lower(reason) LIKE '%without%' OR lower(reason) LIKE '%n''t%' OR lower(reason) LIKE '%never%') AS english_no,
  SUM(lower(reason) GLOB '*expir[iy]*' AND (lower(reason) LIKE '%date%' OR lower(reason) LIKE '%soon%')) AS expiry_date_or_soon
FROM inventory_movements
WHERE movement_type IN ('remove', 'write_off', 'delete') AND quantity > 0 AND reason IS NOT NULL
  AND reason <> 'Dated stock count import' AND (reference_id IS NULL OR CAST(reference_id AS TEXT) NOT LIKE 'revert:%')
