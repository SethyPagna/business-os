// Every alert the bell can show reads in Khmer: each key the Worker names (and the bell's own import rows)
// renders from km.json with no English sentence left, and the single form of a count is a whole phrase.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createNotificationCopy, notificationLabel, SECTION_LABEL_KEYS } from '../src/components/shared/notificationCopy.ts'

const read = (file: string): string => fs.readFileSync(new URL(file, import.meta.url), 'utf8')
const en = JSON.parse(read('../src/lang/en.json')) as Record<string, string>
const km = JSON.parse(read('../src/lang/km.json')) as Record<string, string>
const worker = read('../../cloudflare/src/routes/notifications.ts')
const translator = (pack: Record<string, string>) => (key: string): string => pack[key] ?? key
const statusLabel = (status: string, t: (key: string) => string): string => t(`status_${status}`).replace(/^[⏳🚚↩️\s]+/u, '')
const copy = createNotificationCopy(statusLabel)

// Product names kept as they are in Khmer text.
const ENGLISH = /[A-Za-z]{2,}/g
const ALLOWED = new Set(['Google', 'Drive', 'sync'])
const englishLeft = (text: string): string[] => (text.match(ENGLISH) ?? []).filter((word) => !ALLOWED.has(word))
const khmer = (text: string, what: string): void => {
  assert.ok(/[ក-៿]/.test(text), `${what} has Khmer text: "${text}"`)
  assert.deepEqual(englishLeft(text), [], `${what} shows no English: "${text}"`)
}

const SAMPLES = {
  outCount: 2, lowCount: 1, expiredCount: 1, expiringCount: 3, unreadableCount: 1, text: '31/12/2026', overdueCount: 2, dueCount: 1,
  awaitingPaymentCount: 2, awaitingDeliveryCount: 1, count: 3, threshold: 100, deviceCount: 2, countryCount: 1,
  days: 7, hours: 30, quantity: 4, balance: 120, totalUsd: '12.50', platform: '', username: 'ក', id: 5,
  previousCountry: 'KH', newCountry: 'TH', date: '01/01/2027', dueDate: '01/01/2027', expiryDate: '01/01/2027', product: '១',
}

const workerKeys = (field: 'summaryKey' | 'metaKey' | 'labelKey'): string[] => [
  ...new Set([...worker.matchAll(new RegExp(`${field}: (?:[^,\\n]*\\? )?'([a-z_]+)'(?: : '([a-z_]+)')?`, 'g'))].flatMap((match) => [match[1], match[2]].filter(Boolean))),
]
const importStates = ['awaiting_review', 'completed', 'completed_with_errors', 'failed', 'cancelled'].map((state) => `notification_import_state_${state}`)
const rendered = [...workerKeys('summaryKey'), ...workerKeys('metaKey'), ...importStates]
assert.ok(rendered.length >= 30, `the scan found the Worker's keys (${rendered.length})`)

for (const key of rendered) {
  const render = copy[key]
  assert.ok(render, `${key} has a renderer`)
  for (const count of [1, 3]) {
    const params = { ...SAMPLES, count, outCount: count, lowCount: count, expiredCount: count, expiringCount: count, unreadableCount: count, overdueCount: count, dueCount: count, balance: count, days: count, deviceCount: count, countryCount: count, newCountry: '', previousCountry: '' }
    const text = render(params, translator(km))
    khmer(text, `${key} (${count})`)
    assert.doesNotMatch(text, /\{[a-zA-Z]+\}/, `${key} fills every value`)
    assert.ok(render(params, translator(en)).length > 0, `${key} has English`)
  }
}

const labelKeys = [
  ...workerKeys('labelKey'),
  ...['products', 'inventory', 'sales', 'customers', 'suppliers', 'delivery_contacts'].map((type) => `notification_import_${type}`),
  'notification_import_other',
]
assert.ok(labelKeys.includes('notification_label_sale') && labelKeys.includes('notification_drive_off'), 'the scan found the label keys')
for (const key of [...labelKeys, ...Object.values(SECTION_LABEL_KEYS)]) {
  khmer(notificationLabel(translator(km), key, SAMPLES, 'fallback'), `label ${key}`)
}
for (const id of ['security', 'inventory', 'expiry', 'supplier_credit', 'sales', 'loyalty', 'imports', 'portal', 'system']) {
  assert.ok(SECTION_LABEL_KEYS[id], `section ${id} has a title key`)
}

assert.equal(copy.notification_inventory_summary({ outCount: 1, lowCount: 0 }, translator(en)), '1 with no stock')
assert.equal(copy.notification_security_summary({ deviceCount: 1, countryCount: 2 }, translator(en)), '1 device to approve, 2 new-country sign-ins')
// Carried over from the bell's old tables; no Worker route sends these two.
const UNSENT = ['notification_system_drive_sync_reconnect', 'notification_system_drive_sync_summary']
assert.deepEqual(Object.keys(copy).sort(), [...new Set([...rendered, ...UNSENT])].sort(), 'no other renderer is left that the Worker or the import rows never name')
assert.deepEqual(englishLeft('អស់ Out of stock'), ['Out', 'of', 'stock'], 'control: English left behind is seen')

console.log('PASS every bell alert kind renders in Khmer with no English left')

// The website editor's button names the points page as the menu does, with no English left.
assert.equal((km as any).openPointsPage, `បើក${km.loyalty_points}`)
assert.ok(read('../src/lang/km.json').includes(`      "openPointsPage": "បើក${km.loyalty_points}",`), 'the editor block says the same')
console.log('PASS the points page button is Khmer')
