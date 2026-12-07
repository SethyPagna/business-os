// Public storefront header and sections (owner, 4 Dec 2026).
// Run: node tests/publicHeaderSections.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'

let failed = 0
function runTest(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

function read(relative: string): string {
  return fs.readFileSync(new URL(relative, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
}

const surface = read('../src/components/catalog/CatalogPreviewSurface.tsx')
const page = read('../src/components/catalog/PublicCatalogPage.tsx')

runTest('D: a section change scrolls to the header row, never to the tab strip under it', () => {
  const start = surface.indexOf('const scrollToSectionStart')
  assert.ok(start > 0, 'one shared scroll helper exists')
  const helper = surface.slice(start, surface.indexOf('const handleFooterQuickLink'))
  assert.match(helper, /querySelector\('header\.portal-header-shell'\)/)
  assert.doesNotMatch(helper, /publicPortalNavRef/, 'the strip is not the scroll target')
  const tabClick = surface.slice(surface.indexOf('const handlePortalTabClick'), surface.indexOf('return (\n    <div\n      data-portal-root'))
  assert.match(tabClick, /scrollToSectionStart\(\)/)
  assert.doesNotMatch(tabClick, /rect\.top - /, 'no 4 / 12 px offset onto the strip')
  const footer = surface.slice(surface.indexOf('const handleFooterQuickLink'), surface.indexOf('const lightboxLabels'))
  assert.match(footer, /scrollToSectionStart\(\)/)
  assert.doesNotMatch(surface, /scrollIntoView\(\{ block: 'start' \}\)/)
})

runTest('D: the section lives in the address so reload, a shared link and Back land on it', () => {
  assert.match(page, /const SECTION_HASH: Record<string, string> = \{ about: 'about', products: 'products', faq: 'faq', ai: 'assistant' \}/)
  assert.match(page, /readSectionHash\(\)/)
  assert.match(page, /window\.history\.replaceState\(window\.history\.state, '', `\$\{window\.location\.pathname\}\$\{window\.location\.search\}#\$\{hash\}`\)/)
  assert.match(page, /listView === 'list' \? 'my-list'/)
})

const tabs = read('../src/components/catalog/CatalogSecondaryTabs.tsx')

runTest('E: the top About block is not a card and nothing white sits behind the picture or the logo', () => {
  const top = tabs.slice(tabs.indexOf('data-portal-about-top="true"'), tabs.indexOf('data-portal-about-top="true"') + 160)
  assert.doesNotMatch(top, /SURFACE|border|bg-|shadow/)
  const hero = tabs.slice(tabs.indexOf('data-portal-about-top="true"'), tabs.indexOf('{previewConfig.businessTagline'))
  assert.doesNotMatch(hero, /bg-white|border-white/)
  const cover = tabs.slice(tabs.indexOf('function AboutCover'), tabs.indexOf('const ABOUT_STORY_TWO_COLUMN_FROM'))
  assert.doesNotMatch(cover, /shape === 'tall' \? 'p-3/)
  assert.match(cover, /roundCover \? '!rounded-full'/, 'a square cover is shown as its circle')
})

if (failed > 0) process.exit(1)
