// What a migration did to rows that already existed. A set made before it brings those rows back as they were, and the migration never runs again, so
// the restore (lib/backup.ts) repeats the statement right after the rows are inserted. Each text is the migration's own, held equal by
// scripts/test-restore-across-migrations-pure.cjs; the same test fails for a new migration that changes stored rows and is not dealt with there.

type RowChange = {
  migration: number
  table: string
  /** The column the statement writes. */
  column: string
  /**
   * The migration made this column, so a set without it is older. Its number would not say so: migrations are not applied in the order of their numbers
   * (0343 came after 0345), and a set names only the last one. Without such a column a later migration must not be given a lower number.
   */
  addsColumn: boolean
  sql: string
}

export const RESTORED_ROW_CHANGES: readonly RowChange[] = [
  {
    // Sales of the old system never took stock; without the mark a cancel puts units on the shelf that never left it.
    migration: 337, table: 'sales', column: 'stock_skipped', addsColumn: false,
    sql: `UPDATE sales SET
  stock_skipped = 1,
  stock_skipped_at = CURRENT_TIMESTAMP,
  stock_skipped_by_name = 'migration:0337_old_sales_stock_skipped'
WHERE COALESCE(stock_skipped, 0) = 0
  AND (COALESCE(legacy_receipt_number, '') <> ''
    OR COALESCE(client_request_id, '') LIKE 'sales-import:%'
    OR COALESCE(client_request_id, '') LIKE 'legacy-sale:%'
    OR COALESCE(notes, '') LIKE 'Legacy import%')
  AND COALESCE(sale_status, 'completed') <> 'cancelled'
  AND source_return_id IS NULL
  AND COALESCE(money_precision_version, 0) = 0
  AND NOT EXISTS (SELECT 1 FROM inventory_movements m WHERE m.reference_id = sales.id AND m.movement_type = 'sale')
  AND NOT EXISTS (SELECT 1 FROM inventory_movements m WHERE m.reference_id = sales.id AND m.movement_type = 'return'
    AND m.product_id IN (SELECT si.product_id FROM sale_items si WHERE si.sale_id = sales.id)
    AND NOT (COALESCE(m.reason, '') LIKE 'Return: %' OR COALESCE(m.reason, '') LIKE 'Return #%'
      OR COALESCE(m.reason, '') IN ('Apply grouped return status', 'Undo grouped return status')))
  AND NOT EXISTS (SELECT 1 FROM sale_items si JOIN sale_item_batch_allocations a ON a.sale_item_id = si.id
    WHERE si.sale_id = sales.id AND a.quantity > COALESCE(a.released_quantity, 0))
  AND NOT EXISTS (SELECT 1 FROM sale_items si WHERE si.sale_id = sales.id AND si.damaged_lot_id IS NOT NULL)`,
  },
  {
    // Old removals are sorted into count, broken and lost by the words of their reason; without it they all count as losses again.
    migration: 343, table: 'inventory_movements', column: 'removal_kind', addsColumn: true,
    sql: `UPDATE inventory_movements SET removal_kind = sorted.kind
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
WHERE sorted.id = inventory_movements.id AND sorted.kind IS NOT NULL`,
  },
  {
    // Testers, samples and gifts that 0343 left empty are lost. A set from between the two keeps every group it carries; only its empty rows are read.
    migration: 350, table: 'inventory_movements', column: 'removal_kind', addsColumn: false,
    sql: `UPDATE inventory_movements SET removal_kind = 'lost'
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
)`,
  },
]

/** Repeats what the restored set has not had, in one transaction, and says which migrations that were. */
export async function repeatRowChanges(
  setColumns: ReadonlyMap<string, readonly string[]>,
  setMigration: number | null,
  liveColumns: ReadonlyMap<string, { has(column: string): boolean }>,
  run: (statements: string[]) => Promise<void>,
): Promise<number[]> {
  const due = RESTORED_ROW_CHANGES.filter(({ migration, table, column, addsColumn }) => setColumns.has(table) && liveColumns.get(table)?.has(column)
    && (addsColumn ? !setColumns.get(table)!.includes(column) : setMigration == null || setMigration < migration))
  if (due.length) await run(due.map(({ sql }) => sql))
  return due.map(({ migration }) => migration)
}
