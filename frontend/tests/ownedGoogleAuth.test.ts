import assert from 'node:assert/strict'
import fs from 'node:fs'

type TestCallback = () => void | Promise<void>

let failed = 0

async function runTest(name: string, fn: TestCallback): Promise<void> {
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

const methodsSource = fs.readFileSync(new URL('../src/api/methods.ts', import.meta.url), 'utf8')
const appContextSource = fs.readFileSync(new URL('../src/AppContext.tsx', import.meta.url), 'utf8')
const loginSource = fs.readFileSync(new URL('../src/components/auth/Login.tsx', import.meta.url), 'utf8')
const profileSource = fs.readFileSync(new URL('../src/components/users/UserProfileModal.tsx', import.meta.url), 'utf8')
const backupSource = fs.readFileSync(new URL('../src/components/utils-settings/Backup.tsx', import.meta.url), 'utf8')
const enSource = fs.readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')
const kmSource = fs.readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')
const packageSource = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')

await runTest('frontend uses owned Google OAuth API names and no Supabase OAuth helpers', () => {
  assert.match(methodsSource, /startGoogleOauth/)
  assert.match(methodsSource, /completeGoogleOauth/)
  assert.match(methodsSource, /unlinkGoogleOauth/)
  assert.doesNotMatch(methodsSource, /SupabaseOauth/)
  assert.doesNotMatch(appContextSource, /SupabaseOauth/)
  assert.match(appContextSource, /completeGoogleOauth/)
  assert.match(appContextSource, /const APP_GOOGLE_OAUTH_COMPLETE_TIMEOUT_MS = 20000/)
  assert.match(appContextSource, /withLoaderTimeout\(\s*\(\) => api\.completeGoogleOauth\?\.\(\{[\s\S]*mode: 'link'[\s\S]*\}\),\s*'Complete Google OAuth',\s*APP_GOOGLE_OAUTH_COMPLETE_TIMEOUT_MS,\s*\)/)
  assert.match(loginSource, /startGoogleOauth/)
  assert.match(profileSource, /startGoogleOauth/)
  assert.match(profileSource, /unlinkGoogleOauth/)
})

await runTest('S-auth4e: Connect Google re-enters the current password, which the Worker checks', () => {
  // The Worker refuses a link start without it (cloudflare/src/routes/auth.ts
  // /oauth/start, test-google-link-profile-pure.cjs); the profile must send it
  // and say so in the operator's language instead of a generic failure.
  assert.match(profileSource, /getProfileApi\(\)\.startGoogleOauth\(\{[\s\S]{0,120}mode: 'link',[\s\S]{0,80}currentPassword,/)
  assert.match(profileSource, /if \(!currentPassword\.trim\(\)\) \{\s*notify\(tr\('current_password_required_connect'/)
  assert.match(profileSource, /code === 'current_password_required'/)
  for (const pack of [enSource, kmSource]) {
    assert.match(pack, /"current_password_required_connect": "/)
    assert.match(pack, /"connect_google_password_hint": "/)
  }
})

await runTest('visible auth and diagnostics copy no longer mentions Supabase', () => {
  // One sentence of the privacy policy names Supabase as the owner of Turso, where the records are kept; nothing about signing in.
  const packs = [enSource, kmSource].map((source) => {
    const { portal_legal_privacy_sharing_turso: where, ...rest } = JSON.parse(source) as Record<string, string>
    assert.match(where, /^Turso \(.*Supabase\)/)
    return JSON.stringify(rest)
  })
  ;[loginSource, profileSource, backupSource, ...packs].forEach((source) => {
    assert.doesNotMatch(source, /Supabase/i)
  })
  assert.match(backupSource, /Google login/)
  assert.match(enSource, /google_oauth_ready/)
  assert.match(kmSource, /google_oauth_ready/)
})

await runTest('owned Google auth test is part of the utility suite', () => {
  // Since 0a5e836e test:utils runs every tests/*.test.ts through the discovery
  // runner, so this file is in the suite by existing; pin the runner instead.
  assert.match(packageSource, /"test:utils": "node tests\/runTestChain\.ts"/)
})

if (failed > 0) {
  process.exitCode = 1
}
