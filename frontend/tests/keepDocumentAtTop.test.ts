// Owner's iPad mini, 27 Dec 2026: after the keyboard closed, the fixed top bar covered the first row of Inventory.
// The document stood 32 points down; the staff app never scrolls it, so it is put back when nobody types.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { keepDocumentAtTop } from '../src/utils/keepDocumentAtTop.ts'

type Listener = () => void
function host({ shell = true, viewport = true }: { shell?: boolean; viewport?: boolean } = {}) {
  const events = new Map<string, Set<Listener>>(), timers = new Map<number, Listener>()
  let next = 1
  const on = (prefix: string) => (name: string, run: Listener) => { const key = prefix + name; events.set(key, (events.get(key) || new Set()).add(run)) }
  const off = (prefix: string) => (name: string, run: Listener) => { events.get(prefix + name)?.delete(run) }
  const world = {
    scrollY: 0, innerHeight: 1133, moves: 0,
    document: { activeElement: null as unknown, getElementById: (id: string) => (id === 'app-root' && shell ? {} : null) },
    visualViewport: viewport ? { height: 1133, scale: 1, offsetTop: 0, addEventListener: on('view:'), removeEventListener: off('view:') } : undefined,
    addEventListener: on(''), removeEventListener: off(''),
    setTimeout: (run: Listener) => { timers.set(next, run); return next++ }, clearTimeout: (id: number) => { timers.delete(id) },
    scrollTo: () => { world.scrollY = 0; if (world.visualViewport) world.visualViewport.offsetTop = 0; world.moves += 1 },
    fire: (name: string) => { for (const run of [...(events.get(name) || [])]) run() },
    settle: () => { const waiting = [...timers.values()]; timers.clear(); for (const run of waiting) run(); return waiting.length },
    listeners: () => [...events.values()].reduce((sum, set) => sum + set.size, 0),
  }
  return world
}
const start = (world: ReturnType<typeof host>) => { const stop = keepDocumentAtTop(world as unknown as Window); world.settle(); return stop }

{
  const world = host(); const stop = start(world)
  assert.equal(world.moves, 0, 'a document at the top is left alone')
  world.scrollY = 32; world.fire('scroll'); world.fire('scroll'); world.fire('scroll')
  assert.equal(world.scrollY, 32, 'it waits until things are quiet')
  assert.equal(world.settle(), 1, 'three scroll events lead to one check')
  assert.equal(world.scrollY, 0, 'the pushed document is put back')
  stop(); assert.equal(world.listeners(), 0, 'nothing is left behind')
}
{
  const world = host(); start(world)
  world.document.activeElement = { tagName: 'INPUT', isContentEditable: false }
  world.visualViewport!.height = 700; world.scrollY = 200; world.fire('scroll'); world.settle()
  assert.equal(world.scrollY, 200, 'while somebody types the field stays where iOS moved it')
  world.document.activeElement = { tagName: 'BODY', isContentEditable: false }; world.fire('focusout'); world.settle()
  assert.equal(world.scrollY, 200, 'the keyboard is still closing')
  world.visualViewport!.height = 1133; world.scrollY = 32; world.fire('view:resize'); world.settle()
  assert.equal(world.scrollY, 0, 'the keyboard is gone: back to the top')
}
{
  const world = host(); start(world)
  world.visualViewport!.offsetTop = 24; world.fire('view:scroll'); world.settle()
  assert.equal(world.visualViewport!.offsetTop, 0, 'a visible part that stayed behind is put back too')
}
{
  const world = host(); start(world)
  world.visualViewport!.scale = 2; world.visualViewport!.height = 566; world.scrollY = 400; world.fire('scroll'); world.settle()
  assert.equal(world.scrollY, 400, 'somebody who zoomed in stays where he looks')
}
{
  const world = host({ shell: false }); start(world)
  world.scrollY = 300; world.fire('scroll'); world.settle()
  assert.equal(world.scrollY, 300, 'the sign-in page scrolls the document itself')
}
{
  const world = host({ viewport: false }); start(world)
  world.scrollY = 32; world.fire('scroll'); world.settle()
  assert.equal(world.scrollY, 0, 'a browser without visualViewport is covered')
}
{
  // The cause itself: installed on an iPad, 100vh counts the status bar and makes the document taller than what is visible.
  const page = fs.readFileSync(path.join(import.meta.dirname, '../index.html'), 'utf8')
  const body = /\n\s*body \{([^}]*)\}/.exec(page)?.[1] || ''
  assert.match(body, /min-height: 100vh;\s*min-height: 100dvh;/, 'the body is as tall as what is visible')
}
console.log('keepDocumentAtTop: all checks passed')
