import { roundMoney2 } from '../../utils/moneyPrecision.ts'
import { cashierChangeKhr } from '../../utils/rielRounding.ts'
import { changeMatchesOverpay } from '../../utils/changeMatches.ts'
import { parsePosInternalAmount } from './posCore.ts'

/** The two "Change given" boxes of an order; changeIsActual says a box was touched since the change was last computed. */
export type ChangeBoxes = { changeIsActual?: boolean; changeGivenUsd: string; changeGivenKhr: string }
export type ChangeAmounts = { usd: number; khr: number }
export type PaidSale = { paidUsd: number; paidKhr: number; totalUsd: number; exchangeRate: number; changeExchangeRate: number }

/** Is there a change typed by hand? A box that was touched and left empty says nothing, so the computed change is saved. A typed 0 counts. */
export function changeWasTyped(boxes: ChangeBoxes): boolean {
  return boxes.changeIsActual === true && (boxes.changeGivenUsd.trim() !== '' || boxes.changeGivenKhr.trim() !== '')
}

/** The typed change as it is sent: whole cents, and riel in whole 100 riel notes. Throws on text that is not an amount (also on a tiny negative one). */
export function typedChangeAmounts(boxes: ChangeBoxes): ChangeAmounts {
  parsePosInternalAmount(boxes.changeGivenUsd)
  parsePosInternalAmount(boxes.changeGivenKhr)
  return { usd: roundMoney2(boxes.changeGivenUsd.trim() || '0'), khr: Math.max(0, cashierChangeKhr(parseFloat(boxes.changeGivenKhr) || 0)) }
}

export { changeMatchesOverpay }

/** What is wrong with the typed change, said with both amounts; null when it is right. */
export function typedChangeProblem(boxes: ChangeBoxes, sale: PaidSale, owed: ChangeAmounts, words: { t: (key: string) => string; fmtUSD: (value: number) => string; fmtKHR: (value: number) => string }): string | null {
  let typed: string
  try {
    const change = typedChangeAmounts(boxes)
    if (changeMatchesOverpay({ ...change, ...sale })) return null
    typed = [change.usd > 0 || change.khr === 0 ? words.fmtUSD(change.usd) : '', change.khr > 0 ? words.fmtKHR(change.khr) : ''].filter(Boolean).join(' + ')
  } catch {
    typed = [boxes.changeGivenUsd, boxes.changeGivenKhr].map((text) => text.trim()).filter(Boolean).join(' + ')
  }
  const due = `${words.fmtUSD(Math.max(0, owed.usd))}${owed.khr > 0 ? ` (${words.fmtKHR(owed.khr)})` : ''}`
  return words.t('pos_change_should_be').replace('{due}', () => due).replace('{typed}', () => typed)
}
