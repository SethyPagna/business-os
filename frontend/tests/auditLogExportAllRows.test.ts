// "Export <action>" on the activity log saves every entry the filters match, not the entries the page has loaded.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { exportIsCut } from '../src/utils/exportSteps.ts'

const page = readFileSync(new URL('../src/components/utils-settings/AuditLog.tsx', import.meta.url), 'utf8')
const item = page.split('\n').find((line) => line.includes("'export_filtered_action'"))
assert.ok(item, 'the menu item stays')
assert.doesNotMatch(item!, /exportRows\(logs/, 'it does not save only the loaded entries')
assert.match(item!, /setActionExport\(/)
assert.match(page, /'export_visible_logs'.*exportRows\(logs, 'audit-log-visible'\)/, '"Export visible logs" stays the loaded entries')

const { readAllAuditRows } = await import('../src/utils/auditLogExport.ts')

function server(count: number) {
  const asked: Array<string | null> = []
  const read = async (cursor: string | null) => {
    asked.push(cursor)
    const from = Number(cursor || 0)
    const items = Array.from({ length: Math.min(100, count - from) }, (_, index) => ({ id: from + index + 1 }))
    const more = from + items.length < count
    return { items, hasMore: more, nextCursor: more ? String(from + items.length) : null }
  }
  return { read, asked }
}
const options = () => ({ signal: new AbortController().signal, onProgress: () => {} })

{
  const { read, asked } = server(250)
  const answer = await readAllAuditRows(read, options(), { max: 1000, overLimit: 'too many' })
  assert.equal(answer.rows.length, 250)
  assert.equal(exportIsCut(answer), false)
  assert.deepEqual(asked, [null, '100', '200'])
}
{
  const exact = await readAllAuditRows(server(300).read, options(), { max: 300, overLimit: 'too many' })
  assert.equal(exact.rows.length, 300, 'exactly the limit is whole')
  const { read, asked } = server(5000)
  await assert.rejects(readAllAuditRows(read, options(), { max: 300, overLimit: 'too many' }), /too many/, 'over the limit is said, and no rows are handed over')
  assert.equal(asked.length, 3)
}
{
  const answer = await readAllAuditRows(async () => ({ items: [{ id: 1 }], hasMore: true, nextCursor: null }), options(), { max: 300, overLimit: '' })
  assert.equal(exportIsCut(answer), true, 'more rows announced without a place to read them: not the whole')
}
{
  const local = async () => ({ items: [{ id: 1 }], hasMore: false, nextCursor: null, partial: true })
  assert.equal(exportIsCut(await readAllAuditRows(local, options(), { max: 300, overLimit: '' })), true, 'a partial copy never passes for the whole')
}
console.log('auditLogExportAllRows: ok')
