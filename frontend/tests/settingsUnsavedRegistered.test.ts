// Text typed in Settings and not saved stands in the shared unsaved-work list, so "Restart now" does not drop it.
import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { createHarness, propsOf, type MemoryNode } from './mountedComponentHarness.ts'

const harness = await createHarness({ observe: ['utils/dirtyWork.ts'] })
after(() => harness.close())

test('typing registers the work; typing the saved value back releases it; so does leaving', async () => {
  let registered: Array<{ pageId: string; isDirty: () => boolean; discard?: () => void }> = []
  const settings = { business_name: 'Saved shop', language: 'en' }
  const app = {
    t: (key: string) => key,
    settings,
    user: { id: 1, role_code: 'admin', permissions: { all: true } },
    notify: () => {},
    saveSettings: async () => ({ success: true }),
    loadSettings: async () => settings,
    getPermissionTier: () => 'full',
    hasPermission: () => true,
    can: () => true,
  }
  const surface = await harness.mount({
    component: 'components/utils-settings/Settings.tsx',
    props: {},
    app,
    doubles: {
      'utils/dirtyWork.ts': {
        registerDirtyWork: (entry: (typeof registered)[number]) => {
          registered.push(entry)
          return () => { registered = registered.filter((held) => held !== entry) }
        },
      },
      'api/settingsTransport.ts': { getTelegramStatus: async () => null, getUnregisteredPaymentMethods: async () => ({ missing: [] }) },
    } as never,
  })
  const name: MemoryNode = surface.find((node) => node.tagName === 'INPUT' && propsOf(node).value === 'Saved shop', 'the business name field')
  assert.equal(registered.length, 0, 'an untouched page holds nothing')
  await surface.type(name, 'Saved shop two')
  assert.equal(registered.length, 1)
  assert.equal(registered[0].pageId, 'settings')
  assert.equal(registered[0].isDirty(), true)
  await surface.type(name, 'Saved shop')
  assert.equal(registered.length, 0, 'nothing differs from what is saved')
  await surface.type(name, 'Another')
  assert.equal(registered.length, 1)
  registered[0].discard!()
  await surface.settle()
  assert.equal(registered.length, 0, 'a reset releases it')
  await surface.type(name, 'Saved anew')
  await surface.click(surface.button(/^save/i))
  assert.equal(registered.length, 0, 'saving releases it')
  await surface.type(name, 'Once more')
  assert.equal(registered.length, 1)
  registered[0].discard!()
  await surface.settle()
  // A box outside the shared form, with its own Save.
  await surface.click(surface.find((node) => node.tagName === 'BUTTON' && node.textContent.startsWith('audit_log_retention'), 'the audit log section'))
  const retention: MemoryNode = surface.find((node) => node.tagName === 'INPUT' && propsOf(node).name === 'audit_log_retention_days', 'the audit log days box')
  await surface.type(retention, '90')
  assert.equal(registered.length, 1, 'the typed number of days is held')
  registered[0].discard!()
  await surface.settle()
  assert.equal(registered.length, 0)
  // The accent colour box, stepped through with Tab.
  let accent = surface.findAll((node) => node.tagName === 'INPUT' && propsOf(node).name === 'ui_accent_color')[0]
  if (!accent) {
    await surface.click(surface.find((node) => node.tagName === 'BUTTON' && /^design_typography/.test(node.textContent), 'the design section'))
    accent = surface.find((node) => node.tagName === 'INPUT' && propsOf(node).name === 'ui_accent_color', 'the accent colour box')
  }
  const colour = String(propsOf(accent).value)
  if (propsOf(accent).onFocus) await surface.call(accent, 'onFocus', [{ target: { value: colour } }])
  await surface.call(accent, 'onBlur', [{ target: { value: colour } }])
  assert.equal(registered.length, 0, 'stepping through the accent colour is not a change')
  await surface.type(name, 'Kept')
  await surface.unmount()
  assert.equal(registered.length, 0, 'leaving releases it')
})
