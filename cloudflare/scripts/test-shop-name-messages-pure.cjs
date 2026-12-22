// Messages another shop's users read carry that shop's stored name, with a whole sentence when it is empty.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '../..')
const read = file => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n')
const whole = (text, label) => {
  assert.ok(!/ {2}|undefined|null|\{name\}|\[\[\s*\]\]/.test(text), label + ': ' + text)
  assert.ok(!/Leang/i.test(text), label + ' names another shop: ' + text)
}

// Membership reminder: the Worker's own function, run for a named and an unnamed shop.
const accounts = read('cloudflare/src/lib/portalAccounts.ts')
const body = accounts.match(/const existingReminder = \(shopName: string\) =>\n  (`[^\n]*`)/)
assert.ok(body, 'the reminder is built from the shop name')
const reminder = new Function('shopName', 'return ' + body[1])
assert.match(reminder('Rose Glow'), /previously bought from Rose Glow, please contact us/)
assert.match(reminder(''), /previously bought from this shop, please contact us/)
for (const name of ['Rose Glow', '']) whole(reminder(name), 'reminder')
assert.match(accounts, /WHERE key = 'business_name'/)
assert.equal((accounts.match(/return existingReject\(\)/g) || []).length, 0)

assert.match(read('cloudflare/src/lib/portalAi.ts'), /Store name: \$\{businessName \|\| 'this shop'\}\./)
const portal = read('cloudflare/src/routes/portal.ts')
assert.match(portal, /businessName: settings\.business_name \|\| '',/)
assert.match(portal, /title: settings\.customer_portal_title \|\| settings\.business_name \|\| '',/)

for (const pack of ['en', 'km']) {
  const strings = JSON.parse(read(`frontend/src/lang/${pack}.json`))
  whole(strings.organization_join_locked, pack + ' organization_join_locked')
  assert.equal(strings.aboutNoTranslateHint.split('[[{name}]]').length, 2, pack + ' hint takes the shop name')
  for (const name of ['Rose Glow', strings.web_editor_shop_name]) whole(strings.aboutNoTranslateHint.replace('{name}', name), pack + ' hint')
  assert.ok(strings.web_editor_shop_name.trim(), pack + ' has the neutral fallback')
}
assert.match(read('frontend/src/components/catalog/CatalogEditorSurface.tsx'), /\.replace\('\{name\}', String\(editorDraft\.business_name \|\| previewConfig\.businessName \|\| ''\)\.trim\(\) \|\| ed\('web_editor_shop_name'/)

console.log('PASS shop name messages: named and unnamed shop, English and Khmer')
