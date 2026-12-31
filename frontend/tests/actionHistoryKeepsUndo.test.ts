// After every write the transport marks the reads of that channel as changed (api/http.ts route()), and recording an action is a write. The page's
// Undo list was tied to those reads: it was empty the moment it was filled, and an Undo stopped after the server's half, without a word and
// without the page's own part. The doubles below do what the real transport does; actionHistoryStaleRefusal.test.ts left it out and was green.
import assert from 'node:assert/strict'
import { createHarness, type MountedSurface, type MemoryNode } from './mountedComponentHarness.ts'

const harness = await createHarness()
let failed = 0
const user = { id: 1, username: 'owner', role_code: 'cashier', role_permissions: { products: true } }
const other = { id: 1, username: 'owner', role_code: 'cashier', role_permissions: { products: false } }

async function mount(recorded: Array<Record<string, unknown>> = []) {
  let changed: (channel: string) => void = () => { throw new Error('not mounted') }
  const calls = { created: 0, undone: 0, redone: 0, closures: [] as string[], told: [] as string[], reads: 0 }
  const notices: string[] = []
  const props = {
    notify: (message: string) => { notices.push(message) }, user, otherUser: other, recordedServerId: 91,
    entry: { label: 'Update 120 products', undo: () => { calls.closures.push('undo') }, redo: () => { calls.closures.push('redo') } },
    written: (invalidate: (channel: string) => void) => { changed = invalidate },
  }
  const surface = await harness.mount({
    component: '../tests/actionHistoryHost.ts', props, app: { page: 'products' },
    doubles: {
      'api/actionHistoryTransport.ts': {
        getActionHistory: async () => { calls.reads += 1; return { items: recorded } },
        getActionHistoryUsers: async () => [],
        createActionHistory: async () => { calls.created += 1; changed('actionHistory'); return { id: 77 } },
        updateActionHistory: async () => { changed('actionHistory'); return { success: true } },
        undoActionHistory: async () => { calls.undone += 1; changed('products'); changed('actionHistory'); return { success: true, applied: recorded.length > 0 } },
        redoActionHistory: async () => { calls.redone += 1; changed('products'); changed('actionHistory'); return { success: true, applied: false } },
      },
    },
  })
  // The harness's window has no events of its own: note what the page would be told.
  window.dispatchEvent = (event: Event) => { if (event.type === 'sync:update') calls.told.push((event as CustomEvent<{ channel: string }>).detail.channel); return true }
  return { surface, calls, notices, changed: (channel: string) => changed(channel) }
}

const press = (surface: MountedSurface, name: string): Promise<void> => surface.click(surface.find((node: MemoryNode) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === name, name))
const stateOf = (surface: MountedSurface): { canUndo: boolean; canRedo: boolean; busy: string; recorded: string[] } => JSON.parse(surface.find((node: MemoryNode) => node.getAttribute('data-state') !== null, 'state').textContent)
async function check(name: string, run: () => Promise<void>): Promise<void> {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

try {
  await check('an action stays undoable after its own record was saved; Undo and Redo do the page\'s part', async () => {
    const ctx = await mount()
    try {
      await press(ctx.surface, 'load')
      await press(ctx.surface, 'push')
      await ctx.surface.waitFor(() => ctx.calls.created === 1, 'the record')
      await press(ctx.surface, 'load')
      assert.equal(stateOf(ctx.surface).canUndo, true, 'Undo is offered')
      await press(ctx.surface, 'undo')
      await ctx.surface.waitFor(() => stateOf(ctx.surface).canRedo, 'the entry on the Redo side')
      assert.deepEqual([ctx.calls.undone, ctx.calls.closures, stateOf(ctx.surface).busy], [1, ['undo'], ''])
      await press(ctx.surface, 'redo')
      await ctx.surface.waitFor(() => stateOf(ctx.surface).canUndo, 'the entry on the Undo side again')
      assert.deepEqual([ctx.calls.redone, ctx.calls.closures, stateOf(ctx.surface).busy], [1, ['undo', 'redo'], ''])
    } finally { await ctx.surface.unmount() }
  })
  await check('a change of any other data leaves the list alone', async () => {
    const ctx = await mount()
    try {
      await press(ctx.surface, 'push')
      await ctx.surface.waitFor(() => ctx.calls.created === 1, 'the record')
      ctx.changed('')
      await press(ctx.surface, 'load')
      assert.equal(stateOf(ctx.surface).canUndo, true)
    } finally { await ctx.surface.unmount() }
  })
  await check('an Undo from the recorded list says that it is done, frees the buttons and has the page read again', async () => {
    const ctx = await mount([{ id: 91, label: 'Delete Jar', status: 'undoable', server_replayable: true, undo_payload: { applier: 'product.restore' }, redo_payload: {} }])
    try {
      await press(ctx.surface, 'load')
      await ctx.surface.waitFor(() => stateOf(ctx.surface).recorded.length === 1, 'the recorded row')
      await press(ctx.surface, 'undo-recorded')
      await ctx.surface.waitFor(() => ctx.notices.length === 1, 'the notice')
      assert.deepEqual([ctx.notices, ctx.calls.undone, stateOf(ctx.surface).busy], [['Undone'], 1, ''])
      await ctx.surface.waitFor(() => ctx.calls.told.length > 0, 'the page being told')
      assert.deepEqual(ctx.calls.told, ['fixture'])
    } finally { await ctx.surface.unmount() }
  })
  await check('somebody with other rights does not get the list of the one before', async () => {
    const ctx = await mount()
    try {
      await press(ctx.surface, 'push')
      await ctx.surface.waitFor(() => ctx.calls.created === 1, 'the record')
      await press(ctx.surface, 'sign-other')
      assert.equal(stateOf(ctx.surface).canUndo, false)
    } finally { await ctx.surface.unmount() }
  })
} finally {
  await harness.close()
}
if (failed) process.exit(1)
