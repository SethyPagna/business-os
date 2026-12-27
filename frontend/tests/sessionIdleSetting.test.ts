// Mounted DeviceApprovals: the row that says when unused sign-ins end. The choices come from the Worker, a change is confirmed first,
// and a Worker without the rule shows no row (an open page can be newer than the Worker during a release).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createElement } from 'react'
import { createHarness, accessibleText } from './mountedComponentHarness.ts'

type SelectProps = { value: number; options: Array<{ value: number; label: string }>; onChange: (value: string) => void; ariaLabel: string; disabled: boolean }

const pack = (name: string) => JSON.parse(fs.readFileSync(new URL(`../src/lang/${name}.json`, import.meta.url), 'utf8')) as Record<string, string>
const harness = await createHarness({ observe: ['components/shared/AppSelect.tsx'] })

async function mountPanel(language: 'en' | 'km', idle: { idleDays?: number; idleChoices?: number[] }) {
  const words = pack(language)
  const t = (key: string) => words[key] || ''
  const saved: number[] = []
  const notices: string[] = []
  let select: SelectProps | null = null
  let days = idle.idleDays
  const surface = await harness.mount({
    component: 'components/users/DeviceApprovals.tsx', props: { t, notify: (message: string) => { notices.push(message) } },
    app: { user: { id: 1, username: 'synthetic-admin', role_code: 'admin', organization_id: 1 }, syncUrl: 'https://synthetic.invalid', t },
    doubles: {
      // The menu itself opens in a portal; here every choice is a plain button that reports its value the same way.
      'components/shared/AppSelect.tsx': { default: (props: SelectProps) => {
        select = props
        return createElement('div', null, props.options.map((option) => createElement('button', { key: option.value, type: 'button', disabled: props.disabled, onClick: () => props.onChange(String(option.value)) }, option.label)))
      } },
      'api/deviceAdminTransport.ts': {
        getPendingDevices: () => Promise.resolve({ devices: [] }),
        getAllDevices: () => Promise.resolve({ devices: [] }),
        getLiveSessions: () => Promise.resolve({ sessions: [], ...idle, ...(days ? { idleDays: days } : {}) }),
        getShopDevices: () => Promise.resolve({ shopDevices: [] }),
        saveSessionIdleDays: (next: number) => { saved.push(next); days = next; return Promise.resolve({ idleDays: next }) },
      },
    },
  })
  await surface.settle()
  const button = (label: string) => surface.findAll((node) => node.tagName === 'BUTTON' && accessibleText(node).trim() === label)[0]
  return { surface, words, saved, notices, button, select: () => select }
}

try {
  for (const language of ['en', 'km'] as const) {
    const panel = await mountPanel(language, { idleDays: 30, idleChoices: [7, 14, 30, 60, 90] })
    const { words } = panel
    assert.ok(panel.surface.text().includes(words.session_idle_label), `${language}: the row is on the panel`)
    assert.equal(panel.select()?.value, 30)
    assert.deepEqual(panel.select()?.options.map((option) => option.label), [7, 14, 30, 60, 90].map((count) => words.session_idle_days_option.replace('{days}', String(count))))
    assert.equal(panel.select()?.ariaLabel, words.session_idle_label)

    const choose = (days: number) => panel.surface.click(panel.button(words.session_idle_days_option.replace('{days}', String(days))))
    await choose(7)
    assert.ok(panel.surface.text().includes(words.session_idle_confirm_message), `${language}: the change is explained before it is made`)
    assert.deepEqual(panel.saved, [], 'nothing is sent before the answer')
    await panel.surface.click(panel.button(words.cancel))
    assert.deepEqual(panel.saved, [])
    assert.equal(panel.select()?.value, 30, 'Cancel leaves the old value')

    await choose(7)
    await panel.surface.click(panel.button(words.confirm))
    assert.deepEqual(panel.saved, [7])
    assert.equal(panel.select()?.value, 7, 'the panel shows what the Worker stored')
    assert.deepEqual(panel.notices, [words.saved])

    await choose(7)
    assert.ok(!panel.surface.text().includes(words.session_idle_confirm_message), 'the value it already has asks nothing')
    assert.deepEqual(panel.saved, [7])
    await panel.surface.unmount()
  }

  const older = await mountPanel('en', {})
  assert.ok(!older.surface.text().includes(older.words.session_idle_label), 'an older Worker shows no row')
  await older.surface.unmount()
  console.log('PASS sessionIdleSetting')
} finally {
  await harness.close()
}
