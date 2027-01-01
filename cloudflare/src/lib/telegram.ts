import { getDb } from './db'
import { stockVisibleProductSql } from './productStockGuard'
import { loadLowStockConfig, lowStockThresholdSql } from './lowStockSettings'
import { customerBilledDeliveryFeeUsd, displayMoney2 } from './saleTotals'
import { BUSINESS_UTC_OFFSET_MINUTES, businessToday, localDateRangeClause } from './businessDateWindow'
import {
  addCalendarDays, bi, firstCharacters, getTelegramLanguage, HANGING_INDENT, label, labeled, localizeTelegramHeading, localizeTelegramLine, localizeTelegramValue, moreItems, normalizeTelegramLanguage, REPORT_SECTION_EDGE, ROW_BULLET, row, RULE, saleStatusMoneyLabel,
  parseReportDate, resolveTopicFamilies, setTelegramLanguage, SHIFT_SECTION_EDGE, TELEGRAM_TOPIC_FAMILIES, telegramCommandReference, telegramUnauthorizedReply,
  topicFamilyName, topicGroupName,
} from './telegramLang'
import type { TelegramLabelKey, TelegramLanguage, TelegramTopicFamily } from './telegramLang'
import {
  getDeliveryContactTotals, getPaymentMethodBreakdown, getProductSalesRanking, getSalesGroupedTotals, getSalesTotals,
  recognizedExpr, returnSaleCancelledSql, shiftWindowWhere, whereActiveSales, type SalesFilters, type SalesTotals,
} from './salesAnalytics'
// The drawer arithmetic is NOT defined here any more. lib/shiftReconciliation.ts
// owns it, and the close routes, the current/history reads and this message all
// call the same function -- see the header note there for what changed and why.
import {
  composeShiftFigures, computeShiftReconciliation, courierPayoutsWhere, expenseRowsWhere, FEE_SPLIT_COLUMNS, loadShiftReconciliationAsClosed, prepareShiftReportReads, readShiftTimeReview,
  refundDrawerKhrSql, refundDrawerUsdSql, SHIFT_REVIEW, shiftDeliveryFeeExpenses, shiftExpenses, shiftFilters, summarizeShiftCash, tenderWhere,
  type ShiftCashResult, type ShiftReadMemo, type ShiftMoney, type ShiftReconciliation, type ShiftTimeReview,
} from './shiftReconciliation'
export { shiftExpenses, shiftFilters, summarizeShiftCash }
import type { Env } from '../index'

// Historical label (owner rule: old records are never relabelled): the row's own branch-name snapshot
// when it has a non-blank one, else the live directory name. The SAME expression as
// branchHistoryNameSql in lib/stockInSessionsQuery.ts; test-cutover-ld-historical-readers-native.cjs pins every copy.
const branchHistoryNameSql = (snapshot: string, fallback: string): string =>
  `CASE WHEN trim(COALESCE(${snapshot},''),char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))<>'' THEN ${snapshot} ELSE ${fallback} END`

// `returns` (owner, 27 Sep 2026): customer returns -- recorded, cancelled and
// restored -- get their own switch and their own forum topic. Until then a
// customer return was sent as a `sales` event, into the Sale invoices topic.
export type TelegramEventType = 'sales' | 'status' | 'returns' | 'fees' | 'stock_in' | 'stock_out' | 'products' | 'reviews' | 'stock_alert'
// `heading` lets a route name the event (a return is not a sale, a transfer
// is not a plain stock-out) while `type` stays the user's enable switch.
export type TelegramEvent = { type: TelegramEventType; lines: string[]; heading?: string }

/** The owner's per-category switches, as every report consumer sees them. */
export type TelegramCategories = Partial<Record<TelegramEventType, boolean>>

type TelegramConfig = {
  enabled: boolean; chatId: string; chatIds: string[]; token: string
  categories: Record<TelegramEventType, boolean>
  /** Settings → Telegram → language: 'both' (default), 'en' or 'km'. */
  language: TelegramLanguage
  /**
   * T10: the Reports overview pushed one minute after a shift closes. Its own
   * switch, not a category: it is a scheduled report, not an event alert.
   * Unset means ON, because the shift report it follows has no switch of its
   * own and is on whenever automation is (the owner's "default ON only if the
   * shift report is on"); `enabled` above still gates both.
   */
  shiftOverview: boolean
  /** The overview's optional sections; each is on only when its switch says 'true'. */
  summary: TelegramSummarySections
  /** Per-message-family forum topic (message_thread_id); undefined = General. */
  topics: Record<TelegramTopicKey, number | undefined>
}
type TelegramMessage = {
  text?: string
  from?: { id?: number | string; username?: string; first_name?: string; last_name?: string }
  // Set when a group admin posts anonymously ("Remain anonymous"): the
  // message then comes FROM the group itself, sender_chat.id === chat.id.
  sender_chat?: { id?: number | string }
  chat?: { id?: number | string }
  message_thread_id?: number
  // True only for a message inside a forum topic. A reply in a non-forum
  // supergroup also carries message_thread_id, so the id alone is not proof.
  is_topic_message?: boolean
}
type TelegramUpdate = { message?: TelegramMessage }

// The owner's Telegram forum topics: one settings key per message family,
// read the same way every other Telegram setting is (generic key/value, no
// migration). Empty means "send to General", exactly as before this existed.
// telegram_topic_system: failed jobs, repeated errors and limits (lib/systemAlarm.ts); empty falls back to the summary topic.
// No comment inside the list: ops/scripts/ops-settings-upsert.mjs reads it.
export const TELEGRAM_TOPIC_KEYS = [
  'telegram_topic_shift', 'telegram_topic_sales', 'telegram_topic_status', 'telegram_topic_returns',
  'telegram_topic_expenses', 'telegram_topic_stock', 'telegram_topic_reports', 'telegram_topic_alerts',
  'telegram_topic_system',
] as const
export type TelegramTopicKey = typeof TELEGRAM_TOPIC_KEYS[number]

// Owner, 29 Sep 2026: the overview stays short, and each extra section is a
// Settings switch that is off until the owner turns it on.
export const TELEGRAM_SUMMARY_SWITCHES = {
  sales: 'telegram_summary_sales_enabled',
  cashiers: 'telegram_summary_cashiers_enabled',
  products: 'telegram_summary_products_enabled',
  returns: 'telegram_summary_returns_enabled',
  expenses: 'telegram_summary_expenses_enabled',
  compare: 'telegram_summary_compare_enabled',
} as const
export type TelegramSummarySection = keyof typeof TELEGRAM_SUMMARY_SWITCHES
export type TelegramSummarySections = Record<TelegramSummarySection, boolean>
const NO_SUMMARY_SECTIONS: TelegramSummarySections = { sales: false, cashiers: false, products: false, returns: false, expenses: false, compare: false }

/** The WRITE rule for a summary switch, enforced by routes/settings.ts: 'true', 'false', or empty (off). */
export function isTelegramSwitchValue(raw: string): boolean {
  return raw === '' || raw === 'true' || raw === 'false'
}

// sql-bound-params: bounded by construction -- this fixed enum is owned by
// this module and never grows from request or database input.
const SETTING_KEYS = [
  'telegram_automation_enabled', 'telegram_chat_id', 'telegram_language',
  'telegram_sales_enabled', 'telegram_status_enabled', 'telegram_returns_enabled', 'telegram_fees_enabled', 'telegram_stock_in_enabled', 'telegram_stock_out_enabled',
  'telegram_shift_overview_enabled', 'telegram_products_enabled', 'telegram_reviews_enabled', 'telegram_stock_alert_enabled',
  ...Object.values(TELEGRAM_SUMMARY_SWITCHES),
  ...TELEGRAM_TOPIC_KEYS,
] as const

// Integer or empty -- a non-numeric or fractional value is treated as unset
// rather than sent to Telegram as a broken thread id. routes/settings.ts
// enforces the same rule on write; this is the defensive read.
export function parseTelegramTopicId(value: string | undefined | null): number | undefined {
  const trimmed = String(value ?? '').trim()
  if (!trimmed) return undefined
  if (!/^\d+$/.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

/**
 * The WRITE rule for a telegram_topic_* value: digits, or empty for General.
 * routes/settings.ts validates a Settings save with it and
 * lib/telegramTopicSetting.ts validates a `/settopic` save with it, so the two
 * ways of setting a topic cannot accept different values.
 */
export function isTelegramTopicSettingValue(raw: string): boolean {
  return raw === '' || /^\d+$/.test(raw)
}

function isEnabled(value: string | undefined, fallback: boolean): boolean {
  return value == null || value === '' ? fallback : String(value).trim().toLowerCase() !== 'false'
}
// `max` counts characters, not UTF-16 units: a cut never halves an emoji
// (firstCharacters in telegramLang.ts says why that matters).
function cleanLine(value: unknown, max = 300): string {
  return firstCharacters(String(value ?? '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim(), max)
}

// Owner, 23 Sep 2026, over a 15-item sale alert: "for each new line in this
// report to telegram we can do some add spaced so they don't show directly
// from new line so easier to read. like an indentation so it doesn't start
// with numbered list." A phone wraps a row wider than its message bubble back
// to the left edge, under the item numbers and bullets, where the rest of the
// row reads as the next row. So a list row is broken HERE, at a width a phone
// held upright shows whole, and every line after its first is indented. 36
// characters: the widest price line of that sale, indented (`1 × $350.00
// (−$10.00) = $340.00`), still fits.
const TELEGRAM_ROW_WIDTH = 36

// A marker (`1.`, `•`, `↔`) or a separator (`·`, `—`, `=`, `×`, `→`) never
// ends a line: it stays with the word after it.
const BINDS_FORWARD = /(?:^| )(?:\d+\.|[•↔·—=×→])$/
function rowWords(text: string): string[] {
  const words: string[] = []
  for (const word of text.split(' ').filter(Boolean)) {
    const last = words.length - 1
    if (last >= 0 && BINDS_FORWARD.test(words[last])) words[last] += ` ${word}`
    else words.push(word)
  }
  return words
}

/**
 * A list row (`1. name …`, `• name …`) as the lines a phone shows it on.
 * `head` breaks between words. `parts` share one line when they fit one
 * (`1 × $28.00 (−$3.00) = $25.00`); otherwise each part stays whole where it
 * fits, one wider than a line breaks at its own separators (`· Warehouse 90`
 * `· Shop 25` `· all branches 115`), and a piece still wider between words.
 * `nest` indents the whole row under the row above it (a /sales receipt's
 * items), and its continuation lines by the hanging indent beyond that.
 */
export function telegramRowLines(head: string, parts: string[] = [], nest = ''): string[] {
  const first = TELEGRAM_ROW_WIDTH - nest.length
  const rest = first - HANGING_INDENT.length
  const lines: string[] = []
  const place = (piece: string) => {
    const last = lines.length - 1
    if (last >= 0 && lines[last].length + 1 + piece.length <= (last ? rest : first)) lines[last] += ` ${piece}`
    else lines.push(piece)
  }
  const pieces = (part: string): string[] => (part.length <= rest ? [part]
    : part.split(/ (?=[—·] )/).flatMap((piece) => (piece.length <= rest ? [piece] : rowWords(piece))))
  rowWords(head).forEach(place)
  const tail = parts.filter(Boolean)
  const whole = tail.join(' ')
  if (whole && whole.length <= rest) place(whole)
  else tail.flatMap(pieces).forEach(place)
  return lines.map((line, index) => `${nest}${index ? HANGING_INDENT : ''}${line}`)
}

// Money formatters, kept together with money() below so a new message cannot
// grow a third way of printing a dollar amount.
// Nearest cent from the exact decimal, through the one shared helper (saleTotals.displayMoney2): 10.075 reads $10.08 here as on the receipt.
const round2 = (value: number) => displayMoney2(value)
const usd = (value: unknown) => `$${round2(Number(value) || 0).toFixed(2)}`
// A split -- the per-cashier, per-branch, per-payment-method or per-courier
// lines under a figure -- carries 4 places so its lines add up to that figure
// exactly; the figure itself keeps cents (owner, 13 Oct 2026).
const round4 = (value: number) => Math.round(value * 10_000) / 10_000
const usd4 = (value: unknown) => `$${round4(Number(value) || 0).toFixed(4)}`
// Behind the loss figure when some of its units carried no cost anywhere, in the words the pages use (frontend utils/lossUnits.ts).
const unvaluedSuffix = (units: unknown) => { const count = round2(Number(units) || 0); return count > 0 ? `, ${bi(count === 1 ? '1 pc without a cost' : `${count} pcs without a cost`, `${count} ឯកតាគ្មានថ្លៃដើម`)}` : '' }
// Owner, 14 Oct 2026: a recorded $0 cost is a real $0, and a cost that was never
// recorded (NULL) is unknown and never printed as 0. The kernel counts both
// (getSalesTotals: cost_missing_snapshot_lines = lines with no cost,
// cost_known_lines = lines with one, $0 included). The Khmer is km.json's
// cost_unknown / unknown -- a DRAFT for a native read.
const unknownCostWord = () => bi('unknown cost', 'មិនស្គាល់ថ្លៃដើម')
const wholeCount = (count: unknown): number => (Number(count) > 0 ? Math.round(Number(count)) : 0)
/** The Profit value: the figure alone when every line had a cost, `$X (N unknown cost)`
 *  when some did not, `Unknown (N)` when none did. A caller with no count prints the figure. */
function profitValue(profitUsd: unknown, missingLines?: unknown, knownLines?: unknown): string {
  const missing = wholeCount(missingLines)
  if (!missing) return usd(profitUsd)
  if (!wholeCount(knownLines)) return `${bi('Unknown', 'មិនស្គាល់')} (${missing})`
  return `${usd(profitUsd)} (${missing} ${unknownCostWord()})`
}
interface RemovalLossParts { broken?: number; lost?: number; unsorted?: number; /** Broken goods from returns: in profit already, never in the sum. */ returned?: number; revenueInclUsd?: number; profitInclUsd?: number }
const removalLossPartsOf = (totals: Pick<SalesTotals, 'removal_loss_broken_usd' | 'removal_loss_lost_usd' | 'removal_loss_unsorted_usd' | 'removal_loss_returned_usd' | 'revenue_after_losses_usd' | 'profit_after_losses_usd'>): RemovalLossParts => ({
  broken: totals.removal_loss_broken_usd, lost: totals.removal_loss_lost_usd, unsorted: totals.removal_loss_unsorted_usd, returned: totals.removal_loss_returned_usd,
  revenueInclUsd: totals.revenue_after_losses_usd, profitInclUsd: totals.profit_after_losses_usd,
})
/** Stock removed, at cost: the sum, its parts, and revenue and profit with it taken off (owner, 27 Dec 2026). A quiet day prints nothing; so does an unknown figure. Units without a recorded cost are always named: "$0.00, 3 pcs without a cost". */
const removalLossRows = (figures: { removalLossUsd?: number; removalLossUnvaluedUnits?: number; removalLossParts?: RemovalLossParts } | null | undefined): string[] => {
  const returned = figures?.removalLossParts?.returned ? [labeled('lossReturned', usd(figures.removalLossParts.returned))] : []
  if (!figures?.removalLossUsd && !(Number(figures?.removalLossUnvaluedUnits) > 0)) return returned
  const { broken, lost, unsorted, revenueInclUsd, profitInclUsd } = (figures?.removalLossUsd && figures.removalLossParts) || {}
  const part = (key: 'lossBroken' | 'lossLost' | 'lossUnsorted', value: number | undefined) => (value ? [labeled(key, usd(value))] : [])
  return [
    labeled('loss', usd(figures?.removalLossUsd) + unvaluedSuffix(figures?.removalLossUnvaluedUnits)),
    ...part('lossBroken', broken), ...part('lossLost', lost), ...part('lossUnsorted', unsorted), ...returned,
    ...(revenueInclUsd === undefined ? [] : [labeled('revenueInclLosses', usd(revenueInclUsd))]),
    ...(profitInclUsd === undefined ? [] : [labeled('profitInclLosses', usd(profitInclUsd))]),
  ]
}
/** Owner, 20 Oct 2026: revenue and profit WITHOUT Not Paid sales, printed under the full figure only when Not Paid sales moved it. */
const paidOnlyRows = (key: 'revenuePaidOnly' | 'profitPaidOnly', withUsd: unknown, withoutUsd: unknown): string[] =>
  (withoutUsd == null || Number(withoutUsd) === Number(withUsd) ? [] : [labeled(key, usd(withoutUsd))])
/** The courier cost part of a delivery row (empty when there is nothing to say). NULL is not $0: a recorded $0 prints, an unrecorded one is counted. */
function courierCostPart(costUsd: number | null | undefined, unrecorded?: unknown): string {
  const missing = wholeCount(unrecorded)
  if (costUsd == null || !Number.isFinite(Number(costUsd))) return missing ? `· ${unknownCostWord()} (${missing})` : ''
  return `· ${usd4(costUsd)} ${bi('cost', 'ថ្លៃដើម')}${missing ? ` (${missing} ${unknownCostWord()})` : ''}`
}
const riel = (value: unknown) => `${Math.round(Number(value) || 0).toLocaleString('en-US')}៛`
function money(usd: unknown, khr: unknown, separator = ' · '): string {
  const usdValue = Number(usd) || 0; const khrValue = Number(khr) || 0; const parts: string[] = []
  if (usdValue) parts.push(`$${round2(usdValue).toFixed(2)}`)
  if (khrValue) parts.push(`${Math.round(khrValue).toLocaleString()}៛`)
  return parts.length ? parts.join(separator) : '$0.00'
}
// 'N/A', not an em dash, for a currency half with no value -- owner, 25 Sep
// 2026: "No em dash (—) anywhere in Telegram output". Reuses the module's own
// NOT_APPLICABLE constant (declared further down, beside EMPTY_SECTION); the
// reference is safe because this function only ever runs after module load.
//
// RIEL FIRST, DOLLARS PER SHIFT (owner A72 + Q3b): a pair prints the riel half first, and its dollar half only when the SHIFT has any dollar figure
// (shiftHasUsdCash below), so every pair row of one message has the same shape and a riel-only shift never prints a "$".
function registeredMoney(usdValue: number | null, khrValue: number | null, showUsd: boolean): string {
  const rielAmount = khrValue == null ? NOT_APPLICABLE : riel(khrValue)
  if (!showUsd) return rielAmount
  return `${rielAmount} · ${usdValue == null ? NOT_APPLICABLE : usd(usdValue)}`
}
const nonZeroUsd = (value: unknown): boolean => value != null && Number.isFinite(Number(value)) && Number(value) !== 0
/**
 * Does this shift hold any dollar figure? The three registered counts, and (the report has it) every dollar half of the drawer reconciliation.
 * The ONE per-shift test behind the riel-first rule, the Telegram twin of the screen's shiftHasUsd (frontend shiftReportModel.ts).
 */
export function shiftHasUsdCash(shift: Pick<ShiftReportSession, 'opening_float_usd' | 'additional_cash_usd' | 'closing_counted_usd'>, recon?: ShiftReconciliation | null): boolean {
  if ([shift.opening_float_usd, shift.additional_cash_usd, shift.closing_counted_usd].some(nonZeroUsd)) return true
  if (!recon) return false
  return [recon.opening, recon.additional_cash, recon.cash_sales, recon.refunds, recon.expenses, recon.courier, recon.expected, recon.counted, recon.difference]
    .some((pair) => nonZeroUsd(pair?.usd))
}

// The alerts chat id setting doubles as the COMMAND ALLOW-LIST. A Telegram
// chat id is digits with an optional leading '-', so a comma/space separated
// list is unambiguous and an existing single-id setting keeps working
// untouched -- no new setting, no Settings-screen change, and the owner can
// approve a second manager group by typing one more id.
/**
 * Compose one message in the shop's chosen Telegram language.
 *
 * The mode itself is ONE module-level variable in lib/telegramLang.ts (see the
 * note there), and this is the only way this file sets it: the callback is
 * SYNCHRONOUS -- every `format*` builder is -- so nothing can await between
 * setting the mode and restoring it, and the previous value always comes back
 * even if a builder throws. `telegram_language` is shop-wide besides, so two
 * overlapping requests in one isolate are asking for the same mode anyway.
 */
function withLanguage<T>(language: string | null | undefined, compose: () => T): T {
  const previous = getTelegramLanguage()
  setTelegramLanguage(language)
  try { return compose() } finally { setTelegramLanguage(previous) }
}

function parseChatIds(value: string | undefined): string[] {
  return String(value || '').split(/[,;\s]+/).map((entry) => cleanLine(entry, 40)).filter((entry) => /^-?\d+$/.test(entry))
}

/** Exported for the shift routes: ONE read of the settings feeds both schedulers a close makes (report and overview). */
export function loadTelegramConfig(env: Env): Promise<TelegramConfig> { return getTelegramConfig(env) }
async function getTelegramConfig(env: Env): Promise<TelegramConfig> {
  const rows = await getDb(env).prepare(`SELECT key, value FROM settings WHERE key IN (${SETTING_KEYS.map(() => '?').join(',')})`).all<{ key: string; value: string }>([...SETTING_KEYS])
  const values = Object.fromEntries(rows.map((row) => [row.key, row.value])) as Record<string, string>
  const chatIds = parseChatIds(values.telegram_chat_id)
  return {
    enabled: isEnabled(values.telegram_automation_enabled, true),
    // chatId is where ALERTS are pushed (the first id); chatIds is who may ASK.
    chatId: chatIds[0] || '', chatIds,
    token: String(env.TELEGRAM_BOT_TOKEN || '').trim(),
    language: normalizeTelegramLanguage(values.telegram_language),
    shiftOverview: isEnabled(values.telegram_shift_overview_enabled, true),
    summary: Object.fromEntries(Object.entries(TELEGRAM_SUMMARY_SWITCHES)
      .map(([section, key]) => [section, String(values[key] ?? '').trim() === 'true'])) as TelegramSummarySections,
    // Everything is live after the first setup; individual category switches
    // remain available when a less noisy chat is preferred.
    categories: {
      sales: isEnabled(values.telegram_sales_enabled, true), status: isEnabled(values.telegram_status_enabled, true),
      // Unset follows the Sales switch: a customer return was a `sales` event
      // until 27 Sep 2026, so a shop that never touched the new switch keeps
      // exactly the return alerts it had -- on with Sales, off with it.
      returns: isEnabled(values.telegram_returns_enabled, isEnabled(values.telegram_sales_enabled, true)),
      fees: isEnabled(values.telegram_fees_enabled, true), stock_in: isEnabled(values.telegram_stock_in_enabled, true), stock_out: isEnabled(values.telegram_stock_out_enabled, true),
      // Owner, 5 Oct 2026: a non-admin's product edit is always announced unless this switch is set off.
      products: isEnabled(values.telegram_products_enabled, true),
      reviews: isEnabled(values.telegram_reviews_enabled, true),
      // Owner, 6 Oct 2026: low / out-of-stock alerts fire when a sale crosses the threshold (lib/stockCrossingAlert.ts). Unset means on.
      stock_alert: isEnabled(values.telegram_stock_alert_enabled, true),
    },
    topics: Object.fromEntries(TELEGRAM_TOPIC_KEYS.map((key) => [key, parseTelegramTopicId(values[key])])) as Record<TelegramTopicKey, number | undefined>,
  }
}

export const TELEGRAM_ERROR_CODES = [
  'telegram_token_missing', 'telegram_chat_missing', 'telegram_admin_url_invalid', 'telegram_webhook_failed', 'telegram_rejected', 'telegram_menu_failed', 'telegram_no_answer',
] as const
export type TelegramErrorCode = typeof TELEGRAM_ERROR_CODES[number]

/** `code` names the failure for the caller; the message keeps its English wording. */
export class TelegramError extends Error {
  readonly code: TelegramErrorCode

  constructor(code: TelegramErrorCode, message: string) {
    super(message)
    this.name = 'TelegramError'
    this.code = code
  }
}

function configurationProblem(config: TelegramConfig): TelegramError | null {
  if (!config.token) return new TelegramError('telegram_token_missing', 'Telegram bot token is not configured on this Worker.')
  if (!config.chatId) return new TelegramError('telegram_chat_missing', 'Enter the Telegram alerts chat ID in Settings.')
  return null
}
function commandProblem(config: TelegramConfig): TelegramError | null {
  return configurationProblem(config)
}
export function splitTelegramMessage(text: string): string[] {
  const chunks: string[] = []; let current = ''
  // Iterate the original text: a synthetic final newline would create an
  // empty message when the text length is an exact chunk-size multiple.
  for (const point of text) {
    if (current.length + point.length > 3900) { chunks.push(current); current = '' }
    current += point
  }
  if (current) chunks.push(current)
  return chunks
}

type TelegramSender = Pick<TelegramConfig, 'token' | 'chatId'>
const TELEGRAM_WAIT_MS = 10_000
const TELEGRAM_LOOKUP_WAIT_MS = 5_000
const isSilence = (error: unknown): boolean => ['TimeoutError', 'AbortError'].includes(String((error as { name?: unknown } | null)?.name))

function sendTelegramApi(config: TelegramSender, chatId: string, part: string, messageThreadId: number | undefined, timeoutMs: number): Promise<Response> {
  return fetch(`https://api.telegram.org/bot${config.token}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId, text: part, disable_web_page_preview: true,
      ...(messageThreadId ? { message_thread_id: messageThreadId } : {}),
    }),
    signal: AbortSignal.timeout(timeoutMs),
  }).catch((error) => {
    throw isSilence(error) ? new TelegramError('telegram_no_answer', 'Telegram did not answer. The message may still arrive. Look in the chat before you send it again.') : error
  })
}

/**
 * `retryOnce`: one more try after a 429 (waiting retry_after, at most 3 s) or a 5xx. Never after a thrown error or the
 * attempt timeout: Telegram may already have accepted the message, and a second send would show it twice.
 */
export type TelegramSendOptions = { retryOnce?: boolean; /** Never fall back to General: a topic that is gone throws with `topicGone`. */ topicOnly?: boolean }
const RETRY_WAIT_CAP_MS = 3000
const RETRY_WAIT_DEFAULT_MS = 500
const RETRYING_ATTEMPT_TIMEOUT_MS = 8000
const isTransientTelegramStatus = (status: number): boolean => status === 429 || (status >= 500 && status <= 599)

async function transientRetryWaitMs(response: Response): Promise<number> {
  if (response.status !== 429) return RETRY_WAIT_DEFAULT_MS
  try {
    const seconds = Number(JSON.parse(await response.text())?.parameters?.retry_after)
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(RETRY_WAIT_CAP_MS, Math.round(seconds * 1000))
  } catch { /* an unreadable answer waits the default */ }
  return RETRY_WAIT_DEFAULT_MS
}

// A forum topic the owner deleted or closed answers every send into it with
// HTTP 400 forever -- silently dropping every alert of that family until
// someone notices the chat has gone quiet. Refuter, 25 Sep 2026: retry once
// straight into the chat's General stream so the message still lands, and
// name the exact settings key in the warning so the owner knows what to fix.
// Any OTHER 400 (bad chat id, blocked bot, malformed text) keeps today's
// behaviour -- it throws, unretried.
const DELETED_TOPIC_MESSAGE = /message thread not found|topic_deleted|topic closed/i

async function postTelegram(config: TelegramSender, text: string, chatId = config.chatId, messageThreadId?: number, topicKey?: TelegramTopicKey, options: TelegramSendOptions = {}): Promise<void> {
  const timeoutMs = options.retryOnce ? RETRYING_ATTEMPT_TIMEOUT_MS : TELEGRAM_WAIT_MS
  for (const part of splitTelegramMessage(text)) {
    let retriesLeft = options.retryOnce ? 1 : 0
    const attempt = async (thread?: number): Promise<Response> => {
      const answered = await sendTelegramApi(config, chatId, part, thread, timeoutMs)
      if (retriesLeft <= 0 || !isTransientTelegramStatus(answered.status)) return answered
      retriesLeft -= 1
      const waitMs = await transientRetryWaitMs(answered)
      await new Promise<void>((resolve) => setTimeout(resolve, waitMs))
      return sendTelegramApi(config, chatId, part, thread, timeoutMs)
    }
    let response = await attempt(messageThreadId)
    if (!response.ok) {
      let body = await response.text().catch(() => '')
      if (response.status === 400 && messageThreadId && DELETED_TOPIC_MESSAGE.test(body)) {
        if (options.topicOnly) throw Object.assign(new TelegramError('telegram_rejected', 'The topic of this message was deleted or closed in Telegram; nothing was sent.'), { topicGone: true })
        console.warn(`Telegram: the topic for "${topicKey || 'message_thread_id'}" (chat ${chatId}, thread ${messageThreadId}) looks deleted or closed; retrying in General. Fix ${topicKey ? `the ${topicKey} setting` : 'the topic setting'} in Settings.`)
        response = await attempt()
        if (!response.ok) body = await response.text().catch(() => '')
      }
      if (!response.ok) throw new TelegramError('telegram_rejected', `Telegram rejected the message (${response.status})${body ? `: ${body.slice(0, 160)}` : ''}`)
    }
  }
}

const telegramEventIsOn = (config: TelegramConfig, type: TelegramEventType): boolean =>
  config.enabled && config.categories[type] && !configurationProblem(config)

export async function sendTelegramEvent(env: Env, event: TelegramEvent, options: TelegramSendOptions = {}): Promise<boolean> {
  return deliverTelegramEvent(await getTelegramConfig(env), event, options)
}

/** For events whose lines cost a read: one settings read, then `compose` runs only if the switches and chat id are set; null means nothing to send. */
export async function sendTelegramEventWhenOn(
  env: Env, type: TelegramEventType, compose: () => Promise<Omit<TelegramEvent, 'type'> | null>, options: TelegramSendOptions = {},
): Promise<boolean> {
  const config = await getTelegramConfig(env)
  if (!telegramEventIsOn(config, type)) return false
  const composed = await compose()
  return composed ? deliverTelegramEvent(config, { ...composed, type }, options) : false
}

async function deliverTelegramEvent(config: TelegramConfig, event: TelegramEvent, options: TelegramSendOptions): Promise<boolean> {
  if (!telegramEventIsOn(config, event.type)) return false
  // No default for `sales` or `status`: those alerts' headings name their
  // receipt number (owner's Sep 23 2026 samples, "🛍️ Sale Invoice /
  // វិក្កយបត្រការលក់: 20260923-153527" and "🧾 Invoice / វិក្កយបត្រ:
  // 20260922-110132"), which only formatSaleTelegramLines and
  // formatSaleStatusTelegramLines know, so their first line IS the heading.
  // A route's own heading still wins (a return).
  const heading: Partial<Record<TelegramEventType, string>> = { fees: '💸 Fee recorded', stock_in: '📥 Stock in', stock_out: '📤 Stock out' }
  // Per-message-family forum topic (owner's Telegram topics, 25 Sep 2026):
  // sales and status get their own topic each; fees, stock in and stock out
  // share the Expenses/Stock slots this event type maps onto.
  const eventTopic: Record<TelegramEventType, TelegramTopicKey> = {
    sales: 'telegram_topic_sales', status: 'telegram_topic_status', returns: 'telegram_topic_returns',
    fees: 'telegram_topic_expenses', stock_in: 'telegram_topic_stock', stock_out: 'telegram_topic_stock',
    products: 'telegram_topic_alerts', reviews: 'telegram_topic_alerts', stock_alert: 'telegram_topic_alerts',
  }
  // S4-8: the ONE place every event message becomes bilingual. Doing it on
  // the composed line (rather than in each builder) means the one route that
  // still assembles its lines inline -- routes/fees.ts's fee -- is covered
  // without editing a file another lane owns, and any line added later is
  // covered the moment its label is in the table.
  await postTelegram(config, withLanguage(config.language, () => [
    localizeTelegramHeading(event.heading || heading[event.type] || ''),
    // cleanLine trims, so the rest of a list row (telegramRowLines) gets its
    // indent back after cleaning. It continues the row above; it is not a
    // label row of its own to localize. A section marker (eventGroups) is
    // resolved to its titled `====Name/ខ្មែរ====` header HERE, inside
    // withLanguage, so it renders in the shop's own language setting instead
    // of whatever was left in telegramLang's module state when the route
    // built these lines.
    ...event.lines.map((line) => (line.startsWith(HANGING_INDENT)
      ? `${HANGING_INDENT}${cleanLine(line, 400)}`
      : line.startsWith(EVENT_SECTION_MARKER)
        ? sectionHeader(line.slice(EVENT_SECTION_MARKER.length) as TelegramLabelKey, REPORT_SECTION_EDGE)
        : localizeTelegramLine(cleanLine(line, 400)))),
  ].filter(Boolean).join('\n')), config.chatId, config.topics[eventTopic[event.type]], eventTopic[event.type], options)
  return true
}

export type TelegramCommandsState = 'connected' | 'not_connected' | 'unknown'
const WEBHOOK_INFO_TIMEOUT_MS = 3000

function commandWebhookUrl(env: Env): string {
  return `${String(env.BUSINESS_OS_ADMIN_URL || '').replace(/\/$/, '')}/api/telegram/webhook`
}

// "Configured" is not "connected": a webhook that was never registered, or was lost with a token
// change, leaves every command unanswered. Only the state is returned, nothing of WebhookInfo.
async function commandsState(env: Env, config: TelegramConfig): Promise<TelegramCommandsState> {
  if (configurationProblem(config)) return 'unknown'
  try {
    const response = await fetch(`https://api.telegram.org/bot${config.token}/getWebhookInfo`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      signal: AbortSignal.timeout(WEBHOOK_INFO_TIMEOUT_MS),
    })
    if (!response.ok) return 'unknown'
    const result = await response.json<{ ok?: boolean; result?: { url?: string } }>().catch(() => null)
    if (!result?.ok) return 'unknown'
    return result.result?.url === commandWebhookUrl(env) ? 'connected' : 'not_connected'
  } catch {
    return 'unknown'
  }
}

export async function getTelegramStatus(env: Env): Promise<{ configured: boolean; connected: boolean; enabled: boolean; commands: TelegramCommandsState }> {
  const config = await getTelegramConfig(env)
  return { configured: Boolean(config.token), connected: !configurationProblem(config), enabled: config.enabled, commands: await commandsState(env, config) }
}

/** What the command menu needs, all from this deployment's own settings: never from a request. */
export async function telegramMenuSettings(env: Env): Promise<{ token: string; alertsChatId: string; chatIds: string[]; describe: (doc: { en: string; km: string }) => string }> {
  const config = await getTelegramConfig(env); const problem = configurationProblem(config)
  if (problem) throw problem
  return {
    token: config.token, alertsChatId: config.chatId, chatIds: config.chatIds,
    describe: (doc) => withLanguage(config.language, () => bi(doc.en, doc.km)),
  }
}

export async function sendTelegramTest(env: Env): Promise<void> {
  const config = await getTelegramConfig(env); const problem = configurationProblem(config)
  if (problem) throw problem
  // One confirmation line, then the reference. The sentence that used to sit
  // between them -- "Every notification category is on by default; turn any
  // off in Settings" -- explained Settings to a reader who was standing in
  // Settings, having just pressed the button there. It was the last
  // explanatory sentence the bot sent.
  await postTelegram(config, withLanguage(config.language, () => [
    `✅ ${bi('Business OS alerts and commands are connected.', 'ការជូនដំណឹង និងពាក្យបញ្ជា Business OS បានភ្ជាប់រួចរាល់។')}`,
    '',
    telegramCommandReference(),
  ].join('\n')), config.chatId, config.topics.telegram_topic_alerts, 'telegram_topic_alerts')
  await configureTelegramWebhook(env)
}

// ---- Reports (S4-9) --------------------------------------------------------
// Every report is bilingual and every report takes a DAY. `/report 09/01/2026`
// answering only for "today" was the gap: the shop asks about yesterday's till
// far more often than about the current one.

/** One business day (UTC+7) of a UTC timestamp column, as a bound clause. */
const dayClause = (column: string): string => localDateRangeClause(column, '@date', '@date')

type UnitBucket = { count: number; quantity: number } | null | undefined
/** Kernel-derived, so it carries what the kernel knows and the old SUM did not:
 *  how many receipts were VOIDED, and how much was refunded. Profit, delivery
 *  and credit ride along because the day summary now leads with the SAME five
 *  totals the shift report leads with -- one header shape for every report
 *  (the owner's "arrange all reports more concise with breakdowns clearly"),
 *  and no second definition: they are `getSalesTotals` fields, unaltered.
 *  There is no riel half: the kernel's revenue is USD (salesAnalytics.ts's
 *  header), and the column the old code summed for a `khr` was a different
 *  quantity, not a translation of this one. */
type SalesBucket = {
  count: number; usd: number; cancelled: number; refundUsd: number
  profitUsd: number; deliveryFeeUsd: number; creditUsd: number
  /** Revenue and profit without Not Paid sales; optional for callers without the kernel (the pure tests). */
  usdWithoutNotPaid?: number; profitWithoutNotPaidUsd?: number
  // The courier money actually paid out on the day's sales, in both
  // currencies: courierPayoutsWhere (lib/shiftReconciliation.ts), the query
  // the shift report's delivery cost reads, which leaves out a payout that is
  // also recorded as a linked delivery fee (the fees below carry that one).
  // NOT the kernel's delivery_actual_cost_usd: that total is the raw column,
  // unguarded, and the old day summary counted such a payout twice. It rides
  // along for ONE reason: the day summary and the shift report print the same
  // word "Expenses", so they have to split and add up the same things. See
  // expenseTotals() below. The riel half is optional only for callers without
  // a database (the pure tests); absent means none.
  deliveryCostUsd: number; deliveryCostKhr?: number
  /**
   * Stock removed entirely over the window, priced at cost -- the owner's
   * "if remove directly it also counts toward losses. as cost price no
   * selling price means loss" (Sep 14 2026). OPTIONAL on purpose: the kernel
   * omits the key when it could not scope the window to stock movements, and
   * a missing figure must not print as "Loss $0.00", which would assert that
   * nothing was destroyed.
   */
  removalLossUsd?: number
  /** Of the removed units, how many carried no cost anywhere -- p5/losses
   *  (Sep 15 2026), owner: "i see the report says row removed has 1 no cost
   *  price. this is impossible find issue and fix". Never dropped silently. */
  removalLossUnvaluedUnits?: number
  /** Broken, lost and not sorted, and revenue and profit with the loss taken off. */
  removalLossParts?: RemovalLossParts
  /** getSalesTotals' cost_missing_snapshot_lines / cost_known_lines: profit rests on these lines. Absent = not measured. */
  costMissingLines?: number; costKnownLines?: number
}
/** The day's fees: every one (`usd`/`khr`) and the subset typed 'delivery'
 *  (`deliveryUsd`/`deliveryKhr`), off ONE scan (FEE_SPLIT_COLUMNS). The subset
 *  is optional only for callers without a database (the pure tests): absent
 *  means no fee is known to be delivery-typed. /fees prints `usd`/`khr`, the
 *  total of the fee records it lists. */
type FeeBucket = { count: number; usd: number; khr: number; deliveryUsd?: number; deliveryKhr?: number } | null | undefined
type DayStats = { date: string; sales: SalesBucket; fees: FeeBucket; stockIn: UnitBucket; stockOut: UnitBucket }
type CashierRow = { cashier: string; count: number; usd: number }

/** One business day as kernel filters. The shift report next door already
 *  reads its money this way (shiftFigures); the day/cashier/sales reports
 *  did not, and that was the whole defect. */
const dayFilters = (date: string): SalesFilters => ({ startDate: date, endDate: date, branchId: null })

// CORRECTED Sep 6 2026 (owner ask N6). The sales figure was
// `SUM(total_usd), SUM(total_khr) FROM sales` over the day with NO status
// filter at all, so it counted VOIDED receipts as takings, included tax and
// the delivery fee in what it called sales, and subtracted no refund. It
// disagreed with the Sales page, the Dashboard, the Reports hub and with the
// shift report inside this very file. It now reads the same kernel as all of
// them -- one implementation, not a lookalike.
//
// The KHR half is gone rather than reproduced: the kernel has ONE canonical
// revenue and it is USD (see salesAnalytics.ts's header). The old `khr` was
// SUM(total_khr) over every row including the voided ones -- a different
// quantity from this one, not a translation of it. money() prints just the
// dollars when the riel side is zero.
async function dayStats(env: Env, date: string, salesTotals: Promise<SalesTotals> = getSalesTotals(env, dayFilters(date))): Promise<DayStats> {
  const db = getDb(env)
  // The kernel's own "active sales on this day" clause, so the courier half
  // is read over exactly the sales the revenue above is.
  const courierWhere = whereActiveSales('sales', dayFilters(date))
  const [totals, fees, courier, stockIn, stockOut] = await Promise.all([
    salesTotals,
    db.prepare(`SELECT COUNT(*) AS count, ${FEE_SPLIT_COLUMNS} FROM fees WHERE fee_date = @date`)
      .get<{ count: number; usd: number; khr: number; delivery_usd: number; delivery_khr: number }>({ date }),
    courierPayoutsWhere(env, [courierWhere.sql], courierWhere.params),
    db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(quantity), 0) AS quantity FROM inventory_movements WHERE ${stockDigestInWhere()} AND ${dayClause('created_at')}`).get<{ count: number; quantity: number }>({ date }),
    db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(quantity), 0) AS quantity FROM inventory_movements WHERE ${stockDigestOutWhere()} AND ${dayClause('created_at')}`).get<{ count: number; quantity: number }>({ date }),
  ])
  return {
    date,
    sales: {
      count: totals.tx_count, usd: totals.revenue_usd,
      cancelled: totals.cancelled_tx_count, refundUsd: totals.refund_usd,
      profitUsd: totals.profit_usd, deliveryFeeUsd: totals.delivery_usd,
      usdWithoutNotPaid: totals.revenue_without_not_paid_usd, profitWithoutNotPaidUsd: totals.profit_without_not_paid_usd,
      // What Not Paid sales still owe (owner, 21 Oct 2026), a POSITIVE memo
      // never subtracted from anything.
      creditUsd: totals.not_paid_owed_usd,
      // The courier half of the delivery cost, off the SAME query the shift
      // report's delivery cost reads (courierPayoutsWhere), over this day's
      // sales -- not the kernel's raw delivery_actual_cost_usd, which counts
      // a payout that is also a linked delivery fee a second time.
      deliveryCostUsd: courier.usd,
      deliveryCostKhr: courier.khr,
      // Stock destroyed outright, at cost. Same kernel field the Reports hub
      // and the Dashboard read, so the three surfaces cannot disagree. Note
      // the `stockOut` line below is NOT this figure: it counts quantity over
      // remove + transfer_out + move_out, and a transfer is not a loss.
      removalLossUsd: totals.removal_loss_usd,
      removalLossUnvaluedUnits: totals.removal_loss_unvalued_qty,
      removalLossParts: removalLossPartsOf(totals),
      costMissingLines: totals.cost_missing_snapshot_lines, costKnownLines: totals.cost_known_lines,
    },
    fees: fees && {
      count: Number(fees.count) || 0, usd: Number(fees.usd) || 0, khr: Number(fees.khr) || 0,
      deliveryUsd: Number(fees.delivery_usd) || 0, deliveryKhr: Number(fees.delivery_khr) || 0,
    },
    stockIn,
    stockOut,
  }
}

// "cashier user" in the ask: who rang up how much, on that day. Same kernel,
// sliced by cashier -- so a cashier's line and the Sales total above it are
// the same number cut two ways, and the per-cashier lines sum to the total.
// (They did not: the old query counted voided receipts and gross totals.)
async function cashierTotals(env: Env, date: string, otherLabel: string): Promise<CashierRow[]> {
  const rows = await getSalesGroupedTotals(env, dayFilters(date), 'cashier', 2000)
  // Receipts and money only. The per-cashier VOID count used to ride along on
  // this row; the day block above already reports the day's cancelled count,
  // and repeating it per cashier is exactly the kind of second figure the
  // owner asked us to take out of the message.
  // Twelve lines at most, the tail folded into one "Other" line so the list
  // still adds up to the Sales figure above it.
  return foldRows(rows.map((row) => ({
    cashier: row.label || 'Unknown',
    count: row.tx_count,
    usd: row.revenue_usd,
  })), 12, (rest) => ({
    cashier: otherLabel,
    count: rest.reduce((sum, row) => sum + (Number(row.count) || 0), 0),
    usd: round4(rest.reduce((sum, row) => sum + (Number(row.usd) || 0), 0)),
  }))
}

/**
 * `YYYY-MM-DD` -> `dd/mm/yyyy`. The project pins dd/mm/yyyy + 24-hour
 * everywhere (consistency-audit.md; formatBusinessDateTime above), so a report
 * header must not invent a second date shape.
 */
export function formatBusinessDay(isoDate: string): string {
  const parts = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/)
  return parts ? `${parts[3]}/${parts[2]}/${parts[1]}` : String(isoDate || '')
}

const reportTitle = (icon: string, en: string, km: string, date?: string): string =>
  `${icon} ${bi(en, km)}${date ? `: ${formatBusinessDay(date)}` : ''}`

// The stock lines are the only place a bilingual counter still earns its
// keep: "12 · 340" would not say which half is movements and which is units.
// Everywhere else the label already names the noun, so the counter went.
const counted = (count: unknown, noun: 'movement(s)' | 'unit(s)'): string =>
  localizeTelegramValue(`${Number(count) || 0} ${noun}`)

/**
 * "Expenses" -- the ONE split, shared by the shift report, the day summary
 * and the Reports overview because they print the same words for it:
 * composeShiftFigures (lib/shiftReconciliation.ts), the function the in-app
 * shift report renders.
 *
 *   Actual delivery cost = courier payouts on the sales + fees typed 'delivery'
 *   Other expenses       = every remaining fee
 *   Total                = the two, in both currencies
 *
 * That is the owner's rule (24 Sep 2026, memory shop-paid-delivery-cancels-out):
 * the delivery money the business counts is what the courier was actually
 * paid -- on the sale, or by hand and entered as a delivery expense -- and it
 * is counted once. courierPayoutsWhere leaves out a payout that is also
 * recorded as a linked delivery fee, so the fee is that payout's one count.
 *
 * History. Until Sep 7 2026 the day header added up the fees table alone. The
 * shift report then moved delivery-typed fees into the delivery cost (H-io #2,
 * 27 Sep 2026) while this function still added the kernel's raw courier
 * dollars to ALL fees, so at one close `/shift` said delivery $13.00 and the
 * overview and `/report` said $3.00 plus $14.00 other (R-telegram E2, 27 Sep
 * 2026) -- and a payout that was also a linked fee counted twice, and the
 * riel half of the courier money was dropped. An UNRECORDED courier cost is
 * NULL and sums as nothing; a half that is zero prints no row.
 *
 * ARITHMETIC ONLY (Sep 21 2026). Each report draws its own Expenses SECTION --
 * the shift lists the individual expenses, the day summary and the overview
 * have no per-fee rows to list (expenseSectionRows) -- so the shared thing is
 * the split, not the layout.
 */
type ExpenseInput = Partial<ShiftMoney> | null | undefined
type ExpenseSplit = { deliveryCost: ShiftMoney; other: ShiftMoney; total: ShiftMoney }
function expenseTotals(input: { fees: ExpenseInput; deliveryFees: ExpenseInput; courier: ExpenseInput }): ExpenseSplit {
  const split = composeShiftFigures({
    opening: null, counted: null, totals: null,
    expenses: input.fees, deliveryFees: input.deliveryFees, courier: input.courier,
  })
  const deliveryCost = split.delivery_cost
  const other = split.other_expenses
  return { deliveryCost, other, total: { usd: round2(deliveryCost.usd + other.usd), khr: deliveryCost.khr + other.khr } }
}
const hasMoney = (value: ShiftMoney): boolean => value.usd !== 0 || value.khr !== 0

/**
 * The Expenses rows of the day summary and the Reports overview -- the same
 * rows on both. The two component lines print only when the total really has
 * two parts: with one part the total IS that part, and printing it twice under
 * two names is the repeated figure the owner asked us to take out.
 */
function expenseSectionRows(expenses: ExpenseSplit): string[] {
  const rows: string[] = []
  if (hasMoney(expenses.deliveryCost) && hasMoney(expenses.other)) {
    rows.push(
      labeled('deliveryCost', money(expenses.deliveryCost.usd, expenses.deliveryCost.khr)),
      labeled('expensesOther', money(expenses.other.usd, expenses.other.khr)),
    )
  }
  if (hasMoney(expenses.total)) rows.push(labeled('total', money(expenses.total.usd, expenses.total.khr)))
  return rows
}

// ---- The sectioned layout (owner, Sep 21 2026) -----------------------------
// "Shift should look something like this ... just smarter and compact, same
// for other telegram report enough spacing and separations that it feels easy
// to read and clean, using dividers, numbered list, etc... title etc..."
//
// Every report is: a TITLE line, then titled sections. Inside a section every
// row opens with `·` -- one figure per line, or one list entry per line --
// and only the items under a /sales receipt stay numbered.
//
// Sep 23 2026 the drawn rule and the `N.` number that opened each section
// went. A section now opens with ONE line, its name between two edges and
// nothing drawn above it. Since 25 Sep 2026 EVERY report shares the same
// glyph, `=`: `====Sales/ការលក់====` in the day summary, /sales, /fees,
// /stock, /inventory AND the shift report alike (REPORT_SECTION_EDGE and
// SHIFT_SECTION_EDGE, both `=` now -- see telegramLang.ts). Five marks a
// side is the most: sectionHeader takes fewer when five would push the line
// onto a second row. RULE is left for what separates WHOLE blocks: the shift
// reports a `/shift` answer joins, and the command reference.

/** The most marks a section header stands on either side of its name. */
const SECTION_EDGE_MARKS = 5

/**
 * `=====Sales / ការលក់=====` -- a section's name between its marks, on one
 * line, with nothing drawn above it. The mark names the family:
 * REPORT_SECTION_EDGE or SHIFT_SECTION_EDGE.
 *
 * Five a side is the most, not a fixed count. Owner, Sep 23 2026: "for the
 * header marks, make sure the line stays in one line/row. this means you can
 * use less header marks if it pushes to next row for the telegram message."
 * So a header takes the most marks, up to five a side, that keep it within
 * one phone row -- TELEGRAM_ROW_WIDTH, counted with `.length` exactly as
 * telegramRowLines counts a row -- and never fewer than one:
 * `---Cash count / ការរាប់សាច់ប្រាក់---`. A name that fills the row on its
 * own keeps one mark a side, because the marks are what make it a header:
 * `=Latest receipts / វិក្កយបត្រចុងក្រោយ=` is 36 by that count before its
 * marks, and `.length` counts every Khmer vowel sign and subscript as a
 * character, so it takes 29 characters on screen.
 *
 * Exported for scripts/test-telegram-shift-report-pure.cjs.
 */
export const sectionHeader = (key: TelegramLabelKey, edge: string): string => {
  const name = label(key)
  const marks = edge.repeat(Math.max(1, Math.min(SECTION_EDGE_MARKS, Math.floor((TELEGRAM_ROW_WIDTH - name.length) / 2))))
  return `${marks}${name}${marks}`
}

/** A section the shop has no rows for still prints, so the shape of the
 *  message never moves (the owner's reference shows every section, empty
 *  ones included).
 *
 *  `N/A` since Sep 22 2026 (owner: "show n/a"). The bare `—` it replaced read
 *  as a rendering accident -- a row whose value failed to print -- rather than
 *  as the fact that there is nothing to report. `N/A` is left untranslated on
 *  purpose: it is the same two letters in the Khmer half of every form in this
 *  app, and a Khmer paraphrase of "no data" would be longer than the rows it
 *  stands in for. The shift report's Close row says the same `N/A` while the
 *  shift is still open (the owner's Sep 23 2026 sample: "Close / បិទ: N/A"). */
const NOT_APPLICABLE = 'N/A'
const EMPTY_SECTION = `${ROW_BULLET}${NOT_APPLICABLE}`

/**
 * `· Total: 24 · Cancelled: 1 · Edited: 2` -- one compact row for counts of
 * the SAME thing. The first entry always prints (a shift that rang nothing up
 * still states it); the rest only when they are non-zero.
 *
 * Composed from `label()` rather than `labeled()`: this is ONE row carrying
 * several pairs, so it opens with ONE bullet.
 */
const countRow = (entries: Array<[TelegramLabelKey, number]>): string =>
  ROW_BULLET + entries.filter(([, value], index) => index === 0 || value > 0).map(([key, value]) => `${label(key)}: ${value}`).join(' · ')

/**
 * At most `limit` rows; everything past it folds into ONE "Other" row, so a
 * capped breakdown still adds up to the section's own total instead of
 * quietly losing the tail.
 */
function foldRows<T>(rows: T[], limit: number, fold: (rest: T[]) => T): T[] {
  return rows.length <= limit ? rows : [...rows.slice(0, limit - 1), fold(rows.slice(limit - 1))]
}

/**
 * The day summary -- `/report`, and the scheduled push.
 *
 * SAME SHAPE AS THE SHIFT REPORT, deliberately (owner, Sep 6 2026: "arrange
 * all reports more concise with breakdowns clearly", and Sep 21 2026: "same
 * for other telegram report ... using dividers, numbered list, etc... title
 * etc..."): a title line, then titled sections -- Sales, Invoices, Expenses,
 * Stock, Cashiers -- one figure per line, a zero-value line simply not
 * printed, and not one explanatory sentence. Two people reading the evening
 * `/report` and tonight's shift message see the same section titles carrying
 * the same figures in the same order.
 *
 * Each section opens with `=====Sales / ការលក់=====` since Sep 23 2026
 * (owner: "for telegram reports, instead of plain line ------we can do
 * =====section name===== instead."): no rule above it and no number in
 * front, and the cashier list is `·` rows like every figure.
 *
 * Credit is a POSITIVE "Credit $n" line, never a negative and never
 * subtracted from the totals above it: it is unpaid revenue that already
 * counts in Sales and Profit.
 *
 * `categories` is the owner's per-category switch set, unchanged: a category
 * that is off takes its own lines out and nothing else. `extra` holds the
 * overview sections the owner switched on (TELEGRAM_SUMMARY_SWITCHES), added
 * on top of these and never in place of them.
 *
 * Exported for scripts/test-telegram-shift-report-pure.cjs, which renders it
 * with no database at all -- the same reason formatShiftReport is exported.
 */
export function formatDaySummary(stats: DayStats, cashiers: CashierRow[], categories?: TelegramCategories, extra: SummarySectionFigures = {}): string {
  const showSales = categories?.sales !== false
  const lines = [reportTitle('📊', 'Business summary', 'សង្ខេបអាជីវកម្ម', stats.date)]
  // A section with no rows still prints its heading and says N/A, the rule
  // every other report already follows (the shift report and /fees). It used
  // to return here, so a quiet day's /report stopped after its second section
  // and the reader had to work out whether the shop had no expenses or
  // whether the message had been cut short. A category the owner switched
  // OFF is still removed entirely -- that gate is the `if (showSales)`-style
  // check at each call site, not this emptiness.
  const section = (key: TelegramLabelKey, rows: string[], enabled = true): void => {
    // Switched OFF is not the same fact as empty, and only the call site
    // knows which one it has: a category the owner turned off leaves no
    // heading, while a category that is on and simply had nothing today says
    // N/A under its heading.
    if (!enabled) return
    lines.push(sectionHeader(key, REPORT_SECTION_EDGE), ...(rows.length ? rows : [EMPTY_SECTION]))
  }

  // Expenses is computed first because the Sales section needs one figure out
  // of it: the courier money. See the Expenses comment below. The fees
  // switch takes the fees table's rows -- the delivery-typed ones included --
  // and the sales switch takes the courier money paid on the sales.
  const showExpenses = categories?.fees !== false
  const expenses = expenseTotals({
    fees: showExpenses ? { usd: stats.fees?.usd, khr: stats.fees?.khr } : null,
    deliveryFees: showExpenses ? { usd: stats.fees?.deliveryUsd, khr: stats.fees?.deliveryKhr } : null,
    courier: showSales ? { usd: stats.sales?.deliveryCostUsd, khr: stats.sales?.deliveryCostKhr } : null,
  })

  // Sales -- Revenue and Profit print even at $0.00: a day that took
  // nothing is a fact the owner wants stated, not a blank. Every other line
  // is dropped when it is zero.
  if (showSales) {
    const sales = [labeled('revenue', usd(stats.sales?.usd)), ...paidOnlyRows('revenuePaidOnly', stats.sales?.usd, stats.sales?.usdWithoutNotPaid)]
    if (extra.sales?.totalDiscountUsd) sales.push(labeled('totalDiscount', usd(extra.sales.totalDiscountUsd)))
    sales.push(labeled('profit', profitValue(stats.sales?.profitUsd, stats.sales?.costMissingLines, stats.sales?.costKnownLines)))
    sales.push(...paidOnlyRows('profitPaidOnly', stats.sales?.profitUsd, stats.sales?.profitWithoutNotPaidUsd))
    if (stats.sales?.deliveryFeeUsd) sales.push(labeled('deliveryFee', usd(stats.sales.deliveryFeeUsd)))
    // The courier money is a SALES figure -- it comes out of the day's
    // deliveries, not out of the fees table -- and it is normally reported
    // under Expenses with the shop's own fees. With Expenses switched off
    // there is no section to report it in, so it stays here, beside the fee
    // the customer was charged, rather than disappearing with a switch that
    // was only ever about the fees table. With the fees switched off the
    // split's delivery cost is exactly that courier money, in both currencies.
    if (!showExpenses && hasMoney(expenses.deliveryCost)) sales.push(labeled('deliveryCost', money(expenses.deliveryCost.usd, expenses.deliveryCost.khr)))
    if (stats.sales?.creditUsd) sales.push(labeled('credit', notPaidValue(stats.sales.creditUsd, extra.sales)))
    // Directly below Not Paid, the owner's "also add one row below unpaid in
    // reports as well". One number, no sentence. Like Not Paid it is a
    // POSITIVE memo and is never subtracted from the lines above -- those stay
    // the canonical figures the app's own stats show.
    sales.push(...removalLossRows(stats.sales))
    if (stats.sales?.refundUsd) sales.push(labeled('refunds', usd(stats.sales.refundUsd)))
    section('sales', sales)
    // Invoices -- the counts, on their own. They are the breakdown of the
    // Revenue above (refunds subtracted, voids contributing nothing), never a
    // second total.
    section('invoices', [countRow([['total', Number(stats.sales?.count) || 0], ['cancelled', Number(stats.sales?.cancelled) || 0]])])
    if (extra.sales) section('received', receivedRows(extra.sales.received))
  }

  // Expenses -- the SAME split the shift report prints, through the same
  // function (composeShiftFigures, via expenseTotals): the delivery cost is
  // the courier money paid on the day's sales plus the fees typed 'delivery',
  // the other expenses are every remaining fee, and the total is both.
  const expenseRows = expenseSectionRows(expenses)
  // OFF means gone -- no heading and no `N/A` placeholder. It used to stay
  // alive whenever Sales was on, so a shop that switched Expenses off was
  // still sent the Expenses heading with `· N/A` under it on every quiet
  // day: a section they had asked not to see, saying nothing. `N/A` is for a
  // section that is ON and had nothing today; that distinction is the whole
  // point of the `enabled` argument.
  section('expenses', expenseRows, showExpenses)
  if (extra.expenses) section('eachExpense', eachExpenseRows(extra.expenses), showExpenses)

  // Stock
  const stock: string[] = []
  if (categories?.stock_in !== false && (stats.stockIn?.count || stats.stockIn?.quantity)) stock.push(labeled('stockIn', `${counted(stats.stockIn?.count, 'movement(s)')} · ${counted(stats.stockIn?.quantity, 'unit(s)')}`))
  if (categories?.stock_out !== false && (stats.stockOut?.count || stats.stockOut?.quantity)) stock.push(labeled('stockOut', `${counted(stats.stockOut?.count, 'movement(s)')} · ${counted(stats.stockOut?.quantity, 'unit(s)')}`))
  section('stock', stock, categories?.stock_in !== false || categories?.stock_out !== false)

  // Cashiers -- name, receipts, money. The bilingual "receipt(s)" counter
  // is dropped here and only here: the section is a list of cashiers, so the
  // count needs no noun, and repeating a two-language word on every bullet is
  // what made this block long.
  section('cashiers', cashiers.flatMap((row) => telegramRowLines(`${ROW_BULLET}${cleanLine(row.cashier, 60)}:`, [`${Number(row.count) || 0} · ${usd4(row.usd)}`])))
  if (extra.cashiers?.branches) section('branches', extra.cashiers.branches.flatMap((row) => countedRowLines(row, 60, 4)), showSales)
  if (extra.products) {
    section('topProducts', topProductRows(extra.products), showSales)
    section('lowStock', lowStockSectionRows(extra.products), showSales)
  }
  if (extra.returns) section('returns', returnsRows(extra.returns.count, extra.returns.usd, extra.returns))
  if (extra.compare) section('compare', compareRows(Number(stats.sales?.usd) || 0, extra.compare), showSales)
  return lines.join('\n')
}

/** Settings → "Send today's summary": today's /report, into the Summary topic. */
export async function sendTelegramTodaySummary(env: Env, nowMs: number = Date.now()): Promise<void> {
  const config = await getTelegramConfig(env); const problem = configurationProblem(config)
  if (problem) throw problem
  const report = await dayReport(env, businessToday(nowMs), config.language, config.categories, config.summary, nowMs)
  await postTelegram(config, report, config.chatId, config.topics.telegram_topic_reports, 'telegram_topic_reports')
}

/** The one day summary behind /report and "Send today's summary": the whole shop's day, switched-on sections on top. */
async function dayReport(
  env: Env, date: string, language: TelegramLanguage, categories?: TelegramCategories,
  summary: TelegramSummarySections = NO_SUMMARY_SECTIONS, nowMs: number = Date.now(),
): Promise<string> {
  const totals = getSalesTotals(env, dayFilters(date))
  const otherLabel = withLanguage(language, () => label('other'))
  const [stats, cashiers, extra] = await Promise.all([
    dayStats(env, date, totals),
    cashierTotals(env, date, otherLabel),
    anySummarySection(summary)
      ? summarySectionFigures(env, summaryScope({ business_date: date, branch_id: null }, nowMs), totals, summary, { otherLabel, cashierListShown: true })
      : undefined,
  ])
  return withLanguage(language, () => formatDaySummary(stats, cashiers, categories, extra))
}

async function salesReport(env: Env, date: string, language: TelegramLanguage): Promise<string> {
  const db = getDb(env); const stats = await dayStats(env, date)
  // Voided receipts are excluded here for the same reason they contribute 0
  // to the total above: listing one under a total it is not part of invites
  // exactly the reconciliation the owner asked us to end. The count of them
  // is printed by formatDaySummary instead.
  const sales = await db.prepare(`SELECT id, receipt_number, cashier_name, total_usd, total_khr FROM sales WHERE ${dayClause('created_at')} AND ${recognizedExpr('')} ORDER BY created_at DESC LIMIT 5`).all<{ id: number; receipt_number: string | null; cashier_name: string | null; total_usd: number; total_khr: number }>({ date })
  if (!sales.length) {
    return withLanguage(language, () => `${reportTitle('🛍️', 'Sales', 'ការលក់', date)}\n${bi('No sales recorded on this day.', 'គ្មានការលក់បានកត់ត្រាក្នុងថ្ងៃនេះទេ។')}`)
  }
  const ids = sales.map((sale) => sale.id)
  const items = await db.prepare(`SELECT sale_id, product_name, quantity, applied_price_usd, applied_price_khr FROM sale_items WHERE sale_id IN (${ids.map(() => '?').join(',')}) ORDER BY id ASC`).all<{ sale_id: number; product_name: string | null; quantity: number; applied_price_usd: number; applied_price_khr: number }>(ids)
  const bySale = new Map<number, typeof items>(); for (const item of items) bySale.set(item.sale_id, [...(bySale.get(item.sale_id) || []), item])
  // The same sectioned shape as every other report (Sep 21 2026): the money,
  // the count, then the list -- each under its own `=====` header.
  return withLanguage(language, () => {
    const lines = [
      reportTitle('🛍️', 'Sales', 'ការលក់', date),
      sectionHeader('sales', REPORT_SECTION_EDGE), labeled('revenue', usd(stats.sales?.usd)),
      ...paidOnlyRows('revenuePaidOnly', stats.sales?.usd, stats.sales?.usdWithoutNotPaid),
      sectionHeader('invoices', REPORT_SECTION_EDGE), countRow([['total', Number(stats.sales?.count) || 0], ['cancelled', Number(stats.sales?.cancelled) || 0]]),
      sectionHeader('latestReceipts', REPORT_SECTION_EDGE),
    ]
    const nest = '   '
    for (const sale of sales) {
      lines.push(...telegramRowLines(`${ROW_BULLET}${sale.receipt_number || `#${sale.id}`}`, [
        `· ${money(sale.total_usd, sale.total_khr)}`,
        `· ${localizeTelegramValue(cleanLine(sale.cashier_name || 'No cashier'))}`,
      ]))
      const saleItems = bySale.get(sale.id) || []
      // The same `1. name qty × price = total` equation the sale alert
      // prints (formatSaleTelegramLines), indented under its receipt. It
      // used to read `   2 × name — $1.00`: a different order, a different
      // separator, and no line total, so the one number the reader wanted
      // was the one they had to multiply out themselves.
      saleItems.slice(0, 4).forEach((item, index) => {
        const quantity = Number(item.quantity) || 0
        lines.push(...telegramRowLines(`${index + 1}. ${cleanLine(item.product_name || 'Item', 100)}`, [
          `${quantity} × ${money(item.applied_price_usd, item.applied_price_khr)}`,
          `= ${money(round2(quantity * (Number(item.applied_price_usd) || 0)), Math.round(quantity * (Number(item.applied_price_khr) || 0)))}`,
        ], nest))
      })
      // Indented under its receipt like the item lines above it, and worded by
      // the one helper the alert builders' continuation also goes through. It
      // used to localize only the NOUN -- `+ 3 more មុខទំនិញ` -- leaving the
      // English "more" in a Khmer-only shop's message.
      if (saleItems.length > 4) lines.push(`${nest}${moreItems(saleItems.length - 4)}`)
    }
    return lines.join('\n')
  })
}

async function feesReport(env: Env, date: string, language: TelegramLanguage): Promise<string> {
  const db = getDb(env); const stats = await dayStats(env, date)
  const fees = await db.prepare('SELECT fee_type, label, amount_usd, amount_khr FROM fees WHERE fee_date = @date ORDER BY id DESC LIMIT 8').all<{ fee_type: string; label: string | null; amount_usd: number; amount_khr: number }>({ date })
  // Total, then the records themselves. The record COUNT is gone: the bullets
  // under it are the records, so printing how many of them there are is the
  // repeated figure the owner asked us to drop.
  return withLanguage(language, () => {
    const lines = [
      reportTitle('💸', 'Expenses', 'ចំណាយ', date),
      sectionHeader('expenses', REPORT_SECTION_EDGE), labeled('total', money(stats.fees?.usd, stats.fees?.khr)),
      sectionHeader('eachExpense', REPORT_SECTION_EDGE),
    ]
    if (!fees.length) lines.push(EMPTY_SECTION)
    // Parentheses, not an em dash, join the fee type and its optional label --
    // a trailing "type: label:" double colon reads worse than "type (label):".
    for (const fee of fees) lines.push(...telegramRowLines(`${ROW_BULLET}${cleanLine(fee.fee_type)}${fee.label ? ` (${cleanLine(fee.label, 90)})` : ''}:`, [money(fee.amount_usd, fee.amount_khr)]))
    return lines.join('\n')
  })
}

// Same OR as the notification bell: /stock and /lowstock report BOTH tiers
// in one list, so filtering on the low fragment alone would take the
// out-of-stock rows down with the low ones when the alert is switched off.
const lowOrOutOfStockSql = (lowThresholdSql: string): string =>
  `(COALESCE(stock_quantity, 0) <= ${lowThresholdSql} OR COALESCE(stock_quantity, 0) <= COALESCE(out_of_stock_threshold, 0))`

function lowStockRowLines(row: LowStockRow): string[] {
  const out = Number(row.stock_quantity || 0) <= Number(row.out_of_stock_threshold || 0)
  return telegramRowLines(`${ROW_BULLET}${out ? bi('OUT', 'អស់ស្តុក') : bi('LOW', 'ស្តុកទាប')}: ${cleanLine(row.name, 120)}:`, [`${Number(row.stock_quantity || 0)} (⚠ ${Number(row.low_threshold)})`])
}

const STOCK_OUT_MOVEMENT = "movement_type IN ('remove', 'transfer_out', 'move_out')"
// A Revert (and a History Undo, same 'revert:' stamp) corrects an earlier
// record; it is not today's business, so the digest never counts it. Owner,
// 1 Oct 2026: a Revert works like cancelling a sale, so the row it reverted
// leaves the count too, on whatever day the report asks for (/report takes any
// past day); a row whose Revert was itself reverted counts again. The Stock
// Changes ledger still shows both. Written against the table name, so every
// caller reads inventory_movements unaliased.
// The chain rule of stockInSessionsQuery.ts revertChainOpenSql (odd depth = reverted now),
// spelled out here because this module is loaded by many tests with hand-written module
// maps; test-telegram-digest-excludes-reverts-pure.cjs pins that the two stay identical.
export const REVERTED_NOW_SQL = `EXISTS (
    WITH RECURSIVE revert_chain(id, depth) AS (
      SELECT rv.id, 1 FROM inventory_movements rv
      WHERE rv.reference_id = 'revert:' || CAST(inventory_movements.id AS TEXT) AND rv.id > inventory_movements.id
      UNION ALL
      SELECT rv.id, chain.depth + 1 FROM inventory_movements rv
      JOIN revert_chain chain ON rv.reference_id = 'revert:' || CAST(chain.id AS TEXT)
      WHERE rv.id > chain.id
    )
    SELECT 1 FROM revert_chain chain WHERE chain.depth % 2 = 1
      AND NOT EXISTS (SELECT 1 FROM inventory_movements next_revert
        WHERE next_revert.reference_id = 'revert:' || CAST(chain.id AS TEXT) AND next_revert.id > chain.id)
  )`
const notARevert = (): string => `(reference_id IS NULL OR CAST(reference_id AS TEXT) NOT LIKE 'revert:%') AND NOT ${REVERTED_NOW_SQL}`
// 'stock_in' is the legacy string the unified stock-in session used to write
// (see stockInSessionsQuery.ts's STOCK_RECEIPT_MOVEMENT_TYPES) -- without it
// this digest under-counted every session committed through the Products
// page's "Add products" entry.
// RET-D (owner, 5 Oct 2026): editing a stock-in line's quantity is a
// correction of the RECEIPT, not a removal. Its delta rows (stamped
// `stock-in-edit:<line>:...`, lib/stockInLineEdit.ts) net into Stock in with
// their sign -- a line lowered by 1 reads one fewer received -- and never
// count as Stock out (a lowered line writes a NEGATIVE 'remove' row, which
// the plain SUM below used to subtract from the day's outflow).
// COALESCE: a NULL reference_id must read as "not an edit row", or NOT(...) would drop every plain removal.
const STOCK_IN_EDIT_ROW = "COALESCE(reference_id >= 'stock-in-edit:' AND reference_id < 'stock-in-edit;', 0)"
export const stockDigestInWhere = (): string => `(movement_type IN ('add', 'stock_in', 'transfer_in', 'move_in') OR (${STOCK_IN_EDIT_ROW} AND quantity <> 0)) AND ${notARevert()}`
export const stockDigestOutWhere = (): string => `${STOCK_OUT_MOVEMENT} AND NOT ${STOCK_IN_EDIT_ROW} AND ${notARevert()}`

/** Items at or below their alert level now that were sold or taken out of stock on the scope's day and branch. */
async function lowStockMovedOnDay(env: Env, filters: SalesFilters): Promise<{ rows: LowStockRow[]; more: number }> {
  const lowThresholdSql = lowStockThresholdSql(await loadLowStockConfig(env), 'low_stock_threshold')
  const sold = whereActiveSales('sales', filters)
  const removed = [stockDigestOutWhere(), localDateRangeClause('inventory_movements.created_at')]
  if (filters.branchId != null) removed.push('inventory_movements.branch_id = @branchId')
  const rows = await getDb(env).prepare(`SELECT name, stock_quantity, ${lowThresholdSql} AS low_threshold, out_of_stock_threshold, COUNT(*) OVER () AS matched
    FROM products p WHERE ${stockVisibleProductSql()} AND ${lowOrOutOfStockSql(lowThresholdSql)}
      AND (id IN (SELECT sale_items.product_id FROM sale_items JOIN sales ON sales.id = sale_items.sale_id WHERE ${sold.sql})
        OR id IN (SELECT inventory_movements.product_id FROM inventory_movements WHERE ${removed.join(' AND ')}))
    ORDER BY COALESCE(stock_quantity, 0) ASC, name ASC LIMIT ${SUMMARY_ROWS}`).all<LowStockRow & { matched: number }>(sold.params)
  return { rows, more: Math.max(0, (Number(rows[0]?.matched) || 0) - rows.length) }
}

async function inventoryReport(env: Env, language: TelegramLanguage): Promise<string> {
  const db = getDb(env)
  const lowThresholdSql = lowStockThresholdSql(await loadLowStockConfig(env), 'low_stock_threshold')
  const rows = await db.prepare(`SELECT name, stock_quantity, ${lowThresholdSql} AS low_threshold, out_of_stock_threshold FROM products p WHERE ${stockVisibleProductSql()} AND ${lowOrOutOfStockSql(lowThresholdSql)} ORDER BY COALESCE(stock_quantity, 0) ASC, name ASC LIMIT 12`).all<LowStockRow>()
  return withLanguage(language, () => {
    const title = reportTitle('📦', 'Low stock', 'ស្តុកទាប')
    if (!rows.length) return `${title}\n${bi('No active product is at or below its alert level.', 'គ្មានផលិតផលសកម្មណាមួយស្តុកទាបទេ។')}`
    // The Sep 21 2026 sectioned shape (owner: "same for other telegram
    // report ... using dividers, numbered list, etc... title etc..."), the
    // one this reply and /inventory were the two replies left out of when the
    // rest of the reports took it on. One section carrying the count row it
    // already printed, then the capped list, unchanged; its header and its
    // `·` rows are the Sep 23 2026 ones every report shares.
    return [title, sectionHeader('stock', REPORT_SECTION_EDGE), labeled('products', rows.length), ...rows.flatMap(lowStockRowLines)].join('\n')
  })
}

async function inventorySummaryReport(env: Env, language: TelegramLanguage): Promise<string> {
  const lowThresholdSql = lowStockThresholdSql(await loadLowStockConfig(env), 'low_stock_threshold')
  const row = await getDb(env).prepare(`SELECT
    COUNT(*) AS products,
    COALESCE(SUM(stock_quantity), 0) AS units,
    COALESCE(SUM(CASE WHEN COALESCE(stock_quantity, 0) <= COALESCE(out_of_stock_threshold, 0) THEN 1 ELSE 0 END), 0) AS out_of_stock,
    COALESCE(SUM(CASE WHEN COALESCE(stock_quantity, 0) > COALESCE(out_of_stock_threshold, 0) AND COALESCE(stock_quantity, 0) <= ${lowThresholdSql} THEN 1 ELSE 0 END), 0) AS low_stock
    FROM products p WHERE ${stockVisibleProductSql()}`).get<{ products: number; units: number; out_of_stock: number; low_stock: number }>()
  // Sep 7 2026: the header block, then the stock health as its own section --
  // the shape the other six reports took on Sep 6, which this one and /stock
  // were the two replies to miss.
  //
  // The two health figures used to share a line ("Low stock: N · Out of
  // stock: N"), against the one-figure-per-line rule the redesign holds
  // everywhere else, and a `▸ /stock — the product list` pointer closed the
  // message: a line spent telling the reader to send another message, exactly
  // what the shortened command reference dropped. Both are gone; a shop with
  // nothing low simply has no second section, the same way every other report
  // drops a zero line.
  //
  // Sep 22 2026: both sections are titled like every other report, reusing
  // the SAME 'products'/'stock' section titles the day summary and /stock
  // draw from -- no new label. Since Sep 23 2026 each opens with its
  // `=====` header, like theirs.
  const lowStock = Number(row?.low_stock || 0)
  const outOfStock = Number(row?.out_of_stock || 0)
  return withLanguage(language, () => {
    const lines = [
      reportTitle('🏷️', 'Inventory', 'ស្តុក'),
      sectionHeader('products', REPORT_SECTION_EDGE),
      labeled('activeProducts', Number(row?.products || 0).toLocaleString()),
      labeled('unitsOnHand', Number(row?.units || 0).toLocaleString()),
    ]
    const health: string[] = []
    if (lowStock) health.push(labeled('lowStock', lowStock))
    if (outOfStock) health.push(labeled('outOfStock', outOfStock))
    // Prints even when the shop has neither: "no low or out-of-stock
    // products" is the answer to the question /inventory was asked, and a
    // missing Stock section reads as a truncated message instead.
    lines.push(sectionHeader('stock', REPORT_SECTION_EDGE), ...(health.length ? health : [EMPTY_SECTION]))
    return lines.join('\n')
  })
}

// ---- Shift report (S4-7, redesigned Sep 6 and Sep 21 2026) -----------------
//
// The owner's Sep 6 review, verbatim: "for telegram message can be made more
// clearly, summary, less text, no explanation just arrange all reports more
// concise with breakdowns clearly. like i see shift report is so long, much
// more simpler so easy to understand at a glance" -- and, on the same report,
// "you didn't mention the registered cash dollar and khr in open vs end."
//
// On Sep 21 2026 the owner pasted the old POS's shift report as a LAYOUT
// reference (information order only, never its wording or branding) and said
// "Shift should look something like this... just smarter and compact ...
// enough spacing and separations that it feels easy to read and clean, using
// dividers, numbered list, etc... title etc...". So the message is now a
// TITLE line carrying the shift's state, a short identity block, and SIX
// titled sections, always in this order:
//
//   1. Invoices     total · cancelled · edited, one compact row
//   2. Sales        revenue, the two discount cuts, profit, delivery fee,
//                   Not Paid, Loss, refunds -- Not Paid and Loss are ALWAYS
//                   plain positive memos, never a subtraction, per the
//                   owner's separate ruling ("just use credit ... instead of
//                   $-n ... just $n")
//   3. Cash count   registered opening / additional change / closing, both
//                   currencies, then the expected drawer and ONE
//                   informational difference line. The difference is counted
//                   cash minus the expected drawer
//                   (lib/shiftReconciliation.ts, the one shared definition
//                   with the close routes and the shift screen), printed as a
//                   single fact -- never "shortage", never a must-match
//                   claim, and never as its five-part formula.
//   4. Payment methods  reinstated by the Sep 21 reference
//   5. Delivery         reinstated by the Sep 21 reference
//   6. Expenses     every expense as its own bullet, then the total
//
// Sections 4-6 print their title and `· N/A` when the shift has no rows for
// them: the owner's reference shows every section, so the shape of the
// message never moves between one shift and the next.
//
// Sep 23 2026: the numbers and the drawn rules came off the sections. Each
// one opens with a single dashed line, `-----Invoices / វិក្កយបត្រ-----`
// (SHIFT_SECTION_EDGE), and EVERY row inside it is a `·` row -- the payment,
// delivery and expense lists as well as the figures. The owner: "for shift
// instead of line. do ---------Invoices / វិក្កយបត្រ-------- use dash not line.
// and for inside each section do bullet points ·".
//
// The same day the TOP took the owner's sample: "🧑‍💼 Shift report /
// របាយការណ៍វេន: Open / បើក · 22/09/2026", then "Open/បើក: 22/09/2026 08:07",
// "Close / បិទ: N/A", "Shop / ហាង: Leang Cosmetics", "Cashier /
// អ្នកគិតប្រាក់: Za", "ID សម្គាល់: S-20260922-0807-Za" -- and "also for open
// khmer just call បើក". A colon after the title instead of a dash, the
// shift's own two moments (Open, Close) in place of From and To, and the ID
// last.
//
// Per-account vs shop-wide scope, and which sales the window covers, are
// unchanged -- see lib/shiftReconciliation.ts and shiftFilters() below.
//
// Riel is never folded into dollars anywhere here -- the drawer holds both and
// the shop counts them separately, the same convention migration 0116 and
// every fee surface already follow.

export type ShiftReportSession = {
  id?: number
  shift_code: string
  scope_mode?: 'per_account' | 'shop_wide'
  user_id: number
  user_name: string | null
  branch_id: number | null
  branch_name: string | null
  business_date: string
  opened_at: string
  opening_float_usd: number | null
  opening_float_khr: number | null
  additional_cash_usd?: number | null
  additional_cash_khr?: number | null
  closed_at: string | null
  closing_counted_usd: number | null
  closing_counted_khr: number | null
  cancelled_at?: string | null
  cancelled_by_user_name?: string | null
  cancel_reason?: string | null
}

/**
 * What a particular SEND adds to the shift report beyond the shift's own row: who
 * did the thing the message announces (owner rule: a change notification names who
 * did it). Each is the name the route has just stored for the event -- the account
 * username, from the route's displayName -- never a phone number or an email, and
 * a send carries at most one of them:
 *  - `amendedBy`: the account that amended the shift (PATCH /api/shifts/:id); the
 *    report is re-sent as a new message.
 *  - `reopenedBy`: the account that reopened it (reopened_by_user_name). A reopen
 *    is posted under the ORIGINAL cashier's name, so without this it reads as a
 *    fresh open. Shown even when the reopener is the cashier.
 *  - `closedBy`: the account that closed it (closed_by_user_name). Shown only when
 *    it is not the cashier, who is already on the Cashier row. `closedById` is that
 *    account's id: when given the two are compared by account, so a cashier renamed
 *    since opening is still the cashier; without it, by name.
 *  - `timeReview`: the shift's standing time review (lib/shiftReconciliation
 *    readShiftTimeReview) -- an administrator's time edit that left money records
 *    outside every shift. Every send of the shift carries it, so the mark outlives
 *    the close message: the amend re-send and /shift read it from the journal. The
 *    rows read "Closed at an earlier time by" / "Opened at a later time by" with the
 *    account that made the edit, and no amount.
 */
export type ShiftReportOptions = {
  amendedBy?: string | null; reopenedBy?: string | null; closedBy?: string | null; closedById?: number | null
  timeReview?: readonly ShiftTimeReview[] | null
}

export type ShiftReportFigures = {
  invoices: number
  cancelled: number
  edited: number
  // Net sales, straight off getSalesTotals -- the SAME kernel the Reports hub
  // and the day summary read, never a second revenue computed here.
  revenueUsd: number
  profitUsd: number
  /** Same meaning as SalesBucket's usdWithoutNotPaid / profitWithoutNotPaidUsd. */
  revenueWithoutNotPaidUsd?: number
  profitWithoutNotPaidUsd?: number
  /** Same meaning as SalesBucket's costMissingLines / costKnownLines. */
  costMissingLines?: number
  costKnownLines?: number
  // What customers were charged for delivery, and what couriers were
  // actually paid out of it. The margin between them is not printed any
  // more -- the header shows the fee, the breakdown shows the cost, and a
  // reader who wants the difference can do that one subtraction.
  deliveryFeeUsd: number
  deliveryCostUsd: number
  // How many of the window's deliveries recorded a courier cost at all. A
  // missing cost is NULL, never zero (see deliveryActualCostExpr), so a report
  // that printed "cost $0.00" off an empty column would claim free delivery.
  // The delivery-cost line prints only when this is above zero.
  deliveryCostRecorded: number
  // Customer refunds, on the kernel's net basis. NOT the same figure as
  // creditUsd: credit is what Not Paid sales still owe, a refund is
  // money that was taken and given back. Printed as the ONE refunds line --
  // no per-return breakdown.
  refundUsd: number
  creditUsd: number
  /**
   * The two discount cuts the owner's reference names separately -- "Discount
   * on Items" (sale_items' product + manual discounts) and "Discount on
   * Invoices" (the store and membership cuts taken on the receipt). Straight
   * off getSalesTotals' item_discount_usd and discount_usd; optional so a
   * caller without the kernel (the pure test) still renders, and each line is
   * printed only when it is non-zero.
   */
  itemDiscountUsd?: number
  invoiceDiscountUsd?: number
  /** The kernel's gross_sales_usd (item subtotals before discounts): the
   *  "Gross Sale" row the reference lists right under the two cuts. */
  grossSalesUsd?: number
  /**
   * The Sep 21 2026 reference reinstates both breakdowns. Compact rows only --
   * the method/courier, how many, and the money -- capped by shiftFigures with
   * the remainder folded into one "Other" row so the list still adds up.
   */
  paymentMethods?: Array<{ method: string; count: number; usd: number }>
  /** `costUsd` is the sum of the recorded courier costs (a recorded $0 counts), null when none was recorded;
   *  `unrecordedCostCount` is how many of the `count` deliveries recorded none. */
  deliveries?: Array<{ name: string; count: number; feeUsd: number; costUsd: number | null; unrecordedCostCount?: number }>
  /** One row per expense paid out of this drawer (lib/shiftReconciliation.ts's
   *  shiftExpenses(...).details, already capped and folded there). */
  expenseDetails?: Array<{ label: string; usd: number; khr: number }>
  /**
   * The delivery-cost / other-expenses split, straight off
   * lib/shiftReconciliation.ts composeShiftFigures -- the SAME function the
   * in-app shift report renders (shiftReportModel.ts delivery_actual_cost and
   * shift_other_expenses). A fee typed 'delivery' is delivery cost there, so
   * it is delivery cost here too, and expenseDetails then lists only the
   * OTHER fees. Optional only for callers without a database (the pure
   * tests): when absent the split is derived from the fields above through
   * the same function, with no fee known to be delivery-typed.
   */
  expenseSplit?: { deliveryCost: ShiftMoney; otherExpenses: ShiftMoney }
  /**
   * Stock removed entirely during the shift, at cost. Optional: absent means
   * the kernel could not scope the window to stock movements, not that
   * nothing was destroyed, so the row is omitted rather than printed as $0.00.
   */
  removalLossUsd?: number
  /** Same meaning as SalesBucket's field above. */
  removalLossUnvaluedUnits?: number
  /** Broken, lost and not sorted, and revenue and profit with the loss taken off. */
  removalLossParts?: RemovalLossParts
  otherExpenseUsd: number
  otherExpenseKhr: number
  // Native tender currencies, never USD-equivalent sales totals. Null/absent
  // means the source cannot establish a drawer balance, not zero cash.
  cash?: { usd: number; khr: number; needsReview: boolean }
  /** Cash added after opening, kept separate from the registered counts. */
  additionalCash?: { usd: number; khr: number }
  // The drawer reconciliation, from lib/shiftReconciliation.ts. Optional only
  // so a caller with figures but no database (the pure test) still renders:
  // when it is absent the SAME pure function derives one from the fields
  // above, so there is still exactly one formula in the codebase. Consumed
  // ONLY to derive the single Difference line below -- its five components
  // are no longer printed.
  reconciliation?: ShiftReconciliation
}

/**
 * The shift's three REGISTERED cash figures as `·` rows: Opening, Additional
 * change used, Closing -- the order the drawer actually moves in and the order
 * every shift surface in the app reads (ShiftGate, the report figures, the
 * amend form; owner, 14 Sep 2026: opening -> additional -> closing). The extra
 * change went in and was spent BEFORE the final count was taken, so printing it
 * after the closing cash told the phone a different story from the app.
 *
 * ONE composer for every message that carries a drawer, so no two of them can
 * disagree about which rows exist.
 *
 * Additional change used is ALWAYS a row (owner, 13 Oct 2026: "for the shift i
 * don't see additional used in telegram. we have the opening closing and
 * additional used"). It used to print only when non-zero, so a shift that never
 * needed more change showed Opening and Closing with the middle line missing,
 * which read as a figure the message did not have. None added is a fact --
 * `0៛ · $0.00` (riel alone on a riel-only shift), the same money format as the rows around it. A NULL column is
 * the same fact, not an unknown: it is NOT NULL DEFAULT 0 (migration 0147), so a
 * NULL here is a caller that never set it. Opening stays `N/A` when it was never
 * registered: unknown is not zero.
 *
 * An open shift has taken no count yet, so it has no closing row.
 */
function registeredCashRows(shift: ShiftReportSession, showUsd: boolean): string[] {
  const rows = [
    labeled('cashOpen', registeredMoney(shift.opening_float_usd, shift.opening_float_khr, showUsd)),
    labeled('additionalCash', registeredMoney(shift.additional_cash_usd ?? 0, shift.additional_cash_khr ?? 0, showUsd)),
  ]
  if (shift.closed_at) rows.push(labeled('cashEnd', registeredMoney(shift.closing_counted_usd, shift.closing_counted_khr, showUsd)))
  return rows
}

const REVIEW_LABELS: Partial<Record<string, TelegramLabelKey>> = {
  tender_incomplete: 'reviewTender',
  change_ambiguous: 'reviewChange',
  sale_limit_reached: 'reviewLimit',
  cash_method_unresolved: 'reviewCashMethod',
  closed_at_earlier_time: 'reviewEarlierClose',
  closed_late: 'reviewClosedLate',
  opened_at_later_time: 'reviewLaterOpen',
  reopened_after_earlier_close: 'reviewReopenedAfterEarlierClose',
}
/** A cash review's reasons, from lib/shiftReconciliation.ts's codes, in the chat's words. */
function reviewReasons(codes: readonly string[]): string {
  const reasons = codes
    .map((code) => REVIEW_LABELS[code])
    .filter((key): key is TelegramLabelKey => !!key)
    .map((key) => label(key))
  return reasons.length ? reasons.join(' · ') : NOT_APPLICABLE
}

/**
 * The whole message, pure -- no D1 and no clock: `nowMs` is only
 * formatBusinessDateTime's fallback for a stored time that does not parse.
 * scripts/test-shift-report-pure.cjs drives it directly, so the shape and the
 * arithmetic are pinned without a database.
 */
export function formatShiftReport(shopName: string, shift: ShiftReportSession, figures: ShiftReportFigures, nowMs: number = Date.now(), options: ShiftReportOptions = {}): string {
  const cancelled = !!shift.cancelled_at
  // The TITLE states the shift's state, the way the owner's reference does
  // ("Shift Report - Open or Closed"), after a colon since Sep 23 2026. An
  // open shift says `Open / បើក` ("also for open khmer just call បើក"): the
  // same entry as the Open row below, so the word is spelled once. A closed
  // shift follows suit since Sep 24 2026: `Closed / បិទ`, the Khmer of the
  // Close row below, never the longer បានបិទ.
  const state = cancelled ? bi('Cancelled', 'បានបោះបង់') : shift.closed_at ? bi('Closed', 'បិទ') : label('open')
  const lines = [
    `🧑‍💼 ${label('shiftReport')}: ${state} · ${formatBusinessDay(shift.business_date)}`,
    labeled('open', formatBusinessDateTime(shift.opened_at, nowMs)),
    // Close is the moment the shift was CLOSED and nothing else. A shift that
    // is still open has none, so the row says `N/A` (the owner's sample)
    // rather than a time: printing `now` here once rendered a close identical
    // to the open on a shift opened minutes ago (the owner's Sep 22 2026
    // paste), and on a long shift a closing time that never happened. A shift
    // left running overnight is still the honest record (migration 0116
    // refuses to close one on a timer) and still renders. A cancellation is
    // not a close either: a shift cancelled while open keeps `N/A` here and
    // states its cancellation time on its own row below, and a later soft
    // cancellation leaves an already closed shift's close -- the end of its
    // money window, see shiftFilters -- exactly where it was.
    labeled('close', shift.closed_at ? formatBusinessDateTime(shift.closed_at, nowMs) : NOT_APPLICABLE),
    labeled('shop', cleanLine(shopName || 'Business OS', 80)),
    labeled('cashier', localizeTelegramValue(cleanLine(shift.user_name || 'No cashier', 60))),
    // 80 characters (40 until Sep 23 2026): the owner's sample id carries the
    // cashier's name after the time (S-20260922-0807-Za). The new ids keep up
    // to 24 characters of that name and add `-2`, `-3` when the same cashier
    // opens twice in one minute, and an id cut short is one nobody can search
    // for. cleanLine counts characters, so a Khmer or emoji name is never cut
    // in half either.
    labeled('shift', cleanLine(shift.shift_code, 80)),
  ]
  // A report sent for an event someone else may have done says who did it (owner
  // rule: a change notification names who did it): one row, with the other who/which
  // rows, absent when the send is not that event or the account has no name.
  const cashier = cleanLine(shift.user_name, 60).toLowerCase()
  const closedBy = cleanLine(options.closedBy, 60)
  // A cashier closing their own till is already on the Cashier row; naming them
  // again would be noise on the commonest close of all.
  const closerIsCashier = options.closedById != null ? options.closedById === shift.user_id : closedBy.toLowerCase() === cashier
  const earlierClose = options.timeReview?.find((entry) => entry.code === SHIFT_REVIEW.earlierClose)
  const laterOpen = options.timeReview?.find((entry) => entry.code === SHIFT_REVIEW.laterOpen)
  const closedLate = options.timeReview?.find((entry) => entry.code === SHIFT_REVIEW.closedLate)
  const earlierBy = cleanLine(earlierClose?.by, 60)
  const lateBy = cleanLine(closedLate?.by, 60)
  if (closedBy && !closerIsCashier && !(earlierBy && earlierBy.toLowerCase() === closedBy.toLowerCase()) && !(lateBy && lateBy.toLowerCase() === closedBy.toLowerCase())) lines.push(labeled('closedBy', closedBy))
  if (earlierClose && earlierBy) lines.push(labeled('closedEarlierBy', earlierBy))
  // One line for a shift closed on a later day than it opened: who, and the reason they typed (owner A69.5: "Closed late by {name}: {reason}").
  if (closedLate && lateBy) lines.push(`${ROW_BULLET}${label('closedLateBy')} ${lateBy}: ${cleanLine(closedLate.reason, 500) || NOT_APPLICABLE}`)
  const laterOpenBy = cleanLine(laterOpen?.by, 60)
  if (laterOpen && laterOpenBy) lines.push(labeled('openedLaterBy', laterOpenBy))
  const reopenedBy = cleanLine(options.reopenedBy, 60)
  if (reopenedBy) lines.push(labeled('reopenedBy', reopenedBy))
  const amendedBy = cleanLine(options.amendedBy, 60)
  if (amendedBy) lines.push(labeled('amendedBy', amendedBy))
  if (cancelled) {
    lines.push(row(bi('Cancelled at', 'បោះបង់នៅ'), formatBusinessDateTime(shift.cancelled_at, nowMs)))
    lines.push(row(bi('Cancelled by', 'បោះបង់ដោយ'), cleanLine(shift.cancelled_by_user_name || 'Unknown', 60)))
    lines.push(row(bi('Reason', 'មូលហេតុ'), cleanLine(shift.cancel_reason || 'Not recorded', 500)))
  }

  // 1. Invoices -- total, and the two counts that qualify it.
  lines.push(sectionHeader('invoices', SHIFT_SECTION_EDGE), countRow([
    ['total', Number(figures.invoices) || 0],
    ['cancelled', Number(figures.cancelled) || 0],
    ['edited', Number(figures.edited) || 0],
  ]))

  // 2. Sales -- Revenue and Profit print unconditionally, even at $0.00 (a
  // quiet shift is still a real one); every other line is dropped when zero.
  const sales = [labeled('revenue', usd(figures.revenueUsd)), ...paidOnlyRows('revenuePaidOnly', figures.revenueUsd, figures.revenueWithoutNotPaidUsd)]
  if (figures.itemDiscountUsd) sales.push(labeled('itemDiscount', usd(figures.itemDiscountUsd)))
  if (figures.invoiceDiscountUsd) sales.push(labeled('invoiceDiscount', usd(figures.invoiceDiscountUsd)))
  // Gross sales explains the two cuts above it, so it prints only when there
  // is a cut to explain; with none it IS the revenue line, and the same figure
  // twice under two names is the repetition the redesign takes out.
  if ((figures.itemDiscountUsd || figures.invoiceDiscountUsd) && figures.grossSalesUsd != null) sales.push(labeled('grossSales', usd(figures.grossSalesUsd)))
  sales.push(labeled('profit', profitValue(figures.profitUsd, figures.costMissingLines, figures.costKnownLines)))
  sales.push(...paidOnlyRows('profitPaidOnly', figures.profitUsd, figures.profitWithoutNotPaidUsd))
  if (figures.deliveryFeeUsd) sales.push(labeled('deliveryFee', usd(figures.deliveryFeeUsd)))
  // Always positive -- what Not Paid sales still owe, never "$-n", never
  // subtracted from anything above it (see the owner's separate ruling).
  if (figures.creditUsd) sales.push(labeled('credit', usd(figures.creditUsd)))
  // Directly below Not Paid (owner, Sep 14 2026: "also add one row below
  // unpaid in reports as well"). A POSITIVE memo, one number and no sentence:
  // Revenue and Profit above stay the canonical figures and are never reduced
  // by it, exactly as Not Paid behaves.
  sales.push(...removalLossRows(figures))
  if (figures.refundUsd) sales.push(labeled('refunds', usd(figures.refundUsd)))
  lines.push(sectionHeader('sales', SHIFT_SECTION_EDGE), ...sales)

  // 3. Cash count -- the owner's specific gap: registered opening, additional
  // and closing cash, both currencies. A factual readout, and an open shift
  // (no count taken yet) simply has no closing half. The three rows come from
  // registeredCashRows, the one composer for every message that carries a drawer.
  // (built below, once the reconciliation is known: the riel-first rule asks whether ANY drawer figure of this shift is in dollars)

  // One informational difference line -- not an expected-must-match check.
  // The reconciliation is still computed (ONE shared definition,
  // lib/shiftReconciliation.ts) but only to answer the single question "does
  // the count differ from what it should be", not to print its own five-part
  // formula.
  const recon = figures.reconciliation ?? computeShiftReconciliation({
    opening: { usd: shift.opening_float_usd, khr: shift.opening_float_khr },
    additionalCash: figures.additionalCash ?? { usd: shift.additional_cash_usd ?? 0, khr: shift.additional_cash_khr ?? 0 },
    cashSales: figures.cash ?? { usd: 0, khr: 0 },
    refunds: { usd: figures.refundUsd, khr: 0 },
    expenses: { usd: figures.otherExpenseUsd, khr: figures.otherExpenseKhr },
    courier: { usd: figures.deliveryCostRecorded > 0 ? figures.deliveryCostUsd : 0, khr: 0 },
    counted: { usd: shift.closing_counted_usd, khr: shift.closing_counted_khr },
    reviewCodes: !figures.cash || figures.cash.needsReview ? ['tender_incomplete'] : [],
  })
  // Expected is shown for both open and closed shifts. An open drawer has no
  // counted value (and therefore no difference), but the employee still needs
  // the current target while trading.
  // The Expenses split and rows are composed first: the per-shift dollar decision reads the figures this message prints, as the screen's does.
  const split = figures.expenseSplit ?? (() => {
    const derived = composeShiftFigures({
      opening: null, counted: null, totals: null,
      expenses: { usd: figures.otherExpenseUsd, khr: figures.otherExpenseKhr },
      deliveryFees: null,
      courier: { usd: figures.deliveryCostRecorded > 0 ? figures.deliveryCostUsd : 0, khr: 0 },
    })
    return { deliveryCost: derived.delivery_cost, otherExpenses: derived.other_expenses }
  })()
  const details = figures.expenseDetails || []
  const showUsd = shiftHasUsdCash(shift, recon)
    || [split.deliveryCost.usd, split.otherExpenses.usd, ...details.map((detail) => detail.usd)].some(nonZeroUsd)
  const cash = registeredCashRows(shift, showUsd)
  const expected = recon.expected.usd == null && recon.expected.khr == null
    ? NOT_APPLICABLE
    : registeredMoney(recon.expected.usd, recon.expected.khr, showUsd)
  cash.push(labeled('expectedCash', expected))
  // The closing count only exists once the employee has ended the shift by
  // hand, so an open shift shows no difference against a count that was
  // never taken -- that would read as a missing-cash alarm on every open till.
  if (shift.closed_at) {
    const signed = (n: number, format: (value: number) => string) => `${n < 0 ? '−' : n > 0 ? '+' : ''}${format(Math.abs(n))}`
    const difference = recon.difference.usd == null && recon.difference.khr == null
      ? NOT_APPLICABLE
      : [recon.difference.khr == null ? NOT_APPLICABLE : signed(recon.difference.khr, riel), ...(showUsd ? [recon.difference.usd == null ? NOT_APPLICABLE : signed(recon.difference.usd, usd)] : [])].join(' · ')
    cash.push(labeled('difference', difference))
    if (recon.needs_review) cash.push(labeled('cashReview', reviewReasons(recon.review_codes)))
  }
  lines.push(sectionHeader('cashCount', SHIFT_SECTION_EDGE), ...cash)

  // 4. Payment methods and 5. Delivery -- both reinstated by the owner's
  // Sep 21 2026 reference. One row per method or courier: the name, how
  // many, and the money, on the same `·` bullet as every other shift row.
  lines.push(sectionHeader('paymentMethods', SHIFT_SECTION_EDGE))
  const paymentMethods = figures.paymentMethods || []
  lines.push(...(paymentMethods.length
    ? paymentMethods.flatMap((row) => telegramRowLines(`${ROW_BULLET}${cleanLine(row.method, 40)}:`, [`${Number(row.count) || 0} · ${usd4(row.usd)}`]))
    : [EMPTY_SECTION]))

  lines.push(sectionHeader('delivery', SHIFT_SECTION_EDGE))
  const deliveries = figures.deliveries || []
  lines.push(...(deliveries.length
    ? deliveries.flatMap((row) => telegramRowLines(`${ROW_BULLET}${cleanLine(row.name, 40)}:`, [
      `${Number(row.count) || 0} · ${usd4(row.feeUsd)} ${bi('fee', 'ថ្លៃដឹក')}`,
      // A RECORDED cost prints, $0 included (a courier paid nothing is a fact);
      // an UNRECORDED one is NULL, never $0.00, and is counted instead.
      courierCostPart(row.costUsd, row.unrecordedCostCount),
    ]))
    : [EMPTY_SECTION]))

  // 6. Expenses -- the delivery cost, then every OTHER expense paid out of
  // this drawer as its own row, then the ONE total. The split is
  // composeShiftFigures' (lib/shiftReconciliation.ts), the function the
  // in-app shift report renders, so a fee typed 'delivery' is delivery cost
  // on the phone exactly as it is in the app (H-io #2, 27 Sep 2026: this
  // section used to count only the sale-level courier payout as delivery and
  // list the delivery-typed fee under its own label). The total is still
  // every fee plus the courier payout -- the split moves money between the
  // two rows, never in or out of the section.
  const expenseRows: string[] = []
  if (split.deliveryCost.usd || split.deliveryCost.khr) expenseRows.push(...telegramRowLines(`${ROW_BULLET}${label('deliveryCost')}:`, [registeredMoney(split.deliveryCost.usd, split.deliveryCost.khr, showUsd)]))
  if (details.length) {
    for (const detail of details) expenseRows.push(...telegramRowLines(`${ROW_BULLET}${cleanLine(detail.label, 60)}:`, [registeredMoney(detail.usd, detail.khr, showUsd)]))
  } else if (split.otherExpenses.usd || split.otherExpenses.khr) {
    // A caller that has the total but no per-expense rows still shows where
    // the money is, under the same word the day summary uses for it.
    expenseRows.push(...telegramRowLines(`${ROW_BULLET}${label('expensesOther')}:`, [registeredMoney(split.otherExpenses.usd, split.otherExpenses.khr, showUsd)]))
  }
  lines.push(sectionHeader('expenses', SHIFT_SECTION_EDGE))
  lines.push(...(expenseRows.length
    ? [...expenseRows, labeled('total', registeredMoney(
      round2(split.deliveryCost.usd + split.otherExpenses.usd),
      split.deliveryCost.khr + split.otherExpenses.khr,
      showUsd,
    ))]
    : [EMPTY_SECTION]))

  return lines.join('\n')
}

const SHIFT_COLUMNS = `id, shift_code, scope_mode, user_id, user_name, branch_id, branch_name, business_date,
  opened_at,
  CASE WHEN opening_float_usd_registered=1 THEN opening_float_usd ELSE NULL END AS opening_float_usd,
  CASE WHEN opening_float_khr_registered=1 THEN opening_float_khr ELSE NULL END AS opening_float_khr,
  additional_cash_usd, additional_cash_khr, closed_at, closing_counted_usd, closing_counted_khr,
  cancelled_at, cancelled_by_user_name, cancel_reason`

/**
 * Invoice counts. Deliberately NOT through getSalesTotals: the kernel's
 * default guard hides cancelled sales, and "how many receipts were voided" is
 * one of the three counts the owner asked for. It reuses shiftWindowWhere()
 * so the window is the same window, half-open and all.
 *
 * "Edited" is the existence of a `sale_amendments` row (migration 0115) --
 * the append-only ledger IS the record of an edit, so this cannot drift from
 * what the sale-detail sheet shows. EXISTS rather than a join, so a sale
 * amended four times counts once.
 */
async function shiftInvoiceCounts(env: Env, shift: ShiftReportSession, nowMs: number) {
  const filters = shiftFilters(shift, nowMs)
  const { clauses, params } = shiftWindowWhere('sales', filters)
  if (shift.branch_id) {
    clauses.push('sales.branch_id = @branchId')
    params.branchId = shift.branch_id
  }
  const row = await getDb(env).prepare(`
    SELECT COUNT(*) AS invoices,
           COALESCE(SUM(CASE WHEN COALESCE(NULLIF(sales.sale_status, ''), 'completed') = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled,
           COALESCE(SUM(CASE WHEN EXISTS (SELECT 1 FROM sale_amendments a WHERE a.sale_id = sales.id) THEN 1 ELSE 0 END), 0) AS edited
    FROM sales
    WHERE ${clauses.join(' AND ')}
  `).get<{ invoices: number; cancelled: number; edited: number }>(params)
  return { invoices: Number(row?.invoices || 0), cancelled: Number(row?.cancelled || 0), edited: Number(row?.edited || 0) }
}

async function shiftFigures(env: Env, shift: ShiftReportSession, nowMs: number, language: TelegramLanguage, memo?: ShiftReadMemo, drawerAtClose = false): Promise<ShiftReportFigures> {
  const filters = shiftFilters(shift, nowMs)
  // The two fold labels are the only text this DATA function produces, so they
  // are composed here, in the shop's language, before the awaits -- everything
  // else on these rows is a name or a figure and is never translated.
  const overflowLabel = withLanguage(language, () => bi('Other expenses', 'ចំណាយផ្សេងទៀត'))
  const otherLabel = withLanguage(language, () => label('other'))
  // The payment-method and delivery-contact breakdowns came BACK on Sep 21
  // 2026: the owner's reference layout has a section for each. They are the
  // SAME kernel entry points routes/reports.ts reads, so the phone message and
  // the Reports hub cannot disagree about a method's takings.
  // The totals, the payment-method rows and the courier rows read the same window with the same reader: they share ONE snapshot (the one that also carries the
  // courier-fee rows, which only the courier rows look at) through the phase memo -- the report used to run the two-pass reader twice.
  const [totals, counts, otherExpenses, deliveryFees, reconciliation, payments, couriers] = await Promise.all([
    getSalesTotals(env, filters, memo, true),
    shiftInvoiceCounts(env, shift, nowMs),
    // The per-expense rows list only the OTHER fees: the delivery-typed ones
    // are inside the delivery cost row, as composeShiftFigures splits them.
    shiftExpenses(env, shift, nowMs, { overflowLabel, excludeDeliveryFees: true }, memo),
    shiftDeliveryFeeExpenses(env, shift, nowMs),
    loadShiftReconciliationAsClosed(env, shift, nowMs, { overflowLabel, memo, storedAtClose: drawerAtClose }),
    getPaymentMethodBreakdown(env, filters, memo, true),
    getDeliveryContactTotals(env, filters, memo),
  ])
  // Every fee and every courier payout, as the drawer was reconciled against
  // them -- the same two inputs loadShiftFigures hands composeShiftFigures.
  const split = composeShiftFigures({
    opening: null, counted: null, totals: null,
    expenses: reconciliation.expenses, deliveryFees, courier: reconciliation.courier,
  })
  return {
    invoices: counts.invoices,
    cancelled: counts.cancelled,
    edited: counts.edited,
    // Canonical revenue, straight off the kernel -- never re-derived here.
    revenueUsd: totals.revenue_usd,
    revenueWithoutNotPaidUsd: totals.revenue_without_not_paid_usd,
    profitWithoutNotPaidUsd: totals.profit_without_not_paid_usd,
    // Cost and profit as the Reports hub defines them. No second definition
    // lives here: if that one changes, this line changes with it, which is the
    // only way the shift message and the day report can stay reconcilable.
    profitUsd: totals.profit_usd,
    costMissingLines: totals.cost_missing_snapshot_lines,
    costKnownLines: totals.cost_known_lines,
    deliveryFeeUsd: totals.delivery_usd,
    deliveryCostUsd: totals.delivery_actual_cost_usd,
    deliveryCostRecorded: totals.delivery_actual_cost_count,
    // Customer refunds over the window, on the same net basis as revenue (they
    // are already subtracted from it). Attribution follows the kernel: a refund
    // belongs to the SALE's window, so a return taken this shift against
    // yesterday's receipt is yesterday's figure -- otherwise the two surfaces
    // would disagree about the same money.
    refundUsd: totals.refund_usd,
    // What Not Paid sales still owe after deposits and returns (owner, 21 Oct
    // 2026). Always printed as a positive memo.
    creditUsd: totals.not_paid_owed_usd,
    // The owner's two discount rows, straight off the kernel: the per-item
    // cuts, and the store + membership cuts taken on the receipt.
    itemDiscountUsd: totals.item_discount_usd,
    invoiceDiscountUsd: totals.discount_usd,
    grossSalesUsd: totals.gross_sales_usd,
    // Stock destroyed during the shift, at cost -- the same kernel field the
    // day summary and the Reports hub read, so the surfaces cannot disagree.
    removalLossUsd: totals.removal_loss_usd,
    removalLossUnvaluedUnits: totals.removal_loss_unvalued_qty,
    removalLossParts: removalLossPartsOf(totals),
    // Every fee paid out of the drawer (the reconciliation's own figure).
    otherExpenseUsd: reconciliation.expenses.usd,
    otherExpenseKhr: reconciliation.expenses.khr,
    expenseDetails: otherExpenses.details,
    expenseSplit: { deliveryCost: split.delivery_cost, otherExpenses: split.other_expenses },
    // Eight rows each at most -- a phone message is not a report page -- with
    // the tail folded into ONE "Other" row so the section still adds up to the
    // money above it.
    paymentMethods: foldRows(
      payments.map((row) => ({ method: row.payment_method || 'Unknown', count: row.tx_count, usd: row.collected_usd })),
      8,
      (rest) => ({
        method: otherLabel,
        count: rest.reduce((sum, row) => sum + (Number(row.count) || 0), 0),
        usd: round4(rest.reduce((sum, row) => sum + (Number(row.usd) || 0), 0)),
      }),
    ),
    deliveries: foldRows(
      couriers.map((row) => ({
        name: row.delivery_contact_name || 'Unknown',
        count: row.deliveries,
        feeUsd: row.charged_fee_usd,
        // Kept NULL-honest: actual_cost_count is how many of these deliveries
        // recorded a courier payout at all (a recorded $0 is one), so a contact
        // with none carries null rather than a 0 that would read as free
        // delivery, and the ones without are counted.
        costUsd: Number(row.actual_cost_count) > 0 ? row.actual_cost_usd : null,
        unrecordedCostCount: Math.max(0, (Number(row.deliveries) || 0) - (Number(row.actual_cost_count) || 0)),
      })),
      8,
      (rest) => ({
        name: otherLabel,
        count: rest.reduce((sum, row) => sum + (Number(row.count) || 0), 0),
        feeUsd: round4(rest.reduce((sum, row) => sum + (Number(row.feeUsd) || 0), 0)),
        costUsd: rest.some((row) => row.costUsd != null) ? round4(rest.reduce((sum, row) => sum + (Number(row.costUsd) || 0), 0)) : null,
        unrecordedCostCount: rest.reduce((sum, row) => sum + (Number(row.unrecordedCostCount) || 0), 0),
      }),
    ),
    // Refunds and courier payouts no longer suppress the estimate: they are
    // subtracted components of it now (lib/shiftReconciliation.ts), so a shop
    // that takes one return a day stops seeing a permanent dash.
    cash: { ...reconciliation.cash_sales, needsReview: reconciliation.needs_review },
    additionalCash: reconciliation.additional_cash,
    reconciliation,
  }
}

async function shopName(env: Env): Promise<string> {
  const row = await getDb(env).prepare("SELECT value FROM settings WHERE key = 'business_name'").get<{ value: string }>()
  return cleanLine(row?.value || 'Business OS', 80)
}

async function shiftReportFor(env: Env, shift: ShiftReportSession, nowMs: number, language: TelegramLanguage, options: ShiftReportOptions = {}, drawerAtClose = false): Promise<string> {
  // One memo for this report (one phase): the reconciliation and the report header read the same time review and cash config side by side.
  const memo: ShiftReadMemo = new Map()
  // A cold isolate (the queue consumer is one) probes the report tables' columns in ONE statement here, before the parallel readers below each ask for them.
  await prepareShiftReportReads(env)
  const [name, figures, timeReview] = await Promise.all([shopName(env), shiftFigures(env, shift, nowMs, language, memo, drawerAtClose), shift.id == null ? null : readShiftTimeReview(env, shift.id, memo)])
  return withLanguage(language, () => formatShiftReport(name, shift, figures, nowMs, { ...options, timeReview: options.timeReview ?? timeReview }))
}

/**
 * `/shift [date]` -- every shift registered on that business day, one block
 * each, newest first.
 *
 * It cannot be "the signed-in user's shift": a Telegram chat carries no
 * Business OS session, which is why the whole command surface is gated on the
 * CHAT rather than on a user (see routes/telegram.ts). The audience of the
 * allow-listed chat is the owner or a manager, and what they need at closing
 * time is every till, so the day's shifts are what the command answers with.
 * The single-shift message is what `sendTelegramShiftReport` pushes.
 */
async function shiftReport(env: Env, date: string, nowMs: number, language: TelegramLanguage): Promise<string> {
  const shifts = await getDb(env).prepare(`
    SELECT ${SHIFT_COLUMNS} FROM shift_sessions
    WHERE business_date = @date
    ORDER BY opened_at DESC LIMIT 12
  `).all<ShiftReportSession>({ date })
  if (!shifts.length) {
    return withLanguage(language, () => [
      `🧑‍💼 ${label('shiftReport')}: ${formatBusinessDay(date)}`,
      bi('No shift was registered on this day.', 'គ្មានវេនណាមួយបានចុះបញ្ជីក្នុងថ្ងៃនេះទេ។'),
    ].join('\n'))
  }
  const blocks: string[] = []
  // A closed shift prints the drawer it was closed on, as the app and the close message do; an open one is live.
  for (const shift of shifts) blocks.push(await shiftReportFor(env, shift, nowMs, language, {}, true))
  return blocks.join(`\n${RULE}\n`)
}

/**
 * Push ONE shift's report to the alerts chat.
 *
 * Called from `POST /api/shifts/close` (routes/shifts.ts), inside the
 * `changed > 0` branch and through `c.executionCtx.waitUntil(...)`, so it
 * fires exactly once per close that actually wrote and never delays the till's
 * response. Returns false (never throws) when Telegram is not configured or
 * the id is unknown, so it can never turn a successful close into a failed
 * request.
 */
export async function sendTelegramShiftReport(env: Env, shiftId: number, nowMs: number = Date.now(), options: ShiftReportOptions = {}): Promise<boolean> {
  try {
    const config = await getTelegramConfig(env)
    if (!config.enabled || configurationProblem(config)) return false
    const shift = await getDb(env).prepare(`SELECT ${SHIFT_COLUMNS} FROM shift_sessions WHERE id = @id`).get<ShiftReportSession>({ id: shiftId })
    if (!shift) return false
    await postTelegram(config, await shiftReportFor(env, shift, nowMs, config.language, options), config.chatId, config.topics.telegram_topic_shift, 'telegram_topic_shift')
    return true
  } catch (error) {
    console.error('[telegram] shift report could not be sent', error)
    return false
  }
}

/**
 * An earlier day's drawer is still open behind the cashier's new shift, so only an administrator can end it: who
 * left it, which shift and when it opened -- no amount. Posted once, when the cashier registers today's shift.
 */
export function formatStaleShiftAlert(shopName: string, shift: ShiftReportSession, nowMs: number = Date.now()): string {
  return [
    `⚠️ ${label('staleShiftNeedsAdmin')}`,
    labeled('shop', cleanLine(shopName || 'Business OS', 80)),
    labeled('cashier', localizeTelegramValue(cleanLine(shift.user_name || 'No cashier', 60))),
    labeled('shift', cleanLine(shift.shift_code, 80)),
    labeled('open', formatBusinessDateTime(shift.opened_at, nowMs)),
  ].join('\n')
}

export async function sendTelegramStaleShiftAlert(env: Env, shiftId: number, nowMs: number = Date.now()): Promise<boolean> {
  try {
    const config = await getTelegramConfig(env)
    if (!config.enabled || configurationProblem(config)) return false
    const shift = await getDb(env).prepare(`SELECT ${SHIFT_COLUMNS} FROM shift_sessions WHERE id = @id`).get<ShiftReportSession>({ id: shiftId })
    if (!shift || shift.closed_at || shift.cancelled_at) return false
    const name = await shopName(env)
    await postTelegram(config, withLanguage(config.language, () => formatStaleShiftAlert(name, shift, nowMs)), config.chatId, config.topics.telegram_topic_shift, 'telegram_topic_shift')
    return true
  } catch (error) {
    console.error('[telegram] stale shift alert could not be sent', error)
    return false
  }
}

// The stored daily sales totals found a day that does not match the records (lib/salesDailyCron.ts, the nightly reconcile): stored reads are stopped and
// the reports read the live records. The OWNER alert (owner, 14 Nov 2026: a mismatch never heals silently): sent whenever Telegram is on, with no
// per-category switch to mute it, to the Alerts topic, English and Khmer. Names days only, never a figure.
export function formatSalesDailyMismatchAlert(shopLabel: string, days: readonly string[], kind: 'mismatch' | 'poison' = 'mismatch'): string {
  if (kind === 'poison') {
    return [
      `⚠️ ${bi('A daily sales total could not be stored', 'មិនអាចរក្សាទុកសរុបការលក់ប្រចាំថ្ងៃមួយបានទេ')}`,
      labeled('shop', cleanLine(shopLabel || 'Business OS', 80)),
      ...days.map((day) => labeled('date', day.split('-').reverse().join('/'))),
      bi('This day keeps failing its storage check. Reports read the live records for it; nothing shown is wrong.', 'ថ្ងៃនេះបរាជ័យក្នុងការត្រួតពិនិត្យការរក្សាទុកជាប់ៗគ្នា។ របាយការណ៍អានពីកំណត់ត្រាផ្ទាល់សម្រាប់ថ្ងៃនេះ ហើយអ្វីដែលបង្ហាញមិនខុសទេ។'),
    ].join('\n')
  }
  return [
    `⚠️ ${bi('Stored daily sales totals stopped', 'បានបញ្ឈប់សរុបការលក់ប្រចាំថ្ងៃដែលបានរក្សាទុក')}`,
    labeled('shop', cleanLine(shopLabel || 'Business OS', 80)),
    ...days.map((day) => labeled('date', day.split('-').reverse().join('/'))),
    bi('The nightly check found a day that does not match the records. Reports now read the live records.', 'ការត្រួតពិនិត្យពេលយប់រកឃើញថ្ងៃមួយមិនត្រូវនឹងកំណត់ត្រា។ របាយការណ៍ឥឡូវអានពីកំណត់ត្រាផ្ទាល់។'),
  ].join('\n')
}

export async function sendTelegramSalesDailyMismatchAlert(env: Env, days: readonly string[], kind: 'mismatch' | 'poison' = 'mismatch'): Promise<boolean> {
  try {
    const config = await getTelegramConfig(env)
    if (!config.enabled || configurationProblem(config)) return false
    const name = await shopName(env)
    await postTelegram(config, withLanguage(config.language, () => formatSalesDailyMismatchAlert(name, days, kind)), config.chatId, config.topics.telegram_topic_alerts, 'telegram_topic_alerts', { retryOnce: true })
    return true
  } catch (error) {
    console.error('[telegram] the sales totals alert could not be sent', error)
    return false
  }
}

// The daily allowance governor entered a zone (lib/readBudgetAlert.ts sends this at most once per zone per UTC day). Owner alert: sent whenever Telegram is on,
// with no per-category switch to mute it, to the Alerts topic, English and Khmer. Names a percentage and what is paused, never a figure of money.
export type GovernorAlertInput = { zone: 'amber' | 'red' | 'black'; percent: number; enforcing: boolean }
const GOVERNOR_ALERT_EFFECT: Record<GovernorAlertInput['zone'], { en: string; km: string }> = {
  amber: { en: 'Extras that selling does not need are stopped.', km: 'ការងារបន្ថែមដែលការលក់មិនត្រូវការ ត្រូវបានបញ្ឈប់។' },
  red: { en: 'Big reports, long date ranges and exports are paused until 07:00.', km: 'របាយការណ៍ធំ ចន្លោះថ្ងៃវែង និងការនាំចេញ ត្រូវបានផ្អាករហូតដល់ម៉ោង 07:00។' },
  black: { en: 'Only selling, payments, returns, shifts, sign-in, receipts and Stock In work until 07:00.', km: 'មានតែការលក់ ការទូទាត់ ការប្រគល់មកវិញ វេន ការចូល បង្កាន់ដៃ និងស្តុកចូល ដំណើរការរហូតដល់ម៉ោង 07:00។' },
}
export function formatGovernorAlert(shopLabel: string, input: GovernorAlertInput): string {
  const percent = Math.max(0, Math.min(100, Math.floor(Number(input.percent) || 0)))
  const effect = input.enforcing ? GOVERNOR_ALERT_EFFECT[input.zone] : { en: 'Report only: nothing is paused.', km: 'ត្រឹមតែរាយការណ៍៖ មិនមានអ្វីត្រូវបានផ្អាកទេ។' }
  return [
    `⚠️ ${bi(`Today's database allowance is ${percent}% used`, `បានប្រើ ${percent}% នៃដែនកំណត់មូលដ្ឋានទិន្នន័យថ្ងៃនេះ`)}`,
    labeled('shop', cleanLine(shopLabel || 'Business OS', 80)),
    bi(effect.en, effect.km),
  ].join('\n')
}

export async function sendTelegramGovernorAlert(env: Env, input: GovernorAlertInput): Promise<boolean> {
  try {
    const config = await getTelegramConfig(env)
    if (!config.enabled || configurationProblem(config)) return false
    const name = await shopName(env)
    // With a System alarms topic every allowance warning sits together there; without one this alert stays in the Alerts topic, where it always was.
    const topicKey: TelegramTopicKey = config.topics.telegram_topic_system ? 'telegram_topic_system' : 'telegram_topic_alerts'
    await postTelegram(config, withLanguage(config.language, () => formatGovernorAlert(name, input)), config.chatId, config.topics[topicKey], topicKey, { retryOnce: true })
    return true
  } catch (error) {
    console.error('[telegram] the allowance alert could not be sent', error)
    return false
  }
}

// ---- System alarms (lib/systemAlarm.ts decides when; this is the wording and the send) -----------
// A failed job, repeated server errors, a daily limit nearly used, a database that refuses. Like the two owner alerts above they have no switch of their
// own. They go to the System alarms topic, or to the summary topic while none is set. No error text, no figure of money, no name: only what happened,
// where, and what to do.
export type SystemJob = 'backup' | 'backup-settings' | 'drive-copy' | 'import' | 'bulk-delete' | 'pictures' | 'cleanup' | 'daily-totals' | 'audit-log'
export type SystemArea = 'sales' | 'returns' | 'products' | 'inventory' | 'reports' | 'dashboard' | 'contacts' | 'branches' | 'settings' | 'website'
  | 'sign-in' | 'users' | 'backup' | 'import' | 'library' | 'shift' | 'expenses' | 'promotions' | 'bell' | 'jobs'
export type MonthStage = 'half' | 'amber' | 'red' | 'black' | 'off' | 'start'
export type SystemAlarm =
  | { kind: 'job'; job: SystemJob }
  | { kind: 'server-errors'; count: number; area: SystemArea | null }
  /** A daily limit past 70% (warn) or 90% (critical); `day` is the UTC day it is counted in. */
  | { kind: 'limit'; what: 'cache'; zone: 'warn' | 'critical'; percent: number; day: string }
  /** The month of a Turso database: half used, past 70%, past 85% (big reports pause), past 95% (only selling goes on); or the guard is off, or began on the day `since` without a starting figure. `until` is the day it starts anew. */
  | { kind: 'month-limit'; stage: MonthStage; percent: number; month: string; until: string; since?: string }
  | { kind: 'database-limit'; daily: boolean }
  | { kind: 'database-unreachable' }
/** Everything a send needs apart from the bot token, so it can be kept where a database failure does not reach it. */
export type SystemAlarmTarget = { chatId: string; threadId?: number; topicKey: TelegramTopicKey; language: TelegramLanguage; shop: string }

type Words = { en: string; km: string }
const RETRIES_ALONE: Words = { en: 'It tries again by itself.', km: 'វានឹងព្យាយាមម្ដងទៀតដោយខ្លួនឯង។' }
const SYSTEM_JOB_WORDS: Record<SystemJob, { name: Words; next: Words }> = {
  backup: { name: { en: 'Backup', km: 'បម្រុងទុក' }, next: { en: 'It tries again by itself. The last good backup is kept.', km: 'វានឹងព្យាយាមម្ដងទៀតដោយខ្លួនឯង។ ការបម្រុងទុកល្អចុងក្រោយនៅរក្សាទុក។' } },
  // Not a failed job: its name is the message's first line.
  'backup-settings': { name: { en: 'Backup lacks some settings', km: 'ការបម្រុងទុកខ្វះការកំណត់មួយចំនួន' }, next: { en: 'Sales, stock and customers are in it. Open Backup and make one more.', km: 'ការលក់ ស្តុក និងអតិថិជនមាននៅក្នុងនោះ។ បើក បម្រុងទុក ហើយបង្កើតម្ដងទៀត។' } },
  'drive-copy': { name: { en: 'Google Drive copy', km: 'ការចម្លងទៅ Google Drive' }, next: { en: 'Open Backup and check Google Drive.', km: 'បើក បម្រុងទុក ហើយពិនិត្យ Google Drive។' } },
  import: { name: { en: 'Import', km: 'នាំចូល' }, next: { en: 'Open the import and try again.', km: 'បើកការនាំចូល ហើយព្យាយាមម្ដងទៀត។' } },
  'bulk-delete': { name: { en: 'Deleting many products', km: 'ការលុបផលិតផលច្រើន' }, next: { en: 'The rest was not deleted. Try again.', km: 'អ្វីដែលនៅសល់មិនត្រូវបានលុបទេ។ សូមព្យាយាមម្ដងទៀត។' } },
  pictures: { name: { en: 'Picture check', km: 'ការពិនិត្យរូបភាព' }, next: RETRIES_ALONE },
  cleanup: { name: { en: 'Clean-up of old records', km: 'ការសម្អាតកំណត់ត្រាចាស់' }, next: RETRIES_ALONE },
  'daily-totals': { name: { en: 'Daily sales totals', km: 'សរុបការលក់ប្រចាំថ្ងៃ' }, next: RETRIES_ALONE },
  'audit-log': { name: { en: 'Audit Log', km: 'កំណត់ហេតុ' }, next: { en: 'A change may be missing there.', km: 'ការផ្លាស់ប្ដូរមួយអាចខ្វះនៅទីនោះ។' } },
}
const SYSTEM_AREA_WORDS: Record<SystemArea, Words> = {
  sales: { en: 'Sales', km: 'ការលក់' }, returns: { en: 'Returns', km: 'ការប្រគល់មកវិញ' }, products: { en: 'Products', km: 'ផលិតផល' },
  inventory: { en: 'Inventory', km: 'ស្តុក' }, reports: { en: 'Reports', km: 'របាយការណ៍' }, dashboard: { en: 'Dashboard', km: 'ផ្ទាំងគ្រប់គ្រង' },
  contacts: { en: 'Contacts', km: 'ទំនាក់ទំនង' }, branches: { en: 'Branches', km: 'សាខា' }, settings: { en: 'Settings', km: 'ការកំណត់' },
  website: { en: 'Website', km: 'គេហទំព័រ' }, 'sign-in': { en: 'Sign in', km: 'ការចូល' }, users: { en: 'Users', km: 'អ្នកប្រើប្រាស់' },
  backup: { en: 'Backup', km: 'បម្រុងទុក' }, import: { en: 'Import', km: 'នាំចូល' }, library: { en: 'Library', km: 'បណ្ណាល័យ' },
  shift: { en: 'Shift', km: 'វេន' }, expenses: { en: 'Expenses', km: 'ចំណាយ' }, promotions: { en: 'Promotions', km: 'ប្រូម៉ូសិន' },
  bell: { en: 'Bell', km: 'កណ្ដឹង' }, jobs: { en: 'Timed jobs', km: 'ការងារស្វ័យប្រវត្តិ' },
}
const SYSTEM_LIMIT_WORDS: Record<'cache', { name: Words; effect: Words }> = {
  cache: { name: { en: 'cache', km: 'ឃ្លាំងបណ្ដោះអាសន្ន' }, effect: { en: 'Nothing stops: the app uses the database instead.', km: 'គ្មានអ្វីឈប់ទេ៖ កម្មវិធីប្រើមូលដ្ឋានទិន្នន័យជំនួសវិញ។' } },
}
const words = (text: Words): string => bi(text.en, text.km)

export function formatSystemAlarm(shopLabel: string, alarm: SystemAlarm): string {
  const shop = labeled('shop', cleanLine(shopLabel || 'Business OS', 80))
  if (alarm.kind === 'job') {
    const job = SYSTEM_JOB_WORDS[alarm.job]
    const head = alarm.job === 'backup-settings' ? [`⚠️ ${words(job.name)}`, shop] : [`⚠️ ${bi('A job failed', 'ការងារមួយបរាជ័យ')}`, shop, words(job.name)]
    return [...head, words(job.next)].join('\n')
  }
  if (alarm.kind === 'server-errors') {
    return [
      `⚠️ ${bi(`The app failed ${Math.floor(alarm.count)} times`, `កម្មវិធីបរាជ័យ ${Math.floor(alarm.count)} ដង`)}`,
      shop,
      ...(alarm.area ? [`${bi('Where', 'កន្លែង')}: ${words(SYSTEM_AREA_WORDS[alarm.area])}`] : []),
      bi('Open the app and check that saving works.', 'បើកកម្មវិធី ហើយពិនិត្យថាអាចរក្សាទុកបាន។'),
    ].join('\n')
  }
  if (alarm.kind === 'limit') {
    const percent = Math.max(0, Math.min(100, Math.floor(Number(alarm.percent) || 0)))
    const limit = SYSTEM_LIMIT_WORDS[alarm.what]
    return [
      `⚠️ ${bi(`Today's ${limit.name.en} allowance is ${percent}% used`, `បានប្រើ ${percent}% នៃដែនកំណត់${limit.name.km}ថ្ងៃនេះ`)}`,
      shop,
      words(limit.effect),
    ].join('\n')
  }
  if (alarm.kind === 'month-limit') {
    const percent = Math.max(0, Math.min(100, Math.floor(Number(alarm.percent) || 0)))
    const until = cleanLine(alarm.until, 10)
    if (alarm.stage === 'off') {
      return [
        `⚠️ ${bi("Nobody counts this month's use of the database", 'គ្មានអ្នករាប់ការប្រើមូលដ្ឋានទិន្នន័យខែនេះទេ')}`,
        shop,
        bi('No warning comes before the limit. At 100% selling stops too.', 'គ្មានការជូនដំណឹងមុនដល់ដែនកំណត់ទេ។ នៅ 100% ការលក់ក៏ឈប់ដែរ។'),
      ].join('\n')
    }
    if (alarm.stage === 'start') {
      const since = cleanLine(alarm.since, 10)
      return [
        `⚠️ ${bi("This month's count of the database is not complete", 'ការរាប់មូលដ្ឋានទិន្នន័យខែនេះមិនពេញលេញ')}`,
        shop,
        bi(`It began on ${since}. What was used before is missing.`, `វាចាប់ផ្ដើមនៅ ${since}។ អ្វីដែលបានប្រើមុននោះមិនមានទេ។`),
      ].join('\n')
    }
    return [
      `${alarm.stage === 'black' ? '⛔' : '⚠️'} ${bi(`The database has used ${percent}% of this month's allowance`, `មូលដ្ឋានទិន្នន័យបានប្រើ ${percent}% នៃដែនកំណត់ខែនេះ`)}`,
      shop,
      alarm.stage === 'black' ? bi(`Only selling, payments, returns, shifts and Stock In work until ${until}. At 100% they stop too.`, `មានតែការលក់ ការទូទាត់ ការប្រគល់មកវិញ វេន និងការបញ្ចូលស្តុក ដែលដំណើរការដល់ ${until}។ នៅ 100% ក៏ឈប់ដែរ។`)
        : alarm.stage === 'red' ? bi(`Big reports, long dates and exports are paused until ${until}. At 100% selling stops too.`, `របាយការណ៍ធំ កាលបរិច្ឆេទវែង និងការនាំចេញ ត្រូវបានផ្អាកដល់ ${until}។ នៅ 100% ការលក់ក៏ឈប់ដែរ។`)
          : bi(`Nothing stops. It starts anew on ${until}.`, `គ្មានអ្វីឈប់ទេ។ វាចាប់ផ្ដើមថ្មីនៅ ${until}។`),
    ].join('\n')
  }
  if (alarm.kind === 'database-unreachable') {
    return [
      `⛔ ${bi('The database does not answer. The shop cannot save.', 'មូលដ្ឋានទិន្នន័យមិនឆ្លើយតបទេ។ ហាងមិនអាចរក្សាទុកបានទេ។')}`,
      shop,
      bi('Check the app again in a few minutes.', 'សូមពិនិត្យកម្មវិធីម្ដងទៀតក្នុងពីរបីនាទី។'),
    ].join('\n')
  }
  return [
    `⛔ ${bi('The database stopped. The shop cannot save.', 'មូលដ្ឋានទិន្នន័យបានឈប់។ ហាងមិនអាចរក្សាទុកបានទេ។')}`,
    shop,
    alarm.daily
      ? bi("Today's limit is used up. It works again at 07:00.", 'ដែនកំណត់ថ្ងៃនេះអស់ហើយ។ វាដំណើរការវិញនៅម៉ោង 07:00។')
      : bi('The limit is used up. Raise it to go on.', 'ដែនកំណត់អស់ហើយ។ សូមដំឡើងវាដើម្បីបន្ត។'),
  ].join('\n')
}

/** Where alarms go today; null while Telegram is off or not set up. */
export async function systemAlarmTarget(env: Env): Promise<SystemAlarmTarget | null> {
  const config = await getTelegramConfig(env)
  if (!config.enabled || configurationProblem(config)) return null
  const topicKey: TelegramTopicKey = config.topics.telegram_topic_system ? 'telegram_topic_system' : 'telegram_topic_reports'
  return { chatId: config.chatId, threadId: config.topics[topicKey], topicKey, language: config.language, shop: await shopName(env) }
}

export async function sendSystemAlarm(env: Env, target: SystemAlarmTarget, alarm: SystemAlarm): Promise<void> {
  const token = String(env.TELEGRAM_BOT_TOKEN || '').trim()
  if (!token) throw new TelegramError('telegram_token_missing', 'Telegram bot token is not configured on this Worker.')
  await postTelegram({ token, chatId: target.chatId }, withLanguage(target.language, () => formatSystemAlarm(target.shop, alarm)), target.chatId, target.threadId, target.topicKey, { retryOnce: true })
}

// ---- The daily line about the database (lib/readsLine.ts decides when and reads the figures; this is the wording and the send) -----
export type ReadsLineFigures = {
  total: number | null; before: number | null; top: { area: SystemArea | null; rows: number }[]; warned: (SystemArea | null)[]
  heavy: number; heavyAreas: (SystemArea | null)[]; heavyLimit: number
  /** Percent of a Turso database's month, margin included; null or missing without one. */
  month?: { read: number; written: number } | null
}
export type ReadsLineTarget = { chatId: string; threadId: number; language: TelegramLanguage }
const OTHER_AREA: Words = { en: 'Other', km: 'ផ្សេងៗ' }
const rowsWords = (rows: number): string => (rows >= 100_000 ? `${(rows / 1_000_000).toFixed(1)} M` : `${Math.max(1, Math.round(rows / 1000))} k`)

export function formatReadsLine(figures: ReadsLineFigures): string {
  const say = (language: 'en' | 'km'): string => {
    const en = language === 'en'
    if (!figures.total) return en ? 'Database yesterday: not counted.' : 'មូលដ្ឋានទិន្នន័យម្សិលមិញ៖ មិនបានរាប់។'
    const area = (key: SystemArea | null): string => (key ? SYSTEM_AREA_WORDS[key] : OTHER_AREA)[language]
    const names = (keys: (SystemArea | null)[]): string => [...new Set(keys.map(area))].join(', ')
    const before = figures.before ? (en ? ` (day before ${rowsWords(figures.before)})` : ` (ថ្ងៃមុន ${rowsWords(figures.before)})`) : ''
    // Whole sentences in both languages, not "label: value" rows of the bilingual table.
    const parts = [en ? 'Database yesterday: ' + `${rowsWords(figures.total)} rows read${before}.` : `មូលដ្ឋានទិន្នន័យម្សិលមិញ៖ បានអាន ${rowsWords(figures.total)} ជួរ${before}។`]
    if (figures.top.length) {
      const most = figures.top.map((entry) => `${area(entry.area)} ${rowsWords(entry.rows)}`).join(', ')
      parts.push(en ? 'Most: ' + `${most}.` : `ច្រើនបំផុត៖ ${most}។`)
    }
    if (figures.warned.length) parts.push(en ? `⚠️ More than usual: ${names(figures.warned)}.` : `⚠️ ច្រើនជាងធម្មតា៖ ${names(figures.warned)}។`)
    if (figures.heavy > 0) {
      const limit = figures.heavyLimit.toLocaleString('en-US')
      const many = figures.heavy === 1 ? 'request' : 'requests'
      parts.push(en ? `${figures.heavy} ${many} read more than ${limit} rows: ${names(figures.heavyAreas)}.` : `សំណើ ${figures.heavy} បានអានលើសពី ${limit} ជួរ៖ ${names(figures.heavyAreas)}។`)
    }
    if (figures.month) {
      const { read, written } = figures.month
      parts.push(en ? 'This month, margin included: ' + `${read}% read, ${written}% written.` : `ខែនេះ រួមទាំងបម្រុង៖ អាន ${read}% សរសេរ ${written}%។`)
    }
    return parts.join(' ')
  }
  return bi(say('en'), say('km'))
}

/** The System alarms topic and nowhere else: null while there is none, or Telegram is off or not set up. */
export async function readsLineTarget(env: Env): Promise<ReadsLineTarget | null> {
  const config = await getTelegramConfig(env)
  const threadId = config.topics.telegram_topic_system
  if (!threadId || !config.enabled || configurationProblem(config)) return null
  return { chatId: config.chatId, threadId, language: config.language }
}

export async function sendReadsLine(env: Env, target: ReadsLineTarget, figures: ReadsLineFigures): Promise<void> {
  const token = String(env.TELEGRAM_BOT_TOKEN || '').trim()
  await postTelegram({ token, chatId: target.chatId }, withLanguage(target.language, () => formatReadsLine(figures)), target.chatId, target.threadId, 'telegram_topic_system', { retryOnce: true, topicOnly: true })
}

// ---- T10: the Reports overview, one minute after a shift closes -----------
// Owner, 23 Sep 2026: "One minute after a shift closes, the Reports overview
// is sent to Telegram too" -- with a Free-plan path, a Paid path with
// automatic fallback, and ONE send per shift.
//
// WHAT IS SENT. The Reports hub's Overview for the closed shift's BUSINESS DAY
// and BRANCH (every cashier on that branch, the whole day), i.e. what
// GET /api/reports/overview?startDate=D&endDate=D&branchId=B answers. Every
// sales figure is the kernel's (getSalesTotals, getSalesGroupedTotals by
// payment method -- the same calls that route makes); nothing is re-derived.
// "Expenses" is expenseTotals(), the one delivery/other split
// (composeShiftFigures) the shift report and the day summary print under that
// word, over the day's fees and the courier money paid on the day's sales.
// The one part that is the SHIFT's and not the day's is its Cash count (13 Oct
// 2026): Opening, Additional change used and Closing for the shift that just
// closed, the rows the shift report prints (registeredCashRows).
//
// HOW IT IS SCHEDULED (the same on both plans; the plan is not the axis).
//   1. The close commits. Then a `telegram_scheduled_sends` row (migration
//      0194) is written with a UNIQUE key and due_at = now + 60 s. This is
//      the idempotency record, and it exists before anything is sent.
//   2. Queue path: a message on BACKUP_QUEUE with { delaySeconds: 60 }.
//      Both wrangler.toml (Paid) and wrangler.free.toml (Free) bind that
//      producer and its consumer -- Queues work on Free -- so no new queue has
//      to be created before a deploy. One message is three queue operations,
//      against Free's 10,000 a day.
//   3. Fallback, used when the binding is absent or `send` throws: the row
//      stays `dispatch='fallback'` and is drained by the next /api request
//      after it falls due (index.ts, at most once per 20 s per isolate, off
//      the response path) or by the every-5-minutes cron (CRON_TELEGRAM). NOT ctx.waitUntil with a
//      60 s sleep: waitUntil work is cut 30 s after the response on both
//      plans, so the sleep would be killed before it sent -- a timer that
//      looks like a mechanism and is not one. A pending row the queue never
//      delivers is picked up the same way five minutes after it fell due.
//
// EXACTLY ONE SEND. A send happens only after the conditional UPDATE that
// moves the row pending -> sending changes one row. A duplicate queue
// delivery, the drain racing the queue, and a retried close all hit that one
// UPDATE, and only one of them wins it. A shift SEGMENT closes once (the close
// UPDATE requires closed_at IS NULL); a reopen writes a NEW segment row with
// its own id, so reopen + close again is a new key and sends again, exactly
// as the shift report is pushed again on every close. Delivery is at most
// once: a claim whose Worker dies mid-send is never retried (see 0194).

export const SHIFT_OVERVIEW_DELAY_SECONDS = 60
export const SHIFT_OVERVIEW_QUEUE_KIND = 'telegram-shift-overview'
export type ShiftOverviewQueueMessage = { kind: typeof SHIFT_OVERVIEW_QUEUE_KIND; key: string }
export function isShiftOverviewQueueMessage(body: unknown): body is ShiftOverviewQueueMessage {
  const value = body as { kind?: unknown; key?: unknown } | null
  return !!value && typeof value === 'object' && value.kind === SHIFT_OVERVIEW_QUEUE_KIND && typeof value.key === 'string'
}
/** One key per closed shift segment: its id and the revision the close wrote. */
export const shiftOverviewKey = (shiftId: number, revision: number): string => `shift-overview:${shiftId}:r${revision}`

/** A failed Telegram call is retried this many times in all, a minute apart. */
const SHIFT_OVERVIEW_MAX_ATTEMPTS = 3
/** A queued row the queue has not delivered this long after it fell due is drained. */
const SHIFT_OVERVIEW_QUEUE_GRACE_MS = 5 * 60_000
/** A claim this old never reported back: its Worker died mid-send. */
const SHIFT_OVERVIEW_STALE_CLAIM_MS = 10 * 60_000

/** The overview's filters: the shift's business day, on the shift's branch. */
export function shiftOverviewFilters(shift: { business_date: string; branch_id: number | null }): SalesFilters {
  return { startDate: shift.business_date, endDate: shift.business_date, branchId: shift.branch_id ?? null }
}

export type ShiftOverviewFigures = {
  revenueUsd: number; profitUsd: number; grossSalesUsd: number; itemDiscountUsd: number; invoiceDiscountUsd: number
  /** Same meaning as SalesBucket's usdWithoutNotPaid / profitWithoutNotPaidUsd. */
  revenueWithoutNotPaidUsd?: number; profitWithoutNotPaidUsd?: number
  /** Same meaning as SalesBucket's costMissingLines / costKnownLines. */
  costMissingLines?: number; costKnownLines?: number
  deliveryFeeUsd: number; creditUsd: number; refundUsd: number
  /** Same meaning as SalesBucket's three. */
  removalLossUsd?: number; removalLossUnvaluedUnits?: number; removalLossParts?: RemovalLossParts
  invoices: number; cancelled: number
  paymentMethods: Array<{ method: string; count: number; usd: number }>
  /** expenseTotals' three inputs for the day and branch: every fee, the fees
   *  typed 'delivery', and the courier money paid on the sales
   *  (courierPayoutsWhere) -- the same three the shift report splits. */
  expenses: { fees: ShiftMoney; deliveryFees: ShiftMoney; courier: ShiftMoney }
  /** On a branch's overview, the day's fees recorded with NO branch -- kept
   *  out of `expenses` (they are not the branch's) and printed beside them so
   *  they are not dropped without a trace (R-telegram X1). Null on the
   *  all-branches overview, whose `expenses` already count them. */
  unbranchedFees: ShiftMoney | null
  returns: { count: number; refundUsd: number }
  /** Only the sections whose Settings switch is on; the short overview has none. */
  sections?: SummarySectionFigures
}

type CountedMoney = { name: string; count: number; usd: number }
type LowStockRow = { name: string; stock_quantity: number; low_threshold: number; out_of_stock_threshold: number }
export type SummarySectionFigures = {
  sales?: { received: ShiftCashResult; notPaidCount: number; totalDiscountUsd: number }
  /** `cashiers` is null where the message lists them anyway (the day summary); `branches` is null on a branch's overview. */
  cashiers?: { cashiers: CountedMoney[] | null; branches: CountedMoney[] | null }
  products?: { top: Array<{ name: string; qty: number; usd: number }>; low: LowStockRow[]; moreLow: number }
  /** Not the riel paid out: a refund does not record the currency it was paid in, so this is its riel equivalent. */
  returns?: { count: number; usd: number; rielEquivalent: number; items: number }
  expenses?: Array<{ label: string; usd: number; khr: number }>
  /** `until` is the local time all three days are cut at while the day is still running; null compares whole days. */
  compare?: { yesterdayUsd: number; lastWeekUsd: number; until: string | null }
}

const overviewTitle = (date: string): string => `📈 ${label('reportsOverview')}: ${formatBusinessDay(date)}`
const overviewBranch = (branchId: number | null, branchName: string | null): string =>
  (branchId == null ? bi('All branches', 'គ្រប់សាខា') : cleanLine(branchName || `#${branchId}`, 60))

const countedRowLines = (row: CountedMoney, nameLength: number, places: 2 | 4 = 2): string[] =>
  telegramRowLines(`${ROW_BULLET}${cleanLine(row.name, nameLength)}:`, [`${Number(row.count) || 0} · ${places === 4 ? usd4(row.usd) : usd(row.usd)}`])

/** ` · +10%`: today's revenue against an earlier day's, in whole percent; nothing when that day took nothing. */
function changeAgainst(today: number, before: number): string {
  if (!(before > 0)) return ''
  const percent = Math.round(((today - before) / before) * 100)
  return ` · ${percent > 0 ? '+' : percent < 0 ? '−' : ''}${Math.abs(percent)}%`
}

function receivedRows(tender: ShiftCashResult): string[] {
  const rows = [labeled('dollars', usd(tender.usd)), labeled('riel', riel(tender.khr)), labeled('bank', money(tender.digital.usd, tender.digital.khr))]
  if (tender.needsReview) rows.push(labeled('cashReview', reviewReasons(tender.reviewCodes)))
  return rows
}

const notPaidValue = (creditUsd: number, sales?: SummarySectionFigures['sales']): string =>
  (sales ? `${sales.notPaidCount} · ${usd(creditUsd)}` : usd(creditUsd))

const topProductRows = (products: NonNullable<SummarySectionFigures['products']>): string[] =>
  products.top.flatMap((row) => countedRowLines({ name: row.name, count: row.qty, usd: row.usd }, 60))

const lowStockSectionRows = (products: NonNullable<SummarySectionFigures['products']>): string[] =>
  [...products.low.flatMap(lowStockRowLines), ...(products.moreLow ? [`${ROW_BULLET}${moreItems(products.moreLow)}`] : [])]

const eachExpenseRows = (expenses: NonNullable<SummarySectionFigures['expenses']>): string[] =>
  expenses.flatMap((row) => telegramRowLines(`${ROW_BULLET}${cleanLine(row.label, 60)}:`, [money(row.usd, row.khr)]))

/** Returns by the day the RETURN was taken, apart from the Refunds row (that one follows the sale's day), never subtracted. */
function returnsRows(count: number, refundUsd: number, extra?: SummarySectionFigures['returns']): string[] {
  if (!count) return []
  const rows = [labeled('total', `${count} · ${usd(refundUsd)}`)]
  if (extra) rows.push(labeled('rielEquivalent', riel(extra.rielEquivalent)), labeled('itemsReturned', extra.items))
  return rows
}

function compareRows(revenueUsd: number, compare: NonNullable<SummarySectionFigures['compare']>): string[] {
  return [
    ...(compare.until ? [labeled('compareUntil', compare.until)] : []),
    labeled('yesterday', `${usd(compare.yesterdayUsd)}${changeAgainst(revenueUsd, compare.yesterdayUsd)}`),
    labeled('sameDayLastWeek', `${usd(compare.lastWeekUsd)}${changeAgainst(revenueUsd, compare.lastWeekUsd)}`),
  ]
}

/**
 * The overview message. Pure, exported for
 * scripts/test-telegram-shift-overview-pure.cjs.
 *
 * Same shape as every other report since T4/T7/T8: a title line with the day,
 * the rows that say whose shift and where, then `=====Name=====` sections of
 * `·` rows, long rows on the hanging indent. `categories` is the owner's
 * per-category switch set, applied the way formatDaySummary applies it.
 *
 * Cash count (owner, 13 Oct 2026: shift cash lines everywhere). Every section
 * here is the whole day on the branch EXCEPT this one: Opening, Additional
 * change used and Closing are one drawer, the CLOSING SHIFT's, and a day can
 * hold several (one per cashier, plus reopened segments). Adding the drawers up
 * would be a number no cashier counted -- and wrong while another till is still
 * open -- so the section is the drawer of the shift the header names (the
 * Cashier, ID, Open and Close rows under the title are that shift's, and the ID
 * is not repeated here) and prints its three registered rows, as the shift
 * report does (registeredCashRows). It is a count, not takings, so the Sales and
 * Fees switches leave it, and it is part of the default overview rather than a
 * Settings extra: three rows, not a fresh query.
 */
export function formatShiftOverview(shopName: string, shift: ShiftReportSession, figures: ShiftOverviewFigures, categories?: TelegramCategories, nowMs: number = Date.now()): string {
  return [
    overviewTitle(shift.business_date),
    labeled('shop', cleanLine(shopName || 'Business OS', 80)),
    labeled('branch', overviewBranch(shift.branch_id, shift.branch_name)),
    // Who closed which shift, and when: the message is sent BECAUSE of it.
    labeled('cashier', localizeTelegramValue(cleanLine(shift.user_name || 'No cashier', 60))),
    labeled('shift', cleanLine(shift.shift_code, 80)),
    // The shift's window, as the shift report prints it. The figures below
    // are the whole business day on this branch -- the Overview's scope --
    // and these two rows say which close sent them.
    labeled('open', formatBusinessDateTime(shift.opened_at, nowMs)),
    labeled('close', shift.closed_at ? formatBusinessDateTime(shift.closed_at, nowMs) : NOT_APPLICABLE),
    ...overviewSections(shift, figures, categories),
  ].join('\n')
}

function overviewSections(shift: ShiftReportSession, figures: ShiftOverviewFigures, categories?: TelegramCategories): string[] {
  const lines: string[] = []
  const section = (key: TelegramLabelKey, rows: string[], enabled = true): void => {
    if (enabled) lines.push(sectionHeader(key, REPORT_SECTION_EDGE), ...(rows.length ? rows : [EMPTY_SECTION]))
  }
  const showSales = categories?.sales !== false
  const showExpenses = categories?.fees !== false
  const extra = figures.sections ?? {}

  const sales = [labeled('revenue', usd(figures.revenueUsd)), ...paidOnlyRows('revenuePaidOnly', figures.revenueUsd, figures.revenueWithoutNotPaidUsd)]
  if (figures.itemDiscountUsd) sales.push(labeled('itemDiscount', usd(figures.itemDiscountUsd)))
  if (figures.invoiceDiscountUsd) sales.push(labeled('invoiceDiscount', usd(figures.invoiceDiscountUsd)))
  if (extra.sales && figures.itemDiscountUsd && figures.invoiceDiscountUsd) sales.push(labeled('totalDiscount', usd(extra.sales.totalDiscountUsd)))
  if (figures.itemDiscountUsd || figures.invoiceDiscountUsd) sales.push(labeled('grossSales', usd(figures.grossSalesUsd)))
  sales.push(labeled('profit', profitValue(figures.profitUsd, figures.costMissingLines, figures.costKnownLines)))
  sales.push(...paidOnlyRows('profitPaidOnly', figures.profitUsd, figures.profitWithoutNotPaidUsd))
  if (figures.deliveryFeeUsd) sales.push(labeled('deliveryFee', usd(figures.deliveryFeeUsd)))
  if (figures.creditUsd) sales.push(labeled('credit', notPaidValue(figures.creditUsd, extra.sales)))
  sales.push(...removalLossRows(figures))
  if (figures.refundUsd) sales.push(labeled('refunds', usd(figures.refundUsd)))
  section('sales', sales, showSales)
  section('invoices', [countRow([['total', Number(figures.invoices) || 0], ['cancelled', Number(figures.cancelled) || 0]])], showSales)
  section('paymentMethods', figures.paymentMethods.flatMap((row) => countedRowLines({ name: row.method, count: row.count, usd: row.usd }, 40, 4)), showSales)
  if (extra.sales) section('received', receivedRows(extra.sales.received), showSales)
  // The closing shift's drawer: always Opening, Additional change used, Closing
  // (owner, 13 Oct 2026), $0 included, whatever the Sales and Fees switches say.
  // The shift is the one the header names (its ID row is printed there, in every
  // variant, so it is not repeated). Expected and Difference are not repeated
  // either: they are derived from the shift's own sales, and this message reports
  // the whole day.
  // Riel first; the dollar half only when this shift's own counts hold a dollar (the same rule as the shift report, from the figures this message has).
  section('cashCount', registeredCashRows(shift, shiftHasUsdCash(shift)))
  if (extra.cashiers?.cashiers) section('cashiers', extra.cashiers.cashiers.flatMap((row) => countedRowLines(row, 60, 4)), showSales)
  if (extra.cashiers?.branches) section('branches', extra.cashiers.branches.flatMap((row) => countedRowLines(row, 60, 4)), showSales)
  if (extra.products) {
    section('topProducts', topProductRows(extra.products), showSales)
    section('lowStock', lowStockSectionRows(extra.products), showSales)
  }

  // The day summary's split and rows, switches applied the same way.
  const expenses = expenseTotals({
    fees: showExpenses ? figures.expenses.fees : null,
    deliveryFees: showExpenses ? figures.expenses.deliveryFees : null,
    courier: showSales ? figures.expenses.courier : null,
  })
  const expenseRows = expenseSectionRows(expenses)
  // A branch's overview: the day's no-branch fees, beside the total and never
  // in it. Which of them are delivery cost is left alone (owner question X3).
  const unbranched = figures.unbranchedFees
  if (unbranched && hasMoney(unbranched)) expenseRows.push(labeled('noBranchFees', money(unbranched.usd, unbranched.khr)))
  section('expenses', expenseRows, showExpenses)
  if (extra.expenses) section('eachExpense', eachExpenseRows(extra.expenses), showExpenses)

  section('returns', returnsRows(figures.returns.count, figures.returns.refundUsd, extra.returns))
  if (extra.compare) section('compare', compareRows(figures.revenueUsd, extra.compare), showSales)
  return lines
}

const OVERVIEW_SHIFT_COLUMNS = `revision, ${SHIFT_COLUMNS}`
type OverviewShift = ShiftReportSession & { id: number; revision: number }

type SummaryScope = {
  filters: SalesFilters
  params: Record<string, unknown>
  feeWhere: string
  returnsWhere: string
  /** Set while the day is still running: the earlier days are compared up to this same moment. */
  runningAtMs: number | null
}

// routes/reports.ts reportRecordRange's date-only branch, per table; the
// pure test compares the two clause for clause.
function summaryScope(day: { business_date: string; branch_id: number | null }, nowMs: number): SummaryScope {
  const filters = shiftOverviewFilters(day)
  const params: Record<string, unknown> = { startDate: filters.startDate, endDate: filters.endDate }
  const branch = (alias: string) => (filters.branchId == null ? '' : ` AND ${alias}.branch_id = @branchId`)
  if (filters.branchId != null) params.branchId = filters.branchId
  return {
    filters, params,
    feeWhere: `fees.fee_date >= @startDate AND fees.fee_date <= @endDate${branch('fees')}`,
    returnsWhere: `COALESCE(return_scope, 'customer') = 'customer' AND COALESCE(status, 'completed') <> 'cancelled'
        AND ${localDateRangeClause('returns.created_at')}${branch('returns')} AND NOT ${returnSaleCancelledSql('returns')}`,
    runningAtMs: day.business_date === businessToday(nowMs) ? nowMs : null,
  }
}

const anySummarySection = (sections: TelegramSummarySections): boolean => Object.values(sections).some(Boolean)

/** The Overview's figures for one day and branch, off the same kernel calls. */
export async function shiftOverviewFigures(
  env: Env,
  shift: { business_date: string; branch_id: number | null },
  otherLabel = 'Other',
  sections: TelegramSummarySections = NO_SUMMARY_SECTIONS,
  nowMs: number = Date.now(),
): Promise<ShiftOverviewFigures> {
  const scope = summaryScope(shift, nowMs)
  const { filters, params } = scope
  const db = getDb(env)
  // The courier half over the kernel's own sale set for these filters.
  const courierWhere = whereActiveSales('sales', filters)
  const [totals, payments, fees, returned, courier, unbranched] = await Promise.all([
    getSalesTotals(env, filters),
    getSalesGroupedTotals(env, filters, 'payment_method'),
    db.prepare(`SELECT ${FEE_SPLIT_COLUMNS} FROM fees
      WHERE ${scope.feeWhere}`)
      .get<{ usd: number; khr: number; delivery_usd: number; delivery_khr: number }>(params),
    db.prepare(`SELECT COUNT(*) AS count, ROUND(COALESCE(SUM(total_refund_usd), 0), 2) AS usd FROM returns
      WHERE ${scope.returnsWhere}`).get<{ count: number; usd: number }>(params),
    courierPayoutsWhere(env, [courierWhere.sql], courierWhere.params),
    // A branch's overview only: the same days' fees with no branch at all,
    // which the branch clause above cannot see (R-telegram X1).
    filters.branchId == null
      ? Promise.resolve(null)
      : db.prepare(`SELECT COALESCE(SUM(amount_usd), 0) AS usd, COALESCE(SUM(amount_khr), 0) AS khr FROM fees
      WHERE fees.fee_date >= @startDate AND fees.fee_date <= @endDate AND fees.branch_id IS NULL`)
        .get<{ usd: number; khr: number }>(params),
  ])
  return {
    revenueUsd: totals.revenue_usd, profitUsd: totals.profit_usd, grossSalesUsd: totals.gross_sales_usd,
    revenueWithoutNotPaidUsd: totals.revenue_without_not_paid_usd, profitWithoutNotPaidUsd: totals.profit_without_not_paid_usd,
    costMissingLines: totals.cost_missing_snapshot_lines, costKnownLines: totals.cost_known_lines,
    itemDiscountUsd: totals.item_discount_usd, invoiceDiscountUsd: totals.discount_usd,
    deliveryFeeUsd: totals.delivery_usd, creditUsd: totals.not_paid_owed_usd, refundUsd: totals.refund_usd,
    removalLossUsd: totals.removal_loss_usd, removalLossUnvaluedUnits: totals.removal_loss_unvalued_qty, removalLossParts: removalLossPartsOf(totals),
    invoices: totals.tx_count, cancelled: totals.cancelled_tx_count,
    paymentMethods: foldRows(
      // Revenue per method: one that only paid refunds has none.
      payments.filter((row) => row.tx_count > 0).map((row) => ({ method: row.label || row.key || 'Unknown', count: row.tx_count, usd: row.revenue_usd })),
      8,
      (rest) => ({
        method: otherLabel,
        count: rest.reduce((sum, row) => sum + (Number(row.count) || 0), 0),
        usd: round4(rest.reduce((sum, row) => sum + (Number(row.usd) || 0), 0)),
      }),
    ),
    expenses: {
      fees: { usd: Number(fees?.usd) || 0, khr: Number(fees?.khr) || 0 },
      deliveryFees: { usd: Number(fees?.delivery_usd) || 0, khr: Number(fees?.delivery_khr) || 0 },
      courier,
    },
    unbranchedFees: filters.branchId == null ? null : { usd: Number(unbranched?.usd) || 0, khr: Number(unbranched?.khr) || 0 },
    returns: { count: Number(returned?.count) || 0, refundUsd: Number(returned?.usd) || 0 },
    sections: anySummarySection(sections) ? await summarySectionFigures(env, scope, totals, sections, { otherLabel }) : undefined,
  }
}

const SUMMARY_ROWS = 8
const TOP_PRODUCTS = 5
const DAY_MS = 86_400_000

const businessClock = (ms: number): string => new Date(ms + BUSINESS_UTC_OFFSET_MINUTES * 60_000).toISOString().slice(11, 16)

/**
 * The switched-on sections' figures, over exactly the scope's day and branch. Nothing is read for a section that is
 * off, nor the cashier list when the message prints its own (`cashierListShown`).
 */
async function summarySectionFigures(
  env: Env,
  scope: SummaryScope,
  totals: SalesTotals | Promise<SalesTotals>,
  sections: TelegramSummarySections,
  { otherLabel, cashierListShown = false }: { otherLabel: string; cashierListShown?: boolean },
): Promise<SummarySectionFigures> {
  const { filters } = scope
  const sold = whereActiveSales('sales', filters)
  const fold = (rows: CountedMoney[]) => foldRows(rows, SUMMARY_ROWS, (rest) => ({
    name: otherLabel,
    count: rest.reduce((sum, row) => sum + (Number(row.count) || 0), 0),
    usd: round4(rest.reduce((sum, row) => sum + (Number(row.usd) || 0), 0)),
  }))
  const groupedBy = async (key: 'cashier' | 'branch') => fold((await getSalesGroupedTotals(env, filters, key, 2000))
    .map((row) => ({ name: row.label || 'Unknown', count: row.tx_count, usd: row.revenue_usd })))
  const onDay = (offsetDays: number): SalesFilters => {
    const date = addCalendarDays(String(filters.startDate), offsetDays)
    const sameMoment = scope.runningAtMs == null ? {} : { createdTo: new Date(scope.runningAtMs + offsetDays * DAY_MS).toISOString() }
    return { startDate: date, endDate: date, branchId: filters.branchId, ...sameMoment }
  }
  const [received, cashiers, branches, top, low, returned, expenses, yesterday, lastWeek] = await Promise.all([
    sections.sales ? tenderWhere(env, [sold.sql], sold.params) : null,
    sections.cashiers && !cashierListShown ? groupedBy('cashier') : null,
    sections.cashiers && filters.branchId == null ? groupedBy('branch') : null,
    sections.products ? getProductSalesRanking(env, filters, TOP_PRODUCTS) : null,
    sections.products ? lowStockMovedOnDay(env, filters) : null,
    sections.returns
      ? getDb(env).prepare(`SELECT COUNT(*) AS count, ROUND(COALESCE(SUM(total_refund_usd), 0), 2) AS usd, COALESCE(SUM(total_refund_khr), 0) AS khr,
        COALESCE(SUM((SELECT SUM(return_items.quantity) FROM return_items WHERE return_items.return_id = returns.id)), 0) AS items
        FROM returns WHERE ${scope.returnsWhere}`).get<{ count: number; usd: number; khr: number; items: number }>(scope.params)
      : null,
    sections.expenses ? expenseRowsWhere(env, [scope.feeWhere], scope.params, { excludeDeliveryFees: true, overflowLabel: otherLabel }) : null,
    sections.compare ? getSalesTotals(env, onDay(-1)) : null,
    sections.compare ? getSalesTotals(env, onDay(-7)) : null,
  ])
  const { pending_tx_count: notPaidCount, total_discount_usd: totalDiscountUsd } = await totals
  return {
    ...(received && { sales: { received, notPaidCount: Number(notPaidCount) || 0, totalDiscountUsd: Number(totalDiscountUsd) || 0 } }),
    ...(sections.cashiers && { cashiers: { cashiers, branches } }),
    ...(top && low && { products: { top: top.map((row) => ({ name: row.product_name, qty: row.qty, usd: row.line_sales_usd })), low: low.rows, moreLow: low.more } }),
    ...(sections.returns && {
      returns: { count: Number(returned?.count) || 0, usd: Number(returned?.usd) || 0, rielEquivalent: Number(returned?.khr) || 0, items: Number(returned?.items) || 0 },
    }),
    ...(expenses && { expenses: expenses.details }),
    ...(yesterday && lastWeek && {
      compare: { yesterdayUsd: yesterday.revenue_usd, lastWeekUsd: lastWeek.revenue_usd, until: scope.runningAtMs == null ? null : businessClock(scope.runningAtMs) },
    }),
  }
}

export type ShiftOverviewScheduleResult = 'queued' | 'fallback' | 'duplicate' | 'off' | 'not-closed' | 'unavailable'

/**
 * Called from the shift close routes once the close has COMMITTED. Never
 * throws: a close must not fail because of a Telegram schedule.
 */
export async function scheduleTelegramShiftOverview(
  env: Env, shiftId: number, nowMs: number = Date.now(),
  /** The row the route just wrote and read back (wave 3: saves the re-read), and the settings the report scheduler already read. */
  known: { known?: { id: number; revision: number; closed_at: string | null; cancelled_at: string | null }; config?: Promise<TelegramConfig> } = {},
): Promise<ShiftOverviewScheduleResult> {
  try {
    const config = await (known.config ?? getTelegramConfig(env))
    if (!config.enabled || !config.shiftOverview || configurationProblem(config)) return 'off'
    // No sqlite_master probe here (wave 3): the INSERT below names the table, and a deployment without 0194 answers 'unavailable' from its
    // "no such table" -- the same answer for one call less on every cold isolate.
    const db = getDb(env)
    const shift = known.known ?? await db.prepare('SELECT id, revision, closed_at, cancelled_at FROM shift_sessions WHERE id = @id').get<{ id: number; revision: number; closed_at: string | null; cancelled_at: string | null }>({ id: shiftId })
    if (!shift || !shift.closed_at || shift.cancelled_at) return 'not-closed'
    const key = shiftOverviewKey(shift.id, shift.revision)
    // Recorded with the dispatch it will have (the way the shift report is): 'queue' when there is a queue to carry it, demoted to 'fallback' only if the queue refuses it.
    // That is one write instead of two on the close's invocation; a row that is never demoted (the Worker died between the two) waits out the grace and the cron drains it.
    const inserted = await db.prepare(`INSERT OR IGNORE INTO telegram_scheduled_sends (send_key, kind, shift_id, due_at, created_at, dispatch)
      VALUES (@key, 'shift_overview', @shiftId, @dueAt, @now, @dispatch)`).run({
      key, shiftId: shift.id, dueAt: new Date(nowMs + SHIFT_OVERVIEW_DELAY_SECONDS * 1000).toISOString(), now: new Date(nowMs).toISOString(),
      dispatch: env.BACKUP_QUEUE ? 'queue' : 'fallback',
    })
    if (!inserted.changes) return 'duplicate'
    if (env.BACKUP_QUEUE) {
      try {
        const message: ShiftOverviewQueueMessage = { kind: SHIFT_OVERVIEW_QUEUE_KIND, key }
        await env.BACKUP_QUEUE.send(message, { delaySeconds: SHIFT_OVERVIEW_DELAY_SECONDS })
        return 'queued'
      } catch (error) {
        console.error('[telegram] overview queue send failed; the request/cron drain will send it', error)
        await db.prepare("UPDATE telegram_scheduled_sends SET dispatch = 'fallback' WHERE send_key = @key").run({ key }).catch(() => undefined)
      }
    }
    return 'fallback'
  } catch (error) {
    if (!/no such table/i.test(String((error as Error)?.message || error))) console.error('[telegram] shift overview could not be scheduled', error)
    return 'unavailable'
  }
}

// Owner, 29 Sep 2026: the overview belongs in the Summary topic; the shift report stays in the Shift topic.
function overviewTopicKey(config: TelegramConfig): TelegramTopicKey {
  return config.topics.telegram_topic_reports ? 'telegram_topic_reports' : 'telegram_topic_shift'
}

export type ShiftOverviewDeliveryResult = 'sent' | 'skipped' | 'taken' | 'not-due' | 'retry' | 'failed'

/**
 * Send one scheduled overview, at most once. Every path in -- the queue
 * consumer, the request drain, the cron drain -- comes through the claim.
 */
export async function deliverTelegramShiftOverview(env: Env, key: string, nowMs: number = Date.now()): Promise<ShiftOverviewDeliveryResult> {
  const db = getDb(env)
  const now = new Date(nowMs).toISOString()
  // Not claimed while the database is being moved: the row stays pending and is sent afterwards.
  const claimed = await db.prepare(`UPDATE telegram_scheduled_sends SET status = 'sending', claimed_at = @now, attempts = attempts + 1
    WHERE send_key = @key AND status = 'pending' AND due_at <= @now${env.DATABASE_COPY_OPERATOR_TOKEN || env.DB_BACKEND ? " AND NOT EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance' AND CASE WHEN json_valid(value) THEN json_extract(value, '$.mode') END = 'database-move')" : ''}`).run({ key, now })
  if (!claimed.changes) {
    const row = await db.prepare('SELECT status FROM telegram_scheduled_sends WHERE send_key = @key').get<{ status: string }>({ key })
    return row?.status === 'pending' ? 'not-due' : 'taken'
  }
  const settle = (status: string, error: string | null, extra = '') => db.prepare(
    `UPDATE telegram_scheduled_sends SET status = @status, last_error = @error${extra} WHERE send_key = @key AND status = 'sending'`,
  ).run({ key, status, error, now, retryAt: new Date(nowMs + SHIFT_OVERVIEW_DELAY_SECONDS * 1000).toISOString() })
  let attempts = SHIFT_OVERVIEW_MAX_ATTEMPTS
  try {
    const row = await db.prepare('SELECT shift_id, attempts FROM telegram_scheduled_sends WHERE send_key = @key').get<{ shift_id: number; attempts: number }>({ key })
    attempts = Number(row?.attempts) || attempts
    const config = await getTelegramConfig(env)
    // Re-read at send time: a switch turned off during the minute wins.
    if (!row || !config.enabled || !config.shiftOverview || configurationProblem(config)) { await settle('skipped', null); return 'skipped' }
    const shift = await db.prepare(`SELECT ${OVERVIEW_SHIFT_COLUMNS} FROM shift_sessions WHERE id = @id`).get<OverviewShift>({ id: row.shift_id })
    // Cancelled during the minute: its close is no longer a fact to report.
    if (!shift || !shift.closed_at || shift.cancelled_at) { await settle('skipped', null); return 'skipped' }
    // The fold label is the only text the DATA read produces; composed first,
    // synchronously, as shiftFigures does.
    const otherLabel = withLanguage(config.language, () => label('other'))
    const [name, figures] = await Promise.all([shopName(env), shiftOverviewFigures(env, shift, otherLabel, config.summary, nowMs)])
    const topicKey = overviewTopicKey(config)
    await postTelegram(config, withLanguage(config.language, () => formatShiftOverview(name, shift, figures, config.categories, nowMs)), config.chatId, config.topics[topicKey], topicKey)
    await settle('sent', null, ', sent_at = @now')
    return 'sent'
  } catch (error) {
    const message = firstCharacters(String((error as Error)?.message || error), 300)
    console.error('[telegram] shift overview could not be sent', message)
    // No answer is not a refusal: the overview may already be in the chat, and a second one would repeat it.
    const mayHaveArrived = error instanceof TelegramError && error.code === 'telegram_no_answer'
    if (attempts < SHIFT_OVERVIEW_MAX_ATTEMPTS && !mayHaveArrived) {
      // Back to pending a minute on, and to the drain: the queue message
      // that brought it here is acknowledged either way.
      await settle('pending', message, ", due_at = @retryAt, dispatch = 'fallback'").catch(() => undefined)
      return 'retry'
    }
    await settle('failed', message).catch(() => undefined)
    return 'failed'
  }
}

/**
 * The fallback: send what has fallen due and the queue is not carrying. Run
 * by the request drain and the cron. Bounded, and a no-op without 0194.
 */
export async function drainDueTelegramShiftOverviews(env: Env, nowMs: number = Date.now(), options: { limit?: number; sweepStale?: boolean } = {}): Promise<number> {
  // No schema probe here: this runs on the every-5-minutes cron and a cold
  // isolate's SELECT ... FROM sqlite_master is a full scan of ~700 schema rows
  // (up to ~200k rows a day on an idle shop). The statements below name the
  // table themselves, so a deployment without 0194 fails with "no such
  // table", which is the same answer for free: nothing to send.
  // The shift report has its own table (0305): the cron, and only the cron, sends one due report per tick.
  // A report is ~35 D1 calls and an overview ~40, and a cron invocation has 50: ONE send per tick. A tick that took a report (sent, skipped or failed: it spent its calls)
  // returns here, and the overview, still pending and due, is the next tick's first send. (Draining both in one invocation claimed the overview and then ran out of
  // calls: it was left 'sending' and swept as abandoned, never sent.)
  let reported = 0
  if (options.sweepStale) {
    let taken: 'none' | ShiftReportDeliveryResult = 'none'
    try { taken = await drainOneDueShiftReport(env, nowMs) } catch (error) { console.error('[telegram] shift report drain failed', error) }
    if (taken !== 'none' && taken !== 'taken') return taken === 'sent' ? 1 : 0
  }
  const db = getDb(env)
  const now = new Date(nowMs).toISOString()
  const limit = options.limit ?? 3
  let due: Array<{ send_key: string }>
  try {
    // The cron only: the request drain stays a single indexed read.
    if (options.sweepStale) {
      await db.prepare(`UPDATE telegram_scheduled_sends SET status = 'failed', last_error = 'abandoned mid-send; not retried (at most once)'
        WHERE status = 'sending' AND claimed_at < @stale`).run({ stale: new Date(nowMs - SHIFT_OVERVIEW_STALE_CLAIM_MS).toISOString() })
    }
    due = await db.prepare(`SELECT send_key FROM telegram_scheduled_sends
      WHERE status = 'pending' AND due_at <= @now AND (dispatch = 'fallback' OR due_at <= @queueGrace)
      ORDER BY due_at LIMIT @limit`).all<{ send_key: string }>({ now, queueGrace: new Date(nowMs - SHIFT_OVERVIEW_QUEUE_GRACE_MS).toISOString(), limit })
  } catch (error) {
    if (/no such table/i.test(String((error as Error)?.message || error))) return reported
    throw error
  }
  let sent = reported
  for (const row of due) if ((await deliverTelegramShiftOverview(env, row.send_key, nowMs)) === 'sent') sent += 1
  return sent
}

// ---- the shift report as its own send (0305) -----------------------------
// WHY. On Free one invocation allows 50 D1 calls. The report's own reads
// (about 43) used to run in the SAME invocation as the till's close, whose own
// work is already near the cap, so the report was cut off and silently lost.
// Owner, 13 Nov 2026: the report may arrive a few seconds after the write, as a
// separate step -- same Shift topic, same text.
//
// HOW. The route writes ONE row (telegram_shift_report_sends, key = shift id +
// the revision the write produced + the action) and puts ONE message on
// BACKUP_QUEUE with no delay. The queue consumer (jobs.ts) is its own
// invocation: it claims the row (pending -> sending, the one conditional UPDATE
// that makes a duplicate delivery, a retried request and the cron fallback
// converge on a single send), builds the text from the clock reading and the
// actor names the route carried (payload_json) and sends it.
//
// NEVER on the request path: a drain there would spend another request's 50. A
// row the queue did not carry (no binding, or its send threw: dispatch =
// 'fallback') or did not deliver within SHIFT_REPORT_QUEUE_GRACE_MS is picked
// up by the every-5-minutes cron (drainDueTelegramShiftOverviews with
// sweepStale), ONE report per tick: the cron has its own 50.
//
// While 0305 has not been applied the INSERT fails with "no such table" and
// scheduleTelegramShiftReport answers 'unavailable': the route then sends the
// report the way it always did (waitUntil, same invocation). Either deploy
// order is safe.

export const SHIFT_REPORT_QUEUE_KIND = 'telegram-shift-report'
export type ShiftReportQueueMessage = { kind: typeof SHIFT_REPORT_QUEUE_KIND; key: string }
export function isShiftReportQueueMessage(body: unknown): body is ShiftReportQueueMessage {
  const value = body as { kind?: unknown; key?: unknown } | null
  return !!value && typeof value === 'object' && value.kind === SHIFT_REPORT_QUEUE_KIND && typeof value.key === 'string'
}
export type ShiftReportAction = 'open' | 'close' | 'cancel' | 'reopen' | 'amend'
/** One key per write that reports: the shift, the revision that write produced and what it was. */
export const shiftReportKey = (shiftId: number, revision: number, action: ShiftReportAction): string => `shift-report:${shiftId}:r${revision}:${action}`
/** A queued row the queue has not delivered this long after it was written is drained by the cron. */
const SHIFT_REPORT_QUEUE_GRACE_MS = 5 * 60_000
/** A claim this old never reported back: its Worker died mid-send. */
const SHIFT_REPORT_STALE_CLAIM_MS = 10 * 60_000
export type ShiftReportScheduleResult = 'queued' | 'fallback' | 'duplicate' | 'off' | 'unavailable'
/**
 * What rides with the row (REVIEW-w3-shift F3): the clock reading, the names, and the shift row AS THE WRITE READ IT BACK. The consumer runs seconds later (minutes on the
 * cron's fallback): a recount amended in between, or a time edit, must not change what a close message says it closed on.
 */
type ShiftReportPayload = { nowMs: number; options: ShiftReportOptions; shift?: ShiftReportSession }
const SHIFT_REPORT_SNAPSHOT_FIELDS = ['id', 'shift_code', 'scope_mode', 'user_id', 'user_name', 'branch_id', 'branch_name', 'business_date', 'opened_at',
  'opening_float_usd', 'opening_float_khr', 'additional_cash_usd', 'additional_cash_khr', 'closed_at', 'closing_counted_usd', 'closing_counted_khr',
  'cancelled_at', 'cancelled_by_user_name', 'cancel_reason'] as const
/** The shift row a report is built from, cut to the fields the message reads; undefined when the caller has no full row (the consumer then reads it). */
function shiftReportSnapshot(row: Partial<ShiftReportSession> | null | undefined): ShiftReportSession | undefined {
  if (!row || typeof row.opened_at !== 'string' || row.id == null) return undefined
  const snapshot: Record<string, unknown> = {}
  for (const field of SHIFT_REPORT_SNAPSHOT_FIELDS) snapshot[field] = (row as Record<string, unknown>)[field] ?? null
  return snapshot as unknown as ShiftReportSession
}

/**
 * Record the report and hand it to the queue. Never throws. 'unavailable' means NOTHING was recorded (no 0305, or the
 * insert failed): the caller sends inline. Every other answer means the report is owned by the queue or the cron.
 */
export async function scheduleTelegramShiftReport(
  env: Env, shiftId: number, revision: number, action: ShiftReportAction, nowMs: number = Date.now(), options: ShiftReportOptions = {},
  sharedConfig?: Promise<TelegramConfig>, shiftRow?: Partial<ShiftReportSession> | null,
): Promise<ShiftReportScheduleResult> {
  let recorded = false
  try {
    const config = await (sharedConfig ?? getTelegramConfig(env))
    if (!config.enabled || configurationProblem(config)) return 'off'
    const db = getDb(env)
    const key = shiftReportKey(shiftId, revision, action)
    const payload: ShiftReportPayload = { nowMs, options: { ...options, timeReview: undefined }, shift: shiftReportSnapshot(shiftRow) }
    const inserted = await db.prepare(`INSERT OR IGNORE INTO telegram_shift_report_sends (send_key, shift_id, payload_json, due_at, dispatch, created_at)
      VALUES (@key, @shiftId, @payload, @now, @dispatch, @now)`).run({
      key, shiftId, payload: JSON.stringify(payload), now: new Date(nowMs).toISOString(), dispatch: env.BACKUP_QUEUE ? 'queue' : 'fallback',
    })
    recorded = true
    if (!inserted.changes) return 'duplicate'
    if (env.BACKUP_QUEUE) {
      try {
        const message: ShiftReportQueueMessage = { kind: SHIFT_REPORT_QUEUE_KIND, key }
        await env.BACKUP_QUEUE.send(message)
        return 'queued'
      } catch (error) {
        console.error('[telegram] shift report queue send failed; the cron drain will send it', error)
        await db.prepare("UPDATE telegram_shift_report_sends SET dispatch = 'fallback' WHERE send_key = @key").run({ key })
      }
    }
    return 'fallback'
  } catch (error) {
    if (!recorded) {
      if (!/no such table/i.test(String((error as Error)?.message || error))) console.error('[telegram] shift report could not be scheduled; sending it inline', error)
      return 'unavailable'
    }
    // Recorded but the follow-up write failed: the row stays 'queue' and the cron picks it up after the grace.
    console.error('[telegram] shift report was recorded but its dispatch could not be settled', error)
    return 'queued'
  }
}

export type ShiftReportDeliveryResult = 'sent' | 'skipped' | 'taken' | 'failed'

/**
 * Send one recorded report, at most once. The queue consumer and the cron drain both come through the claim. The text is
 * built exactly as sendTelegramShiftReport builds it, from the clock reading and names the route recorded.
 */
export async function deliverTelegramShiftReport(env: Env, key: string, nowMs: number = Date.now()): Promise<ShiftReportDeliveryResult> {
  const db = getDb(env)
  const now = new Date(nowMs).toISOString()
  const claimed = await db.prepare(`UPDATE telegram_shift_report_sends SET status = 'sending', claimed_at = @now, attempts = attempts + 1
    WHERE send_key = @key AND status = 'pending' AND due_at <= @now${env.DATABASE_COPY_OPERATOR_TOKEN || env.DB_BACKEND ? " AND NOT EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance' AND CASE WHEN json_valid(value) THEN json_extract(value, '$.mode') END = 'database-move')" : ''} RETURNING shift_id, payload_json`).get<{ shift_id: number; payload_json: string }>({ key, now })
  if (!claimed) return 'taken'
  const settle = (status: string, error: string | null, extra = '') => db.prepare(
    `UPDATE telegram_shift_report_sends SET status = @status, last_error = @error${extra} WHERE send_key = @key AND status = 'sending'`,
  ).run({ key, status, error, now })
  try {
    const config = await getTelegramConfig(env)
    // Re-read at send time: a switch turned off since the write wins.
    if (!config.enabled || configurationProblem(config)) { await settle('skipped', null); return 'skipped' }
    let payload: ShiftReportPayload
    try { payload = JSON.parse(claimed.payload_json) as ShiftReportPayload } catch { payload = { nowMs, options: {} } }
    // The row the write read back, when it rode with the report (every write of this lane): not read again, and not the row as it is now.
    const snapshot = payload.shift && Number(payload.shift.id) === Number(claimed.shift_id) ? payload.shift : undefined
    const shift = snapshot ?? await db.prepare(`SELECT ${SHIFT_COLUMNS} FROM shift_sessions WHERE id = @id`).get<ShiftReportSession>({ id: claimed.shift_id })
    if (!shift) { await settle('skipped', null); return 'skipped' }
    // A close report prints the drawer the close was made on (shift_close_figures), not the drawer as it reads by the time the queue delivers.
    const text = await shiftReportFor(env, shift, Number.isFinite(Number(payload.nowMs)) ? Number(payload.nowMs) : nowMs, config.language, payload.options ?? {},
      snapshot != null && key.endsWith(':close'))
    await postTelegram(config, text, config.chatId, config.topics.telegram_topic_shift, 'telegram_topic_shift')
    await settle('sent', null, ', sent_at = @now')
    return 'sent'
  } catch (error) {
    // Not retried: a message part may already be in the chat and a second send would repeat it (at most once, as before 0305).
    const message = firstCharacters(String((error as Error)?.message || error), 300)
    console.error('[telegram] shift report could not be sent', message)
    await settle('failed', message).catch(() => undefined)
    return 'failed'
  }
}

/** The cron's share: ONE due report per tick (a report is ~40 calls, the cron invocation has its own 50). */
export async function drainDueTelegramShiftReports(env: Env, nowMs: number = Date.now()): Promise<number> {
  return (await drainOneDueShiftReport(env, nowMs)) === 'sent' ? 1 : 0
}
/** The report drain's one step: what became of the one due report ('none' when nothing was due, 'taken' when another invocation claimed it first). */
async function drainOneDueShiftReport(env: Env, nowMs: number): Promise<'none' | ShiftReportDeliveryResult> {
  const db = getDb(env)
  const now = new Date(nowMs).toISOString()
  let due: { send_key: string } | null | undefined
  try {
    await db.prepare(`UPDATE telegram_shift_report_sends SET status = 'failed', last_error = 'abandoned mid-send; not retried (at most once)'
      WHERE status = 'sending' AND claimed_at < @stale`).run({ stale: new Date(nowMs - SHIFT_REPORT_STALE_CLAIM_MS).toISOString() })
    due = await db.prepare(`SELECT send_key FROM telegram_shift_report_sends
      WHERE status = 'pending' AND due_at <= @now AND (dispatch = 'fallback' OR due_at <= @queueGrace)
      ORDER BY due_at LIMIT 1`).get<{ send_key: string }>({ now, queueGrace: new Date(nowMs - SHIFT_REPORT_QUEUE_GRACE_MS).toISOString() })
  } catch (error) {
    if (/no such table/i.test(String((error as Error)?.message || error))) return 'none'
    throw error
  }
  return due ? deliverTelegramShiftReport(env, due.send_key, nowMs) : 'none'
}

// ---- Command dispatch (S4-9) ----------------------------------------------
// Pure-ish and exported so scripts/test-telegram-bilingual-pure.cjs can drive
// every command, including the bad-argument and unknown-command paths, with a
// stubbed D1 and no bot token and no live chat.

/** Commands that accept an optional day argument. */
const DATED_COMMANDS = new Set(['/report', '/today', '/summary', '/sales', '/fees', '/shift', '/shifts'])

function unknownCommandReply(command: string): string {
  return [
    `🤔 ${bi(`I do not know the command ${command}.`, `មិនស្គាល់ពាក្យបញ្ជា ${command} ទេ។`)}`,
    '',
    telegramCommandReference(),
  ].join('\n')
}

/**
 * `categories` and `summary` are the owner's switches, threaded in from the
 * SAME `getTelegramConfig` read that supplies `language` just above it, so
 * `/report` and "Send today's summary" give the same answer for the same day.
 */
export async function telegramCommandReply(
  env: Env, text: string, nowMs: number = Date.now(), language: TelegramLanguage = 'both', categories?: TelegramCategories,
  summary: TelegramSummarySections = NO_SUMMARY_SECTIONS,
): Promise<string> {
  const parts = String(text || '').trim().split(/\s+/)
  // Group chats deliver "/report@shop_bot". Whose command it is was decided
  // by handleTelegramWebhook (addressedToThisBot); here the @name is dropped.
  const { command } = parseTelegramCommand(parts[0])
  const argument = parts.slice(1).join(' ')

  if (command === '/help' || command === '/start') return withLanguage(language, telegramCommandReference)
  if (command === '/inventory') return inventorySummaryReport(env, language)
  if (command === '/stock' || command === '/lowstock') return inventoryReport(env, language)
  if (!DATED_COMMANDS.has(command)) return withLanguage(language, () => unknownCommandReply(firstCharacters(command, 32)))

  const parsed = withLanguage(language, () => parseReportDate(argument, businessToday(nowMs)))
  if (!parsed.ok) return parsed.message
  if (command === '/sales') return salesReport(env, parsed.date, language)
  if (command === '/fees') return feesReport(env, parsed.date, language)
  // `/shifts` is accepted as well as `/shift`: the reply is a list, and a
  // manager who types the plural should get the report rather than the
  // unknown-command help.
  if (command === '/shift' || command === '/shifts') return shiftReport(env, parsed.date, nowMs, language)
  return dayReport(env, parsed.date, language, categories, summary, nowMs)
}


// ---- Forum topics from inside Telegram (owner, 27 Sep 2026) ----------------
// Settings → Telegram → Forum topics takes one topic id per message family,
// and finding an id meant a Share link and its last number -- so none was
// ever set and everything landed in General. `/settopic sales`, typed INSIDE
// the Sales topic, stores that topic's own message_thread_id instead, and
// `/settopic sales general` sends the family back to the group itself.
//
// WHO MAY RUN IT. Changing where the day's revenue is posted is a settings
// change, so a `/settopic` that SAVES needs all three:
//   1. an allow-listed chat (handleTelegramWebhook's boundary, unchanged);
//   2. THE alerts chat -- config.chatId, the first telegram_chat_id of THIS
//      deployment's settings -- because a thread id is only meaningful there,
//      and a second approved chat must not be able to point the shop's
//      reports at a topic of its own;
//   3. a Telegram admin of that group (getChatMember), or an admin posting
//      anonymously as the group.
// Anyone in the alerts chat may READ: `/topics`, and `/settopic` with no
// argument (this topic's id and the choices). Neither changes anything. Any
// other chat, approved or not, gets a refusal naming no topic. Nothing here
// knows a topic id in advance: every id is the one the admin is standing in.

/** Everything the webhook needs from outside this module. */
export type TelegramTopicSave = {
  keys: TelegramTopicFamily['key'][]
  /** The topic to send to, or null to send to the group (General). */
  threadId: number | null
  /** Who typed it, as the audit row names them: `telegram:@name`. */
  actor: string
  telegramUserId: string
  chatId: string
}
export type TelegramWaitUntil = (work: Promise<unknown>) => void
export type TelegramTopicWriter = (env: Env, save: TelegramTopicSave, waitUntil?: TelegramWaitUntil) => Promise<void>
export type TelegramWebhookDeps = { saveTopics?: TelegramTopicWriter; waitUntil?: TelegramWaitUntil }

const TOPIC_COMMANDS = new Set(['/settopic', '/topics'])
const TOPIC_ID_LABEL = () => bi('Topic ID', 'លេខសម្គាល់ប្រធានបទ')

/** `/topics`: every family and where it goes now. Pure. */
export function formatTopicsOverview(topics: Partial<Record<TelegramTopicKey, number | undefined>>): string {
  return [
    `📌 ${bi('Forum topics', 'ប្រធានបទក្នុងវេទិកា')}`,
    // An empty System alarms topic is the summary topic's (systemAlarmTarget), not the group.
    ...TELEGRAM_TOPIC_FAMILIES.map((entry) => row(topicFamilyName(entry), topics[entry.key] ?? (entry.family === 'system' ? topics.telegram_topic_reports : undefined) ?? topicGroupName())),
    '',
    `${bi('Change it inside the topic', 'ប្ដូរនៅក្នុងប្រធានបទនោះ')}: /settopic sales`,
    `${bi('Back to the group', 'ត្រឡប់ទៅក្រុមវិញ')}: /settopic sales general`,
  ].join('\n')
}

/** Every family as a line the reader can copy: `· /settopic sales: Sale invoices`. */
function topicChoiceLines(): string[] {
  return [
    ...TELEGRAM_TOPIC_FAMILIES.map((entry) => row(`/settopic ${entry.family}`, topicFamilyName(entry))),
    `${bi('In Khmer too', 'ជាភាសាខ្មែរក៏បាន')}: /settopic លក់`,
    `${bi('Back to the group', 'ត្រឡប់ទៅក្រុមវិញ')}: /settopic sales general`,
  ]
}

/** `/settopic` with no argument: this topic's id, and the choices. Pure. */
export function formatSetTopicUsage(threadId: number | undefined): string {
  return [
    threadId
      ? `🧵 ${TOPIC_ID_LABEL()}: ${threadId}`
      : `⚠️ ${bi('This is the group (General). Open a topic and type this there.', 'នេះជាក្រុម (General)។ សូមបើកប្រធានបទមួយ ហើយវាយនៅទីនោះ។')}`,
    '',
    ...topicChoiceLines(),
  ].join('\n')
}

/**
 * `/settopic` saved: says in plain words where each named family goes NOW --
 * this topic (with its id), or the group. Pure.
 */
export function formatTopicSaved(families: readonly TelegramTopicFamily[], threadId: number | null): string {
  return [
    threadId
      ? `✅ ${bi('This topic will now receive', 'ប្រធានបទនេះនឹងទទួល')}:`
      : `✅ ${bi('These now go to the group', 'ទាំងនេះនឹងផ្ញើទៅក្រុមវិញ')}:`,
    ...families.map((entry) => `${ROW_BULLET}${topicFamilyName(entry)}`),
    threadId ? row(TOPIC_ID_LABEL(), threadId) : row(bi('Sent to', 'ផ្ញើទៅ'), topicGroupName()),
  ].join('\n')
}

/** A word `/settopic` does not know. Pure. */
export function formatUnknownTopicFamily(word: string): string {
  const shown = firstCharacters(word, 24)
  return [
    `🤔 ${bi(`I do not know the type "${shown}".`, `មិនស្គាល់ប្រភេទ "${shown}" ទេ។`)}`,
    '',
    ...topicChoiceLines(),
  ].join('\n')
}

/** `/settopic sales` typed in General: which topic would it even be? Pure. */
export function formatTopicNeedsTopic(families: readonly TelegramTopicFamily[]): string {
  const family = families[0]?.family || 'sales'
  return [
    `⚠️ ${bi(
      `This is the group (General). Open the topic you want, then type /settopic ${family} there.`,
      `នេះជាក្រុម (General)។ សូមបើកប្រធានបទដែលចង់បាន រួចវាយ /settopic ${family} នៅទីនោះ។`,
    )}`,
    `${bi('To send it to the group instead', 'ដើម្បីផ្ញើទៅក្រុមវិញ')}: /settopic ${family} general`,
  ].join('\n')
}

const topicWrongChatReply = () => `🔒 ${bi('Topics can only be set in the shop\'s alerts group.', 'អាចកំណត់ប្រធានបទបានតែក្នុងក្រុមជូនដំណឹងរបស់ហាងប៉ុណ្ណោះ។')}`
const topicNotAdminReply = () => `🔒 ${bi('Only a group admin can change where reports go.', 'មានតែអ្នកគ្រប់គ្រងក្រុមទេ ដែលអាចប្ដូរកន្លែងផ្ញើរបាយការណ៍។')}`
const topicAdminUnknownReply = () => `⚠️ ${bi('Could not check your admin rights. Try again.', 'មិនអាចពិនិត្យសិទ្ធិអ្នកគ្រប់គ្រងបានទេ។ សូមព្យាយាមម្តងទៀត។')}`
const topicSaveFailedReply = () => `⚠️ ${bi('Could not save. Try again, or set it in Settings → Telegram.', 'មិនអាចរក្សាទុកបានទេ។ សូមព្យាយាមម្តងទៀត ឬកំណត់នៅ Settings → Telegram។')}`

/**
 * Is the sender an admin of this group? `null` when Telegram could not say --
 * the reply then asks to try again rather than claiming the sender is not one.
 */
async function isGroupAdmin(config: TelegramConfig, chatId: string, message: TelegramMessage): Promise<boolean | null> {
  // "Remain anonymous" admins post as the group itself; only an admin can.
  if (message.sender_chat?.id != null && String(message.sender_chat.id) === chatId) return true
  const userId = message.from?.id
  if (userId == null || userId === '') return false
  try {
    const response = await fetch(`https://api.telegram.org/bot${config.token}/getChatMember`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, user_id: userId }),
      signal: AbortSignal.timeout(TELEGRAM_LOOKUP_WAIT_MS),
    })
    if (!response.ok) return null
    const result = await response.json<{ ok?: boolean; result?: { status?: string } }>().catch(() => null)
    if (!result?.ok) return null
    return result.result?.status === 'creator' || result.result?.status === 'administrator'
  } catch {
    return null
  }
}

function telegramActor(message: TelegramMessage, chatId: string): { actor: string; userId: string } {
  if (message.sender_chat?.id != null && String(message.sender_chat.id) === chatId) return { actor: 'telegram:anonymous group admin', userId: '' }
  const userId = String(message.from?.id ?? '')
  const username = cleanLine(message.from?.username || '', 40)
  const name = cleanLine([message.from?.first_name, message.from?.last_name].filter(Boolean).join(' '), 60)
  return { actor: `telegram:${username ? `@${username}` : name || userId || 'unknown'}`, userId }
}

async function topicCommandReply(env: Env, config: TelegramConfig, message: TelegramMessage, text: string, deps: TelegramWebhookDeps): Promise<string> {
  const parts = text.trim().split(/\s+/)
  const { command } = parseTelegramCommand(parts[0])
  const argument = parts.slice(1).join(' ')
  const language = config.language
  const chatId = String(message.chat?.id ?? '')
  // Both topic commands answer ONLY in this deployment's own alerts chat
  // (config.chatId, read from this Worker's own D1): a second approved chat
  // neither sees nor changes where this shop's messages go.
  if (chatId !== config.chatId) return withLanguage(language, topicWrongChatReply)
  if (command === '/topics') return withLanguage(language, () => formatTopicsOverview(config.topics))

  // A topic's id only exists inside a forum topic -- see TelegramMessage.
  const threadId = message.is_topic_message ? Number(message.message_thread_id) || undefined : undefined
  const { families, unknown, reset } = resolveTopicFamilies(argument)
  if (unknown.length) return withLanguage(language, () => formatUnknownTopicFamily(unknown[0]))
  if (!families.length) return withLanguage(language, () => formatSetTopicUsage(threadId))
  // Sending a family back to the group needs no topic; pointing it at one does.
  if (!reset && !threadId) return withLanguage(language, () => formatTopicNeedsTopic(families))
  const target = reset ? null : threadId as number

  const admin = await isGroupAdmin(config, chatId, message)
  if (admin === null) return withLanguage(language, topicAdminUnknownReply)
  if (!admin) return withLanguage(language, topicNotAdminReply)
  if (!deps.saveTopics) return withLanguage(language, topicSaveFailedReply)
  const { actor, userId } = telegramActor(message, chatId)
  try {
    await deps.saveTopics(env, { keys: families.map((entry) => entry.key), threadId: target, actor, telegramUserId: userId, chatId }, deps.waitUntil)
  } catch (error) {
    console.warn(`Telegram /settopic could not save: ${error instanceof Error ? error.message : String(error)}`)
    return withLanguage(language, topicSaveFailedReply)
  }
  return withLanguage(language, () => formatTopicSaved(families, target))
}

async function webhookSecretFromToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}
export async function isTelegramWebhookRequest(env: Env, suppliedSecret: string | undefined): Promise<boolean> {
  const token = String(env.TELEGRAM_BOT_TOKEN || '').trim()
  const expected = token ? await webhookSecretFromToken(token) : ''
  if (!expected || !suppliedSecret || expected.length !== suppliedSecret.length) return false
  let different = 0; for (let index = 0; index < expected.length; index += 1) different |= expected.charCodeAt(index) ^ suppliedSecret.charCodeAt(index)
  return different === 0
}
/**
 * `/Report@Shop_Bot` -> `{ command: '/report', addressee: 'shop_bot' }`. A
 * group's command menu adds the bot's @name; a typed command may leave it off
 * (addressee '').
 */
export function parseTelegramCommand(word: string): { command: string; addressee: string } {
  const lower = String(word || '').toLowerCase()
  const at = lower.indexOf('@')
  return at < 0 ? { command: lower, addressee: '' } : { command: lower.slice(0, at), addressee: lower.slice(at + 1) }
}

// This bot's own @name, per token, once per isolate: it never changes while a
// token is in use, and getMe is the only place Telegram states it.
const ownBotNames = new Map<string, string>()
async function ownBotUsername(token: string): Promise<string | null> {
  const known = ownBotNames.get(token)
  if (known) return known
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/getMe`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      signal: AbortSignal.timeout(TELEGRAM_LOOKUP_WAIT_MS),
    })
    if (!response.ok) return null
    const result = await response.json<{ ok?: boolean; result?: { username?: string } }>().catch(() => null)
    const name = String(result?.result?.username || '').toLowerCase()
    if (!result?.ok || !name) return null
    ownBotNames.set(token, name)
    return name
  } catch {
    return null
  }
}

/** The one command that WRITES. The rest only read. */
const WRITE_COMMANDS = new Set(['/settopic'])

/**
 * Is a command that names a bot (`/settopic@name`) addressed to THIS one? With
 * privacy mode off every bot in the group receives `/settopic@other_bot`, and
 * the name is what says whose it is (R-telegram E4, 27 Sep 2026: it used to be
 * stripped whatever bot it named, so this bot ran another bot's /settopic).
 * When getMe cannot tell us our own name, a read runs as it always did -- the
 * chat is still allow-listed -- but a write does not run on a guess.
 */
async function addressedToThisBot(token: string, command: string, addressee: string): Promise<boolean> {
  if (!addressee) return true
  const own = await ownBotUsername(token)
  return own ? addressee === own : !WRITE_COMMANDS.has(command)
}

export async function handleTelegramWebhook(env: Env, update: TelegramUpdate, deps: TelegramWebhookDeps = {}): Promise<void> {
  const message = update?.message; const text = String(message?.text || '').trim(); const chatId = String(message?.chat?.id || '')
  if (!text.startsWith('/') || !chatId) return
  const config = await getTelegramConfig(env)
  // No token means there is no way to reply at all, so say nothing.
  if (commandProblem(config)) return
  const { command, addressee } = parseTelegramCommand(text.split(/\s+/)[0])
  // Another bot's command is not ours to answer -- not even with a refusal.
  if (!(await addressedToThisBot(config.token, command, addressee))) return
  // A typed command replies IN THE TOPIC IT WAS ASKED FROM -- the reader is
  // already looking at that thread -- rather than the configured push topic,
  // which is for alerts nobody asked for. General chat carries no thread id,
  // so this is undefined there, same as before topics existed.
  const threadId = Number(message?.message_thread_id) || undefined
  // THE ACCESS BOUNDARY (S4-9). A Telegram group carries no Business OS
  // session, so the only thing that can be checked is which chat is asking.
  // Any chat that is not on the owner's allow-list gets a refusal carrying
  // nothing but its own chat id -- never a figure, a receipt or a product.
  if (!config.chatIds.includes(chatId)) {
    await postTelegram(config, withLanguage(config.language, () => telegramUnauthorizedReply(chatId)), chatId, threadId)
    return
  }
  if (TOPIC_COMMANDS.has(command)) {
    await postTelegram(config, await topicCommandReply(env, config, message as TelegramMessage, text, deps), chatId, threadId)
    return
  }
  await postTelegram(config, await telegramCommandReply(env, text, Date.now(), config.language, config.categories, config.summary), chatId, threadId)
}
export async function configureTelegramWebhook(env: Env): Promise<void> {
  const config = await getTelegramConfig(env); const problem = commandProblem(config)
  if (problem) throw problem
  const webhookUrl = commandWebhookUrl(env)
  if (!/^https:\/\//i.test(webhookUrl)) throw new TelegramError('telegram_admin_url_invalid', 'A public HTTPS Business OS admin URL is required for Telegram commands.')
  const response = await fetch(`https://api.telegram.org/bot${config.token}/setWebhook`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: webhookUrl, secret_token: await webhookSecretFromToken(config.token), allowed_updates: ['message'], drop_pending_updates: false }),
    signal: AbortSignal.timeout(TELEGRAM_WAIT_MS),
  }).catch((error) => {
    throw isSilence(error) ? new TelegramError('telegram_no_answer', 'Telegram did not answer. Try again.') : error
  })
  if (!response.ok) throw new TelegramError('telegram_webhook_failed', `Telegram could not connect the command webhook (${response.status}).`)
  const result = await response.json<{ ok?: boolean; description?: string }>().catch(() => ({} as { ok?: boolean; description?: string }))
  if (!result.ok) throw new TelegramError('telegram_webhook_failed', result.description || 'Telegram could not connect the command webhook.')
}
export function telegramMoney(usd: unknown, khr: unknown): string { return money(usd, khr) }

// ---- Event message builders -------------------------------------------------
// The sale alert is a RECEIPT SUMMARY, not a log line -- the user's spec:
//   Status / Date / INV / Cashier / Customer / Tel / one line per item as
//   "name qty × price (−discount) = total" / Delivery service / Total /
//   Discount / Net Total / Paid / Delivery driver.
// Pure and exported so scripts/test-telegram-messages-pure.cjs pins the exact
// shape; routes/sales.ts only assembles the input from values it already holds.
// promotionLabel: the promotion's title as captured on the sale line
// (product_discount_label), printed inside the cut's parentheses so the
// line names the offer as well as the amount: "(−$0.20 Summer sale)".
export type TelegramSaleItem = { name: string; quantity: number; unitPriceUsd: number; basePriceUsd?: number | null; lineTotalUsd: number; promotionLabel?: string | null }
export type TelegramSaleSummary = {
  status: string; createdAt?: string | null; receiptNumber: string; cashier?: string | null
  customer?: string | null; phone?: string | null; branch?: string | null
  items: TelegramSaleItem[]; exchangeRate: number
  isDelivery?: boolean; deliveryFeeUsd?: number; deliveryPaidBy?: string | null
  driver?: { name?: string | null; phone?: string | null } | null
  subtotalUsd: number; discountUsd: number; taxUsd?: number; totalUsd: number; totalKhr?: number
  paidUsd?: number; paidKhr?: number; changeUsd?: number; changeKhr?: number; paymentMethod?: string | null
  changeIsActualDual?: boolean
}
export type TelegramStockChange = {
  product: string; type: 'add' | 'remove'; quantity: number; branch?: string | null; reason?: string | null
  /** Received date is the display concept; `lot` remains a wire-compatible
   * legacy alias for callers that still carry the stored lot code. */
  receivedDate?: string | null; lot?: string | null
  branchOnHand?: number | null; totalOnHand?: number | null; by?: string | null
}
const TELEGRAM_MAX_ITEM_LINES = 20

/**
 * Join an event message's row GROUPS, each under its own titled section.
 *
 * Owner, Sep 22 2026, over a sale alert: "for sales we can do like this. so it
 * is easier to read." Their reference layout separates when/what-it-is, who
 * rang it up, who it was for, the items, and the money -- distinct blocks a
 * reader can jump between instead of one column of fifteen rows. Owner, 25
 * Sep 2026: "the sale invoice must also use ====Section/ខ្មែរ==== headers
 * instead of the plain ────── lines" -- the same section glyph the reports
 * use (REPORT_SECTION_EDGE), not a second divider style for event messages.
 *
 * A group whose rows are ALL empty (no customer at all, a sale with no
 * delivery) takes its header with it, so an anonymous walk-in never ships a
 * titled section with nothing under it. Blanks are dropped HERE rather than
 * by sendTelegramEvent's `.filter(Boolean)` because only this function can
 * tell an empty group from an empty row.
 *
 * The header text is NOT rendered here: `sale.receiptNumber`'s builder is
 * called by the ROUTE, before sendTelegramEvent has read config.language and
 * called withLanguage -- exactly the ordering bug a nearby comment already
 * warns about ("the route calls it BEFORE sendTelegramEvent sets the shop's
 * language"). Rendering `sectionHeader()` here would bake in whatever
 * language happened to be left in telegramLang's module state, the SAME
 * global-state leak, just for section titles instead of a stray line -- an
 * en-only or km-only shop would still get a bilingual `====Details/
 * ព័ត៌មាន====` row sitting above correctly single-language rows. A marker
 * line instead defers the actual header text to sendTelegramEvent's mapping
 * step, which runs INSIDE withLanguage.
 */
/** Exported for scripts/test-telegram-messages-pure.cjs, which asserts on the
 *  raw builder output directly (before sendTelegramEvent resolves it). */
export const EVENT_SECTION_MARKER = '\u0001SECTION:'
function eventGroups(groups: Array<{ key: TelegramLabelKey; rows: string[] }>): string[] {
  return groups
    .map((group) => ({ key: group.key, rows: group.rows.filter(Boolean) }))
    .filter((group) => group.rows.length)
    .flatMap((group) => [`${EVENT_SECTION_MARKER}${group.key}`, ...group.rows])
}

/**
 * An event message's TITLE line: its heading and the one record it is about,
 * `🛍️ Sale Invoice: 20260923-153527` (owner's Sep 23 2026 sample). The
 * heading words are localized like any heading (localizeTelegramLine), the
 * number is a value and never is. With no number it is the bare heading --
 * never a heading that ends on a colon.
 */
function eventTitle(words: string, record: unknown): string {
  const value = cleanLine(record, 40)
  return value ? `${words}: ${value}` : words
}

// dd/mm/yyyy HH:mm in the business day's zone (UTC+7) -- the app-wide display
// convention (day-first since Sep 4 2026). D1's CURRENT_TIMESTAMP is
// 'YYYY-MM-DD HH:MM:SS' UTC without a zone marker; client-sent created_at is
// ISO with one. Missing/invalid -> now.
export function formatBusinessDateTime(value?: string | null, nowMs = Date.now()): string {
  const raw = String(value || '').trim()
  const parsed = raw ? Date.parse(/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`) : Number.NaN
  const local = new Date((Number.isFinite(parsed) ? parsed : nowMs) + BUSINESS_UTC_OFFSET_MINUTES * 60_000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(local.getUTCDate())}/${pad(local.getUTCMonth() + 1)}/${local.getUTCFullYear()} ${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}`
}

/**
 * Convert the stored lot identifier used by older event callers into the
 * operator-facing received date. Date-derived lot codes are MMDDYYYY in the
 * database and must be read day-first on screen. A custom legacy code is
 * preserved as a value rather than dropped; it is still better to show the
 * recorded identity than to silently claim that no date exists.
 */
function receivedDateText(receivedDate?: string | null, lotCode?: string | null): string {
  const raw = String(receivedDate || lotCode || '').trim()
  if (!raw) return ''
  const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/)
  if (iso) return `${String(Number(iso[3])).padStart(2, '0')}/${String(Number(iso[2])).padStart(2, '0')}/${iso[1]}`
  const slash = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/)
  if (slash) {
    const year = Number(slash[3]) < 100 ? Number(slash[3]) + 2000 : Number(slash[3])
    return `${String(Number(slash[1])).padStart(2, '0')}/${String(Number(slash[2])).padStart(2, '0')}/${year}`
  }
  if (/^\d{8}$/.test(raw)) {
    const month = Number(raw.slice(0, 2)); const day = Number(raw.slice(2, 4)); const year = Number(raw.slice(4))
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
    if (month >= 1 && month <= 12 && day >= 1 && day <= lastDay && year >= 1970 && year <= 2999) {
      return `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year}`
    }
  }
  return raw
}

export function formatSaleTelegramLines(sale: TelegramSaleSummary): string[] {
  // P10 (owner, photo of a printed receipt): "i want a numbered list for
  // each products as well just before each products." The Telegram sale
  // alert is the same receipt summary in text form (see the comment above
  // this function), so each line gets the same "1. name ..." numbering the
  // printed receipt now carries instead of a bare bullet -- the +N more
  // line below still counts against sale.items.length, not this slice, so
  // the numbering does not relabel the items it hides. An item too wide for
  // a phone continues on indented lines (telegramRowLines).
  const items = sale.items.slice(0, TELEGRAM_MAX_ITEM_LINES).flatMap((item, index) => {
    const quantity = Number(item.quantity) || 0
    const base = Number(item.basePriceUsd)
    const netUnitPrice = round2(Number(item.unitPriceUsd) || 0)
    const netLineTotal = round2(Number(item.lineTotalUsd) || 0)
    const grossUnitPrice = round2(base)
    const lineDiscount = Number.isFinite(base) && grossUnitPrice > netUnitPrice
      ? round2(Math.max(0, round2(grossUnitPrice * quantity) - netLineTotal))
      : 0
    const displayedUnitPrice = lineDiscount > 0 ? grossUnitPrice : netUnitPrice
    const promotionLabel = lineDiscount > 0 ? cleanLine(item.promotionLabel, 40) : ''
    return telegramRowLines(`${index + 1}. ${cleanLine(item.name, 100)}`, [
      `${quantity} × ${usd(displayedUnitPrice)}`,
      lineDiscount ? `(−${usd(lineDiscount)}${promotionLabel ? ` ${promotionLabel}` : ''})` : '',
      `= ${usd(netLineTotal)}`,
    ])
  })
  const deliveryFee = Number(sale.deliveryFeeUsd) || 0
  // Who paid it comes from the ONE rule that produced total_usd
  // (lib/saleTotals.ts). This used to test the payer against the string
  // 'shop'; the stored column, the POS constant and salesAnalytics all say
  // 'store', so every shop-absorbed delivery was billed into the Total line
  // below while Net Total excluded it, and the "(shop paid)" tag never
  // printed on the one message that was supposed to say it.
  const customerDelivery = customerBilledDeliveryFeeUsd(Boolean(sale.isDelivery), deliveryFee, sale.deliveryPaidBy)
  const shopAbsorbedDelivery = Boolean(sale.isDelivery) && deliveryFee > 0 && customerDelivery === 0
  const paid = (Number(sale.paidUsd) || 0) + (Number(sale.paidKhr) || 0)
  const change = (Number(sale.changeUsd) || 0) + (Number(sale.changeKhr) || 0)
  // Defaulted, because the Status row is unconditional since Sep 22 2026 and a
  // caller that omits the status must not produce `Status:` with nothing after
  // it. `completed` is the same reading the app's own normalizer gives a
  // missing sale_status, and the title already says this is a sale invoice.
  const status = String(sale.status || 'completed').replace(/_/g, ' ')
  // The pre-discount, pre-tax figure the customer was quoted. When there is
  // neither a discount nor a tax it IS the Net Total, and printing the same
  // dollars twice under two labels is precisely what the owner asked us to
  // stop doing -- so on the ordinary sale it does not print at all.
  const grossTotalUsd = round2((Number(sale.subtotalUsd) || 0) + customerDelivery)
  const totalRepeatsNet = grossTotalUsd === round2(Number(sale.totalUsd) || 0)
  // THE TITLE NAMES THE RECEIPT (owner's Sep 23 2026 sample: "🛍️ Sale Invoice
  // / វិក្កយបត្រការលក់: 20260923-153527"). The number used to sit on an INV row
  // under the status and date; it is the invoice the whole message is about,
  // so it heads the message. sendTelegramEvent gives a sales event no heading
  // of its own: this first line is the heading.
  return [eventTitle('🛍️ Sale invoice', sale.receiptNumber), ...eventGroups([
    // WHAT HAPPENED, WHO RANG IT UP. Status leads, and it prints on EVERY
    // sale now (owner's Sep 22 2026 reference layout opens on it). It used to
    // be dropped on a completed sale as "the norm the heading already
    // announces" -- but the reader scanning a phone at the till wants the
    // same row in the same place on every message far more than they want
    // one line saved, and a status that appears only when something is
    // unusual is a row whose ABSENCE has to be interpreted. The value's
    // wording comes from telegramLang's status table, so it says "Not Paid /
    // ប្រាក់ជំពាក់". Status and Date only since Sep 23 2026: the INV row moved
    // into the title. Cashier and Branch join this same section (owner, 25
    // Sep 2026: "====Details/ព័ត៌មាន==== for status, date and cashier").
    {
      key: 'details',
      rows: [
        `Status: ${status}`,
        `Date: ${formatBusinessDateTime(sale.createdAt)}`,
        `Cashier: ${sale.cashier || 'Unknown'}`,
        sale.branch ? `Branch: ${sale.branch}` : '',
      ],
    },
    // WHO IT WAS FOR. The driver belongs with the customer, not alone at the
    // foot of the message: on a delivery the three of them are one fact --
    // who bought it, how to reach them, who is taking it to them.
    {
      key: 'customer',
      rows: [
        sale.customer ? `Customer: ${sale.customer}` : '',
        sale.phone ? `Tel: ${sale.phone}` : '',
        sale.driver?.name ? `Delivery driver: ${sale.driver.name}${sale.driver.phone ? ` · ${sale.driver.phone}` : ''}` : '',
      ],
    },
    // WHAT WAS BOUGHT.
    {
      key: 'items',
      rows: [
        ...items,
        sale.items.length > TELEGRAM_MAX_ITEM_LINES ? `+ ${sale.items.length - TELEGRAM_MAX_ITEM_LINES} more item(s)` : '',
      ],
    },
    // WHAT IT CAME TO.
    {
      key: 'payment',
      rows: [
        sale.isDelivery ? `Delivery service: ${usd(deliveryFee)}${shopAbsorbedDelivery ? ' (shop paid)' : ''}` : '',
        totalRepeatsNet ? '' : `Total: ${usd(grossTotalUsd)}`,
        sale.discountUsd ? `Discount: −${usd(sale.discountUsd)}` : '',
        sale.taxUsd ? `Tax: ${usd(sale.taxUsd)}` : '',
        // totalKhr is the converted equivalent of totalUsd, while paidUsd and
        // paidKhr are native tender amounts. Change from saleTotals is likewise
        // an equivalent pair unless a caller can explicitly establish that both
        // currencies were physically returned.
        //
        // THE MONEY LINE IS LABELLED WITH THE SALE'S STATUS (owner, Sep 23 2026:
        // "a paid sale would usually already use a completed status"). So it
        // reads `Completed / បានបញ្ចប់: $8.00 · 32,800៛` on a settled sale and
        // `Not Paid / ប្រាក់ជំពាក់: $8.00 · 32,800៛` on an unsettled one -- one
        // figure, stated once, under the name of the state the sale is in. The
        // words come from the status table in telegramLang.ts, the same table
        // that renders the `Status:` row at the top of this message, so renaming
        // a status renames this line with it and the two can never disagree.
        // The currency pair uses `·`, the SAME separator the shift report's own
        // money() calls default to (owner, 25 Sep 2026: "no spaced slashes ...
        // for the currency pair use `$8.00 · 32,800៛`, matching the shift
        // report's `$19.25 · 93,500៛`") -- a bare default call, not a literal
        // repeated at this site.
        //
        // It replaced a neutral `Net Total`, which told the reader nothing the
        // heading had not already said, and which the unsettled sale had to be
        // special-cased away from to get its own word.
        `${saleStatusMoneyLabel(status)}: ${money(sale.totalUsd, sale.totalKhr)}`,
        // No recorded tender means no Paid line: the status above carries the
        // "not paid" fact already, so a line saying it again is one more line
        // for nothing.
        paid > 0 ? `Paid: ${money(sale.paidUsd, sale.paidKhr, ' + ')}${sale.paymentMethod ? ` (${sale.paymentMethod})` : ''}` : '',
        change > 0 ? `Change: ${money(sale.changeUsd, sale.changeKhr, sale.changeIsActualDual ? ' + ' : undefined)}` : '',
      ],
    },
  ])]
}

/**
 * The receipt-status change -- `PATCH /api/sales/:id/status`'s alert.
 *
 * Laid out as the owner's Sep 23 2026 sample, updated 25 Sep 2026 to titled
 * sections instead of a plain rule between the two groups:
 *
 *   🧾 Invoice/វិក្កយបត្រ: 20260922-110132
 *   ====Details/ព័ត៌មាន====
 *   · Status updated/ស្ថានភាពផ្លាស់ប្ដូរ: Not Paid/ប្រាក់ជំពាក់ → Completed/បានបញ្ចប់
 *   ====Customer/អតិថិជន====
 *   · Customer/អតិថិជន: bong meta
 *   · By/ដោយ: admin
 *
 * The title names the invoice, like the sale alert's (it replaced the
 * "Receipt status updated" heading and the Receipt row under it), and the
 * change is the one row under Details. The rows the sample does not show --
 * Reason, Stock skipped, Lost fee -- keep their order, after Customer and
 * before By, all under the Customer section.
 *
 * It lived INLINE in routes/sales.ts until Sep 22 2026, and that is exactly
 * why the owner found `Status: awaiting payment → completed` on their phone
 * months after the app stopped using those words anywhere else: a route
 * composing message text is a place the message rules do not reach. It is a
 * builder like every other event message now, beside the sale summary whose
 * Status line it has to agree with, and it emits the SAME raw status strings
 * that summary does so both are translated by the one status table in
 * telegramLang.ts.
 *
 * `reason` arrives already resolved to display text (routes/sales.ts owns the
 * cancellation-reason vocabulary), and `by` is last, the idiom every other
 * builder that names an actor already follows.
 */
export type TelegramStatusChange = {
  // `receipt` and `customer` are read straight off the D1 row, which the
  // status handler holds as a `Record<string, unknown>`, so they arrive
  // untyped and are cleaned here rather than cast at the call site.
  receipt: unknown
  fromStatus: string
  toStatus: string
  customer?: unknown
  reason?: string | null
  /** > 0 when the transition deliberately moved no stock (S4-2). */
  skippedUnits?: number
  lostFeeUsd?: number
  lostFeeKhr?: number
  by?: string | null
}
export function formatSaleStatusTelegramLines(change: TelegramStatusChange): string[] {
  const readable = (value: unknown) => String(value ?? '').replace(/_/g, ' ')
  const skipped = Math.round(Number(change.skippedUnits) || 0)
  const lostFeeUsd = Number(change.lostFeeUsd) || 0
  const lostFeeKhr = Number(change.lostFeeKhr) || 0
  const customer = cleanLine(change.customer, 120)
  return [eventTitle('🧾 Invoice', change.receipt), ...eventGroups([
    // The raw English MUST equal LABELS.statusUpdated.en exactly (telegramLang.ts):
    // localizeTelegramLine finds this label by that string before the first ': '.
    // Both sides of the arrow are the SAME status vocabulary readable() feeds
    // into the phrase table below (VALUE_PHRASES/SALE_STATUS_PHRASES), so a
    // real sale status translates on both sides identically -- never only the
    // "from" side -- because it is one regex pass over the whole line, not a
    // per-argument lookup.
    { key: 'details', rows: [`Status updated: ${readable(change.fromStatus)} → ${readable(change.toStatus)}`] },
    {
      key: 'customer',
      rows: [
        customer ? `Customer: ${customer}` : '',
        change.reason ? `Reason: ${change.reason}` : '',
        // S4-2: say it out loud on the shop's channel too -- a status change
        // that moved no stock must not look like a normal one.
        //
        // A PLAIN ENGLISH LINE, like every other row here. It was briefly
        // composed with bi() instead, and that is a bug this builder cannot
        // survive: the route calls it BEFORE sendTelegramEvent sets the shop's
        // language, so bi() read whatever mode was left in the module -- always
        // the `both` default -- and the note shipped bilingual to an en-only and
        // a km-only shop alike. Emitted as `Stock skipped: 3 unit(s)`, it goes
        // through localizeTelegramLine with the rest of the message: the label
        // pair comes from the table (en/km.json sale_stock_skipped) and the
        // counter from the same `unit(s)` phrase the stock reports use.
        skipped > 0 ? `Stock skipped: ${skipped} unit(s)` : '',
        lostFeeUsd || lostFeeKhr ? `Lost fee: ${money(lostFeeUsd, lostFeeKhr)}` : '',
        change.by ? `By: ${change.by}` : '',
      ],
    },
  ])]
}

// Stock alerts carry the RESULTING on-hand figures (this branch, all
// branches), not only the delta -- "for stock change, should also show total".
export function formatStockChangeTelegramLines(change: TelegramStockChange): string[] {
  const quantity = Math.abs(Number(change.quantity) || 0)
  const received = receivedDateText(change.receivedDate, change.lot)
  const onHand: string[] = []
  if (change.branchOnHand != null) onHand.push(`${change.branch || 'Branch'} ${Number(change.branchOnHand) || 0}`)
  if (change.totalOnHand != null) onHand.push(`all branches ${Number(change.totalOnHand) || 0}`)
  return [
    `Product: ${change.product}`,
    `Stock change: ${change.type === 'add' ? '+' : '−'}${quantity}`,
    // A branch-less movement drops the line instead of printing the word
    // "Unassigned" -- the same zero-value rule the reports follow, and the
    // On hand line below already names whichever branches it can.
    change.branch ? `Branch: ${change.branch}` : '',
    change.reason ? `Reason: ${change.reason}` : '',
    received ? `Received date: ${received}` : '',
    onHand.length ? `On hand: ${onHand.join(' · ')}` : '',
    change.by ? `By: ${change.by}` : '',
  ]
}

// Transfers and returns are stock changes too ("for stock change, should
// also show total stock"), so their alerts carry the resulting on-hand of
// every touched product, read back after the write by the route. One
// builder serves the single, bulk and inventory-page transfer routes; one
// serves customer and supplier returns. Both are pure and pinned by
// scripts/test-telegram-messages-pure.cjs. The event heading is chosen by
// the route (TelegramEvent.heading) because a return is not a sale and a
// transfer is not a plain stock-out, while the enable switch stays the
// user's existing five categories.
export type TelegramTransferLine = {
  product: string; quantity: number; receivedDate?: string | null; lot?: string | null; mergedInto?: string | null
  fromOnHand?: number | null; toOnHand?: number | null; totalOnHand?: number | null
}
export type TelegramTransferSummary = {
  createdAt?: string | null; fromBranch?: string | null; toBranch?: string | null
  items: TelegramTransferLine[]; note?: string | null; by?: string | null
}
export type TelegramReturnLine = {
  product: string; quantity: number; refundUsd?: number | null; receivedDate?: string | null; lot?: string | null
  stockAction?: string | null; branchOnHand?: number | null; totalOnHand?: number | null
}
/** One method of a refund. `credit` paid for the goods of an exchange: it is no money given back. */
export type TelegramRefundPart = { method: string; amount_usd: number; amount_khr: number; credit?: 1 }
export type TelegramReturnSummary = {
  kind: 'customer' | 'supplier'; createdAt?: string | null; returnNumber: string
  receiptNumber?: string | null; party?: string | null; branch?: string | null
  reason?: string | null; returnType?: string | null; settlement?: string | null
  items: TelegramReturnLine[]; refundUsd?: number | null; refundKhr?: number | null
  /** Part of a customer return that lowered a Not Paid sale's debt; refundUsd/refundKhr are then the cash part. */
  debtLoweredUsd?: number | null
  /** How it was paid back, as the return stores it (returns.refund_payments); left out when the return names no methods. */
  refundParts?: readonly TelegramRefundPart[] | null
  compensationUsd?: number | null; compensationKhr?: number | null; lossUsd?: number | null; lossKhr?: number | null
  replacements?: Array<{ product: string; quantity: number }>; by?: string | null
}

// The resulting on-hand of one bullet, `· Warehouse 90 · Shop 25 · all
// branches 115`. This is a mid-row CONTINUATION piece, not a label: value row
// -- telegramRowLines joins every part with a leading space of its own, so a
// colon here would read as "150 : Warehouse 90" (a space before the colon).
// `·`, the app's own generic figure separator (money()'s join), replaces the
// em dash instead (owner, 25 Sep 2026: "no em dash anywhere"). A figure the
// route could not read back is left out.
function onHandPart(parts: Array<[string, number | null | undefined]>): string {
  const shown = parts.filter(([, value]) => value != null).map(([label, value]) => `${label} ${Number(value) || 0}`)
  return shown.length ? `· ${shown.join(' · ')}` : ''
}

// Each product is one bullet; a bullet too wide for a phone continues on the
// hanging indent (telegramRowLines), like the items of a sale alert.
export function formatTransferTelegramLines(transfer: TelegramTransferSummary): string[] {
  const from = transfer.fromBranch || 'Source'
  const to = transfer.toBranch || 'Destination'
  const items = transfer.items.slice(0, TELEGRAM_MAX_ITEM_LINES).flatMap((item) => {
    const received = receivedDateText(item.receivedDate, item.lot)
    return telegramRowLines(`• ${cleanLine(item.product, 100)}`, [
      String(Math.abs(Number(item.quantity) || 0)),
      received ? `(received date ${cleanLine(received, 40)})` : '',
      item.mergedInto ? `→ ${cleanLine(item.mergedInto, 100)}` : '',
      onHandPart([[from, item.fromOnHand], [to, item.toOnHand], ['all branches', item.totalOnHand]]),
    ])
  })
  const total = transfer.items.reduce((sum, item) => sum + Math.abs(Number(item.quantity) || 0), 0)
  return [
    `Date: ${formatBusinessDateTime(transfer.createdAt)}`,
    // A transfer whose branch names did not reach this builder prints no
    // From/To line at all, rather than the placeholder words "Source" and
    // "Destination" -- the same zero-value rule that took "Branch:
    // Unassigned" out of the stock-change message. The two fallbacks are
    // still used to LABEL the on-hand numbers in the bullets above, where a
    // nameless quantity would be worse than a generic name.
    transfer.fromBranch ? `From: ${from}` : '',
    transfer.toBranch ? `To: ${to}` : '',
    ...items,
    transfer.items.length > TELEGRAM_MAX_ITEM_LINES ? `+ ${transfer.items.length - TELEGRAM_MAX_ITEM_LINES} more item(s)` : '',
    // ONE figure, like every other total this bot sends. The product count
    // that used to ride along here counted the bullets directly above it, and
    // a truncated list already states its own remainder on the line above.
    `Total moved: ${total} unit(s)`,
    transfer.note ? `Note: ${transfer.note}` : '',
    transfer.by ? `By: ${transfer.by}` : '',
  ]
}

// `Refund: $10.00 (ABA) + 20,500៛ (Cash)`: every method with its own amount, in the form of the sale's Paid line.
// A return from before the methods were asked has only its amount; one whose whole value paid for new goods gave nothing back.
function refundText(ret: { refundUsd?: number | null; refundKhr?: number | null; refundParts?: readonly TelegramRefundPart[] | null }): string {
  if (ret.refundParts) return ret.refundParts.filter((part) => !part.credit && (part.amount_usd || part.amount_khr)).map((part) => `${money(part.amount_usd, part.amount_khr)} (${cleanLine(part.method, 40)})`).join(' + ')
  return Number(ret.refundUsd) || Number(ret.refundKhr) ? money(ret.refundUsd, ret.refundKhr) : ''
}

export function formatReturnTelegramLines(ret: TelegramReturnSummary): string[] {
  const refund = refundText(ret)
  const items = ret.items.slice(0, TELEGRAM_MAX_ITEM_LINES).flatMap((item) => {
    const received = receivedDateText(item.receivedDate, item.lot)
    return telegramRowLines(`• ${cleanLine(item.product, 100)}`, [
      String(Math.abs(Number(item.quantity) || 0)),
      item.refundUsd != null ? `= ${usd(item.refundUsd)}` : '',
      item.stockAction ? `(${String(item.stockAction).replace(/_/g, ' ')})` : '',
      received ? `(received date ${cleanLine(received, 40)})` : '',
      onHandPart([[ret.branch || 'Branch', item.branchOnHand], ['all branches', item.totalOnHand]]),
    ])
  })
  const replacements = (ret.replacements || []).slice(0, TELEGRAM_MAX_ITEM_LINES)
    .flatMap((rep) => telegramRowLines(`↔ ${cleanLine(rep.product, 100)}`, [String(Math.abs(Number(rep.quantity) || 0))]))
  return [
    `Date: ${formatBusinessDateTime(ret.createdAt)}`,
    `${ret.kind === 'supplier' ? 'SRET' : 'RET'}: ${ret.returnNumber}`,
    ret.receiptNumber ? `INV: ${ret.receiptNumber}` : '',
    ret.party ? `${ret.kind === 'supplier' ? 'Supplier' : 'Customer'}: ${ret.party}` : '',
    ret.branch ? `Branch: ${ret.branch}` : '',
    ret.reason ? `Reason: ${ret.reason}` : '',
    ret.returnType ? `Type: ${String(ret.returnType).replace(/_/g, ' ')}` : '',
    ret.settlement ? `Settlement: ${String(ret.settlement).replace(/_/g, ' ')}` : '',
    ...items,
    ret.items.length > TELEGRAM_MAX_ITEM_LINES ? `+ ${ret.items.length - TELEGRAM_MAX_ITEM_LINES} more item(s)` : '',
    ...replacements,
    (ret.replacements?.length ?? 0) > TELEGRAM_MAX_ITEM_LINES ? `+ ${ret.replacements!.length - TELEGRAM_MAX_ITEM_LINES} more item(s)` : '',
    ret.kind === 'supplier'
      ? (ret.compensationUsd != null || ret.compensationKhr != null ? `Supplier pays: ${money(ret.compensationUsd, ret.compensationKhr)}` : '')
      // No refund money means no refund line. A settlement that moved no cash
      // (a replacement, a write-off) already says so on its own Settlement
      // line, so "Refund: none" was a line that stated nothing.
      : (refund ? `Refund: ${refund}` : ''),
    ret.kind === 'customer' && (ret.debtLoweredUsd || 0) > 0 ? `Debt lowered: ${usd(Number(ret.debtLoweredUsd))}` : '',
    ret.kind === 'supplier' && ((ret.lossUsd || 0) > 0 || (ret.lossKhr || 0) > 0) ? `Loss: ${money(ret.lossUsd, ret.lossKhr)}` : '',
    ret.by ? `By: ${ret.by}` : '',
  ]
}

// Return alerts read the recorded lines back (return_items is the truth the
// route just wrote, incl. the lot each line landed in and its branch) and the
// resulting on-hand per product, so the route hands over only the header.
type ReturnItemRow = { product_name: string | null; quantity: number; total_usd: number | null; stock_action: string | null; lot_code: string | null; received_at: string | null; branch_on_hand: number | null; total_on_hand: number | null }
/**
 * One settings read, then -- only when the return alert is on -- ONE read of
 * the recorded lines and replacements. `after` (the replacement sale's own
 * alert) goes out on the same settings read: an exchange is the costliest
 * return request in D1 statements, so its notifications share what they can.
 */
export async function sendReturnTelegramEvent(env: Env, returnId: number, base: Omit<TelegramReturnSummary, 'items' | 'replacements'>, after: TelegramEvent[] = []): Promise<boolean> {
  const config = await getTelegramConfig(env)
  // A customer return is the `returns` family (its own switch and topic);
  // it is NOT also sent as a sale. A supplier return stays a stock-out.
  const type: TelegramEventType = base.kind === 'supplier' ? 'stock_out' : 'returns'
  let sent = false
  if (telegramEventIsOn(config, type)) {
    const recorded = await getDb(env).prepare(`SELECT
        (SELECT json_group_array(json_object('product_name',product_name,'quantity',quantity,'total_usd',total_usd,'stock_action',stock_action,
          'lot_code',lot_code,'received_at',received_at,'branch_on_hand',branch_on_hand,'total_on_hand',total_on_hand)) FROM (
          SELECT ri.product_name, ri.quantity, ri.total_usd, ri.stock_action, pb.lot_code, pb.received_at,
            (SELECT quantity FROM branch_stock WHERE product_id = ri.product_id AND branch_id = ri.branch_id) AS branch_on_hand,
            (SELECT stock_quantity FROM products WHERE id = ri.product_id) AS total_on_hand
          FROM return_items ri LEFT JOIN product_batches pb ON pb.id = ri.batch_id
          WHERE ri.return_id = @returnId ORDER BY ri.id)) AS items,
        (SELECT json_group_array(json_object('product_name',product_name,'quantity',quantity)) FROM (
          SELECT product_name, quantity FROM return_replacement_items WHERE return_id = @returnId ORDER BY id)) AS replacements`)
      .get<{ items: string | null; replacements: string | null }>({ returnId })
    const items = JSON.parse(recorded?.items || '[]') as ReturnItemRow[]
    const replacements = JSON.parse(recorded?.replacements || '[]') as Array<{ product_name: string | null; quantity: number }>
    sent = await deliverTelegramEvent(config, {
      type,
      heading: base.kind === 'supplier' ? '📤 Supplier return recorded' : '↩️ Return recorded',
      lines: formatReturnTelegramLines({
        ...base,
        items: items.map((row) => ({
          product: row.product_name || 'Item', quantity: Number(row.quantity) || 0,
          refundUsd: base.kind === 'supplier' ? null : Number(row.total_usd) || 0,
          stockAction: base.kind === 'supplier' ? null : row.stock_action,
          receivedDate: row.received_at,
          lot: row.lot_code,
          branchOnHand: row.branch_on_hand == null ? null : Number(row.branch_on_hand) || 0,
          totalOnHand: row.total_on_hand == null ? null : Number(row.total_on_hand) || 0,
        })),
        replacements: replacements.map((row) => ({ product: row.product_name || 'Item', quantity: Number(row.quantity) || 0 })),
      }),
    }, {})
  }
  for (const event of after) await deliverTelegramEvent(config, event, {})
  return sent
}

// ---- Return cancelled / restored (owner, 27 Sep 2026) ----------------------
// A return changes status only through the grouped Returns action
// (routes/returns.ts POST /bulk, field `status`) and its undo/redo
// (routes/actionHistory.ts). Both call this AFTER the write committed, inside
// waitUntil, with the ids that actually changed; this reads each return's
// status NOW, so an undo of a cancel reports a restore without the caller
// having to work out the direction.

// refundUsd, refundKhr: the cash part only (what left, or comes back to, a drawer -- the shift drawer SQL). refundParts: every
// method, bank transfers too, when the return names them. debtLoweredUsd: the
// part that lowered a Not Paid sale's debt instead (returns.owed_reduction_usd).
export type TelegramReturnStatusRow = {
  returnNumber: string; receiptNumber?: string | null; party?: string | null; branch?: string | null
  refundUsd?: number | null; refundKhr?: number | null; debtLoweredUsd?: number | null
  refundParts?: readonly TelegramRefundPart[] | null
}

/**
 * One message for one group of returns that moved the same way. Pure, so the
 * pure tests pin it. One return reads like the "Return recorded" alert; a
 * group lists one row per return, capped like every other item list.
 */
export function formatReturnStatusTelegramLines(input: { kind: 'customer' | 'supplier'; returns: TelegramReturnStatusRow[]; by?: string | null; nowMs?: number }): string[] {
  const code = input.kind === 'supplier' ? 'SRET' : 'RET'
  const partyLabel = input.kind === 'supplier' ? 'Supplier' : 'Customer'
  const lines: string[] = [`Date: ${formatBusinessDateTime(null, input.nowMs ?? Date.now())}`]
  if (input.returns.length === 1) {
    const ret = input.returns[0]
    const refund = input.kind === 'customer' ? refundText(ret) : ''
    lines.push(
      `${code}: ${ret.returnNumber}`,
      ret.receiptNumber ? `INV: ${ret.receiptNumber}` : '',
      ret.party ? `${partyLabel}: ${ret.party}` : '',
      ret.branch ? `Branch: ${ret.branch}` : '',
      refund ? `Refund: ${refund}` : '',
    )
  } else {
    // No cap needed: a grouped Returns action holds at most RETURN_BULK_LIMIT
    // (25) returns, and the sender below never passes more than that.
    for (const ret of input.returns) {
      lines.push(...telegramRowLines(`• ${cleanLine(ret.returnNumber, 40)}`, [
        ret.receiptNumber ? cleanLine(ret.receiptNumber, 40) : '',
        ret.party ? cleanLine(ret.party, 60) : '',
        input.kind === 'customer' ? refundText(ret) : '',
      ].filter(Boolean)))
    }
  }
  const debtLowered = input.kind === 'customer' ? input.returns.reduce((sum, ret) => sum + (Number(ret.debtLoweredUsd) || 0), 0) : 0
  if (debtLowered > 0) lines.push(`Debt lowered: ${usd(debtLowered)}`)
  if (input.by) lines.push(`By: ${input.by}`)
  return lines.filter(Boolean)
}

export const RETURN_STATUS_HEADINGS = {
  customer: { cancelled: '🚫 Return cancelled', completed: '♻️ Return restored' },
  supplier: { cancelled: '🚫 Supplier return cancelled', completed: '♻️ Supplier return restored' },
} as const

type ReturnStatusDbRow = {
  id: number; return_number: string | null; status: string | null; return_scope: string | null
  receipt_number: string | null; customer_name: string | null; supplier_name: string | null
  branch_name: string | null; total_refund_usd: number | null; total_refund_khr: number | null
  owed_reduction_usd: number | null; cash_usd: number | null; cash_khr: number | null; refund_payments: string | null
}

/**
 * Announce returns whose status just changed. Customer returns go out as the
 * `returns` family, supplier returns as `stock_out` -- the same families their
 * "recorded" alerts use. Never throws: a failed alert must not fail the write
 * it describes (callers still wrap it in waitUntil + catch, like every event).
 */
export async function sendReturnStatusTelegramEvents(env: Env, returnIds: readonly number[], by: string | null): Promise<void> {
  const ids = [...new Set(returnIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))].slice(0, 25)
  if (!ids.length) return
  const rows = await getDb(env).prepare(`
    SELECT r.id, r.return_number, r.status, r.return_scope, r.receipt_number, r.customer_name, r.supplier_name,
      ${branchHistoryNameSql('r.branch_name', 'b.name')} AS branch_name, r.total_refund_usd, r.total_refund_khr,
      r.owed_reduction_usd, ${refundDrawerUsdSql('r')} AS cash_usd, ${refundDrawerKhrSql('r')} AS cash_khr, r.refund_payments
    FROM returns r LEFT JOIN branches b ON b.id = r.branch_id
    WHERE r.id IN (SELECT value FROM json_each(@ids)) ORDER BY r.id
  `).all<ReturnStatusDbRow>({ ids: JSON.stringify(ids) })
  const groups = new Map<string, { kind: 'customer' | 'supplier'; status: 'cancelled' | 'completed'; returns: TelegramReturnStatusRow[] }>()
  for (const row of rows) {
    const kind = String(row.return_scope || 'customer').toLowerCase() === 'supplier' ? 'supplier' : 'customer'
    const status = String(row.status || 'completed').toLowerCase() === 'cancelled' ? 'cancelled' : 'completed'
    const key = `${kind}:${status}`
    const group = groups.get(key) ?? { kind, status, returns: [] }
    group.returns.push({
      returnNumber: row.return_number || String(row.id),
      receiptNumber: row.receipt_number,
      party: kind === 'supplier' ? row.supplier_name : row.customer_name,
      branch: row.branch_name,
      ...(kind === 'customer' ? { refundUsd: Number(row.cash_usd) || 0, refundKhr: Number(row.cash_khr) || 0, refundParts: JSON.parse(row.refund_payments ?? 'null'), debtLoweredUsd: Number(row.owed_reduction_usd) || 0 }
        : { refundUsd: row.total_refund_usd, refundKhr: row.total_refund_khr }),
    })
    groups.set(key, group)
  }
  for (const group of groups.values()) {
    await sendTelegramEvent(env, {
      type: group.kind === 'supplier' ? 'stock_out' : 'returns',
      heading: RETURN_STATUS_HEADINGS[group.kind][group.status],
      lines: formatReturnStatusTelegramLines({ kind: group.kind, returns: group.returns, by }),
    }).catch((error) => console.error('[telegram] return status notification failed', error))
  }
}
