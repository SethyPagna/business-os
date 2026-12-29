-- r46-groups: groups of stock records after a release (counts only).
-- ops:min-rows 1
-- ops:max-rows 20
-- ops:max-rows-read 900000
SELECT COALESCE(removal_kind, 'none') AS name, COUNT(*) AS n FROM inventory_movements WHERE movement_type IN ('remove', 'write_off', 'delete') GROUP BY 1 ORDER BY 1
