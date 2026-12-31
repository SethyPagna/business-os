'use strict'
// A file with more rows than one import takes (exact shop, the real requests): it is refused with the number of rows to send at
// most. Before, the rows after the 25,000th were left out and the file counted as read in full.
const { runImportCases, assert } = require('./harness/exact-import.cjs')

const REFUSED = 'This file has more than 25,000 rows. Split it into files of at most 25,000 rows. Nothing was imported.'
const file = (rows, end = '') => ({ type: 'sales', policy: { source: 'sales_modal' }, csv: `receipt_number,sale_date,branch,name,barcode,quantity,unit_price_usd,sale_status,payment_method\n${Array.from({ length: rows }, (_, index) => `OLD-${index},2026-10-01,Shop,Night Cream,8850000105,1,20,completed,Cash`).join('\n')}\n${end}` })

runImportCases({
  async 'one row more than an import takes: refused with the reason, also when it is tried again'(s, w) {
    const id = await s.imports.prepare(file(25001))
    const said = () => { const job = s.imports.jobRow(id); return [job.status, job.last_error, s.imports.messages.length] }
    assert.deepEqual(said(), ['failed', REFUSED, 0])
    assert.equal((await s.call('POST', `/api/import-jobs/${id}/retry`, {})).status, 200)
    await s.imports.drain()
    assert.deepEqual(said(), ['failed', REFUSED, 0])
    const answer = await s.call('POST', `/api/import-jobs/${id}/approve`, { confirm_errors: true })
    assert.ok(answer.status >= 400, JSON.stringify(answer.json))
    assert.equal(w.row('SELECT COUNT(*) AS n FROM sales').n, 0)
  },
  async 'exactly as many rows as an import takes, with empty lines at the end: read in full'(s, w) {
    // 600 rows a part: 42 parts store the rows, the next one looks at the first of them.
    const id = await s.imports.prepare({ ...file(25000, ',,,,,,,,\n\n'), parts: 43 })
    const job = s.imports.jobRow(id)
    assert.deepEqual([job.status, job.last_error, w.row('SELECT COUNT(*) AS n FROM import_job_source_rows WHERE job_id=?', id).n], ['analyzing', null, 25000])
    assert.ok(s.imports.rowsOf(id, 'analyze').length > 0)
  },
}).then(() => console.log('PASS exact import, a long file'), (error) => { console.error(error); process.exitCode = 1 })
