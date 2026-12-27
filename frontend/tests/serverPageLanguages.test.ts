// The Server page reads every text a person can see from the language packs, in English and in Khmer.
// This reads the source of components/server: JSX text, texts in visible attributes and object fields, sentences in any
// other string, and checks that every key asked of the packs exists in both.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { SRC, parseSource } from './storefrontCopyScan.ts'

const DIR = path.join(SRC, 'components', 'server')
const read = (name: string) => JSON.parse(fs.readFileSync(path.join(SRC, 'lang', name), 'utf8')) as Record<string, unknown>
function flatten(input: Record<string, unknown>, target: Record<string, string> = {}): Record<string, string> {
  for (const [key, value] of Object.entries(input)) {
    if (value == null || Array.isArray(value)) continue
    if (typeof value === 'object') flatten(value as Record<string, unknown>, target)
    else target[key] = String(value)
  }
  return target
}
const en = flatten(read('en.json'))
const km = flatten(read('km.json'))

const WORD = /[A-Za-z]{2,}/
const SENTENCE = /[A-Za-z]{2,}[,.:!?']?\s+[A-Za-z]{2,}/
// Units, names and machine words a person reads the same in every language.
const SAME_IN_EVERY_LANGUAGE = /^(ms|WebSocket|Cloudflare|local|server|ok)$/
const VISIBLE_ATTRIBUTES = new Set(['title', 'placeholder', 'aria-label', 'label', 'alt', 'rowLabel', 'confirmLabel', 'cancelLabel'])
const VISIBLE_FIELDS = new Set(['label', 'title', 'message', 'confirmLabel', 'cancelLabel'])
// Calls whose strings are never shown: a timeout's internal name, a stored reason, an error used as a control signal.
const INTERNAL_CALLS = /^(withLoaderTimeout|discardPendingSyncQueue!?|Error|captureActorReadScope|addEventListener|removeEventListener|downloadBlob|Blob)$/

const callName = (node: ts.CallExpression | ts.NewExpression): string => {
  let callee: ts.Expression = node.expression
  while (ts.isNonNullExpression(callee) || ts.isParenthesizedExpression(callee)) callee = callee.expression
  return ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : ''
}

const literalText = (node: ts.Node): string | null => {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(' ')
  return null
}

// `t('key') || 'English'` is never drawn: t always answers with a text or the key.
const isDeadFallback = (node: ts.Node): boolean => {
  const parent = node.parent
  if (ts.isBinaryExpression(parent) && parent.right === node) {
    let left: ts.Expression = parent.left
    while (ts.isParenthesizedExpression(left)) left = left.expression
    return ts.isCallExpression(left) && callName(left) === 't'
  }
  return ts.isCallExpression(parent) && callName(parent) === 'word'
    || ts.isConditionalExpression(parent) && ts.isCallExpression(parent.parent) && callName(parent.parent) === 'word'
}

function whereShown(node: ts.Node): 'visible' | 'hidden' | 'other' {
  let child: ts.Node = node
  for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isJsxAttribute(parent)) return VISIBLE_ATTRIBUTES.has(parent.name.getText()) ? 'visible' : 'hidden'
    if (ts.isImportDeclaration(parent) || ts.isTypeNode(parent) || ts.isExportDeclaration(parent)) return 'hidden'
    if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && INTERNAL_CALLS.test(callName(parent))) return 'hidden'
    if (ts.isCallExpression(parent) && callName(parent) === 't') return 'hidden'
    if (ts.isBinaryExpression(parent) && /^(==|===|!=|!==)$/.test(parent.operatorToken.getText())) return 'hidden'
    if (ts.isElementAccessExpression(parent) && parent.argumentExpression === child) return 'hidden'
    if (ts.isCallExpression(parent) && callName(parent) === 'notify' && parent.arguments[0] === child) return 'visible'
    if (ts.isPropertyAssignment(parent) && parent.initializer === child && VISIBLE_FIELDS.has(parent.name.getText())) return 'visible'
    if (ts.isJsxExpression(parent) && !ts.isJsxAttribute(parent.parent)) return 'visible'
  }
  return 'other'
}

function written(source: ts.SourceFile): string[] {
  const found: string[] = []
  const report = (node: ts.Node, text: string) => found.push(`${path.basename(source.fileName)}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} ${text.trim()}`)
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) {
      const text = node.text.trim()
      if (WORD.test(text) && !SAME_IN_EVERY_LANGUAGE.test(text)) report(node, text)
    }
    const text = literalText(node)
    // A placeholder name ({n}) and an example web address are not words.
    if (text !== null && WORD.test(text.replace(/\{[a-z]+\}|https?:\/\/\S+/g, '')) &&!SAME_IN_EVERY_LANGUAGE.test(text.trim()) && !isDeadFallback(node)) {
      const where = whereShown(node)
      // A ternary picking a style is not words; a sentence is words wherever it is kept.
      const plain = SENTENCE.test(text) && !/(^|\s)(dark:|text-|bg-|border|flex|animate-|h-|w-|opacity-|cursor-|space-|p[xy]?-|m[xytb]?-|rounded)/.test(text)
      if ((where === 'visible' && !/^[a-z0-9_-]+$/.test(text.trim()) && !/(dark:|text-|bg-|border-|animate-)/.test(text)) || (where !== 'hidden' && plain)) report(node, text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

function keysAsked(source: ts.SourceFile): string[] {
  const keys: string[] = []
  const collect = (node: ts.Expression) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) keys.push(node.text)
    else if (ts.isConditionalExpression(node)) { collect(node.whenTrue); collect(node.whenFalse) }
    else if (ts.isParenthesizedExpression(node)) collect(node.expression)
  }
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const name = callName(node)
      if (name === 't' && node.arguments[0]) collect(node.arguments[0])
      if (name === 'word' && node.arguments[1]) collect(node.arguments[1])
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return keys
}

// Control: each kind of planted English is seen, and keys, styles and dead fallbacks are not.
const planted = ts.createSourceFile('planted.tsx', [
  'const a = <div title="Open the door"><p>Plain words here</p>{ok ? "Saved" : null}</div>',
  "notify('It worked', 'success'); const b = { label: 'Sync Center' }; setMessage('Connection was lost')",
  "const c = <span className={ok ? 'text-red-600' : ''}>{t('sync_mode') || 'Mode'}</span>",
  'const d = `${n}s significant drift`',
].join('\n'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
assert.deepEqual(written(planted).map((line) => line.replace(/^planted\.tsx:\d+ /, '')),
  ['Open the door', 'Plain words here', 'Saved', 'It worked', 'Sync Center', 'Connection was lost', 's significant drift'])
assert.deepEqual(keysAsked(planted), ['sync_mode'])

const files = fs.readdirSync(DIR).filter((name) => /\.tsx?$/.test(name))
assert.ok(files.includes('ServerPage.tsx') && files.length >= 6, `the folder is read: ${files.join(', ')}`)

const sources = files.map((name) => parseSource(path.join(DIR, name)))
assert.deepEqual(sources.flatMap(written), [], 'English written into a Server page file')

// Keys built at run time are listed by hand; the legacy notice names a sale's state with its own key.
const RUNTIME = ['failed', 'pending', 'syncing', 'read_switch_state_on', 'read_switch_state_off', 'read_switch_state_shadow']
const keys = [...new Set([...sources.flatMap(keysAsked), ...RUNTIME])]
assert.ok(keys.length > 60, `keys are found: ${keys.length}`)
for (const key of keys) {
  assert.ok(typeof en[key] === 'string' && en[key].length > 0, `en has ${key}`)
  assert.ok(typeof km[key] === 'string' && km[key].length > 0, `km has ${key}`)
  assert.deepEqual((km[key].match(/\{[a-z]+\}/g) || []).sort(), (en[key].match(/\{[a-z]+\}/g) || []).sort(), `${key} keeps the same placeholders`)
}

const server = sources.find((source) => source.fileName.endsWith('ServerPage.tsx'))!.text
assert.doesNotMatch(server, /useLocalCopy|[ក-៿]/, 'the page has one way to read words and keeps no Khmer of its own')
assert.doesNotMatch(server, /result\.clients \?\? 0/, 'a connection that reports no device count says no count')

console.log(`PASS the Server page takes its words from the packs (${keys.length} keys)`)
