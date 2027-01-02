import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/components/shared/PagerActionRow.tsx', import.meta.url), 'utf8')

assert.match(source, /grid-cols-\[2\.5rem_minmax\(0,1fr\)_2\.5rem\]/, 'equal 40px side tracks keep the pager on the page centreline')
assert.match(source, /inline-grid w-full/, 'avoid the global mobile .grid important gap selector while retaining full-width grid layout')
assert.match(source, /gap-0/, 'narrow Khmer pagers retain their full center-track width')
assert.equal((source.match(/w-10 min-w-0/g) || []).length, 2, 'missing or permission-hidden actions retain identical bounded slots')
assert.match(source, /justify-start/, 'Shift occupies the left edge of its slot')
assert.match(source, /justify-center">\{children\}/, 'the pager stays centered in the flexible middle track')
assert.match(source, /justify-end/, 'the page-specific action occupies the right edge of its slot')
assert.match(source, /children: ReactNode/, 'the centered pager is required')
assert.match(source, /leading\?: ReactNode/)
assert.match(source, /trailing\?: ReactNode/)

console.log('PASS shared pager action row keeps a true center with equal bounded side slots')

// ToolbarPagerRow: buttons with words at the ends; the pager, never a button, takes a second line.
const toolbarRow = readFileSync(new URL('../src/components/shared/ToolbarPagerRow.tsx', import.meta.url), 'utf8')
for (const [from, side] of [['min-[390px]', '1fr'], ['sm', 'minmax(max-content,1fr)']]) {
  // From sm the side tracks never get narrower than their buttons: at 768 px beside the menu a button lay on the pager.
  assert.ok(toolbarRow.includes(`${from}:grid-cols-[${side}_auto_${side}]`), `${from}: equal side tracks keep the pager on the centre line`)
  assert.ok(toolbarRow.includes(`${from}:col-start-2 ${from}:row-start-1`), `${from}: the pager joins the buttons' line`)
}
assert.match(toolbarRow, /data-row-pager="" className=\{`col-span-2 [^`]*\$\{sides \? 'row-start-2' : 'row-start-1'\}/, 'narrower, the pager has its own centred line; alone it needs no second line')
assert.match(toolbarRow, /data-row-leading="" className=\{`col-start-1 row-start-1 /)
assert.match(toolbarRow, /data-row-trailing="" className=\{`col-start-2 row-start-1 /, 'the buttons stay on the first line')
assert.match(toolbarRow, /inline-grid w-full/, 'not the phone-wide .grid gap rule')
assert.ok(toolbarRow.includes("onePage: 'max-sm:hidden'") && toolbarRow.includes("onePage: 'max-[389px]:hidden'"), 'a single page needs no second line where the pager would take one')
for (const page of ['returns/Returns', 'fees/FeesPage']) assert.match(readFileSync(new URL(`../src/components/${page}.tsx`, import.meta.url), 'utf8'), /onePage=\{/, `${page} says when there is one page`)
console.log('PASS shared toolbar pager row')
