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

const httpSource = fs.readFileSync(new URL('../src/api/http.ts', import.meta.url), 'utf8')
const localDbSource = fs.readFileSync(new URL('../src/api/localDb.ts', import.meta.url), 'utf8')
const webApiSource = fs.readFileSync(new URL('../src/web-api.ts', import.meta.url), 'utf8')
const swSource = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')
const appSource = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
const appUpdateSource = fs.readFileSync(new URL('../src/utils/appUpdate.ts', import.meta.url), 'utf8')
const sidebarSource = fs.readFileSync(new URL('../src/components/navigation/Sidebar.tsx', import.meta.url), 'utf8')
const serverPageSource = fs.readFileSync(new URL('../src/components/server/ServerPage.tsx', import.meta.url), 'utf8')
const packageSource = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')
const swRuntimeSource = fs.readFileSync(new URL('../src/public-runtime/service-worker.ts', import.meta.url), 'utf8')
const websocketSource = fs.readFileSync(new URL('../src/api/websocket.ts', import.meta.url), 'utf8')
const appContextSource = fs.readFileSync(new URL('../src/AppContext.tsx', import.meta.url), 'utf8')

await runTest('frontend uses cookie credentials and does not persist auth tokens for offline sync', () => {
  assert.match(httpSource, /credentials:\s*'include'/)
  assert.doesNotMatch(httpSource, /sessionStorage\.getItem\('businessos_auth_token'\)/)
  assert.doesNotMatch(httpSource, /localStorage\.getItem\('businessos_auth_token'\)/)
  assert.doesNotMatch(webApiSource, /OFFLINE_AUTH_SESSION_TOKEN_KEY/)
  assert.doesNotMatch(swSource, /OFFLINE_AUTH_SESSION_TOKEN_KEY/)
  // 6.0.880: the service worker makes no API call at all, credentialed or not.
  assert.doesNotMatch(swSource, /fetch\([^)]*\/api\//)
  assert.doesNotMatch(swSource, /credentials:\s*'include'/)
})

await runTest('IndexedDB schema has encrypted vault, generic outbox, file chunks, and safe plaintext metadata', () => {
  assert.match(localDbSource, /offline_vault/)
  assert.match(localDbSource, /sync_outbox/)
  assert.match(localDbSource, /offline_file_chunks/)
  assert.match(localDbSource, /encrypted_payload/)
  assert.match(localDbSource, /payload_digest/)
  assert.match(localDbSource, /schema_version/)
})

await runTest('the offline vault is gone: no PIN derivation, no lock, no vault event; persistence is asked by AppContext', () => {
  assert.doesNotMatch(webApiSource, /deriveOfflineVaultKey|unlockOfflineVault/)
  assert.doesNotMatch(webApiSource, /PBKDF2|AES-GCM/)
  assert.doesNotMatch(webApiSource, /OFFLINE_VAULT|lockOfflineVault|offline:vault-locked/)
  assert.doesNotMatch(appSource, /offline:vault-locked|Vault locked/)
  assert.match(appContextSource, /requestPersistentAppStorage\(\)/)
})

await runTest('legacy business format remains readable while new offline admission is denied', () => {
  assert.doesNotMatch(webApiSource, /queueBusinessOutboxOperation/)
  assert.doesNotMatch(webApiSource, /code: 'online_required'/)
  assert.doesNotMatch(webApiSource, /sync_outbox\.put\(/)
  // 6.0.880: the service worker no longer reads the legacy outbox format.
  assert.doesNotMatch(swSource, /\/api\/sync\/outbox|sync_outbox|payload_digest/)
})

await runTest('legacy file format remains retained but foreground replay endpoints are disabled', () => {
  assert.doesNotMatch(webApiSource, /queueOfflineFileChunks|syncUnlockedOfflineOutbox|syncUnlockedOfflineFileChunks/)
  assert.doesNotMatch(webApiSource, /code: 'legacy_recovery_required'/)
  assert.doesNotMatch(webApiSource, /offline_file_chunks\.(put|update|delete)\(/)
  assert.doesNotMatch(webApiSource, /BUSINESS_OS_OUTBOX_/)
  assert.doesNotMatch(webApiSource, /OFFLINE_FILE_CHUNK_SIZE|encryptOfflineVaultValue|dispatchOutboxFileProgress/)
  // 6.0.880: the service worker no longer knows the file chunk endpoints.
  assert.doesNotMatch(swSource, /\/api\/sync\/files|offline_file_chunks/)
})

await runTest('interrupted legacy file staging cannot dispatch or complete any upload', async () => {
  assert.doesNotMatch(webApiSource, /apiFetch\('POST', '\/api\/sync\/files/)
  assert.doesNotMatch(webApiSource, /file\.slice\(/)
  assert.doesNotMatch(webApiSource, /Legacy encrypted records and files are retained on this device/)
  // Behavioral coverage invokes all four exposed methods and reconnect handlers.
  await import('./onlineOnlyGenericQueues.test.ts')
})

await runTest('iOS resume repairs half-open sockets and coalesces foreground recovery bursts', () => {
  assert.match(websocketSource, /const WS_PONG_TIMEOUT_MS = 55_000/)
  assert.match(websocketSource, /ws\.close\(4000, 'pong-timeout'\)/)
  assert.match(websocketSource, /ws\.close\(4000, 'resume-stale-socket'\)/)
  assert.match(webApiSource, /deferredForegroundRecoveryTimer/)
  assert.match(webApiSource, /FOREGROUND_REFRESH_AFTER_MS = 45_000/)
})

await runTest('worker upgrades retain one prior cache generation and never overwrite dirty work', () => {
  assert.match(swRuntimeSource, /cacheNamesToRetain/)
  assert.match(swRuntimeSource, /CACHE_METADATA_URL/)
  assert.match(swRuntimeSource, /previous\.replace\('business-os-app-shell-', 'business-os-static-'\)/)
  // 6.0.1048 (CACHE-LIFECYCLE R6/G4): a build mismatch only raises the bar. Every debounced draft is flushed first and nothing reloads; the bar itself
  // refuses a restart over unsaved work and says so, so the handler has no toast of its own.
  assert.match(appContextSource, /flushPendingWorkDrafts\(\)[\s\S]*sync:app-update-available/)
  assert.doesNotMatch(appContextSource, /An app update is ready/)
})

await runTest('UX exposes security and update states; no vault or queue-conflict banner is left', () => {
  assert.doesNotMatch(appSource, /Vault locked|Conflicts need review/)
  assert.match(appSource, /New version ready/)
  assert.match(appSource, /sync:app-update-available/)
  const bannerSource = fs.readFileSync(new URL('../src/components/shared/AppUpdateBanner.tsx', import.meta.url), 'utf8')
  assert.match(bannerSource, /function AppUpdateBanner/)
  assert.match(bannerSource, /fixed inset-x-0 top-0/)
  assert.match(bannerSource, /Restart now/)
  assert.match(appSource, /App updates are independent of authentication[\s\S]*window\.addEventListener\('sync:app-update-available',[\s\S]*\}, \[\]\)/)
  assert.match(appSource, /announcedHash === FRONTEND_BUILD_HASH/)
  assert.match(appUpdateSource, /if \(!options\.discardUnsaved && hasDirtyWork\(\)\)[\s\S]*flushPendingWorkDrafts\(\)[\s\S]*return 'blocked'/)
  assert.match(appUpdateSource, /BUSINESS_OS_SKIP_WAITING/)
  assert.match(sidebarSource, /restartIntoLatestApp/)
  assert.match(serverPageSource, /t\('sync_center'\)/)
  assert.doesNotMatch(serverPageSource, /encrypted vault|vault unlock|offline mode is enabled/)
  assert.match(serverPageSource, /t\('sync_security_line'\)/)
  assert.match(serverPageSource, /t\('sync_access_advice'\)/)
  const serverPageWords = JSON.parse(fs.readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8'))
  assert.match(serverPageWords.sync_access_advice, /Cloudflare Access/)
})

await runTest('offline security hardening test is part of the utility suite', () => {
  // Since 0a5e836e test:utils runs every tests/*.test.ts through the discovery
  // runner, so this file is in the suite by existing; pin the runner instead.
  assert.match(packageSource, /"test:utils": "node tests\/runTestChain\.ts"/)
})

// The offline customer snapshot is retired with offline mode (R-F1F3 F-11),
// so no device-wide customer copy is downloaded at all any more.
await runTest('no offline customer snapshot downloads a device-wide customer copy', () => {
  assert.equal(fs.existsSync(new URL('../src/api/offlineSnapshotTransport.ts', import.meta.url)), false)
})

if (failed > 0) {
  process.exitCode = 1
}
