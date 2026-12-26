// Owner, 26 Dec: a field that may be left empty carries no word at all. A needed field carries a red
// asterisk; nothing says "optional" in either language.
import assert from 'node:assert/strict'
import fs from 'node:fs'

// These explain the columns of a file or the parts a check covers, not a form field.
const EXCEPTIONS = new Set(['assistantDataUseConsent', 'dated_count_mapping_body', 'integration_doctor_desc'])
const isException = (key: string) => EXCEPTIONS.has(key) || key.startsWith('csv_info_')
const WORDS = /optional|ស្រេចចិត្ត|មិនបង្ខំ|[(（]\s*(ជាជម្រើស|ជម្រើស|មិនចាំបាច់)\s*[)）]/i

function flatten(value: unknown, prefix = '', out: Array<[string, string]> = []) {
  if (typeof value === 'string') out.push([prefix, value])
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) flatten(child, prefix ? `${prefix}.${key}` : key, out)
  }
  return out
}

for (const lang of ['en', 'km']) {
  const pack = JSON.parse(fs.readFileSync(new URL(`../src/lang/${lang}.json`, import.meta.url), 'utf8'))
  const rows = flatten(pack)
  assert.ok(rows.length > 1000, `${lang}: the pack was read`)
  const found = rows.filter(([key, text]) => !isException(key) && WORDS.test(text)).map(([key]) => `${lang}: ${key}`)
  assert.deepEqual(found, [], `these texts still say a field is optional:\n${found.join('\n')}`)
}

// The same words as fallbacks inside components would show whenever a key is missing.
const FALLBACK = /'[^'\n]*\boptional\b[^'\n]*'|"[^"\n]*\(optional\)[^"\n]*"|ស្រេចចិត្ត|>\s*\(?optional\)?\s*</i
const ALLOWED_LINES = /csv_info_|dated_count_mapping_body|integration_doctor_desc|datedStockReconciliationMapping/
const root = new URL('../src/components/', import.meta.url)
const offenders: string[] = []
for (const name of fs.readdirSync(root, { recursive: true }) as string[]) {
  if (!/\.tsx?$/.test(name)) continue
  fs.readFileSync(new URL(name.replace(/\\/g, '/'), root), 'utf8').split('\n').forEach((line, index) => {
    const code = line.replace(/^\s*(\/\/|\*|\/\*|\{\/\*).*$/, '').replace(/\s\/\/ .*$/, '')
    if (FALLBACK.test(code) && !ALLOWED_LINES.test(code)) offenders.push(`${name}:${index + 1}: ${code.trim().slice(0, 100)}`)
  })
}
assert.deepEqual(offenders, [], `components still say a field is optional:\n${offenders.join('\n')}`)

console.log('PASS no text says a field is optional, in either language')
