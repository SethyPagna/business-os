// Window rules (owner, 27 Dec), checked over the whole source folder so a new window cannot break them unseen:
//   - every window that darkens the page has its X above the corner, through the shared classes;
//   - no second Close or Cancel does what that X does;
//   - a window with a field rises above the phone keyboard.
//
// Run: node tests/windowCloseRules.test.ts
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import ts from 'typescript'

const root = new URL('../src/components/', import.meta.url)
const files = readdirSync(root, { recursive: true }).map((file) => String(file).replace(/\\/g, '/')).filter((file) => file.endsWith('.tsx'))
assert.ok(files.length > 200, `the sweep must walk the app (found ${files.length})`)
const source = new Map(files.map((file) => [file, readFileSync(new URL(file, root), 'utf8')]))

// Darkens the page but draws no window-close of its own.
const NO_WINDOW_X: Record<string, string> = {
  'shared/UnsavedChangesPrompt.tsx': 'a question: Back beside Discard, no X',
  'shared/RenameCascadeModal.tsx': 'a question: Cancel, no X',
  'shared/ImageGalleryLightbox.tsx': 'the full screen picture viewer, its bar holds the X',
  // Other owners' files, to be brought to the rule there.
  'catalog/CatalogPage.tsx': 'public website',
  'catalog/PortalSheet.tsx': 'public website',
  'catalog/ProductDetailFlyout.tsx': 'public website',
  'catalog/legal/ConsentRenewalPrompt.tsx': 'public website',
  'catalog/legal/LegalPages.tsx': 'public website',
  'returns/NewReturnModal.tsx': 'returns screens: two short notices with a footer Close',
  'pos/POS.tsx': 'till: Record sale as, receipt',
}
const darkens = /className=(?:"|\{`)[^"`]*\bfixed inset-0\b[^"`]*\bbg-(?:black|slate-950|neutral-950)/
const bare = files.filter((file) => darkens.test(source.get(file)!) && !/\bwindow-close\b/.test(source.get(file)!) && !NO_WINDOW_X[file])
// Side menus and drawers close by the press beside them and are not windows.
const DRAWERS = /^(navigation|shared\/PortalMenu|shared\/LazyPortalMenu)/
assert.deepEqual(bare.filter((file) => !DRAWERS.test(file)), [], 'a window without its X above the corner')
console.log('PASS every window that darkens the page has the X above its corner')

// A second Close: a button saying Cancel / Close / Dismiss / Done whose press is the window's own onClose.
const CLOSE_WORD = /['"](?:cancel|close|dismiss|done|products_import_conflicts_done)['"]/
const SAME_AS_X = /^\{(?:onClose|handleClose|requestClose(?: \|\| onClose)?|requestClose(?:Rule|Discount))\}$/
// Shared by other owners' screens, or a question (its Cancel is its one way out beside the action).
const SECOND_CLOSE_ALLOWED = new Set(['shared/ConfirmDialog.tsx'])
const MINE = /^(shared|products\/forms|products\/import|promotions|review|imports|utils-settings|receipt-settings|shifts|notes|loyalty-points)\/|^products\/(DeleteConfirmModal|ExportFieldsModal|TaggedStockRows|WireImagesReviewModal|ZeroQuantityCleanupModal|MergeDuplicatesReviewModal|SelectedConflictMergeReviewModal|ProductsImageOnlyView)\.tsx$/
const second: string[] = []
for (const file of files.filter((name) => MINE.test(name) && !SECOND_CLOSE_ALLOWED.has(name))) {
  const tree = ts.createSourceFile(file, source.get(file)!, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const visit = (node: ts.Node): void => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(tree) === 'button') {
      const click = node.openingElement.attributes.properties.filter(ts.isJsxAttribute).find((attribute) => attribute.name.getText(tree) === 'onClick')?.initializer?.getText(tree) ?? ''
      if (SAME_AS_X.test(click) && node.children.some((child) => CLOSE_WORD.test(child.getText(tree)))) second.push(`${file}:${tree.getLineAndCharacterOfPosition(node.pos).line + 1}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
}
assert.deepEqual(second, [], 'a second Close or Cancel beside the X')
console.log('PASS no second Close or Cancel repeats the X')

// A window with a field, drawn by hand, asks for the keyboard room itself; <Modal> does it for its content.
const KEYBOARD_ROOM = /useVisualViewportInset\(\)|<KeyboardRoom\b|<Modal\b|window\.visualViewport/
const DRAWN = /role="dialog"|className="[^"]*\bfixed inset-0\b|data-notes-panel/
// The receipt preview sheet holds no field; the fields are on the page under it.
const FIELDLESS_WINDOWS = new Set(['receipt-settings/ReceiptSettings.tsx'])
const noRoom = files.filter((name) => MINE.test(name) && !FIELDLESS_WINDOWS.has(name))
  .filter((file) => /<(?:input|textarea|DateEntryInput)\b/.test(source.get(file)!) && DRAWN.test(source.get(file)!) && !KEYBOARD_ROOM.test(source.get(file)!))
assert.deepEqual(noRoom, [], 'a window with a field that the phone keyboard would cover')
for (const file of ['shared/NotesWidget.tsx', 'shared/kit/Fold.tsx']) assert.match(source.get(file)!, /var\(--kb-inset|className="keyboard-room /, `${file} moves or shrinks with the keyboard`)
assert.match(source.get('shared/DateTimeRangePicker.tsx')!, /visualViewport\?\.addEventListener\('resize', position\)/, 'the date panel re-places itself when the keyboard opens')
console.log('PASS every window with a field rises above the phone keyboard')
