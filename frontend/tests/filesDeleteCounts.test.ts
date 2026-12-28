// The Library's delete sentences from the packs carry {count} and {blocked}: each is filled before it is shown.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const page = readFileSync(new URL('../src/components/files/FilesPage.tsx', import.meta.url), 'utf8')
for (const pack of ['en', 'km']) {
  const words = JSON.parse(readFileSync(new URL(`../src/lang/${pack}.json`, import.meta.url), 'utf8')) as Record<string, string>
  for (const key of ['selected_files_deleted', 'some_files_in_use', 'delete_selected_partial_confirm', 'delete_selected_confirm']) {
    // From the key to the end of what is shown or announced: the numbers may be filled once for both forms of a question.
    const [shown] = page.slice(page.indexOf(`'${key}'`)).split(/<\/|\} \/>|'success'/)
    assert.ok(page.includes(`'${key}'`) && shown.length < 900, key)
    for (const mark of words[key].match(/\{\w+\}/g) || []) assert.ok(shown.includes(`.replace('${mark}', String(`), `${pack} ${key} ${mark}`)
  }
}
console.log('PASS the Library delete sentences show numbers')
