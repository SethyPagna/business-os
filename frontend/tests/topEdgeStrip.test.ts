// Owner's iPad mini held sideways, 27 Dec 2026: iPadOS blurred the top of the page. No computer browser shows it, so the source is checked:
// the strip whose colour the system reads must stand in the page from the first frame, at every width, in the top bar's own colours.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const read = (file: string) => fs.readFileSync(path.join(import.meta.dirname, '..', file), 'utf8').replace(/\r\n/g, '\n')
const page = read('index.html')
const chrome = read('src/components/navigation/nav-chrome.css')

assert.match(page, /<body>\s*<div class="top-edge" aria-hidden="true"><\/div>/, 'the strip is the first thing in the page')
const block = /@supports \(-webkit-touch-callout: none\) \{\s*@media \(display-mode: standalone\) \{([\s\S]*?\n        \})\n      \}/.exec(page)?.[1] || ''
const light = /\n\s*\[data-business-os-initial-route="admin"\] \.top-edge \{([^}]*)\}/.exec(block)?.[1] || ''
assert.match(light, /position: fixed;\s*top: 0;\s*left: 0;\s*right: 0;/, 'fixed and as wide as the page')
assert.ok(Number(/height: (\d+)px/.exec(light)?.[1]) > 10, 'higher than the 10 px the system asks for')
assert.match(light, /pointer-events: none;/, 'it never takes a tap')
assert.match(light, /background-clip: text;/, 'it paints nothing itself')
assert.equal((page.match(/\.top-edge/g) || []).length, 2, 'no other rule touches it: hidden once, the system forgets its colour')
assert.doesNotMatch(block, /display: none|min-width|max-width|orientation/, 'the same at every width and in both directions')
const surface = [...chrome.matchAll(/--nav-surface: ([^;]+);/g)].map((match) => /#[0-9a-f]{6}/i.exec(match[1])?.[0])
assert.equal(/background-color: (#[0-9a-f]{6})/i.exec(light)?.[1], surface[0], 'the light colour of the top bar')
assert.equal(/\.dark\[data-business-os-initial-route="admin"\] \.top-edge \{ background-color: (#[0-9a-f]{6})/i.exec(block)?.[1], surface[1], 'the dark colour of the top bar')
// A shop with its own menu colour (Settings, Appearance): the strip takes it together with the bar, in light and dark.
const own = /const sidebarSels = \[([\s\S]*?)\n\s*\]\n/.exec(read('src/AppContext.tsx'))?.[1] || ''
assert.ok(own.includes("'header.fixed'") && own.includes("'.top-edge'"), 'the shop\'s own menu colour reaches the strip')
console.log('topEdgeStrip: all checks passed')
