-- old-removal-reasons-census: how migration 0343 sorts the old stock removals by the words in their own reason. Counts and values only, no reason text, product or person. Run before 0343 (the new column is not read).
-- rows_0343 is what the migration looks at, loss_* only the rows inside the loss figures of the reports of that day. goes_to is what the row gets, empty = stays "Loss, not sorted".
-- The words and their order are those of cloudflare/migrations/0343_removal_kind.sql (test-migration-0343-removal-kind-pure.cjs holds the two together).
-- ops:min-rows 0
-- ops:max-rows 12
-- ops:max-rows-read 600000
WITH looked AS (
  SELECT m.id AS id, m.quantity AS quantity, m.movement_type AS movement_type, m.total_cost_usd AS total_cost_usd, m.unit_cost_usd AS unit_cost_usd, m.batch_id AS batch_id,
    CAST(m.reference_id AS TEXT) AS reference_id, COALESCE(m.reason, '') AS reason,
    ' ' || lower(replace(replace(COALESCE(m.reason, ''), 'ការរាប់ស្តុក:', ' '), 'ការរាប់ស្តុក (', ' ')) || ' ' AS words
  FROM inventory_movements m
  WHERE m.movement_type IN ('remove', 'write_off', 'delete') AND m.quantity > 0
    AND COALESCE(m.reason, '') <> 'Dated stock count import'
    AND (m.reference_id IS NULL OR CAST(m.reference_id AS TEXT) NOT LIKE 'revert:%')
), said AS (
  SELECT *,
    words GLOB '*[^a-z]not[^a-z]*' OR words GLOB '*[^a-z]no[^a-z]*' OR words GLOB '*[^a-z]non[^a-z]*' OR words GLOB '*[^a-z]none[^a-z]*' OR words GLOB '*[^a-z]nothing[^a-z]*' OR words GLOB '*[^a-z]never[^a-z]*'
      OR words GLOB '*[^a-z]without[^a-z]*' OR words GLOB '*[^a-z]cannot[^a-z]*' OR words GLOB '*n[''’]t[^a-z]*' OR words GLOB '*មិន*' OR words GLOB '*អត់*' OR words GLOB '*គ្មាន*' OR words GLOB '*ពុំ*'
      OR words GLOB '*[^a-z]soon[^a-z]*' OR words GLOB '*[^a-z]nearly[^a-z]*' OR words GLOB '*[^a-z]almost[^a-z]*' OR words GLOB '*ជិត*'
      OR words GLOB '*[^a-z]expiry*' OR words GLOB '*[^a-z]expiring*' OR words GLOB '*[^a-z]expira*' OR words GLOB '*[^a-z]expire* date*' OR words GLOB '*ថ្ងៃផុត*' OR words GLOB '*ថ្ងៃហួស*' OR words GLOB '*បាត់ដំបង*' AS denied,
    words GLOB '*[^a-z]broke[^r]*' OR words GLOB '*[^a-z]break[^a-z]*' OR words GLOB '*[^a-z]breakage*' OR words GLOB '*[^a-z]damag*' OR words GLOB '*[^a-z]expir*' OR words GLOB '*[^a-z]cracked*'
      OR words GLOB '*[^a-z]leak*' OR words GLOB '*[^a-z]spoil*' OR words GLOB '*[^្]ខូច*' OR words GLOB '*[^្ំ]បែក*' OR words GLOB '*[^្]ផុតកំណត់*' OR words GLOB '*[^្]ហួសកំណត់*' AS broken,
    words GLOB '*[^a-z]lost[^a-z]*' OR words GLOB '*[^a-z]loss[^a-z]*' OR words GLOB '*[^a-z]losses[^a-z]*' OR words GLOB '*[^a-z]missing[^a-z]*' OR words GLOB '*[^a-z]stolen[^a-z]*'
      OR words GLOB '*[^្]បាត់*' AS lost,
    words GLOB '*[^a-z]tester*' OR words GLOB '*[^a-z]sample*' OR words GLOB '*[^a-z]gift*'
      OR words GLOB '*[^្]សាកល្បង*' OR words GLOB '*[^្]គំរូ*' OR words GLOB '*[^្]កាដូ*' AS used,
    words GLOB '*[^a-z]count[^a-z]*' OR words GLOB '*[^a-z]counted[^a-z]*' OR words GLOB '*[^a-z]counting[^a-z]*' OR words GLOB '*[^a-z]recount*' OR words GLOB '*[^a-z]correct*'
      OR words GLOB '*[^្ំ]រាប់*' OR words GLOB '*[^្]កែតម្រូវ*' AS counted,
    words GLOB '*[^a-z]mistake*' OR words GLOB '*[^a-z]wrong[^a-z]*' OR words GLOB '*[^្]ច្រឡំ*' AS mistaken
  FROM looked
), grouped AS (
  SELECT s.*,
    CASE
      WHEN denied THEN '6 not sorted: a word that turns the meaning (not, no, soon, expiry date)'
      WHEN broken AND lost THEN '7 not sorted: broken and lost at once'
      WHEN broken THEN '1 broken'
      WHEN lost THEN '2 lost'
      WHEN used THEN '5 not sorted: tester, sample or gift'
      WHEN counted AND mistaken THEN '4b count: counted or corrected, and a mistake'
      WHEN counted THEN '4a count: counted or corrected'
      WHEN mistaken THEN '3 lost: a mistake, nothing counted'
      WHEN reason LIKE 'Inventory check%' OR reason LIKE 'ការរាប់ស្តុក%' THEN '8 not sorted: an inventory check without a clear word'
      WHEN reference_id LIKE 'damaged_lot:%' THEN '9 not sorted: disposed damaged stock without a clear word'
      ELSE '91 not sorted: other text'
    END AS what,
    NOT EXISTS (
      WITH RECURSIVE loss_reverts(id, depth) AS (
        SELECT rv.id, 1 FROM inventory_movements rv WHERE rv.reference_id = 'revert:' || CAST(s.id AS TEXT) AND rv.id > s.id
        UNION ALL
        SELECT rv.id, chain.depth + 1 FROM inventory_movements rv JOIN loss_reverts chain ON rv.reference_id = 'revert:' || CAST(chain.id AS TEXT) WHERE rv.id > chain.id
      )
      SELECT 1 FROM loss_reverts chain WHERE chain.depth % 2 = 1
        AND NOT EXISTS (SELECT 1 FROM inventory_movements next_revert WHERE next_revert.reference_id = 'revert:' || CAST(chain.id AS TEXT) AND next_revert.id > chain.id)
    ) AND (movement_type NOT IN ('write_off', 'delete') OR reference_id IS NULL
      OR CAST(s.reference_id AS TEXT) NOT GLOB '*[^0-9]*'
      OR NOT EXISTS (SELECT 1 FROM inventory_movements rv2 WHERE rv2.reference_id = 'revert:' || s.reference_id)) AS in_figures
  FROM said s
)
SELECT g.what AS what,
  CASE WHEN g.what LIKE '1 %' THEN 'broken' WHEN g.what LIKE '2 %' OR g.what LIKE '3 %' THEN 'lost' WHEN g.what LIKE '4%' THEN 'count' ELSE '' END AS goes_to,
  COUNT(*) AS rows_0343,
  SUM(g.in_figures) AS loss_rows,
  ROUND(SUM(CASE WHEN g.in_figures THEN g.quantity ELSE 0 END), 2) AS loss_units,
  ROUND(SUM(CASE WHEN NOT g.in_figures THEN 0
    WHEN g.total_cost_usd IS NOT NULL AND g.total_cost_usd <> 0 THEN ABS(g.total_cost_usd)
    WHEN g.unit_cost_usd IS NOT NULL AND g.unit_cost_usd <> 0 THEN ABS(g.unit_cost_usd) * g.quantity
    WHEN g.total_cost_usd IS NOT NULL OR g.unit_cost_usd IS NOT NULL THEN 0
    ELSE COALESCE(ABS(pb.unit_cost_usd) * g.quantity, 0) END), 2) AS loss_value_usd,
  SUM(g.in_figures AND g.total_cost_usd IS NULL AND g.unit_cost_usd IS NULL AND pb.unit_cost_usd IS NULL) AS loss_rows_without_cost
FROM grouped g
LEFT JOIN product_batches pb ON pb.id = g.batch_id
GROUP BY g.what
ORDER BY g.what;
