// The page's own road for a products file: its exporter, its reader and the text it uploads. The upload text follows buildCsvForServerReview of BulkImportModal.tsx.
const page = new URL('../../../frontend/src/', import.meta.url)
const { buildProductExportRows } = await import(new URL('components/products/helpers/productExport.ts', page))
const { buildCSV } = await import(new URL('utils/csv.ts', page))
const planner = await import(new URL('components/products/import/productImportPlanner.ts', page))

const serverRow = planner.productImportServerRow ?? ((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !key.startsWith('_'))))
const rulesFor = planner.productDetailRulesForUpload ?? ((_mode, chosen) => chosen)
const cell = (value) => { const text = String(value ?? ''); return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text }

export const exportText = (products, options = {}) => buildCSV(buildProductExportRows(products, options))

export function uploadText(text, mode = 'merge') {
  const rows = planner.analyzeProductImportText(text, []).rows.map((row) => {
    const sent = serverRow(row)
    const picture = Object.keys(sent).some((key) => /^image_filename/.test(key) && String(sent[key] || '').trim())
    return { ...sent, image_conflict_mode: row.image_conflict_mode || (picture ? 'replace_with_csv' : 'keep_existing'), _field_rules: JSON.stringify(rulesFor(mode, {})) }
  })
  const head = [...new Set(['name', 'sku', 'barcode', '_field_rules', 'image_conflict_mode', ...rows.flatMap((row) => Object.keys(row))])]
  return [head.join(','), ...rows.map((row) => head.map((name) => cell(row[name])).join(','))].join('\n')
}
