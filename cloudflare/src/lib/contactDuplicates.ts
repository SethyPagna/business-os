import type { D1Compat } from './db'
import { parseAllStoredContactOptions, parseStoredContactOptions, serializeContactOptions, type ContactOptionMode } from './contactOptions'
import { canonicalizePhone, foldPhoneDigits } from './phone'
import { buildInClause, chunkForBinding } from './sqlBinding'

// Duplicate detection for customers/suppliers/delivery_contacts, backing
// the rule these three tables now share: name, phone, and (customers
// only) membership_number should each identify one real contact -- a
// contact CAN carry multiple phone numbers (its primary `phone` column
// plus up to CONTACT_OPTION_LIMIT secondary phones on its Contact Options,
// see contactOptions.ts), but any single phone value may only ever belong
// to one contact record. membership_number uniqueness already lives in
// routes/contacts.ts (generateMembershipNumber/its POST+PUT checks) --
// this file is the phone/name half.
//
// Three severities, worst first:
//  - phone_conflict: the hard violation this feature exists to catch --
//    a phone already belongs to a DIFFERENTLY-named contact. Always
//    blocking.
//  - exact_match: same normalized name AND a shared phone -- almost
//    certainly the same real-world contact being entered a second time.
//    Blocking unless the caller explicitly confirms (see routes/
//    contacts.ts's `confirmDuplicate` body flag).
//  - name_only: same normalized name, no phone overlap -- could genuinely
//    be two different people who happen to share a name (common with
//    Khmer given names in particular). Never blocking, flagged for a
//    human glance only.

export type ContactDuplicateSeverity = 'phone_conflict' | 'exact_match' | 'name_only'

export type ContactDuplicateMatch = {
  id: number
  name: string
  phone: string | null
  membershipNumber: string | null
  matchedPhone: string | null
  severity: ContactDuplicateSeverity
  version: string
}

export type ContactDuplicateCandidateRow = {
  id: number
  name: string | null
  phone: string | null
  address: string | null
  membership_number?: string | null
  phone_normalized?: string | null
  updated_at?: string | null
}

export type ContactDuplicateTable = 'customers' | 'suppliers' | 'delivery_contacts'

export type ContactDuplicateCandidateVersion = { id: number; version: string }

export type ContactDuplicateCandidateSnapshot = {
  id: number
  name: string | null
  phone: string | null
  address: string | null
  updated_at: string | null
  phone_normalized?: string | null
  membership_number?: string | null
}

export type ContactDuplicateReview = {
  candidateIds: number[]
  candidateVersions: ContactDuplicateCandidateVersion[]
  fingerprint: string
}

export type ContactDuplicateCreateSeparateDecision = ContactDuplicateReview & {
  action: 'create_separate'
}

export type ContactDuplicateGuardStatement = { sql: string; params: Record<string, unknown> }

// Only customers carry membership_number (0001's schema; suppliers/
// delivery_contacts have never had the column -- production-verified).
// Selecting it unconditionally made EVERY manual supplier and
// delivery-contact create/update 500 the moment it reached the duplicate
// check, and the DuplicatesTab sweep for those tables with it -- the
// live-typing flag hid the same failure by design (it fails soft). The
// candidate row type keeps membership_number optional, so non-customer
// rows simply carry none.
function candidateColumns(table: ContactDuplicateTable): string {
  return table === 'customers'
    ? 'id, name, phone, address, membership_number, phone_normalized, updated_at'
    : 'id, name, phone, address, updated_at'
}

function candidateSnapshot(row: ContactDuplicateCandidateRow, table: ContactDuplicateTable): ContactDuplicateCandidateSnapshot {
  const snapshot: ContactDuplicateCandidateSnapshot = {
    id: Number(row.id),
    name: row.name ?? null,
    phone: row.phone ?? null,
    address: row.address ?? null,
    updated_at: row.updated_at ?? null,
  }
  if (table === 'customers') {
    snapshot.phone_normalized = row.phone_normalized ?? null
    snapshot.membership_number = row.membership_number ?? null
  }
  return snapshot
}

async function candidateVersion(snapshot: ContactDuplicateCandidateSnapshot): Promise<string> {
  // The browser receives only this digest. Raw addresses and secondary phone
  // JSON stay server-side and are bound directly into the atomic SQL guard.
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return `sha256:${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

export function buildContactDuplicateReview(matches: ContactDuplicateMatch[]): ContactDuplicateReview {
  const candidateVersions = [...new Map(matches.map((match) => [Number(match.id), {
    id: Number(match.id),
    version: String(match.version || ''),
  }])).values()].sort((a, b) => a.id - b.id)
  return {
    candidateIds: candidateVersions.map((candidate) => candidate.id),
    candidateVersions,
    fingerprint: `v1|${candidateVersions.map((candidate) => `${candidate.id}@${candidate.version}`).join('|')}`,
  }
}

export function parseContactDuplicateCreateSeparateDecision(value: unknown): ContactDuplicateCreateSeparateDecision | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  if (input.action !== 'create_separate' || !Array.isArray(input.candidateIds) || !Array.isArray(input.candidateVersions)) return null
  const candidateIds = input.candidateIds.map(Number)
  const candidateVersions = input.candidateVersions.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
    const row = entry as Record<string, unknown>
    const id = Number(row.id)
    const version = typeof row.version === 'string' ? row.version : ''
    return Number.isSafeInteger(id) && id > 0 && version ? { id, version } : null
  })
  if (candidateIds.some((id) => !Number.isSafeInteger(id) || id <= 0)
    || candidateVersions.some((entry) => !entry)
    || typeof input.fingerprint !== 'string') return null
  const decision: ContactDuplicateCreateSeparateDecision = {
    action: 'create_separate',
    candidateIds,
    candidateVersions: candidateVersions as ContactDuplicateCandidateVersion[],
    fingerprint: input.fingerprint,
  }
  const normalized = buildContactDuplicateReview(decision.candidateVersions.map((entry) => ({
    id: entry.id,
    name: '',
    phone: null,
    membershipNumber: null,
    matchedPhone: null,
    severity: 'name_only',
    version: entry.version,
  })))
  return JSON.stringify(candidateIds) === JSON.stringify(normalized.candidateIds)
    && decision.fingerprint === normalized.fingerprint
    ? decision
    : null
}

export function contactDuplicateDecisionMatches(
  review: ContactDuplicateReview,
  decision: ContactDuplicateCreateSeparateDecision | null,
): boolean {
  return Boolean(decision
    && decision.fingerprint === review.fingerprint
    && JSON.stringify(decision.candidateIds) === JSON.stringify(review.candidateIds)
    && JSON.stringify(decision.candidateVersions) === JSON.stringify(review.candidateVersions))
}

function phoneDigitsSql(column: string): string {
  return `replace(replace(replace(replace(replace(replace(replace(COALESCE(${column}, ''), ' ', ''), '-', ''), '(', ''), ')', ''), '.', ''), '+', ''), '/', '')`
}

function canonicalPhoneSql(column: string): string {
  const digits = phoneDigitsSql(column)
  return `(CASE WHEN substr(${digits}, 1, 3) = '855' AND length(${digits}) IN (11, 12) THEN '0' || substr(${digits}, 4) ELSE ${digits} END)`
}

// For COMPARING names only; the stored name stays as typed. Khmer keyboards insert a zero-width space between words, and the joiners only pick
// how a Khmer cluster is drawn (not which word it is), so none of them separates two names. The coeng and vowel signs are letters here and stay.
// frontend/src/utils/contactName.ts is the browser copy (test-contact-name-normalize-pure.cjs runs one table through both).
export function normalizeContactName(value: unknown): string {
  return visibleContactName(value).normalize('NFC').toLowerCase()
}

function visibleContactName(value: unknown): string {
  return String(value ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u00AD]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// The last eleven are the text-direction marks that come with text copied from chats and phone contacts.
const NAME_SQL_REMOVED = [8203, 8204, 8205, 8288, 65279, 173, 8206, 8207, 8234, 8235, 8236, 8237, 8238, 8294, 8295, 8296, 8297]
const NAME_SQL_SPACES = [9, 10, 11, 12, 13, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288]
// Ranges, not a list, because D1 refuses a GLOB pattern over 50 bytes: tab to CR, U+00A0, U+00AD, U+1680, U+2000 to U+2069, U+3000, U+FEFF.
const NAME_SQL_NEEDS_FOLDING = "'*[' || char(9) || '-' || char(13, 160, 173, 5760, 8192) || '-' || char(8297, 12288, 65279) || ']*'"

// The same rule inside a WHERE clause. SQLite cannot compose Unicode (and lowers ASCII only), so bind contactNameKeys: all three forms of the key.
export function contactNameSql(column: string): string {
  const stored = `COALESCE(${column}, '')`
  return `CASE WHEN ${stored} GLOB ${NAME_SQL_NEEDS_FOLDING} OR instr(${stored}, '  ') > 0 THEN ${contactNameFoldSql(column)} ELSE lower(trim(${stored})) END`
}

// The long form, needed only by a name holding a listed character or a double space; any other name gives the same answer without it.
// D1 refuses an expression deeper than 100, and one inside a subquery counts about twice, so the replace() calls run ten at a time
// in FROM subqueries, which add no depth. One long nest of them fails inside the write guard and the repeat check.
export function contactNameFoldSql(column: string): string {
  const steps = [
    ...NAME_SQL_REMOVED.map((code) => [`char(${code})`, "''"]),
    ...NAME_SQL_SPACES.map((code) => [`char(${code})`, "' '"]),
    // Three passes close up a run of eight spaces.
    ...[1, 2, 3].map(() => ["'  '", "' '"]),
  ]
  let source = `(SELECT COALESCE(${column}, '') AS folded LIMIT 1)`
  for (let start = 0; start < steps.length; start += 10) {
    const chain = steps.slice(start, start + 10).reduce((sql, [from, to]) => `replace(${sql}, ${from}, ${to})`, 'folded')
    source = `(SELECT ${chain} AS folded FROM ${source} LIMIT 1)`
  }
  return `(SELECT lower(trim(folded)) FROM ${source})`
}

export function contactNameKeys(value: unknown): { nameKey: string; nameKeyNfd: string; nameKeyAscii: string } {
  const nameKey = normalizeContactName(value)
  // As SQLite leaves a stored name: only A-Z lowered, composition untouched. Finds the identical name with É, Đ or other capitals.
  const nameKeyAscii = visibleContactName(value).replace(/[A-Z]+/g, (letters) => letters.toLowerCase())
  return { nameKey, nameKeyNfd: nameKey.normalize('NFD'), nameKeyAscii }
}

// R1-11: finds the contact this same person just created with these same values, so a repeated Save (lost answer, second tap, two requests at once)
// is answered with it instead of adding another. Only for a create with no phone, which has nothing else to guard it. It never judges two people by
// name: another staff member, a later moment or any different field creates a second contact. Contacts have no branch, so none is compared.
export function contactRepeatCreateQuery(
  table: ContactDuplicateTable,
  entity: string,
  actorId: number,
  columns: string[],
  row: Record<string, unknown>,
  seconds: number,
): ContactDuplicateGuardStatement {
  const { nameKey, nameKeyNfd, nameKeyAscii } = contactNameKeys(row.name)
  // Every column the form can hold is compared, one that was not sent as empty. The joined date and membership number are filled
  // in by the database or the server when absent, so they are compared only when sent.
  const fields = [...new Set([...columns, ...Object.keys(row)])]
    .filter((column) => column !== 'name' && (column in row || (column !== 'created_at' && column !== 'membership_number')))
  return {
    sql: `SELECT c.id FROM audit_logs AS a CROSS JOIN ${table} AS c ON c.id = CAST(a.entity_id AS INTEGER)
      WHERE a.user_id = @repeatActor AND a.created_at > datetime('now', '-${seconds} seconds') AND a.action = 'create' AND a.entity = @repeatEntity
        AND ${contactNameSql('c.name')} IN (@repeatName, @repeatNameNfd, @repeatNameAscii)${fields.map((column) => ` AND c.${column} IS @${column}`).join('')}
      ORDER BY a.id DESC LIMIT 1`,
    params: { ...Object.fromEntries(fields.map((column) => [column, row[column] ?? null])), repeatActor: actorId, repeatEntity: entity, repeatName: nameKey, repeatNameNfd: nameKeyNfd, repeatNameAscii: nameKeyAscii },
  }
}

// Phone identity uses the account system's canonical key. Besides ignoring
// display separators, this folds Cambodia's 855 country code to the local
// 0-leading form, so +855 12 345 678 and 012 345 678 cannot become two
// contacts merely because they were entered through different surfaces.
export function normalizePhone(value: unknown): string | null {
  return canonicalizePhone(value)
}

// P7-c: the P8 DISPLAY convention for manually entered phones -- the same
// contract the migration pack's validator pins (`0XX XXX XXX` for 9
// digits, `0XX XXX XXXX` for 10; validate-pack.cjs's PHONE_FORMATTED_RE/
// PHONE_BARE_VALID_RE). Matching stays digit-based (normalizePhone above),
// so this is display consistency only: 10,352 migrated numbers already
// carry this shape and manual creates must not drift from it. Deliberately
// conservative, mirroring the migration's own rule: only an unambiguous
// Cambodian number is reformatted -- 0-leading 9/10 digit strings, plus a
// manually typed +855/855 prefix (converted to its 0-leading local form).
// Anything else (dual numbers, foreign, partials, garbage) is preserved
// exactly as typed, the migration's "preserved as-is" rule.
export function formatPhoneP8(value: unknown): string {
  const typed = String(value ?? '').trim()
  if (!typed) return typed
  // A number is stored in 0-9; anything that is not a plain number stays as typed.
  const raw = foldPhoneDigits(typed)
  if (/^0\d{2} \d{3} \d{3,4}$/.test(raw)) return raw
  const digits = raw.replace(/\D/g, '')
  // Reject mixed content: if stripping separators dropped anything beyond
  // spaces/dashes/dots/parens/plus, this isn't a plain phone -- preserve.
  if (raw.replace(/[\d\s().+-]/g, '') !== '') return typed
  const national = /^855\d{8,9}$/.test(digits) ? `0${digits.slice(3)}` : digits
  if (!/^0\d{8,9}$/.test(national)) return typed
  return `${national.slice(0, 3)} ${national.slice(3, 6)} ${national.slice(6)}`
}

// Contact Options live as JSON in the address column. Format only a real JSON
// array: legacy/plain addresses and malformed historical values must survive
// byte-for-byte. This keeps every phone written by the manual/import paths in
// the same display shape as the top-level phone without rewriting old rows.
export function formatContactOptionPhones(value: unknown, mode: ContactOptionMode = 'address'): unknown {
  const raw = String(value ?? '').trim()
  if (!raw || !raw.startsWith('[')) return value
  try {
    if (!Array.isArray(JSON.parse(raw))) return value
  } catch (_) {
    return value
  }
  const options = parseStoredContactOptions(raw, mode)
  if (!options.length) return value
  return serializeContactOptions(options.map((option) => ({
    ...option,
    phone: option.phone == null ? null : formatPhoneP8(option.phone),
  })), mode)
}

// Every phone number a contact record actually carries: its primary
// `phone` column plus any secondary phone entered on one of its Contact
// Options (serialized into the `address` column -- see contactOptions.ts;
// `mode` only changes which value field an option itself uses, options
// always keep their own `phone` field either way).
export function collectContactPhones(row: { phone?: unknown; address?: unknown }, mode: ContactOptionMode = 'address'): string[] {
  const phones = new Set<string>()
  const primary = normalizePhone(row.phone)
  if (primary) phones.add(primary)
  for (const option of parseStoredContactOptions(row.address, mode)) {
    const optionPhone = normalizePhone(option.phone)
    if (optionPhone) phones.add(optionPhone)
  }
  return [...phones]
}

// Classifier-only twin of collectContactPhones: reads EVERY stored option (the write guard does), not the first CONTACT_OPTION_LIMIT.
export function collectAllContactPhones(row: { phone?: unknown; address?: unknown }, mode: ContactOptionMode = 'address'): string[] {
  const phones = new Set<string>()
  const primary = normalizePhone(row.phone)
  if (primary) phones.add(primary)
  for (const option of parseAllStoredContactOptions(row.address, mode)) {
    const optionPhone = normalizePhone(option.phone)
    if (optionPhone) phones.add(optionPhone)
  }
  return [...phones]
}

const SEVERITY_RANK: Record<ContactDuplicateSeverity, number> = { phone_conflict: 0, exact_match: 1, name_only: 2 }

// Pure classification -- given the record being saved (name + every phone
// it carries, already normalized) and a pool of OTHER already-fetched
// candidate rows (caller has excluded the record's own id), decides which
// candidates are worth flagging and how severely. Kept separate from the
// DB fetch below so it's unit-testable without a database.
export function classifyContactDuplicates(
  subject: { name: string; phones: string[] },
  candidates: ContactDuplicateCandidateRow[],
  mode: ContactOptionMode = 'address',
): ContactDuplicateMatch[] {
  const subjectName = normalizeContactName(subject.name)
  const subjectPhones = new Set(subject.phones.filter(Boolean))
  const matches: ContactDuplicateMatch[] = []

  for (const candidate of candidates) {
    const candidateName = normalizeContactName(candidate.name)
    const sameName = !!subjectName && subjectName === candidateName
    const sharedPhone = collectAllContactPhones(candidate, mode).find((phone) => subjectPhones.has(phone)) || null
    if (!sharedPhone && !sameName) continue
    matches.push({
      id: candidate.id,
      name: candidate.name || '',
      phone: candidate.phone || null,
      membershipNumber: candidate.membership_number || null,
      matchedPhone: sharedPhone,
      severity: sharedPhone ? (sameName ? 'exact_match' : 'phone_conflict') : 'name_only',
      // DB-backed callers replace this with a SHA-256 candidate version before
      // exposing a review. Pure classification itself never authorizes writes.
      version: '',
    })
  }
  return matches.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
}

// The longest number the digits index is asked for (lib/phoneSearchGuard.ts FULL_NUMBER_MAX_DIGITS) and the shortest fragment a trigram can hold.
const NARROWING_MAX_DIGITS = 15
const NARROWING_MIN_FRAGMENT = 3

// Narrows a customers phone lookup with customers_phone_digits_fts. A stored number whose canonical key is P has the digits P (as typed) or 855 + P without its
// leading 0 (folded), and both hold P without its leading 0, so that fragment is searched in the digits column and "=P=" in the cached-key column; the
// cached key is also read by an index seek (phone_normalized), so a key the digits do not show still counts. The index is the wider set (it also strips tab, line
// feed, carriage return, no-break space and reads Khmer digits), and the caller's exact comparison removes what the rule does not accept, so a partial number
// never becomes a match: the narrowing only chooses which rows are looked at.
// Falls back to null (today's full comparison) for a number the index cannot be proven to hold: longer than 15 digits, or whose fragment is under 3 characters.
// The rule also strips "/", which the view does not, so two numbers saved in one field ("012 345 678 / 098 765 432", canonical 18 digits) are found only
// through that fallback. A slashed field of 15 digits or fewer ("023 000 000/1", written by a customer CSV import and by the API create/update path) is found by
// extra phrases: a stored value the rule accepts holds only digits and "/" (and separators the view strips), so a "/" inside the typed fragment sits between two
// of its adjacent digits a,b and the view shows "a/b", or "a//" when the slashes repeat; every such pair is added to the digits OR (the exact comparison still decides).
// One shape stays unseen and is pinned in the differential: an option phone stored as a JSON number (the view reads text only).
export function customerPhoneNarrowing(phones: readonly string[]): ContactDuplicateGuardStatement | null {
  if (!phones.length) return null
  const fragments: string[] = []
  for (const phone of phones) {
    if (!/^[0-9]+$/.test(phone) || phone.length > NARROWING_MAX_DIGITS) return null
    const fragment = phone.replace(/^0/, '')
    if (fragment.length < NARROWING_MIN_FRAGMENT) return null
    fragments.push(fragment)
  }
  const phrases = new Set<string>()
  for (const fragment of fragments) {
    phrases.add(fragment)
    for (let i = 0; i + 1 < fragment.length; i += 1) {
      phrases.add(`${fragment[i]}/${fragment[i + 1]}`)
      phrases.add(`${fragment[i]}//`)
    }
  }
  const params: Record<string, unknown> = {
    phoneRuns: `{digits} : (${[...phrases].map((phrase) => `"${phrase}"`).join(' OR ')}) OR {key} : (${phones.map((phone) => `"=${phone}="`).join(' OR ')})`,
  }
  // One IN is the only driver (an OR beside it makes SQLite scan customers); the key seek is its own UNION arm.
  const arms = [`SELECT rowid FROM customers_phone_digits_fts WHERE customers_phone_digits_fts MATCH @phoneRuns`]
  phones.forEach((_, index) => arms.push(`SELECT id FROM customers WHERE phone_normalized = @phone${index} AND phone_normalized <> ''`))
  return { sql: `id IN (${arms.join(' UNION ')})`, params }
}

// DB-backed lookup for a single record being created/edited. Phone identity
// is queried separately and without a row limit: a common name can have more
// than 50 legitimate records, and those name matches must never crowd a hard
// phone owner out of the result set. Name-only suggestions remain bounded.
export async function findContactDuplicateState(
  db: D1Compat,
  table: ContactDuplicateTable,
  subject: { id?: number | string | null; name: string; phones: string[] },
  mode: ContactOptionMode = 'address',
  // fullScan: run today's complete phone statement (no digits-index narrowing). Used only after a write guard has refused, so a number the index cannot show still names its owner.
  options: { fullScan?: boolean } = {},
): Promise<{ matches: ContactDuplicateMatch[]; review: ContactDuplicateReview; snapshots: ContactDuplicateCandidateSnapshot[] }> {
  const nameKey = normalizeContactName(subject.name)
  const phones = [...new Set(subject.phones.map(normalizePhone).filter((p): p is string => !!p))]
  if (!nameKey && !phones.length) {
    const matches: ContactDuplicateMatch[] = []
    return { matches, review: buildContactDuplicateReview(matches), snapshots: [] }
  }

  const params: Record<string, unknown> = {}
  // Use the same canonical rule as normalizePhone for accepted phone shapes in the primary
  // column and each structured Contact Option. customers.phone_normalized is
  // indexed and checked first, while the expression also catches historical
  // supplier/delivery rows and imported customer rows whose key is stale.
  const phoneConditions: string[] = []
  phones.forEach((phone, index) => {
    params[`phone${index}`] = phone
    if (table === 'customers') phoneConditions.push(`phone_normalized = @phone${index}`)
    phoneConditions.push(`${canonicalPhoneSql('phone')} = @phone${index}`)
    phoneConditions.push(`EXISTS (
      SELECT 1
      FROM json_each(CASE WHEN json_valid(address) THEN CASE WHEN json_type(address) = 'array' THEN address ELSE '[]' END ELSE '[]' END) AS option
      WHERE ${canonicalPhoneSql("json_extract(option.value, '$.phone')")} = @phone${index}
    )`)
  })
  const excludeSql = subject.id != null && subject.id !== '' ? 'AND id != @excludeId' : ''
  if (excludeSql) params.excludeId = subject.id

  // customers: the digits index (migration 0302) narrows the table to the rows that can hold a typed number, and the unchanged exact comparison above then runs only
  // on those, so the rows that leave the answer are exactly the rows today's statement returns (see customerPhoneNarrowing for the one place it falls back).
  const narrowing = table === 'customers' && !options.fullScan ? customerPhoneNarrowing(phones) : null
  if (narrowing) Object.assign(params, narrowing.params)
  const phoneRows = phoneConditions.length
    ? await db
      .prepare(`SELECT ${candidateColumns(table)} FROM ${table} WHERE ${narrowing ? `${narrowing.sql} AND ` : ''}(${phoneConditions.join(' OR ')}) ${excludeSql}`)
      .all<ContactDuplicateCandidateRow>(params)
    : []
  const nameRows = nameKey
    ? await db
      .prepare(`SELECT ${candidateColumns(table)} FROM ${table} WHERE ${contactNameSql('name')} IN (@nameKey, @nameKeyNfd, @nameKeyAscii) ${excludeSql} ORDER BY id ASC LIMIT 50`)
      .all<ContactDuplicateCandidateRow>({ ...params, ...contactNameKeys(subject.name) })
    : []
  const rows = [...new Map([...phoneRows, ...nameRows].map((row) => [Number(row.id), row])).values()]

  const classified = classifyContactDuplicates({ name: subject.name, phones }, rows, mode)
  const rowsById = new Map(rows.map((row) => [Number(row.id), row]))
  const snapshots = classified
    .map((match) => rowsById.get(Number(match.id)))
    .filter((row): row is ContactDuplicateCandidateRow => !!row)
    .map((row) => candidateSnapshot(row, table))
    .sort((a, b) => a.id - b.id)
  const versions = new Map<number, string>()
  await Promise.all(snapshots.map(async (snapshot) => { versions.set(snapshot.id, await candidateVersion(snapshot)) }))
  const matches = classified.map((match) => ({ ...match, version: versions.get(Number(match.id)) || '' }))
  return { matches, review: buildContactDuplicateReview(matches), snapshots }
}

export async function findContactDuplicates(
  db: D1Compat,
  table: ContactDuplicateTable,
  subject: { id?: number | string | null; name: string; phones: string[] },
  mode: ContactOptionMode = 'address',
): Promise<ContactDuplicateMatch[]> {
  return (await findContactDuplicateState(db, table, subject, mode)).matches
}

// Re-check the reviewed candidate set inside the same D1 batch as the write.
// The fingerprint covers every raw identity field the duplicate classifier
// reads. A new/deleted candidate or any edit to an acknowledged row therefore
// invalidates the decision even when updated_at has only second precision.
function candidateSnapshotSql(table: ContactDuplicateTable, alias: string): string {
  const fields = [
    `'id', ${alias}.id`,
    `'name', ${alias}.name`,
    `'phone', ${alias}.phone`,
    `'address', ${alias}.address`,
    `'updated_at', ${alias}.updated_at`,
  ]
  if (table === 'customers') fields.push(`'phone_normalized', ${alias}.phone_normalized`, `'membership_number', ${alias}.membership_number`)
  return `json_object(${fields.join(', ')})`
}

export function contactDuplicateWriteGuardStatement(
  table: ContactDuplicateTable,
  subject: { id?: number | string | null; name?: string; phones: string[] },
  decision: ContactDuplicateCreateSeparateDecision | null = null,
  reviewedSnapshots: ContactDuplicateCandidateSnapshot[] = [],
): ContactDuplicateGuardStatement | null {
  const phones = [...new Set(subject.phones.map(normalizePhone).filter((phone): phone is string => !!phone))]
  const nameKey = normalizeContactName(subject.name)
  if (!phones.length && !decision) return null
  const phoneMatch = `(
    ${table === 'customers' ? `candidate.phone_normalized IN (SELECT CAST(value AS TEXT) FROM json_each(@phones)) OR` : ''}
    ${canonicalPhoneSql('candidate.phone')} IN (SELECT CAST(value AS TEXT) FROM json_each(@phones))
    OR EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(candidate.address) AND json_type(candidate.address) = 'array' THEN candidate.address ELSE '[]' END) AS option
      WHERE ${canonicalPhoneSql("json_extract(option.value, '$.phone')")} IN (SELECT CAST(value AS TEXT) FROM json_each(@phones))
    )
  )`
  // Unreviewed callers (imports, portal signup, and the first manual write)
  // need only enforce unique phone ownership. Preserve the established
  // primary-key collision signal those callers already classify, while D1's
  // transaction rolls this statement and the following write back together.
  if (!decision) {
    return {
      sql: `INSERT INTO ${table} (id, name)
        SELECT candidate.id, candidate.name FROM ${table} AS candidate
        WHERE candidate.id != COALESCE(@excludeId, -1)
          AND ${phoneMatch}
        LIMIT 1`,
      params: {
        phones: JSON.stringify(phones),
        excludeId: subject.id == null || subject.id === '' ? null : Number(subject.id),
      },
    }
  }
  // Mirror findContactDuplicateState exactly: every phone owner is included,
  // plus the deterministic first 50 name-only suggestions. Applying LIMIT to
  // the combined OR would let a hard phone owner beyond a common-name crowd
  // disappear from the acknowledgement set.
  const boundedNameMatch = nameKey
    ? `candidate.id IN (
      SELECT named.id FROM ${table} AS named
      WHERE named.id != COALESCE(@excludeId, -1)
        AND ${contactNameSql('named.name')} IN (@nameKey, @nameKeyNfd, @nameKeyAscii)
        -- Walk-in (anonymous) customers are never offered as same-name candidates: the route's review drops them (excludeAnonymousCustomerDuplicateState), so the guard must too, or an approved create-separate never matches. Phone ownership (phoneMatch) still includes them.
        ${table === 'customers' ? 'AND COALESCE(named.is_anonymous, 0) = 0' : ''}
      ORDER BY named.id ASC
      LIMIT 50
    ) OR`
    : ''
  const currentMatch = `(${boundedNameMatch} ${phoneMatch})`
  const currentSnapshots = `COALESCE((
    SELECT json_group_array(json(current.snapshot))
    FROM (
      SELECT ${candidateSnapshotSql(table, 'candidate')} AS snapshot
      FROM ${table} AS candidate
      WHERE candidate.id != COALESCE(@excludeId, -1) AND ${currentMatch}
      ORDER BY candidate.id ASC
    ) AS current
  ), '[]')`
  return {
    sql: `SELECT CASE
      WHEN ${currentSnapshots} = json(@candidateSnapshots) THEN 1
      ELSE json('CONTACT_DUPLICATE_CANDIDATES_CHANGED')
    END AS contact_duplicate_guard`,
    params: {
      phones: JSON.stringify(phones),
      ...contactNameKeys(subject.name),
      excludeId: subject.id == null || subject.id === '' ? null : Number(subject.id),
      candidateSnapshots: JSON.stringify(reviewedSnapshots),
    },
  }
}

// updated_at is the optimistic-concurrency token the Resolve grid sends back
// as `expected` on POST {path}/merge, so a record edited after the sweep is
// refused as stale instead of being merged from an outdated view.
export type ContactDuplicateClusterEntry = { id: number; name: string | null; phone: string | null; membershipNumber: string | null; updated_at: string | null }

export type ContactDuplicateCluster = {
  type: 'phone' | 'name'
  value: string
  severity: ContactDuplicateSeverity
  contacts: ContactDuplicateClusterEntry[]
  // Set only when a sweep was asked to include already-kept clusters
  // (findDuplicateContactClusters's includeDismissed option). A kept cluster
  // is one someone marked "reviewed, not a duplicate" -- it's hidden from the
  // default queue but never gone: the panel can reveal it and REOPEN it (see
  // undismissDuplicateCluster) so a wrongly-kept conflict can always be
  // resolved later, never a one-way door.
  dismissed?: boolean
}

// Persists a "reviewed, not actually a duplicate" decision for one cluster
// (see migrations/0034_contact_duplicate_dismissals.sql's own comment for
// why this is scoped to (table, cluster_type, cluster_value) rather than a
// specific pair of ids). Upserts on the table's unique index so dismissing
// the same cluster a second time (e.g. after it briefly resurfaced) just
// refreshes who/when instead of failing on the constraint.
export async function dismissDuplicateCluster(
  db: D1Compat,
  table: ContactDuplicateTable,
  type: 'phone' | 'name',
  value: string,
  reviewer: { id: number | string | null; name: string | null },
): Promise<void> {
  await db.prepare(`
    INSERT INTO contact_duplicate_dismissals (contact_table, cluster_type, cluster_value, dismissed_by_id, dismissed_by_name, dismissed_at)
    VALUES (@table, @type, @value, @dismissedById, @dismissedByName, CURRENT_TIMESTAMP)
    ON CONFLICT(contact_table, cluster_type, cluster_value) DO UPDATE SET
      dismissed_by_id = @dismissedById, dismissed_by_name = @dismissedByName, dismissed_at = CURRENT_TIMESTAMP
  `).run({ table, type, value, dismissedById: reviewer.id ?? null, dismissedByName: reviewer.name ?? null })
}

// The inverse of dismissDuplicateCluster: drops the "reviewed, not a
// duplicate" marker so the cluster returns to the open review queue and can
// be merged/resolved after all. This is what makes "keep" (dismiss) a
// reversible decision rather than a one-way hide -- a kept conflict can
// always be reopened and resolved. Phone clusters match on the exact stored
// (already-normalized) digits; NAME clusters match on the normalized name
// the same way findDuplicateContactClusters filters, because the stored
// dismissal keeps whatever display casing the panel showed at dismiss time
// while a later reopen sends the current display name -- comparing raw would
// miss a row that only differs in casing.
export async function undismissDuplicateCluster(
  db: D1Compat,
  table: ContactDuplicateTable,
  type: 'phone' | 'name',
  value: string,
): Promise<void> {
  if (type === 'phone') {
    await db.prepare(`DELETE FROM contact_duplicate_dismissals WHERE contact_table = @table AND cluster_type = 'phone' AND cluster_value = @value`).run({ table, value })
    return
  }
  const rows = await db.prepare(`SELECT cluster_value FROM contact_duplicate_dismissals WHERE contact_table = @table AND cluster_type = 'name'`).all<{ cluster_value: string }>({ table })
  const target = normalizeContactName(value)
  // One DELETE per matching cluster_value used to mean one D1 round trip per
  // row here; matching cluster values are collected first, then removed in
  // a single chunked IN(...) delete (chunkForBinding keeps any oversized
  // match set under D1's per-statement bound-parameter ceiling).
  const matches = rows.filter((row) => normalizeContactName(row.cluster_value) === target).map((row) => row.cluster_value)
  for (const chunk of chunkForBinding(matches)) {
    const { sql, params } = buildInClause('value', chunk)
    await db.prepare(`DELETE FROM contact_duplicate_dismissals WHERE contact_table = @table AND cluster_type = 'name' AND cluster_value IN (${sql})`).run({ table, ...params })
  }
}

// Owner ruling (24 Sep 2026): contacts merge ONLY when the system itself
// detected them as duplicates. The merge route re-runs the same sweep the
// Duplicates tab lists (findDuplicateContactClusters, open clusters only) and
// accepts the submitted ids only when ONE current cluster holds every one of
// them. A set the reviewer assembled by hand, a cluster that changed since the
// review (a record renamed away, a phone edited) or a cluster marked "kept as
// separate" is refused. Pure, so the rule is testable without a database.
export function contactMergeCluster(clusters: ContactDuplicateCluster[], ids: number[]): ContactDuplicateCluster | null {
  const wanted = [...new Set(ids.map(Number))]
  if (wanted.length < 2 || wanted.some((id) => !Number.isSafeInteger(id) || id <= 0)) return null
  return clusters.find((cluster) => !cluster.dismissed
    && wanted.every((id) => cluster.contacts.some((contact) => Number(contact.id) === id))) ?? null
}

// Proactive whole-table sweep for the admin "Possible Duplicates" review
// panel -- surfaces clusters already sitting in the data (most commonly
// from records entered or imported before this feature existed) instead
// of waiting for someone to re-save a colliding record. Mirrors
// productIdentity.ts's findDuplicateProductGroups() shape/intent for the
// equivalent product-catalog sweep. Dismissed clusters (see
// dismissDuplicateCluster above) are filtered out here, server-side, so a
// dismissal holds across every device/browser instead of the old
// localStorage-only version's single-browser scope.
export async function findDuplicateContactClusters(
  db: D1Compat,
  table: ContactDuplicateTable,
  mode: ContactOptionMode = 'address',
  options: { includeDismissed?: boolean } = {},
): Promise<ContactDuplicateCluster[]> {
  const includeDismissed = options.includeDismissed === true
  const [rows, dismissalRows] = await Promise.all([
    db.prepare(`SELECT ${candidateColumns(table)} FROM ${table} ORDER BY id ASC`).all<ContactDuplicateCandidateRow>({}),
    db.prepare(`SELECT cluster_type, cluster_value FROM contact_duplicate_dismissals WHERE contact_table = @table`).all<{ cluster_type: string; cluster_value: string }>({ table }),
  ])
  // Compared against normalized values on both sides (normalizeContactName
  // for a 'name' cluster, already-normalized digits for a 'phone' one) --
  // a dismissal stores whatever display-cased value the panel showed at
  // dismiss time (e.g. "Ly Ratha"), but the SAME two people typed as
  // "ly ratha" on a later sweep must still match the same dismissal, not
  // resurface as a "new" cluster over a casing difference.
  const dismissed = new Set(dismissalRows.map((row) => `${row.cluster_type}\u0001${row.cluster_type === 'name' ? normalizeContactName(row.cluster_value) : row.cluster_value}`))

  const byPhone = new Map<string, ContactDuplicateCandidateRow[]>()
  const byName = new Map<string, ContactDuplicateCandidateRow[]>()
  for (const row of rows) {
    for (const phone of collectContactPhones(row, mode)) {
      if (!byPhone.has(phone)) byPhone.set(phone, [])
      byPhone.get(phone)!.push(row)
    }
    const nameKey = normalizeContactName(row.name)
    if (nameKey) {
      if (!byName.has(nameKey)) byName.set(nameKey, [])
      byName.get(nameKey)!.push(row)
    }
  }

  const toEntry = (row: ContactDuplicateCandidateRow): ContactDuplicateClusterEntry => ({ id: row.id, name: row.name, phone: row.phone, membershipNumber: row.membership_number || null, updated_at: row.updated_at ?? null })

  const clusters: ContactDuplicateCluster[] = []
  for (const [phone, group] of byPhone) {
    const isDismissed = dismissed.has(`phone${phone}`)
    if (isDismissed && !includeDismissed) continue
    const distinct = [...new Map(group.map((row) => [row.id, row])).values()]
    if (distinct.length < 2) continue
    const names = new Set(distinct.map((row) => normalizeContactName(row.name)))
    clusters.push({ type: 'phone', value: phone, severity: names.size > 1 ? 'phone_conflict' : 'exact_match', contacts: distinct.map(toEntry), ...(isDismissed ? { dismissed: true } : {}) })
  }
  for (const [nameKey, group] of byName) {
    if (group.length < 2) continue
    const isDismissed = dismissed.has(`name${nameKey}`)
    if (isDismissed && !includeDismissed) continue
    clusters.push({ type: 'name', value: group[0].name || nameKey, severity: 'name_only', contacts: group.map(toEntry), ...(isDismissed ? { dismissed: true } : {}) })
  }
  // Open conflicts first (worst-first within each), then the kept ones last
  // when they were asked for -- the queue leads with what still needs a
  // decision, with reopenable history trailing behind it.
  return clusters.sort((a, b) => {
    const ad = a.dismissed ? 1 : 0
    const bd = b.dismissed ? 1 : 0
    if (ad !== bd) return ad - bd
    return SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
  })
}
