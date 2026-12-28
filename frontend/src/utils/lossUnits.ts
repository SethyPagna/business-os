type Translate = (key: string, fallback: string, khmerFallback?: string) => string

/** Units that were removed and that nobody put a cost on. (An answer kept from before release 46 has only the number of rows.) */
export function unitsWithoutCost(totals: unknown): number {
  const row = (totals ?? {}) as { removal_loss_unvalued_qty?: unknown; removal_loss_unvalued_rows?: unknown }
  const units = Number(row.removal_loss_unvalued_qty ?? row.removal_loss_unvalued_rows)
  return Number.isFinite(units) ? units : 0
}

/** "3 pcs without a cost": the same words on every page and in Telegram. */
export function withoutCostText(units: number, tr: Translate): string {
  if (units === 1) return tr('rpt_note_removal_unvalued_one', '1 pc without a cost', '1 ឯកតាគ្មានថ្លៃដើម')
  return tr('rpt_note_removal_unvalued', '{count} pcs without a cost', '{count} ឯកតាគ្មានថ្លៃដើម').replace('{count}', String(units))
}
