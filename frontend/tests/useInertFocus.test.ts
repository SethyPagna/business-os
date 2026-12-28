// A window that is locked while a sheet stands over it gives the keyboard focus back when the sheet closes (27 Dec 2026). A locked element cannot keep the focus, so
// after a product sheet over the sale window it was on nothing: Tab started again at the top of the page, and a screen reader lost its place.
// The real hook runs over a tiny stand-in for React and the page; run: node tests/useInertFocus.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'

const source = fs.readFileSync(new URL('../src/components/shared/useInert.ts', import.meta.url), 'utf8')
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText

/** One window with a card in it, and somebody else's button outside. `draw(true)` opens the sheet over it, `draw(false)` closes it, the way React does. */
function page(refocus?: boolean) {
  class Element {
    isConnected = true
    attributes = new Set<string>()
    inside: Element[] = []
    name: string
    constructor(name: string) { this.name = name }
    setAttribute(name: string) { this.attributes.add(name) }
    removeAttribute(name: string) { this.attributes.delete(name) }
    contains(other: unknown) { return other === this || this.inside.includes(other as Element) }
    focus() { if (!(area.attributes.has('inert') && area.contains(this))) document.activeElement = this }
  }
  const body = new Element('body'), area = new Element('window'), card = new Element('card'), elsewhere = new Element('elsewhere')
  area.inside.push(card)
  const document = { body, activeElement: body as Element | null }
  const slots: any[] = []
  let at = 0
  const react = {
    useRef: (initial: unknown) => { const i = at++; return slots[i] ||= { current: initial } },
    useLayoutEffect: (run: () => unknown, deps: unknown[]) => {
      const i = at++, before = slots[i]
      if (before && deps.every((dep, k) => Object.is(dep, before.deps[k]))) return
      before?.undo?.()
      slots[i] = { deps, undo: run() }
    },
  }
  const loaded = { exports: {} as { useInert: (...args: unknown[]) => void } }
  new Function('exports', 'require', 'module', 'document', 'HTMLElement', code)(loaded.exports, () => react, loaded, document, Element)
  const ref = { current: area }
  const draw = (on: boolean, sheetTakesFocus = false) => {
    at = 0
    loaded.exports.useInert(ref, on, ...(refocus === undefined ? [] : [refocus]))
    // The browser takes the focus away from what became inert.
    if (on && area.contains(document.activeElement)) document.activeElement = sheetTakesFocus ? elsewhere : body
  }
  return { area, card, elsewhere, body, document, draw }
}
const focused = (p: ReturnType<typeof page>) => p.document.activeElement?.name

{
  const p = page()
  p.draw(false); p.card.focus()
  p.draw(true)
  assert.deepEqual([p.area.attributes.has('inert'), focused(p)], [true, 'body'], 'control: the locked window has lost the focus')
  p.draw(true)
  p.draw(false)
  assert.deepEqual([p.area.attributes.has('inert'), focused(p)], [false, 'card'], 'the focus is back on the card that opened the sheet')
  p.card.focus(); p.draw(true); p.draw(false)
  assert.equal(focused(p), 'card', 'and a second time')
}
{
  // The sheet had the focus and went away with it: nobody has it any more.
  const p = page()
  p.draw(false); p.card.focus(); p.draw(true, true)
  assert.equal(focused(p), 'elsewhere')
  p.document.activeElement = p.body
  p.draw(false)
  assert.equal(focused(p), 'card')
}
{
  // Somebody took the focus meanwhile (the search field after a pick): it stays there.
  const p = page()
  p.draw(false); p.card.focus(); p.draw(true); p.elsewhere.focus(); p.draw(false)
  assert.equal(focused(p), 'elsewhere', 'the focus is never taken from anybody')
}
{
  // The card is gone, or the focus was outside from the start: nothing is focused by force.
  const gone = page()
  gone.draw(false); gone.card.focus(); gone.draw(true); gone.card.isConnected = false; gone.draw(false)
  assert.equal(focused(gone), 'body')
  const outside = page()
  outside.draw(false); outside.elsewhere.focus(); outside.draw(true); outside.document.activeElement = outside.body; outside.draw(false)
  assert.equal(focused(outside), 'body')
}
{
  const p = page(true)
  p.draw(false); p.card.focus(); p.draw(true); p.draw(false)
  assert.equal(focused(p), 'window', 'a window that asks for the focus itself gets it, as before')
}
console.log('PASS a locked window gives the focus back to what had it, and takes it from nobody')
