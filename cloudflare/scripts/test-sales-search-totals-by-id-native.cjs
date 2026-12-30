#!/usr/bin/env node
// The Sales page reads the totals of a search by the sales the list has found (frontend/src/components/sales/searchedTotals.ts) and not by its text a second time.
// This holds the two answers equal, field by field, for searches that find few sales: alone, with a status, with a period, over sales of every status and with returns; and
// it counts what each of them reads. The server is unchanged; the filter by number and the search by text are two ways to the same totals.
'use strict'
process.env.READ_BUDGET_DEADLINE_MS ||= '120000'
const assert = require('node:assert/strict')
const { bootWorld } = require('./read-budget/world.cjs')
const { applyFixture, day, step, finish } = require('./sales-stats-reads-harness.cjs')

const PAGE = 50
;(async () => {
  const world = await bootWorld({ tier: 'free' })
  try {
    const ctx = await applyFixture(world) || world.ctx || world
    const get = async (path, query) => {
      const answer = await world.send('GET', `${path}?${new URLSearchParams(query)}`, undefined, { miss: true })
      assert.equal(answer.status, 200, `${path} ${JSON.stringify(query)} ${answer.text.slice(0, 200)}`)
      return { body: JSON.parse(answer.text), rows: answer.rr }
    }
    // Receipts of every status, of sales with returns, and names and products that a few sales share.
    const sample = await world.all(`SELECT receipt_number r, sale_status s FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY sale_status ORDER BY id DESC) n FROM sales WHERE receipt_number IS NOT NULL) WHERE n <= 3`)
    const returned = await world.all('SELECT s.receipt_number r, s.sale_status s FROM returns t JOIN sales s ON s.id = t.sale_id WHERE s.receipt_number IS NOT NULL GROUP BY s.id ORDER BY s.id DESC LIMIT 4')
    const customers = await world.all('SELECT customer_name r, COUNT(*) n FROM sales WHERE customer_name IS NOT NULL GROUP BY customer_name HAVING n BETWEEN 2 AND 30 ORDER BY n DESC LIMIT 4')
    const texts = [...new Set([...sample, ...returned, ...customers].map((row) => String(row.r)))]
    const statuses = [...new Set(sample.map((row) => String(row.s)))]
    const compared = { searches: 0, sales: 0, cancelled: 0, unpaid: 0, byText: 0, byId: 0 }
    const compare = async (filters, search) => {
      const list = await get('/api/sales', { ...filters, search, page: 1, limit: PAGE, sortBy: 'date', sortDir: 'desc' })
      if (!list.body.length || list.body.length >= PAGE) return
      const ids = list.body.map((sale) => Number(sale.id)).sort((a, b) => a - b).join(',')
      const byText = await get('/api/sales/stats', { ...filters, search }), byId = await get('/api/sales/stats', { id: ids })
      assert.deepEqual(byId.body, byText.body, `${search} ${JSON.stringify(filters)}`)
      assert.equal(byId.body.total_count, list.body.length, `${search}: the totals are about the rows shown`)
      compared.searches += 1; compared.sales += list.body.length; compared.byText += byText.rows; compared.byId += byId.rows
      if (byId.body.total_count > byId.body.revenue_count) compared.cancelled += 1
      if (byId.body.pending_revenue_usd > 0) compared.unpaid += 1
      assert.ok(byId.rows <= byText.rows, `${search}: ${byId.rows} rows by number, ${byText.rows} by text`)
    }
    await step('the totals by number are the totals by text', async () => {
      for (const text of texts) await compare({}, text)
      for (const text of texts.slice(-6)) for (const status of statuses.slice(0, 3)) await compare({ status }, text)
      if (ctx.anchor) for (const text of texts.slice(0, 6)) await compare({ startDate: day(ctx, 400), endDate: day(ctx, 0) }, text)
      console.log(JSON.stringify({ texts: texts.length, statuses, returned: returned.length, ...compared }))
      assert.ok(compared.searches >= 12 && compared.cancelled > 0 && compared.unpaid > 0 && returned.length > 0, 'the sample holds cancelled, unpaid and returned sales')
      assert.ok(compared.byId * 5 < compared.byText, 'and they cost a small part of it')
    })
  } finally { await world.dispose() }
  finish()
})().catch((error) => { console.error(error); process.exit(1) })
