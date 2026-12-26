// One report list (owner, 24 Dec): the list is the full set of reports with the same names and order as their titles,
// for every account, in both languages; there is no second picker; a report loads only when it is opened.
// Run: node tests/reportListNames.test.ts
import assert from 'node:assert/strict'
import { visibleReportViews, REPORT_STORAGE_KEYS } from '../src/components/sales/reports/reportModel.ts'
import { ACCOUNTS, closeButtons, listItems, nameOf, openReports, packs, reportTitle } from './reportsMountedKit.ts'
import { propsOf } from './mountedComponentHarness.ts'

const expected = (account: typeof ACCOUNTS[number], language: string): string[] =>
  visibleReportViews(account.perms, { branchComparison: account.branches > 1 }).map((view) => packs[language][view.labelKey] || view.fallback)

for (const account of ACCOUNTS) {
  for (const language of ['en', 'km']) {
    const { harness, surface, calls } = await openReports(account, 900, { language })
    try {
      const label = `${account.name} (${language})`
      assert.deepEqual(listItems(surface).map(nameOf), expected(account, language), `${label}: the list is every report this account may see, in the model's order`)
      assert.deepEqual([...new Set(calls)].sort(), ['branches', 'overview'], `${label}: the first paint reads the branches and the Overview only`)
      assert.equal(surface.findAll((node) => String(propsOf(node).className ?? '').includes('reports-view-picker')).length, 0, `${label}: no second report picker`)
      for (const name of expected(account, language)) {
        await surface.click(listItems(surface).find((node) => nameOf(node) === name)!)
        assert.equal(reportTitle(surface), name, `${label}: the title equals the name in the list`)
        for (const close of closeButtons(surface)) await surface.click(close)
      }
    } finally {
      await harness.close()
    }
  }
}

// An old stored address still opens the right report.
{
  const { harness, surface, calls } = await openReports(ACCOUNTS[0], 900, { localStorage: { [REPORT_STORAGE_KEYS.view]: JSON.stringify('expenses') } })
  try {
    assert.equal(reportTitle(surface), packs.en.fees, 'the stored report opens')
    assert.equal(calls.includes('overview'), false, 'and no read is added: the Overview behind it loads only when it is shown')
  } finally {
    await harness.close()
  }
}

console.log('PASS one report list: names equal titles, both languages, every account, loaded on opening')
