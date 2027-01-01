// What fails on an iPhone or iPad and can be seen in the source. e2e/every-page-apple.spec.ts measures the screens;
// tests/iosLayoutGuards.test.ts holds the shell rules. Each accepted use is counted with its reason, so a new one
// is red and a mended one has to leave the list.
//
// Run: node tests/appleCodeGuards.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

const SRC = path.join(import.meta.dirname, '..', 'src')
const files: Array<[string, string]> = (fs.readdirSync(SRC, { recursive: true }) as string[])
  .map((name) => name.replaceAll('\\', '/'))
  .filter((name) => /\.(tsx?|css)$/.test(name) && !name.startsWith('lang/'))
  .map((name) => [name, fs.readFileSync(path.join(SRC, name), 'utf8')])

const parsed = files.filter(([name]) => !name.endsWith('.css'))
  .map(([name, text]) => [name, ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, name.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)] as const)

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  node.forEachChild((child) => walk(child, visit))
}

/** Counts of offending places per file. */
function scan(match: (node: ts.Node, file: ts.SourceFile) => boolean): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const [name, source] of parsed) walk(source, (node) => { if (match(node, source)) counts[name] = (counts[name] || 0) + 1 })
  return counts
}

const literal = (node: ts.Node): string | null => ts.isStringLiteralLike(node) ? node.text
  : ts.isTemplateExpression(node) ? node.head.text + node.templateSpans.map((span) => `\${}${span.literal.text}`).join('') : null

function rule(name: string, found: Record<string, number>, accepted: Record<string, [number, string]> = {}): void {
  const expected = Object.fromEntries(Object.entries(accepted).map(([file, [count]]) => [file, count]))
  assert.deepEqual(found, expected, `${name}\nfound ${JSON.stringify(found)}\naccepted ${JSON.stringify(expected)}`)
  console.log(`PASS ${name}`)
}

rule('no <datalist> and no list= (an iPhone shows no arrow): use shared/SuggestionTextInput', scan((node) =>
  (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && (node.tagName.getText() === 'datalist'
    || (/^(input|SearchInput)$/.test(node.tagName.getText()) && node.attributes.properties.some((p) => ts.isJsxAttribute(p) && p.name.getText() === 'list')))))

rule('requestIdleCallback has a fallback (Safari has none)', scan((node, source) =>
  ts.isCallExpression(node) && /requestIdleCallback$/.test(node.expression.getText())
  && !/typeof [\w.]*requestIdleCallback\w* === 'function'|if \([\w.]*requestIdleCallback\)/.test(source.text)))

rule('no raw 100vh in components (the Safari bars cover the end): h-screen, min-h-screen or dvh', scan((node) => {
  const text = literal(node)
  return Boolean(text && /\b100vh\b/.test(text))
}), { 'utils/printReceipt.ts': [1, 'the printed page, not a screen'] })

rule('nothing is shown only on hover (there is no hover on a touch screen)', scan((node) => {
  const text = literal(node)
  return Boolean(text && /(^|\s)(opacity-0|invisible|hidden|max-w-0)(\s|$)/.test(text) && /group-hover:(opacity|visible|block|flex|max-w)/.test(text)
    && !text.includes('[@media(hover:none)]:'))
}), {
  'components/shared/BackgroundImportTracker.tsx': [1, 'a word that unfolds beside an icon button; the icon is always there'],
  'components/shared/NotesWidget.tsx': [1, 'a word that unfolds beside the notes tab; the tab is always there'],
  'components/users/UserProfileModal.tsx': [1, 'a hint over the picture, which is itself the button'],
})

rule('window.open, clipboard and share run inside the tap, not after an await (Safari refuses them)', scan((node) => {
  if (!ts.isCallExpression(node) || !/^(window\.open|navigator\.share|navigator\.clipboard\.write(Text)?)$/.test(node.expression.getText().replaceAll('?.', '.'))) return false
  let owner: ts.Node = node
  while (owner.parent && !ts.isFunctionLike(owner)) owner = owner.parent
  let awaited = false
  walk(owner, (inner) => { if (ts.isAwaitExpression(inner) && inner.end <= node.pos) awaited = true })
  return awaited
}), { 'utils/printReceipt.ts': [1, 'the receipt settings PDF test: a refused tab falls back to a download'] })

rule('no date text with a space (Safari may read it as Invalid Date): join with T', scan((node) => {
  if (!((ts.isNewExpression(node) && node.expression.getText() === 'Date') || (ts.isCallExpression(node) && node.expression.getText() === 'Date.parse'))) return false
  const first = node.arguments?.[0]
  const text = first ? literal(first) : null
  return Boolean(text && /^(\$\{\}|\d{4}-\d\d-\d\d) (\$\{\}|\d\d:)/.test(text))
}))

rule('no regex lookbehind (a blank page on iOS before 16.4)', scan((node) =>
  (ts.isRegularExpressionLiteral(node) && /\(\?<[=!]/.test(node.text))
  || (ts.isNewExpression(node) && node.expression.getText() === 'RegExp' && /\(\?<[=!]/.test(node.arguments?.[0]?.getText() || ''))))

rule('no month, week or datetime-local field (missing or different in Safari)', scan((node) =>
  ts.isJsxAttribute(node) && node.name.getText() === 'type' && /^["'{]+(month|week|datetime-local)/.test(node.initializer?.getText() || '')))

rule('an outline is never removed without something in its place', scan((node) => {
  const text = literal(node)
  if (!text || !/(^|\s)outline-none(\s|$)/.test(text) || /focus(-visible|-within)?:(ring|border|outline-|bg-|shadow)/.test(text)) return false
  return !/focusRingClass/.test(ts.isTemplateExpression(node) ? node.getText() : '')
}), {
  'components/catalog/CatalogEditorSurface.tsx': [1, 'a search box inside a bordered row: the row is the shape'],
  'components/catalog/CatalogProductsSection.tsx': [2, 'the search box inside a bordered row, and a list that only takes focus for the keyboard'],
  'components/catalog/PortalListPage.tsx': [1, 'a page that takes focus when it opens, not a control'],
  'components/catalog/PortalSheet.tsx': [1, 'a sheet panel, not a control'],
  'components/notes/NotesPage.tsx': [2, 'a borderless writing area: the caret shows the place'],
  'components/shared/DateTimeRangePicker.tsx': [1, 'a date box inside a bordered field'],
  'components/shared/ExportStepsDialog.tsx': [1, 'a step panel that takes focus, not a control'],
  'components/shared/NotesWidget.tsx': [2, 'a borderless writing area: the caret shows the place'],
  'components/stock-session/StockSessionLineEntry.tsx': [1, 'a region that takes focus for the keyboard, not a control'],
  'components/products/surfaces/ProductDetailModal.tsx': [1, 'a window panel, not a control'],
})

console.log('appleCodeGuards: all passed')
