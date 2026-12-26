// Owner, 26 Dec: texts that were wrong or out of date stay corrected. The app runs at Cloudflare, no screen prints a
// default login, and the shift setting says who may really close a shift (routes/shifts.ts canCloseShift).
import assert from 'node:assert/strict'
import fs from 'node:fs'

const read = (file: string) => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
const en = JSON.parse(read('lang/en.json'))
const km = JSON.parse(read('lang/km.json'))

assert.doesNotMatch(read('components/server/ServerPage.tsx'), /admin \/ admin|Default login/i, 'no default login is printed')

// Keys the Server and Backup pages draw.
const DRAWN = ['sync_server_desc', 'sync_step1_title','sync_step1_desc', 'sync_step2_title', 'sync_step2_desc', 'sync_step3_title', 'sync_auto_connected_desc',
  'server_folder_note', 'server_restore_note', 'import_backup_desc', 'drive_sync_secret_env_configured', 'drive_sync_secret_env_missing']
for (const key of DRAWN) {
  for (const [lang, pack] of [['en', en], ['km', km]] as const) {
    assert.doesNotMatch(String(pack[key]), /docker|postgres|\.bat\b|server env|server device|server machine|terminal|ម៉ាស៊ីនមេ/i, `${lang}: ${key} speaks of a server the app no longer has`)
  }
}

assert.equal(en.forced_password_change_body, 'Choose a new password to continue.')
assert.match(en.shift_scope_shop_wide_hint, /Only that person or an administrator can close it\./)
assert.match(read('components/contacts/DuplicatesTab.tsx'), /\{ id: 'no', label: t\('no'\)/, 'the No choice of Show kept is not read as All')

const customers = read('components/contacts/CustomersTab.tsx')
for (const key of ['points_earned', 'points_redeemed', 'points_reward', 'points_deducted']) {
  assert.ok(en[key] && km[key], `${key} is in both packs`)
  assert.match(customers, new RegExp(`tr\\(t, '${key}', `), `${key} is drawn from the packs`)
}

// The old product name stays only where it is a file or folder name.
for (const [lang, pack] of [['en', en], ['km', km]] as const) {
  const named: string[] = []
  const walk = (value: unknown, key: string) => {
    if (typeof value === 'string') { if (/Business OS/.test(value)) named.push(key) } else for (const [name, child] of Object.entries(value as object)) walk(child, key ? `${key}.${name}` : name)
  }
  walk(pack, '')
  assert.deepEqual(named, ['common.data_folder_placeholder', 'sync_step_1'], `${lang}: these texts still name Business OS`)
}

console.log('PASS corrected texts stay corrected')
