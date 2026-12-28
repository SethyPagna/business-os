// The Library's delete sentences from the packs carry {count} and {blocked}: each is filled before it is shown.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const page = readFileSync(new URL('../src/components/files/FilesPage.tsx', import.meta.url), 'utf8')
for (const pack of ['en', 'km']) {
  const words = JSON.parse(readFileSync(new URL(`../src/lang/${pack}.json`, import.meta.url), 'utf8')) as Record<string, string>
  for (const key of ['selected_files_deleted', 'some_files_in_use', 'delete_selected_partial_confirm', 'delete_selected_confirm']) {
    const call = new RegExp(`'${key}',[\\s\\S]*?\\n +\\)((?:\\.replace\\('\\{\\w+\\}', String\\([^()]*\\)\\))*)`).exec(page)
    assert.ok(call, key)
    for (const mark of words[key].match(/\{\w+\}/g) || []) assert.ok(call[1].includes(`.replace('${mark}'`), `${pack} ${key} ${mark}`)
  }
}
console.log('PASS the Library delete sentences show numbers')
