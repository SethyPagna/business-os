// What a reset deletes and what stays, in figures (GET /api/system/reset-figures). Two lines for the window that asks for the word.
export const RESET_FIGURE_WORDS = {
  sales: ['sales', 'Sales'], returns: ['returns', 'Returns'], products: ['products', 'Products'], customers: ['customers', 'Customers'],
  suppliers: ['suppliers', 'Suppliers'], delivery_contacts: ['reset_delivery_contacts_label', 'Delivery Contacts'], fees: ['fees', 'Expenses'],
} as const
export type ResetFigure = keyof typeof RESET_FIGURE_WORDS
export type ResetFigures = Partial<Record<ResetFigure, number>>

/** The drivers counted are the ones no sale and no expense names, so only their own reset can say them: never as "kept". */
export function resetFigureLines(figures: ResetFigures, goes: readonly ResetFigure[], word: (key: string, fallback: string) => string): { gone: string; kept: string } {
  const line = (names: ResetFigure[]) => names.filter((name) => Number(figures[name]) > 0)
    .map((name) => `${word(RESET_FIGURE_WORDS[name][0], RESET_FIGURE_WORDS[name][1])} ${Number(figures[name]).toLocaleString('en-US')}`).join(' · ')
  const all = Object.keys(RESET_FIGURE_WORDS) as ResetFigure[]
  return { gone: line(all.filter((name) => goes.includes(name))), kept: line(all.filter((name) => !goes.includes(name) && name !== 'delivery_contacts')) }
}
