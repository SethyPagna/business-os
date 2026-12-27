import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, propsOf } from './mountedComponentHarness.ts'

// The X is how a person leaves any window: 44x44 px for a thumb, above the window's top right corner so the title has
// the whole row (owner, 27 Dec), one translated name in both the aria-label and the tooltip. A window that can be
// dragged has it there too, and is stopped low enough to keep it on the screen.

const packs = Object.fromEntries(['en', 'km'].map((lang) => [lang, JSON.parse(readFileSync(new URL(`../src/lang/${lang}.json`, import.meta.url), 'utf8'))])) as Record<string, Record<string, string>>

const harness = await createHarness()
try {
  for (const lang of ['en', 'km']) for (const draggable of [false, true]) {
    const words = packs[lang]
    const surface = await harness.mount({ component: 'components/shared/Modal.tsx', props: { title: 'Probe', onClose() {}, unsavedChanges: 'read-only', children: null, draggable }, app: { t: (key: string) => words[key] || key }, doubles: {} })
    const close = surface.find((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === words.close, `the ${lang} Close button`)
    assert.equal(close.className.trim(), 'window-close', `${lang} draggable=${draggable}: above the corner`)
    assert.equal(propsOf(close).title, words.close)
    assert.equal(close.textContent, '', 'no visible text to add a second name')
    assert.ok(surface.findAll((node) => node.className.includes?.('window-close-above')).length === 1 && surface.findAll((node) => node.className.includes?.('window-close-room')).length === 1, 'the panel and the screen leave room for it')
    await surface.unmount()
  }
  const css = readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8')
  const rule = /\.window-close \{([^}]*)\}/.exec(css)?.[1] ?? ''
  assert.match(rule, /height: 2\.75rem; width: 2\.75rem/, 'a 44px target')
  assert.match(rule, /bottom: calc\(100% \+ \.25rem\)/, 'above the window')
  const modal = readFileSync(new URL('../src/components/shared/Modal.tsx', import.meta.url), 'utf8')
  assert.match(modal, /DRAG_TOP_MARGIN = closeAbove \? 56 : DRAG_EDGE_MARGIN/, 'a dragged window keeps 56 px above it: the 44 px X and its gap')
  assert.match(modal, /const minY = DRAG_TOP_MARGIN - homeTop/)
  console.log('PASS the X is a 44 px target above every window, dragged ones included, with one translated name')
} finally {
  await harness.close()
}
