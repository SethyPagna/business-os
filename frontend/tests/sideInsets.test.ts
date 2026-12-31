// An iPhone held sideways is 812 to 956 px wide, so it gets the PC layout, and 47 to 62 px at each side lie under the island or the round corners.
// The side menu and the page left no room there. One place pays each side: the menu the left one, the page's shell the right one (and both below the PC layout).
// What stands inside the page adds nothing, or it would pay twice; what floats over the page is outside the shell and pays for itself.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const src = path.join(import.meta.dirname, '../src')
const read = (file: string) => fs.readFileSync(path.join(src, file), 'utf8').replace(/\r\n/g, '\n')
const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(path.join(dir, entry.name)) : [path.join(dir, entry.name)])
const LEFT = 'env(safe-area-inset-left)', RIGHT = 'env(safe-area-inset-right)'

const shell = /<main\b[^>]*?className=\{`([^`]*)`\}/.exec(read('App.tsx'))?.[1] || ''
assert.ok(shell.includes(`pl-[${LEFT}]`) && shell.includes(`pr-[${RIGHT}]`), 'the shell leaves room at both sides')
assert.match(shell, /(?:^|\s)md:pl-0(?:\s|$)/, 'in the PC layout the menu stands at the left and has that room')
assert.doesNotMatch(shell, /md:pr-0/, 'the right side stays free in the PC layout too')

const menu = /<aside className=\{`([^`]*)`\}/.exec(read('components/navigation/Sidebar.tsx'))?.[1] || ''
assert.ok(menu.includes(`w-[calc(220px+${LEFT})]`) && menu.includes(`pl-[${LEFT}]`), 'the menu is wider by the room at its left, so its colour reaches the edge and its icons do not')
assert.ok(read('components/shared/AlphaIndexRail.tsx').includes(`md:left-[calc(228px+${LEFT})]`), 'the letters stand beside the menu, wherever it ends')

const staff = files(src).filter(file => /\.(?:tsx|css)$/.test(file) && !/[\\/]catalog[\\/]|public-portal\.css$/.test(file)).map(file => ({ name: path.relative(src, file).replaceAll('\\', '/'), text: fs.readFileSync(file, 'utf8') }))
assert.ok(staff.length > 250, 'control: the staff files were read')
// A class list or a rule that names a side inset belongs to the shell, to the menu, or to something fixed over the page.
const paysInside = (text: string) => [...text.matchAll(/(?:"[^"\n]*"|`[^`]*`|'[^'\n]*'|padding[a-z-]*:[^;]*;)/g)].map(([part]) => part).filter(part => /safe-area-inset-(?:left|right)/.test(part) && !/\bfixed\b/.test(part))
assert.equal(paysInside('className="py-3 pl-[calc(0.75rem+env(safe-area-inset-left))]"').length, 1, 'control')
assert.equal(paysInside('className="fixed right-[calc(1rem+env(safe-area-inset-right))]"').length, 0, 'control')
const ELSEWHERE = new Set([
  'App.tsx', // the shell, and its floats in class lists of several parts
  'components/navigation/Sidebar.tsx', // the menu and the phone's top bar
  'components/shared/AlphaIndexRail.tsx', // a fixed column
  'components/shared/AppUpdateBanner.tsx', // a fixed bar
  'components/shared/kit/Fold.tsx', // the details beside the list: a fixed panel at the right edge
  'styles/main.css', // the shared windows, the phone's bottom bar
])
assert.deepEqual(staff.filter(({ name, text }) => !ELSEWHERE.has(name) && paysInside(text).length > 0).map(({ name }) => name), [], 'inside the page nothing pays the side room a second time')

// Fixed at the left or right edge from the PC layout on: each has the room at its own side.
const docked = (text: string) => [...text.matchAll(/(?:"[^"\n]*"|`(?:[^`$]|\$\{[^}]*\})*`)/g)].map(([part]) => part).filter(part => /\bfixed\b/.test(part) && !/\bmd:hidden\b/.test(part))
  .flatMap(part => [...part.matchAll(/(?<=[\s"`'])(?:(?:sm|md|lg):)?(?:left|right)-(?:auto|\d[\d.]*|\[[^\]]*\])(?=[\s"`'])/g)].map(([edge]) => edge))
  // The same side again for the PC layout (sm: or md:) takes the phone's place.
  .filter((edge, _index, all) => /^(?:sm|md|lg):/.test(edge) || !all.some(other => new RegExp(`^(?:sm|md):${edge.startsWith('left') ? 'left' : 'right'}-`).test(other)))
  .filter(edge => !/safe-area-inset|-auto$|left-6$/.test(edge)) // left-6: the notes window before it is placed; from then on it measures the screen itself
assert.deepEqual(docked('className="fixed right-3 md:right-5"'), ['md:right-5'], 'control')
assert.deepEqual(docked(`className="fixed right-3 md:right-[calc(1.25rem+${RIGHT})]"`), [], 'control')
assert.deepEqual(staff.filter(({ name }) => name.endsWith('.tsx')).flatMap(({ name, text }) => docked(text).map(edge => `${name}: ${edge}`)), [], 'what floats at a side keeps clear of the island')
console.log('PASS an iPhone held sideways: the menu, the page and the floats keep clear of both sides, and nothing pays twice')
