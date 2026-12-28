// H1 + X5 (Part 401): the shared export machinery behind ExportOptionsDialog.
// Pure helpers here so the projection and the print/PDF document builder are
// unit-testable without JSX.
//
// PDF deliberately has NO library: the dialog opens a clean printable
// document and calls print() -- every platform's print dialog offers
// "Save as PDF", which keeps the bundle small, works offline, and renders
// Khmer with the app's own fonts instead of whatever glyphs a JS PDF engine
// ships. "Excel" uses the existing xlsxExport bridge; CSV the existing
// csv utils.

import { PRINT_FRAME_ASSET_TIMEOUT_MS, appFontFaceCss, openPrintPreviewWindow, printHtmlInHiddenFrame } from './printSurface.ts'

export interface ExportColumn {
  key: string
  label: string
  defaultSelected?: boolean
}

// Rows keep the COLUMN ORDER of `columns`, not the selection click order,
// and only the selected keys survive -- the export never leaks a column the
// person unticked (H1's whole point; C2's staff-only fields ride on this).
export function projectExportRows(
  rows: Array<Record<string, unknown>>,
  columns: ExportColumn[],
  selectedKeys: ReadonlySet<string>,
): Array<Record<string, unknown>> {
  const kept = columns.filter((column) => selectedKeys.has(column.key))
  return rows.map((row) => {
    const projected: Record<string, unknown> = {}
    for (const column of kept) projected[column.label] = row[column.key] ?? ''
    return projected
  })
}

// For pages whose export rows come from a fixed-shape builder: the column
// list derives from the first row's own keys, so chooser and file can never
// disagree and there is no second list to keep in sync.
export function columnsFromRows(rows: Array<Record<string, unknown>>): ExportColumn[] {
  if (!rows.length) return []
  return Object.keys(rows[0]).map((key) => ({ key, label: exportColumnLabel(key) }))
}

// Humanizes a snake_case contract key for the checkbox label / exported
// header: same convention the audit field diff uses.
export function exportColumnLabel(key: string): string {
  return key
    .replace(/_/g, ' ')
    .replace(/\busd\b/gi, 'USD')
    .replace(/\bkhr\b/gi, 'KHR')
    .replace(/\b\w/g, (match) => match.toUpperCase())
}

// localStorage per-surface column memory ("the chosen set is remembered per
// page"). Both directions are try/catch: storage can be blocked or full, and
// a remembered set naming columns that no longer exist is silently
// intersected away.
export function loadRememberedColumns(rememberKey: string, columns: ExportColumn[]): Set<string> | null {
  try {
    const raw = localStorage.getItem(`bos_export_columns_${rememberKey}`)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    const valid = new Set(columns.map((column) => column.key))
    const kept = parsed.filter((key): key is string => typeof key === 'string' && valid.has(key))
    return kept.length ? new Set(kept) : null
  } catch {
    return null
  }
}

export function saveRememberedColumns(rememberKey: string, selected: ReadonlySet<string>): void {
  try {
    localStorage.setItem(`bos_export_columns_${rememberKey}`, JSON.stringify([...selected]))
  } catch { /* storage blocked/full -- the export itself still works */ }
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// The printable document. Kept as a pure string builder so the test can
// assert structure + escaping without a window.
export function buildPrintDocument({ title, subtitle, headers, rows, language, metadata = [], numericHeaders = [], totals, landscape }: {
  title: string
  subtitle?: string
  headers: string[]
  rows: Array<Record<string, unknown>>
  language?: string
  metadata?: string[]
  numericHeaders?: string[]
  totals?: Record<string, unknown>
  landscape?: boolean
}): string {
  const headCells = headers.map((header) => `<th>${escapeHtml(header)}</th>`).join('')
  const cells = (row: Record<string, unknown>, tag = 'td') => headers.map(header => `<${tag}${numericHeaders.includes(header) ? ' class="numeric"' : ''}>${escapeHtml(row[header])}</${tag}>`).join('')
  const bodyRows = rows.map((row) => `<tr>${cells(row)}</tr>`).join('\n')
  // The print document only has the fonts it declares: without the app's own
  // @font-face rules 'Noto Sans Khmer' falls back to a system font (as the
  // receipt did before Sep 23 2026).
  return `<!doctype html><html${language ? ` lang="${escapeHtml(language)}"` : ''}><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>
${appFontFaceCss()}
  body { font-family: -apple-system, 'Segoe UI', Roboto, 'Noto Sans Khmer', 'Khmer OS', sans-serif; margin: 24px; color: #0f172a; }
  h1 { font-size: 16px; margin: 0 0 2px; }
  p.meta { font-size: 11px; color: #64748b; margin: 0 0 12px; }
  table { border-collapse: collapse; width: 100%; font-size: 10px; }
  th, td { border: 1px solid #cbd5e1; padding: 3px 6px; text-align: left; vertical-align: top; word-break: break-word; }
  thead th { background: #f1f5f9; font-weight: 600; }
  thead { display: table-header-group; }
  .numeric { text-align: right; font-variant-numeric: tabular-nums; }
  .totals { font-weight: 600; }
  tr { page-break-inside: avoid; }
  @page { ${landscape == null ? '' : `size: A4 ${landscape ? 'landscape' : 'portrait'}; `}margin: 12mm; }
</style></head><body>
<h1>${escapeHtml(title)}</h1>
<p class="meta">${escapeHtml(subtitle || '')}</p>
${metadata.map(line => `<p class="meta">${escapeHtml(line)}</p>`).join('\n')}
<table><thead><tr>${headCells}</tr></thead><tbody>
${bodyRows}
${totals ? `<tr class="totals">${cells(totals)}</tr>` : ''}
</tbody></table>
</body></html>`
}

// Prints the window from here, as printReceipt.ts does, not from a script
// inside the document: the page policy (build/pagePolicy.ts) runs no script
// written into a document. It prints once the declared fonts have loaded (or
// after the same wait the hidden-frame path allows), so the Khmer text prints
// in the app font, and asks for the authority again right before printing.
// The timers are the print window's: a phone pauses the page behind it.
export function printWindowWhenReady(printWindow: Window, canPrint?: () => boolean): void {
  const doc = printWindow.document
  const print = () => {
    printWindow.setTimeout(() => {
      if (printWindow.closed) return
      let allowed = true
      try { allowed = !canPrint || canPrint() } catch { allowed = false }
      if (allowed) return printWindow.print()
      doc.body.textContent = ''
      printWindow.close()
    }, 150)
  }
  const waitForFonts = () => {
    const fonts = (doc as Document & { fonts?: FontFaceSet }).fonts
    if (!fonts?.ready) return print()
    Promise.race([fonts.ready, new Promise((resolve) => { printWindow.setTimeout(resolve, PRINT_FRAME_ASSET_TIMEOUT_MS) })]).then(print, print)
  }
  if (doc.readyState === 'complete') waitForFonts()
  else printWindow.addEventListener('load', waitForFonts, { once: true })
}

// Opens the printable document; the platform print dialog's "Save as PDF"
// is the PDF path.
//
// Two delivery surfaces, exactly as printReceipt.ts uses: a second window
// where the browser has one, and a hidden same-document iframe where it does
// not. An installed iOS PWA has no address bar, no popup setting and hands
// any window.open document to Safari outside the app, so the window path
// alone meant "Print" did nothing at all on an iPhone or iPad. Returns false
// only when neither surface exists, so the dialog can still tell the person
// instead of failing silently.
export function openPrintExport(input: Parameters<typeof buildPrintDocument>[0], canPrint?: () => boolean): boolean {
  if (canPrint) { try { if (!canPrint()) return false } catch { return false } }
  const printWindow = openPrintPreviewWindow()
  if (printWindow) {
    printWindow.document.open()
    printWindow.document.write(buildPrintDocument(input))
    printWindow.document.close()
    printWindowWhenReady(printWindow, canPrint)
    return true
  }
  if (typeof document === 'undefined' || !document.body) return false
  // The same document, printed from this page. Not awaited: the caller is a
  // synchronous menu action, and the frame prints (and cleans itself up) on
  // its own; a failure there is reported to the console rather than as a
  // false "blocked popup" message the person cannot act on.
  void printHtmlInHiddenFrame(buildPrintDocument(input), { canPrint }).catch((error) => {
    console.error('[exportOptions] print frame failed', error)
  })
  return true
}
