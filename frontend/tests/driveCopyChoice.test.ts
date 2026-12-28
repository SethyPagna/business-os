// When the newest Google Drive copy is not surely this shop's, the Backup page shows the copies, each with its date, size and shop,
// and sends the chosen one (components/utils-settings/DriveCopyChoice.tsx). Before this the page only said that it had failed.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/components/utils-settings/DriveCopyChoice.tsx', import.meta.url))],
  bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], jsx: 'automatic',
})
const loaded = { exports: {} as { default: React.ComponentType<any>; driveCopiesToChoose: (job: unknown) => unknown[] | null; driveCopyReadyText: (shop: unknown, copy: (key: string) => string) => string } }
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), loaded, loaded.exports)
const { default: DriveCopyChoice, driveCopiesToChoose, driveCopyReadyText } = loaded.exports

const copies = [
  { id: 'new-1', name: 'backup-new.json', createdTime: '2026-12-26T17:00:00.000Z', size: 40_000, shop: 'unknown' },
  { id: 'old-1', name: 'backup-old.json', createdTime: '2026-12-20T17:00:00.000Z', size: 52_428_800, shop: 'this' },
  { id: 'old-2', name: 'backup-older.json', createdTime: '2026-12-19T17:00:00.000Z', size: 0, shop: 'other' },
]

// Only that one answer opens the list; any other failure keeps its message.
assert.deepEqual(driveCopiesToChoose({ status: 'failed', code: 'drive_copy_choice_needed', files: copies }), copies)
for (const job of [null, { status: 'failed', error: 'No answer' }, { status: 'running', code: 'drive_copy_choice_needed', files: copies }, { status: 'failed', code: 'drive_copy_choice_needed', files: [] }]) {
  assert.equal(driveCopiesToChoose(job), null)
}

for (const language of ['en', 'km'] as const) {
  const pack = JSON.parse(read(`../src/lang/${language}.json`)) as Record<string, string>
  const copy = (key: string): string => { assert.equal(typeof pack[key], 'string', `${language}.json has no ${key}`); return pack[key] }
  assert.ok(copy('drive_copy_busy'))
  assert.equal(driveCopyReadyText('this', copy), pack.drive_restore_stage_complete)
  assert.equal(driveCopyReadyText('other', copy), `${pack.drive_restore_stage_complete}: ${pack.drive_copy_other_shop}`)
  assert.equal(driveCopyReadyText('unknown', copy), `${pack.drive_restore_stage_complete}: ${pack.drive_copy_unknown_shop}`)
  const chosen: string[] = []
  const element = React.createElement(DriveCopyChoice, { copies, copy, disabled: false, onChoose: (id: string) => chosen.push(id), onClose: () => {} })
  const html = renderToStaticMarkup(element)
  assert.equal((html.match(/<li/g) || []).length, 3)
  for (const text of [pack.drive_copy_choose, pack.drive_copy_choose_why, pack.drive_copy_this_shop, pack.drive_copy_other_shop, pack.drive_copy_unknown_shop, '39 KB', '50.0 MB', '27/12/2026', '21/12/2026']) {
    assert.ok(html.includes(text), `${language}: ${text}`)
  }
  assert.equal((html.match(new RegExp(`>${pack.drive_copy_prepare}</button>`, 'g')) || []).length, 3, 'one button in each row')
  if (language === 'km') assert.doesNotMatch(html.replace(/<[^>]*>/g, ' ').replace(/\b[KM]B\b/g, ''), /[A-Za-z]{2,}/, 'no English left on the Khmer screen')
}

// The page asks again with the chosen copy, and a click on the first button never sends the click itself as an id.
const page = read('../src/components/utils-settings/Backup.tsx')
assert.match(page, /onChoose=\{\(fileId\) => \{ void stageForRestore\(fileId\) \}\}/)
assert.match(page, /data-testid="backup-drive-stage-restore" onClick=\{\(\) => \{ void stageForRestore\(\) \}\}/)
assert.match(page, /notify\(driveCopyReadyText\(job\?\.result\?\.shop, copy\)/)
assert.match(page, /code === 'drive_copy_busy'\) return notify\(copy\('drive_copy_busy'/, 'another copy is being prepared: said in the language of the screen')
assert.match(read('../src/api/driveSync.ts'), /restore-stage\/jobs', fileId \? \{ fileId \} : \{\}/)
assert.match(read('../src/api/methods.ts'), /queueGoogleDriveRestoreStageRequest\(fileId\)/)

console.log('PASS the Drive copies to choose from: only when asked, both languages, the chosen one is sent')
