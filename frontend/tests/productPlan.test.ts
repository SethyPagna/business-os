import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import {
  planAllowsFeature,
  planDisplayName,
  readProductPlan,
  resolveBackupSection,
  withoutAssistantSettings,
} from '../src/utils/productPlan.ts'
import { RESTATED_REFUSAL_KEYS } from '../src/api/branchRefusalLanguage.ts'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8')

// hasFeature is false only when the plan says so; nothing known, an old payload or an unlisted key all read true.
const basic = readProductPlan({ plan: { name: 'basic', explicit: true, invalid: false, features: { backup_auto: false, gdrive: false, ai: false } } })
const ultra = readProductPlan({ plan: { name: 'ultra', explicit: false, invalid: false, features: { backup_auto: true, gdrive: true, ai: true } } })
assert.ok(basic && ultra)
for (const key of ['backup_auto', 'gdrive', 'ai']) {
  assert.equal(planAllowsFeature(basic, key), false, `basic lacks ${key}`)
  assert.equal(planAllowsFeature(ultra, key), true)
  assert.equal(planAllowsFeature(null, key), true, 'no plan known reads as everything allowed')
  assert.equal(planAllowsFeature(undefined, key), true)
}
assert.equal(planAllowsFeature(basic, 'website'), true, 'a key the plan does not list is allowed')
assert.equal(planAllowsFeature({ ...basic!, features: { ai: 'no' as unknown as boolean } }, 'ai'), true, 'only a real false counts')
assert.equal(readProductPlan(null), null)
assert.equal(readProductPlan({}), null, 'an old Worker sends no plan')
assert.equal(readProductPlan({ plan: 'basic' }), null)
assert.equal(readProductPlan({ plan: { name: '' } }), null)
assert.deepEqual(readProductPlan({ plan: { name: 'pro', explicit: 1, features: { ai: 'x', gdrive: false } } }), { name: 'pro', explicit: false, invalid: false, features: { gdrive: false } })
assert.equal(planDisplayName('basic'), 'Basic')

// The editor's Save omits every assistant key when the plan has no assistant, and sends them untouched when it has one.
const payload = {
  customer_portal_title: 'Shop',
  customer_portal_ai_enabled: 'true',
  customer_portal_ai_title: 'Helper',
  customer_portal_ai_prompt: 'p',
  customer_portal_ai_provider_id: '3',
  customer_portal_show_faq: 'true',
}
const off = withoutAssistantSettings(payload, false)
assert.deepEqual(Object.keys(off).sort(), ['customer_portal_show_faq', 'customer_portal_title'])
assert.equal(Object.keys(off).some((key) => key.startsWith('customer_portal_ai_')), false)
assert.deepEqual(withoutAssistantSettings(payload, true), payload)
assert.equal(withoutAssistantSettings(payload, true), payload, 'on: the very same object, nothing rebuilt')

// A link to the Drive section lands on the overview when Drive is not in the plan.
assert.equal(resolveBackupSection('drive', false), 'all')
assert.equal(resolveBackupSection('drive', true), 'drive')
assert.equal(resolveBackupSection('export', false), 'export')

// Wiring (source shape): each screen asks the context, not a literal.
const context = read('src/AppContext.tsx')
assert.match(context, /const bootstrapPlan = readProductPlan\(safePayload\?\.system\)\s*\n\s*if \(bootstrapPlan\) setProductPlan\(bootstrapPlan\)/, 'every bootstrap goes through applyBootstrapPayload, which keeps the plan')
assert.match(context, /const hasFeature = useCallback\(\(key: string\) => planAllowsFeature\(productPlan, key\), \[productPlan\]\)/)
assert.match(context, /useState<ProductPlanSummary \| null>\(null\)/, 'no side effect in the state initializer')
assert.match(read('src/app/AppContextCore.tsx'), /hasFeature: \(\) => true,\s*\n\s*productPlan: null,/, 'the no-provider fallback allows everything')

const backup = read('src/components/utils-settings/Backup.tsx')
assert.match(backup, /const driveInPlan = hasFeature\('gdrive'\)/)
assert.match(backup, /const autoBackupInPlan = hasFeature\('backup_auto'\)/)
assert.match(backup, /BACKUP_SECTION_OPTIONS\.filter\(\(option\) => driveInPlan \|\| option\.value !== 'drive'\)/, 'no Drive entry in the section switcher')
assert.match(backup, /entries\.filter\(\(entry\) => driveInPlan \|\| entry\.id !== 'drive'\)/, 'no Drive card in the overview')
assert.match(backup, /\{driveInPlan \? <DoctorStatusPill label="Google Drive" check=\{drive\} \/> : null\}/, 'no Drive pill in the doctor')
assert.match(backup, /isActive && driveInPlan && showBackupSection\('drive'\)/, 'the Drive section never renders')
assert.match(backup, /const backupSection = resolveBackupSection\(requestedBackupSection, driveInPlan\)/, 'a deep link to Drive lands on the overview')
assert.match(backup, /autoBackupInPlan\s*\n\s*\? `\$\{copy\('plan_tier_paid'[^\n]*automatic backups/, 'the plan pill claims automatic backups only when they run')
assert.match(backup, /!autoBackupInPlan\s*\n\s*\? copy\('export_backup_cloudflare_desc_manual'/, 'the export text claims automatic backups only when they run')

const editor = read('src/components/catalog/CatalogEditorSurface.tsx')
assert.match(editor, /const assistantAllowed = hasFeature\('ai'\)/)
assert.match(editor, /\{assistantAllowed \? \(\s*\n\s*<div className="space-y-5" data-testid="portal-assistant-settings">/, 'the assistant block is mounted only when allowed')
const page = read('src/components/catalog/CatalogPage.tsx')
assert.match(page, /const assistantAllowed = hasFeature\('ai'\)/)
assert.match(page, /assistantAllowed \? merged : \{ \.\.\.merged, aiEnabled: false \}/, 'no assistant tab in the preview')
assert.match(page, /const savePayload = withoutAssistantSettings\(Object\.fromEntries\(/, 'Save never sends assistant keys when off')
assert.match(page, /!\(assistantAllowed && editorDraft\.customer_portal_ai_enabled\)/, 'a stored assistant flag does not satisfy the one-section rule')
assert.match(page, /hasPermission\('ai_providers'\) && assistantAllowed/, 'no provider request that the Worker would refuse')
const files = read('src/components/files/FilesPage.tsx')
assert.match(files, /const canUseAiProviders = hasPermission\('ai_providers'\) && hasFeature\('ai'\)/, 'no AI Providers or AI Responses tab')

const settings = read('src/components/utils-settings/Settings.tsx')
assert.match(settings, /\{productPlan\?\.explicit && showSettingsSection\('business'\) \? \(/, 'the Plan line shows only for an explicit plan')

// Words: both packs, the one Khmer word for "plan", never the two rejected ones; the refusal code is restated by code.
const en = JSON.parse(read('src/lang/en.json')) as Record<string, string>
const km = JSON.parse(read('src/lang/km.json')) as Record<string, string>
// Removal stays possible: a stored Drive connection or AI provider shows only a removal control, and nothing when none is stored.
assert.match(backup, /backupSection === 'all' && !driveInPlan && hasPermission\('drive_credentials'\)/)
assert.match(backup, /return \(\s*\n\s*<div className="card flex[^\n]*data-testid="backup-drive-removal-only"/)
assert.match(backup, /if \(!stored\) return null/, 'nothing when nothing is stored')
assert.match(files, /const canRemoveStoredProviders = hasPermission\('ai_providers'\) && !hasFeature\('ai'\)/)
assert.match(files, /canRemoveStoredProviders && providers\.length > 0 \?/, 'nothing when no provider is stored')

const NEW_KEYS = ['plan_drive_remove_stored', 'plan_ai_remove_stored', 'plan_feature_unavailable', 'settings_plan_line', 'settings_plan_contact', 'plan_tier_hint_paid_manual', 'export_backup_cloudflare_desc_manual']
for (const key of NEW_KEYS) {
  assert.ok(en[key] && km[key], `${key} in both packs`)
  assert.equal(/គម្រោង|ផែនការ/.test(km[key]), false, `${key} avoids the rejected Khmer words`)
}
assert.equal(en.plan_feature_unavailable, 'This feature is not part of your plan.')
assert.ok(readFileSync(path.join(root, '..', 'cloudflare', 'src', 'lib', 'productPlan.ts'), 'utf8').includes(en.plan_feature_unavailable), 'one sentence: the pack English is the Worker refusal text')
assert.equal(en.settings_plan_line, 'Plan: {name}')
assert.equal(km.settings_plan_line, 'កញ្ចប់៖ {name}')
assert.ok(km.plan_feature_unavailable.includes('កញ្ចប់') && km.settings_plan_contact.includes('កញ្ចប់'))
assert.equal(RESTATED_REFUSAL_KEYS.plan_feature_unavailable, 'plan_feature_unavailable')

console.log('productPlan.test.ts: ok')
