// The Audit Log's record-type vocabulary, pinned against the entities that
// actually write a before/after row.
//
// The owner, Sep 22 2026: "...as well as in the actual audit log, all +
// filters + sections etc... like sales do before and after, by who etc..."
//
// Three failure modes this file exists to catch, all of which were live before
// this lane:
//
//   1. A record type that writes before/after but that the page cannot NAME.
//      Entities were rendered by Title-Casing the raw column, so the Khmer
//      pack showed "Delivery Contact" on the one control whose whole job is
//      letting someone pick the kind of record they are looking for.
//   2. A record type that writes before/after but whose pair does not RENDER.
//      Each entity below gets a real fixture row -- built from the column list
//      its Worker route actually audits -- through the real diff builder and
//      the real adapter. Nothing here is assumed from the entity name.
//   3. A record type that carries NO pair. Those still appear in the filter,
//      so they still need a name, and their detail float must show the row
//      with no change table rather than an empty screen.
//
// The drift guard is the last case: if a new Worker file starts writing
// before/after, this test fails until its entity is named and given a fixture
// here, so the page cannot silently acquire a record type it has no word for.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { AUDIT_ENTITY_LABELS, auditActionLabel, auditEntityLabel, titleCaseIdentifier } from '../src/utils/auditVocabulary.ts'
import { ENTITY_RECORDS_ADAPTER, auditRowsToRecords, entityFieldLabel, entityFieldValue } from '../src/utils/entityRecords.ts'
import { buildAuditFieldDiff } from '../src/utils/auditLogFieldDiff.ts'
import { markHistory } from '../../cloudflare/src/lib/stockReason.ts'

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const en = JSON.parse(read('../src/lang/en.json')) as Record<string, string>
const km = JSON.parse(read('../src/lang/km.json')) as Record<string, string>
const label = (key: string, fallback: string): string => (typeof en[key] === 'string' ? en[key] : fallback)
const labelKm = (key: string, fallback: string): string => (typeof km[key] === 'string' ? km[key] : fallback)

/**
 * Code only. A file that NAMES changedFields() in a comment is describing the
 * helper, not calling it; counting prose would make the drift guard fire on
 * documentation and train the next reader to widen the allow-list.
 */
const stripComments = (source: string): string => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((line) => !line.trim().startsWith('//'))
  .join('\n')

let failed = 0
const test = (name: string, fn: () => void): void => {
  try { fn(); console.log(`PASS ${name}`) }
  catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

const ctx = {
  label,
  t: (key: string) => en[key] || key,
  fmtUSD: (value: number | string) => `$${Number(value).toFixed(2)}`,
  fmtKHR: (value: number | string) => `${value}៛`,
}

const recordFor = (entity: string, before: unknown, after: unknown) => auditRowsToRecords([{
  id: 1,
  action: 'update',
  entity,
  user_name: 'dara',
  created_at: '2026-09-22 08:00:00',
  old_value: before === null ? null : JSON.stringify(before),
  new_value: after === null ? null : JSON.stringify(after),
}])[0]

/**
 * Every audit_logs entity that carries a before/after pair, the Worker file
 * that writes it, and a fixture built from a column that file genuinely
 * audits (products.ts PRODUCT_FIELD_AUDIT_COLUMNS, fees.ts FEE_AUDIT_COLUMNS,
 * contacts.ts contactDiffKeys, returns.ts returnUpdateValues, promotions.ts
 * the rule input, users.ts the user/role diffs, settings.ts the key list,
 * lib/telegramTopicSetting.ts the /settopic save of one topic key,
 * lib/reviewApply.ts an approved expense delete's before-image).
 */
const BEFORE_AFTER: Array<{
  entity: string
  writtenBy: string
  /**
   * The folder under cloudflare/src the writer lives in. Most are routes; a
   * writer the webhook hands in (the /settopic save) lives in lib, and
   * routes/telegram.ts and lib/telegram.ts share a name, so a file is only
   * ever identified by folder AND name.
   */
  dir?: 'routes' | 'lib'
  before: Record<string, unknown>
  /** null for a delete: the removed record is the before-image. */
  after: Record<string, unknown> | null
  /** A label that must appear once the pair is rendered. */
  expects: string
}> = [
  { entity: 'product', writtenBy: 'products.ts', before: { selling_price_usd: 3 }, after: { selling_price_usd: 4 }, expects: en.label_selling_price },
  // A stock receipt's selling price is audited as a product edit (source stock_receipt).
  { entity: 'product', writtenBy: 'batches.ts', before: { selling_price_usd: 3 }, after: { selling_price_usd: 4 }, expects: en.label_selling_price },
  { entity: 'product', writtenBy: 'inventory.ts', before: { selling_price_usd: 3 }, after: { selling_price_usd: 4 }, expects: en.label_selling_price },
  // What a products file changed (source import), in the product's own Records.
  { entity: 'product', writtenBy: 'importEngine.ts', dir: 'lib', before: { selling_price_usd: 3 }, after: { selling_price_usd: 4 }, expects: en.label_selling_price },
  { entity: 'customer', writtenBy: 'contacts.ts', before: { phone: '012' }, after: { phone: '011' }, expects: en.phone },
  { entity: 'supplier', writtenBy: 'contacts.ts', before: { address: 'Zone A' }, after: { address: 'Zone B' }, expects: en.address },
  { entity: 'delivery_contact', writtenBy: 'contacts.ts', before: { name: 'Dara' }, after: { name: 'Dara S' }, expects: en.name },
  // is_active is deliberately NOT Title-Cased: the field vocabulary names it
  // with the pack word the rest of the app uses for the same column.
  { entity: 'user', writtenBy: 'users.ts', before: { is_active: 1 }, after: { is_active: 0 }, expects: en.active },
  { entity: 'role', writtenBy: 'users.ts', before: { name: 'Cashier' }, after: { name: 'Senior cashier' }, expects: en.name },
  { entity: 'promotion_rule', writtenBy: 'promotions.ts', before: { title: 'Songkran' }, after: { title: 'Songkran 2026' }, expects: en.title },
  // N13: promotions writes commit their audit row (the idempotency receipt) through lib/auditWriteReceipt.ts, which owns the before/after columns.
  { entity: 'promotion_rule', writtenBy: 'auditWriteReceipt.ts', dir: 'lib', before: { title: 'Songkran' }, after: { title: 'Songkran 2026' }, expects: en.title },
  { entity: 'promotion', writtenBy: 'auditWriteReceipt.ts', dir: 'lib', before: { title: 'Songkran' }, after: { title: 'Songkran 2026' }, expects: en.title },
  { entity: 'settings', writtenBy: 'settings.ts', before: { exchange_rate: 4000 }, after: { exchange_rate: 4100 }, expects: en.exchange_rate },
  // A topic id set by /settopic, from nothing (General) to topic 12. The words
  // are the Settings screen's own, heading first: "Shift reports" alone would
  // not say it is WHERE shift reports go.
  { entity: 'settings', writtenBy: 'devices.ts', before: { session_idle_days: 30 }, after: { session_idle_days: 14 }, expects: en.session_idle_label },
  { entity: 'settings', writtenBy: 'telegramTopicSetting.ts', dir: 'lib', before: { telegram_topic_shift: '' }, after: { telegram_topic_shift: '12' }, expects: `${en.telegram_topics_title} - ${en.telegram_topic_shift_label}` },
  { entity: 'fee', writtenBy: 'fees.ts', before: { amount_usd: 5 }, after: { amount_usd: 6 }, expects: en.amount_usd },
  // A reviewer approving a queued expense delete writes the removed expense (FEE_DELETE_AUDIT_COLUMNS).
  { entity: 'fee', writtenBy: 'reviewApply.ts', dir: 'lib', before: { amount_usd: 5 }, after: null, expects: en.amount_usd },
  // A kill-switch flip (PUT /read-switches) audits the new state and the switch version in the same batch as the swap.
  { entity: 'read_switch', writtenBy: 'runtime.ts', before: { state: 'off', epoch: 3 }, after: { state: 'on', epoch: 4 }, expects: en.status },
  { entity: 'return', writtenBy: 'returns.ts', before: { reason: 'Damaged box' }, after: { reason: 'Wrong item' }, expects: en.reason },
  // An administrator sorts old losses text by text; the row was empty before.
  { entity: 'inventory', writtenBy: 'lossSorting.ts', dir: 'lib', before: { removal_kind: null }, after: { removal_kind: 'lost' }, expects: en.stock_reason_counts_as },
  // A second review of a customer's photo replaces the points and the note of the first.
  { entity: 'portal_submission', writtenBy: 'portal.ts', before: { reward_points: 5 }, after: { reward_points: 10 }, expects: en.points_reward },
  { entity: 'portal_submission', writtenBy: 'portal.ts', before: { review_note: 'Blurry' }, after: { review_note: 'Clear' }, expects: en.note },
  // A contact file import records what it replaced, like an edit by hand.
  { entity: 'customer', writtenBy: 'importEngine.ts', dir: 'lib', before: { notes: 'VIP' }, after: { notes: 'Pays late' }, expects: en.notes },
]

/**
 * Record types the Audit Log shows that do NOT carry a before/after pair --
 * their history lives elsewhere (a sale's in sale_record_events, a transfer's
 * in the transfer row itself) or the route records only the action. They are
 * still selectable in the filter, so they still need a name in both packs,
 * and opening one must render the row, not a blank float.
 */
const NAMED_ONLY = ['sale', 'sale_item', 'stock', 'stock_transfer', 'stock_session', 'shift_session', 'product_batch', 'branch']

test('every entity with a before/after pair is written by the Worker file it claims', () => {
  for (const item of BEFORE_AFTER) {
    const source = read(`../../cloudflare/src/${item.dir ?? 'routes'}/${item.writtenBy}`)
    const writesEntity = item.writtenBy === 'contacts.ts'
      // contacts.ts audits under config.entity; the three configs declare it.
      ? source.includes(`entity: '${item.entity}'`)
      : source.includes(`'${item.entity}'`)
    assert.ok(writesEntity, `${item.writtenBy} no longer writes the entity '${item.entity}'`)
    assert.match(stripComments(source), /changedFields\(|auditChangeColumns\(/, `${item.writtenBy} no longer writes a before/after pair at all`)
  }
})

test('every record type here is named in BOTH packs', () => {
  for (const entity of [...BEFORE_AFTER.map((item) => item.entity), ...NAMED_ONLY]) {
    const entry = AUDIT_ENTITY_LABELS[entity]
    assert.ok(entry, `the audit vocabulary has no name for '${entity}'`)
    const [key, fallback] = entry
    assert.equal(typeof en[key], 'string', `English is missing ${key} (for ${entity})`)
    assert.equal(typeof km[key], 'string', `Khmer is missing ${key} (for ${entity})`)
    assert.notEqual(km[key], en[key], `Khmer ${key} is still the English string`)
    assert.equal(auditEntityLabel(entity, label), en[key])
    assert.equal(auditEntityLabel(entity, labelKm), km[key])
    assert.ok(fallback, `${entity} has no English fallback`)
  }
})

test('a read-switch flip names its action and its record type in both packs, never Title-Cased English', () => {
  assert.equal(auditActionLabel('read_switch_set', label), en.read_switch_changed)
  assert.equal(auditActionLabel('read_switch_set', labelKm), km.read_switch_changed)
  assert.notEqual(auditActionLabel('read_switch_set', labelKm), 'Read Switch Set')
  assert.equal(auditEntityLabel('read_switch', labelKm), km.read_switches_title)
  assert.notEqual(auditEntityLabel('read_switch', labelKm), 'Read Switch')
  // The control: an action nobody named still falls back to Title Case, so the equalities above are not a constant answer.
  assert.equal(auditActionLabel('read_switch_unlisted', labelKm), 'Read Switch Unlisted')
})

test('a product that comes back with its goods, and its removal again, have words in both packs', () => {
  for (const [action, key, raw] of [['product_removal_undo', 'audit_product_back', 'Product Removal Undo'], ['product_removal_redo', 'audit_product_removed_again', 'Product Removal Redo']]) {
    assert.equal(typeof en[key], 'string')
    assert.notEqual(km[key], en[key])
    assert.equal(auditActionLabel(action, label), en[key])
    assert.equal(auditActionLabel(action, labelKm), km[key])
    assert.notEqual(auditActionLabel(action, label), raw)
  }
})

test('POSITIVE CONTROL: an unnamed entity reads as Title Case, never blank or raw', () => {
  // If auditEntityLabel answered the same way for everything, the case above
  // would prove nothing.
  assert.equal(auditEntityLabel('teleporter_log', label), 'Teleporter Log')
  assert.equal(titleCaseIdentifier('delivery_contact'), 'Delivery Contact')
  assert.notEqual(auditEntityLabel('delivery_contact', labelKm), 'Delivery Contact')
  assert.equal(auditEntityLabel('', label), '')
})

test('every entity with a pair renders Field | Before | After from a real fixture row', () => {
  for (const item of BEFORE_AFTER) {
    const rows = ENTITY_RECORDS_ADAPTER.fieldRows(recordFor(item.entity, item.before, item.after), ctx)
    assert.ok(rows.length >= 1, `${item.entity} produced no before/after row`)
    const labels = rows.map((row) => row.label)
    assert.ok(labels.includes(item.expects), `${item.entity} rendered ${labels.join(', ')} instead of ${item.expects}`)
    for (const row of rows) {
      assert.ok(String(row.before ?? '').length > 0, `${item.entity} rendered an empty Before`)
      assert.ok(String(row.after ?? '').length > 0, `${item.entity} rendered an empty After`)
      assert.notEqual(String(row.before), String(row.after), `${item.entity} rendered an unchanged pair as a change`)
    }
  }
})

test('every field label a fixture produces is readable in the Khmer pack too', () => {
  const kmCtx = { ...ctx, label: labelKm, t: (key: string) => km[key] || key }
  for (const item of BEFORE_AFTER) {
    const [row] = ENTITY_RECORDS_ADAPTER.fieldRows(recordFor(item.entity, item.before, item.after), kmCtx)
    assert.notEqual(row.label, item.expects, `${item.entity}'s field label '${row.label}' is still the English word in the Khmer pack`)
    // Differing from the English pack word is not enough: the Title-Cased
    // column ("Telegram Topic Shift") differs from it too, and is English.
    assert.match(row.label, /[\u1780-\u17FF]/, `${item.entity}'s field label '${row.label}' has no Khmer in the Khmer pack`)
  }
})

test('every column an expense audit records reads in Khmer', () => {
  // Found, not listed: a delete records the whole expense, so each column the
  // Worker audits must have a pack word, not a Title-Cased English column.
  const columns = new Set<string>()
  for (const [file, name] of [['routes/fees.ts', 'FEE_AUDIT_COLUMNS'], ['lib/reviewApply.ts', 'FEE_DELETE_AUDIT_COLUMNS']]) {
    const list = stripComments(read(`../../cloudflare/src/${file}`)).match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\] as const`))
    assert.ok(list, `${file} no longer declares ${name}`)
    for (const match of list[1].matchAll(/'([a-z_]+)'/g)) columns.add(match[1])
  }
  assert.ok(columns.size >= 9, `expected the nine expense columns, found ${[...columns].join(', ')}`)
  for (const column of columns) {
    assert.match(entityFieldLabel(column, labelKm), /[\u1780-\u17FF]/, `expense column ${column} reads '${entityFieldLabel(column, labelKm)}' in the Khmer pack`)
  }
  // POSITIVE CONTROL: a column with no pack word has no Khmer, so the loop above can fail.
  assert.doesNotMatch(entityFieldLabel('fee_teleporter_id', labelKm), /[\u1780-\u17FF]/)
})

test('every Telegram topic key the Worker writes reads as its Settings words, in both packs', () => {
  // Found, not listed: the fixed list both writers draw from (routes/settings.ts
  // and the /settopic save validate against it). A family added there without a
  // word here fails this case instead of reaching the Audit Log as Title Case.
  const telegram = stripComments(read('../../cloudflare/src/lib/telegram.ts'))
  const list = telegram.match(/export const TELEGRAM_TOPIC_KEYS = \[([\s\S]*?)\] as const/)
  assert.ok(list, 'lib/telegram.ts no longer declares TELEGRAM_TOPIC_KEYS')
  const families = [...list[1].matchAll(/'telegram_topic_([a-z_]+)'/g)].map((match) => match[1])
  assert.ok(families.length >= 8, `expected the eight topic families, found ${families.join(', ')}`)
  const kmCtx = { ...ctx, label: labelKm, t: (key: string) => km[key] || key }
  for (const family of families) {
    const field = `telegram_topic_${family}`
    const packKey = `telegram_topic_${family}_label`
    assert.equal(typeof en[packKey], 'string', `English is missing ${packKey}`)
    assert.equal(typeof km[packKey], 'string', `Khmer is missing ${packKey}`)
    const record = recordFor('settings', { [field]: '' }, { [field]: '12' })
    const [enRow] = ENTITY_RECORDS_ADAPTER.fieldRows(record, ctx)
    const [kmRow] = ENTITY_RECORDS_ADAPTER.fieldRows(record, kmCtx)
    assert.equal(enRow.label, `${en.telegram_topics_title} - ${en[packKey]}`, `${field} in English`)
    assert.equal(kmRow.label, `${km.telegram_topics_title} - ${km[packKey]}`, `${field} in Khmer`)
    assert.equal(enRow.after, '12')
  }
})

test('the Audit Log page labels its own Field | Before | After rows with the same field words', () => {
  // The page's detail float builds its rows with buildAuditFieldDiff, not the
  // records adapter. Handed no vocabulary it Title-Cases the column, so a
  // /settopic row read "Telegram Topic Shift" in the Khmer pack.
  const kmField = (key: string) => entityFieldLabel(key, labelKm)
  const pair = buildAuditFieldDiff(JSON.stringify({ telegram_topic_shift: '' }), JSON.stringify({ telegram_topic_shift: '12' }), kmField)
  assert.equal(pair.length, 1)
  assert.equal(pair[0].label, `${km.telegram_topics_title} - ${km.telegram_topic_shift_label}`)
  assert.equal(pair[0].after, '12')
  // A nested field is named segment by segment, Parent - Child, in the pack.
  const nested = buildAuditFieldDiff(null, JSON.stringify({ address: { phone: '012' } }), kmField)
  assert.equal(nested[0].label, `${km.address} - ${km.phone}`)
  // POSITIVE CONTROL: with no vocabulary the builder still Title-Cases, so the
  // cases above prove the vocabulary is what named them.
  assert.equal(buildAuditFieldDiff(JSON.stringify({ exchange_rate: 1 }), JSON.stringify({ exchange_rate: 2 }))[0].label, 'Exchange Rate')

  // A column that stores a word of a fixed list is read in the pack's words too: the Operation of a removal is stored as count, broken or lost.
  const [sorted] = buildAuditFieldDiff(JSON.stringify({ removal_kind: null }), JSON.stringify({ removal_kind: 'lost' }), kmField, (key, value) => entityFieldValue(key, value, labelKm))
  assert.deepEqual([sorted.label, sorted.before, sorted.after], [km.stock_reason_counts_as, null, km.stock_kind_lost])
  const [record] = auditRowsToRecords([{ id: 9, action: 'loss_sort', entity: 'inventory', created_at: '2026-12-28 03:00:00', old_value: JSON.stringify({ removal_kind: 'count' }), new_value: JSON.stringify({ removal_kind: 'broken' }) }] as never)
  const [operation] = ENTITY_RECORDS_ADAPTER.fieldRows(record, { ...ctx, label: labelKm })
  assert.deepEqual([operation.before, operation.after], [km.stock_reason_no_loss, km.stock_kind_broken])
  assert.equal(entityFieldValue('reason', 'lost', labelKm), 'lost', 'control: the same word in a text a person wrote stays as written')
  // An administrator said what a reason counts as: the server's own line, read in the pack's words, the shop's reasons as they are.
  const { marks = '' } = markHistory([{ type: 'adjust', label: 'Expired', counts_as: 'broken' }, { type: 'adjust', label: 'lost in van', counts_as: null }], [{ type: 'adjust', label: 'lost in van', counts_as: 'lost' }, { type: 'adjust', label: 'Sample', counts_as: 'none' }])
  assert.deepEqual([entityFieldLabel('marks', labelKm), entityFieldValue('marks', marks, labelKm)], [km.stock_reason_counts_as,
    `Expired: ${km.stock_kind_broken} → ${km.deleted}; lost in van: ${km.stock_reason_not_set} → ${km.stock_kind_lost}; Sample: ${km.stock_reason_not_set} → ${km.stock_reason_no_loss}`])

  // And the page hands its pack to both blocks: the pair and the context.
  const page = read('../src/components/utils-settings/AuditLog.tsx')
  assert.match(page, /const fieldLabelFor = \(key: string\) => entityFieldLabel\(key, vocab\)/)
  assert.match(page, /const fieldValueFor = \(key: string, value: string\) => entityFieldValue\(key, value, vocab\)/)
  assert.match(page, /const fieldDiffRows = buildAuditFieldDiff\(detailLog\.old_value, detailLog\.new_value, fieldLabelFor, fieldValueFor\)/)
  assert.match(page, /const contextRows = buildAuditFieldDiff\(null, detailLog\.details, fieldLabelFor, fieldValueFor\)/)
})

test('a record type with no pair still renders: the row, and no change table', () => {
  for (const entity of NAMED_ONLY) {
    const record = recordFor(entity, null, null)
    assert.ok(record, `${entity} produced no record at all`)
    assert.equal(record.actor_username, 'dara', `${entity} lost the actor`)
    assert.equal(ENTITY_RECORDS_ADAPTER.fieldRows(record, ctx).length, 0)
  }
})

test('POSITIVE CONTROL: an unchanged save renders no change rows at all', () => {
  assert.equal(ENTITY_RECORDS_ADAPTER.fieldRows(
    recordFor('product', { selling_price_usd: 3 }, { selling_price_usd: 3 }),
    ctx,
  ).length, 0)
})

test('DRIFT GUARD: no Worker file writes before/after without a fixture here', () => {
  // Every file that builds an audit field pair, found rather than assumed.
  // Named folder/file: routes/telegram.ts and lib/telegram.ts are two files,
  // and covering one must not silently cover the other.
  const roots = ['routes', 'lib']
  const writers: string[] = []
  for (const root of roots) {
    const dir = fileURLToPath(new URL(`../../cloudflare/src/${root}`, import.meta.url))
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.ts')) continue
      const source = stripComments(readFileSync(`${dir}/${name}`, 'utf8'))
      if (/changedFields\(|auditChangeColumns\(/.test(source)) writers.push(`${root}/${name}`)
    }
  }
  // lib/audit.ts defines the helpers; every other writer must appear in the
  // fixture table above, and the table must not name a file that stopped
  // writing pairs.
  const covered = new Set(BEFORE_AFTER.map((item) => `${item.dir ?? 'routes'}/${item.writtenBy}`))
  const unexpected = writers.filter((name) => name !== 'lib/audit.ts' && !covered.has(name))
  assert.deepEqual(unexpected, [], `these Worker files now write a before/after pair: ${unexpected.join(', ')} -- add their entity to BEFORE_AFTER and to AUDIT_ENTITY_LABELS`)
  for (const name of covered) {
    assert.ok(writers.includes(name), `the fixture table claims ${name} writes a pair, and it no longer does`)
  }
  assert.ok(writers.length >= 8, `expected the known writers, found ${writers.join(', ')}`)
})

test('the Audit Log page names actions and record types from the shared vocabulary', () => {
  const page = read('../src/components/utils-settings/AuditLog.tsx')
  assert.match(page, /import \{ auditActionLabel, auditEntityLabel, type LabelFn \}/)
  assert.match(page, /return auditEntityLabel\(raw, label\)/)
  assert.match(page, /return auditActionLabel\(key, vocab\)/)
  // The Title-Case-the-raw-column renderer is gone from both places it lived.
  assert.doesNotMatch(page, /const labelFor = \(key: string\) => key\.replace/)
  assert.doesNotMatch(page, /if \(!raw\) return 'System'/)
  // And the detail float still renders the pair as field, before, after --
  // through the one line component both of its blocks share.
  assert.match(page, /fieldDiffRows\.map\(\(row\) => <AuditFieldDiffLine/)
  const line = read('../src/components/utils-settings/AuditFieldDiffLine.tsx')
  assert.match(line, /\{row\.label\}/)
  assert.match(line, /\{row\.before\}[\s\S]{0,200}\{row\.after\}/)
})

if (failed) { console.error(`${failed} audit entity label case(s) failed`); process.exit(1) }
console.log('audit log entity labels: all cases pass')
