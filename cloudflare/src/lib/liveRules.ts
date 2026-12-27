// Which promotion rules can still price a sale. A rule that has ended stays switched on (the page shows it as Ended), so counting every switched-on rule let the promotions of past years fill the limit,
// and the rule past the limit stopped every sale.
//
// Ended is judged here by the day alone, two days late, so no clock on earth can still have the rule open; lib/promotionRules.ts decides the exact minute. Only a plain date,
// as the form stores it, can count as ended: any other text may never close the rule there.
export const MAX_LIVE_RULES = 100
export const LIVE_RULE_SQL = 'is_active=1 AND (ends_at IS NULL OR date(ends_at) IS NOT ends_at OR ends_at>=@rules_since)'
/** One row past the limit, so a reader can tell a full list from one that was cut. */
export const LIVE_RULES_SQL = `SELECT * FROM promotion_rules WHERE ${LIVE_RULE_SQL} ORDER BY id LIMIT ${MAX_LIVE_RULES + 1}`
/** The value of @rules_since. A sale takes it once and gives the same one to its read and to its guard. */
export const rulesSince = (now: number = Date.now()): string => new Date(now - 2 * 86_400_000).toISOString().slice(0, 10)
