export interface UndoKept {
  id: number
  name: string
  changes: Array<{ field: string; to?: unknown }>
}

export interface UndoOutcome {
  restored: number
  kept: UndoKept[]
  notRestored?: number
  total?: number
  error?: string
}

// What an Undo says when it could not put everything back: how many were not changed, then what was left alone or is gone.
// Empty when everything went back. The Products page and the category, unit and brand windows say it the same way.
export function undoOutcomeText(
  { restored, kept, notRestored = 0, total = 0, error = '' }: UndoOutcome,
  tr: (key: string, english: string, khmer: string) => string,
  label: (field: string) => string,
): string {
  const parts: string[] = []
  if (notRestored) {
    const sentence = notRestored === 1
      ? tr('product_undo_part_one', '{left} of {total} products was not changed: {error} Try again.', 'ផលិតផល {left} ក្នុងចំណោម {total} មិនទាន់បានផ្លាស់ប្ដូរ៖ {error} សូមព្យាយាមម្ដងទៀត។')
      : tr('product_undo_part', '{left} of {total} products were not changed: {error} Try again.', 'ផលិតផល {left} ក្នុងចំណោម {total} មិនទាន់បានផ្លាស់ប្ដូរ៖ {error} សូមព្យាយាមម្ដងទៀត។')
    parts.push(sentence.replace('{left}', String(notRestored)).replace('{total}', String(total)).replace('{error}', () => error))
  }
  if (kept.length) {
    const list = kept.flatMap((product) => product.changes.map((change) => change.field === 'removed'
      ? `${product.name}: ${tr('product_undo_gone', 'removed or merged', 'បានលុប ឬបញ្ចូលគ្នា')}`
      : `${product.name}: ${label(change.field)}${change.to === undefined || change.to === null ? '' : ` ${change.to}`}`))
    parts.push(tr('product_undo_kept', 'Restored: {done}. Changed by someone else and kept: {list}', 'បានដាក់វិញ៖ {done}។ អ្នកផ្សេងបានប្ដូរ ហើយរក្សាទុក៖ {list}')
      .replace('{done}', String(restored)).replace('{list}', () => `${list.slice(0, 5).join('; ')}${list.length > 5 ? ` +${list.length - 5}` : ''}`))
  } else if (notRestored) {
    parts.push(tr('product_undo_done', 'Restored: {done}.', 'បានដាក់វិញ៖ {done}។').replace('{done}', String(restored)))
  }
  return parts.join(' ')
}
