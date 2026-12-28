// The bell's expiry list: a list that is cut short still offers every kind it holds, and a date that cannot be read says so in both languages.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createNotificationCopy } from '../src/components/shared/notificationCopy.ts'
import { chipIdOfKind, chipsWithAlerts } from '../src/components/shared/notificationKinds.ts'

const pack = (language: string) => JSON.parse(readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')) as Record<string, string>
const copy = createNotificationCopy((status) => status)
const t = (language: string) => { const words = pack(language); return (key: string) => words[key] ?? key }

const ids = (section: Parameters<typeof chipsWithAlerts>[0][number]) => chipsWithAlerts([section]).map((chip) => chip.id)
const expired = [{ kind: 'product_expired' }]
assert.deepEqual(ids({ id: 'expiry', truncated: true, items: expired, summaryParams: { expiredCount: 55, expiringCount: 5, unreadableCount: 1 } }), ['expired', 'expiring', 'expiry_check'])
assert.deepEqual(ids({ id: 'expiry', truncated: true, items: expired, summaryParams: { expiredCount: 60, expiringCount: 0, unreadableCount: 0 } }), ['expired'])
assert.deepEqual(ids({ id: 'expiry', items: [...expired, { kind: 'product_expiry_check' }] }), ['expired', 'expiry_check'])
assert.equal(chipIdOfKind('product_expiry_check'), 'expiry_check')

const summary = (counts: Record<string, number>, language: string) => copy.notification_expiry_summary({ expiredCount: 0, expiringCount: 0, unreadableCount: 0, days: 30, ...counts }, t(language))
assert.equal(summary({ expiredCount: 2, unreadableCount: 1 }, 'en'), '2 expired • 1 date to check')
assert.equal(summary({ unreadableCount: 3 }, 'km'), pack('km').notification_sum_expiry_check.replace('{count}', '3'))
assert.equal(copy.notification_expiry_summary({ expiredCount: 1, expiringCount: 0, days: 30 }, t('en')), '1 expired', 'an older server sends no such count')
assert.equal(copy.notification_product_expiry_check({ text: '31/12/2026' }, t('en')), 'Check this date: 31/12/2026')
assert.ok(copy.notification_product_expiry_check({ text: '31/12/2026' }, t('km')).endsWith('31/12/2026'))
console.log('PASS notificationExpiryChips')
