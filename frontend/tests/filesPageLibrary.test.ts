// The Files page: small square tiles from the small copies, one tool row, several types in the filter, everything else in the
// details window and the "..." menu. Mounts the real page and reads what it draws and what it asks the server for.
//
// Run: node tests/filesPageLibrary.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const pack = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const t = (key: string) => pack[key] ?? key
const USER = { id: 7, organization_id: 1, name: 'Owner', role_code: 'admin' }
const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(USER) }, observe: [] })

type Query = Record<string, unknown>
let failed = 0
const mounted: MountedSurface[] = []

const asset = (id: number, over: Record<string, unknown> = {}) => ({
  id, logical_id: `${id}:asset`, logical_name: `photo-${id}.webp`, original_name: `photo-${id}.webp`, public_path: `/uploads/photo-${id}.webp`, media_type: 'image', mime_type: 'image/webp',
  byte_size: 204800, created_at: '2026-12-20 03:00:00', usageCount: 0, canDelete: true, ...over,
})
const ROWS = [
  asset(1),
  asset(2, { usageCount: 2, canDelete: false, usage: { products: 2 } }),
  asset(3, { logical_name: 'moving.gif', original_name: 'moving.gif', public_path: '/uploads/moving.gif', mime_type: 'image/gif' }),
  asset(4, { logical_name: 'clip.mp4', original_name: 'clip.mp4', public_path: '/uploads/clip.mp4', media_type: 'video', mime_type: 'video/mp4' }),
]

async function mountPage(options: { manage?: boolean; ai?: boolean; total?: number; usageStatus?: number; usageCode?: string } = {}) {
  const { manage = true, ai = true, total = 74 } = options
  const asked: Query[] = []
  const renamed: unknown[][] = []
  const app = {
    t, notify: () => {}, user: USER, authReady: true, page: 'files', settings: {}, language: 'en', navigateTo: () => {},
    can: () => manage, hasPermission: () => ai, hasFeature: () => true, getPermissionTier: () => (manage ? 'full' : 'none'),
  }
  const surface = await harness.mount({
    component: 'components/files/FilesPage.tsx', props: {}, app,
    doubles: {
      'api/fileTransport.ts': {
        getFiles: async (query: Query) => {
          asked.push(query)
          // The "use another image" list asks for 12; a search for the old name no longer finds the renamed file.
          if (query.pageSize === 12) return { items: Array.from({ length: 12 }, (_, index) => asset(index + 1)), total: 30 }
          const items = query.search ? ROWS.slice(1) : ROWS
          return { items, total, physicalStorage: { totalBytes: 980 * 1024 * 1024, fileCount: total, countsByType: { image: 70, video: 4, document: 0, file: 0 } } }
        },
        getFileUsage: async () => options.usageStatus ? Promise.reject(Object.assign(new Error('Refused by the server.'), { status: options.usageStatus, code: options.usageCode })) : ({ covers: [{ id: 5, name: 'Rose Serum' }], gallery: [], avatars: [], promotions: [], settings: [] }),
        renameFileAsset: async (...args: unknown[]) => { renamed.push(args); return { success: true } },
      },
      'api/actionHistoryTransport.ts': { getActionHistory: async () => ({ items: [] }) },
    },
  })
  mounted.push(surface)
  await surface.settle()
  return { surface, asked, renamed }
}

async function check(name: string, run: () => Promise<void>): Promise<void> {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
  finally { for (const surface of mounted.splice(0)) await surface.unmount() }
}

const tiles = (surface: MountedSurface) => surface.findAll((n) => n.getAttribute('data-file-tile') !== null)
const images = (node: MemoryNode) => node.querySelectorAll('img').map((img) => img.getAttribute('src') ?? '')
const labelled = (surface: MountedSurface, label: string) => surface.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === label, label)
const section = (surface: MountedSurface, id: string) => surface.find((n) => n.getAttribute('data-filter-menu-section') === id, `${id} filter`)
async function pickType(surface: MountedSurface, choice: string) {
  if (!surface.findAll((n) => n.getAttribute('data-filter-menu-section') !== null).length) await surface.click(labelled(surface, pack.filters))
  if (!section(surface, 'type').querySelectorAll('[data-filter-choice]').length) await surface.click(section(surface, 'type').querySelector('[data-filter-value]')!)
  const row = section(surface, 'type').querySelectorAll('[data-filter-choice]').find((n) => n.getAttribute('data-filter-choice') === choice)
  assert.ok(row, `type offers ${choice}`)
  await surface.click(row)
}

try {
  await check('tiles load the 320px copy, a GIF keeps its file, a video is a video; no address and no "use(s)" on a tile', async () => {
    const { surface } = await mountPage()
    assert.equal(tiles(surface).length, 4)
    assert.match(images(tiles(surface)[0])[0], /\/uploads\/_v\/w320\/photo-1\.webp/)
    assert.match(images(tiles(surface)[2])[0], /\/uploads\/moving\.gif/)
    assert.doesNotMatch(images(tiles(surface)[2])[0], /_v\//)
    assert.equal(tiles(surface)[3].querySelectorAll('video').length, 1)
    assert.equal(tiles(surface)[0].querySelector('img')!.getAttribute('loading'), 'lazy')
    for (const tile of tiles(surface)) assert.doesNotMatch(tile.textContent, /\/uploads\/|use\(s\)|Date added/)
    assert.match(tiles(surface)[0].textContent, /photo-1\.webp/)
    assert.match(tiles(surface)[0].textContent, /200\.0 KB/)
    assert.match(tiles(surface)[0].textContent, /Not used/)
    assert.doesNotMatch(tiles(surface)[1].textContent, /Not used|Used 2/)
  })

  await check('the type filter takes several, All stands alone, the page returns to 1, and there is no rows-per-page', async () => {
    const { surface, asked } = await mountPage()
    assert.equal(asked.at(-1)!.pageSize, 50)
    await surface.click(labelled(surface, pack.next))
    assert.equal(asked.at(-1)!.page, 2)
    await pickType(surface, 'image')
    assert.equal(asked.at(-1)!.mediaType, 'image')
    assert.equal(asked.at(-1)!.page, 1)
    await pickType(surface, 'video')
    assert.equal(asked.at(-1)!.mediaType, '["image","video"]')
    assert.equal(surface.findAll((n) => n.getAttribute('data-filter-menu-section') === 'rows').length, 0)
    await pickType(surface, 'all')
    assert.equal(asked.at(-1)!.mediaType, 'all')
  })

  await check('the bulk bar appears only with a pick and writes the number of files in use', async () => {
    const { surface } = await mountPage()
    assert.equal(surface.findAll((n) => n.getAttribute('data-files-bulk') !== null).length, 0)
    for (const index of [0, 1]) await surface.click(tiles(surface)[index].querySelector('[data-file-tick]')!)
    const bulk = surface.find((n) => n.getAttribute('data-files-bulk') !== null, 'bulk bar')
    assert.match(bulk.textContent, /1 in use/)
    assert.doesNotMatch(bulk.textContent, /\{count\}/)
  })

  await check('the tabs show only when there is more than one; a person who may not manage has no Attach, Upload, Rename, Delete', async () => {
    const full = await mountPage()
    assert.equal(full.surface.findAll((n) => n.getAttribute('data-chip-rail') !== null).length, 1)
    assert.match(full.surface.text(), /AI keys/)
    assert.equal(full.surface.findAll((n) => n.getAttribute('id') === 'library-upload-file').length, 1)
    for (const surface of mounted.splice(0)) await surface.unmount()
    const { surface } = await mountPage({ manage: false, ai: false })
    assert.equal(surface.findAll((n) => n.getAttribute('data-chip-rail') !== null).length, 0)
    assert.equal(surface.findAll((n) => n.getAttribute('id') === 'library-upload-file').length, 0)
    await surface.click(tiles(surface)[0].querySelector('[data-file-menu]')!)
    await surface.waitFor(() => /Copy link/.test(surface.text()), 'the menu')
    assert.equal(surface.findAll((n) => n.tagName === 'BUTTON' && /^(Rename|Delete)/.test(n.textContent)).length, 0)
  })

  await check('pressing the picture opens the details: address, date, type and each use as a link', async () => {
    const { surface } = await mountPage()
    await surface.click(tiles(surface)[0].querySelector('[data-file-open]')!)
    await surface.waitFor(() => /Rose Serum/.test(surface.text()), 'the usage')
    assert.match(surface.text(), /\/uploads\/photo-1\.webp/)
    assert.match(surface.text(), /20\/12\/2026/)
    assert.match(surface.text(), /image\/webp/)
    assert.ok(surface.find((n) => n.tagName === 'A' && /Rose Serum/.test(n.textContent), 'product link').getAttribute('href'))
  })

  await check('the details have no "Used by" for a person who may not see it, and say it when it could not be read', async () => {
    for (const [status, shown, code] of [[403, false], [500, true], [403, true, 'edge_interference']] as const) {
      const { surface } = await mountPage({ manage: false, usageStatus: status, usageCode: code })
      await surface.click(tiles(surface)[0].querySelector('[data-file-open]')!)
      await surface.waitFor(() => /photo-1\.webp/.test(surface.text()), 'the details')
      await surface.settle()
      assert.equal(/Used by/i.test(surface.text()), shown, `${status}: Used by`)
      assert.equal(/Refused by the server/.test(surface.text()), shown, `${status}: the error`)
      for (const one of mounted.splice(0)) await one.unmount()
    }
  })

  await check('Rename from the menu opens a field on the tile; Enter saves the typed name', async () => {
    const { surface, renamed } = await mountPage()
    await surface.click(tiles(surface)[0].querySelector('[data-file-menu]')!)
    await surface.waitFor(() => surface.findAll((n) => n.tagName === 'BUTTON' && n.textContent === pack.rename).length > 0, 'the menu')
    await surface.click(surface.button(pack.rename))
    const input = tiles(surface)[0].querySelector('input')!
    await surface.type(input, 'new name')
    await surface.call(input, 'onKeyDown', [{ key: 'Enter', preventDefault() {} }])
    assert.deepEqual(renamed, [[1, 'new name']])
  })

  await check('the count and the range are each written once', async () => {
    const { surface } = await mountPage()
    assert.match(surface.text(), /Files: 74/)
    assert.match(surface.text(), /980\.00 MB/)
    assert.doesNotMatch(surface.text(), /Selected|Physical storage|stored files/i)
  })
  const searchBox = (surface: MountedSurface) => surface.find((n) => n.getAttribute('id') === 'library-search', 'search')
  const rowGone = async (surface: MountedSurface, asked: Query[]) => {
    await surface.type(searchBox(surface), 'photo-1')
    await surface.waitFor(() => asked.at(-1)!.search === 'photo-1', 'the search')
    await surface.settle()
  }

  await check('a name being typed on a tile is kept when a new list no longer holds the file', async () => {
    const { surface, asked, renamed } = await mountPage()
    await surface.click(tiles(surface)[0].querySelector('[data-file-menu]')!)
    await surface.waitFor(() => surface.findAll((n) => n.tagName === 'BUTTON' && n.textContent === pack.rename).length > 0, 'the menu')
    await surface.click(surface.button(pack.rename))
    const field = () => surface.find((n) => n.tagName === 'INPUT' && n.getAttribute('aria-label') === pack.rename_file, 'the name field')
    await surface.type(field(), 'half typed')
    await rowGone(surface, asked)
    await surface.call(field(), 'onKeyDown', [{ key: 'Enter', preventDefault() {} }])
    assert.deepEqual(renamed, [[1, 'half typed']])
  })

  await check('the details window stays, with the new name, when the renamed file leaves the list', async () => {
    const { surface, asked } = await mountPage()
    await surface.click(tiles(surface)[0].querySelector('[data-file-open]')!)
    await surface.waitFor(() => surface.text().includes('Rose Serum'), 'the usage')
    await rowGone(surface, asked)
    assert.equal(surface.text().includes('Rose Serum'), true, 'the window is still open')
    await surface.click(surface.button(pack.rename))
    const field = surface.find((n) => n.tagName === 'INPUT' && n.getAttribute('aria-label') === pack.rename_file, 'the name field')
    await surface.type(field, 'quite new')
    await surface.call(field, 'onKeyDown', [{ key: 'Enter', preventDefault() {} }])
    await surface.settle()
    assert.equal(surface.text().includes('quite new'), true)
  })

  await check('"Use another image" says that it offers only the first images', async () => {
    const { surface } = await mountPage()
    await surface.click(tiles(surface)[0].querySelector('[data-file-open]')!)
    await surface.waitFor(() => surface.text().includes('Rose Serum'), 'the usage')
    await surface.click(surface.button(/Use another image/))
    await surface.waitFor(() => /First 11/.test(surface.text()), 'the count of offered images')
  })

  await check('at 320 px the tabs keep room for the open one and "..."; the buttons go under them', async () => {
    const page = readFileSync(new URL('../src/components/files/FilesPage.tsx', import.meta.url), 'utf8')
    assert.match(page, /flex w-full min-w-0 flex-wrap items-center[\s\S]{0,260}className="min-w-\[8rem\] flex-1"/)
  })

  await check('the button with more information does not carry the name of the first tab', async () => {
    const page = readFileSync(new URL('../src/components/files/FilesPage.tsx', import.meta.url), 'utf8')
    assert.match(page, /<ButtonGuidePopover title=\{tr\('more_info'/)
  })
} finally {
  await harness.close()
}

if (failed > 0) process.exitCode = 1
