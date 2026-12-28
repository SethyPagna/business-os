-- 0343: a lowered stock figure says what happened: count, broken or lost (owner, A258 and A263, 27 Dec 2026).
-- Adds three nullable columns: inventory_movements.removal_kind, inventory_check_items.removal_kind (the same values) and inventory_check_items.found_batch_id (the received date a counter names for extra units, empty = not sure).
-- No CHECK on the values: SQLite would read every existing row to test it, and a later value (used) then needs no rebuild. lib/stockKindRule.ts checks the values of every writer.
-- Then sorts the old removals by the words in their own reason. Quantity, cost, date, person and reason stay as they are, and only the new column is written. A row that is not clear stays empty and still counts as a loss, "not sorted".
-- The order of the words: broken (broken, damaged, expired), lost (lost, loss, missing), count (counted, corrected), then mistake and wrong as lost when nothing was counted or corrected.
-- Left empty on purpose: words of two groups at once (broken and lost), a word that turns the meaning (not, no, without, never, soon, nearly), an expiry date or a town that only looks like a loss,
-- testers, samples and gifts (their group is not decided yet), the note-less text of an inventory check, and every other text. Whatever is doubtful stays empty, an administrator sorts it.
-- Words are matched whole (a lip gloss is no loss, a discount is no count). In Khmer, which has no spaces, a word right after the joining sign or the sign ំ is part of another word ("for" and "split" hold "count" and "broken").
-- Not touched: rows that never were a loss (sales, transfers, returns, the undo of a receipt with its negative quantity, a revert, the dated stock count import).
-- The Worker that runs today never names the columns, so it keeps working on the migrated schema and its loss figures do not move. No ANALYZE, no table rebuild. Append-only, LF-only.
-- The one index holds only the losses that stay empty, for the administrator's list of them (lib/lossSorting.ts): the list and each sorting read those rows and not the whole ledger. A row leaves it when it gets a group.
-- PRE and POST: ops/queries/old-removal-reasons-census.sql shows, before it runs, how many rows go to each group and what they are worth.
-- Recovery: the new Worker alone reads the columns. To take this sorting back and leave what an administrator has sorted since (those rows are named in the saved record of each sorting):
-- UPDATE inventory_movements SET removal_kind = NULL WHERE created_at < '<the time 0343 ran>' AND removal_kind IS NOT NULL AND id NOT IN (SELECT ids.value FROM undo_snapshots s, json_each(s.payload_json, '$.ids') ids WHERE s.kind = 'loss.sort' AND s.status = 'applied')

SELECT CASE WHEN (SELECT COUNT(*) FROM pragma_table_info('inventory_movements') WHERE name = 'removal_kind') = 0
  AND (SELECT COUNT(*) FROM pragma_table_info('inventory_check_items') WHERE name IN ('removal_kind','found_batch_id')) = 0
THEN 1 ELSE json_extract('[]','$[removal_kind_0343_pre]') END;

ALTER TABLE inventory_movements ADD COLUMN removal_kind TEXT;
ALTER TABLE inventory_check_items ADD COLUMN removal_kind TEXT;
ALTER TABLE inventory_check_items ADD COLUMN found_batch_id INTEGER;

UPDATE inventory_movements SET removal_kind = sorted.kind
FROM (
  SELECT id, CASE
    WHEN denied OR (broken AND lost) THEN NULL
    WHEN broken THEN 'broken'
    WHEN lost THEN 'lost'
    WHEN used THEN NULL
    WHEN counted THEN 'count'
    WHEN mistaken THEN 'lost'
  END AS kind
  FROM (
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
        OR words GLOB '*[^្ំ]រាប់*' OR words GLOB '*[^្]កែតម្រូវ*' AS counted,
      words GLOB '*[^a-z]mistake*' OR words GLOB '*[^a-z]wrong[^a-z]*' OR words GLOB '*[^្]ច្រឡំ*' AS mistaken
    FROM (
      SELECT id, ' ' || lower(replace(replace(reason, 'ការរាប់ស្តុក:', ' '), 'ការរាប់ស្តុក (', ' ')) || ' ' AS words
      FROM inventory_movements
      WHERE movement_type IN ('remove', 'write_off', 'delete')
        AND quantity > 0
        AND reason IS NOT NULL
        AND reason <> 'Dated stock count import'
        AND (reference_id IS NULL OR CAST(reference_id AS TEXT) NOT LIKE 'revert:%')
    )
  )
) AS sorted
WHERE sorted.id = inventory_movements.id AND sorted.kind IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_inventory_movements_unsorted_loss ON inventory_movements (id) WHERE removal_kind IS NULL AND movement_type IN ('remove', 'write_off', 'delete') AND quantity > 0;

SELECT CASE WHEN (SELECT COUNT(*) FROM pragma_table_info('inventory_movements') WHERE name = 'removal_kind') = 1
  AND (SELECT COUNT(*) FROM pragma_table_info('inventory_check_items') WHERE name IN ('removal_kind','found_batch_id')) = 2
  AND NOT EXISTS (SELECT 1 FROM inventory_movements WHERE removal_kind IS NOT NULL
    AND (removal_kind NOT IN ('count','broken','lost') OR movement_type NOT IN ('remove','write_off','delete') OR quantity <= 0))
THEN 1 ELSE json_extract('[]','$[removal_kind_0343_post]') END;
