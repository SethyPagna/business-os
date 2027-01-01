'use strict'
// Product edits, bulk edits, bulk prices, approvals and their late Undo and Redo, between other people's changes: the page's own helpers against the real routes
// (harness/exact-edits.mjs). Synthetic data, no network, nothing outside this process.
//   node scripts/test-exact-product-edits-pure.cjs                                      the short run
//   node scripts/test-exact-product-edits-pure.cjs --from=1000 --walks=200 --length=40 --seconds=300
const assert = require('node:assert/strict')

const given = Object.fromEntries(process.argv.slice(2).map((arg) => /^--([a-z]+)=(\d+)$/.exec(arg)).filter(Boolean).map((match) => [match[1], Number(match[2])]))
const byHand = Object.keys(given).length > 0
const FROM = given.from ?? 1, WALKS = given.walks ?? 10, LENGTH = given.length ?? 22, SECONDS = given.seconds ?? 25

async function main() {
  const { createEditShop, editWalk } = await import('./harness/exact-edits.mjs')
  const shop = await createEditShop(), tally = new Map(), broken = [], started = Date.now()
  let walks = 0
  for (; walks < WALKS && Date.now() - started < SECONDS * 1000; walks += 1) {
    const failure = await editWalk(shop, FROM + walks, LENGTH, { tally })
    if (!failure) continue
    broken.push({ seed: FROM + walks, rule: failure.rule })
    console.log(`seed ${FROM + walks}: ${failure.message}\n   ${failure.log.join('\n   ')}`)
  }
  console.log(`${walks} walks of ${LENGTH} steps from seed ${FROM} in ${Math.round((Date.now() - started) / 1000)} s: ${[...tally].sort().map(([kind, n]) => `${kind} ${n}`).join(', ')}`)
  assert.deepEqual(broken, [], 'every walk keeps every rule')
  console.log(`PASS ${walks} random walks: every product holds what the people chose last, and nobody's change is written over without a word`)

  if (!byHand) {
    // The rules must be able to fail: an Undo that asks nobody, and one that keeps a value without saying so.
    for (const [plant, rule] of [['whole row', 'a product holds what the people chose'], ['says nothing', 'the person is told what stayed']]) {
      const found = []
      for (let seed = 1; seed <= 40 && !found.includes(rule); seed += 1) { const failure = await editWalk(shop, seed, LENGTH, { plant }); if (failure) found.push(failure.rule) }
      assert.ok(found.includes(rule), `planted "${plant}" must be found by "${rule}", found ${JSON.stringify(found)}`)
    }
    console.log('PASS 2 planted faults, each found by its own rule')
  }
  shop.world.dispose()
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
