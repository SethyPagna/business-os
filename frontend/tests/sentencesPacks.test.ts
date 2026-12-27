// The splitter over every value of both language packs: which keys show as numbered rows is pinned, and no row may stop inside a sentence.
// Run:            node tests/sentencesPacks.test.ts
// After checking the rows of a new or reworded string: node tests/sentencesPacks.test.ts --write
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { splitSentences } from '../src/utils/sentences.ts'

const PIN = new URL('./fixtures/sentence-split-keys.json', import.meta.url)
const read = (file: URL): Record<string, unknown> => JSON.parse(fs.readFileSync(file, 'utf8'))
const count = (text: string, mark: string): number => text.split(mark).length - 1

const split: Record<string, string[]> = {}
const rows: Record<string, string[]> = {}
const cutInside: string[] = []
for (const lang of ['en', 'km']) {
  split[lang] = []
  for (const [key, value] of Object.entries(read(new URL(`../src/lang/${lang}.json`, import.meta.url)))) {
    const parts = splitSentences(String(value))
    if (parts.length < 2) continue
    split[lang].push(key)
    rows[`${lang} ${key}`] = parts
    const open = parts.slice(0, -1).some((part) => count(part, '(') > count(part, ')') || count(part, '«') > count(part, '»') || count(part, '"') % 2 === 1 || /(^|[\s(])ឧ\.$/.test(part))
    if (open) cutInside.push(`${lang} ${key}: ${parts.join(' | ')}`)
  }
  split[lang].sort()
}

assert.deepEqual(cutInside, [], 'no row stops inside a bracket, a quotation or after "ឧ."')

if (process.argv.includes('--write')) fs.writeFileSync(PIN, `${JSON.stringify(split, null, 1)}\n`)
const pinned = read(PIN) as Record<string, string[]>
for (const lang of ['en', 'km']) {
  const added = split[lang].filter((key) => !pinned[lang].includes(key))
  const gone = pinned[lang].filter((key) => !split[lang].includes(key))
  assert.deepEqual({ added: added.map((key) => `${key}: ${rows[`${lang} ${key}`].join(' | ')}`), gone }, { added: [], gone: [] },
    `${lang}: the strings shown as numbered rows changed. Read the rows; if each is a whole sentence, run this file with --write.`)
}

console.log(`PASS sentences packs: ${split.en.length} English and ${split.km.length} Khmer strings show as rows`)
