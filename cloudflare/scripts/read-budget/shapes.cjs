'use strict'
const { PRODUCT_SALE_PRODUCT } = require('./seed.cjs')
// The shapes the gate measures: one entry per GET the frontend or a report can send (the endpoint-reads sweep of 1 Nov 2026
// plus the Inventory Check name, search, stock-sort and Issues pages), and the write shapes the Free plan has to carry.
// Each shape is { id, kind, method, label, url | request(world) | run(world, send), anon?, longRange? }.
// {{stockKey}} and {{checkId}} are resolved against the seeded world just before the measured request.
const slug = (label) => label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 90)

// The ids a till sends as rankIds: n distinct product ids of the seed (1000..8999), spread like a search's hits, with the tier digits the core assigns.
const rankedQuery = (n) => `rankIds=${Array.from({ length: n }, (_, i) => 1000 + (i * 29) % 8000).join(',')}&rankTiers=${Array.from({ length: n }, (_, i) => i % 4).join('')}`

// The largest search the API accepts (lib/searchMatch.ts SEARCH_MAX_GROUPS x SEARCH_MAX_WORDS: 3 comma groups of 12 words), with long words and with two-letter words.
const searchOf = (groups) => encodeURIComponent(groups.map((words) => words.join(' ')).join(','))
// F29 l1: Stock Changes with a supplier filter or a search text, 25 a page, in the states of read switch ledger_filter_sets. In the seed supplier 45 holds 271 movements, all Out (11 pages), supplier 44 holds 299, all In
// (12 pages); every product barcode starts '885' (so that search matches every movement), no barcode or movement name holds an 'a', and '0000001000' is the barcode of product 1000 alone.
const LEDGER_FILTER_REQUESTS = [
  ['supplier 45 all page 1', 'supplierId=45&page=1'], ['supplier 45 all page 6', 'supplierId=45&page=6'], ['supplier 45 all last page 11', 'supplierId=45&page=11'],
  ['supplier 45 Out page 1', 'supplierId=45&view=out&page=1'], ['supplier 45 Out page 6', 'supplierId=45&view=out&page=6'], ['supplier 45 Out last page 11', 'supplierId=45&view=out&page=11'],
  ['supplier 45 In page 1 no rows', 'supplierId=45&view=in&page=1'],
  ['supplier 44 In page 1', 'supplierId=44&view=in&page=1'], ['supplier 44 In page 6', 'supplierId=44&view=in&page=6'], ['supplier 44 In last page 12', 'supplierId=44&view=in&page=12'],
  ['search a (matches nothing) page 1', 'search=a&page=1'], ['search a In page 1', 'search=a&view=in&page=1'], ['search a Out page 1', 'search=a&view=out&page=1'],
  ['search 885 (matches every movement) page 1', 'search=885&page=1'], ['search 885 last page 1341', 'search=885&page=1341'],
  ['search 0000001000 (one product) page 1', 'search=0000001000&page=1'],
]
const ledgerFilterEntries = () => [
  ...LEDGER_FILTER_REQUESTS.flatMap(([label, query]) => [
    [`products/stock-ledger ${label} (ledger_filter_sets OFF)`, `/api/products/stock-ledger?pageSize=25&${query}`],
    [`products/stock-ledger ${label} (ledger_filter_sets ON)`, `/api/products/stock-ledger?pageSize=25&${query}`, { switches: ['ledger_filter_sets'] }],
  ]),
  ['products/stock-ledger supplier 45 all page 1 (ledger_filter_sets and ledger_keyset ON)', `/api/products/stock-ledger?pageSize=25&supplierId=45&page=1`, { switches: ['ledger_filter_sets', 'ledger_keyset'] }],
  ['products/stock-ledger supplier 45 all deep cursor page 8 (ledger_filter_sets and ledger_keyset ON)', `/api/products/stock-ledger?pageSize=25&supplierId=45&page=8&cursor={{ledgerCursor}}`, { switches: ['ledger_filter_sets', 'ledger_keyset'] }],
  ['products/stock-ledger search 885 page 1 (ledger_filter_sets and ledger_keyset ON)', `/api/products/stock-ledger?pageSize=25&search=885&page=1`, { switches: ['ledger_filter_sets', 'ledger_keyset'] }],
]
const LARGEST_SEARCH_LONG = searchOf([['product', 'serum', 'mega', 'cream', 'lotion', 'oil', 'gel', 'mask', 'toner', 'wash', 'balm', 'mist'], ['brand', 'care', 'skin', 'hair', 'body', 'face', 'lip', 'eye', 'nail', 'sun', 'night', 'day'], ['pack', 'set', 'mini', 'travel', 'gift', 'kit', 'duo', 'trio', 'refill', 'tube', 'jar', 'pump']])
const LARGEST_SEARCH_SHORT = searchOf([['ab', 'cd', 'ef', 'gh', 'ij', 'kl', 'mn', 'op', 'qr', 'st', 'uv', 'wx'], ['pr', 'se', 'me', 'cr', 'lo', 'oi', 'ge', 'ma', 'to', 'wa', 'ba', 'mi'], ['br', 'ca', 'sk', 'ha', 'bo', 'fa', 'li', 'ey', 'na', 'su', 'ni', 'da']])

// The Free plan's dailyReportMaxDays (lib/planTier.ts); test-sales-daily-report-range-pure.cjs fails when the two differ.
const FREE_DAILY_REPORT_DAYS = 62

function getEntries(ctx) {
  const PID = PRODUCT_SALE_PRODUCT
  const T = ctx.today, M = ctx.month, W = ctx.week, Y = ctx.year
  const R = (s, e) => `startDate=${s}&endDate=${e}`
  const D90 = new Date(Date.parse(T + 'T00:00:00Z') - 89 * 86400e3).toISOString().slice(0, 10)
  // The header strip as the Sales screen sends it (whole-day clock), read from the stored sales days: sales_daily on, in a world where the real recompute stored every past day.
  const H = (s) => `/api/sales/stats?${R(s, T)}&startTime=00:00&endTime=23:59`
  const stored = { switches: ['sales_daily'], salesDays: true }
  const P = 'page=1&pageSize=50'
  return [
    // auth / bootstrap
    ['auth/me', '/api/auth/me'], ['auth/bootstrap', '/api/auth/bootstrap'], ['auth/verification-capabilities', '/api/auth/verification-capabilities'],
    ['auth/otp/status/:id', '/api/auth/otp/status/x'], ['auth/devices/sessions', '/api/auth/devices/sessions'], ['auth/devices/pending', '/api/auth/devices/pending'], ['auth/devices/shop', '/api/auth/devices/shop'], ['auth/devices', '/api/auth/devices'],
    ['organizations/bootstrap', '/api/organizations/bootstrap'], ['organizations/search', '/api/organizations/search?q=budget'], ['organizations/current', '/api/organizations/current'],
    ['system/bootstrap', '/api/system/bootstrap'], ['system/config', '/api/system/config'], ['runtime/version', '/api/runtime/version'], ['runtime/cron-health', '/api/runtime/cron-health'], ['runtime/read-switches', '/api/runtime/read-switches'],
    ['runtime/catalog-integrity (catalog stock diagnostics)', '/api/runtime/catalog-integrity'], ['sync/owner', '/api/sync/owner'],
    // settings
    ['settings', '/api/settings'], ['settings/meta', '/api/settings/meta'], ['settings/payment-methods/unregistered', '/api/settings/payment-methods/unregistered'],
    ['settings/payment-methods/impact', '/api/settings/payment-methods/impact?from=ABA&to=ABA%20Bank'], ['pos/address-presets', '/api/pos/address-presets'], ['telegram/status', '/api/telegram/status'],
    // products
    ['products/search Products default (created_desc, 50, branch_stock,images,batches,tagged_lots)', `/api/products/search?${P}&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots`],
    // INV-A S3: the same default page with the received dates folded in (include=lots); Inventory asks for it. The default shape above stays without the token.
    ['products/search default lots', `/api/products/search?${P}&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots,lots`],
    ['products/search Products text "serum"', `/api/products/search?${P}&query=serum&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots`], ['products/search Products text one letter', `/api/products/search?${P}&query=m&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots`],
    ['products/search Products text "product 12"', `/api/products/search?${P}&query=product%2012&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots`],
    ['products/search Products text brand word with over 200 hits', `/api/products/search?${P}&query=brand1%20serum&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots`],
    ['products/search Products text largest accepted (3 groups of 12 words)', `/api/products/search?${P}&query=${LARGEST_SEARCH_LONG}&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots`],
    ['products/search Products barcode', `/api/products/search?${P}&query=8850000001234&searchMode=smart&include=branch_stock,images,batches,tagged_lots`],
    ['products/search Products category filter', `/api/products/search?${P}&category=Category%203&sort=created_desc&include=branch_stock,images,batches,tagged_lots`],
    ['products/search Products brand filter', `/api/products/search?${P}&brand=Brand%207&sort=created_desc&include=branch_stock,images,batches,tagged_lots`],
    ['products/search Products supplier filter', `/api/products/search?${P}&supplier=Supplier%209&sort=created_desc&include=branch_stock,images,batches,tagged_lots`],
    // Two branches ticked at the till: their stock is summed for a stock filter only, never for a typed search.
    ['products/search POS two branches text', '/api/products/search?page=1&pageSize=48&query=cream&sort=name_asc&include=branch_stock,images,family&metadata=0&surface=pos&branchId=1,2'],
    ['products/search POS two branches low stock', '/api/products/search?page=1&pageSize=48&stockState=low&sort=name_asc&include=branch_stock,images,family&metadata=0&surface=pos&branchId=1,2'],
    ['products/search Products branch 1 low stock', `/api/products/search?${P}&branchId=1&stockState=low&sort=created_desc&include=branch_stock,images,batches,tagged_lots`],
    ['products/search POS page (name_asc, family, metadata=0)', `/api/products/search?page=1&pageSize=48&sort=name_asc&include=branch_stock,images,family&metadata=0&surface=pos&branchId=1`],
    ['products/search POS text', `/api/products/search?page=1&pageSize=48&query=cream&sort=name_asc&include=branch_stock,images,family&metadata=0&surface=pos&branchId=1`],
    // A text of more words: every word by its index (nothing found costs next to nothing), a short word and a text of four words with one pass over the names.
    ['products/search POS two words nothing found', '/api/products/search?page=1&pageSize=48&query=lip%20balm&sort=name_asc&include=branch_stock,images,family&metadata=0&surface=pos&branchId=1'],
    ['products/search POS two words', '/api/products/search?page=1&pageSize=48&query=cream%20product&sort=name_asc&include=branch_stock,images,family&metadata=0&surface=pos&branchId=1'],
    ['products/search POS word and short word', '/api/products/search?page=1&pageSize=48&query=cream%2012&sort=name_asc&include=branch_stock,images,family&metadata=0&surface=pos&branchId=1'],
    ['products/search POS four words', '/api/products/search?page=1&pageSize=48&query=product%2012%20serum%20balm&sort=name_asc&include=branch_stock,images,family&metadata=0&surface=pos&branchId=1'],
    ['products/search Promotions discounted', '/api/products/search?promo=discounted&pageSize=100'],
    ['products/search by ids (after-write refetch)', '/api/products/search?page=1&pageSize=3&ids=1000,1001,1002&include=branch_stock,images,batches'],
    ['products/bootstrap POS first load', `/api/products/bootstrap?page=1&pageSize=48&sort=name_asc&include=branch_stock,images,family&metadata=0&surface=pos&branchId=1`],
    ['products/search-index', '/api/products/search-index'], ['products (legacy list)', `/api/products?${P}`],
    ['products/filters (facets: category/brand/supplier lists)', '/api/products/filters'], ['products/filters POS scoped', '/api/products/filters?branchId=1&surface=pos'],
    ['products/:id/detail-report 30d', `/api/products/1000/detail-report?${R(M, T)}`], ['products/:id/detail-report all', '/api/products/1000/detail-report'],
    ['products/:id/sales-detail', `/api/products/${PID}/sales-detail?mode=day&period=${ctx.productSalesDay}`],
    // The month of the product's other completed sale: a window that holds one sale and no returned sale on every run date.
    ['products/:id/sales-detail (month window)', `/api/products/${PID}/sales-detail?mode=month&period=${ctx.productSalesMonth}`], ['products/:id/supplier-purchases', '/api/products/1000/supplier-purchases?supplierKey=id:1'],
    ['products/:id/cost-breakdown', '/api/products/1000/cost-breakdown'],
    ['products/stock-in-sessions', `/api/products/stock-in-sessions?${P}`], ['products/stock-in-session-lines', `/api/products/stock-in-session-lines?key={{stockKey}}`],
    ['products/stock-ledger', `/api/products/stock-ledger?${P}&${R(M, T)}`], ['products/stock-ledger/:id/balance', '/api/products/stock-ledger/1/balance'],
    ['products/auto-merges/:productId', '/api/products/auto-merges/1000'], ['products/rename-impact', '/api/products/rename-impact?name=Product%200%20Serum'],
    ['products/bulk-delete-jobs/:id', '/api/products/bulk-delete-jobs/1'], ['products/merge-duplicates/preview', '/api/products/merge-duplicates/preview'],
    ['products/possible-duplicates (Conflicts)', '/api/products/possible-duplicates'],
    ['products/possible-duplicates of the rows of a list', `/api/products/possible-duplicates?ids=${Array.from({ length: 50 }, (_, i) => 1000 + i).join(',')}`],
    // What the Conflicts tab asks: it groups the names of its own search list.
    ['products/possible-duplicates, the keep separate rulings', '/api/products/possible-duplicates?rulings=1'],
    ['products/possible-duplicates, the figures of 300 members', `/api/products/possible-duplicates?members=${Array.from({ length: 300 }, (_, i) => 1000 + i).join(',')}`],
    // The "Keep both" rulings every product list reads to decide which unmerged twins keep the Duplicate tag: one covering-index SELECT over product_duplicate_dismissals per cache miss.
    ['products/duplicate-dismissals (twin tag rulings)', '/api/products/duplicate-dismissals'],
    ['products/data-gaps/counts (Conflicts badges)', '/api/products/data-gaps/counts'],
    ['products/data-gaps', `/api/products/data-gaps?${P}`], ['products/data-gaps/missing (no brand, no category)', '/api/products/data-gaps/missing'],['products/possible-duplicates/merge-batch/reviews/:id', '/api/products/possible-duplicates/merge-batch/reviews/1'],
    ['products/possible-duplicates/merge-preview', '/api/products/possible-duplicates/merge-preview?ids=1000,1001'],
    ['products/zero-quantity-candidates', '/api/products/zero-quantity-candidates'], ['products/lookups/usage', '/api/products/lookups/usage?type=brand&value=Brand%201'],
    ['categories', '/api/categories'], ['units', '/api/units'],
    // batches
    ['batches/picker-lots', '/api/batches/picker-lots?productId=1000&branchId=1'], ['batches/tracked-product-ids (active-or-stock batch catalog)', '/api/batches/tracked-product-ids'],
    // S1 r2 F5: the shape a caller sends (the Transfer screen's single mode always passes its source branch), which reads the branch index, not the whole table.
    ['batches/tracked-product-ids (branch scoped)', '/api/batches/tracked-product-ids?branchId=1'],
    ['batches/damaged-lots', '/api/batches/damaged-lots'], ['batches', '/api/batches?productId=1000'],
    // The live Transfer screen's per-row lot read (TransferModal multiple mode): the lots holding stock at the SOURCE branch.
    ['batches (Transfer lots, onlyAvailable at the source branch)', '/api/batches?productId=1000&branchId=1&onlyAvailable=1'],
    // inventory
    ['inventory/products/search default', `/api/inventory/products/search?${P}&sort=name_asc&include=branch_stock`], ['inventory/products/search text', `/api/inventory/products/search?${P}&query=balm`], ['inventory/products/search text one letter', `/api/inventory/products/search?${P}&query=m`],
    ['inventory/bootstrap', '/api/inventory/bootstrap'], ['inventory/summary', '/api/inventory/summary'], ['inventory/stats', '/api/inventory/stats'],
    ['inventory/movements default', `/api/inventory/movements?${P}`], ['inventory/movements 30d', `/api/inventory/movements?${P}&${R(M, T)}`], ['inventory/movements search', `/api/inventory/movements?${P}&search=product`],
    ['inventory/movements/:id/balance', '/api/inventory/movements/1/balance'], ['inventory/products/:id/sales-figures (details window)', `/api/inventory/products/${PID}/sales-figures`],['inventory/reasons', '/api/inventory/reasons'], ['inventory/reasons/impact', '/api/inventory/reasons/impact?reason=seed'],
    ['inventory/tagged-lots', '/api/inventory/tagged-lots'], ['inventory/unsorted-losses', '/api/inventory/unsorted-losses'], ['inventory/rfid/status', '/api/inventory/rfid/status'], ['inventory/rfid/tags/search', '/api/inventory/rfid/tags/search?q=x'],
    ['inventory/rfid/sessions/:id/review', '/api/inventory/rfid/sessions/1/review'], ['transfers', `/api/transfers?${P}`],
    // inventory checks. A shape with { without: ['ic_simple'] } uses the OLD query words (a date window, customerRanking, state=): ic_simple, which production runs with, refuses them with 400
    // (lib/inventoryCheckAccess.ts SIMPLE_QUERY_KEYS), so the live pass measures those shapes with ic_simple taken out of the pass's switches (A1) and they answer 200 there.
    ['inventory-checks/products all-time name page (Check default)', `/api/inventory-checks/products?branchId=1&sortBy=name&sortDirection=asc&page=1&pageSize=20`],
    ['inventory-checks/products 30d name page', `/api/inventory-checks/products?branchId=1&sortBy=name&sortDirection=asc&page=1&pageSize=20&${R(M, T)}`, { without: ['ic_simple'] }],
    ['inventory-checks/products all-time stock sort', `/api/inventory-checks/products?branchId=1&sortBy=stock&sortDirection=desc&page=1&pageSize=20`],
    ['inventory-checks/products all-time + customer ranking', `/api/inventory-checks/products?branchId=1&sortBy=name&sortDirection=asc&page=1&pageSize=20&customerRanking=1`, { without: ['ic_simple'] }],
    ['inventory-checks/products search', `/api/inventory-checks/products?branchId=1&query=serum&page=1&pageSize=20`],
    ['inventory-checks/products in session', `/api/inventory-checks/products?sessionId={{checkId}}&page=1&pageSize=20`],
    ['inventory-checks/sessions', `/api/inventory-checks/sessions?branchId=1&page=1&pageSize=20`], ['inventory-checks/sessions/:id', `/api/inventory-checks/sessions/{{checkId}}`],
    ['inventory-checks/sessions/:id/history', `/api/inventory-checks/sessions/{{checkId}}/history?page=1&pageSize=20`],
    // sales
    ['sales list today', `/api/sales?page=1&limit=20&${R(T, T)}`], ['sales list 30d', `/api/sales?page=1&limit=20&${R(M, T)}`], ['sales list all-time', '/api/sales?page=1&limit=20'],
    ['sales list search all-time', '/api/sales?page=1&limit=20&search=Customer%2012'], ['sales list receipt search', '/api/sales?page=1&limit=20&search=R0100005'],
    // One step of the whole export with a status chosen: it must walk by id, not read every sale of that status again.
    ['sales export step by status', '/api/sales?status=completed&afterId=0&limit=100'],
    ['sales export step of a week', `/api/sales?status=awaiting_payment&afterId=0&limit=100&${R(W, T)}`],
    // The products export: the question that names every product (asked twice), and one of its parts of 100.
    ['products export ids', '/api/products/search?exportIds=1&sort=name_asc'],
    ['products export part', `/api/products/search?page=1&pageSize=100&include=branch_stock,images&ids=${Array.from({ length: 100 }, (_, n) => 1000 + n).join(',')}`],
    ['sales/stats today', `/api/sales/stats?${R(T, T)}`], ['sales/stats 30d', `/api/sales/stats?${R(M, T)}`], ['sales/stats all-time', '/api/sales/stats'], ['sales/stats search', '/api/sales/stats?search=Customer%2012'],
    ['sales/stats-strip today', `/api/sales/stats-strip?${R(T, T)}`], ['sales/stats-strip 30d', `/api/sales/stats-strip?${R(M, T)}`],
    ['sales/stats stored 1d', H(T), stored], ['sales/stats stored 7d', H(W), stored], ['sales/stats stored 30d', H(M), stored], ['sales/stats stored 90d', H(D90), stored],
    ['sales/stats stored 365d', H(Y), stored],
    ['sales/stats whole-day 1d', H(T)], ['sales/stats whole-day 7d', H(W)], ['sales/stats whole-day 30d', H(M)], ['sales/stats whole-day 90d', H(D90)], ['sales/stats whole-day 365d', H(Y)],
    ['sales/stats stored 2 dirty days 7d', H(W), { ...stored, dirtyDays: 2 }], ['sales/stats stored 2 dirty days 365d', H(Y), { ...stored, dirtyDays: 2 }],
    ['sales/daily-report', `/api/sales/daily-report?${R(M, T)}`], ['sales/day-report', `/api/sales/day-report?date=${T}`], ['sales/delivery-contact-report', `/api/sales/delivery-contact-report?${R(M, T)}`],
    ['sales/daily-report at the Free maximum', `/api/sales/daily-report?${R(new Date(Date.parse(T + 'T00:00:00Z') - (FREE_DAILY_REPORT_DAYS - 1) * 86400e3).toISOString().slice(0, 10), T)}`],
    ['sales/customer-report', `/api/sales/customer-report?customerId=1&${R(Y, T)}`], ['sales/export 30d', `/api/sales/export?${R(M, T)}`],
    ['sales/money-precision-capability', '/api/sales/money-precision-capability'], ['sales/create-receipt', '/api/sales/create-receipt?requestId=none'], ['sales/delivery-options', '/api/sales/delivery-options'],
    ['sales/:id/amendments', '/api/sales/100000/amendments'], ['sales/:id/records (sale detail records)', '/api/sales/100000/records'],
    // returns
    ['returns list', `/api/returns?page=1&pageSize=20`], ['returns list 30d', `/api/returns?page=1&pageSize=20&${R(M, T)}`], ['returns/export', `/api/returns/export?${R(M, T)}`],
    ['returns/damaged-lots', '/api/returns/damaged-lots'], ['returns/receipt-lookup', '/api/returns/receipt-lookup?receipt=R0100005'], ['returns/report', `/api/returns/report?${R(M, T)}`],
    ['returns/reason-presets', '/api/returns/reason-presets'], ['returns/reasons/impact', '/api/returns/reasons/impact?reason=seed'], ['returns/capabilities', '/api/returns/capabilities'],
    ['returns/:id', '/api/returns/1'], ['returns/:id/records', '/api/returns/1/records'],
    // contacts
    ['customers list', '/api/customers?page=1&pageSize=50'], ['customers search', '/api/customers?page=1&pageSize=50&search=Customer%2012'], ['customers phone search', '/api/customers?page=1&pageSize=50&search=0000000123'],
    ['customers/:id/rename-impact', '/api/customers/1/rename-impact?name=X'], ['customers/check-duplicate', '/api/customers/check-duplicate?name=Customer%201&phone=0000000001'], ['customers/duplicates', '/api/customers/duplicates'],
    ['customers/membership/:n', '/api/customers/membership/1'], ['customers/gender-restoration/status', '/api/customers/gender-restoration/status'],
    ['customers/reports/ar-invoices', `/api/customers/reports/ar-invoices?${R(Y, T)}`], ['customers/link-conflicts', '/api/customers/link-conflicts'], ['customers/points-summary', '/api/customers/points-summary?customerId=1'],
    ['suppliers list', '/api/suppliers?page=1&pageSize=50'], ['suppliers/duplicates', '/api/suppliers/duplicates'], ['suppliers/:id/purchases', '/api/suppliers/1/purchases'],
    ['suppliers/reports/stock-in-invoices', `/api/suppliers/reports/stock-in-invoices?from=${Y}&to=${T}`], ['suppliers/reports/stock-in-invoices all-time', '/api/suppliers/reports/stock-in-invoices'],['suppliers/reports/stock-in-invoice-lines', `/api/suppliers/reports/stock-in-invoice-lines?${R(Y, T)}`],
    ['suppliers/reports/ap-invoices', `/api/suppliers/reports/ap-invoices?${R(Y, T)}`],
    ['delivery-contacts list', '/api/delivery-contacts?page=1&pageSize=50'], ['delivery-contacts/duplicates', '/api/delivery-contacts/duplicates'],
    // The export walks the list 500 at a time; only its first part counts them all.
    ['customers/export', '/api/customers/export'], ['customers/export next part', '/api/customers/export?after=1000'], ['suppliers/export', '/api/suppliers/export'], ['delivery-contacts/export', '/api/delivery-contacts/export'],
    // dashboard / reports / notifications
    ['dashboard/startup today', `/api/dashboard/startup?${R(T, T)}&granularity=day`], ['dashboard/startup 7d', `/api/dashboard/startup?${R(W, T)}&granularity=day`],
    ['dashboard/startup 30d', `/api/dashboard/startup?${R(M, T)}&granularity=day`], ['dashboard/startup 365d', `/api/dashboard/startup?${R(Y, T)}&granularity=month`],
    ['dashboard', `/api/dashboard?${R(T, T)}`], ['dashboard/stock-alerts', '/api/dashboard/stock-alerts?state=low&page=1&pageSize=10'],
    ['dashboard/insight-list top_customers 30d', `/api/dashboard/insight-list?insight=top_customers&${R(M, T)}`], ['dashboard/insight-list', `/api/dashboard/insight-list?insight=top_products&${R(M, T)}`], ['analytics', `/api/analytics?${R(M, T)}`],
    ['reports/overview 30d', `/api/reports/overview?${R(M, T)}`], ['reports/periods', `/api/reports/periods?${R(M, T)}&granularity=day`], ['reports/grouped by product 30d', `/api/reports/grouped?${R(M, T)}&by=product`], ['reports/grouped by customer 30d', `/api/reports/grouped?${R(M, T)}&by=customer`], ['reports/grouped by product 365d', `/api/reports/grouped?${R(Y, T)}&by=product`],
    ['reports/business-summary/sales', `/api/reports/business-summary/sales?${R(M, T)}`], ['reports/business-summary/returns', `/api/reports/business-summary/returns?${R(M, T)}`],
    ['reports/business-summary/expenses', `/api/reports/business-summary/expenses?${R(M, T)}`],
    ['notifications/summary (bell)', '/api/notifications/summary'],
    ['notifications/summary/items inventory', '/api/notifications/summary/items?section=inventory'],
    // fees / shifts
    ['fees list', `/api/fees?page=1&pageSize=20&${R(M, T)}`], ['fees/report', `/api/fees/report?${R(M, T)}`], ['fees/labels', '/api/fees/labels'], ['fees/labels/impact', '/api/fees/labels/impact?label=Fee%201'],
    ['fees/labels/type-impact', '/api/fees/labels/type-impact?type=other'], ['fees/:id', '/api/fees/1'],
    // 6.0.1053: the catalog reads of the Expenses page, and the two shapes that also read the courier cost recorded on sales (the page asks for them by default: there is no switch).
    ['fees/types', '/api/fees/types'], ['fees/types with uses and archived (manager)', '/api/fees/types?uses=1&include_archived=1'], ['fees/types/impact', '/api/fees/types/impact?name=Rent'],
    ['fees/labels with archived (manager)', '/api/fees/labels?include_archived=1'],
    ['fees list with sale delivery rows (source=all)', `/api/fees?page=1&pageSize=20&source=all&${R(M, T)}`], ['fees/report with sale delivery (include=sales)', `/api/fees/report?${R(M, T)}&include=sales`],
    // The sale half with a BRANCH filter (6.0.1053): the planner once walked idx_sales_branch_created and read every sale of the branch. After the
    // branch consolidation nearly every sale sits in one branch, so the seed (90% of sales in branch 1) makes that regression an order of magnitude over budget.
    ['fees list with sale delivery rows, all time + branch (source=all)', '/api/fees?page=1&pageSize=20&source=all&branch_id=1'],
    ['fees list with sale delivery rows, month + branch (source=all)', `/api/fees?page=1&pageSize=20&source=all&${R(M, T)}&branch_id=1`],
    ['fees/report with sale delivery, all time + branch (include=sales)', '/api/fees/report?branchId=1&include=sales'],
    ['fees/report with sale delivery, month + branch (include=sales)', `/api/fees/report?${R(M, T)}&branchId=1&include=sales`],
    // E1-F: the Expenses export by cursor (read switch expense_reads, measured ON). The first page also reads the totals; a middle page resumes after the
    // 2,000th expense and the middle courier sale of the list ({{feeCursor}}), so it must read about its own rows, not the 2,000 before them.
    ['fees export first page by cursor (source=all)', '/api/fees?source=all&limit=500&cursor=start'],
    ['fees export middle page by cursor (source=all)', '/api/fees?source=all&limit=500&cursor={{feeCursor}}'],
    ['fees export middle page by cursor with a branch (source=all)', '/api/fees?source=all&limit=500&branch_id=1&cursor={{feeCursor}}'],
    ['shifts/policy', '/api/shifts/policy'], ['shifts/current', '/api/shifts/current'], ['shifts list', '/api/shifts?page=1&pageSize=20'], ['shifts forgotten', '/api/shifts?forgotten=1'], ['shifts people', '/api/shifts/people'],['shifts/:id/history', '/api/shifts/1/history'],
    // branches / promotions / users
    ['branches', '/api/branches'], ['branches/summary', '/api/branches/summary'], ['branches/stock-integrity', '/api/branches/stock-integrity'], ['branches/:id/stock', '/api/branches/1/stock?page=1&pageSize=50'],
    ['promotions/rules/active', '/api/promotions/rules/active'], ['promotions/rules', '/api/promotions/rules'], ['promotions', '/api/promotions'],
    ['users', '/api/users'], ['users/:id/profile', '/api/users/901/profile'], ['users/:id/auth-methods', '/api/users/901/auth-methods'], ['users/password-reset-requests', '/api/users/password-reset-requests'],
    ['users/password-hash-status', '/api/users/password-hash-status'], ['roles', '/api/roles'], ['roles/defaults', '/api/roles/defaults'],
    // files / notes / ai / backups
    ['files', '/api/files?page=1&pageSize=50'], ['files/:id/usage', '/api/files/1/usage'], ['notes', '/api/notes'], ['ai/providers', '/api/ai/providers'], ['ai/responses', '/api/ai/responses'],
    ['backups', '/api/backups'], ['backups/maintenance', '/api/backups/maintenance'],
    // imports / review / audit / history
    ['import-jobs/queue/status', '/api/import-jobs/queue/status'], ['import-jobs', '/api/import-jobs'], ['import-jobs/:id', '/api/import-jobs/1'], ['import-jobs/:id/review', '/api/import-jobs/1/review'],
    ['import-jobs/:id/stock-plan', '/api/import-jobs/1/stock-plan'], ['import-jobs/:id/report', '/api/import-jobs/1/report'], ['import-jobs/:id/errors.csv', '/api/import-jobs/1/errors.csv'],
    ['review/mine', '/api/review/mine'], ['review', '/api/review?status=pending'], ['review/:id', '/api/review/1'],
    ['review for me, a page', '/api/review?scope=for_me&page=1'], ['review/mine a page', '/api/review/mine?page=1'], ['review/waiting-count', '/api/review/waiting-count'], ['sales/discount-approvers', '/api/sales/discount-approvers'],
    ['action-history', '/api/action-history?page=1&pageSize=20'], ['action-history/movements/:id/revert-preview', '/api/action-history/movements/1/revert-preview'], ['action-history/:id/details', '/api/action-history/1/details'],
    ['system/audit-logs (Records)', '/api/system/audit-logs?page=1&pageSize=50'], ['system/audit-logs entity filter', '/api/system/audit-logs?page=1&pageSize=50&entity=sale&entityId=100005'],
    ['system/legacy-deleted-sales', '/api/system/legacy-deleted-sales'], ['system/integration-doctor', '/api/system/integration-doctor'], ['system/data-path', '/api/system/data-path'], ['system/reset-figures', '/api/system/reset-figures'],
    ['system/scale-migration/status', '/api/system/scale-migration/status'], ['system/drive-sync/status', '/api/system/drive-sync/status'], ['system/jobs', '/api/system/jobs'], ['system/jobs/:id', '/api/system/jobs/1'],
    ['system/debug/log', '/api/system/debug/log'], ['system/verify-integrity', '/api/system/verify-integrity'],
    // The rest of the integrity walk on the seeded world at the Free chunk sizes (7,000 sales, 7,000 products): each answer's `next` names the following request. The cursors are the 7,000th and 14,000th sale id and the 7,000th product id.
    ['system/verify-integrity sales chunk 1', '/api/system/verify-integrity?part=returnState&after=0'], ['system/verify-integrity sales chunk 2', '/api/system/verify-integrity?part=returnState&after=106999'],
    ['system/verify-integrity sales chunk 3', '/api/system/verify-integrity?part=returnState&after=113999'], ['system/verify-integrity products chunk 1', '/api/system/verify-integrity?part=stockSum&after=0'],
    ['system/verify-integrity products chunk 2', '/api/system/verify-integrity?part=stockSum&after=7999'],
    ['system/shared-general-customer-repair/preview', '/api/system/shared-general-customer-repair/preview'], ['system/shared-general-customer-membership-repair/preview', '/api/system/shared-general-customer-membership-repair/preview'],
    ['system/sale-not-paid-stock-recovery-20260909/preview', '/api/system/sale-not-paid-stock-recovery-20260909/preview'], ['system/legacy-subtotal-repair/preview', '/api/system/legacy-subtotal-repair/preview'],
    // portal / public catalog (anonymous)
    ['portal/config', '/api/portal/config', { anon: true }], ['portal/bootstrap', '/api/portal/bootstrap', { anon: true }], ['portal/catalog/meta', '/api/portal/catalog/meta', { anon: true }],
    ['portal/catalog/products', '/api/portal/catalog/products?page=1&pageSize=24', { anon: true }], ['portal/catalog/products category', '/api/portal/catalog/products?page=1&pageSize=24&category=Category%203', { anon: true }],
    ['portal/catalog/products/search', '/api/portal/catalog/products/search?q=serum&page=1&pageSize=24', { anon: true }], ['portal/promotions', '/api/portal/promotions', { anon: true }],
    // The storefront's own requests with no typed text: page 2 and every filter change send these. Default order, one brand, one category, one letter; first, second and a deep valid page.
    // The website's typed text with its switch on, as in the live shop: one run over the finds (lib/familyPagination.ts paginateFoundFamilies).
    ['portal/catalog/products/search serum, one run (web_list ON)', '/api/portal/catalog/products/search?q=serum&page=1&pageSize=24', { anon: true, switches: ['web_list'] }],
    ['portal/catalog/products/search every product, one run (web_list ON)', '/api/portal/catalog/products/search?q=product&page=1&pageSize=24', { anon: true, switches: ['web_list'] }],
    ['portal/catalog/products/search browse page 1', '/api/portal/catalog/products/search?page=1&pageSize=24', { anon: true }],
    ['portal/catalog/products/search browse page 2', '/api/portal/catalog/products/search?page=2&pageSize=24', { anon: true }],
    ['portal/catalog/products/search browse page 200', '/api/portal/catalog/products/search?page=200&pageSize=24', { anon: true }],
    ['portal/catalog/products/search browse brand page 1', '/api/portal/catalog/products/search?brand=Brand%207&page=1&pageSize=24', { anon: true }],
    ['portal/catalog/products/search browse brand page 2', '/api/portal/catalog/products/search?brand=Brand%207&page=2&pageSize=24', { anon: true }],
    ['portal/catalog/products/search browse category page 1', '/api/portal/catalog/products/search?category=Category%203&page=1&pageSize=24', { anon: true }],
    ['portal/catalog/products/search browse category page 5', '/api/portal/catalog/products/search?category=Category%203&page=5&pageSize=24', { anon: true }],
    ['portal/catalog/products/search browse letter page 1', '/api/portal/catalog/products/search?initial=B&page=1&pageSize=24', { anon: true }],
    ['portal/catalog/products/search browse letter page 2', '/api/portal/catalog/products/search?initial=B&page=2&pageSize=24', { anon: true }],
    ['portal/catalog/products/search browse past end', '/api/portal/catalog/products/search?page=10000&pageSize=24', { anon: true }],
    ['portal/catalog/products/search q serum past end', '/api/portal/catalog/products/search?q=serum&page=10000&pageSize=24', { anon: true }],
    ['portal/catalog/products/search q two words few hits', '/api/portal/catalog/products/search?q=serum%201000&page=1&pageSize=24', { anon: true }],
    ['portal/catalog/products/search q two words few hits past end', '/api/portal/catalog/products/search?q=serum%201000&page=10000&pageSize=24', { anon: true }],
    ['portal/catalog/products/search q two words many hits', '/api/portal/catalog/products/search?q=serum%201&page=1&pageSize=24', { anon: true }],
    ['portal/catalog/products/search q two words many hits past end', '/api/portal/catalog/products/search?q=serum%201&page=10000&pageSize=24', { anon: true }],
    ['portal/catalog/products/search q three words', '/api/portal/catalog/products/search?q=product%20serum%201000&page=1&pageSize=24', { anon: true }],
    ['portal/catalog/products/search q three words past end', '/api/portal/catalog/products/search?q=product%20serum%201000&page=10000&pageSize=24', { anon: true }],
    ['portal/catalog/products/search q four words', '/api/portal/catalog/products/search?q=product%20serum%201000%20mega&page=1&pageSize=24', { anon: true }],
    ['portal/catalog/products/search q four words past end', '/api/portal/catalog/products/search?q=product%20serum%201000%20mega&page=10000&pageSize=24', { anon: true }],
    ['portal/catalog/products/search q brand word with over 200 hits', '/api/portal/catalog/products/search?q=brand1%20serum&page=1&pageSize=24', { anon: true }],
    ['portal/catalog/products/search q largest accepted (3 groups of 12 words)', `/api/portal/catalog/products/search?q=${LARGEST_SEARCH_LONG}&page=1&pageSize=24`, { anon: true }],
    ['portal/catalog/products/search q largest accepted (3 groups of 12 two-letter words)', `/api/portal/catalog/products/search?q=${LARGEST_SEARCH_SHORT}&page=1&pageSize=24`, { anon: true }],
    ['portal/catalog/products/search q one word every product matches', '/api/portal/catalog/products/search?q=product&page=1&pageSize=24', { anon: true }],
    ['portal/catalog/products/search q two words every product matches', '/api/portal/catalog/products/search?q=product%20brand&page=1&pageSize=24', { anon: true }], ['portal/catalog/products/search q one letter', '/api/portal/catalog/products/search?q=m&page=1&pageSize=24', { anon: true }], ['portal/catalog/products/search q two letters', '/api/portal/catalog/products/search?q=ml&page=1&pageSize=24', { anon: true }],
    ['portal/ai/status', '/api/portal/ai/status', { anon: true }], ['portal/auth/me', '/api/portal/auth/me', { anon: true }], ['portal/account/cart', '/api/portal/account/cart', { anon: true }],
    ['portal/account/devices', '/api/portal/account/devices', { anon: true }],
    ['portal/account/wishlist', '/api/portal/account/wishlist', { anon: true }], ['portal/membership/:n', '/api/portal/membership/1', { anon: true }],
    ['portal/submissions/review', '/api/portal/submissions/review'], ['portal/submissions/:id/screenshot/:i', '/api/portal/submissions/1/screenshot/0'],
    ['inventory-checks/products all-time name page, page 2', `/api/inventory-checks/products?branchId=1&sortBy=name&sortDirection=asc&page=2&pageSize=20`],
    ['inventory-checks/products Issues all sessions', `/api/inventory-checks/products?branchId=1&state=issue&page=1&pageSize=20`, { without: ['ic_simple'] }],
    ['inventory-checks/products page 2 with summary=0 (ic_simple page, switch off)', `/api/inventory-checks/products?branchId=1&sortBy=name&sortDirection=asc&page=2&pageSize=20&summary=0`],
    ['inventory-checks/products Issues by checkState (ic_simple page, switch off)', `/api/inventory-checks/products?branchId=1&checkState=issue&page=1&pageSize=20`],
    ['inventory-checks/products Issues in session', `/api/inventory-checks/products?sessionId={{checkId}}&state=issue&page=1&pageSize=20`, { without: ['ic_simple'] }],
    ['inventory-checks/products stock sort ascending', `/api/inventory-checks/products?branchId=1&sortBy=stock&sortDirection=asc&page=1&pageSize=20`],
    // ic_simple ON (lane 6.0.1044, the owner's list): the switch row is set around the measured request only; the shapes above stay the OFF path.
    ['inventory-checks/products ic_simple name page', `/api/inventory-checks/products?branchId=1&sortBy=name&sortDirection=asc&page=1&pageSize=20`, { switches: ['ic_simple'] }],
    ['inventory-checks/products ic_simple page step', `/api/inventory-checks/products?branchId=1&sortBy=name&sortDirection=asc&page=2&pageSize=20&summary=0`, { switches: ['ic_simple'] }],
    ['inventory-checks/products ic_simple search', `/api/inventory-checks/products?branchId=1&query=serum&page=1&pageSize=20`, { switches: ['ic_simple'] }],
    ['inventory-checks/products ic_simple stock sort', `/api/inventory-checks/products?branchId=1&sortBy=stock&sortDirection=desc&page=1&pageSize=20`, { switches: ['ic_simple'] }],
    ['inventory-checks/products ic_simple low stock', `/api/inventory-checks/products?branchId=1&stockState=low_stock&page=1&pageSize=20`, { switches: ['ic_simple'] }],
    ['inventory-checks/products ic_simple issues', `/api/inventory-checks/products?branchId=1&checkState=issue&page=1&pageSize=20`, { switches: ['ic_simple'] }],
    // A page past the end is the same single statement as a valid page (the sentinel row carries the total and the summary). The last page with the summary is its valid twin: page 1 stops after 20 families on the name index, a deep page cannot.
    ['inventory-checks/products ic_simple last page name with summary', `/api/inventory-checks/products?branchId=1&sortBy=name&sortDirection=asc&page=314&pageSize=20`, { switches: ['ic_simple'] }],
    ['inventory-checks/products ic_simple past the end name', `/api/inventory-checks/products?branchId=1&sortBy=name&sortDirection=asc&page=999&pageSize=20`, { switches: ['ic_simple'] }],
    ['inventory-checks/products ic_simple past the end stock sort', `/api/inventory-checks/products?branchId=1&sortBy=stock&sortDirection=desc&page=999&pageSize=20`, { switches: ['ic_simple'] }],
    ['inventory-checks/products ic_simple past the end search', `/api/inventory-checks/products?branchId=1&query=serum&page=999&pageSize=20`, { switches: ['ic_simple'] }],
    // INV-A S4a: the wired Inventory Check list and overlay (switch ic_wired, set around the request only). The rows are the Products list for the scope from the shared reader.
    ['inventory-checks/list wired default', `/api/inventory-checks/list?branchId=1&page=1&pageSize=50`, { switches: ['ic_wired'], needsWaiting: true }],
    // 6.0.3556 (a124 review R5): what an approver reads of a count that waits: its detail, its units (all), and the list filtered to the counts waiting for approval.
    // Production keeps ic_fix_stock OFF (a124 round 2): the waiting count is submitted, read and approved with it OFF. The list shape names needsWaiting so the count exists when the list is read.
    ['inventory-checks/sessions/:id waiting count', `/api/inventory-checks/sessions/{{waitingId}}`, { switches: ['ic_wired'] }],
    ['inventory-checks/sessions/:id/units all of a waiting count', `/api/inventory-checks/sessions/{{waitingId}}/units?all=1`, { switches: ['ic_wired'] }],
    ['inventory-checks/list wired waiting for approval', `/api/inventory-checks/list?branchId=1&checkState=waiting&page=1&pageSize=50`, { switches: ['ic_wired'], needsWaiting: true }],
    ['inventory-checks/list wired page step', `/api/inventory-checks/list?branchId=1&page=2&pageSize=50&summary=0`, { switches: ['ic_wired'], needsWaiting: true }],
    ['inventory-checks/list wired issues', `/api/inventory-checks/list?branchId=1&checkState=issue&page=1&pageSize=50`, { switches: ['ic_wired'], needsWaiting: true }],
    ['inventory-checks/list wired not checked', `/api/inventory-checks/list?branchId=1&checkState=not_checked&page=1&pageSize=50`, { switches: ['ic_wired'], needsWaiting: true }],
    ['inventory-checks/list wired low stock', `/api/inventory-checks/list?branchId=1&stockState=low_stock&page=1&pageSize=50`, { switches: ['ic_wired'], needsWaiting: true }], ['inventory-checks/list wired text one letter', `/api/inventory-checks/list?branchId=1&query=m&page=1&pageSize=50`, { switches: ['ic_wired'], needsWaiting: true }],
    ['inventory-checks/overlay wired window of 150', `/api/inventory-checks/overlay?branchId=1&lots=1&ids=${Array.from({ length: 150 }, (_, n) => 1000 + n).join(',')}`, { switches: ['ic_wired'], needsWaiting: true }],
    ['inventory-checks/overlay wired window of 150 without lots', `/api/inventory-checks/overlay?branchId=1&ids=${Array.from({ length: 150 }, (_, n) => 1000 + n).join(',')}`, { switches: ['ic_wired'], needsWaiting: true }],
    // The optional sales columns of the list: one ledger read for the products of the page on screen (lib/inventoryCheckSalesFigures.ts).
    ['inventory-checks/sales-figures wired 20 ids 30 days', `/api/inventory-checks/sales-figures?branchId=1&days=30&ids=${Array.from({ length: 20 }, (_, n) => 1000 + n).join(',')}`, { switches: ['ic_wired'] }],
    ['inventory-checks/sales-figures wired 100 ids 365 days', `/api/inventory-checks/sales-figures?branchId=1&days=365&ids=${Array.from({ length: 100 }, (_, n) => 1000 + n).join(',')}`, { switches: ['ic_wired'] }],
    // ic_lot_counts: the count popover reads ONE product's batches at ONE branch when it opens (lib/inventoryCheckLots.ts); never a page of them.
    ['inventory-checks/lots one product at a branch', `/api/inventory-checks/lots?productId=1000&branchId=1`, { switches: ['ic_lot_counts'] }],
    ['inventory-checks/lots what a Set of one total would write', `/api/inventory-checks/lots?productId=1000&branchId=1&total=1`, { switches: ['ic_lot_counts'] }],
    // INV-A S7: the shared ranked scope (switch catalog_ranked_scope, with ic_wired for the Inventory list). The harness runs every GET with the Cache API answering nothing, so these are the FIRST-read
    // cost of a scope (the ranking plus the page's rows); a stored ranking is measured by scripts/test-ranked-scope-reads-native.cjs, which reads a deep page from a stored ranking.
    ['products/search ranked Products default', `/api/products/search?${P}&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots`, { switches: ['catalog_ranked_scope'] }],
    ['inventory-checks/list wired ranked default', `/api/inventory-checks/list?branchId=1&page=1&pageSize=50`, { switches: ['ic_wired', 'catalog_ranked_scope'], needsWaiting: true }],
    ['inventory-checks/list wired ranked not checked', `/api/inventory-checks/list?branchId=1&checkState=not_checked&page=1&pageSize=50`, { switches: ['ic_wired', 'catalog_ranked_scope'], needsWaiting: true }],
    // INV-A S8: the seek-page statement with its child-row lookups as index seeks (switch products_parent_seek). Same rows as the Products default shape; the ANALYZE pass is where the old spelling scans.
    ['products/search parent seek Products default', `/api/products/search?${P}&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots`, { switches: ['products_parent_seek'] }],
    ['inventory-checks/products ic_simple not checked', `/api/inventory-checks/products?branchId=1&checkState=not_checked&page=1&pageSize=20`, { switches: ['ic_simple'] }],
    ['inventory-checks/products ic_simple in session', `/api/inventory-checks/products?sessionId={{checkId}}&page=1&pageSize=20`, { switches: ['ic_simple'] }],
    // INV-B S1 (Inventory replan rev. 2): the BEFORE-numbers the later slices are judged against. Opening the Inventory Check sends this request with no branchId;
    // when the answer lists one branch the page asks again with branchId (the other shapes above), so a first open costs both. Products pages 2 and 3 are the
    // default list's page steps (each re-ranks the whole scope today). The branch-1 low-stock list is the existing shape products-search-products-branch-1-low-stock.
    ['inventory-checks/products first open without a branch (OFF path)', `/api/inventory-checks/products?sortBy=name&sortDirection=asc&page=1&pageSize=20`],
    ['inventory-checks/products first open without a branch (ic_simple ON)', `/api/inventory-checks/products?sortBy=name&sortDirection=asc&page=1&pageSize=20`, { switches: ['ic_simple'] }],
    ['products/search Products page 2 (default sort, 50)', `/api/products/search?page=2&pageSize=50&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots`],
    ['products/search Products page 3 (default sort, 50)', `/api/products/search?page=3&pageSize=50&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots`],
    // INV-B S8: the Stock Changes list, all time (33.5K movements in the seed), page 1 and page 400 of 25 (the list's own page size), with ledger_keyset OFF (offset paging, a COUNT and a summary on
    // every page) and ON (page 1 the same plus the cursor; page 400 by the cursor of the row before it, no COUNT, no summary, no OFFSET).
    ['products/stock-ledger all time page 1 (ledger_keyset OFF)', `/api/products/stock-ledger?page=1&pageSize=25`],
    ['products/stock-ledger all time page 1 (ledger_keyset ON)', `/api/products/stock-ledger?page=1&pageSize=25`, { switches: ['ledger_keyset'] }],
    ['products/stock-ledger all time deep page 400 (ledger_keyset OFF)', `/api/products/stock-ledger?page=400&pageSize=25`],
    ['products/stock-ledger all time middle page 670 (ledger_keyset OFF)', `/api/products/stock-ledger?page=670&pageSize=25`],
    ['products/stock-ledger all time deepest page 1341 (ledger_keyset OFF)', `/api/products/stock-ledger?page=1341&pageSize=25`],
    ['products/stock-ledger all time deep page 400 (ledger_keyset ON)', `/api/products/stock-ledger?page=400&pageSize=25&cursor={{ledgerCursor}}`, { switches: ['ledger_keyset'] }],
    // The In view chip: the count comes out of the summary instead of a second scan.
    ['products/stock-ledger all time In view page 1 (ledger_keyset ON)', `/api/products/stock-ledger?page=1&pageSize=25&view=in`, { switches: ['ledger_keyset'] }],
    // F29 b3e: the VALID deep pages of the filtered list by page number (seed: 33,514 movements, all in branch 1, 8,3xx of them In): the last In page (336), the middle one (168), the last Out page (1006),
    // the last page of the branch alone (1341) and of the branch with In (336). The In / Out predicate and the branch clause are read from the movements alone.
    ['products/stock-ledger all time In view last page 336 (ledger_keyset OFF)', `/api/products/stock-ledger?page=336&pageSize=25&view=in`],
    ['products/stock-ledger all time In view mid page 168 (ledger_keyset OFF)', `/api/products/stock-ledger?page=168&pageSize=25&view=in`],
    ['products/stock-ledger all time Out view last page 1006 (ledger_keyset OFF)', `/api/products/stock-ledger?page=1006&pageSize=25&view=out`],
    ['products/stock-ledger all time branch 1 last page 1341 (ledger_keyset OFF)', `/api/products/stock-ledger?page=1341&pageSize=25&branchId=1`],
    ['products/stock-ledger all time branch 1 In view last page 336 (ledger_keyset OFF)', `/api/products/stock-ledger?page=336&pageSize=25&branchId=1&view=in`],
    ...ledgerFilterEntries(),
    // Slice C S1: the till's typed search as the POS sends it (30 a page, rankIds best first). OFF is the statement every read runs today; ON (products_typed_order_js) orders the families in the Worker.
    // Page 16 of 1,500 ids is the deepest page the till reaches. The five shapes are the numbers the typed-order flip is judged on.
    ['products/search rankIds 300 ids POS page 1 (typed order OFF)', `/api/products/search?page=1&pageSize=30&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots&${rankedQuery(300)}`],
    ['products/search rankIds 1500 ids POS page 1 (typed order OFF)', `/api/products/search?page=1&pageSize=30&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots&${rankedQuery(1500)}`],
    ['products/search rankIds 1500 ids POS page 16 (typed order OFF)', `/api/products/search?page=16&pageSize=30&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots&${rankedQuery(1500)}`],
    ['products/search rankIds 300 ids POS page 1 (products_typed_order_js ON)', `/api/products/search?page=1&pageSize=30&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots&${rankedQuery(300)}`, { switches: ['products_typed_order_js'] }],
    ['products/search rankIds 1500 ids POS page 16 (products_typed_order_js ON)', `/api/products/search?page=16&pageSize=30&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots&${rankedQuery(1500)}`, { switches: ['products_typed_order_js'] }],
    // S0: the short lists a cashier's first keystrokes send (the lean order now serves every length, not only 300 ids and more).
    ['products/search rankIds 30 ids POS page 1 (typed order OFF)', `/api/products/search?page=1&pageSize=30&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots&${rankedQuery(30)}`],
    ['products/search rankIds 100 ids POS page 1 (typed order OFF)', `/api/products/search?page=1&pageSize=30&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots&${rankedQuery(100)}`],
    ['products/search rankIds 30 ids POS page 1 (products_typed_order_js ON)', `/api/products/search?page=1&pageSize=30&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots&${rankedQuery(30)}`, { switches: ['products_typed_order_js'] }],
    ['products/search rankIds 100 ids POS page 1 (products_typed_order_js ON)', `/api/products/search?page=1&pageSize=30&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots&${rankedQuery(100)}`, { switches: ['products_typed_order_js'] }],
    // Slice C S3: a cold dashboard open whose stock overview is COMPUTED in the request (dash_overview_5m taken out of the pass: no cached overview to hit), so the statement that reads the stock is in the fingerprint.
    ['dashboard/startup today (stock overview computed, dash_overview_5m off)', `/api/dashboard/startup?${R(T, T)}&granularity=day`, { without: ['dash_overview_5m'] }],
    // F29 i1b: the Inventory list and bootstrap with inventory_seek ON (the seek page and one materialized facet scan). The OFF shapes are inventory/products/search default, text and inventory/bootstrap above.
    ['inventory/products/search default (inventory_seek ON)', `/api/inventory/products/search?${P}&sort=name_asc&include=branch_stock`, { switches: ['inventory_seek'] }],
    ['inventory/products/search text (inventory_seek ON)', `/api/inventory/products/search?${P}&query=balm`, { switches: ['inventory_seek'] }],
    ['inventory/bootstrap (inventory_seek ON)', '/api/inventory/bootstrap', { switches: ['inventory_seek'] }],
    // F29 m1w: the same three requests with the optional sales columns asked for (salesFigures=1): the page's ledger read comes back.
    ['inventory/products/search default (sales figures on)', `/api/inventory/products/search?${P}&sort=name_asc&include=branch_stock&salesFigures=1`],
    ['inventory/products/search text (sales figures on)', `/api/inventory/products/search?${P}&query=balm&salesFigures=1`],
    ['inventory/bootstrap (sales figures on)', '/api/inventory/bootstrap?salesFigures=1'],
    ['inventory/products/search default (inventory_seek ON, sales figures on)', `/api/inventory/products/search?${P}&sort=name_asc&include=branch_stock&salesFigures=1`, { switches: ['inventory_seek'] }],
    ['inventory/products/search text (inventory_seek ON, sales figures on)', `/api/inventory/products/search?${P}&query=balm&salesFigures=1`, { switches: ['inventory_seek'] }],
    ['inventory/bootstrap (inventory_seek ON, sales figures on)', '/api/inventory/bootstrap?salesFigures=1', { switches: ['inventory_seek'] }],
    ['branches/:id/stock (inventory_seek ON)', '/api/branches/1/stock?page=1&pageSize=50', { switches: ['inventory_seek'] }],
    // Products as a person who may see only pictures (runner.cjs picturesOnly): nothing typed, and a typed word.
    ['products/search pictures only, nothing typed', `/api/products/search?${P}&sort=name_asc&surface=products`, { role: 'pictures-only' }],
    ['products/search pictures only, typed cream', `/api/products/search?${P}&sort=name_asc&surface=products&query=cream`, { role: 'pictures-only' }],
    ['products/search pictures only, nothing typed (list_walk ON)', `/api/products/search?${P}&sort=name_asc&surface=products`, { role: 'pictures-only', switches: ['list_walk'] }],
    // The lists that take their order from an index (list_walk) or from the Worker (text_order_js), measured the way they run once the switch is on.
    ['products/search Products default (list_walk ON)', `/api/products/search?${P}&searchMode=smart&sort=created_desc&include=branch_stock,images,batches,tagged_lots`, { switches: ['list_walk', 'catalog_ranked_scope'] }],
    ['products/search POS page (list_walk ON)', '/api/products/search?page=1&pageSize=48&sort=name_asc&include=branch_stock,images,family&metadata=0&surface=pos&branchId=1', { switches: ['list_walk', 'catalog_ranked_scope'] }],
    ['dashboard/stock-alerts (list_walk ON)', '/api/dashboard/stock-alerts?state=low&page=1&pageSize=10', { switches: ['list_walk'] }],
    ['products/search POS text (text_order_js ON)', '/api/products/search?page=1&pageSize=48&query=cream&sort=name_asc&include=branch_stock,images,family&metadata=0&surface=pos&branchId=1', { switches: ['text_order_js'] }],
    ['reports/overview all-time', '/api/reports/overview'],
  ]
}

// Windows of a month or more, and unbounded ones, are the long-range shapes the governor sheds first.
const LONG_RANGE = /(?:^|[ /])(30d|365d|all-time)$/i

function getShapes(ctx) {
  const seen = new Set()
  return getEntries(ctx).map(([label, url, opt = {}]) => {
    let id = slug(label)
    if (seen.has(id)) id += '-' + [...seen].filter((x) => x.startsWith(id)).length
    seen.add(id)
    return { id, kind: 'get', method: 'GET', label, url, anon: Boolean(opt.anon), longRange: LONG_RANGE.test(label), ...(opt.switches ? { switches: opt.switches } : {}), ...(opt.without ? { without: opt.without } : {}), ...(opt.salesDays ? { salesDays: true } : {}), ...(opt.dirtyDays ? { dirtyDays: opt.dirtyDays } : {}), ...(opt.needsWaiting ? { needsWaiting: true } : {}), ...(opt.role ? { role: opt.role } : {}) }
  })
}

// Which worlds a pass needs (the plain one, and the one with stored sales days when a wanted shape asks): ids and flags never depend on a date.
const NO_DATES = new Proxy({}, { get: () => new Date(0).toISOString().slice(0, 10) })
const worldGroups = (wanted) => [false, true].filter((salesDays) => getShapes(NO_DATES).some((s) => wanted(s) && Boolean(s.salesDays) === salesDays))

module.exports = { getShapes, slug, worldGroups }
