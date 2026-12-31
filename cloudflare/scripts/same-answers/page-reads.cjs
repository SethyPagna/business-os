'use strict'
// Rows read by what a person does on the pages, on the large made-up shop of the read budget: opening a page, coming back to it with nothing changed, one filter
// more, coming back after a sale, an expense and a stock-in made elsewhere. The requests are the ones the built page really sent (seen in a browser, 31 Dec 2026).
//   node scripts/same-answers/page-reads.cjs [--tier=paid] [--switches=a,b]
const { bootWorld } = require('../read-budget/world.cjs')
const { writeShapes } = require('../read-budget/writes.cjs')

const option = (name, otherwise) => (process.argv.find((arg) => arg.startsWith(`--${name}=`)) ?? `=${otherwise}`).split('=').slice(1).join('=')
const LIVE = 'ic_simple,ic_wired,ic_fix_stock,ic_lot_counts,list_walk,web_list,ledger_filter_sets,report_atomic,report_atomic_long,expense_reads,dash_overview_5m'
const SEARCH = 'searchMode=AND&sort=name_asc&include=branch_stock%2Cimages%2C'
const sales = (from, to) => [`/api/sales/stats?startDate=${from}&endDate=${to}&startTime=00%3A00&endTime=23%3A59`, `/api/sales/stats-strip?startDate=${from}&endDate=${to}&startTime=00%3A00&endTime=23%3A59`,
  `/api/sales?startDate=${from}&endDate=${to}&startTime=00%3A00&endTime=23%3A59&page=1&limit=20&sortBy=date&sortDir=desc`, `/api/fees/report?startDate=${from}&endDate=${to}`]
const PAGES = {
  Dashboard: ['/api/dashboard/startup?startDate={today}&endDate={today}&granularity=day', '/api/import-jobs?limit=8'],
  Till: ['/api/shifts/current', `/api/products/bootstrap?page=1&pageSize=30&${SEARCH}family&metadata=0&surface=pos&money_precision_version=1`, '/api/products/search-index?page=0', '/api/products/filters'],
  Products: ['/api/review?status=open&fields=targets', `/api/products/search?page=1&pageSize=20&${SEARCH}batches%2Ctagged_lots`, '/api/products/possible-duplicates', '/api/categories', '/api/units', '/api/products/filters'],
  Inventory: ['/api/inventory-checks/list?page=1&pageSize=20&groupBy=checked', '/api/inventory/reasons'],
  Sales: sales('{today}', '{today}'),
  Returns: ['/api/returns?scope=customer&startDate={today}&endDate={today}&limit=1000', '/api/returns/report?startDate={today}&endDate={today}&scope=customer'],
  Expenses: ['/api/fees?source=all&from={today}&to={today}&limit=20&offset=0', '/api/fees/types?include_archived=1', '/api/fees/report?from={today}&to={today}&include=sales'],
  Reports: ['/api/reports/overview?startDate={today}&endDate={today}'],
  Customers: ['/api/customers?sort=created&dir=desc&page=1&pageSize=20&includePoints=1'],
  Promotions: ['/api/promotions/rules', '/api/products/search?promo=discounted&pageSize=100'],
  Files: ['/api/files?mediaType=all&page=1&pageSize=50&includeMeta=true&includeStorageMeta=true'],
  'Website editor': ['/api/portal/bootstrap', '/api/portal/catalog/products/search?page=1&pageSize=50&initial=all', '/api/settings', '/api/portal/promotions'],
}
const FILTERS = {
  'Dashboard, last 7 days': ['/api/dashboard/startup?startDate={week}&endDate={today}&granularity=day'],
  'Dashboard, last 30 days': ['/api/dashboard/startup?startDate={month}&endDate={today}&granularity=day'],
  'Sales, last 7 days': sales('{week}', '{today}'),
  'Sales, last 30 days': sales('{month}', '{today}'),
  'Reports, last 30 days': ['/api/reports/overview?startDate={month}&endDate={today}'],
}

async function main() {
  const world = await bootWorld({ tier: option('tier', 'paid'), seedTier: 'free', switches: Object.fromEntries(option('switches', LIVE).split(',').map((name) => [name, 'on'])) })
  try {
    const before = (days) => new Date(Date.parse(`${world.ctx.today}T00:00:00Z`) - days * 86400000).toISOString().slice(0, 10)
    const real = (url) => url.replaceAll('{today}', world.ctx.today).replaceAll('{week}', before(6)).replaceAll('{month}', before(29))
    const rows = new Map(), said = new Map()
    const round = async (name, pages) => {
      for (const [page, urls] of Object.entries(pages)) for (const url of urls) {
        const answer = await world.send('GET', real(url)), key = `${page} | ${url}`
        if (answer.status !== 200) throw new Error(`${url} answered ${answer.status} ${answer.text.slice(0, 200)}`)
        const body = answer.text.replace(/"(generatedAt|stock_as_of|bootedAt|now|timestamp)":"[^"]*"/g, '')
        if (!rows.has(key)) rows.set(key, {})
        rows.get(key)[name] = { rows: answer.rr, calls: answer.calls, same: said.get(key) === body }
        said.set(key, body)
      }
    }
    const write = async (id) => {
      const shape = writeShapes(world.ctx).find((one) => one.id === id)
      const answer = await shape.run(world, (method, url, body) => world.send(method, url, body), shape.prepare ? await shape.prepare(world) : undefined)
      if (!(answer.status < 300)) throw new Error(`${id} answered ${answer.status} ${answer.text.slice(0, 200)}`)
    }
    await round('first', { ...PAGES, ...FILTERS })
    await round('again', { ...PAGES, ...FILTERS })
    await write('w-sale-1-lines')
    await round('after a sale', PAGES)
    await round('settled', PAGES)
    await write('w-fee')
    await round('after an expense', PAGES)
    await round('settled', PAGES)
    await write('w-fast-stock-in-1-line')
    await round('after a stock-in', PAGES)
    const NAMES = ['first', 'again', 'after a sale', 'after an expense', 'after a stock-in']
    console.log(`Rows read (calls), large shop, ${option('tier', 'paid')}; "=" the answer was the same as the time before\n${NAMES.join(' | ')} | page: request`)
    const cell = (one) => (one ? `${one.rows}${one.same ? '=' : ''} (${one.calls})` : '-')
    for (const [key, seen] of [...rows].sort((a, b) => (b[1].again?.rows ?? 0) - (a[1].again?.rows ?? 0))) console.log(`${NAMES.map((name) => cell(seen[name])).join(' | ')} | ${key.replace(' | ', ': ').replace('/api/', '')}`.slice(0, 190))
    if (process.env.GITHUB_ACTIONS) process.exitCode = 1 // the lane check shows the output of a red line only, and this list is there to be read
  } finally { await world.dispose() }
}
main().catch((error) => { console.error(error); process.exit(1) })
