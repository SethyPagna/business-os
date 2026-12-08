// Google Translate now rewrites the storefront on request, so what must never be translated has to
// carry the marker: product names, brand names, prices, the shop's name, account and contact
// names and phone numbers. This pins every place the redesign prints one of those and that
// already carries translate="no" (or the notranslate class), plus the language menu itself.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const frontend = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (relative: string) => fs.readFileSync(path.join(frontend, 'src/components/catalog', relative), 'utf8')
const failures: string[] = []
// From the opening "<tag" to the ">" that closes it: a ">" inside {...} (an arrow function, a comparison) does not count.
const openingTag = (source: string, tagStart: string): string => {
  const start = source.indexOf(tagStart)
  let depth = 0
  for (let at = start; at >= 0 && at < source.length; at += 1) {
    if (source[at] === '{') depth += 1
    else if (source[at] === '}') depth -= 1
    else if (source[at] === '>' && depth === 0) return source.slice(start, at + 1)
  }
  return source.slice(Math.max(start, 0))
}
const check = (name: string, run: () => void) => {
  try {
    run()
  } catch (error) {
    failures.push(`${name}: ${(error as Error).message.split('\n')[0]}`)
  }
}

check('header: business name, tagline and the brand label are marked', () => {
  const surface = read('CatalogPreviewSurface.tsx')
  assert.match(surface, /<div className="notranslate truncate[^>]*translate="no"[^>]*>\s*\{displayConfig\.businessName\}/)
  assert.match(surface, /<h1[\s\S]{0,400}translate="no"/)
  assert.match(surface, /notranslate hidden truncate[^>]*translate="no"[^>]*>\s*\{displayConfig\.businessTagline\}/)
})

check('language menu: every label is marked, so a page translator never rewrites a language name', () => {
  // The language menu moved into the bottom-right dock (6.0.2898).
  assert.match(read('PortalDock.tsx'), /<span translate="no" className="notranslate">\{option\.label\}<\/span>/)
})

check('product card: name, brand chip and price are marked', () => {
  const card = read('CatalogProductsSection.tsx')
  assert.match(card, /translate="no"\s*title=\{productHeading\}/)
  assert.match(card, /<div translate="no" className=\{`notranslate min-w-0 break-words font-semibold[^`]*`\}>\s*\{pricePresentation\?\.primaryText\}/)
  assert.match(card, /<span className="notranslate min-w-0 break-words" translate="no">\{chip\.label\}<\/span>/)
})

check('product sheet: title, price and shop name are marked', () => {
  const flyout = read('ProductDetailFlyout.tsx')
  assert.match(flyout, /id=\{titleId\} translate="no"/)
  assert.match(flyout, /<div translate="no" className="notranslate text-xl font-semibold[^"]*">\s*\{view\.pricePresentation\.primaryText\}/)
  assert.match(flyout, /<div translate="no" className="notranslate font-medium[^"]*">\{shopName\}<\/div>/)
})

check('My List: the product name and the price are marked', () => {
  const list = read('PortalListPage.tsx')
  assert.match(list, /getKhmerTextProps\(row\.name, '[^']*\bnotranslate\b[^']*'\)\}>\{row\.name\}/)
  assert.match(list, /<div translate="no" className="notranslate[^"]*">\{row\.priceText\}<\/div>/)
})

check('About and the Assistant: the shop name, tagline, owner [[ ]] spans and recommended product rows are marked', () => {
  const tabs = read('CatalogSecondaryTabs.tsx')
  assert.match(tabs, /<span key=\{index\} translate="no" className="notranslate">\{segment\.text\}<\/span>/)
  assert.match(tabs, /<h2 className="notranslate[^"]*" translate="no">/)
  assert.match(tabs, /translate="no" className="notranslate break-words text-sm font-semibold leading-6[^"]*">\{heading\}<\/div>/)
  assert.match(tabs, /translate="no" className="notranslate break-words text-xs leading-5[^"]*">\{shopLine\}<\/div>/)
  assert.match(tabs, /<span translate="no" className="notranslate">\{priceLabel\}<\/span>/)
})

check('Contact menu: Latin account names and numbers are marked', () => {
  assert.match(read('PortalSocialRow.tsx'), /if \(latin\) return <span translate="no" lang="en" dir="ltr" className=\{`notranslate \$\{wrap\}`\}>/)
})

check('Theme button: its name is fresh text that changes with the state, not an attribute Google has rewritten', () => {
  const dock = read('PortalDock.tsx')
  const header = dock.slice(dock.indexOf('export function PortalHeaderControls'))
  const button = header.slice(header.indexOf('const themeButton'), header.indexOf('return (', header.indexOf('const themeButton')))
  assert.doesNotMatch(button, /aria-label=\{themeLabel\}/, 'a translated attribute is not re-translated after the button is re-mounted')
  assert.match(button, /<span key=\{darkMode \? 'to-light' : 'to-dark'\} className="pointer-events-none absolute inset-0 overflow-hidden opacity-0">\{themeLabel\}<\/span>/, 'the name is a text node of the re-keyed span')
  assert.doesNotMatch(button, /sr-only/, 'Google never translates a lone late text node in a 1 px clipped box (real run, 7 Dec 2026)')
  const tag = openingTag(button, '<button')
  assert.match(tag, /onClick=\{toggleTheme\}>$/, 'the cut is the whole opening tag of the button')
  assert.doesNotMatch(tag, /key=/, 'the button itself is not re-mounted: a keyboard visitor keeps focus on it after a toggle')
  assert.match(openingTag(button.replace('<button', '<button key={darkMode ? \'a\' : \'b\'}'), '<button'), /key=/, 'positive control: a key put back on the button is seen')
})

check('More menu: the Theme row translates label and value together (a half-translated "Thème Light" is wrong)', () => {
  const dock = read('PortalDock.tsx')
  const row = dock.slice(dock.lastIndexOf("label={copy('dockTheme'"), dock.lastIndexOf('onClick={() => { closeMenu(); toggleTheme() }}'))
  assert.doesNotMatch(row, /notranslate|translate="no"/, 'the value follows the label')
  assert.match(row, /<span key=\{darkMode \? 'dark' : 'light'\}>/, 'a state-driven value is re-mounted on every toggle so it is translated again')
})

check('Contact actions: the account name in the accessible name is marked, never an attribute Google translates', () => {
  const dock = read('PortalDock.tsx')
  const action = dock.slice(dock.indexOf('const action = (href'), dock.indexOf('return (', dock.indexOf('const action = (href') + 400))
  assert.doesNotMatch(action, /aria-label=/, 'an aria-label with the account name gets translated ("Page d\'exemple Facebook")')
  assert.match(action, /<span className="sr-only">[\s\S]*?<PortalSocialText text=\{accountName\}/)
  assert.match(action, /const accountName = channel\.platform === 'phone' \? channel\.label : `\$\{channel\.platformName\} \$\{channel\.label\}`/, 'the phone line is "Call us: <number>", not "Call us: Call <number>"')
})

assert.deepEqual(failures, [], `no-translate markers:\n  ${failures.join('\n  ')}`)
console.log('PASS names, brands, prices, the shop name and the language menu carry the no-translate marker')
