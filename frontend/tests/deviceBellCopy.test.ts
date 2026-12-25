// Review L1 (12 Nov 2026): the bell's device rows carry metaKey / summaryKey, so a Khmer operator reads them in Khmer
// instead of the Worker's English fallback. Every key the Worker names must have a renderer whose words are in both packs.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createNotificationCopy } from '../src/components/shared/notificationCopy.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const worker = fs.readFileSync(path.join(here, '..', '..', 'cloudflare', 'src', 'routes', 'notifications.ts'), 'utf8')
const pack = (name: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(here, '..', 'src', 'lang', name), 'utf8'))
const [en, km] = [pack('en.json'), pack('km.json')]
const copy = createNotificationCopy((status) => status)
const section = worker.slice(worker.indexOf('async function buildDeviceApprovalSection'), worker.indexOf("app.get('/summary'"))
const params = { username: 'u', newCountry: 'KH', previousCountry: 'TH', deviceCount: 2, countryCount: 2 }

for (const key of ['notification_device_pending', 'notification_device_new_country', 'notification_security_summary']) {
  assert.match(section, new RegExp(`(?:metaKey|summaryKey): '${key}'`), `the Worker names ${key}`)
  assert.ok(copy[key](params, (name) => en[name] ?? name), `${key} has English copy`)
  assert.match(copy[key](params, (name) => km[name] ?? name), /[ក-៿]/, `${key} has Khmer copy`)
}
assert.ok(section.includes('metaParams: { username: entry.username }'), 'params match what the copy reads')

console.log('PASS bell device rows carry keys with English and Khmer copy')
