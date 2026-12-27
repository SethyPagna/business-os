// Google Drive OAuth connect flow + a one-way backup mirror, for the
// Cloudflare Worker deployment.
//
// Scope note (read this before assuming this is the full legacy
// googleDriveSync service): backend/src/services/googleDriveSync/index.ts
// is a ~1,500-line continuous, bi-directional, per-file mirror with a
// change-watcher and conflict versioning. That is a distinct, sizable
// project on its own. What's implemented here instead, and is genuinely
// real and working end-to-end:
//   - Real OAuth2 connect (authorization code + refresh token), tokens
//     encrypted at rest with lib/secretCrypto.ts and stored in `settings`.
//   - Automatic access-token refresh when expired.
//   - A manual (and cron-triggerable) one-way push: takes the same R2
//     Cloudflare backup snapshot lib/backup.ts already produces, and
//     uploads it into a named folder in the connected Google Drive as an
//     extra off-Cloudflare copy, pruning older Drive copies the same way
//     R2 backups are pruned.
// This gives working "Google Drive sync" (a real off-platform backup
// copy, connect/disconnect, status reporting) without pretending to be a
// full live file-mirror -- flagged explicitly rather than silently scoped
// down.

import type { Env } from '../index'
import { getDb } from './db'
import { encryptSecret, decryptSecret, upgradeLegacySecret } from './secretCrypto'
import { fetchWithin, isTimeLimitError } from './fetchWithin'
import { getPlanLimits } from './planTier'
import {
  DRIVE_STAGED_BACKUP_PREFIX,
  inspectCloudflareBackupStream,
  listCloudflareBackups,
  validateCloudflareBackup,
} from './backup'

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files'
const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files'
export const DRIVE_CALLBACK_PATH = '/api/system/drive-sync/oauth/callback'
export const DRIVE_OAUTH_STATE_TTL_SECONDS = 10 * 60
const DRIVE_OAUTH_MAX_FUTURE_SKEW_MS = 60 * 1000
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'
const DEFAULT_FOLDER_NAME = 'Business OS Sync'
// 10, not 7, since Part 386 -- the user's standing spec is "2 in R2 and
// 10 in Google Drive".
export const DRIVE_BACKUP_KEEP = 10
export const DRIVE_STAGED_BACKUP_KEEP = 2
// Settings key holding the id of the user whose OAuth consent connected the
// current Drive destination (P1-2). Written only by completeDriveOauth and
// cleared by disconnectDrive; lib/driveSyncAuthority.ts re-checks that user's
// grants before every push.
export const DRIVE_SYNC_AUTHORIZED_BY_KEY = 'drive_sync_authorized_by'
// R2's current single-PUT ceiling is 5 GiB minus 5 MiB. Drive staging uses
// one streamed binding PUT, so reject metadata outside that bound before
// opening a remote body.
export const DRIVE_STAGED_BACKUP_MAX_BYTES = (5 * 1024 * 1024 * 1024) - (5 * 1024 * 1024)

// How long a call to Google may take, answer included. A person waits on the
// connect, token and folder calls. A copy may be 5 GiB (the largest staged),
// which passes in ten minutes at 9 MB a second; a queue job is ended after
// fifteen, so ten still leaves time to record what happened.
const DRIVE_WAIT_MS = 15_000
const DRIVE_CALL_MS = 30_000
const DRIVE_TRANSFER_MS = 10 * 60_000
const DRIVE_TIMEOUT_MESSAGE = 'Google did not answer in time. Try again.'

/** The answer's JSON, or {} when it is not JSON. A limit reached while reading is not an empty answer. */
async function answerJson<T>(response: Response): Promise<T> {
  try {
    return await response.json() as T
  } catch (error) {
    if (isTimeLimitError(error)) throw error
    return {} as T
  }
}

/** null when Google did not answer in time. */
async function requestGoogleToken(body: URLSearchParams): Promise<{ ok: boolean; payload: Record<string, unknown> } | null> {
  try {
    const response = await fetchWithin(DRIVE_WAIT_MS, GOOGLE_TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, redirect: 'error' })
    return { ok: response.ok, payload: await answerJson<Record<string, unknown>>(response) }
  } catch (error) {
    if (isTimeLimitError(error)) return null
    throw error
  }
}

function trim(value: unknown): string {
  return String(value ?? '').trim()
}

export type DriveOauthStatePayload = {
  provider: 'google-drive'
  nonce: string
  codeVerifier: string
  createdAt: number
  userId: number
  returnOrigin: string
  returnPath: string
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlDecodeToBytes(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(value.length + ((4 - (value.length % 4)) % 4), '=')
  const binary = atob(padded)
  return Uint8Array.from(binary, (character) => character.charCodeAt(0))
}

function randomBase64Url(byteLength: number): string {
  return base64UrlEncodeBytes(crypto.getRandomValues(new Uint8Array(byteLength)))
}

async function sha256Base64Url(value: string): Promise<string> {
  return base64UrlEncodeBytes(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))
}

async function hmacSignBase64Url(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return base64UrlEncodeBytes(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data))))
}

function timingSafeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false
  let diff = 0
  for (let index = 0; index < left.length; index++) diff |= left.charCodeAt(index) ^ right.charCodeAt(index)
  return diff === 0
}

function driveOauthStateKey(nonce: string): string {
  return `oauth-state:google-drive:${nonce}`
}

// Same key order as lib/googleOauth.ts's getStateSecret: the dedicated
// OAUTH_STATE_SECRET first, the pre-existing fallbacks after it.
function driveOauthStateSecret(env: Env): string {
  return trim(env.OAUTH_STATE_SECRET) || trim(env.AUTH_SESSION_SECRET || env.GOOGLE_DRIVE_CLIENT_SECRET)
}

function normalizeDriveReturnTarget(env: Env, returnOrigin: unknown, returnPath: unknown): { origin: string; path: string; url: string } {
  const admin = new URL(trim(env.BUSINESS_OS_ADMIN_URL))
  const origin = trim(returnOrigin)
  const path = trim(returnPath)
  const safePath = path.startsWith('/') && !path.startsWith('//') ? path : '/?settings=integrations'
  const selectedOrigin = origin === admin.origin ? origin : admin.origin
  return { origin: selectedOrigin, path: safePath, url: `${selectedOrigin}${safePath}` }
}

async function signDriveOauthState(env: Env, payload: DriveOauthStatePayload): Promise<{ state?: string; error?: string }> {
  const secret = driveOauthStateSecret(env)
  if (!secret) return { error: 'Google Drive OAuth state signing is not configured.' }
  const encoded = base64UrlEncodeBytes(new TextEncoder().encode(JSON.stringify(payload)))
  return { state: `${encoded}.${await hmacSignBase64Url(secret, encoded)}` }
}

export async function consumeDriveOauthState(env: Env, state: string | undefined): Promise<{ success: boolean; payload?: DriveOauthStatePayload; error?: string }> {
  const [encoded, signature] = trim(state).split('.')
  const secret = driveOauthStateSecret(env)
  if (!encoded || !signature || !secret) return { success: false, error: 'Invalid Google Drive OAuth state.' }
  const expected = await hmacSignBase64Url(secret, encoded)
  if (!timingSafeEqual(signature, expected)) return { success: false, error: 'Google Drive OAuth state failed verification.' }
  try {
    const payload = JSON.parse(new TextDecoder().decode(base64UrlDecodeToBytes(encoded))) as DriveOauthStatePayload
    const ageMs = Date.now() - Number(payload.createdAt || 0)
    if (payload.provider !== 'google-drive' || !trim(payload.nonce) || !trim(payload.codeVerifier) || !Number(payload.userId)) {
      return { success: false, error: 'Invalid Google Drive OAuth state.' }
    }
    if (ageMs < -DRIVE_OAUTH_MAX_FUTURE_SKEW_MS || ageMs > DRIVE_OAUTH_STATE_TTL_SECONDS * 1000) {
      return { success: false, error: 'Google Drive OAuth state expired. Please connect again.' }
    }
    const remembered = await env.CACHE.get(driveOauthStateKey(payload.nonce))
    if (!remembered || !timingSafeEqual(remembered, signature)) {
      return { success: false, error: 'Google Drive OAuth state was already used or is no longer valid.' }
    }
    await env.CACHE.delete(driveOauthStateKey(payload.nonce))
    return { success: true, payload }
  } catch (_) {
    return { success: false, error: 'Google Drive OAuth state could not be decoded.' }
  }
}

async function getSettings(env: Env, keys: string[]): Promise<Record<string, string>> {
  const db = getDb(env)
  // sql-bound-params: bounded by construction -- every caller passes a
  // fixed, hard-coded list of setting keys.
  const placeholders = keys.map(() => '?').join(',')
  const rows = await db.prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`).all<{ key: string; value: string }>(keys)
  return Object.fromEntries((rows || []).map((r) => [r.key, r.value]))
}

/** False when nothing was saved because the database is being moved (lib/maintenance.ts 'database-move'). */
async function setSettings(env: Env, entries: [string, string][]): Promise<boolean> {
  const db = getDb(env)
  const sql = env.DATABASE_COPY_OPERATOR_TOKEN || env.DB_BACKEND
    ? "INSERT OR REPLACE INTO settings (key, value, updated_at) SELECT @key, @value, CURRENT_TIMESTAMP WHERE NOT EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance' AND CASE WHEN json_valid(value) THEN json_extract(value, '$.mode') END = 'database-move')"
    : 'INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (@key, @value, CURRENT_TIMESTAMP)'
  for (const [key, value] of entries) {
    const result = await db.prepare(sql).run({ key, value })
    if (result?.changes === 0) return false
  }
  return true
}

function getRedirectUri(env: Env): string {
  return trim(env.GOOGLE_DRIVE_REDIRECT_URI) || `${trim(env.BUSINESS_OS_ADMIN_URL).replace(/\/$/, '')}${DRIVE_CALLBACK_PATH}`
}

export type DriveSyncStatus = {
  configured: boolean
  connected: boolean
  status: 'disabled' | 'not_connected' | 'connected' | 'error'
  clientId: string
  folderName: string
  deleteMissing: boolean
  enabled: boolean
  syncIntervalSeconds: number
  maxBackups: number
  hasClientSecret: boolean
  redirectUri: string
  lastSyncedAt: string | null
  lastError: string | null
  accountEmail?: string | null
}

export async function driveSyncStatus(env: Env): Promise<{ item: DriveSyncStatus }> {
  const settings = await getSettings(env, [
    'drive_sync_folder_name', 'drive_sync_delete_missing', 'drive_sync_enabled',
    'drive_sync_interval_seconds', 'drive_sync_refresh_token', 'drive_sync_last_synced_at',
    'drive_sync_last_error', 'drive_sync_account_email',
  ])
  const clientId = trim(env.GOOGLE_DRIVE_CLIENT_ID)
  const connected = !!settings.drive_sync_refresh_token
  return {
    item: {
      configured: !!clientId,
      connected,
      status: settings.drive_sync_enabled === '0' ? 'disabled' : (connected ? 'connected' : 'not_connected'),
      clientId,
      folderName: settings.drive_sync_folder_name || DEFAULT_FOLDER_NAME,
      deleteMissing: settings.drive_sync_delete_missing !== '0',
      enabled: settings.drive_sync_enabled !== '0',
      syncIntervalSeconds: Number(settings.drive_sync_interval_seconds || 21600),
      maxBackups: DRIVE_BACKUP_KEEP,
      hasClientSecret: !!trim(env.GOOGLE_DRIVE_CLIENT_SECRET),
      redirectUri: getRedirectUri(env),
      lastSyncedAt: settings.drive_sync_last_synced_at || null,
      lastError: connected ? (settings.drive_sync_last_error || null) : 'Not connected yet. Use \u201cConnect Google Drive\u201d in Settings.',
      accountEmail: settings.drive_sync_account_email || null,
    },
  }
}

export async function updateDrivePreferences(env: Env, body: Record<string, unknown>): Promise<{ item: DriveSyncStatus }> {
  const interval = Math.min(24 * 60 * 60, Math.max(60 * 60, Math.round(Number(body.syncIntervalSeconds || 21600))))
  await setSettings(env, [
    ['drive_sync_folder_name', String(body.folderName || DEFAULT_FOLDER_NAME)],
    ['drive_sync_delete_missing', body.deleteMissing === false ? '0' : '1'],
    ['drive_sync_enabled', body.enabled === false ? '0' : '1'],
    ['drive_sync_interval_seconds', String(interval)],
  ])
  return driveSyncStatus(env)
}

export async function buildDriveOauthStartUrl(
  env: Env,
  options: { userId: number; returnOrigin?: unknown; returnPath?: unknown },
): Promise<{ success: boolean; error?: string; url?: string }> {
  const clientId = trim(env.GOOGLE_DRIVE_CLIENT_ID)
  if (!clientId) return { success: false, error: 'Google Drive client ID is not configured.' }
  const returnTarget = normalizeDriveReturnTarget(env, options.returnOrigin, options.returnPath)
  const codeVerifier = randomBase64Url(32)
  const payload: DriveOauthStatePayload = {
    provider: 'google-drive',
    nonce: randomBase64Url(16),
    codeVerifier,
    createdAt: Date.now(),
    userId: Number(options.userId || 0),
    returnOrigin: returnTarget.origin,
    returnPath: returnTarget.path,
  }
  if (!payload.userId) return { success: false, error: 'Google Drive OAuth requires an authenticated user.' }
  const signed = await signDriveOauthState(env, payload)
  if (!signed.state) return { success: false, error: signed.error || 'Failed to secure Google Drive OAuth state.' }
  const signature = signed.state.split('.')[1]
  await env.CACHE.put(driveOauthStateKey(payload.nonce), signature, { expirationTtl: DRIVE_OAUTH_STATE_TTL_SECONDS })
  const url = new URL(GOOGLE_AUTH_URL)
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('redirect_uri', getRedirectUri(env))
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', `${DRIVE_SCOPE} openid email`)
  url.searchParams.set('access_type', 'offline')
  url.searchParams.set('prompt', 'consent')
  url.searchParams.set('include_granted_scopes', 'true')
  url.searchParams.set('state', signed.state)
  url.searchParams.set('code_challenge', await sha256Base64Url(codeVerifier))
  url.searchParams.set('code_challenge_method', 'S256')
  return { success: true, url: url.toString() }
}

export async function completeDriveOauth(env: Env, code: string, codeVerifier: string, authorizedByUserId: number): Promise<{ success: boolean; error?: string }> {
  const authorizer = Number(authorizedByUserId || 0)
  if (!Number.isSafeInteger(authorizer) || authorizer <= 0) return { success: false, error: 'Google Drive OAuth requires an authenticated user.' }
  const clientId = trim(env.GOOGLE_DRIVE_CLIENT_ID)
  const clientSecret = trim(env.GOOGLE_DRIVE_CLIENT_SECRET)
  if (!clientId || !clientSecret) return { success: false, error: 'Google Drive OAuth is not configured.' }
  const body = new URLSearchParams()
  body.set('client_id', clientId)
  body.set('client_secret', clientSecret)
  body.set('code', code)
  body.set('grant_type', 'authorization_code')
  body.set('redirect_uri', getRedirectUri(env))
  body.set('code_verifier', trim(codeVerifier))
  const answer = await requestGoogleToken(body)
  if (!answer) return { success: false, error: DRIVE_TIMEOUT_MESSAGE }
  const { payload } = answer
  if (!answer.ok || !payload.refresh_token) {
    return { success: false, error: String(payload.error_description || payload.error || 'Google did not return a refresh token (try disconnecting Drive access at myaccount.google.com/permissions and reconnecting so Google issues a fresh one).') }
  }
  let accountEmail: string | null = null
  try {
    const infoRes = await fetchWithin(DRIVE_WAIT_MS, 'https://openidconnect.googleapis.com/v1/userinfo', { headers: { Authorization: `Bearer ${payload.access_token}` } })
    const info = await infoRes.json().catch(() => ({} as Record<string, unknown>)) as Record<string, unknown>
    accountEmail = trim(info.email) || null
  } catch (_) { /* non-fatal */ }

  // encryptSecret refuses (throws) without APP_ENCRYPTION_KEY rather than
  // storing the long-lived refresh token in plaintext. Return that as the
  // callback's error so the owner sees what to set, not a generic 500.
  let refreshTokenEnc: string
  let accessTokenEnc: string
  try {
    refreshTokenEnc = await encryptSecret(String(payload.refresh_token), env.APP_ENCRYPTION_KEY)
    accessTokenEnc = await encryptSecret(String(payload.access_token || ''), env.APP_ENCRYPTION_KEY)
  } catch (error) {
    return { success: false, error: (error as Error)?.message || 'Could not encrypt the Google Drive token.' }
  }
  const expiresAt = new Date(Date.now() + (Number(payload.expires_in || 3600) * 1000)).toISOString()
  const saved = await setSettings(env, [
    ['drive_sync_refresh_token', refreshTokenEnc],
    ['drive_sync_access_token', accessTokenEnc],
    ['drive_sync_access_token_expires_at', expiresAt],
    ['drive_sync_account_email', accountEmail || ''],
    ['drive_sync_last_error', ''],
    [DRIVE_SYNC_AUTHORIZED_BY_KEY, String(authorizer)],
  ])
  return saved ? { success: true } : { success: false, error: 'Database is moving. Try again in a few minutes.' }
}

// Lets the queue worker and the cron path surface a refusal in the status
// panel the same way a failed upload does.
export async function recordDriveSyncError(env: Env, message: string): Promise<void> {
  await setSettings(env, [['drive_sync_last_error', message]])
}

export async function disconnectDrive(env: Env): Promise<void> {
  await setSettings(env, [
    ['drive_sync_refresh_token', ''],
    ['drive_sync_access_token', ''],
    ['drive_sync_access_token_expires_at', ''],
    ['drive_sync_account_email', ''],
    ['drive_sync_folder_id', ''],
    ['drive_sync_last_backup_key', ''],
    ['drive_sync_last_checked_at', ''],
    [DRIVE_SYNC_AUTHORIZED_BY_KEY, ''],
  ])
}

async function getValidAccessToken(env: Env): Promise<{ token: string } | { error: string }> {
  const settings = await getSettings(env, ['drive_sync_refresh_token', 'drive_sync_access_token', 'drive_sync_access_token_expires_at'])
  const refreshTokenEnc = settings.drive_sync_refresh_token
  if (!refreshTokenEnc) return { error: 'Google Drive is not connected.' }

  const expiresAt = settings.drive_sync_access_token_expires_at ? new Date(settings.drive_sync_access_token_expires_at).getTime() : 0
  if (expiresAt > Date.now() + 60_000 && settings.drive_sync_access_token) {
    const token = await decryptSecret(settings.drive_sync_access_token, env.APP_ENCRYPTION_KEY)
    if (token) return { token }
  }

  const refreshToken = await decryptSecret(refreshTokenEnc, env.APP_ENCRYPTION_KEY)
  const clientId = trim(env.GOOGLE_DRIVE_CLIENT_ID)
  const clientSecret = trim(env.GOOGLE_DRIVE_CLIENT_SECRET)
  // Stored but unreadable: encrypted under an APP_ENCRYPTION_KEY that is now
  // unset or different. Reconnecting stores a token under the current key.
  if (!refreshToken) return { error: 'The saved Google Drive token cannot be read (APP_ENCRYPTION_KEY missing or changed). Reconnect Google Drive.' }
  if (!clientId || !clientSecret) return { error: 'Google Drive OAuth is not configured.' }

  const body = new URLSearchParams()
  body.set('client_id', clientId)
  body.set('client_secret', clientSecret)
  body.set('refresh_token', refreshToken)
  body.set('grant_type', 'refresh_token')
  const answer = await requestGoogleToken(body)
  if (!answer) {
    await setSettings(env, [['drive_sync_last_error', DRIVE_TIMEOUT_MESSAGE]])
    return { error: DRIVE_TIMEOUT_MESSAGE }
  }
  const { payload } = answer
  if (!answer.ok || !payload.access_token) {
    const message = String(payload.error_description || payload.error || 'Failed to refresh Google Drive access token.')
    await setSettings(env, [['drive_sync_last_error', message]])
    return { error: message }
  }
  // Caching the short-lived access token is an optimisation. Without
  // APP_ENCRYPTION_KEY encryptSecret refuses to write it, and that must not
  // brick the backup of a deployment connected before the key existed: use
  // the fresh token for this run and cache nothing (the next run refreshes).
  let accessTokenEnc: string | null = null
  try {
    accessTokenEnc = await encryptSecret(String(payload.access_token), env.APP_ENCRYPTION_KEY)
  } catch (_) {
    accessTokenEnc = null
  }
  if (accessTokenEnc === null) return { token: String(payload.access_token) }
  const newExpiresAt = new Date(Date.now() + (Number(payload.expires_in || 3600) * 1000)).toISOString()
  const updates: [string, string][] = [
    ['drive_sync_access_token', accessTokenEnc],
    ['drive_sync_access_token_expires_at', newExpiresAt],
  ]
  // A refresh token stored in plaintext before the key was set is otherwise
  // never rewritten (it is only written on connect); re-encrypt it now.
  const upgradedRefreshToken = await upgradeLegacySecret(refreshTokenEnc, env.APP_ENCRYPTION_KEY)
  if (upgradedRefreshToken) updates.push(['drive_sync_refresh_token', upgradedRefreshToken])
  await setSettings(env, updates)
  return { token: String(payload.access_token) }
}

async function ensureFolder(token: string, folderName: string, existingFolderId: string): Promise<string> {
  if (existingFolderId) return existingFolderId
  const query = encodeURIComponent(`name = '${folderName.replace(/'/g, "\\'")}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`)
  const searchRes = await fetchWithin(DRIVE_WAIT_MS, `${DRIVE_FILES_URL}?q=${query}&fields=files(id,name)`, { headers: { Authorization: `Bearer ${token}` } })
  const searchPayload = await answerJson<{ files?: { id: string }[] }>(searchRes)
  if (searchPayload.files && searchPayload.files.length) return searchPayload.files[0].id

  const createRes = await fetchWithin(DRIVE_WAIT_MS, DRIVE_FILES_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: folderName, mimeType: 'application/vnd.google-apps.folder' }),
  })
  const created = await answerJson<{ id?: string }>(createRes)
  if (!created.id) throw new Error('Failed to create Google Drive sync folder.')
  return created.id
}

// Pushes the most recent Cloudflare (R2) backup snapshot into the
// connected Google Drive account as an extra off-platform copy, pruning
// older Drive copies beyond `maxBackups`. The HTTP and scheduled paths enqueue
// this work through lib/driveSyncQueue.ts; this function is the queue worker's
// idempotent upload operation and remains directly callable in focused tests.
export async function pushBackupToDrive(env: Env): Promise<{ success: boolean; error?: string; fileId?: string; fileName?: string }> {
  const tokenResult = await getValidAccessToken(env)
  if ('error' in tokenResult) return { success: false, error: tokenResult.error }
  const token = tokenResult.token

  const settings = await getSettings(env, ['drive_sync_folder_name', 'drive_sync_folder_id', 'drive_sync_account_email'])
  const folderName = settings.drive_sync_folder_name || DEFAULT_FOLDER_NAME

  try {
    const folderId = await ensureFolder(token, folderName, settings.drive_sync_folder_id || '')
    await setSettings(env, [['drive_sync_folder_id', folderId]])

    // Mirror the newest already-finalized R2 backup. Drive sync used to call
    // createCloudflareBackup() again, doubling backup work/storage and racing
    // R2's own retention. A copying/partial/failed set is never eligible.
    const backups = await listCloudflareBackups(env)
    const { backup, skippedStale } = driveMirrorChoice(backups, driveMirrorLimits(env))
    if (!backup) throw new Error('No finalized R2 backup is available to mirror yet.')
    const fileName = backup.name || `backup-${Date.now()}.json`
    const mark = driveShopMark(env)
    const ownBackups = new Map(backups.map((item) => [item.key, item.size]))
    const existingFiles = await listDriveBackups(token, folderId)
    const existing = existingFiles.find((file) => file.appProperties?.backupKey === backup.key && file.appProperties?.status === 'finalized' && driveCopyShop(file, mark, ownBackups) === 'this'
      && sameSize(file, backup.size))
    if (existing) {
      await pruneDriveBackups(token, existingFiles, DRIVE_BACKUP_KEEP, mark, ownBackups)
      await setSettings(env, [['drive_sync_last_synced_at', new Date().toISOString()], ['drive_sync_last_backup_key', driveSyncMarker(settings.drive_sync_account_email, folderId, backup.key)], ['drive_sync_last_error', driveStaleSkipMessage(skippedStale, backup)]])
      return { success: true, fileId: existing.id, fileName }
    }

    const object = await env.ASSETS.get(backup.key)
    if (!object?.body) throw new Error('The finalized R2 backup could not be streamed.')
    // A gzip manifest is mirrored as stored (no CPU, a fraction of the Drive quota). Its Drive copy is named and typed for
    // what it is, so a human downloading it gets a .json.gz that opens as one. Staging accepts both forms.
    const gzipped = object.customMetadata?.encoding === 'gzip'
    const driveFileName = gzipped ? driveGzipFileName(fileName) : fileName
    const driveContentType = gzipped ? DRIVE_GZIP_MIME : DRIVE_JSON_MIME

    const metadata = {
      name: driveFileName,
      parents: [folderId],
      appProperties: {
        businessOsBackup: 'true',
        backupKey: backup.key,
        status: 'finalized',
        ...(mark ? { shop: mark } : {}),
      },
    }
    const initRes = await fetchWithin(DRIVE_CALL_MS, `${DRIVE_UPLOAD_URL}?uploadType=resumable&fields=id,name,size,appProperties`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': driveContentType,
        'X-Upload-Content-Length': String(object.size),
      },
      body: JSON.stringify(metadata),
    })
    const sessionUrl = initRes.headers.get('location') || ''
    if (!initRes.ok || !isTrustedDriveUploadSession(sessionUrl)) {
      throw new Error('Google Drive did not return a trusted resumable upload session.')
    }
    // An upload cut off here may still have arrived: the next try finds it by backupKey.
    const uploadRes = await fetchWithin(DRIVE_TRANSFER_MS, sessionUrl, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': driveContentType,
        'Content-Length': String(object.size),
      },
      body: object.body,
    })
    const uploaded = await answerJson<{ id?: string; size?: string; error?: unknown }>(uploadRes)
    if (!uploadRes.ok || !uploaded.id) throw new Error(typeof uploaded.error === 'string' ? uploaded.error : 'Google Drive upload failed.')
    if (uploaded.size && Number(uploaded.size) !== object.size) throw new Error('Google Drive upload size verification failed.')

    await pruneDriveBackups(token, [{ id: uploaded.id, size: String(object.size), mimeType: driveContentType, appProperties: metadata.appProperties }, ...existingFiles], DRIVE_BACKUP_KEEP, mark, ownBackups)
    await setSettings(env, [['drive_sync_last_synced_at', new Date().toISOString()], ['drive_sync_last_backup_key', driveSyncMarker(settings.drive_sync_account_email, folderId, backup.key)], ['drive_sync_last_error', driveStaleSkipMessage(skippedStale, backup)]])
    return { success: true, fileId: uploaded.id, fileName: driveFileName }
  } catch (error) {
    const message = isTimeLimitError(error) ? DRIVE_TIMEOUT_MESSAGE : error instanceof Error ? error.message : 'Google Drive sync failed.'
    await setSettings(env, [['drive_sync_last_error', message]])
    return { success: false, error: message }
  }
}

const DRIVE_JSON_MIME = 'application/json'
const DRIVE_GZIP_MIME = 'application/gzip'
// Drive may report either registered name for a gzip file.
const isGzipMime = (mime: unknown) => mime === DRIVE_GZIP_MIME || mime === 'application/x-gzip'

/** <name>.json -> <name>.json.gz (a name already ending .gz is kept). */
export function driveGzipFileName(name: string): string {
  return /\.gz$/i.test(name) ? name : `${name}${/\.json$/i.test(name) ? '' : '.json'}.gz`
}

/** The two forms a Drive backup copy can take: plain JSON (older copies) and a gzip manifest. */
export function isDriveBackupFile(file: { name?: string; mimeType?: string }): boolean {
  const name = String(file.name || '').trim().toLowerCase()
  return (name.endsWith('.json') && file.mimeType === DRIVE_JSON_MIME) || (name.endsWith('.json.gz') && isGzipMime(file.mimeType))
}

export function isTrustedDriveUploadSession(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && (url.hostname === 'www.googleapis.com' || url.hostname.endsWith('.googleapis.com'))
  } catch {
    return false
  }
}

// Called from index.ts's `scheduled()` cron handler (the 15-minute rotating cron; the backup it pushes comes from the heavy cron,
// maybeRunScheduledBackup in lib/backup.ts, daily after close). The legacy Docker
// backend ran a real setInterval loop checking every 30s whether
// `syncIntervalSeconds` had elapsed since the last Drive sync; Workers have
// no persistent timers, so this checks on each cron tick instead. That's
// coarser than the old 30s poll, but the Settings UI already only offers
// interval choices of 1h+ (`updateDrivePreferences` clamps to
// 3600-86400s), and the underlying Cloudflare backup this pushes to Drive
// is itself only refreshed on the same rotating cron -- so nothing is lost by
// checking due-ness at cron granularity instead of continuously.
//
// `driveSyncScheduleDue` is intentionally separate from executing the upload:
// index.ts can evaluate due-ness on cron and enqueue the expensive network/R2
// work instead of holding the scheduled handler open for the full transfer.
export async function driveSyncScheduleDue(env: Env): Promise<{ due: boolean; reason?: string }> {
  const settings = await getSettings(env, [
    'drive_sync_enabled', 'drive_sync_refresh_token', 'drive_sync_last_synced_at', 'drive_sync_last_checked_at', 'drive_sync_interval_seconds',
  ])
  if (settings.drive_sync_enabled === '0') return { due: false, reason: 'disabled' }
  if (!settings.drive_sync_refresh_token) return { due: false, reason: 'not-connected' }

  const intervalSeconds = Math.min(24 * 60 * 60, Math.max(60 * 60, Number(settings.drive_sync_interval_seconds || 21600)))
  // A visit that found nothing new (driveSyncHasNewBackup) counts as a check: the interval runs from the newest of the
  // last upload and the last check, so an already-mirrored backup is not re-listed on every rotation visit.
  const lastSyncedMs = Math.max(
    settings.drive_sync_last_synced_at ? Date.parse(settings.drive_sync_last_synced_at) || 0 : 0,
    settings.drive_sync_last_checked_at ? Date.parse(settings.drive_sync_last_checked_at) || 0 : 0,
  )
  if (lastSyncedMs && (Date.now() - lastSyncedMs) < intervalSeconds * 1000) {
    return { due: false, reason: 'not-due' }
  }

  return { due: true }
}

/**
 * The backup Drive mirrors: the newest FINALIZED one that is not a section backup. A reset's or repair's pre-backup (a few
 * tables, no assets) is newer than the nightly full set after any late repair, and mirroring it would leave Drive's off-site
 * copy partial and use up its 10 slots. Both selectors (the upload and the already-has-it check) share this one predicate,
 * so the skip marker always names the backup that would be uploaded.
 */
export type DriveMirrorLimits = { staleMirrorHours: number; nowMs: number }
type MirrorCandidate = { finalized: boolean; scope?: 'full' | 'section' | null; manifestAssetsCurrent?: boolean; uploaded?: string | null }

/**
 * Which backup Drive should hold, and which newer one it passed over. A set whose manifest lists older versions than it
 * copied would give a Drive-only restore the wrong images, so it is skipped while a current set is fresh enough. When the
 * newest current set is older than `staleMirrorHours` (or none exists), the stale set is mirrored instead: a day without
 * the newest database off-site costs more than a few image versions. Without limits the stale set is always skipped.
 */
export function driveMirrorChoice<T extends MirrorCandidate>(backups: readonly T[], limits?: DriveMirrorLimits): { backup?: T; skippedStale?: T } {
  const candidates = backups.filter((item) => item.finalized && item.scope !== 'section')
  const head = candidates[0]
  if (!head) return {}
  if (head.manifestAssetsCurrent !== false) return { backup: head }
  const current = candidates.find((item) => item.manifestAssetsCurrent !== false)
  if (!limits) return current ? { backup: current, skippedStale: head } : {}
  const uploadedMs = current?.uploaded ? Date.parse(current.uploaded) : NaN
  const currentIsOld = !current || (Number.isFinite(uploadedMs) && limits.nowMs - uploadedMs > limits.staleMirrorHours * 3600_000)
  return currentIsOld ? { backup: head } : { backup: current, skippedStale: head }
}

export function newestMirrorableBackup<T extends MirrorCandidate>(backups: readonly T[], limits?: DriveMirrorLimits): T | undefined {
  return driveMirrorChoice(backups, limits).backup
}

const driveMirrorLimits = (env: Env): DriveMirrorLimits => ({ staleMirrorHours: getPlanLimits(env).driveStaleMirrorHours, nowMs: Date.now() })

/** The visible sync status when a newer set was passed over (shown as the Drive "last error" on the Backup page). */
export function driveStaleSkipMessage(skipped: { name?: string } | undefined, held: { name?: string }): string {
  return skipped ? `The newest backup (${skipped.name || 'unnamed'}) was not copied to Google Drive because its image list is out of date. Drive keeps ${held.name || 'the previous backup'}.` : ''
}

/**
 * What `drive_sync_last_backup_key` holds: the backup Drive was given AND where (connected account + folder id). A different
 * account or folder never matches, so a new destination gets the newest backup at once instead of waiting for the next one.
 * (Disconnect also clears it.)
 */
export function driveSyncMarker(accountEmail: unknown, folderId: unknown, backupKey: string): string {
  return `${trim(accountEmail)}|${trim(folderId)}|${backupKey}`
}

/**
 * Is there a finalized R2 backup Drive has not been given yet? The scheduled Drive sync runs on its own interval
 * (6 h by default) but the backup is daily, so most visits would find the same backup already mirrored. pushBackupToDrive
 * never re-uploads it (it finds the tagged Drive file), but reaching that point still costs a queue job, a token check, a
 * Drive folder listing and several settings writes. This answers from one settings read and one R2 listing instead.
 * `drive_sync_last_backup_key` is written by pushBackupToDrive after every successful sync. The Backup screen's manual
 * "Sync now" does not consult this and always goes through pushBackupToDrive.
 */
export async function driveSyncHasNewBackup(env: Env): Promise<{ new: boolean; reason?: 'no-finalized-backup' | 'already-synced' | 'skipped-stale'; backupKey?: string }> {
  const { backup: newest, skippedStale } = driveMirrorChoice(await listCloudflareBackups(env), driveMirrorLimits(env))
  // Nothing to upload: record that the check happened (not a sync: the Backup screen's "last synced" stays the last upload).
  const checked = () => setSettings(env, [['drive_sync_last_checked_at', new Date().toISOString()]])
  if (!newest) { await checked(); return { new: false, reason: 'no-finalized-backup' } }
  const settings = await getSettings(env, ['drive_sync_last_backup_key', 'drive_sync_account_email', 'drive_sync_folder_id'])
  if (settings.drive_sync_last_backup_key === driveSyncMarker(settings.drive_sync_account_email, settings.drive_sync_folder_id, newest.key)) {
    await checked()
    // Drive holds an older current set because a newer one was passed over: say so instead of reporting it as up to date.
    if (skippedStale) { await setSettings(env, [['drive_sync_last_error', driveStaleSkipMessage(skippedStale, newest)]]); return { new: false, reason: 'skipped-stale', backupKey: newest.key } }
    return { new: false, reason: 'already-synced', backupKey: newest.key }
  }
  return { new: true, backupKey: newest.key }
}

type DriveBackupFile = {
  id: string
  name?: string
  createdTime?: string
  size?: string
  mimeType?: string
  md5Checksum?: string
  appProperties?: Record<string, string>
}

// Which shop a copy belongs to. Two shops may connect one Google account and so
// share the folder. The staff address is the mark: every shop must set it,
// releases keep it, no two shops have the same one and it is no secret.
export function driveShopMark(env: Env): string {
  // Drive takes 124 bytes for a property's name and value together.
  try { return new URL(trim(env.BUSINESS_OS_ADMIN_URL)).hostname.slice(0, 120) } catch { return '' }
}

export type DriveCopyShop = 'this' | 'other' | 'unknown'

/** Backup key to size, as our own storage lists them. */
type OwnBackups = ReadonlyMap<string, number>

// The copy is the stored backup byte for byte.
const sameSize = (file: DriveBackupFile, size: number | undefined) => !file.size || Number(file.size) === size

// A copy made before the marks is ours while our own storage lists its backup: two shops can make one in the same second, so
// the name alone does not say it.
function driveCopyShop(file: DriveBackupFile, mark: string, ownBackups: OwnBackups): DriveCopyShop {
  const marked = trim(file.appProperties?.shop)
  if (marked) return marked === mark ? 'this' : 'other'
  const key = trim(file.appProperties?.backupKey)
  return ownBackups.has(key) && sameSize(file, ownBackups.get(key)) ? 'this' : 'unknown'
}

async function listDriveBackups(token: string, folderId: string): Promise<DriveBackupFile[]> {
  // Only files created and tagged by this app are eligible, never a person's
  // own files in the folder. Every result page is followed.
  const files: DriveBackupFile[] = []
  let pageToken = ''
  do {
    const url = new URL(DRIVE_FILES_URL)
    url.searchParams.set('q', `'${folderId}' in parents and trashed = false and appProperties has { key='businessOsBackup' and value='true' }`)
    url.searchParams.set('fields', 'nextPageToken,files(id,name,createdTime,size,mimeType,md5Checksum,appProperties)')
    url.searchParams.set('orderBy', 'createdTime desc')
    url.searchParams.set('pageSize', '1000')
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const listRes = await fetchWithin(DRIVE_CALL_MS, url.toString(), { headers: { Authorization: `Bearer ${token}` }, redirect: 'error' })
    if (!listRes.ok) throw new Error('Failed to list Google Drive backups for retention.')
    const listed = await answerJson<{ files?: DriveBackupFile[]; nextPageToken?: string }>(listRes)
    files.push(...(listed.files || []))
    pageToken = String(listed.nextPageToken || '')
  } while (pageToken)
  return files
}

export type DriveRestoreStageResult = {
  success: true
  backupKey: string
  driveFileId: string
  driveFileName: string
  originalBackupKey: string
  shop: DriveCopyShop
  size: number
  reused: boolean
  manifestOnly: true
  validation: Awaited<ReturnType<typeof validateCloudflareBackup>>
}

function stableDriveStageKey(fileId: string): string {
  const safeId = fileId.replace(/[^a-zA-Z0-9_-]/g, '')
  if (!safeId) throw new Error('Google Drive returned an invalid backup file id.')
  return `${DRIVE_STAGED_BACKUP_PREFIX}${safeId}.json`
}

async function pruneDriveRestoreStages(env: Env, keep = DRIVE_STAGED_BACKUP_KEEP): Promise<void> {
  const objects: R2Object[] = []
  let cursor: string | undefined
  do {
    const page = await env.ASSETS.list({ prefix: DRIVE_STAGED_BACKUP_PREFIX, cursor, limit: 1000 })
    objects.push(...(page.objects || []))
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  objects.sort((left, right) => right.uploaded.getTime() - left.uploaded.getTime())
  const stale = objects.slice(Math.max(0, keep)).map((object) => object.key)
  for (let offset = 0; offset < stale.length; offset += 1000) {
    await env.ASSETS.delete(stale.slice(offset, offset + 1000))
  }
}

export type DriveCopyChoice = { id: string; name: string; createdTime: string; size: number; shop: DriveCopyShop }

/** No copy was taken: a person picks one of `files` and asks again with its id. */
export class DriveCopyChoiceNeeded extends Error {
  readonly code = 'drive_copy_choice_needed'
  readonly files: DriveCopyChoice[]
  constructor(message: string, files: DriveCopyChoice[]) {
    super(message)
    this.files = files
  }
}

// The newest copy is taken by itself only when it is this shop's and at least
// this share of every older one: a new or emptied shop uploads a small backup
// on top of the real ones.
const DRIVE_MUCH_SMALLER_SHARE = 0.5

// A backup packs to between a fifth and a twentieth of its plain text, so a packed and a plain copy are only told apart when no
// packing could explain the difference.
function isMuchSmaller(file: DriveBackupFile, other: DriveBackupFile): boolean {
  const packed = isGzipMime(file.mimeType)
  const otherPacked = isGzipMime(other.mimeType)
  const atMost = Number(file.size || 0) * (packed && !otherPacked ? 20 : 1)
  const atLeast = Number(other.size || 0) * (otherPacked && !packed ? 5 : 1)
  return atMost < atLeast * DRIVE_MUCH_SMALLER_SHARE
}

function chooseDriveCopy(files: DriveBackupFile[], fileId: string, mark: string, ownBackups: OwnBackups): DriveBackupFile {
  const copies = files.filter((candidate) => {
    const properties = candidate.appProperties || {}
    return properties.businessOsBackup === 'true'
      && properties.status === 'finalized'
      && properties.backupKey?.startsWith('backups/cloudflare/')
      && !properties.backupKey?.startsWith(DRIVE_STAGED_BACKUP_PREFIX)
      && isDriveBackupFile(candidate)
  })
  if (!copies.length) throw new Error('No finalized app-owned Google Drive backup is available to stage.')
  if (fileId) {
    const chosen = copies.find((candidate) => candidate.id === fileId)
    if (!chosen) throw new Error('That copy is no longer in the Google Drive folder.')
    return chosen
  }
  const [newest, ...older] = copies
  const ours = driveCopyShop(newest, mark, ownBackups) === 'this'
  const muchSmaller = older.some((candidate) => driveCopyShop(candidate, mark, ownBackups) !== 'other' && isMuchSmaller(newest, candidate))
  if (ours && !muchSmaller) return newest
  const why = ours ? 'is much smaller than an older one' : 'is not marked as this shop\u2019s'
  throw new DriveCopyChoiceNeeded(
    `The newest copy in Google Drive (${trim(newest.name)}) ${why}, so nothing was prepared. Choose which copy to prepare.`,
    copies.slice(0, 30).map((candidate) => ({
      id: candidate.id,
      name: trim(candidate.name),
      createdTime: trim(candidate.createdTime),
      size: Number(candidate.size || 0),
      shop: driveCopyShop(candidate, mark, ownBackups),
    })),
  )
}

/**
 * Downloads one finalized blob tagged by this OAuth app (the newest, or the one
 * a person chose by `fileId`), streams it into a non-retention R2 staging key,
 * and validates the complete JSON structure in parallel. It never writes D1 or
 * invokes restore.
 */
export async function stageLatestDriveBackupToR2(env: Env, options: { fileId?: string } = {}): Promise<DriveRestoreStageResult> {
  try {
    return await stageDriveCopy(env, options)
  } catch (error) {
    throw isTimeLimitError(error) ? new Error(DRIVE_TIMEOUT_MESSAGE) : error
  }
}

async function stageDriveCopy(env: Env, options: { fileId?: string }): Promise<DriveRestoreStageResult> {
  const tokenResult = await getValidAccessToken(env)
  if ('error' in tokenResult) throw new Error(tokenResult.error)
  const settings = await getSettings(env, ['drive_sync_folder_id'])
  const folderId = trim(settings.drive_sync_folder_id)
  if (!folderId) throw new Error('No app-owned Google Drive backup folder is registered. Run Drive sync first.')

  const files = await listDriveBackups(tokenResult.token, folderId)
  const ownBackups = new Map((await listCloudflareBackups(env)).map((item) => [item.key, item.size]))
  const file = chooseDriveCopy(files, trim(options.fileId), driveShopMark(env), ownBackups)
  const shop = driveCopyShop(file, driveShopMark(env), ownBackups)

  const size = Number(file.size || 0)
  if (!Number.isSafeInteger(size) || size <= 0 || size > DRIVE_STAGED_BACKUP_MAX_BYTES) {
    throw new Error('The Google Drive backup size is missing or exceeds the safe R2 single-upload limit.')
  }
  const md5 = trim(file.md5Checksum).toLowerCase()
  if (!/^[a-f0-9]{32}$/.test(md5)) throw new Error('The Google Drive backup is missing a valid content checksum.')

  const backupKey = stableDriveStageKey(file.id)
  const existing = await env.ASSETS.head(backupKey)
  if (existing
    && existing.size === size
    && existing.customMetadata?.source === 'google-drive-stage'
    && existing.customMetadata?.driveFileId === file.id
    && existing.customMetadata?.driveMd5 === md5) {
    try {
      const validation = await validateCloudflareBackup(env, backupKey)
      await pruneDriveRestoreStages(env)
      return {
        success: true,
        backupKey,
        driveFileId: file.id,
        driveFileName: trim(file.name),
        originalBackupKey: String(file.appProperties?.backupKey || ''),
        shop,
        size,
        reused: true,
        manifestOnly: true,
        validation,
      }
    } catch (_) {
      // Matching metadata is not enough if the object was ever corrupted.
      // Remove it and rebuild from the checksum-bound Drive source below.
      await env.ASSETS.delete(backupKey)
    }
  }

  const downloadUrl = new URL(`${DRIVE_FILES_URL}/${encodeURIComponent(file.id)}`)
  downloadUrl.searchParams.set('alt', 'media')
  downloadUrl.searchParams.set('supportsAllDrives', 'true')
  const response = await fetchWithin(DRIVE_TRANSFER_MS, downloadUrl.toString(), {
    headers: { Authorization: `Bearer ${tokenResult.token}` },
    redirect: 'error',
  })
  if (!response.ok || !response.body) throw new Error(`Google Drive backup download failed (${response.status}).`)
  // The download must be the type the app-owned file was listed with (plain JSON or a gzip manifest), nothing else.
  const downloadType = (response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase()
  if (downloadType !== file.mimeType && !(isGzipMime(file.mimeType) && isGzipMime(downloadType))) {
    throw new Error('Google Drive returned an unexpected backup content type.')
  }
  const responseLength = response.headers.get('content-length')
  if (responseLength && Number(responseLength) !== size) throw new Error('Google Drive backup size changed before download.')

  const [r2Body, validationBody] = response.body.tee()
  const storedMetadata = {
    format: 'business-os-cloudflare-backup',
    source: 'google-drive-stage',
    driveFileId: file.id,
    driveBackupKey: String(file.appProperties?.backupKey || ''),
    driveMd5: md5,
    stagedAt: new Date().toISOString(),
  }
  const [putResult, inspectionResult] = await Promise.allSettled([
    env.ASSETS.put(backupKey, r2Body, {
      httpMetadata: { contentType: isGzipMime(file.mimeType) ? DRIVE_GZIP_MIME : 'application/json; charset=utf-8' },
      customMetadata: storedMetadata,
      md5,
    }),
    inspectCloudflareBackupStream(validationBody),
  ])
  const stored = putResult.status === 'fulfilled' ? putResult.value : null
  if (putResult.status === 'rejected' || inspectionResult.status === 'rejected' || !stored || stored.size !== size) {
    await env.ASSETS.delete(backupKey)
    if (inspectionResult.status === 'rejected') throw inspectionResult.reason
    if (putResult.status === 'rejected') throw putResult.reason
    throw new Error('The staged R2 backup failed size verification.')
  }
  let validation: Awaited<ReturnType<typeof validateCloudflareBackup>>
  try {
    validation = await validateCloudflareBackup(env, backupKey)
  } catch (error) {
    await env.ASSETS.delete(backupKey)
    throw error
  }
  await pruneDriveRestoreStages(env)
  return {
    success: true,
    backupKey,
    driveFileId: file.id,
    driveFileName: trim(file.name),
    originalBackupKey: String(file.appProperties?.backupKey || ''),
    shop,
    size,
    reused: false,
    manifestOnly: true,
    validation,
  }
}

// Only this shop's copies count and only they leave, to Drive's bin (kept
// there for 30 days), never deleted outright. An emptied shop uploads small
// copies every night: the newest few that are much larger than tonight's stay.
const DRIVE_LARGER_KEEP = 3
async function pruneDriveBackups(token: string, files: DriveBackupFile[], keep: number, mark: string, ownBackups: OwnBackups): Promise<void> {
  const ours = files.filter((file) => file.appProperties?.businessOsBackup === 'true' && file.appProperties?.status === 'finalized'
    && driveCopyShop(file, mark, ownBackups) === 'this')
  // One backup is one copy: a retry can overlap an upload that Drive finished late.
  const seen = new Set<string>()
  const single: DriveBackupFile[] = []
  const spare: DriveBackupFile[] = []
  for (const file of ours) {
    const key = trim(file.appProperties?.backupKey)
    if (key && seen.has(key)) spare.push(file)
    else single.push(file)
    seen.add(key)
  }
  const larger = single.filter((file) => isMuchSmaller(single[0], file)).slice(0, DRIVE_LARGER_KEEP)
  for (const file of [...single.slice(Math.max(0, keep)).filter((candidate) => !larger.includes(candidate)), ...spare]) {
    const response = await fetchWithin(DRIVE_CALL_MS, `${DRIVE_FILES_URL}/${encodeURIComponent(file.id)}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    })
    if (!response.ok && response.status !== 404) throw new Error(`Failed to prune Google Drive backup ${file.id}.`)
  }
}
