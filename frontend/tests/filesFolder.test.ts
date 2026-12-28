// The other files of the Files folder: the file picker's tiles, count and one close; the AI key form's needed fields; the AI
// screens and the delete windows in Khmer and with no second Cancel. Mounts the real parts.
//
// Run: node tests/filesFolder.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const load = (code: string) => JSON.parse(readFileSync(new URL(`../src/lang/${code}.json`, import.meta.url), 'utf8')) as Record<string, string>
const en = load('en')
const km = load('km')
const USER = { id: 7, organization_id: 1, name: 'Owner', role_code: 'admin' }
const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(USER) }, observe: [] })
let failed = 0
const mounted: MountedSurface[] = []
type Query = Record<string, unknown>

const app = (pack: Record<string, string>) => ({
  t: (key: string) => pack[key] ?? key, notify: () => {}, user: USER, authReady: true, page: 'files', settings: {}, language: 'en', navigateTo: () => {},
  can: () => true, hasPermission: () => true, hasFeature: () => true, getPermissionTier: () => 'full',
})
const rows = [1, 2].map((id) => ({ id, logical_id: `${id}:asset`, original_name: `photo-${id}.webp`, public_path: `/uploads/photo-${id}.webp`, media_type: 'image', byte_size: 1024, usageCount: id - 1, canDelete: id === 1 }))

async function mount(options: Parameters<typeof harness.mount>[0]) {
  const surface = await harness.mount(options)
  mounted.push(surface)
  await surface.settle()
  return surface
}
async function check(name: string, run: () => Promise<void>): Promise<void> {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
  finally { for (const surface of mounted.splice(0)) await surface.unmount() }
}
const tiles = (surface: MountedSurface) => surface.findAll((n) => n.getAttribute('data-file-tile') !== null)
const buttons = (surface: MountedSurface, label: string) => surface.findAll((n) => n.tagName === 'BUTTON' && (n.textContent === label || n.getAttribute('aria-label') === label))

async function mountPicker(props: Record<string, unknown>, asked: Query[]) {
  return mount({
    component: 'components/files/FilePickerModal.tsx', props: { open: true, onClose: () => {}, ...props }, app: app(en),
    doubles: { 'api/fileTransport.ts': { getFiles: async (query: Query) => { asked.push(query); return { items: rows, total: 120 } } } },
  })
}

try {
  await check('picker: small copies, the number of matches, a type filter that takes several, no Cancel', async () => {
    const asked: Query[] = []
    const surface = await mountPicker({ multiple: true }, asked)
    assert.equal(tiles(surface).length, 2)
    assert.match(tiles(surface)[0].querySelector('img')!.getAttribute('src')!, /_v\/w320\/photo-1/)
    assert.match(surface.text(), /Files: 120/)
    assert.doesNotMatch(surface.text(), /use\(s\)/)
    assert.equal(buttons(surface, en.cancel).length, 0)
    await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === en.filters, 'Filters'))
    const section = () => surface.find((n) => n.getAttribute('data-filter-menu-section') === 'type', 'type filter')
    if (!section().querySelectorAll('[data-filter-choice]').length) await surface.click(section().querySelector('[data-filter-value]')!)
    for (const choice of ['image', 'video']) await surface.click(section().querySelectorAll('[data-filter-choice]').find((n) => n.getAttribute('data-filter-choice') === choice)!)
    assert.equal(asked.at(-1)!.mediaType, '["image","video"]')
  })

  await check('picker: files ticked on one page are still there after turning the page', async () => {
    const asked: Query[] = []
    let chosen: Array<{ public_path?: string }> = []
    const surface = await mount({
      component: 'components/files/FilePickerModal.tsx', app: app(en),
      props: { open: true, multiple: true, onClose: () => {}, onSelectMany: (assets: Array<{ public_path?: string }>) => { chosen = assets } },
      doubles: { 'api/fileTransport.ts': { getFiles: async (query: Query) => { asked.push(query); return { items: query.page === 2 ? [{ ...rows[0], id: 9, public_path: '/uploads/nine.webp' }] : rows, total: 21 } } } },
    })
    await surface.click(tiles(surface)[0].querySelector('[data-file-tick]')!)
    await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === en.next, 'Next'))
    assert.equal(asked.at(-1)!.page, 2)
    await surface.click(tiles(surface)[0].querySelector('[data-file-tick]')!)
    assert.match(surface.text(), /Selected: 2/)
    await surface.click(surface.button(en.use_selected_files))
    assert.deepEqual(chosen.map((asset) => asset.public_path), ['/uploads/photo-1.webp', '/uploads/nine.webp'])
  })

  await check('picker: with one file wanted, pressing the picture chooses it', async () => {
    const picked: string[] = []
    const surface = await mountPicker({ onSelect: (path: string) => picked.push(path) }, [])
    await surface.click(tiles(surface)[1].querySelector('[data-file-open]')!)
    assert.deepEqual(picked, ['/uploads/photo-2.webp'])
  })

  const provider = { id: 3, name: 'ចម្បង', provider: 'groq', provider_label: 'Groq', provider_type: 'chat', default_model: 'm-1', key_masked: '••••1234', priority: 1, requests_per_minute: 2, max_input_chars: 300, timeout_ms: 4000, last_status: 'ok' }
  const response = { id: 1, provider_name: 'Groq', model: 'm-1', question_text: 'សួរ', answer_text: 'ឆ្លើយ', surface: 'portal', actor_label: 'ដារា', created_at: '2026-12-20 03:00:00', profile: {}, candidate_products: [{ id: 1, name: 'ម្សៅ' }], recommendations: [{ product_id: 1, name: 'ម្សៅ', how_to_use: 'ព្រឹក', cautions: 'ភ្នែក', citations: [{ title: 'ប្រភព' }] }] }
  async function mountKhmerPage(saved: unknown[][], answers: unknown[] = [response]) {
    return mount({
      component: 'components/files/FilesPage.tsx', props: {}, app: app(km),
      doubles: {
        'api/fileTransport.ts': { getFiles: async () => ({ items: rows, total: 2 }) },
        'api/aiTransport.ts': {
          getAiProviders: async () => ({ items: [provider], providerMeta: { groq: { label: 'Groq', supportedTypes: ['chat'] } } }),
          getAiResponses: async () => ({ items: answers }),
          createAiProvider: async (...args: unknown[]) => { saved.push(args); return { success: true } },
        },
        'api/actionHistoryTransport.ts': { getActionHistory: async () => ({ items: [] }) },
      },
    })
  }
  const openTab = async (surface: MountedSurface, label: string, ready: string) => {
    await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.textContent === label, label))
    await surface.waitFor(() => surface.text().includes(ready), label)
  }
  // Names that come from the data or are the same in both languages.
  const latin = (text: string) => (text.replace(/Groq|chat|portal|m-1|API|AI|URL|RPM|JPEG|PNG/g, '').match(/[A-Za-z]{3,}/g) || [])
  const readable = (node: MemoryNode) => [node.textContent, ...node.querySelectorAll('input').map((n) => n.getAttribute('placeholder') ?? ''), ...node.querySelectorAll('textarea').map((n) => n.getAttribute('placeholder') ?? '')].join(' ')

  await check('AI keys in Khmer: no English left; name and key wear an asterisk and turn red when empty', async () => {
    const saved: unknown[][] = []
    const surface = await mountKhmerPage(saved)
    await openTab(surface, km.files_ai_keys, 'ចម្បង')
    assert.deepEqual(latin(readable(surface.body)), [])
    assert.equal(surface.findAll((n) => n.getAttribute('data-required-mark') !== null).length, 2)
    const name = () => surface.find((n) => n.getAttribute('id') === 'provider-form-name', 'name')
    await surface.type(name(), '')
    await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.textContent === km.files_add_key, 'save'))
    assert.equal(saved.length, 0)
    assert.equal(name().getAttribute('aria-invalid'), 'true')
    assert.match(name().getAttribute('class')!, /red/)
    assert.equal(surface.find((n) => n.getAttribute('id') === 'provider-form-api-key', 'key').getAttribute('aria-invalid'), 'true')
    await surface.type(name(), 'x')
    assert.notEqual(name().getAttribute('aria-invalid'), 'true')
    assert.equal(surface.find((n) => n.getAttribute('id') === 'provider-form-api-key', 'key').getAttribute('value') || '', '', 'no saved key is ever put back in the field')
  })

  await check('AI answers in Khmer: no English left, opened', async () => {
    const surface = await mountKhmerPage([])
    await openTab(surface, km.files_ai_answers, 'សួរ')
    await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.textContent.includes('សួរ'), 'the answer'))
    assert.deepEqual(latin(readable(surface.body)), [])
  })

  await check('the delete windows have the X and no second Cancel', async () => {
    const surface = await mountKhmerPage([])
    for (const tile of tiles(surface).slice(0, 1)) await surface.click(tile.querySelector('[data-file-tick]')!)
    await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.textContent === km.delete, 'bulk delete'))
    assert.match(surface.text(), /CONFIRM DELETE/)
    assert.equal(buttons(surface, km.cancel).length, 0)
  })
  await check('picker: the count of ticks has a Clear; the old tiles stay while a search waits and loads', async () => {
    const asked: Array<Query & { at: number }> = []
    const surface = await mount({
      component: 'components/files/FilePickerModal.tsx', props: { open: true, multiple: true, onClose: () => {} }, app: app(en),
      // A search never answers here, so what shows is what shows while it loads.
      doubles: { 'api/fileTransport.ts': { getFiles: (query: Query) => { asked.push({ ...query, at: performance.now() }); return query.search ? new Promise(() => {}) : Promise.resolve({ items: rows, total: 120 }) } } },
    })
    await surface.click(tiles(surface)[0].querySelector('[data-file-tick]')!)
    await surface.click(tiles(surface)[1].querySelector('[data-file-tick]')!)
    assert.equal(surface.text().includes('Selected: 2'), true)
    await surface.click(surface.button(en.clear))
    assert.equal(surface.text().includes(en.no_files_selected), true)
    const typedAt = performance.now()
    await surface.type(surface.find((n) => n.getAttribute('aria-label') === en.search_files, 'search'), 'ph')
    await surface.waitFor(() => asked.at(-1)!.search === 'ph', 'the request after the pause')
    assert.equal(asked.at(-1)!.at - typedAt >= 240, true, 'the server is asked only after a pause')
    assert.equal(tiles(surface).length, 2, 'the tiles stay while the search loads')
  })

  await check('AI answers say that only the first 80 show and how many of the considered products', async () => {
    const many = Array.from({ length: 80 }, (_, index) => ({ ...response, id: index + 1, question_text: index ? `q${index}` : 'សួរ', candidate_products: Array.from({ length: 15 }, (_, n) => ({ id: n + 1, name: `p${n}` })) }))
    const surface = await mountKhmerPage([], many)
    await openTab(surface, km.files_ai_answers, 'សួរ')
    assert.equal(surface.text().includes(km.files_first_n.replace('{count}', '80')), true)
    await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.textContent.includes('សួរ'), 'the answer'))
    assert.equal(surface.text().includes(km.search_results_shown.replace('{shown}', '12').replace('{total}', '15')), true)
  })

  await check('Khmer words: the unused mark and one word for the API key', async () => {
    assert.equal(km.files_not_used, 'មិនទាន់ប្រើ')
    const surface = await mountKhmerPage([])
    await openTab(surface, km.files_ai_keys, 'ចម្បង')
    assert.equal(/(^|[^ន])សោ/.test(readable(surface.body)), false)
  })
} finally {
  await harness.close()
}

if (failed > 0) process.exitCode = 1
