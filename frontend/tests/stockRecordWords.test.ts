// No English in the Khmer list (owner, 29 Dec 2026): every movement type and every product edit action the server writes
// has a Khmer word. The lists are read from the server's own source, so a new one turns this red until it has a word.
//
// Run: node tests/stockRecordWords.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { translateMovementType } from '../src/components/inventory/movementGroups.ts'
import { auditActionLabel } from '../src/utils/auditVocabulary.ts'

const km = JSON.parse(fs.readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>
const root = fileURLToPath(new URL('../../cloudflare/src/', import.meta.url))
const sources = (fs.readdirSync(root, { recursive: true }) as string[]).filter((name) => name.endsWith('.ts')).map((name) => fs.readFileSync(path.join(root, name), 'utf8'))

const types = new Set<string>()
const actions = new Set<string>()
const quoted = (text: string): string[] => (text.match(/'[a-z_]+'/g) || []).map((value) => value.slice(1, -1))
for (const text of sources) {
  for (const match of text.matchAll(/movement_type\s*(?:IN\s*\(([^)]*)\)|(?:=|===|!==|<>)\s*('[a-z_]+'))/g)) quoted(match[1] || match[2]).forEach((type) => types.add(type))
  for (const match of text.matchAll(/movementType\s*(?:===|:)\s*('[a-z_]+')/g)) quoted(match[1]).forEach((type) => types.add(type))
  for (const match of text.matchAll(/MOVEMENT\w*TYPES[^=]*=\s*(?:new Set<string>\()?\[([^\]]*)\]/g)) quoted(match[1]).forEach((type) => types.add(type))
  // The audit helpers: the action stands just before the entity. A compared word (originalType === 'set') is not one.
  for (const match of text.matchAll(/(?:\baudit|buildAuditStatement)\(([\s\S]{0,400}?)'product'\s*,/g)) {
    quoted(match[1].slice(-90).replace(/[=!]==\s*'[a-z_]+'/g, '')).forEach((action) => actions.add(action))
  }
  // Rows written with their own INSERT, the action as a literal; bound ones are the two replay words or a named constant.
  for (const match of text.matchAll(/INSERT INTO audit_logs[^`]{0,300}?'([a-z_]+)','product'/g)) actions.add(match[1])
  for (const match of text.matchAll(/_FOLD_ACTION\s*=\s*'([a-z_]+)'/g)) actions.add(match[1])
}

// A scanner that finds nothing would pass everything.
for (const type of ['sale', 'add', 'remove', 'damage_in', 'damage_reversal', 'supplier_return_reversal', 'delete', 'reconciliation_remove']) assert.ok(types.has(type), `the scan found ${type}`)
for (const action of ['create', 'update', 'fold', 'merge_duplicate', 'zero_quantity_delete', 'conflict_mark', 'conflict_unmark', 'supplier_backfill', 'stock_revert', 'stock_movement_reason_edit', 'stock_tagged_dispose', 'stock_tagged_restore', 'cost_override', 'action_undo']) assert.ok(actions.has(action), `the scan found ${action}`)

const khmer = (value: string): boolean => /[\u1780-\u17ff]/.test(value) && !/[A-Za-z]/.test(value)
const inKhmer = (key: string): string | undefined => km[key]
const missingTypes = [...types].filter((type) => !khmer(translateMovementType(type, inKhmer))).sort()
assert.deepEqual(missingTypes, [], 'movement types without a Khmer word')
const missingActions = [...actions].filter((action) => !khmer(auditActionLabel(action, (key: string, fallback: string) => km[key] || fallback))).sort()
assert.deepEqual(missingActions, [], 'product edit actions without a Khmer word')
console.log(`PASS ${types.size} movement types and ${actions.size} edit actions read in Khmer`)
