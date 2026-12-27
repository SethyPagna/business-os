import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'

// P6-7: owner screenshots showed a misaligned "red line" under every card row
// on the admin Dashboard -- a short card's bottom border stopped short of a
// tall sibling's (Sales vs Analytics, and the two other card rows). Root
// cause was `items-start` on the grid rows, which lets each card size to its
// own content instead of stretching to match the row. Pin the fix (grid rows
// use CSS grid's default stretch, not items-start) and the reused "View
// more" float pattern that lets an over-height card's full list still be
// seen comfortably (owner: "do like sale ... click on view to open a float
// to show even more").
const dashboard = readFileSync(new URL('../src/components/dashboard/Dashboard.tsx', import.meta.url), 'utf8')

// The three card grid rows (Analytics+Sales; Best Hour/Top Products/Top
// Customers; Expiry/Low Stock/Out of Stock/Branch/Imports/Payment) all
// stretch their cards to one shared row height instead of leaving each card
// at its own intrinsic height.
const gridRows = [...dashboard.matchAll(/<div className="grid grid-cols-1[^"]*">/g)].map((m) => m[0])
assert.ok(gridRows.length >= 3, 'the dashboard renders its three card grid rows')
for (const row of gridRows) {
  assert.doesNotMatch(row, /items-start/, `card grid row does not opt out of stretch: ${row}`)
}

// The Analytics card (lg:col-span-2) is a flex column so it can share the
// row's stretched height with its RecentSalesCard sibling instead of being
// treated as plain block content.
assert.match(
  dashboard,
  /<div className="lg:col-span-2 card flex flex-col p-3 sm:p-3\.5">/,
  'the Analytics card is a flex column that can stretch to match its row',
)

// One shared modal shell is reused by every card's "View more" float instead
// of each pasting its own header/close/backdrop markup (no second modal
// system).
assert.match(dashboard, /function DashboardListModal\(/, 'a single reusable list-float component exists')
const dashboardListModalUses = [...dashboard.matchAll(/<DashboardListModal\b/g)].length
assert.ok(dashboardListModalUses >= 6, `DashboardListModal is reused by multiple cards (found ${dashboardListModalUses})`)

// One shared "View more" footer helper, gated the same way the pre-existing
// Sales card already was (more than 5 entries), pinned to the stretched
// card's bottom edge.
assert.match(dashboard, /function DashboardViewMoreFooter\(/, 'a single reusable View-more footer component exists')
assert.match(dashboard, /className="relative z-10 mt-auto border-t/, 'the View-more footer pins to the bottom of a stretched card')

const viewMoreCards = [
  { name: 'Sales', pattern: /<DashboardViewMoreFooter show=\{sales\.length > 5\}/ },
  { name: 'Top Products', pattern: /<DashboardViewMoreFooter show=\{topList\.length > 5\}/ },
  { name: 'Top Customers', pattern: /<DashboardViewMoreFooter show=\{customers\.length > 5\}/ },
  { name: 'Branch Performance', pattern: /<DashboardViewMoreFooter show=\{all\.length > 5\}/ },
  { name: 'Expiry Alerts', pattern: /<DashboardViewMoreFooter show=\{items\.length > 5\}/ },
  { name: 'Best Hour', pattern: /<DashboardViewMoreFooter show=\{busyHours\.length > 5\}/ },
  { name: 'Recent Imports', pattern: /<DashboardViewMoreFooter show=\{recentImportFiles\.length > 5\}/ },
]
for (const { name, pattern } of viewMoreCards) {
  assert.match(dashboard, pattern, `${name} card gets a View-more float once it exceeds the compact row threshold`)
}

// P6-8: the mobile Sales card's last metadata row (Shop/branch, status,
// payment method, item count) scrolls horizontally on small screens using
// the exact same utility classes as the sibling metadata rows above it, so
// it is reachable instead of clipped.
const salesListSurface = readFileSync(new URL('../src/components/sales/SalesListSurface.tsx', import.meta.url), 'utf8')
const scrollUtilityClasses = 'flex min-w-0 flex-nowrap items-center gap-1.5 overflow-x-auto overscroll-x-contain whitespace-nowrap [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
assert.match(
  salesListSurface,
  /data-sales-card-primary-meta="" className="mb-1 flex min-w-0 flex-nowrap items-center gap-x-1\.5 overflow-x-auto overscroll-x-contain whitespace-nowrap[\s\S]{0,80}\[&::-webkit-scrollbar\]:hidden"/,
  'the first mobile sale card meta row scrolls horizontally',
)
assert.match(
  salesListSurface,
  new RegExp(`data-sales-card-status-meta="" className="mt-1 ${scrollUtilityClasses.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`),
  'the last mobile sale card row (Shop/status/payment/item count) uses the identical scroll utility classes as the sibling meta rows',
)

// P6-8 follow-up: the row scrolling is necessary but not sufficient -- a
// child that can still shrink and truncate (the payment badge previously
// had min-w-0/max-w-[9rem]/truncate) clips to "..." instead of ever letting
// the row overflow. Every child of the status-meta row must be shrink-0 and
// none may carry truncate/max-w-, so the row -- not any one child -- is what
// scrolls.
const statusMetaRowMatch = salesListSurface.match(
  /<div data-sales-card-status-meta="" className="[^"]*">([\s\S]*?)<span className="shrink-0 rounded bg-slate-100[^<]*<\/span>\s*<\/div>/,
)
assert.ok(statusMetaRowMatch, 'the status-meta row body is present and closes before the card wrapper div')
const statusMetaRowBody = statusMetaRowMatch![0]
assert.doesNotMatch(statusMetaRowBody, /\btruncate\b/, 'no child of the status-meta row truncates its text')
assert.doesNotMatch(statusMetaRowBody, /max-w-\[/, 'no child of the status-meta row caps its width and shrinks')
assert.match(statusMetaRowBody, /EntityLink[^>]*className="shrink-0 whitespace-nowrap"/, 'the payment-method link is shrink-0 and does not wrap')
assert.match(statusMetaRowBody, /badge-blue shrink-0 whitespace-nowrap text-xs/, 'the payment-method badge (and its N\\/A fallback) is shrink-0 and does not wrap')
assert.match(statusMetaRowBody, /<span className="shrink-0"><StatusBadge/, 'StatusBadge is wrapped in a shrink-0 span since the component itself has no className passthrough')

// An expiry that cannot be read says so in both lists: no wrong red or yellow date, and never an empty badge.
const badgeSource = dashboard.replace(/\r\n/g, '\n').match(/function ExpiryBadge\([\s\S]*?\n\}\n/)![0]
const ExpiryBadge = new Function('React', `${ts.transpileModule(badgeSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText}\nreturn ExpiryBadge`)({ createElement })
const km = JSON.parse(readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')), en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8'))
const badge = (item: Record<string, unknown>, pack: Record<string, string>) => renderToStaticMarkup(createElement(ExpiryBadge, { item, translateOr: (key: string) => pack[key] ?? key }))
assert.equal(badge({ expiry_date: '31/12/2026', days_until_expiry: null }, en), '<span class="shrink-0 badge-yellow">Check this date</span>')
assert.equal(badge({ expiry_date: 'soon', days_until_expiry: null }, km), `<span class="shrink-0 badge-yellow">${km.check_this_date}</span>`)
assert.equal(badge({ expiry_date: '2026-12-20', days_until_expiry: -8 }, en), '<span class="shrink-0 badge-red">2026-12-20</span>')
assert.equal(badge({ expiry_date: '2027-01-05', days_until_expiry: 8 }, en), '<span class="shrink-0 badge-yellow">2027-01-05</span>')
assert.equal(dashboard.match(/<ExpiryBadge item=\{item\}/g)?.length, 2, 'the card and its full list')

console.log('PASS dashboard card row alignment, view-more floats, and sales last-row scroll (P6-7/P6-8)')
