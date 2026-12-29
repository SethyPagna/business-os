-- 0350: testers, samples and gifts are a loss in the group lost (owner, 29 Dec 2026). 0343 left their old removals empty because nobody had decided the group.
-- Only those rows: still without a group, with a word for tester, sample or gift, and none of the words that 0343 reads as denied, broken, lost or counted.
-- A row an administrator has sorted has a group already and is not read. Quantity, cost, date, person and reason stay as they are, and only removal_kind is written.
-- The total of the losses does not move: an empty row already counted as a loss, "not sorted", and now counts as lost. The words and their forms are 0343's own.
-- The rows are read through idx_inventory_movements_unsorted_loss (0343). No ANALYZE, no table rebuild. Append-only, LF-only.
-- Recovery (takes back the rows created before 0343 ran that have these words, and leaves what an administrator has sorted):
-- UPDATE inventory_movements SET removal_kind = NULL WHERE removal_kind = 'lost' AND created_at < '<the time 0343 ran>' AND movement_type IN ('remove', 'write_off', 'delete') AND id IN (SELECT id FROM (SELECT id, ' ' || lower(reason) || ' ' AS words FROM inventory_movements WHERE reason IS NOT NULL) WHERE (words GLOB '*[^a-z]tester*' OR words GLOB '*[^a-z]sample*' OR words GLOB '*[^a-z]gift*' OR words GLOB '*[^្]សាកល្បង*' OR words GLOB '*[^្]គំរូ*' OR words GLOB '*[^្]កាដូ*') AND NOT (words GLOB '*[^a-z]lost[^a-z]*' OR words GLOB '*[^a-z]loss[^a-z]*' OR words GLOB '*[^a-z]losses[^a-z]*' OR words GLOB '*[^a-z]missing[^a-z]*' OR words GLOB '*[^a-z]stolen[^a-z]*' OR words GLOB '*[^្]បាត់*')) AND id NOT IN (SELECT ids.value FROM undo_snapshots s, json_each(s.payload_json, '$.ids') ids WHERE s.kind = 'loss.sort' AND s.status = 'applied')

SELECT CASE WHEN (SELECT COUNT(*) FROM pragma_table_info('inventory_movements') WHERE name = 'removal_kind') = 1
THEN 1 ELSE json_extract('[]','$[testers_gifts_lost_0350_pre]') END;

UPDATE inventory_movements SET removal_kind = 'lost'
WHERE id IN (
  SELECT id FROM (
    SELECT id,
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
        OR words GLOB '*[^្ំ]រាប់*' OR words GLOB '*[^្]កែតម្រូវ*' AS counted
    FROM (
      SELECT id, ' ' || lower(replace(replace(reason, 'ការរាប់ស្តុក:', ' '), 'ការរាប់ស្តុក (', ' ')) || ' ' AS words
      FROM inventory_movements
      WHERE removal_kind IS NULL
        AND movement_type IN ('remove', 'write_off', 'delete')
        AND quantity > 0
        AND reason IS NOT NULL
        AND reason <> 'Dated stock count import'
        AND (reference_id IS NULL OR CAST(reference_id AS TEXT) NOT LIKE 'revert:%')
    )
  )
  WHERE used AND NOT (denied OR broken OR lost OR counted)
);

SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM inventory_movements WHERE removal_kind IS NOT NULL
    AND (removal_kind NOT IN ('count','broken','lost') OR movement_type NOT IN ('remove','write_off','delete') OR quantity <= 0))
THEN 1 ELSE json_extract('[]','$[testers_gifts_lost_0350_post]') END;
