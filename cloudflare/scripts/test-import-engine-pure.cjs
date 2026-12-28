// Standalone unit tests for the pure, database-free pieces of
// src/lib/importEngine.ts:
//   - productImportRowSignature (same-batch duplicate merge fix)
//   - makeStopwatch (per-phase import timing instrumentation)
//
// There's no D1/wrangler test harness in this project yet (see
// PORTING_STATUS.md), so rather than skip verification, this transpiles the
// REAL source file with the `typescript` package already in node_modules
// (no bundler/esbuild/rollup needed -- those aren't Linux-compatible in this
// sandbox) and calls the actual exported functions, not a re-implementation.
//
// Run: node scripts/test-import-engine-pure.cjs

const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const assert = require('assert')

const sourcePath = path.join(__dirname, '..', 'src', 'lib', 'importEngine.ts')
const source = fs.readFileSync(sourcePath, 'utf8')

const { outputText } = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
  },
  fileName: 'importEngine.ts',
})

// importImageMatch.ts is pure (no D1/Env dependency -- see
// test-import-image-match.cjs's own note), and resolveRowImagePath below
// genuinely calls its normalizeImageMatchKey at runtime (importEngine.ts
// no longer keeps its own separate copy -- consolidated to the one
// shared implementation), so it must be the REAL transpiled module, not
// an empty stub, or resolveRowImagePath would silently call `undefined`.
const imageMatchSourcePath = path.join(__dirname, '..', 'src', 'lib', 'importImageMatch.ts')
const imageMatchSource = fs.readFileSync(imageMatchSourcePath, 'utf8')
const { outputText: imageMatchOutputText } = ts.transpileModule(imageMatchSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'importImageMatch.ts',
})
const imageMatchModuleObj = { exports: {} }
const imageMatchWrapper = new Function('exports', 'require', 'module', '__filename', '__dirname', imageMatchOutputText)
imageMatchWrapper(imageMatchModuleObj.exports, require, imageMatchModuleObj, imageMatchSourcePath, path.dirname(imageMatchSourcePath))

// contactOptions.ts is also pure (no D1/Env dependency, per its own file
// comment) and classifyContacts (tested below) genuinely calls its
// buildImportedContactState at runtime -- same reasoning as
// importImageMatch.ts above, real transpiled module, not an empty stub.
const contactOptionsSourcePath = path.join(__dirname, '..', 'src', 'lib', 'contactOptions.ts')
const contactOptionsSource = fs.readFileSync(contactOptionsSourcePath, 'utf8')
const { outputText: contactOptionsOutputText } = ts.transpileModule(contactOptionsSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'contactOptions.ts',
})
const contactOptionsModuleObj = { exports: {} }
const contactOptionsWrapper = new Function('exports', 'require', 'module', '__filename', '__dirname', contactOptionsOutputText)
contactOptionsWrapper(contactOptionsModuleObj.exports, require, contactOptionsModuleObj, contactOptionsSourcePath, path.dirname(contactOptionsSourcePath))

// Phone identity and contact-option phone formatting are real import
// dependencies of classifyContacts. Load both real helpers so import tests
// exercise the same +855 fold and structured-option parsing as the route.
const phoneSourcePath = path.join(__dirname, '..', 'src', 'lib', 'phone.ts')
const { outputText: phoneOutputText } = ts.transpileModule(fs.readFileSync(phoneSourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'phone.ts',
})
const phoneModuleObj = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', phoneOutputText)(
  phoneModuleObj.exports, require, phoneModuleObj, phoneSourcePath, path.dirname(phoneSourcePath),
)
// contactDuplicates.ts's own sqlBinding.ts dependency is loaded further
// below (used there for productBatches.ts) -- reused here for the same
// module identity rather than transpiling a second copy.
const earlySqlBindingSourcePath = path.join(__dirname, '..', 'src', 'lib', 'sqlBinding.ts')
const { outputText: earlySqlBindingOutputText } = ts.transpileModule(fs.readFileSync(earlySqlBindingSourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'sqlBinding.ts',
})
const earlySqlBindingModuleObj = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', earlySqlBindingOutputText)(
  earlySqlBindingModuleObj.exports, require, earlySqlBindingModuleObj, earlySqlBindingSourcePath, path.dirname(earlySqlBindingSourcePath),
)
const contactDuplicatesSourcePath = path.join(__dirname, '..', 'src', 'lib', 'contactDuplicates.ts')
const { outputText: contactDuplicatesOutputText } = ts.transpileModule(fs.readFileSync(contactDuplicatesSourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'contactDuplicates.ts',
})
const contactDuplicatesModuleObj = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', contactDuplicatesOutputText)(
  contactDuplicatesModuleObj.exports,
  (request) => request === './contactOptions' ? contactOptionsModuleObj.exports : request === './phone' ? phoneModuleObj.exports : request === './sqlBinding' ? earlySqlBindingModuleObj.exports : require(request),
  contactDuplicatesModuleObj,
  contactDuplicatesSourcePath,
  path.dirname(contactDuplicatesSourcePath),
)

// salesStatus.ts is pure (no D1/Env dependency, per its own file comment)
// and classifySales (tested below) genuinely calls normalizeSaleStatus and
// reads RETURN_STATUSES/VALID_SALE_STATUSES at runtime -- same reasoning as
// lib/membershipNumber.ts is the ONE membership-number minter (LC-#####,
// gap-filling) -- classifyContacts calls createMembershipNumberAllocator for
// every blank customer row, so it must be the real transpiled module.
const membershipNumberSourcePath = path.join(__dirname, '..', 'src', 'lib', 'membershipNumber.ts')
const { outputText: membershipNumberOutputText } = ts.transpileModule(fs.readFileSync(membershipNumberSourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  fileName: membershipNumberSourcePath,
})
const membershipNumberModuleObj = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', membershipNumberOutputText)(
  membershipNumberModuleObj.exports, require, membershipNumberModuleObj, membershipNumberSourcePath, path.dirname(membershipNumberSourcePath),
)
// contactOptions.ts above, real transpiled module.
const salesStatusSourcePath = path.join(__dirname, '..', 'src', 'lib', 'salesStatus.ts')
const salesStatusSource = fs.readFileSync(salesStatusSourcePath, 'utf8')
const { outputText: salesStatusOutputText } = ts.transpileModule(salesStatusSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'salesStatus.ts',
})
const salesStatusModuleObj = { exports: {} }
const salesStatusWrapper = new Function('exports', 'require', 'module', '__filename', '__dirname', salesStatusOutputText)
salesStatusWrapper(salesStatusModuleObj.exports, require, salesStatusModuleObj, salesStatusSourcePath, path.dirname(salesStatusSourcePath))

// Sales imports share the live-sale branch-role authority. Load the real
// pure helpers so the classifier tests exercise the canonical Shop rule.
const branchRolesSourcePath = path.join(__dirname, '..', 'src', 'lib', 'branchRoles.ts')
const { outputText: branchRolesOutputText } = ts.transpileModule(fs.readFileSync(branchRolesSourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'branchRoles.ts',
})
const branchRolesModuleObj = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', branchRolesOutputText)(
  branchRolesModuleObj.exports, require, branchRolesModuleObj, branchRolesSourcePath, path.dirname(branchRolesSourcePath),
)
// CUTOVER-LR: the import authority (and the redirect gate) answer a retired branch through the branch-effect
// kernel -- the real module, so the classifier tests see the real pending/confirmed redirect.
const branchEffectSourcePath = path.join(__dirname, '..', 'src', 'lib', 'branchEffect.ts')
const branchEffectModuleObj = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', ts.transpileModule(fs.readFileSync(branchEffectSourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'branchEffect.ts',
}).outputText)(
  branchEffectModuleObj.exports,
  (request) => request === './branchRoles' ? branchRolesModuleObj.exports : request === './sqlBinding' ? earlySqlBindingModuleObj.exports : require(request),
  branchEffectModuleObj, branchEffectSourcePath, path.dirname(branchEffectSourcePath),
)
const importBranchAuthoritySourcePath = path.join(__dirname, '..', 'src', 'lib', 'importBranchAuthority.ts')
const { outputText: importBranchAuthorityOutputText } = ts.transpileModule(fs.readFileSync(importBranchAuthoritySourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'importBranchAuthority.ts',
})
const importBranchAuthorityModuleObj = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', importBranchAuthorityOutputText)(
  importBranchAuthorityModuleObj.exports,
  (request) => request === './branchRoles' ? branchRolesModuleObj.exports : request === './branchEffect' ? branchEffectModuleObj.exports : require(request),
  importBranchAuthorityModuleObj,
  importBranchAuthoritySourcePath,
  path.dirname(importBranchAuthoritySourcePath),
)
const branchRoleGuardsSourcePath = path.join(__dirname, '..', 'src', 'lib', 'branchRoleGuards.ts')
const { outputText: branchRoleGuardsOutputText } = ts.transpileModule(fs.readFileSync(branchRoleGuardsSourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'branchRoleGuards.ts',
})
const branchRoleGuardsModuleObj = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', branchRoleGuardsOutputText)(
  branchRoleGuardsModuleObj.exports,
  (request) => request === './branchRoles' ? branchRolesModuleObj.exports : require(request),
  branchRoleGuardsModuleObj,
  branchRoleGuardsSourcePath,
  path.dirname(branchRoleGuardsSourcePath),
)

// batchCode.ts is pure (no D1/Env dependency) -- productBatches.ts's
// receiveBatchStock now derives lot_code/batch_key through it (dateToBatchCode/
// normalizeToIsoDate), so it needs to be the real transpiled module wherever
// productBatches.ts itself gets loaded below, not an empty stub.
// lib/productDetailRule.ts owns THE product identity rule (details =
// barcode + cost; selling/special resolved by taking the highest). It is
// pure -- no D1/Env -- and importEngine.ts delegates every identity decision
// to it, so it must be the real transpiled module here, not a stub, or every
// create-vs-merge assertion below would be testing nothing.
// productDescriptionSections.ts owns the import description whitelist (only
// five section labels come through; anything else is dropped). Pure -- no
// D1/Env -- so load the real module: stubbing it would make every imported
// description come back undefined.
const productDescriptionSectionsSourcePath = path.join(__dirname, '..', 'src', 'lib', 'productDescriptionSections.ts')
const { outputText: productDescriptionSectionsOutputText } = ts.transpileModule(fs.readFileSync(productDescriptionSectionsSourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'productDescriptionSections.ts',
})
const productDescriptionSectionsModuleObj = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', productDescriptionSectionsOutputText)(
  productDescriptionSectionsModuleObj.exports, require, productDescriptionSectionsModuleObj,
  productDescriptionSectionsSourcePath, path.dirname(productDescriptionSectionsSourcePath),
)

const moneyPrecisionSourcePath = path.join(__dirname, '..', 'src', 'lib', 'moneyPrecision.ts')
const { outputText: moneyPrecisionOutputText } = ts.transpileModule(fs.readFileSync(moneyPrecisionSourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'moneyPrecision.ts',
})
const moneyPrecisionModule = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', moneyPrecisionOutputText)(
  moneyPrecisionModule.exports, require, moneyPrecisionModule, moneyPrecisionSourcePath, path.dirname(moneyPrecisionSourcePath),
)

const productDetailRuleSourcePath = path.join(__dirname, '..', 'src', 'lib', 'productDetailRule.ts')
const { outputText: productDetailRuleOutputText } = ts.transpileModule(fs.readFileSync(productDetailRuleSourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'productDetailRule.ts',
})
const productDetailRuleModuleObj = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', productDetailRuleOutputText)(
  productDetailRuleModuleObj.exports,
  (request) => request === './moneyPrecision' ? moneyPrecisionModule.exports : require(request),
  productDetailRuleModuleObj,
  productDetailRuleSourcePath,
  path.dirname(productDetailRuleSourcePath),
)
const { resolveMergedPricing } = productDetailRuleModuleObj.exports

const batchCodeSourcePath = path.join(__dirname, '..', 'src', 'lib', 'batchCode.ts')
const batchCodeSource = fs.readFileSync(batchCodeSourcePath, 'utf8')
const { outputText: batchCodeOutputText } = ts.transpileModule(batchCodeSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'batchCode.ts',
})
const batchCodeModuleObj = { exports: {} }
const batchCodeWrapper = new Function('exports', 'require', 'module', '__filename', '__dirname', batchCodeOutputText)
batchCodeWrapper(batchCodeModuleObj.exports, require, batchCodeModuleObj, batchCodeSourcePath, path.dirname(batchCodeSourcePath))

// The REAL productBatches module, so importEngine.ts's lot planners
// (planReceiveBatchStock, planReconcileBranchSnapshot, resolveReceiptLotTarget) run as shipped.
const productBatchesSourcePath = path.join(__dirname, '..', 'src', 'lib', 'productBatches.ts')
const productBatchesSource = fs.readFileSync(productBatchesSourcePath, 'utf8')
const { outputText: productBatchesOutputText } = ts.transpileModule(productBatchesSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'productBatches.ts',
})
const productBatchesModuleObj = { exports: {} }
const productBatchesWrapper = new Function('exports', 'require', 'module', '__filename', '__dirname', productBatchesOutputText)
const sqlBindingSourcePath = path.join(__dirname, '..', 'src', 'lib', 'sqlBinding.ts')
const sqlBindingSource = fs.readFileSync(sqlBindingSourcePath, 'utf8')
const { outputText: sqlBindingOutputText } = ts.transpileModule(sqlBindingSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'sqlBinding.ts',
})
const sqlBindingModuleObj = { exports: {} }
const sqlBindingWrapper = new Function('exports', 'require', 'module', '__filename', '__dirname', sqlBindingOutputText)
sqlBindingWrapper(sqlBindingModuleObj.exports, require, sqlBindingModuleObj, sqlBindingSourcePath, path.dirname(sqlBindingSourcePath))

// The apply-time authorization guard shares the same permission, media-path,
// and exact-first product-image identity helpers used by the HTTP routes.
// Load those pure siblings for real so this legacy importEngine loader keeps
// validating the shipping dependency graph instead of weakening it with
// empty stubs. productImagePermission's D1 import is type-only; its runtime
// dependencies are the real media and sqlBinding modules below.
function loadPureSibling(name, requireShim = require) {
  const siblingPath = path.join(__dirname, '..', 'src', 'lib', `${name}.ts`)
  const siblingOutput = ts.transpileModule(fs.readFileSync(siblingPath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: siblingPath,
  }).outputText
  const siblingModule = { exports: {} }
  new Function('exports', 'require', 'module', '__filename', '__dirname', siblingOutput)(
    siblingModule.exports, requireShim, siblingModule, siblingPath, path.dirname(siblingPath),
  )
  return siblingModule.exports
}
// planTier holds the free-vs-paid chunk/row ceilings importEngine reads per
// request. A `{}` stub makes every ceiling undefined, so loops that compare
// against them would never bound -- real module, like permissions/media.
const planTierModule = loadPureSibling('planTier')
// queueDispatch is pure too, and is now what every import producer calls
// instead of env.IMPORT_QUEUE.send. Stubbed to {}, dispatchImportWork would
// be undefined and every chunk tail would throw a TypeError.
const queueDispatchModule = loadPureSibling('queueDispatch')
const permissionsModule = loadPureSibling('permissions')
const acquisitionCostAccessModule = loadPureSibling('acquisitionCostAccess', name => name === './permissions' ? permissionsModule : require(name))
const mediaModule = loadPureSibling('media')
const productSupplierGateModule = loadPureSibling('productSupplierGate')
const productDiscountGateModule = loadPureSibling('productDiscountGate')
const productImagePermissionModule = loadPureSibling('productImagePermission', (request) => {
  if (request === './media') return mediaModule
  if (request === './sqlBinding') return sqlBindingModuleObj.exports
  if (request === './moneyPrecision') return moneyPrecisionModule.exports
  if (request === './db') return {}
  return require(request)
})

function requireForProductBatches(request) {
  if (request === './stockTransaction') return loadPureSibling('stockTransaction')
  if (request === './receivingBranch') return loadPureSibling('receivingBranch')
  if (request === './productDetailRule') return productDetailRuleModuleObj.exports
  if (request === './productDescriptionSections') return productDescriptionSectionsModuleObj.exports
  if (request === './batchCode') return batchCodeModuleObj.exports
  if (request === './businessDateWindow') return loadPureSibling('businessDateWindow')
  if (request === './sqlBinding') return sqlBindingModuleObj.exports
  if (request === './moneyPrecision') return moneyPrecisionModule.exports
  return require(request)
}
productBatchesWrapper(productBatchesModuleObj.exports, requireForProductBatches, productBatchesModuleObj, productBatchesSourcePath, path.dirname(productBatchesSourcePath))

// importNumbers.ts is pure (no D1/Env dependency -- see its own file
// header) and classifySales (tested below) genuinely calls
// parseImportNumericValue/normalizeImportMoney at runtime for quantities
// and prices -- same reasoning as contactOptions.ts above, real transpiled
// module rather than the empty-stub treatment this file's `stubbable` set
// otherwise gives './importNumbers' (fine for the tests above, which never
// exercise number parsing).
const importNumbersSourcePath = path.join(__dirname, '..', 'src', 'lib', 'importNumbers.ts')
const importNumbersSource = fs.readFileSync(importNumbersSourcePath, 'utf8')
const { outputText: importNumbersOutputText } = ts.transpileModule(importNumbersSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'importNumbers.ts',
})
const importNumbersModuleObj = { exports: {} }
const importNumbersWrapper = new Function('exports', 'require', 'module', '__filename', '__dirname', importNumbersOutputText)
importNumbersWrapper(
  importNumbersModuleObj.exports,
  (request) => request === './moneyPrecision' ? moneyPrecisionModule.exports : require(request),
  importNumbersModuleObj,
  importNumbersSourcePath,
  path.dirname(importNumbersSourcePath),
)

// searchMatch.ts is pure (no D1/Env dependency) and importEngine.ts now
// calls its normalizeSearchText/compactSearchText directly at write time
// (see migrations/0037_product_search_compact_columns_01.sql's own comment)
// -- real transpiled module, same treatment as the other pure lib/ files
// above, so productImportRowSignature/apply-row code paths that touch it
// don't blow up on an untranspiled .ts import.
const searchMatchSourcePath = path.join(__dirname, '..', 'src', 'lib', 'searchMatch.ts')
const searchMatchSource = fs.readFileSync(searchMatchSourcePath, 'utf8')
const { outputText: searchMatchOutputText } = ts.transpileModule(searchMatchSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: 'searchMatch.ts',
})
const searchMatchModuleObj = { exports: {} }
const searchMatchWrapper = new Function('exports', 'require', 'module', '__filename', '__dirname', searchMatchOutputText)
searchMatchWrapper(searchMatchModuleObj.exports, require, searchMatchModuleObj, searchMatchSourcePath, path.dirname(searchMatchSourcePath))
// Real module -- the apply path names the import's actor on a typed-cost entry (U-cost).
const actorSnapshotSourcePath = path.join(__dirname, '..', 'src', 'lib', 'actorSnapshot.ts')
const actorSnapshotModuleObj = { exports: {} }
new Function('exports', 'require', 'module', ts.transpileModule(fs.readFileSync(actorSnapshotSourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }, fileName: 'actorSnapshot.ts',
}).outputText)(actorSnapshotModuleObj.exports, require, actorSnapshotModuleObj)

// sqlBinding.ts is pure (no D1/Env dependency) and owns the chunk sizes
// that keep importEngine's IN(...) lookups inside D1's 100-bound-parameter
// limit -- loaded for real, since a stub would test the stub.

// The full file also imports real Cloudflare Workers modules (D1, durable
// objects, etc.) that don't exist / can't run outside a Worker. We only
// need the pure signature function, which has no such dependency, so
// satisfy `require()` for those other imports with harmless stubs purely
// so the module can load; none of their exports are exercised by this test.
const Module = require('module')
const stockReceiptGateModule = { exports: {} }
new Function('exports', 'require', 'module', ts.transpileModule(
  fs.readFileSync(path.join(__dirname, '../src/lib/stockReceiptGate.ts'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText)(stockReceiptGateModule.exports, require, stockReceiptGateModule)
const catalogCostRecomputeModule = { exports: {} }
new Function('exports', 'require', 'module', ts.transpileModule(
  fs.readFileSync(path.join(__dirname, '../src/lib/catalogCostRecompute.ts'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText)(catalogCostRecomputeModule.exports,
  request => request === './moneyPrecision' ? moneyPrecisionModule.exports : require(request), catalogCostRecomputeModule)
const movementCostSnapshotModule = loadPureSibling('movementCostSnapshot', request => request === './moneyPrecision' ? moneyPrecisionModule.exports : require(request))
const originalResolve = Module._resolveFilename
const stubbable = new Set(['../index', './db', './audit','./importCsv', './cache', './stockActionCatalog', './stockActionSeal', './stockActionCommit', './stockActionResolver', './stockActionImport', './stockSheetWritten', './importRowsWritten', '../durable-objects/broadcastHub'])
const originalLoad = Module._load
// The './db' stub below is one object so the errors.csv block can give it a getDb.
const dbStub = { isImportMaintenanceFenceError: () => false }
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === './stockTransaction') return loadPureSibling('stockTransaction')
  if (request === './productCostReview') return loadPureSibling('productCostReview')
  if (request === './stockReceiptGate') return stockReceiptGateModule.exports
  if (request === './catalogCostRecompute') return catalogCostRecomputeModule.exports
  if (request === './movementCostSnapshot') return movementCostSnapshotModule
  if (request === './moneyPrecision') return moneyPrecisionModule.exports
  if (request === './importImageMatch') {
    return imageMatchModuleObj.exports // real module -- resolveRowImagePath actually calls into it
  }
  if (request === './contactOptions') {
    return contactOptionsModuleObj.exports // real module -- classifyContacts actually calls into it
  }
  if (request === './phoneAccess') {
    return require('./harness/phone_real_modules.cjs').phoneModule(request) // real module -- a name or note that is only a mask reads as empty in an import row (review B1)
  }
  if (request === './phoneWriteGuard') {
    return require('./harness/phone_real_modules.cjs').phoneModule(request) // real module -- a masked phone in an import row is refused (P2.8)
  }
  if (request === './contactDuplicates') {
    return contactDuplicatesModuleObj.exports // real module -- canonical phone matching/option formatting
  }
  if (request === './phone') {
    return phoneModuleObj.exports // real module -- customers.phone_normalized authority
  }
  if (request === './membershipNumber') {
    return membershipNumberModuleObj.exports // real module -- the one LC- membership minter classifyContacts uses
  }
  if (request === './salesStatus') {
    return salesStatusModuleObj.exports // real module -- classifySales actually calls into it
  }
  if (request === './branchRoles') return branchRolesModuleObj.exports
  if (request === './importBranchAuthority') return importBranchAuthorityModuleObj.exports
  if (request === './branchEffect') return branchEffectModuleObj.exports
  if (request === './branchRoleGuards') return branchRoleGuardsModuleObj.exports
  if (request === './productBatches') {
    return productBatchesModuleObj.exports // real module -- sales-import apply path actually calls into it
  }
  if (request === './businessDateWindow') {
    return loadPureSibling('businessDateWindow') // real module -- importEngine.ts's default received_date is the business day
  }
  if (request === './batchCode') {
    return batchCodeModuleObj.exports // real module -- importEngine.ts's own lot_code derivation calls into it
  }
  if (request === './productDescriptionSections') {
    return productDescriptionSectionsModuleObj.exports // real module -- owns the import description whitelist
  }
  if (request === './productDetailRule') {
    return productDetailRuleModuleObj.exports // real module -- owns the identity rule importEngine delegates to
  }
  if (request === './importNumbers') {
    return importNumbersModuleObj.exports // real module -- classifySales actually calls into it
  }
  if (request === './importQuantities') return loadPureSibling('importQuantities') // real module -- the quantity reader
  if (request === './importDates') return loadPureSibling('importDates', (name) => loadPureSibling(name.slice(2))) // real module -- the date reader
  if (request === './salesImportPresent') return { readPresentReceipts: async () => new Map(), readSalesAtMinutes: async () => () => [], clockOfSaleDate: () => null } // test-exact-import-own-sales.cjs
  if (request === './searchMatch') {
    return searchMatchModuleObj.exports // real module -- product write paths call normalizeSearchText/compactSearchText
  }
  if (request === './sqlBinding') {
    return sqlBindingModuleObj.exports // real module -- keeps IN(...) lookups inside D1's bound-parameter limit
  }
  if (request === './productStockGuard') {
    const filename = path.join(__dirname, '../src/lib/productStockGuard.ts')
    const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: filename,
    }).outputText
    const loaded = { exports: {} }
    new Function('exports', 'require', 'module', output)(loaded.exports, require, loaded)
    return loaded.exports
  }
  if (request === './planTier') return planTierModule
  if (request === './actorSnapshot') return actorSnapshotModuleObj.exports
  if (request === './audit') return loadPureSibling('audit') // real module -- the contact import writes its history row with it
  if (request === './db') return dbStub
  if (request === './queueDispatch') return queueDispatchModule
  // S-uploads: the temporary-import-file purge is R2 work, not engine logic.
  if (request === './importIncomingFiles') return { purgeImportIncomingFiles: async () => ({ deleted: 0, errors: [] }) }
  if (request === './permissions') return permissionsModule
  if (request === './acquisitionCostAccess') return acquisitionCostAccessModule
  if (request === './productSupplierGate') return productSupplierGateModule
  if (request === './productDiscountGate') return productDiscountGateModule
  if (request === './media') return mediaModule
  if (request === './productImagePermission') return productImagePermissionModule
  if (request === './salesImportCommit') {
    return { MAX_HISTORICAL_SALE_LINES: 100, applyHistoricalSaleImport: async () => ({ alreadyApplied: false }) }
  }
  if (stubbable.has(request)) {
    return {} // empty stub -- fine, these truly aren't touched by the functions under test
  }
  return originalLoad.call(this, request, parent, isMain)
}

const moduleObj = { exports: {} }
const wrapper = new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)
wrapper(moduleObj.exports, require, moduleObj, sourcePath, path.dirname(sourcePath))
Module._load = originalLoad

const { productImportRowSignature, makeStopwatch } = moduleObj.exports
assert.strictEqual(typeof productImportRowSignature, 'function', 'productImportRowSignature should be exported from importEngine.ts')

// -- Test 1: two brand-new rows, identical name/cost/price/barcode/branch,
// should produce the SAME signature (the reported bug: they used to become
// two separate product rows instead of one).
const rowA = {
  name: 'Blue Widget',
  barcode: '',
  purchase_price_usd: 1.5,
  purchase_price_khr: 0,
  selling_price_usd: 2.99,
  selling_price_khr: 0,
  branch_id: 7,
}
const rowB = { ...rowA } // second row in the same CSV, same everything
assert.strictEqual(
  productImportRowSignature(rowA),
  productImportRowSignature(rowB),
  'identical in-batch rows must collapse to the same signature so they merge into one product',
)

// -- Test 2: name differs only by case/whitespace -- should still match
// (mirrors normalizeProductGroupName's own trim + collapse + lowercase).
const rowC = { ...rowA, name: '  BLUE   Widget ' }
assert.strictEqual(
  productImportRowSignature(rowA),
  productImportRowSignature(rowC),
  'name differing only by case/whitespace should still be treated as a duplicate',
)

// -- Test 3: sub-cent floating point noise (e.g. 1.5 vs 1.500001 from a CSV
// round-trip) should not create a false "different" signature.
const rowD = { ...rowA, purchase_price_usd: 1.500001 }
assert.strictEqual(
  productImportRowSignature(rowA),
  productImportRowSignature(rowD),
  'sub-cent floating point noise in price should not break the duplicate match',
)

// -- Test 4: different branch -> MUST still merge. Branch is deliberately
// NOT part of this signature (see importEngine.ts's productImportRowSignature
// comment, and classifyProducts's byName/cost/price/barcode fallback): two
// same-chunk rows for one product across different branches are the same
// product, each just gets its own branch_stock entry once the second row
// resolves to the first's pre-allocated id. This replaces an earlier
// version of this test that asserted the opposite (a "branch must also
// match" rule that has since been removed as the actual bug this file's
// fix addressed) and no longer matches the code.
const rowE = { ...rowA, branch_id: 9 }
assert.strictEqual(
  productImportRowSignature(rowA),
  productImportRowSignature(rowE),
  'same name/cost/barcode at a DIFFERENT branch must still be merged into one product regardless of selling price',
)

// -- Test 5: different SELLING price -> MUST merge. Selling and special
// price are not identity (see lib/productDetailRule.ts): they are what we
// plan to charge, adjustable for sales/POS, not what the item IS. Two rows
// for one article at two hoped-for prices are one product. This inverts an
// earlier assertion that treated a price difference as a different product,
// which forked ~700 duplicate rows out of a real catalog.
const rowF = { ...rowA, selling_price_usd: 3.49 }
assert.strictEqual(
  productImportRowSignature(rowA),
  productImportRowSignature(rowF),
  'a selling-price difference alone must still merge -- price is not identity',
)

// -- Test 5b: the wholesale price is likewise not identity.
const rowF2 = { ...rowA, wholesale_price_usd: 2.99 }
assert.strictEqual(
  productImportRowSignature(rowA),
  productImportRowSignature(rowF2),
  'a wholesale-price difference alone must still merge',
)

// -- Test 5c: when rows DO merge and disagree on price, the HIGHEST wins --
// merging must never drop a product below a price one of the merged rows
// expected to charge.
{
  const merged = resolveMergedPricing([
    { selling_price_usd: 3.49, wholesale_price_usd: 2.00 },
    { selling_price_usd: 2.99, wholesale_price_usd: 2.75 },
  ])
  assert.strictEqual(merged.selling_price_usd, 3.49, 'highest selling price must win a merge')
  assert.strictEqual(merged.wholesale_price_usd, 2.75, 'each price field resolves independently to its own highest')
  assert.ok(
    !('special_price_usd' in resolveMergedPricing([{ special_price_usd: 2 }, { special_price_usd: 3 }])),
    'the retired special_price_* pair must never be resolved or written again (migration 0111)',
  )
}

// -- Test 5d: cost is NOT identity, with or without a barcode, and neither
// is the lot code. Since Sep 4 2026 only a different barcode forks a child
// row; two receipts of one article at two costs, or from two batches, are
// one row (the batches hang off it in product_batches).
{
  const shopRow = { name: 'Blush Stick', barcode: '0689304186537', cost_price_usd: 18.5, cost_price_khr: 0, selling_price_usd: 30, selling_price_khr: 0, branch_id: 1 }
  const warehouseRow = { ...shopRow, cost_price_usd: 19.5, branch_id: 2 }
  assert.strictEqual(
    productImportRowSignature(shopRow),
    productImportRowSignature(warehouseRow),
    'barcoded rows with different costs are ONE row -- the costs average instead',
  )
  const sameBatchReceiptA = { ...shopRow, lot_code: '  LOT-SEP-01  ' }
  const sameBatchReceiptB = { ...warehouseRow, lot_code: 'lot-sep-01' }
  assert.strictEqual(
    productImportRowSignature(sameBatchReceiptA),
    productImportRowSignature(sameBatchReceiptB),
    'same normalized name + barcode + explicit batch is one product option',
  )
  const differentBatchReceipt = { ...warehouseRow, lot_code: 'LOT-SEP-02' }
  assert.strictEqual(
    productImportRowSignature(sameBatchReceiptA),
    productImportRowSignature(differentBatchReceipt),
    'a different lot code is a different BATCH under one row, never a child row',
  )
  // Same name + DIFFERENT barcode stays a separate child row.
  const childRow = { ...shopRow, barcode: '0689304186999' }
  assert.notStrictEqual(
    productImportRowSignature(shopRow),
    productImportRowSignature(childRow),
    'a different barcode is a different identity (child row)',
  )
  // Barcode-less rows follow the same exact rule.
  const bareA = { ...shopRow, barcode: '' }
  const bareB = { ...bareA, cost_price_usd: 25 }
  assert.strictEqual(
    productImportRowSignature(bareA),
    productImportRowSignature(bareB),
    'barcode-less rows with different costs are one row too -- nothing else is a detail',
  )
}

// -- Test 6: different barcode -> must NOT merge. Barcode is a detail.
const rowG = { ...rowA, barcode: '8801234567890' }
assert.notStrictEqual(
  productImportRowSignature(rowA),
  productImportRowSignature(rowG),
  'rows with different barcodes must NOT be merged',
)

// -- Test 7: different COST -> must MERGE, as of the Sep-4-2026 rule. Cost
// is still real money out, so it is not discarded: the merged row carries
// the mean of the distinct costs (resolveMergedCost), rounded up to 4dp.
// This inverts the assertion that stood here before, which forked a child
// row per purchase price and made the shelf show one article many times.
const rowH = { ...rowA, cost_price_usd: 99.5 }
assert.strictEqual(
  productImportRowSignature(rowA),
  productImportRowSignature(rowH),
  'rows differing only in cost must merge -- only the barcode is a detail',
)

// -- Test 7b: the fold that Test 7 now produces must ADD the second
// receipt's units, not replace them. A folded row with no plannedMode falls
// through to the replace path, so every fold is merge_stock at the point it
// folds, whatever its cost or lot (the stock itself: test-exact-import-add-or-set.cjs).
{
  const engineSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'importEngine.ts'), 'utf8')
  assert.match(engineSource, /const earlier = inBatchSignatureToId\.get\(signature\)\s+if \(earlier != null\) \{\s+r\.action = 'update'\s+r\.existingId = earlier\.id\s+(?:\/\/[^\n]*\n\s+)*r\.plannedMode = 'merge_stock'/,
    'every in-batch fold adds, with no condition in front of it')
}

console.log('PASS productImportRowSignature merges true in-batch duplicates and keeps genuinely different rows apart')

// -- Stopwatch sanity checks (used to build summary_json.timings) --
assert.strictEqual(typeof makeStopwatch, 'function', 'makeStopwatch should be exported from importEngine.ts')
const sw = makeStopwatch()
const busyWaitMs = (ms) => { const end = Date.now() + ms; while (Date.now() < end) { /* spin */ } }
busyWaitMs(5)
sw.lap('phaseA')
busyWaitMs(5)
sw.lap('phaseB')
assert.ok(typeof sw.marks.phaseA === 'number' && sw.marks.phaseA >= 0, 'phaseA should record a non-negative duration')
assert.ok(typeof sw.marks.phaseB === 'number' && sw.marks.phaseB >= 0, 'phaseB should record a non-negative duration')
assert.strictEqual(Object.keys(sw.marks).length, 2, 'only the two laps taken should be present')

console.log('PASS makeStopwatch records per-phase lap durations')

// -- Image import matching (the "same image name = same product name" fix) --
// normalizeImageMatchKey itself lives in importImageMatch.ts (single shared
// copy -- see the consolidation note in importEngine.ts) and already has its
// own direct-normalization assertions in test-import-image-match.cjs; here
// we only need resolveRowImagePath, importEngine.ts's own export, whose
// job is calling that shared normalizer correctly end-to-end.
const { resolveRowImagePath } = moduleObj.exports
assert.strictEqual(typeof resolveRowImagePath, 'function', 'resolveRowImagePath should be exported from importEngine.ts')

const imagesByKey = new Map([
  // Key is 'coca cola' with a space, not 'coca-cola' with a hyphen -- Part
  // 242 made normalizeImageMatchKey fold hyphens into spaces too (same as
  // underscore already was), so this map (built the same way importEngine.ts
  // itself builds it, by normalizing every uploaded filename) now keys on
  // the space form. See importImageMatch.ts's normalizeImageMatchKey for
  // the full rationale.
  ['coca cola', '/uploads/coca-cola-171234-ab12cd34.jpg'],
  ['blue widget', '/uploads/blue-widget-171235-ff00aa11.webp'],
])

// Explicit image_filename_1 column, bare filename -> resolved via the job's uploaded-images map.
assert.strictEqual(
  resolveRowImagePath({ image_filename_1: 'Coca-Cola.jpg' }, 'Some Other Name', imagesByKey),
  '/uploads/coca-cola-171234-ab12cd34.jpg',
  'an explicit image_filename column resolves against the uploaded-images map by filename',
)

// No explicit image column at all -> falls back to matching the product's own name
// (this is what makes a plain "drop a folder of images, no CSV column" import work).
assert.strictEqual(
  resolveRowImagePath({}, 'Blue Widget', imagesByKey),
  '/uploads/blue-widget-171235-ff00aa11.webp',
  'falls back to matching an uploaded image directly against the product name',
)

// Already-hosted references (URL / data URI / /uploads path) pass through untouched.
assert.strictEqual(
  resolveRowImagePath({ image_filename_1: 'https://cdn.example.com/x.jpg' }, 'Anything', imagesByKey),
  'https://cdn.example.com/x.jpg',
  'a URL image reference is used as-is, not treated as a bare filename',
)
assert.strictEqual(
  resolveRowImagePath({ image_url_1: 'uploads/already-stored.jpg' }, 'Anything', imagesByKey),
  '/uploads/already-stored.jpg',
  'a bare uploads/ path reference gets a leading slash, not a filename lookup',
)

// No match anywhere -> null, not a throw, and existing product images must survive untouched.
assert.strictEqual(
  resolveRowImagePath({ image_filename_1: 'nothing-uploaded.jpg' }, 'Unmatched Product', imagesByKey),
  null,
  'an unresolvable reference returns null rather than throwing or guessing',
)

console.log('PASS resolveRowImagePath matches explicit filenames and falls back to product-name matching')

// -- Test: getProductImportMode -- reads the products-import 'replace_all'
// vs 'merge' (default) mode out of the job's policy_json. Pure JSON-parse
// logic, no D1 involved (the D1-dependent half -- runImportApply's actual
// end-of-run deactivation query -- has no fake-D1 harness in this project
// yet, same "not yet covered" state as the rest of runImportApply/
// runImportAnalyze; this covers the part that's actually extractable).
{
  const { getProductImportMode } = moduleObj.exports
  assert.strictEqual(typeof getProductImportMode, 'function', 'getProductImportMode should be exported from importEngine.ts')

  assert.strictEqual(getProductImportMode(null), 'merge', 'no policy at all defaults to merge (the pre-existing behavior, unchanged)')
  assert.strictEqual(getProductImportMode('{}'), 'merge', 'a policy object with no import_mode key defaults to merge')
  assert.strictEqual(getProductImportMode('{"import_mode":"merge"}'), 'merge', 'explicit merge stays merge')
  assert.strictEqual(getProductImportMode('{"import_mode":"replace_all"}'), 'replace_all', 'explicit replace_all is read through')
  assert.strictEqual(getProductImportMode('{"import_mode":"something_unrecognized"}'), 'merge', 'an unrecognized value falls back to the safe default (merge) rather than being trusted as-is')
  assert.strictEqual(getProductImportMode('not valid json'), 'merge', 'unparseable policy_json falls back to merge rather than throwing')

  console.log('PASS getProductImportMode reads replace_all/merge from policy_json with a safe merge default')
}

// -- replace_all scope guard: locks down that the deactivation query this
// mode runs only ever touches the `products` table -- never sales,
// returns, sale_items, discounts, or branch_stock. This is a source-text
// assertion rather than a behavioral one (no fake-D1 harness for
// runImportApply itself yet, see the file-header comment), but it directly
// answers "does replace_all really leave everything except products
// alone": if a future edit ever widens this UPDATE's scope or adds a
// second statement touching another table in this block, this test fails
// and that change needs a deliberate second look before shipping.
{
  assert.ok(
    /UPDATE products SET is_active\s*=\s*0,\s*updated_at\s*=\s*CURRENT_TIMESTAMP\s*\n\s*WHERE is_active\s*=\s*1 AND \(updated_at IS NULL OR updated_at < @cutoff\)/.test(source),
    'replace_all\'s deactivation query must be exactly this UPDATE against products -- no other table, no DELETE',
  )
  // Guards against a second statement sneaking into the same block that
  // would touch a different table (sales/returns/sale_items/branch_stock)
  // as part of "replace_all" -- the block between the mode check and the
  // next unrelated section should only ever prepare one statement.
  const blockStart = source.indexOf("getProductImportMode(job.policy_json) === 'replace_all'")
  assert.ok(blockStart !== -1, 'the replace_all block should still exist in runImportApply')
  const blockEnd = source.indexOf('Last chunk: cache invalidation', blockStart)
  const block = source.slice(blockStart, blockEnd)
  const dbPrepareCount = (block.match(/db\.prepare\(/g) || []).length
  assert.strictEqual(dbPrepareCount, 0, 'replacement delegates its guarded transaction to finalizeProductReplacement')
  assert.match(source, /const productWriteDb = withProductImportCommitAuthority\(db, job, authority\.actor\)/)
  assert.match(block, /finalizeProductReplacement\(productWriteDb,/)
  assert.ok(!/\bDELETE\s+FROM\b/i.test(block), 'replace_all must never hard-DELETE -- soft-deactivate only, so sales/returns/audit rows referencing a deactivated product stay valid')
  assert.ok(!/\bsale_items\b|\breturns\b|\bsales\b|\bbranch_stock\b|\bdiscounts?\b/i.test(block), 'the replace_all block must not reference sales, returns, sale_items, branch_stock, or discounts -- it only ever touches products')

  console.log('PASS replace_all deactivation is scoped to exactly one UPDATE against products -- no other table, no hard delete')
}

// -- Test: getProductImportMode/getProductImportReplaceColumns -- Replace
// mode's column-level sub-option (Part 320, chat). Same "safe default,
// never trust an unrecognized/unparseable value" posture as the
// replace_all test just above.
{
  const { getProductImportMode, getProductImportReplaceColumns, PRODUCT_REPLACE_COLUMNS } = moduleObj.exports
  assert.strictEqual(typeof getProductImportReplaceColumns, 'function', 'getProductImportReplaceColumns should be exported from importEngine.ts')
  assert.ok(Array.isArray(PRODUCT_REPLACE_COLUMNS) && PRODUCT_REPLACE_COLUMNS.length > 0, 'PRODUCT_REPLACE_COLUMNS should be exported and non-empty')

  assert.strictEqual(getProductImportMode('{"import_mode":"replace_columns"}'), 'replace_columns', 'explicit replace_columns is read through')

  assert.deepStrictEqual(getProductImportReplaceColumns(null), [], 'no policy at all -> no columns selected')
  assert.deepStrictEqual(getProductImportReplaceColumns('{"replace_columns":["selling_price_usd","selling_price_khr"]}'), ['selling_price_usd', 'selling_price_khr'], 'a valid column list is read through in order')
  assert.deepStrictEqual(
    getProductImportReplaceColumns('{"replace_columns":["selling_price_usd","stock_quantity","not_a_real_column"]}'),
    ['selling_price_usd'],
    'stock_quantity (a cross-branch aggregate, not a plain column) and an unrecognized column name are both silently dropped, not trusted as-is',
  )
  assert.deepStrictEqual(
    getProductImportReplaceColumns('{"replace_columns":["selling_price_usd","selling_price_usd"]}'),
    ['selling_price_usd'],
    'duplicate column names collapse to one',
  )
  assert.deepStrictEqual(getProductImportReplaceColumns('not valid json'), [], 'unparseable policy_json falls back to an empty column list rather than throwing')

  console.log('PASS getProductImportMode/getProductImportReplaceColumns handle replace_columns and its column allow-list safely')
}

// -- column-level replace scope guard: locks down that the column-scoped
// UPDATE this mode builds only ever touches `products`, and is genuinely
// scoped to the operator-selected columns rather than falling through to
// the exhaustive override_replace UPDATE. Source-text assertion, same
// "no fake-D1 harness for runImportApply itself" reasoning as the
// replace_all guard above.
{
  const blockStart = source.indexOf("productImportMode === 'replace_columns' && productReplaceColumns.length")
  assert.ok(blockStart !== -1, 'the column-replace block should exist in runImportApply')
  const blockEnd = source.indexOf("'merge_stock' means", blockStart)
  const block = source.slice(blockStart, blockEnd)
  assert.ok(/UPDATE products SET \$\{setClause\}/.test(block), 'column-replace must build its SET clause from the operator-selected columns, not a fixed exhaustive list')
  assert.ok(!/\bDELETE\s+FROM\b/i.test(block), 'column-replace must never hard-DELETE')
  assert.ok(!/\bsale_items\b|\breturns\b|\bsales\b|\bbranch_stock\b|\bdiscounts?\b|\bproduct_batches\b/i.test(block), 'column-replace must not touch stock/batches -- only the selected product columns')
  assert.ok(/col !== 'image_path' \|\| d\.image_path/.test(block), 'image_path keeps its existing "only if this row actually carries one" guard, same as the exhaustive replace path')

  console.log('PASS column-level replace is scoped to exactly the operator-selected products columns -- no stock/batch writes, no other table')
}

// -- Track F parity regression guard: the products materialize INSERT and
// UPDATE must name every column the manual Add/Edit form (ProductForm.tsx)
// can write, other than stock_quantity (deliberately excluded from UPDATE
// -- see this block's own comment in importEngine.ts on why a per-branch
// CSV row must never clobber the cross-branch aggregate) and image_gallery
// (a separate side table, synced through syncProductImageGallery, not a
// products column -- tracked as a distinct, still-open gap in
// progress.md's Track F). This is a source-text assertion, not a live-DB
// one (no fake-D1 harness for materializeImportChunk yet), but it directly
// guards the exact bug Track F found this session: special pricing, the
// discount/promotion fields, out_of_stock_threshold, and
// expiry_date/expiry_alert_days were parsed off the CSV row by
// normalizeProductImportRow and then silently never written -- present on
// the manual path, dropped on the import path. If a future edit to either
// statement drops one of these columns again, this test fails.
{
  const REQUIRED_PRODUCT_WRITE_COLUMNS = [
    'name', 'sku', 'barcode', 'category', 'unit', 'description', 'brand', 'supplier',
    'selling_price_usd', 'selling_price_khr', 'wholesale_price_usd', 'wholesale_price_khr',
    'cost_price_usd', 'cost_price_khr',
    'low_stock_threshold', 'out_of_stock_threshold',
    'discount_enabled', 'discount_type', 'discount_percent',
    'discount_amount_usd', 'discount_amount_khr', 'discount_label', 'discount_badge_color',
    'discount_starts_at', 'discount_ends_at',
    'expiry_date', 'expiry_alert_days',
    'is_active',
  ]

  const insertMatch = source.match(/INSERT INTO products \(([^)]+)\) VALUES/)
  assert.ok(insertMatch, 'materializeImportChunk should still build an INSERT INTO products(...) statement for new rows')
  const insertColumns = insertMatch[1].split(',').map((c) => c.trim())
  for (const column of REQUIRED_PRODUCT_WRITE_COLUMNS) {
    assert.ok(insertColumns.includes(column), `products INSERT (new rows) is missing column "${column}" -- a field the manual Add form can set would silently never reach an imported product`)
  }
  assert.ok(insertColumns.includes('stock_quantity'), 'the INSERT (unlike the UPDATE) does set stock_quantity directly -- correct for a brand-new row with no prior aggregate to protect')

  const updateMatch = source.match(/UPDATE products SET name=@name[^`]*WHERE id=@id/)
  assert.ok(updateMatch, 'materializeImportChunk should still build an UPDATE products SET ... WHERE id=@id statement for matched existing rows')
  const updateClause = updateMatch[0]
  assert.ok(!/\bis_active=@is_active\b/.test(updateClause), 'ordinary product imports never change catalog membership')
  for (const column of REQUIRED_PRODUCT_WRITE_COLUMNS.filter(column => column !== 'is_active')) {
    assert.ok(new RegExp(`\\b${column}=@${column}\\b`).test(updateClause), `products UPDATE (existing rows) is missing "${column}=@${column}" -- a field editable through the manual Edit form would silently never update on re-import`)
  }
  assert.ok(!/\bstock_quantity=@stock_quantity\b/.test(updateClause), 'the UPDATE must still exclude stock_quantity -- it is a cross-branch aggregate re-derived from branch_stock a few statements later, never set directly from one CSV row (that would let one branch\'s import clobber another branch\'s total)')

  console.log('PASS products materialize INSERT/UPDATE cover every manual-form field (Track F parity) -- stock_quantity and image_gallery correctly excluded for their own documented reasons')
}

// -- Batch/lot-code consistency on restock imports: re-importing the same
// named batch (lot code) for a product that already has it must top up
// that SAME product_batches row (while preserving its first received_at)
// instead of
// always inserting a fresh row keyed by a generated import-only key. This
// is a source-text assertion (same "no fake-D1 harness yet" reasoning as
// the guards above) that checks the shape of the merge_stock/override_add
// write branch rather than executing it.
{
  const branchStart = source.indexOf("} else if (mode === 'merge_stock' || mode === 'override_add') {")
  assert.ok(branchStart !== -1, 'the merge_stock/override_add restock branch should still exist in runImportApply')
  const branchEnd = source.indexOf('// Legacy/default:', branchStart)
  const block = source.slice(branchStart, branchEnd)

  assert.ok(/FROM product_batches WHERE variant_product_id IN/.test(source), 'receipt candidates load by bounded product IDs including inactive lots')
  assert.ok(/chunkForBinding\(receiptProductIds\)/.test(source), 'candidate reads stay inside the D1 bind budget')
  assert.ok(/__receiptCostUsd: costUsd/.test(source), 'sheet receipt evidence is captured before catalog identity pricing merges')

  assert.ok(/resolveReceiptLotTarget\(plannedLots, String\(d\.received_date\), receiptUnitCostUsd, receiptBaselines\.get\(productId\)/.test(block), 'restocks use the shared date/price/override identity, not a display-label-only match')
  assert.ok(/UPDATE product_batches SET received_at = COALESCE\(NULLIF\(received_at,''\), @receivedAt\), is_active = 1,[\s\S]*updated_at = @updatedAt WHERE id = @id/.test(block), 'exact-lot top-ups retain first received date, filling only a missing value')
  assert.ok(/received_cost_usd = CASE WHEN @receiptTotalCostUsd IS NULL THEN NULL[\s\S]*received_cost_usd IS NULL AND COALESCE\(received_quantity, 0\) > 0 THEN NULL[\s\S]*ELSE ROUND\(COALESCE\(received_cost_usd, 0\) \+ @receiptTotalCostUsd, 4\) END/.test(block), 'top-ups accumulate each rounded receipt cost, and an unknown receipt or an unknown lot total stays unknown')
  assert.ok(/INSERT INTO inventory_movements[\s\S]*unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr/.test(block), 'each receipt row must retain its own historical cost movement, KHR columns named (unknown, never the DEFAULT 0)')
  assert.ok(/ON CONFLICT\(batch_id, branch_id\) DO UPDATE SET quantity = quantity \+ excluded\.quantity/.test(block), 'a matched lot code must ADD to its existing branch_batch_stock row, not insert a second row for the same batch+branch')

  assert.ok(/batchKey: target\.batchKey/.test(block), 'new lot identity comes from the shared receipt resolver')
  assert.ok(/plannedLots\.push\(createdBatch\)/.test(block), 'newly planned lots are reserved for later same-chunk rows')
  assert.ok(/group\.push\(catalogCostRecomputeStatement\(productId\)\)/.test(block), 'catalog recomputation remains in the atomic receipt group')

  console.log('PASS restock imports (merge_stock/override_add) reuse active or inactive exact lots, reactivate before adding lot stock, preserve first received_at, and index new lots for same-chunk reuse')
}

// -- Multi-branch new-product seeding: a brand-new product's CSV row only
// ever names ONE branch, but every OTHER unambiguous active canonical branch
// must still get an
// explicit 0-quantity branch_stock row (not silently no row at all) --
// same fix as seedBranchStockForNewProduct already applies to the manual
// Add Product form. Source-text assertion (no fake-D1 harness for
// runImportApply itself yet, see the replace_all guard's own comment
// above for why that's the established pattern here).
{
  const newProductBlockStart = source.indexOf('const newId = d.__importAssignedId as number')
  assert.ok(newProductBlockStart !== -1, 'the new-product create block should still exist in runImportApply')
  const newProductBlockEnd = source.indexOf("} else if (job.type === 'customers'", newProductBlockStart)
  const block = source.slice(newProductBlockStart, newProductBlockEnd)

  assert.ok(/SELECT \$\{IMPORT_BRANCH_COLUMNS_SQL\} FROM branches WHERE is_active = 1/.test(source), 'runImportApply should fetch active branch identities before deciding which canonical branches need a 0 row seeded')
  assert.ok(/productSeedBranchIds = \[\.\.\.index\.byRole\.values\(\)\]/.test(source), 'zero-row seeding is limited to one unambiguous active Shop/Warehouse identity, never an arbitrary legacy branch')

  const chosenBranchInsertIdx = block.indexOf('INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (@id, @branchId, @qty)')
  assert.ok(chosenBranchInsertIdx !== -1, 'the chosen branch should still get its real-quantity branch_stock insert')

  const seedZeroIdx = block.indexOf('INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (@id, @branchId, 0)')
  assert.ok(seedZeroIdx !== -1, 'a brand-new product should get a 0-quantity branch_stock seed statement for every other unambiguous active canonical branch')
  assert.ok(seedZeroIdx > chosenBranchInsertIdx, 'the 0-quantity seed loop must be built AFTER the chosen branch\'s real-quantity insert -- an in-batch duplicate row for the same product naming one of these branches has to be able to overwrite the seed with a real value, not the other way around')

  assert.ok(/branchId === d\.branch_id\) continue/.test(block), 'the seed loop must skip the chosen branch itself -- it already has its real quantity from the statement above')
  assert.ok(/ON CONFLICT\(product_id, branch_id\) DO NOTHING/.test(block.slice(seedZeroIdx, seedZeroIdx + 300)), 'the 0-quantity seed insert must use DO NOTHING (never DO UPDATE) so it can never stomp a real quantity written by an earlier statement in the same batch')

  console.log('PASS a brand-new imported product seeds every OTHER unambiguous active canonical branch at 0 stock, never an arbitrary legacy branch')
}

// -- Duplicate snapshot quantities: when identity merging turns two source
// rows into one product at one branch, the finalizer must aggregate both
// normalized quantities. A plain last-row REPLACE silently lost stock in the
// production migration. This guards the job-scoped reconciliation, including
// its exclusion of explicit restock/override rows and opening-lot sync for a
// product first created by the same import.
{
  assert.ok(/export async function reconcileDuplicateProductSnapshotRows/.test(source), 'the product snapshot duplicate reconciler should remain exported for direct behavior testing')
  const start = source.indexOf('export async function reconcileDuplicateProductSnapshotRows')
  const end = source.indexOf('async function finalizeImportApply', start)
  const block = source.slice(start, end)
  // Behavior: test-exact-import-product-on-two-rows.cjs.
  assert.ok(/GROUP BY product_id, branch_id[\s\S]*HAVING SUM\(states\) > 1/.test(block), 'only product+branch groups with two rows that state a figure should be aggregated')
  assert.ok(/SUM\(quantity\) AS expected_quantity/.test(block), 'duplicate snapshot quantities must SUM rather than let the last row win')
  assert.ok(/json_extract\(result_json, '\$\.plannedMode'\) IS NULL AS states/.test(block), 'a restock row alone must not be reinterpreted as a snapshot total')
  assert.ok(/\$\.data\.__stockGiven'\), 1\) <> 0/.test(block), 'a row that states no quantity must never count as 0')
  assert.ok(/planReconcileBranchSnapshot/.test(block), 'duplicate and single snapshot rows share the executable lot/branch reconciliation planner')
  assert.ok(/receivedDate: group.received_date/.test(block), 'snapshot reconciliation carries the explicit import receipt date')
  assert.ok(/snapshotGroupsAggregated/.test(source), 'the completed import summary should expose how many duplicate snapshot groups were corrected')
  assert.ok(/runD1BatchGroupsInChunks\(guardedDb, groups.map/.test(block), 'each duplicate snapshot correction keeps branch, lot, and aggregate writes in one guarded batch group')
  console.log('PASS duplicate product snapshot rows aggregate their quantities per resolved product+branch, exclude movement modes, sync new opening lots, and report the corrected group count')
}

// A product row's catalog, stock, batch, and auto-merge evidence writes are
// built as one group and sent through the canonical branch adapter. Raw
// statement chunking can split at arbitrary indexes, so routing these writes
// through it would allow a branch mutation to strand half of one row.
{
  const productBlockStart = source.indexOf("if (job.type === 'products') {")
  const productBlockEnd = source.indexOf("} else if (job.type === 'customers'", productBlockStart)
  const block = source.slice(productBlockStart, productBlockEnd)
  assert.ok(/const productStatementGroups/.test(source))
  assert.ok(/finishProductRowWriteGroup/.test(block))
  assert.ok(!/\bstatements\.push\(/.test(block), 'product row writes must never return to raw statement chunking')
  assert.ok(/runD1BatchGroupsInChunks\(importWriteDb, productStatementGroups, D1_IMPORT_BATCH_CHUNK_SIZE, true\)/.test(source), 'whole product rows use group-boundary batching through the branch authority adapter and stock admission')
  console.log('PASS product import keeps each row\'s catalog, stock, batch, and merge-evidence writes in one canonical-branch guarded batch')
}

// -- Everything above this point is synchronous; the new tests below need
// `await`, which top-level CommonJS (.cjs) doesn't allow -- wrap in an
// async IIFE and run it.
async function runAsyncTests() {

// -- Zombie-stuck-import fix: runD1BatchInChunks / isD1CpuLimitError /
// markJobFailed. These reproduce, with a fake D1, the exact failure
// sequence from the reported bug -- a large batch throwing
// "D1_ERROR: D1 DB exceeded its CPU time limit and was reset" -- and check
// that the fix (adaptive chunk-splitting, and a resilient failure-write)
// actually behaves as designed, not just that it typechecks.
const { runD1BatchInChunks, isD1CpuLimitError, markJobFailed } = moduleObj.exports
assert.strictEqual(typeof runD1BatchInChunks, 'function', 'runD1BatchInChunks should be exported from importEngine.ts')
assert.strictEqual(typeof isD1CpuLimitError, 'function', 'isD1CpuLimitError should be exported from importEngine.ts')
assert.strictEqual(typeof markJobFailed, 'function', 'markJobFailed should be exported from importEngine.ts')

assert.strictEqual(isD1CpuLimitError(new Error('D1_ERROR: D1 DB exceeded its CPU time limit and was reset.')), true)
assert.strictEqual(isD1CpuLimitError(new Error('D1_ERROR: UNIQUE constraint failed: products.barcode')), true, 'any D1_ERROR is treated as potentially budget-related, not just the CPU-limit wording')
assert.strictEqual(isD1CpuLimitError(new Error('Network request failed')), false)

// Fake D1: a batch() that fails whenever it's handed more than
// MAX_STATEMENTS_PER_BATCH statements at once (standing in for "this many
// statements blew the CPU budget"), succeeds otherwise, and records every
// call it received so the test can assert on the actual shape of what
// happened -- not just that no error escaped.
{
  const MAX_STATEMENTS_PER_BATCH = 40
  const batchCalls = []
  const fakeDb = {
    batch: async (statements) => {
      batchCalls.push(statements.length)
      if (statements.length > MAX_STATEMENTS_PER_BATCH) {
        throw new Error('D1_ERROR: D1 DB exceeded its CPU time limit and was reset.')
      }
      return statements.map(() => ({ success: true }))
    },
  }
  const statements = Array.from({ length: 300 }, (_, i) => ({ sql: 'INSERT INTO x VALUES (@i)', params: { i } }))
  const doneCalls = []
  await runD1BatchInChunks(fakeDb, statements, 300, (done, total) => { doneCalls.push([done, total]) })

  assert.ok(batchCalls.some((n) => n > MAX_STATEMENTS_PER_BATCH), 'the first attempt should be the original oversized chunk (proves it really tried the full size first, not a pre-shrunk one)')
  assert.ok(batchCalls.every((n, i) => i === 0 || n <= MAX_STATEMENTS_PER_BATCH || batchCalls.slice(0, i).some((m) => m > MAX_STATEMENTS_PER_BATCH)), 'every batch call after a failure should be a smaller retry, not a repeat of the same oversized one')
  const lastProgress = doneCalls[doneCalls.length - 1]
  assert.deepStrictEqual(lastProgress, [300, 300], 'progress callback should still reach 300/300 even though the run included failed-then-split sub-batches')
  console.log('PASS runD1BatchInChunks recovers from an over-budget batch by adaptively splitting it, instead of failing the whole import')
}

// A chunk that fails no matter how small it gets (a real, non-CPU-budget
// error) must still propagate -- the splitting logic should not silently
// swallow genuine failures.
{
  const fakeDb = { batch: async () => { throw new Error('D1_ERROR: UNIQUE constraint failed: products.barcode') } }
  await assert.rejects(
    () => runD1BatchInChunks(fakeDb, [{ sql: 'x', params: {} }, { sql: 'y', params: {} }]),
    /UNIQUE constraint failed/,
    'a genuine (non-recoverable) D1 error must still propagate, not be silently absorbed by the retry/split logic',
  )
  console.log('PASS runD1BatchInChunks still propagates a genuine (non-CPU-budget) D1 error')
}

// The other backend's errors carry a code instead of D1's wording: a chunk that is too large or ran out of transaction
// time is halved, and a lost answer never is (the first half could apply twice).
{
  const sqlError = (code, message) => Object.assign(new Error(message), { name: 'SqlError', code })
  const run = async (error) => {
    const sizes = []
    const fakeDb = { batch: async (statements) => { sizes.push(statements.length); if (statements.length > 1) throw error; return [{ success: true }] } }
    const statements = [{ sql: 'x', params: {} }, { sql: 'y', params: {} }]
    const failure = await runD1BatchInChunks(fakeDb, statements, 2).then(() => null, (thrown) => thrown)
    return { sizes, failure }
  }
  for (const error of [sqlError('too_large', 'libsql: the request is too large (HTTP 413)'), sqlError('unknown', 'SQLite error: Transaction timed-out')]) {
    assert.deepStrictEqual(await run(error), { sizes: [2, 1, 1], failure: null }, `split on ${error.code}`)
  }
  for (const error of [sqlError('outcome_unknown', 'the wait limit passed; the transaction timed out, too large'), sqlError('constraint', 'SQLite error: UNIQUE constraint failed: t.v')]) {
    assert.deepStrictEqual(await run(error), { sizes: [2], failure: error }, `never split on ${error.code}`)
  }
  console.log('PASS a chunk too large or out of transaction time on the other backend is halved; an unknown outcome is not')
}

// This is the actual bug from the report: the job's OWN failure-recording
// write also throws (simulating D1 being momentarily unavailable right
// after the CPU-limit reset). Before the fix, this left the job stuck at
// its last real status forever with no last_error. After the fix, it
// should retry and eventually succeed.
{
  let attempts = 0
  const runCalls = []
  const fakeDb = {
    prepare: (sql) => ({
      run: async (params) => {
        attempts += 1
        runCalls.push(params)
        if (attempts < 3) throw new Error('D1_ERROR: D1 DB is temporarily unavailable')
        return { success: true }
      },
    }),
  }
  await markJobFailed(fakeDb, 'job-123', 'D1_ERROR: D1 DB exceeded its CPU time limit and was reset.')
  assert.strictEqual(attempts, 3, 'markJobFailed should retry the status-write until it succeeds (here, on the 3rd attempt)')
  assert.strictEqual(runCalls[runCalls.length - 1].id, 'job-123')
  assert.ok(runCalls[runCalls.length - 1].error.includes('CPU time limit'), 'the real error message should still be recorded once the write succeeds')
  console.log('PASS markJobFailed retries the failure-recording write instead of leaving a job silently stuck')
}

// And if it's STILL failing after all retries (D1 genuinely down), it must
// not throw out of markJobFailed itself -- the caller (runImportApply's
// catch block) is already inside error handling; a second uncaught throw
// there would replace the real error and crash the queue consumer instead
// of just logging and moving on.
{
  const fakeDb = { prepare: () => ({ run: async () => { throw new Error('D1_ERROR: still down') } }) }
  await markJobFailed(fakeDb, 'job-456', 'original failure') // must resolve, not reject
  console.log('PASS markJobFailed does not throw even if every retry fails (logs and returns instead)')
}

// -- Restart-from-scratch fix: isFreshImportRun. Reproduces the actual bug
// -- a transient error mid-run (markJobFailed flips status to 'failed'
// before re-throwing) followed by Cloudflare's own message.retry()
// redelivery must be treated as a RESUME, not a new run, or chunk_cursor
// gets wiped back to 0 and every already-classified/applied row is lost.
{
  const { isFreshImportRun } = moduleObj.exports
  assert.strictEqual(typeof isFreshImportRun, 'function', 'isFreshImportRun should be exported from importEngine.ts')

  assert.strictEqual(isFreshImportRun('queued', 'analyzing'), true, 'a fresh POST /:id/start or /:id/retry (status=queued) must reset chunk state')
  assert.strictEqual(isFreshImportRun('analyzing', 'analyzing'), false, 'the phase\'s own self-continuation (status already analyzing) must resume, not reset')
  assert.strictEqual(isFreshImportRun('applying', 'applying'), false, 'the phase\'s own self-continuation (status already applying) must resume, not reset')
  assert.strictEqual(
    isFreshImportRun('failed', 'analyzing'),
    false,
    'THE BUG: a transient-error retry (markJobFailed already set status=failed, then message.retry() redelivered the same message) must resume from chunk_cursor, not be treated as a new run and wipe it back to 0',
  )
  assert.strictEqual(
    isFreshImportRun('failed', 'applying'),
    false,
    'same fix, apply phase',
  )
  console.log('PASS isFreshImportRun resumes after a transient-error retry instead of restarting the whole phase from scratch')
}

// -- classifyProducts: special-price/discount/out-of-stock-threshold/expiry
// field population (Track F parity, value-level -- companion to the
// source-text REQUIRED_PRODUCT_WRITE_COLUMNS check above). That earlier
// check only confirms the INSERT/UPDATE SQL *names* these columns; it does
// NOT confirm classifyProducts' `data` object actually carries a value for
// any of them. It didn't: a live run with every one of these fields set on
// the CSV row produced a `data` object missing all of them (confirmed
// directly, not just inferred), so the source-text check passed while every
// real import silently dropped special pricing, discounts, out-of-stock
// threshold, and expiry tracking -- exactly the bug this session's fix
// closes for real. Real transpiled classifyProducts against a small
// in-memory fake D1 that dispatches on the SQL text (unlike
// classifyContacts' single-`all()` fake above, classifyProducts makes three
// distinct SELECTs -- import_job_files, products, branches -- in one call).
{
  const { classifyProducts } = moduleObj.exports
  assert.strictEqual(typeof classifyProducts, 'function', 'classifyProducts should be exported from importEngine.ts')

  const makeFakeProductsDb = (existingProducts = [], branches = [{ id: 1, name: 'Shop', is_default: 1 }]) => ({
    prepare: (sql) => ({
      all: async () => {
        if (/FROM import_job_files/.test(sql)) return []
        if (/FROM products/.test(sql)) return existingProducts.map(product => ({ is_active: 1, ...product }))
        if (/FROM branches/.test(sql)) return branches
        return []
      },
    }),
  })
  const row = (fields, rowNumber) => ({ _rowNumber: rowNumber, ...fields })
  const noImages = new Map() // skips computeImportImageMatch entirely -- not under test here

  // 1) Every field explicitly set on the row -- each must reach `data` with
  // the right type (numbers actually numeric, the flag actually 0/1), not
  // just survive as an uninspected passthrough string.
  {
    const db = makeFakeProductsDb([])
    const results = await classifyProducts(db, [row({
      name: 'Widget', selling_price_usd: '10', cost_price_usd: '5',
      wholesale_price_usd: '8', out_of_stock_threshold: '2',
      discount_enabled: 'true', discount_type: 'percent', discount_percent: '15',
      discount_amount_usd: '0', discount_amount_khr: '0',
      discount_label: 'Sale', discount_badge_color: '#00ff00',
      discount_starts_at: '2026-08-01', discount_ends_at: '2026-09-01',
      expiry_date: '2027-01-01', expiry_alert_days: '45',
    }, 1)], 'job-1', null, noImages)
    const d = results[0].data
    assert.strictEqual(d.wholesale_price_usd, 8)
    assert.strictEqual(d.out_of_stock_threshold, 2)
    assert.strictEqual(d.discount_enabled, 1)
    assert.strictEqual(d.discount_type, 'percent')
    assert.strictEqual(d.discount_percent, 15)
    assert.strictEqual(d.discount_label, 'Sale')
    assert.strictEqual(d.discount_badge_color, '#00ff00')
    assert.strictEqual(d.discount_starts_at, '2026-08-01')
    assert.strictEqual(d.discount_ends_at, '2026-09-01')
    assert.strictEqual(d.expiry_date, '2027-01-01')
    assert.strictEqual(d.expiry_alert_days, 45)
  }

  // Wholesale price (products.wholesale_price_usd/khr -- migration 0111
  // moved the tier off the dead special_price_* columns). Four things this
  // guards, all reported bugs or the ruling itself:
  //   1. the canonical `wholesale_price_*` header is read,
  //   2. the LEGACY `vip_price_*` header lands in wholesale (that column
  //      always held wholesale numbers, so an old "VIP" sheet is a
  //      wholesale sheet and must not be dropped on the floor),
  //   3. so does the even older `special_price_*` header, and an explicit
  //      `wholesale_price_*` wins over both when a file carries them, and
  //   4. a BLANK value defaults to 0, never the selling price.
  {
    const db = makeFakeProductsDb([])
    const [viaWholesale, viaVip, viaLegacy, viaBoth, blank] = await classifyProducts(db, [
      row({ name: 'Wholesale New', selling_price_usd: '12', wholesale_price_usd: '9' }, 1),
      row({ name: 'Vip Legacy', selling_price_usd: '12', vip_price_usd: '8' }, 2),
      row({ name: 'Special Legacy', selling_price_usd: '12', special_price_usd: '7' }, 3),
      row({ name: 'Both Headers', selling_price_usd: '12', wholesale_price_usd: '9', vip_price_usd: '8', special_price_usd: '7' }, 4),
      row({ name: 'Wholesale Blank', selling_price_usd: '12' }, 5),
    ], 'job-wholesale', null, noImages)
    assert.strictEqual(viaWholesale.data.wholesale_price_usd, 9, 'the canonical wholesale_price_usd header must be read into wholesale_price_usd')
    assert.strictEqual(viaVip.data.wholesale_price_usd, 8, 'the legacy vip_price_usd header must land in wholesale_price_usd')
    assert.strictEqual(viaLegacy.data.wholesale_price_usd, 7, 'the legacy special_price_usd header must land in wholesale_price_usd')
    assert.strictEqual(viaBoth.data.wholesale_price_usd, 9, 'an explicit wholesale_price_usd header wins over both legacy spellings')
    assert.strictEqual(blank.data.wholesale_price_usd, 0, 'a row with no wholesale price stores 0, not the selling price (12)')
    assert.ok(!('special_price_usd' in viaLegacy.data), 'the dead special_price_usd column must never be written again')
  }

  // 2) Nothing set beyond the required fields -- every default must match
  // both the products schema default (0001_init.sql) AND
  // frontend/productImportPlanner.ts's normalizeProductImportRow, so a CSV
  // row that omits a column behaves the same as one created through the
  // manual Add Product form.
  {
    const db = makeFakeProductsDb([])
    const results = await classifyProducts(db, [row({ name: 'Bare Product', selling_price_usd: '20' }, 1)], 'job-2', null, noImages)
    const d = results[0].data
    assert.strictEqual(d.wholesale_price_usd, 0, 'wholesale price with no CSV value defaults to 0, NOT the selling price -- defaulting to selling silently set the discounted tier = selling on every row and the edit form then wrote it back, destroying real wholesale prices')
    assert.strictEqual(d.out_of_stock_threshold, 0)
    assert.strictEqual(d.discount_enabled, 0)
    assert.strictEqual(d.discount_type, 'percent')
    assert.strictEqual(d.discount_percent, 0)
    // normalizeImportMoney's roundUpToDecimals can return -0 for a
    // fallback/zero input (pre-existing float quirk, unrelated to this
    // session's fix) -- assert.strictEqual uses Object.is and treats -0 as
    // distinct from 0, so use === here, which (correctly, for this purpose)
    // does not.
    assert.ok(d.discount_amount_usd === 0, `discount_amount_usd should default to 0, got ${d.discount_amount_usd}`)
    assert.ok(d.discount_amount_khr === 0, `discount_amount_khr should default to 0, got ${d.discount_amount_khr}`)
    assert.strictEqual(d.discount_label, null)
    assert.strictEqual(d.discount_badge_color, '#e11d48')
    assert.strictEqual(d.discount_starts_at, null)
    assert.strictEqual(d.discount_ends_at, null)
    assert.strictEqual(d.expiry_date, null)
    assert.strictEqual(d.expiry_alert_days, 30)
  }

  // 3) discount_type isn't given, but a discount_amount is -- infers
  // 'fixed' rather than defaulting blindly to 'percent' (mirrors
  // normalizeProductImportRow's own inference rule).
  {
    const db = makeFakeProductsDb([])
    const results = await classifyProducts(db, [row({ name: 'Fixed Discount Item', selling_price_usd: '20', discount_amount_usd: '3' }, 1)], 'job-3', null, noImages)
    assert.strictEqual(results[0].data.discount_type, 'fixed')
  }

  console.log('PASS classifyProducts actually populates special-price/discount/out-of-stock-threshold/expiry fields on `data` (Track F parity, value-level) -- explicit values, schema/manual-form-matching defaults, and discount_type inference all confirmed')
}

// -- classifyProducts: reviewer-chosen per-row mode (`_action` CSV column
// -> ImportRowResult.plannedMode), and the 'skip_row' fix from this
// session. This is genuinely new coverage, not a Track F-style regression
// guard -- the plannedMode branch (added a prior session, per
// importEngine.ts's own file-header note) had zero test coverage before
// this, on the exact "silently wrong write to a live products table" axis
// that file's header explicitly warns about taking shortcuts on.
{
  const { classifyProducts } = moduleObj.exports
  const makeFakeProductsDb = (existingProducts = [], branches = [{ id: 1, name: 'Shop', is_default: 1 }]) => ({
    prepare: (sql) => ({
      all: async () => {
        if (/FROM import_job_files/.test(sql)) return []
        if (/FROM products/.test(sql)) return existingProducts.map(product => ({ is_active: 1, ...product }))
        if (/FROM branches/.test(sql)) return branches
        return []
      },
    }),
  })
  const row = (fields, rowNumber) => ({ _rowNumber: rowNumber, ...fields })
  const noImages = new Map()
  const existingMatch = { id: 42, sku: 'SKU-1', barcode: null, name: 'Existing Widget', cost_price_usd: 5, cost_price_khr: null, selling_price_usd: 10, selling_price_khr: null }

  // 1) A matched row (same sku) requesting each of the three real modes
  // gets that exact plannedMode, and stays classified as an 'update'.
  for (const mode of ['merge_stock', 'override_add', 'override_replace']) {
    const db = makeFakeProductsDb([existingMatch])
    const results = await classifyProducts(db, [row({ name: 'Existing Widget', sku: 'SKU-1', cost_price_usd: '5', selling_price_usd: '10', _action: mode }, 1)], 'job-mode', null, noImages)
    assert.strictEqual(results[0].action, 'update', `${mode}: matched row should classify as update`)
    assert.strictEqual(results[0].plannedMode, mode, `${mode}: plannedMode should be honored on a matched row`)
  }

  // 2) Same _action values, but nothing in the DB matches this row -- the
  // row creates a new product, and plannedMode must NOT carry over (the
  // three modes are inherently about reconciling with something that
  // already exists; ImportRowResult's own doc comment on plannedMode says
  // this explicitly).
  {
    const db = makeFakeProductsDb([])
    const results = await classifyProducts(db, [row({ name: 'Brand New Item', selling_price_usd: '10', _action: 'merge_stock' }, 1)], 'job-nomatch', null, noImages)
    assert.strictEqual(results[0].action, 'create')
    assert.strictEqual(results[0].plannedMode, undefined, 'plannedMode must not apply to a create row even if `_action` requested one')
  }

  // 3) An `_action` this engine doesn't recognize as one of the three
  // modes (here 'create_variant' -- reviewer picked "Variant" in the UI,
  // which importEngine.ts's file header now documents as a real,
  // still-open gap) leaves plannedMode undefined -- falls through to the
  // legacy default write path, not a crash and not a silent mode switch.
  {
    const db = makeFakeProductsDb([existingMatch])
    const results = await classifyProducts(db, [row({ name: 'Existing Widget', sku: 'SKU-1', cost_price_usd: '5', selling_price_usd: '10', _action: 'create_variant' }, 1)], 'job-unrec', null, noImages)
    assert.strictEqual(results[0].action, 'update')
    assert.strictEqual(results[0].plannedMode, undefined)
  }

  // 4) 'skip_row' -- the bug fixed this session. Before the fix, this fell
  // through to the same legacy path as case 3 above (an ordinary update
  // applied, reviewer's Skip choice silently dropped). Must now classify
  // as a real 'skip', on both a matched row (existingId populated, so a
  // skipped row's identity is still visible to the reviewer) and an
  // unmatched one (existingId null) -- runImportApply's `actionable`
  // filter only keeps 'create'/'update', so anything reaching 'skip' here
  // is guaranteed to never reach a write statement.
  {
    const db = makeFakeProductsDb([existingMatch])
    const results = await classifyProducts(db, [row({ name: 'Existing Widget', sku: 'SKU-1', cost_price_usd: '5', selling_price_usd: '10', _action: 'skip_row' }, 1)], 'job-skip-matched', null, noImages)
    assert.strictEqual(results[0].action, 'skip', 'a row marked skip_row on a matched product must classify as skip, not update')
    assert.strictEqual(results[0].existingId, 42)
  }
  {
    const db = makeFakeProductsDb([])
    const results = await classifyProducts(db, [row({ name: 'Never Created', selling_price_usd: '10', _action: 'skip_row' }, 1)], 'job-skip-unmatched', null, noImages)
    assert.strictEqual(results[0].action, 'skip', 'a row marked skip_row with no match must classify as skip, not create')
    assert.strictEqual(results[0].existingId, null)
  }

  {
    const db = makeFakeProductsDb([existingMatch])
    const [receipt] = await classifyProducts(db, [row({ name: 'Existing Widget', sku: 'SKU-1', cost_price_usd: '3', selling_price_usd: '10', _action: 'merge_stock' }, 1)], 'job-own-receipt-cost', null, noImages)
    assert.equal(receipt.data.__receiptCostUsd, 3, 'receipt retains raw entered price even when product identity fields are merged')
    const [blank] = await classifyProducts(db, [row({ name: 'Existing Widget', sku: 'SKU-1', cost_price_usd: '', _action: 'merge_stock' }, 1)], 'job-blank-receipt-cost', null, noImages)
    assert.equal(blank.data.__receiptCostUsd, null, 'blank receipt never borrows existing catalog price')
  }
  console.log('PASS classifyProducts plannedMode: merge_stock/override_add/override_replace honored only on a matched row, unrecognized `_action` values fall through safely, and skip_row (fixed this session) genuinely skips instead of silently applying')
}

// -- classifyProducts: batch/date column consolidation (Aug 24 2026,
// explicit user direction). The template used to ship two separate
// optional columns -- `batch` (a free-typed label that was silently
// ignored -- lot_code was always derived from `date`, never from
// whatever text was in `batch`) and `date` (the actual received date).
// Now there is one column, `batch(mm/dd/yyyy)`, whose value IS the
// received date; `batch`/`date`/`received_date` stay accepted as
// fallbacks so an older CSV isn't broken by the rename. dateToBatchCode
// itself (batchCode.ts, exercised indirectly here since classifyProducts
// calls it for lot_code) also switched from all-numeric MMDDYYYY to a
// month-abbreviation MMMDDYYYY code this same session.
{
  const { classifyProducts } = moduleObj.exports
  const { dateToBatchCode } = batchCodeModuleObj.exports

  const makeFakeProductsDb = (existingProducts = [], branches = [{ id: 1, name: 'Shop', is_default: 1 }], batches = []) => ({
    prepare: (sql) => ({
      all: async () => {
        if (/FROM import_job_files/.test(sql)) return []
        if (/FROM product_batches/.test(sql)) return batches
        if (/FROM products/.test(sql)) return existingProducts.map(product => ({ is_active: 1, ...product }))
        if (/FROM branches/.test(sql)) return branches
        return []
      },
    }),
  })
  const row = (fields, rowNumber) => ({ _rowNumber: rowNumber, ...fields })
  const noImages = new Map()

  // dateToBatchCode itself: new month-abbreviation format.
  assert.strictEqual(dateToBatchCode('08/24/2026'), '08242026', 'dateToBatchCode renders numeric MMDDYYYY again (Part 388 reversal of the Aug-24 month-abbreviation form)')
  assert.strictEqual(dateToBatchCode('8/2/2026'), '08022026', 'single-digit month/day still zero-pad')
  assert.strictEqual(dateToBatchCode('2026-01-05'), '01052026', 'an ISO-shaped input (e.g. from received_date) resolves to the right numeric month')

  // The new consolidated column, `batch(mm/dd/yyyy)`, is read as the
  // received date and drives lot_code.
  {
    const db = makeFakeProductsDb([])
    const results = await classifyProducts(db, [row({ name: 'New Column Item', selling_price_usd: '10', 'batch(mm/dd/yyyy)': '08/24/2026' }, 1)], 'job-batch-col', null, noImages)
    const d = results[0].data
    // Stored as ISO, not the typed mm/dd/yyyy display string: received_at
    // is compared/sorted/grouped with SQL date functions, and the verbatim
    // slash form put 6,031 unqueryable dates into production (fixed with
    // migration 0077; this pins the parse-time normalization).
    assert.strictEqual(d.received_date, '2026-08-24')
    assert.strictEqual(d.lot_code, '08242026')
  }

  // Old `batch` and `date` columns still work as fallbacks (in that
  // order) for an existing hand-built or previously-downloaded CSV.
  {
    const db = makeFakeProductsDb([])
    const results = await classifyProducts(db, [row({ name: 'Old Batch Column', selling_price_usd: '10', batch: '01/15/2026' }, 1)], 'job-old-batch', null, noImages)
    assert.strictEqual(results[0].data.lot_code, '01152026', 'the old `batch` column should still be read as a date fallback')
  }
  {
    const db = makeFakeProductsDb([])
    const results = await classifyProducts(db, [row({ name: 'Old Date Column', selling_price_usd: '10', date: '03/10/2026' }, 1)], 'job-old-date', null, noImages)
    assert.strictEqual(results[0].data.lot_code, '03102026', 'the old `date` column should still be read as a date fallback')
  }

  // Sep 6 2026 (a2 datefmt): the warning guard used to RE-READ the cell with
  // normalizeToIsoDate's bare default (month-first) instead of the order its
  // own header dictates, so a row read correctly at line 1484 was still
  // reported unreadable a few lines later. `batch(dd/mm/yyyy)` is the header
  // the downloaded template ships, so this fired on the default path. 25 is
  // the discriminating day: month-first cannot read it at all, day-first can.
  {
    const db = makeFakeProductsDb([])
    const results = await classifyProducts(db, [row({ name: 'Day First Column', selling_price_usd: '10', 'batch(dd/mm/yyyy)': '25/12/2026' }, 1)], 'job-dayfirst-ok', null, noImages)
    assert.strictEqual(results[0].data.received_date, '2026-12-25', 'the day-first header is read day-first')
    assert.strictEqual(results[0].data.lot_code, '12252026', 'the lot code identifier stays MMDDYYYY')
    assert.ok(
      !(results[0].warnings || []).some((w) => w.kind === 'unreadable_batch_date'),
      "a cell the column's own order reads cleanly must not be reported unreadable (and it was NOT received as today)",
    )
  }

  // Positive control for the assertion above: a guard that was simply deleted
  // would also stop warning. A cell that is unreadable under its OWN order
  // must still warn, and the message must name that order.
  {
    const db = makeFakeProductsDb([])
    const results = await classifyProducts(db, [row({ name: 'Unreadable Day First', selling_price_usd: '10', 'batch(dd/mm/yyyy)': '31/31/2026' }, 1)], 'job-dayfirst-bad', null, noImages)
    const warning = (results[0].warnings || []).find((w) => w.kind === 'unreadable_batch_date')
    assert.ok(warning, 'a genuinely unreadable cell still warns')
    assert.ok(warning.message.includes('batch(dd/mm/yyyy)'), `the warning names the header it read: ${warning.message}`)
  }

  // The mirror case, which is why the order cannot simply be flipped: under
  // the month-first header the SAME 25/12/2026 really is unreadable. One
  // cell, two headers, two opposite verdicts.
  {
    const db = makeFakeProductsDb([])
    const results = await classifyProducts(db, [row({ name: 'Month First Column', selling_price_usd: '10', 'batch(mm/dd/yyyy)': '25/12/2026' }, 1)], 'job-monthfirst-bad', null, noImages)
    const warning = (results[0].warnings || []).find((w) => w.kind === 'unreadable_batch_date')
    assert.ok(warning, 'month-first cannot read 25 as a month, so this one really is unreadable')
    assert.ok(warning.message.includes('batch(mm/dd/yyyy)'), `the warning names the header it read: ${warning.message}`)
  }

  // A blank/missing column still means "received now" -- unchanged
  // behavior, just confirming the new column name didn't break the
  // existing default.
  {
    const db = makeFakeProductsDb([])
    const results = await classifyProducts(db, [row({ name: 'No Date At All', selling_price_usd: '10' }, 1)], 'job-no-date', null, noImages)
    assert.ok(results[0].data.received_date, 'a row with no date column at all should still default received_date to today, not blank')
    assert.ok(results[0].data.lot_code, 'lot_code should still be derived from the defaulted received_date')
  }

  // The default is the Cambodia business day (UTC+7), not the UTC date: 17:30 UTC on the 20th is 00:30 on the 21st
  // in Phnom Penh (security audit P2 dates). On the base the row read 2026-10-20.
  {
    const RealDate = Date
    const frozen = RealDate.UTC(2026, 9, 20, 17, 30, 0)
    globalThis.Date = class extends RealDate { constructor(...args) { if (args.length) super(...args); else super(frozen) } static now() { return frozen } }
    try {
      const db = makeFakeProductsDb([])
      const results = await classifyProducts(db, [row({ name: 'Cambodia Midnight', selling_price_usd: '10' }, 1)], 'job-business-day', null, noImages)
      assert.strictEqual(results[0].data.received_date, '2026-10-21', 'a row without a date is received on the business day')
      assert.strictEqual(results[0].data.lot_code, dateToBatchCode('2026-10-21'), 'and its lot code names that day')
    } finally { globalThis.Date = RealDate }
  }

  // Which product receives a receipt must be decided by evidence or by age,
  // never by iteration order. Since Sep 4 2026 two same-name+barcode rows
  // are exact duplicates awaiting a merge rather than two child rows, so a
  // row naming them is received by the oldest instead of being refused --
  // refusing would block restocks on precisely the products the new rule
  // exists to heal. One evidenced lot owner still wins outright.
  {
    const existingProducts = [
      { id: 11, name: 'Batch Serum', sku: 'SERUM-A', barcode: 'BC-11', cost_price_usd: 1, cost_price_khr: 0, selling_price_usd: 5, selling_price_khr: 0, special_price_usd: 0, special_price_khr: 0, is_active: 1 },
      { id: 12, name: 'Batch Serum', sku: 'SERUM-B', barcode: 'BC-11', cost_price_usd: 2, cost_price_khr: 0, selling_price_usd: 6, selling_price_khr: 0, special_price_usd: 0, special_price_khr: 0, is_active: 1 },
    ]
    const incoming = row({ name: 'Batch Serum', barcode: 'BC-11', cost_price_usd: '3', selling_price_usd: '7', 'batch(mm/dd/yyyy)': '09/01/2026' }, 1)
    const ambiguous = await classifyProducts(
      makeFakeProductsDb(existingProducts, undefined, [
        { variant_product_id: 11, lot_code: '09012026' },
        { variant_product_id: 12, lot_code: '09012026' },
      ]),
      [incoming], 'job-ambiguous-batch', null, noImages,
    )
    assert.strictEqual(ambiguous[0].action, 'update', 'two owners of one active batch no longer block the row')
    assert.strictEqual(ambiguous[0].existingId, 11, 'with the lot evidence tied, the OLDEST duplicate receives it')
    assert.strictEqual(ambiguous[0].plannedMode, 'merge_stock', 'and it is a receipt: it adds stock, it does not restate the catalog')

    // Deterministic, not order-dependent: the same product wins when the
    // candidates arrive the other way round.
    const reversed = await classifyProducts(
      makeFakeProductsDb(existingProducts.slice().reverse(), undefined, [
        { variant_product_id: 12, lot_code: '09012026' },
        { variant_product_id: 11, lot_code: '09012026' },
      ]),
      [incoming], 'job-ambiguous-batch-reversed', null, noImages,
    )
    assert.strictEqual(reversed[0].existingId, 11, 'candidate order must not change who receives the row')

    const unique = await classifyProducts(
      makeFakeProductsDb(existingProducts, undefined, [{ variant_product_id: 11, lot_code: '09012026' }]),
      [incoming], 'job-unique-batch', null, noImages,
    )
    assert.strictEqual(unique[0].action, 'update', 'one evidenced batch owner may receive the row')
    assert.strictEqual(unique[0].existingId, 11)
    assert.strictEqual(unique[0].plannedMode, 'merge_stock', 'same-batch receipt must not replace catalog cost/details')
  }

  {
    const baseRow = row({ name: 'Branch Guard Product', sku: 'BG-1', stock_quantity: 1 }, 1)
    const unknown = await classifyProducts(makeFakeProductsDb([], [{ id: 1, name: 'Shop', is_default: 1, is_active: 1 }]), [{ ...baseRow, branch: 'New Branch' }], 'job-branch-unknown', null, noImages)
    assert.strictEqual(unknown[0].action, 'error', 'product import must leave an unknown branch for review')
    assert.match(unknown[0].message, /New Branch/)
    assert.strictEqual(unknown[0].data.branch_name_pending, undefined)

    const warehouse = await classifyProducts(makeFakeProductsDb([], [{ id: 2, name: 'Warehouse', is_default: 1, is_active: 1 }]), [{ ...baseRow, branch: ' warehouse ' }], 'job-branch-warehouse', null, noImages)
    assert.strictEqual(warehouse[0].action, 'create')
    assert.strictEqual(warehouse[0].data.branch_id, 2)

    const ambiguous = await classifyProducts(makeFakeProductsDb([], [
      { id: 1, name: 'Shop', is_default: 1, is_active: 1 },
      { id: 2, name: ' shop ', is_default: 0, is_active: 1 },
    ]), [{ ...baseRow, branch: 'Shop' }], 'job-branch-ambiguous', null, noImages)
    assert.strictEqual(ambiguous[0].action, 'error', 'duplicate canonical branch identity must never resolve by row order')

    const blank = await classifyProducts(makeFakeProductsDb([], [{ id: 1, name: 'Shop', is_default: 1, is_active: 1 }]), [baseRow], 'job-branch-default', null, noImages)
    assert.strictEqual(blank[0].action, 'create')
    assert.strictEqual(blank[0].data.branch_id, 1)

    const blankWithDuplicateRole = await classifyProducts(makeFakeProductsDb([], [
      { id: 1, name: 'Shop', is_default: 1, is_active: 1 },
      { id: 2, name: ' shop ', is_default: 0, is_active: 1 },
    ]), [baseRow], 'job-branch-default-ambiguous', null, noImages)
    assert.strictEqual(blankWithDuplicateRole[0].action, 'error', 'blank input cannot bypass canonical-role uniqueness through the default row')
  }

  console.log('PASS classifyProducts reads batch dates, applies the one-owner same-batch receipt exception, blocks ambiguous batch ownership, and resolves only canonical branches')
}

// Inventory movements share the canonical branch rule. Unknown names stay
// review errors, blank uses one canonical default, and Warehouse remains a
// valid stock location.
{
  const { classifyInventory, validateResolvedImportBranches, inventoryMovementCostSnapshot, applyAnalyzedInventoryCostSnapshots } = moduleObj.exports
  const product = { id: 1, sku: 'INV-1', barcode: 'BC-INV-1', name: 'Inventory Item', stock_quantity: 4, cost_price_usd: 1, cost_price_khr: 0 }
  // Remove / Set rows are judged against the resolved branch's own stock (AL-STOCK B): the branch holds 4, the
  // product's whole stock, so a Remove of 2 is an actionable row.
  const makeDb = (branches) => ({
    prepare: (sql) => ({ all: async () => String(sql).includes('FROM products') ? [{ is_active: 1, ...product }]
      : String(sql).includes('FROM branches') ? branches
        : String(sql).includes('JOIN branch_stock') ? branches.map((branch) => ({ product_id: product.id, branch_id: branch.id, quantity: 4 }))
          : [] }),
  })
  const input = (branch) => [{ _rowNumber: 1, sku: 'INV-1', quantity: 2, unit_cost_usd: '1', ...(branch === undefined ? {} : { branch }) }]

  const unknown = await classifyInventory(makeDb([{ id: 1, name: 'Shop', is_default: 1, is_active: 1 }]), input('New Branch'), 'add')
  assert.strictEqual(unknown[0].action, 'error')
  assert.match(unknown[0].message, /New Branch/)
  assert.strictEqual(unknown[0].data.branch_name_pending, undefined)

  const warehouse = await classifyInventory(makeDb([{ id: 2, name: 'Warehouse', is_default: 1, is_active: 1 }]), input('WAREHOUSE'), 'add')
  assert.strictEqual(warehouse[0].action, 'create')
  assert.strictEqual(warehouse[0].data.branch_id, 2)

  const blank = await classifyInventory(makeDb([{ id: 1, name: 'Shop', is_default: 1, is_active: 1 }]), input(undefined), 'add')
  assert.strictEqual(blank[0].action, 'create')
  assert.strictEqual(blank[0].data.branch_id, 1)
  assert.strictEqual(blank[0].data.unit_cost_usd, 1, 'new receipt uses the explicit price, not catalog fallback')
  assert.strictEqual(blank[0].data.total_cost_usd, 2)
  assert.strictEqual(blank[0].data.unit_cost_khr, null)
  for (const [cost, expected] of [['', /must carry its unit cost/], ['0', /goods received free/], ['-1', /cannot be negative/], ['invalid', /unit cost/]]) {
    const [invalid] = await classifyInventory(makeDb([{ id: 1, name: 'Shop', is_default: 1, is_active: 1 }]), [{ ...input(undefined)[0], unit_cost_usd: cost }], 'add')
    assert.equal(invalid.action, 'error')
    assert.match(invalid.message, expected)
  }

  const explicitZero = await classifyInventory(
    makeDb([{ id: 1, name: 'Shop', is_default: 1, is_active: 1 }]),
    [{ ...input(undefined)[0], unit_cost_usd: '0', unit_cost_khr: '0', free_goods: 'true' }],
    'add',
  )
  assert.strictEqual(explicitZero[0].data.unit_cost_usd, 0, 'explicit zero must not fall through to the product cost')
  assert.strictEqual(explicitZero[0].data.total_cost_usd, 0)
  assert.strictEqual(explicitZero[0].data.cost_price_usd, undefined, 'receipts do not encode a manual catalog override')
  assert.equal(explicitZero[0].data.inventory_receipt_plan_version, 1)
  assert.match(explicitZero[0].data.reason, /Free goods \(no cost\)/)
  const [preciseReceipt] = await classifyInventory(makeDb([{ id: 1, name: 'Shop', is_default: 1, is_active: 1 }]),
    [{ ...input(undefined)[0], unit_cost_usd: '3.1234', date: '2026-09-20' }], 'add')
  assert.equal(preciseReceipt.data.unit_cost_usd, 3.1234)
  assert.equal(preciseReceipt.data.total_cost_usd, 6.2468)
  assert.deepEqual(applyAnalyzedInventoryCostSnapshots([preciseReceipt], new Map([[1, preciseReceipt]])), [preciseReceipt])
  const oldPlan = { ...preciseReceipt, data: { ...preciseReceipt.data } }
  delete oldPlan.data.inventory_receipt_plan_version
  assert.throws(() => applyAnalyzedInventoryCostSnapshots([preciseReceipt], new Map([[1, oldPlan]])), /older or changed receipt plan/)
  for (const changed of [{ unit_cost_usd: 3.13 }, { total_cost_usd: 99 }, { created_at: '2026-09-21T00:00:00.000Z' }]) {
    assert.throws(() => applyAnalyzedInventoryCostSnapshots([{ ...preciseReceipt, data: { ...preciseReceipt.data, ...changed } }], new Map([[1, preciseReceipt]])), /changed receipt cost or date/)
  }

  const frozen = inventoryMovementCostSnapshot({ fallbackUsd: 3.25, fallbackKhr: 13000, quantity: 4 })
  product.cost_price_usd = 99
  product.cost_price_khr = 400000
  assert.deepStrictEqual(frozen, {
    unitCostUsd: 3.25, unitCostKhr: 13000, totalCostUsd: 13, totalCostKhr: 52000,
  }, 'the planned cost remains immutable when the catalogue changes before apply')

  const remove = await classifyInventory(makeDb([{ id: 1, name: 'Shop', is_default: 1, is_active: 1 }]), input(undefined), 'remove')
  assert.strictEqual(remove[0].data.unit_cost_usd, null, 'a removal is never priced at the catalogue cost (99): the lots it drains value it at apply')
  assert.strictEqual(remove[0].data.total_cost_usd, null)

  const reviewed = { ...remove[0], data: { ...remove[0].data, unit_cost_usd: 1, unit_cost_khr: 0, total_cost_usd: 2, total_cost_khr: 0 } }
  const reclassifiedAtApply = { ...remove[0], data: { ...remove[0].data, unit_cost_usd: 99, unit_cost_khr: 400000, total_cost_usd: 198, total_cost_khr: 800000 } }
  const applied = applyAnalyzedInventoryCostSnapshots([reclassifiedAtApply], new Map([[1, reviewed]]))
  assert.deepStrictEqual(
    {
      unit_cost_usd: applied[0].data.unit_cost_usd,
      unit_cost_khr: applied[0].data.unit_cost_khr,
      total_cost_usd: applied[0].data.total_cost_usd,
      total_cost_khr: applied[0].data.total_cost_khr,
    },
    { unit_cost_usd: 1, unit_cost_khr: 0, total_cost_usd: 2, total_cost_khr: 0 },
    'apply uses the analyzed immutable valuation, including zero, after a catalogue price change',
  )
  assert.throws(
    () => applyAnalyzedInventoryCostSnapshots([
      { ...reclassifiedAtApply, data: { ...reclassifiedAtApply.data, quantity: 1, signedQuantity: 1 } },
    ], new Map([[1, reviewed]])),
    /changed product, branch, direction, or quantity/,
    'a Set/action delta that changed after review must be re-analyzed instead of combining a new quantity with the old total',
  )
  assert.throws(
    () => applyAnalyzedInventoryCostSnapshots([
      { ...reclassifiedAtApply, data: { ...reclassifiedAtApply.data, product_id: 2 } },
    ], new Map([[1, reviewed]])),
    /changed product, branch, direction, or quantity/,
    'row number alone never authorizes a different product identity',
  )
  const legacyReviewed = { ...reviewed, data: { ...reviewed.data } }
  delete legacyReviewed.data.unit_cost_usd
  delete legacyReviewed.data.unit_cost_khr
  delete legacyReviewed.data.total_cost_usd
  delete legacyReviewed.data.total_cost_khr
  assert.throws(
    () => applyAnalyzedInventoryCostSnapshots([reclassifiedAtApply], new Map([[1, legacyReviewed]])),
    /no reviewed cost snapshot/,
    'a pre-snapshot analyzed row must be re-analyzed instead of taking a new current price at Apply',
  )
  assert.throws(
    () => inventoryMovementCostSnapshot({ explicitUsd: 1e308, quantity: 2 }),
    /outside the supported numeric range/,
    'overflowing totals are rejected before JSON can turn Infinity into null',
  )

  const blankWithDuplicateRole = await classifyInventory(makeDb([
    { id: 1, name: 'Shop', is_default: 1, is_active: 1 },
    { id: 2, name: ' shop ', is_default: 0, is_active: 1 },
  ]), input(undefined), 'add')
  assert.strictEqual(blankWithDuplicateRole[0].action, 'error', 'blank inventory input cannot choose an ambiguous canonical default role')

  await validateResolvedImportBranches(makeDb([{ id: 1, name: 'Shop', is_default: 1, is_active: 1 }]), blank)
  await assert.rejects(
    () => validateResolvedImportBranches(makeDb([
      { id: 1, name: 'Shop', is_default: 1, is_active: 1 },
      { id: 2, name: ' shop ', is_default: 0, is_active: 1 },
    ]), blank),
    /ambiguous/,
  )
  await assert.rejects(
    () => validateResolvedImportBranches(makeDb([{ id: 1, name: 'Shop', is_default: 1, is_active: 1 }]), [{ ...blank[0], data: { ...blank[0].data, branch_name_pending: 'Unknown' } }]),
    /unresolved branch/,
  )

  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'importEngine.ts'), 'utf8')
  assert.match(source, /INSERT INTO inventory_movements \(product_id, product_name, branch_id, branch_name, movement_type, quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, created_at, batch_id\)/, 'the movement insert carries the frozen plan costs and its lot in its own atomic row')
  const resolverBody = source.slice(source.indexOf('async function validateResolvedImportBranches'), source.indexOf('// Same-batch duplicate merge'))
  assert.ok(!/INSERT INTO branches|Main Branch|backfillBranchStockForNewBranch/.test(resolverBody), 'apply-time branch resolver must remain validation-only')
  console.log('PASS classifyInventory and apply branch validation never create unknown or synthetic branches')
}

// Inventory import row sentences carry a stable code and the values they name (13 Oct 2026). The review restates each from
// the pack key named after the code (frontend importRowText.ts), so this pins, for every sentence the classifier and the
// stock judging emit: the code, the params, that the English pack text IS the Worker's message once the params are
// substituted (the convention for every restated sentence), and that the Khmer text names the same placeholders.
{
  const { classifyInventory } = moduleObj.exports
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'importEngine.ts'), 'utf8')
  const pack = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'lang', name + '.json'), 'utf8'))
  const en = pack('en'), km = pack('km')
  const holders = (text) => [...String(text).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
  const fieldWord = { sku: 'sku', barcode: 'barcode' }
  // What the pack says for a coded row (the English; the Khmer placeholders are compared separately).
  const restate = (row, language = en, key = row.code) => {
    const params = { ...(row.params || {}) }
    if (params.field) params.field = language[fieldWord[params.field]]
    return String(language[key]).replace(/\{(\w+)\}/g, (token, name) => (Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : token))
  }
  const branches = [{ id: 1, name: 'Shop', is_default: 1, is_active: 1 }]
  const dbWith = (products, branchRows = branches, onHand = 4) => ({
    prepare: (sql) => ({ all: async () => String(sql).includes('FROM products') ? products.map((p) => ({ is_active: 1, ...p }))
      : String(sql).includes('FROM branches') ? branchRows
        : String(sql).includes('JOIN branch_stock') ? branchRows.map((branch) => ({ product_id: products[0].id, branch_id: branch.id, quantity: onHand }))
          : [] }),
  })
  const item = (id, extra = {}) => ({ id, sku: 'INV-' + id, barcode: 'BC-INV-' + id, name: 'Inventory Item ' + id, stock_quantity: 4, cost_price_usd: 1, cost_price_khr: 0, ...extra })
  const one = async (action, products, rowExtra, branchRows = branches, onHand = 4) =>
    (await classifyInventory(dbWith(products, branchRows, onHand), [{ _rowNumber: 7, quantity: 2, unit_cost_usd: '1', ...rowExtra }], action))[0]
  // [description, row, expected code, expected params, expected action]
  const cases = []
  const sharedSku = [item(1, { sku: 'DUP', name: 'Twin' }), item(2, { sku: 'DUP', name: 'Twin Two' })]
  cases.push(['nameless row matching two products by sku', await one('add', sharedSku, { sku: 'DUP' }), 'inventory_import_match_many_products', { count: 2, field: 'sku', value: 'DUP' }, 'error'])
  cases.push(['same-name duplicates by sku', await one('add', [item(1, { sku: 'DUP', name: 'Twin' }), item(2, { sku: 'DUP', name: 'Twin' })], { sku: 'DUP', name: 'Twin' }),
    'inventory_import_match_duplicate_products', { count: 2, field: 'sku', value: 'DUP' }, 'error'])
  cases.push(['sku that belongs to another name', await one('add', [item(1, { sku: 'DUP', name: 'Twin' })], { sku: 'DUP', name: 'Other' }),
    'inventory_import_match_other_name', { found: 'Twin', given: 'Other', field: 'sku', value: 'DUP' }, 'error'])
  cases.push(['barcode that belongs to another name', await one('add', [item(1, { barcode: '8851234567890', name: 'Twin' })], { barcode: '8851234567890', name: 'Other' }),
    'inventory_import_match_other_name', { found: 'Twin', given: 'Other', field: 'barcode', value: '8851234567890' }, 'error'])
  cases.push(['name that matches several products by real barcode', await one('add', [item(1, { barcode: '8850000000011', name: 'Same' }), item(2, { barcode: '8850000000028', name: 'Same' })], { name: 'Same' }),
    'inventory_import_name_matches_several', { name: 'Same' }, 'error'])
  cases.push(['product not found', await one('add', [item(1)], { sku: 'NOPE' }), 'inventory_import_product_not_found', undefined, 'error'])
  cases.push(['invalid quantity', await one('add', [item(1)], { sku: 'INV-1', quantity: 'abc' }), 'import_quantity_unreadable', { value: 'abc' }, 'error'])
  cases.push(['negative quantity', await one('add', [item(1)], { sku: 'INV-1', quantity: -3 }), 'import_quantity_negative', { value: '-3' }, 'error'])
  for (const action of ['add', 'remove', 'set', null]) cases.push([`empty quantity, ${action}`, await one(action, [item(1)], { sku: 'INV-1', quantity: '' }), 'import_quantity_blank', undefined, 'skip'])
  cases.push(['zero quantity add', await one('add', [item(1)], { sku: 'INV-1', quantity: 0 }), 'inventory_import_zero_receipt', undefined, 'skip'])
  cases.push(['zero quantity remove', await one('remove', [item(1)], { sku: 'INV-1', quantity: 0 }), 'inventory_import_zero_removal', undefined, 'skip'])
  cases.push(['zero quantity on the legacy template', await one(null, [item(1)], { sku: 'INV-1', quantity: 0 }), 'inventory_import_quantity_zero', undefined, 'error'])
  cases.push(['branch that matches nothing', await one('add', [item(1)], { sku: 'INV-1', branch: 'Nowhere' }), 'inventory_import_branch_unmatched', { branch: 'Nowhere' }, 'error'])
  cases.push(['blank branch with two canonical defaults', await one('add', [item(1)], { sku: 'INV-1' }, [{ id: 1, name: 'Shop', is_default: 1, is_active: 1 }, { id: 2, name: ' shop ', is_default: 0, is_active: 1 }]),
    'inventory_import_branch_required', undefined, 'error'])
  // Stock judging (AL-STOCK B): the branch holds 4.
  cases.push(['remove more than the branch holds', await one('remove', [item(1)], { sku: 'INV-1', quantity: 6 }), 'import_insufficient_branch_stock', { onHand: 4, branch: 'Shop', quantity: 6 }, 'error'])
  cases.push(['set to the count it already has', await one('set', [item(1)], { sku: 'INV-1', quantity: 4 }), 'inventory_import_already_at_count', { quantity: 4 }, 'skip'])
  const counted = await classifyInventory(dbWith([item(1)]), [{ _rowNumber: 3, sku: 'INV-1', quantity: 9 }, { _rowNumber: 8, sku: 'INV-1', quantity: 2 }], 'set')
  cases.push(['second count of the same product and branch', counted[1], 'import_duplicate_count_row', { row: 3, branch: 'Shop' }, 'error'])
  const ruleKeys = new Set()
  for (const [what, row, code, params, action] of cases) {
    assert.strictEqual(row.action, action, what + ': action')
    assert.strictEqual(row.code, code, what + ': code')
    assert.deepStrictEqual(row.params, params, what + ': params')
    assert.ok(en[code] && km[code], what + ': both packs carry the key named after the code')
    assert.strictEqual(restate(row), row.message, what + ': the English pack text with the params substituted IS the Worker message')
    assert.deepStrictEqual(holders(km[code]), holders(en[code]), what + ': the Khmer sentence names the same placeholders')
    assert.ok(/[ក-៿]/.test(km[code]) && km[code] !== en[code], what + ': the Khmer text is Khmer')
    for (const name of holders(en[code])) assert.ok(params && Object.prototype.hasOwnProperty.call(params, name), what + ': ' + name + ' is a param the Worker sends')
    ruleKeys.add(code)
  }
  // The apply-time sentence (planInventoryImportStockGroups) is the same code with the earlier-rows wording; its
  // placeholders are pinned here, the rows themselves by test-al-stock-b-native.cjs (B9 / B11).
  for (const key of ['import_insufficient_branch_stock_after_rows', 'import_mixed_direction_rows']) {
    assert.ok(en[key] && km[key], key + ' in both packs')
    assert.deepStrictEqual(holders(km[key]), holders(en[key]), key + ': same placeholders in Khmer')
  }
  assert.ok(en.import_insufficient_branch_stock_after_rows.includes('after the rows before it'), 'the apply-time English names the rows before it')
  assert.ok(source.includes('after the rows before it -- cannot remove ${need}.`'), 'the Worker apply-time sentence is the pack English')
  assert.ok(ruleKeys.size >= 15, 'every coded sentence of the family was exercised')
  console.log('PASS inventory import rows: stable codes, params, English pack parity and Khmer placeholders for the whole family')
}

// -- buildErrorsCsv (GET /api/import-jobs/:id/errors.csv): the file name of a ZIP entry and the message that quotes it come
// from the uploaded file, and the CSV is opened in Excel, which evaluates a cell that starts with = + - @ (or a tab / CR) even
// when it is quoted. Every cell of the file gets the leading single quote frontend/src/utils/csv.ts escapeCsvValue uses.
{
  const { buildErrorsCsv } = moduleObj.exports
  const FORMULAS = ['=1+1', '+SUM(A1:A9)', '-2+3', '@SUM(1,1)', '\t=1+1', '\r=1+1', '=HYPERLINK("http://example.test/x","click")']
  const stored = [
    { row_number: 1, file_name: '=1+1', code: 'import_file_skipped', message: '=1+1' },
    ...FORMULAS.map((value, index) => ({ row_number: index + 2, file_name: value, code: 'bad_row', message: `x ${value}` })),
    ...FORMULAS.map((value, index) => ({ row_number: index + 20, file_name: `safe-${index}.csv`, code: value, message: value })),
    { row_number: 40, file_name: 'products.csv', code: 'bad_row', message: 'Row 3: price "9,5" is not a number' },
    { row_number: 41, file_name: null, code: 'bad_row', message: null },
    { row_number: 42, file_name: 'ផលិតផល.csv', code: 'bad_row', message: 'ស្តុកមិនគ្រប់' },
  ]
  dbStub.getDb = () => ({ prepare: () => ({ all: async () => stored }) })
  const csv = await buildErrorsCsv({}, 'job-formula')
  const [header, ...lines] = csv.split('\n')
  assert.strictEqual(header, 'row_number,file_name,code,message', 'the header is unchanged')
  // Every data cell is quoted; a cell can hold a CR but this fixture holds no LF, so one line is one stored row.
  const cells = (line) => [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((m) => m[1].replace(/""/g, '"'))
  const parsed = lines.map(cells)
  assert.strictEqual(parsed.length, stored.length, 'one line per stored row')
  assert.ok(parsed.every((row) => row.length === 4), 'four cells per row')
  for (const row of parsed) for (const cell of row) assert.ok(!/^[=+\-@\t\r]/.test(cell), `no cell starts with a formula character: ${JSON.stringify(cell)}`)
  // The file name AND the message of the stored row are both neutralised, by exactly one leading quote.
  assert.deepStrictEqual(parsed[0], ['1', "'=1+1", 'import_file_skipped', "'=1+1"])
  FORMULAS.forEach((value, index) => {
    assert.deepStrictEqual(parsed[index + 1], [String(index + 2), `'${value}`, 'bad_row', `x ${value}`], `file_name ${JSON.stringify(value)}`)
    assert.deepStrictEqual(parsed[index + 1 + FORMULAS.length], [String(index + 20), `safe-${index}.csv`, `'${value}`, `'${value}`], `code and message ${JSON.stringify(value)}`)
  })
  // Everything else is exactly what it was: quotes doubled, null empty, a formula character that is not first is not touched.
  assert.deepStrictEqual(parsed[parsed.length - 3], ['40', 'products.csv', 'bad_row', 'Row 3: price "9,5" is not a number'])
  assert.deepStrictEqual(parsed[parsed.length - 2], ['41', '', 'bad_row', ''])
  assert.deepStrictEqual(parsed[parsed.length - 1], ['42', 'ផលិតផល.csv', 'bad_row', 'ស្តុកមិនគ្រប់'])
  assert.ok(lines[0].startsWith(`"1","'=1+1","import_file_skipped","'=1+1"`), 'the raw line shape: every cell quoted, one apostrophe')
  console.log('PASS buildErrorsCsv neutralises formula-leading cells in every column and changes nothing else')
}

// -- classifyContacts: customer membership-number auto-assignment
// (creation-only), same-name-can't-coexist with a 'force_create' reviewer
// override (both against the existing DB and within one file), canonical
// phone conflict refusal, and membership_number -> phone+name match priority. Real transpiled
// classifyContacts against a small in-memory fake D1 (its DB touch is two
// `db.prepare(sql).all()` reads up front -- the existing table, and (for
// customers) portal_accounts.membership_id, unioned into the allocator's
// seed exactly like lib/membershipNumber.ts's own mintMembershipNumber does
// -- no writes happen at classify time, those are a separate later apply
// phase). The fake routes each query by table name in its SQL so the two
// reads can be seeded independently.
{
  const { classifyContacts } = moduleObj.exports
  assert.strictEqual(typeof classifyContacts, 'function', 'classifyContacts should be exported from importEngine.ts')

  const makeFakeDb = (existingRows, portalRows = []) => ({
    prepare: (sql) => ({ all: async () => (String(sql).includes('portal_accounts') ? portalRows : existingRows) }),
  })
  const row = (fields, rowNumber) => ({ _rowNumber: rowNumber, ...fields })
  const withDecisions = (decisionsByRowNumber) => JSON.stringify({ decisionsByRowNumber })

  // 1) Brand-new customer, no membership_number on the row -- gets one
  // auto-assigned rather than staying null.
  {
    const db = makeFakeDb([])
    const results = await classifyContacts(db, 'customers', [row({ name: 'Dara' }, 1)], null)
    assert.strictEqual(results.length, 1)
    assert.strictEqual(results[0].action, 'create')
    assert.strictEqual(results[0].data.membership_number, 'LC-00001', 'a brand-new customer gap-fills the house LC- sequence from the shared authority')
  }

  // 1a) Review B1: a file exported while a note or a name was hidden carries the mask (097 *** 822), not the value. The cell reads as
  // empty: the mask is never imported as a note or as the name of a new contact.
  {
    const db = makeFakeDb([])
    const results = await classifyContacts(db, 'customers', [row({ name: 'Dara', notes: '097 *** 822', phone: '087654321' }, 1), row({ name: '097 *** 822', phone: '087654322' }, 2)], null)
    assert.strictEqual(results[0].action, 'create')
    assert.ok(!JSON.stringify(results[0].data).includes('***'), 'a masked note is not imported: ' + JSON.stringify(results[0].data))
    assert.strictEqual(results[1].action, 'error', 'a masked name is not a name')
    assert.match(results[1].message, /name/i)
  }

  // 1b) The allocator's seed must UNION portal_accounts.membership_id, same
  // as lib/membershipNumber.ts's own mintMembershipNumber() does for every
  // other minting path (manual add, storefront signup) -- an orphaned
  // portal account (e.g. a signup whose contact fold failed, so it has no
  // matching customer row) still reserves its slot for an import. Verified
  // red on HEAD before this fix: with only 'LC-00001' in customers and no
  // portal query, a blank row minted 'LC-00002' -- colliding with the
  // portal-only 'LC-00002' the very next signup would have reserved.
  {
    const db = makeFakeDb(
      [{ id: 1, name: 'Existing', membership_number: 'LC-00001' }],
      [{ membership_id: 'LC-00002' }],
    )
    const results = await classifyContacts(db, 'customers', [row({ name: 'Blank' }, 1)], null)
    assert.strictEqual(results.length, 1)
    assert.strictEqual(
      results[0].data.membership_number,
      'LC-00003',
      'the allocator must skip both the customers row (LC-00001) AND the orphaned portal_accounts row (LC-00002)',
    )
  }

  // 2) Matched existing customer whose stored membership_number is
  // already blank (legacy row) -- creation-only backfill means the merge
  // path leaves it blank rather than inventing one for a record this
  // import didn't create.
  {
    const db = makeFakeDb([{ id: 5, name: 'Sokha', membership_number: null }])
    // The file brings a new note: a row that changes nothing is a skip now (B-C7), and this check is about what a real update does to membership_number.
    const results = await classifyContacts(db, 'customers', [row({ name: 'Sokha', notes: 'new note' }, 1)], null)
    assert.strictEqual(results[0].action, 'update')
    assert.strictEqual(results[0].data.membership_number, null, 'a matched customer with no existing membership_number stays blank on merge -- backfill is creation-only')
  }

  // 3) Matched existing customer that ALREADY has a membership_number --
  // never overwritten with a freshly generated one.
  {
    const db = makeFakeDb([{ id: 6, name: 'Vanna', membership_number: 'LCMN-KEEPME1' }])
    const results = await classifyContacts(db, 'customers', [row({ name: 'Vanna' }, 1)], null)
    assert.strictEqual(results[0].data.membership_number, 'LCMN-KEEPME1', 'an existing membership_number is preserved, not replaced')
  }

  // 4) Same name as an existing customer, different phone -- must merge
  // into the existing record (never a second customer sharing the name),
  // and the row is flagged with a 'name_match' warning so the reviewer
  // can see why.
  {
    const db = makeFakeDb([{ id: 7, name: 'Bopha', phone: '099888777', membership_number: 'LCMN-EXIST001' }])
    const results = await classifyContacts(db, 'customers', [row({ name: 'Bopha', phone: '070111222' }, 1)], null)
    assert.strictEqual(results[0].action, 'update', 'a name collision merges into the existing customer instead of creating a duplicate')
    assert.strictEqual(results[0].existingId, 7)
    assert.ok(results[0].warnings?.some((w) => w.kind === 'name_match'), 'a name-only match is flagged with a name_match warning')
  }

  // 4b) A canonical phone match with a DIFFERENT name is the same hard
  // conflict manual create/edit enforces. It must neither merge nor create.
  {
    const db = makeFakeDb([{ id: 9, name: 'Existing Account', phone: '099 888 777', membership_number: 'LCMN-HOUSE001' }])
    const results = await classifyContacts(db, 'customers', [row({ name: 'A Different Person', phone: '+855 99 888 777' }, 1)], null)
    assert.strictEqual(results[0].action, 'error', 'a canonical phone conflict must not merge or create a different-named customer')
    assert.strictEqual(results[0].existingId, 9)
    assert.ok(
      results[0].warnings?.some((w) => w.kind === 'membership_phone_conflict'),
      'the refused canonical conflict remains visible in contact review',
    )
  }

  // 4c) membership_number match whose phone belongs to a DIFFERENT
  // existing customer than the one matched (typo'd/copy-pasted number) --
  // must refuse the whole row like manual edit, rather than partially
  // updating one account from a row whose phone belongs to another.
  {
    const db = makeFakeDb([
      { id: 10, name: 'Correct Owner', phone: '011222333', membership_number: 'LCMN-REAL001' },
      { id: 11, name: 'Someone Else', phone: '099888777', membership_number: 'LCMN-OTHER002' },
    ])
    const results = await classifyContacts(
      db,
      'customers',
      [row({ name: 'Correct Owner', phone: '099888777', membership_number: 'LCMN-REAL001' }, 1)],
      null,
    )
    assert.strictEqual(results[0].action, 'error', 'a membership/phone split-identity row must be refused')
    assert.strictEqual(results[0].existingId, 11)
    assert.ok(
      results[0].warnings?.some((w) => w.kind === 'membership_phone_conflict'),
      'a membership match whose phone belongs to a different existing customer must be flagged',
    )
    assert.strictEqual(results[0].data.phone, '099 888 777', 'the refused row is still normalized for an accurate review preview')
  }

  // 4d) The same canonical phone and same normalized name is the same
  // contact. It may update, and any touched customer gets a fresh canonical
  // key even if the stored row predates phone_normalized.
  {
    const db = makeFakeDb([{ id: 12, name: 'Sok Dara', phone: '012 345 678', phone_normalized: null, membership_number: 'LC-00012' }])
    const results = await classifyContacts(db, 'customers', [row({ name: '  sok   dara ', phone: '+855 12 345 678' }, 1)], null)
    assert.strictEqual(results[0].action, 'update')
    assert.strictEqual(results[0].existingId, 12)
    assert.strictEqual(results[0].data.phone, '012 345 678')
    assert.strictEqual(results[0].data.phone_normalized, '012345678', 'a touched customer refreshes its canonical phone key')
    assert.strictEqual(results[0].expectedUpdatedAt, null, 'contact updates carry the exact updated_at snapshot (including legacy null) to the apply guard')
  }

  // 4e) Secondary Contact Option phones participate in canonical identity.
  {
    const db = makeFakeDb([{ id: 13, name: 'Option Owner', phone: null, address: JSON.stringify([{ label: 'Other', phone: '+855 77 888 999' }]), membership_number: 'LC-00013' }])
    const results = await classifyContacts(db, 'customers', [row({ name: 'Different Person', phone: '077888999' }, 1)], null)
    assert.strictEqual(results[0].action, 'error')
    assert.strictEqual(results[0].existingId, 13)
  }

  // Incoming secondary phones are identity too: the imported primary can be
  // blank while an option collides with an existing primary or option.
  {
    const option = JSON.stringify([{ label: 'Other', phone: '+855 77 888 999' }])
    const existingPrimary = await classifyContacts(
      makeFakeDb([{ id: 130, name: 'Primary Owner', phone: '077 888 999', membership_number: 'LC-00130' }]),
      'customers',
      [row({ name: 'Different Person', contact_options: option }, 1)],
      null,
    )
    assert.strictEqual(existingPrimary[0].action, 'error', 'an incoming option phone cannot duplicate an existing primary phone')
    const existingOption = await classifyContacts(
      makeFakeDb([{ id: 131, name: 'Option Owner', address: option, membership_number: 'LC-00131' }]),
      'customers',
      [row({ name: 'Another Person', contact_options: option }, 1)],
      null,
    )
    assert.strictEqual(existingOption[0].action, 'error', 'an incoming option phone cannot duplicate an existing option phone')
  }

  // 4f) Multiple rows folded into one pending update cannot let the
  // internal canonical key drift from the final phone, even when the
  // reviewer configures a rule for the visible phone field only.
  {
    const db = makeFakeDb([{ id: 17, name: 'Folded Update', phone: null, phone_normalized: 'stale', membership_number: 'LC-00017' }])
    const policy = JSON.stringify({ conflictMode: 'overwrite', fieldRules: { phone: 'use_imported', phone_normalized: 'keep_existing' } })
    const results = await classifyContacts(db, 'customers', [
      row({ name: 'Folded Update', phone: '012345678' }, 1),
      row({ name: 'Folded Update', phone: '+855 70 111 222' }, 2),
    ], policy)
    assert.strictEqual(results[0].action, 'update')
    assert.strictEqual(results[1].action, 'skip')
    assert.strictEqual(results[0].data.phone, '070 111 222')
    assert.strictEqual(results[0].data.phone_normalized, '070111222', 'the pending update key follows its final phone')
  }

  // 5) Two brand-new rows in the SAME file share a name -- must fold into
  // ONE customer, not create two with the same name.
  {
    const db = makeFakeDb([])
    const results = await classifyContacts(db, 'customers', [
      row({ name: 'Chan', phone: '011000111', email: 'chan@example.com' }, 1),
      row({ name: 'Chan', phone: '012000222' }, 2),
    ], null)
    assert.strictEqual(results.length, 2, 'both rows still get a result each (one create, one skip) so the review screen accounts for every row')
    assert.strictEqual(results[0].action, 'create')
    assert.strictEqual(results[1].action, 'skip', 'the second same-name row in this file is folded into the first instead of becoming its own customer')
    assert.ok(results[1].warnings?.some((w) => w.kind === 'name_match'), 'the folded duplicate is flagged with a name_match warning')
    assert.strictEqual(results[0].data.email, 'chan@example.com', 'the surviving row keeps whichever value either row supplied')
  }

  // 5b) Same same-name-in-file collision as (5), but this time the second
  // row carries a 'force_create' decision -- reviewer says these are two
  // real, different people sharing a name; must NOT fold.
  {
    const db = makeFakeDb([])
    const results = await classifyContacts(db, 'customers', [
      row({ name: 'Chan', phone: '011000111' }, 1),
      row({ name: 'Chan', phone: '012000222' }, 2),
    ], withDecisions({ '2': { action: 'force_create' } }))
    assert.strictEqual(results[0].action, 'create')
    assert.strictEqual(results[1].action, 'create', 'force_create overrides the same-file name fold -- becomes its own contact instead of merging into row 1')
    assert.notStrictEqual(results[0].data.phone, results[1].data.phone, 'the two rows stay genuinely separate, not merged')
  }

  // 5c) Two differently named contacts in one file cannot queue creates
  // for the same canonical phone, even when one uses +855 and one local.
  {
    const db = makeFakeDb([])
    const results = await classifyContacts(db, 'suppliers', [
      row({ name: 'Supplier One', phone: '+855 12 345 678' }, 1),
      row({ name: 'Supplier Two', phone: '012345678' }, 2),
    ], null)
    assert.strictEqual(results[0].action, 'create')
    assert.strictEqual(results[0].data.phone, '012 345 678')
    assert.strictEqual(results[1].action, 'error', 'the second same-file canonical phone is refused')
    assert.ok(results[1].warnings?.some((w) => w.kind === 'membership_phone_conflict'))
  }

  // 5d) Existing supplier phone matching is canonical and name-safe: same
  // name updates, different name refuses rather than silently auto-merging.
  {
    const existing = [{ id: 21, name: 'Acme Supply', phone: '+855 70 111 222' }]
    const same = await classifyContacts(makeFakeDb(existing), 'suppliers', [row({ name: ' acme  supply ', phone: '070111222', email: 'acme@example.test' }, 1)], null)
    assert.strictEqual(same[0].action, 'update')
    assert.strictEqual(same[0].existingId, 21)
    const nothingNew = await classifyContacts(makeFakeDb(existing), 'suppliers', [row({ name: ' acme  supply ', phone: '070111222' }, 1)], null)
    assert.deepStrictEqual([nothingNew[0].action, nothingNew[0].code, nothingNew[0].existingId], ['skip', 'contact_import_unchanged', 21], 'the same supplier, and nothing to write')
    const different = await classifyContacts(makeFakeDb(existing), 'suppliers', [row({ name: 'Other Supply', phone: '070 111 222' }, 1)], null)
    assert.strictEqual(different[0].action, 'error')
    assert.strictEqual(different[0].existingId, 21)
  }

  // Pending creates also reserve every secondary phone, not only the primary.
  {
    const results = await classifyContacts(makeFakeDb([]), 'suppliers', [
      row({ name: 'Option Supplier One', contact_options: JSON.stringify([{ label: 'Other', phone: '070111222' }]) }, 1),
      row({ name: 'Option Supplier Two', phone: '+855 70 111 222' }, 2),
    ], null)
    assert.strictEqual(results[0].action, 'create')
    assert.strictEqual(results[1].action, 'error', 'a later row cannot reuse an earlier pending create secondary phone')
  }

  // 5e) The review override is intentionally name-only. It cannot create a
  // second contact with a stronger phone or membership identity already
  // queued earlier in this same file.
  {
    const db = makeFakeDb([])
    const results = await classifyContacts(db, 'customers', [
      row({ name: 'Repeated Member', phone: '012345678', membership_number: 'legacy-55' }, 1),
      row({ name: ' repeated  member ', phone: '+855 12 345 678', membership_number: ' LEGACY-55 ' }, 2),
    ], withDecisions({ '2': { action: 'force_create' } }))
    assert.strictEqual(results[0].action, 'create')
    assert.strictEqual(results[1].action, 'skip', 'force_create cannot bypass the pending canonical phone/membership identity')
    assert.match(results[1].message, /row 1/)
  }

  // 6) Re-importing with a membership_number that matches an existing
  // customer finds that account even though the name on file changed --
  // membership_number is the account's real identifier, and outranks a
  // name match.
  {
    const db = makeFakeDb([{ id: 8, name: 'Old Name', membership_number: 'LCMN-ACCT0008' }])
    const results = await classifyContacts(db, 'customers', [row({ name: 'New Name', membership_number: 'LCMN-ACCT0008' }, 1)], null)
    assert.strictEqual(results[0].action, 'update')
    assert.strictEqual(results[0].existingId, 8, 'matched by membership_number even though the name on the row differs from what is on file')
  }

  // 6b) 'force_create' does NOT apply to a membership_number match --
  // that's a real account identifier, not a soft name guess, so an
  // override decision on a membership-matched row is simply ignored for
  // matching purposes (still merges into that exact account).
  {
    const db = makeFakeDb([{ id: 10, name: 'Old Name', membership_number: 'LCMN-ACCT0010' }])
    const results = await classifyContacts(db, 'customers', [row({ name: 'New Name', membership_number: 'LCMN-ACCT0010' }, 1)], withDecisions({ '1': { action: 'force_create' } }))
    assert.strictEqual(results[0].action, 'update', 'force_create cannot bypass a membership_number match -- that identifies one specific real account')
    assert.strictEqual(results[0].existingId, 10)
  }

  // 6c) Legacy/non-house membership values compare trim/case-normalized for
  // collision review, while the stored identity bytes remain unchanged.
  {
    const db = makeFakeDb([{ id: 14, name: 'Original Member', membership_number: ' legacy-id ' }])
    const results = await classifyContacts(db, 'customers', [row({ name: 'Different Name', membership_number: 'LEGACY-ID' }, 1)], null)
    assert.strictEqual(results[0].action, 'update')
    assert.strictEqual(results[0].existingId, 14)
    assert.strictEqual(results[0].data.membership_number, ' legacy-id ', 'the existing legacy membership value is preserved byte-for-byte')
    assert.ok(results[0].warnings?.some((w) => w.kind === 'membership_mismatch'), 'the normalized membership collision is flagged for review')
  }

  // 6d) If historical rows already contain a trim/case-normalized
  // membership collision, import must not guess which customer owns it.
  // The identity stays untouched and the row remains in review.
  {
    const db = makeFakeDb([
      { id: 15, name: 'Member One', membership_number: ' legacy-duplicate ' },
      { id: 16, name: 'Member Two', membership_number: 'LEGACY-DUPLICATE' },
    ])
    const results = await classifyContacts(db, 'customers', [row({ name: 'Imported Member', membership_number: 'Legacy-Duplicate' }, 1)], null)
    assert.strictEqual(results[0].action, 'error')
    assert.strictEqual(results[0].existingId, null)
    assert.ok(results[0].warnings?.some((w) => w.kind === 'membership_mismatch'))
    assert.match(results[0].message, /resolves to 2 existing customers/)
  }

  // 6e) Two different people in one file cannot queue the same normalized
  // membership identity. This is review-only: neither value is rewritten.
  {
    const db = makeFakeDb([])
    const results = await classifyContacts(db, 'customers', [
      row({ name: 'First Person', membership_number: ' old-77 ' }, 1),
      row({ name: 'Second Person', membership_number: 'OLD-77' }, 2),
    ], null)
    assert.strictEqual(results[0].action, 'create')
    assert.strictEqual(results[0].data.membership_number, 'old-77')
    assert.strictEqual(results[1].action, 'error')
    assert.strictEqual(results[1].data.membership_number, 'OLD-77')
    assert.ok(results[1].warnings?.some((w) => w.kind === 'membership_mismatch'))
  }

  // 7) DB name match with a 'force_create' override -- reviewer says the
  // file's row and the existing record are different people despite
  // sharing a name; must create a new contact, not merge into id 7.
  {
    const db = makeFakeDb([{ id: 7, name: 'Bopha', membership_number: 'LCMN-EXIST001' }])
    const results = await classifyContacts(db, 'customers', [row({ name: 'Bopha', phone: '070111222' }, 1)], withDecisions({ '1': { action: 'force_create' } }))
    assert.strictEqual(results[0].action, 'create', 'force_create overrides a DB name match into a genuinely separate new contact')
    assert.strictEqual(results[0].existingId, null)
  }

  // 8) gender and created_date columns (added to the customer template
  // per explicit user direction, so a CSV exported from another system
  // imports without hand-editing headers first). gender goes through
  // normalizeContactGender's free-text matching; created_date parses to
  // an ISO created_at on a genuinely new row.
  {
    const db = makeFakeDb([])
    const results = await classifyContacts(db, 'customers', [row({ name: 'Sreymom', gender: 'Female', created_date: '2019-03-14' }, 1)], null)
    assert.strictEqual(results[0].data.gender, 'female', 'a created_date/gender CSV row normalizes free-text gender the same as the customer form dropdown')
    assert.strictEqual(results[0].data.created_at, new Date('2019-03-14').toISOString(), 'created_date parses to an ISO created_at for a brand-new customer')
  }

  // 9) created_date is accepted alongside the older created_at/created/
  // join_date/date_joined column names -- created_date takes priority
  // when a row somehow has more than one.
  {
    const db = makeFakeDb([])
    const results = await classifyContacts(db, 'customers', [row({ name: 'Ratanak', created_at: '2020-01-01', created_date: '2018-06-01' }, 1)], null)
    assert.strictEqual(results[0].data.created_at, new Date('2018-06-01').toISOString(), 'created_date wins over the older created_at column name when both are present on the same row')
  }

  // 10) A matched existing customer's created_date is classified onto
  // data.created_at same as a new row, but then merged against the
  // existing record via resolveContactFieldValue's merge_blank_only rule
  // -- since the existing customer already has a non-blank created_at,
  // the merge keeps that original value, never the imported one. This is
  // the actual enforcement point for "a matched customer's existing
  // created_at is never touched by import" (materializeImportChunk's
  // customer UPDATE statement also excludes created_at from its column
  // list as a second, belt-and-suspenders layer -- not re-derived here).
  {
    const db = makeFakeDb([{ id: 20, name: 'Existing Person', created_at: '2015-01-01T00:00:00.000Z' }])
    const results = await classifyContacts(db, 'customers', [row({ name: 'Existing Person', created_date: '2024-05-05', notes: 'new note' }, 1)], null)
    // (a new note keeps it a real update; a merge that changes nothing is a skip, B-C7)
    assert.strictEqual(results[0].action, 'update')
    assert.strictEqual(results[0].data.created_at, '2015-01-01T00:00:00.000Z', 'a matched customer keeps its real original created_at -- the imported created_date never overwrites it')
  }

  console.log('PASS classifyContacts: creation-only membership preservation, canonical phone identity/refusal/options/formatting, name-safe matching, force_create name override, and gender/created_date parsing')
}

// -- B-C7: a matched contact row whose merged values equal what is stored writes nothing. classifyContacts marks it a skip (code
// contact_import_unchanged, shown in the review in either language) instead of an update that would rewrite every column and bump
// updated_at. Real transpiled classifyContacts against the same small fake D1 as above.
{
  const { classifyContacts, contactImportUpdateIsNoop, CONTACT_IMPORT_COLUMNS } = moduleObj.exports
  const makeDb = (existingRows) => ({
    prepare: (sql) => ({ all: async () => (String(sql).includes('portal_accounts') ? [] : existingRows) }),
  })
  const row = (fields, rowNumber) => ({ _rowNumber: rowNumber, ...fields })
  const STORED = { id: 31, name: 'Sopheap', phone: '012 345 678', phone_normalized: '012345678', address: 'Phnom Penh', notes: 'VIP', email: 'a@b.co', membership_number: 'LC-00031', gender: 'female', updated_at: '2026-10-01 00:00:00' }

  // 1) The same row, twice-imported: nothing changed, so a skip that says so. The pass is on the review's own terms: the row is still there.
  {
    const results = await classifyContacts(makeDb([STORED]), 'customers', [row({ name: 'Sopheap', phone: '012 345 678', address: 'Phnom Penh', notes: 'VIP', email: 'a@b.co', gender: 'female' }, 1)], null)
    assert.strictEqual(results.length, 1, 'the row stays in the review')
    assert.strictEqual(results[0].action, 'skip')
    assert.strictEqual(results[0].code, 'contact_import_unchanged')
    assert.strictEqual(results[0].existingId, 31, 'still names the record it matched')
    assert.deepStrictEqual(results[0].changes, {})
    assert.match(results[0].message, /No changes/)
  }
  // 2) A blank cell in the file never blanks stored data in the default merge, so it is still a no-op.
  {
    const results = await classifyContacts(makeDb([STORED]), 'customers', [row({ name: 'Sopheap', phone: '012 345 678', address: '', notes: '' }, 1)], null)
    assert.strictEqual(results[0].action, 'skip', 'blank cells keep the stored values under merge_blank_only')
  }
  // 3) ANY real difference keeps it an update, and the update still carries the diff (each written column in turn). Overwrite mode, against a
  // row stored the way a previous import wrote it (address holds the structured phone/address options), so that ONLY the named column differs.
  const STORED_BY_IMPORT = { ...STORED, address: JSON.stringify([{ label: 'Default', name: null, phone: '012 345 678', email: 'a@b.co', address: 'Phnom Penh', area: null }]) }
  {
    const same = await classifyContacts(makeDb([STORED_BY_IMPORT]), 'customers', [row({ name: 'Sopheap', phone: '012 345 678', address: 'Phnom Penh', notes: 'VIP', email: 'a@b.co', gender: 'female' }, 1)], JSON.stringify({ conflictMode: 'overwrite' }))
    assert.strictEqual(same[0].action, 'skip', 'overwrite of identical values is a no-op too (the control for the loop below)')
  }
  // name and email also appear CASE-ONLY ('SOPHEAP', 'A@B.CO'): a case-insensitive "unchanged" check would skip them and lose the corrected spelling.
  for (const [column, value] of [['address', 'Siem Reap'], ['notes', 'Regular'], ['email', 'new@b.co'], ['gender', 'male'], ['phone', '099 111 222'], ['name', 'SOPHEAP'], ['email', 'A@B.CO'], ['notes', 'vip']]) {
    const policy = JSON.stringify({ conflictMode: 'overwrite' })
    const results = await classifyContacts(makeDb([STORED_BY_IMPORT]), 'customers', [row({ name: 'Sopheap', phone: '012 345 678', address: 'Phnom Penh', notes: 'VIP', email: 'a@b.co', gender: 'female', [column]: value }, 1)], policy)
    assert.strictEqual(results[0].action, 'update', `${column} changed: a real update`)
    assert.ok(column in results[0].changes, `${column} is in the diff`)
  }
  // 4) A blank stored field filled by the file is a change (merge_blank_only fills blanks).
  {
    const results = await classifyContacts(makeDb([{ ...STORED, notes: null }]), 'customers', [row({ name: 'Sopheap', phone: '012 345 678', notes: 'VIP' }, 1)], null)
    assert.strictEqual(results[0].action, 'update')
    assert.ok('notes' in results[0].changes)
  }
  // 5) A legacy row with no phone_normalized: the update writes it, so it is not a no-op.
  {
    const results = await classifyContacts(makeDb([{ ...STORED, phone_normalized: null }]), 'customers', [row({ name: 'Sopheap', phone: '012 345 678', address: 'Phnom Penh', notes: 'VIP', email: 'a@b.co', gender: 'female' }, 1)], null)
    assert.strictEqual(results[0].action, 'update', 'the canonical phone key would be filled in by the write')
  }
  // 6) Two rows of one file that fold into one record: decided on the FINAL merged values (the second row adds the change).
  {
    const results = await classifyContacts(makeDb([STORED]), 'customers', [
      row({ name: 'Sopheap', phone: '012 345 678' }, 1),
      row({ name: 'Sopheap', phone: '012 345 678', address: '', notes: 'VIP', email: 'a@b.co', gender: 'female', area: '' }, 2),
    ], null)
    assert.strictEqual(results[0].action, 'skip', 'row 1 alone changes nothing, and so does the merge of row 2 into it')
    assert.strictEqual(results[1].action, 'skip')
    const adds = await classifyContacts(makeDb([{ ...STORED, notes: null }]), 'customers', [
      row({ name: 'Sopheap', phone: '012 345 678' }, 1),
      row({ name: 'Sopheap', phone: '012 345 678', notes: 'VIP' }, 2),
    ], null)
    assert.strictEqual(adds[0].action, 'update', 'row 2 folds a change into row 1: the pending update stays an update')
    assert.strictEqual(adds[1].action, 'skip', 'the folded row is a skip, as before')
  }
  // 7) The visible-review rule: a membership number that belongs to a differently named record keeps its confirmation prompt.
  {
    const results = await classifyContacts(makeDb([STORED]), 'customers', [row({ name: 'Somebody Else', membership_number: 'LC-00031' }, 1)], null)
    assert.strictEqual(results[0].action, 'update', 'the mismatch row is not collapsed into a quiet skip')
    assert.ok(results[0].warnings?.some((w) => w.kind === 'membership_mismatch'))
  }
  // 8) The name-only match of an unchanged row is a skip that keeps its warning on the result (the report still counts it).
  {
    const results = await classifyContacts(makeDb([{ ...STORED, phone: null, phone_normalized: null }]), 'customers', [row({ name: 'Sopheap', address: 'Phnom Penh', notes: 'VIP', email: 'a@b.co', gender: 'female' }, 1)], null)
    assert.strictEqual(results[0].action, 'skip')
    assert.ok(results[0].warnings?.some((w) => w.kind === 'name_match'), 'the match note stays on the row for the report')
  }
  // 9) Suppliers and delivery contacts take the same rule over their own columns.
  {
    const supplier = { id: 4, name: 'Acme Co', phone: '023 111 222', address: 'PP', notes: null, email: null, company: 'Acme', contact_person: 'Dara', gender: null }
    const same = await classifyContacts(makeDb([supplier]), 'suppliers', [row({ name: 'Acme Co', phone: '023 111 222', address: 'PP', company: 'Acme', contact_person: 'Dara' }, 1)], null)
    assert.strictEqual(same[0].action, 'skip')
    const diff = await classifyContacts(makeDb([{ ...supplier, company: null }]), 'suppliers', [row({ name: 'Acme Co', phone: '023 111 222', company: 'Acme' }, 1)], null)
    assert.strictEqual(diff[0].action, 'update')
    // A delivery contact stores its phone/area options as JSON in address, exactly as a previous import of this row wrote it.
    const courierAddress = '[{"label":"Default","name":null,"phone":"077 000 111","email":null,"address":null,"area":"Daun Penh"}]'
    const courier = { id: 5, name: 'Rider', phone: '077 000 111', address: courierAddress, notes: null, area: 'Daun Penh', gender: null }
    const courierSame = await classifyContacts(makeDb([courier]), 'delivery_contacts', [row({ name: 'Rider', phone: '077 000 111', area: 'Daun Penh' }, 1)], null)
    assert.strictEqual(courierSame[0].action, 'skip')
  }
  // 10) The helper itself, and the shared column list the apply writer uses.
  {
    assert.strictEqual(contactImportUpdateIsNoop('customers', { name: 'A', notes: null }, { name: 'A', notes: '' }), true, 'null and blank are the same value')
    assert.strictEqual(contactImportUpdateIsNoop('customers', { name: 'A', notes: 'x' }, { name: 'A', notes: 'y' }), false)
    assert.strictEqual(contactImportUpdateIsNoop('customers', { name: 'A', membership_number: 'LC-1' }, { name: 'A', membership_number: 'LC-2' }), true, 'membership_number is never written on update')
    assert.deepStrictEqual([...CONTACT_IMPORT_COLUMNS.delivery_contacts], ['name', 'phone', 'address', 'notes', 'area', 'gender'])
  }
  console.log('PASS classifyContacts: an update that changes nothing is a visible skip (contact_import_unchanged); any real change, fold, or membership mismatch stays an update')
}

// The apply writer must materialize the canonical customer key classified
// above. No trigger fills phone_normalized, so omitting it here would make a
// correctly classified import stale as soon as it reached D1.
{
  const applyStart = source.indexOf("} else if (job.type === 'customers' || job.type === 'suppliers' || job.type === 'delivery_contacts') {")
  const applyEnd = source.indexOf("} else if (job.type === 'inventory')", applyStart)
  const applyBody = source.slice(applyStart, applyEnd)
  assert.match(applyBody, /const columns = CONTACT_IMPORT_COLUMNS\[table\]/, 'the apply writer takes its columns from the one shared list classifyContacts also uses to detect a no-op update')
  assert.match(source, /customers: \['name', 'phone', 'phone_normalized', 'address'/, 'customer import apply writes phone_normalized beside phone')
  assert.match(applyBody, /columns\.filter\(\(c\) => c !== 'membership_number'\)/, 'updates preserve membership identity while still refreshing phone_normalized')
  assert.match(applyBody, /contactDuplicateWriteGuardStatement\(table/, 'every contact create/update gets a canonical phone guard at apply time')
  assert.match(applyBody, /updated_at IS @expectedUpdatedAt/, 'contact updates verify the freshly classified row snapshot in the atomic write group')
  assert.match(applyBody, /guardedGroups\.push\(group\)/, 'contact guard and write remain one group instead of entering the split plain-statement path')
}

// -- classifySales: order grouping by receipt_number, sale_status
// validation, and the "history import never deducts, only a return status
// restocks" rule (see classifySales' own header comment for the full
// reasoning). Real transpiled classifySales against a small in-memory fake
// D1 that branches on which table a query targets (classifySales issues
// three separate up-front SELECTs: products, branches, product_batches).
{
  const { classifySales, parseSalesImportDateTime } = moduleObj.exports
  assert.strictEqual(typeof classifySales, 'function', 'classifySales should be exported from importEngine.ts')
  assert.strictEqual(typeof parseSalesImportDateTime, 'function', 'sales date parser should be exported for direct boundary tests')

  const defaultProducts = [
    { id: 1, sku: 'SKU-1', barcode: 'BAR-1', name: 'Widget', selling_price_usd: 10, selling_price_khr: 41000, cost_price_usd: 6, cost_price_khr: 24600 },
    { id: 2, sku: 'SKU-2', barcode: 'BAR-2', name: 'Gadget', selling_price_usd: 20, selling_price_khr: 82000, cost_price_usd: 12, cost_price_khr: 49200 },
  ]
  const defaultBranches = [{ id: 5, name: 'Shop', is_active: 1 }]
  const defaultBatches = [{ id: 9, variant_product_id: 1, lot_code: 'LOT-A', expiry_date: '2027-01-01' }]

  const makeFakeDb = (overrides = {}) => {
    const products = overrides.products ?? defaultProducts
    const branches = overrides.branches ?? defaultBranches
    const batches = overrides.batches ?? defaultBatches
    const customers = overrides.customers ?? []
    const users = overrides.users ?? []
    const userAliases = overrides.userAliases ?? []
    const deliveryContacts = overrides.deliveryContacts ?? []
    return {
      prepare: (sql) => ({
        all: async () => {
          if (sql.includes('FROM products')) return products.map(product => ({ is_active: 1, ...product }))
          if (sql.includes('FROM branches')) return branches
          if (sql.includes('FROM product_batches')) return batches
          if (sql.includes('FROM customers')) return customers
          if (sql.includes('FROM user_aliases')) return userAliases
          if (sql.includes('FROM users')) return users
          if (sql.includes('FROM delivery_contacts')) return deliveryContacts
          return []
        },
      }),
    }
  }
  const row = (fields, rowNumber) => ({ _rowNumber: rowNumber, ...fields })

  // 1) A plain two-line 'completed' order (no sale_status column at all,
  // matching the common historical-export case) groups by receipt_number
  // into one 'create' result, prices default from the product's selling
  // price, and -- the core of this session's ask -- nothing about the
  // result implies any stock mutation: no returned_quantity anywhere.
  {
    const db = makeFakeDb()
    const results = await classifySales(db, [
      row({ receipt_number: 'R-1', sku: 'SKU-1', quantity: 2, customer_name: 'Dara' }, 1),
      row({ receipt_number: 'R-1', sku: 'SKU-2', quantity: 1 }, 2),
    ], null)
    assert.strictEqual(results.length, 1, 'two rows sharing a receipt_number collapse into one order')
    assert.strictEqual(results[0].action, 'create')
    const data = results[0].data
    assert.strictEqual(data.sale_status, 'completed', 'defaults to completed when the column is blank/absent')
    assert.strictEqual(data.items.length, 2)
    assert.strictEqual(data.items[0].applied_price_usd, 10, 'defaults to the product selling price when unit_price_usd is blank')
    assert.strictEqual(data.subtotal_usd, 20 + 20, '2x$10 + 1x$20')
    assert.ok(data.items.every((item) => (item.returned_quantity || 0) === 0), 'a completed order never carries a nonzero returned_quantity')
  }

  // 2) barcode fallback when sku is blank.
  {
    const db = makeFakeDb()
    const results = await classifySales(db, [row({ receipt_number: 'R-2', barcode: 'BAR-2', quantity: 1 }, 1)], null)
    assert.strictEqual(results[0].action, 'create')
    assert.strictEqual(results[0].data.items[0].product_id, 2, 'matched by barcode when sku is blank')
  }

  // 2b) A human-readable product name is a safe fallback only when it is
  // unique -- OR when every same-name candidate's barcode is broken (non-
  // numeric/word/too-short), per the Sep 15 2026 ruling ("if both is empty
  // merge into one empty"): two BROKEN-barcode rows sharing a name are one
  // identity, not an ambiguity, so the name-only fallback resolves them via
  // the same real-barcode-first/stock/id winner ranking used elsewhere. Two
  // DISTINCT REAL barcodes sharing a name remain genuinely ambiguous and
  // must still error rather than guess.
  {
    const db = makeFakeDb()
    const results = await classifySales(db, [row({ receipt_number: 'R-2b', name: 'Gadget', quantity: 1 }, 1)], null)
    assert.strictEqual(results[0].data.items[0].product_id, 2, 'unique product name matches when sku/barcode are blank')

    // BAR-1/BAR-3 are both word-shaped (non-numeric), so both are BROKEN
    // under isRealBarcode -- the wildcard rule collapses them into one
    // identity instead of leaving the name-only match ambiguous.
    const wildcardDb = makeFakeDb({ products: [...defaultProducts, { ...defaultProducts[0], id: 3, sku: 'SKU-3', barcode: 'BAR-3' }] })
    const wildcard = await classifySales(wildcardDb, [row({ receipt_number: 'R-2c', name: 'Widget', quantity: 1 }, 1)], null)
    assert.strictEqual(wildcard[0].action, 'create', 'two broken/word barcodes sharing a name are one identity, not an ambiguity')

    // '600001'/'700001' are both REAL (all-digit, >=6 digits) and distinct --
    // a genuine sibling pair, so the name-only fallback must still refuse to
    // guess between them.
    const ambiguousDb = makeFakeDb({
      products: [
        { ...defaultProducts[0], barcode: '600001' },
        defaultProducts[1],
        { ...defaultProducts[0], id: 3, sku: 'SKU-3', barcode: '700001' },
      ],
    })
    const ambiguous = await classifySales(ambiguousDb, [row({ receipt_number: 'R-2d', name: 'Widget', quantity: 1 }, 1)], null)
    assert.strictEqual(ambiguous[0].action, 'error', 'an ambiguous product name (two distinct real barcodes) must not guess')
  }

  // 3) unknown sku/barcode -> the whole order errors (one bad line spoils
  // the order, same as the original single-product-match design).
  {
    const db = makeFakeDb()
    const results = await classifySales(db, [row({ receipt_number: 'R-3', sku: 'NOPE', quantity: 1 }, 1)], null)
    assert.strictEqual(results[0].action, 'error')
    assert.ok(/Product not found/.test(results[0].message))
  }

  // 4) invalid sale_status value -> error, naming the valid list.
  {
    const db = makeFakeDb()
    const results = await classifySales(db, [row({ receipt_number: 'R-4', sku: 'SKU-1', quantity: 1, sale_status: 'shipped' }, 1)], null)
    assert.strictEqual(results[0].action, 'error')
    assert.ok(/Invalid sale_status "shipped"/.test(results[0].message))
  }

  // 5) sale_status='returned' with NO returned_quantity column at all ->
  // defaults the full sold quantity as returned (the common case: the
  // whole order came back), and still imports as a 'create' (a return is a
  // sales-history fact too, not just a stock event) with no blocking error.
  {
    const db = makeFakeDb()
    const results = await classifySales(db, [row({ receipt_number: 'R-5', sku: 'SKU-1', quantity: 3, sale_status: 'returned' }, 1)], null)
    assert.strictEqual(results[0].action, 'create')
    assert.strictEqual(results[0].data.items[0].returned_quantity, 3, "'returned' with no explicit column defaults to the full line quantity")
    assert.strictEqual(results[0].message, null, 'a full default return needs no reviewer warning')
  }

  // 6) sale_status='partial_return' with an explicit per-line
  // returned_quantity smaller than quantity -- exactly the "different
  // details" case this session asked for: only part of one line actually
  // came back.
  {
    const db = makeFakeDb()
    const results = await classifySales(db, [row({ receipt_number: 'R-6', sku: 'SKU-1', quantity: 5, returned_quantity: 2, sale_status: 'partial_return' }, 1)], null)
    assert.strictEqual(results[0].action, 'create')
    assert.strictEqual(results[0].data.items[0].returned_quantity, 2)
    assert.strictEqual(results[0].data.items[0].quantity, 5, 'the original sold quantity is preserved for the sales record even though only 2 came back')
  }

  // 6b) 'partial_return' with NO returned_quantity given on a line -> that
  // line is treated as "not part of what came back" (0), not guessed at,
  // and the order still imports with a reviewer-facing warning rather than
  // being blocked.
  {
    const db = makeFakeDb()
    const results = await classifySales(db, [row({ receipt_number: 'R-6b', sku: 'SKU-1', quantity: 4, sale_status: 'partial_return' }, 1)], null)
    assert.strictEqual(results[0].action, 'create')
    assert.strictEqual(results[0].data.items[0].returned_quantity, 0)
    assert.ok(/no stock restored/.test(results[0].message))
  }

  // 7) returned_quantity greater than the sold quantity on a line -> error,
  // not silently clamped (a data problem worth surfacing, not guessing at).
  {
    const db = makeFakeDb()
    const results = await classifySales(db, [row({ receipt_number: 'R-7', sku: 'SKU-1', quantity: 2, returned_quantity: 5, sale_status: 'returned' }, 1)], null)
    assert.strictEqual(results[0].action, 'error')
    assert.ok(/exceeds sold quantity/.test(results[0].message))
  }

  // 8) batch_label matching an existing active lot for that exact product
  // resolves batch_id + preserves its supplied label and expiry. Unknown
  // or wrong-product labels refuse the receipt rather than becoming NULL.
  {
    const db = makeFakeDb()
    const matched = await classifySales(db, [row({ receipt_number: 'R-8', sku: 'SKU-1', quantity: 1, batch_label: 'LOT-A', sale_status: 'returned' }, 1)], null)
    assert.strictEqual(matched[0].data.items[0].batch_id, 9)
    assert.strictEqual(matched[0].data.items[0].batch_label, 'LOT-A')
    assert.strictEqual(matched[0].data.items[0].batch_expiry_date, '2027-01-01')

    const unmatched = await classifySales(db, [row({ receipt_number: 'R-8b', sku: 'SKU-1', quantity: 1, batch_label: 'LOT-ZZZ', sale_status: 'returned' }, 1)], null)
    assert.strictEqual(unmatched[0].action, 'error', 'an explicit unknown lot refuses the receipt')
    assert.match(unmatched[0].message, /LOT-ZZZ/)

    const wrongProduct = await classifySales(db, [row({ receipt_number: 'R-8c', sku: 'SKU-2', quantity: 1, batch_label: 'LOT-A', sale_status: 'returned' }, 1)], null)
    assert.strictEqual(wrongProduct[0].action, 'error', "LOT-A belongs to product 1's batch, so product 2's receipt must be refused")

    const blank = await classifySales(db, [row({ receipt_number: 'R-8d', sku: 'SKU-1', quantity: 1, sale_status: 'returned' }, 1)], null)
    assert.strictEqual(blank[0].action, 'create', 'a genuinely blank lot remains an allowed unallocated historical line')
    assert.strictEqual(blank[0].data.items[0].batch_id, null)

    const ambiguousBatches = [
      ...defaultBatches,
      { id: 10, variant_product_id: 1, lot_code: ' lot-a ', expiry_date: '2028-01-01' },
    ]
    for (const orderedBatches of [ambiguousBatches, [...ambiguousBatches].reverse()]) {
      const ambiguousBatch = await classifySales(
        makeFakeDb({ batches: orderedBatches }),
        [row({ receipt_number: 'R-8e', sku: 'SKU-1', quantity: 1, batch_label: 'LOT-A' }, 1)],
        null,
      )
      assert.strictEqual(ambiguousBatch[0].action, 'error', 'normalized duplicate lots must never select by database row order')
      assert.match(ambiguousBatch[0].message, /ambiguous/)
    }
  }

  // 4a-ambiguity) Exact names are not unique in legacy data. The database
  // may return either row first, so classification must expose a stable,
  // sorted candidate list and refuse until the reviewer pins one id.
  {
    const classifyContactsForAmbiguity = moduleObj.exports.classifyContacts
    const makeContactDb = (records) => ({
      prepare: (sql) => ({ all: async () => String(sql).includes('portal_accounts') ? [] : records }),
    })
    const contactDecisions = (decisionsByRowNumber) => JSON.stringify({ decisionsByRowNumber })
    const legacyDuplicates = [
      { id: 32, name: 'Shared Legacy Name', phone: '012000032', membership_number: 'LC-00032' },
      { id: 31, name: 'Shared Legacy Name', phone: '012000031', membership_number: 'LC-00031' },
    ]
    const undecided = await classifyContactsForAmbiguity(makeContactDb(legacyDuplicates), 'customers', [row({ name: 'Shared Legacy Name' }, 1)], null)
    assert.strictEqual(undecided[0].action, 'error', 'multiple exact-name rows are never resolved by load order')
    assert.deepStrictEqual(undecided[0].contactMatchCandidates.map((candidate) => candidate.id), [31, 32], 'candidate ids are deterministic')
    assert.strictEqual(undecided[0].contactMatchTargetInvalid, true)

    const selected = await classifyContactsForAmbiguity(
      makeContactDb(legacyDuplicates),
      'customers',
      [row({ name: 'Shared Legacy Name' }, 1)],
      contactDecisions({ '1': { action: 'apply', target_existing_id: 31 } }),
    )
    assert.strictEqual(selected[0].action, 'update')
    assert.strictEqual(selected[0].existingId, 31, 'the explicit reviewed target, not array order, owns the update')

    const drifted = await classifyContactsForAmbiguity(
      makeContactDb([{ ...legacyDuplicates[1], name: 'Renamed after review' }, legacyDuplicates[0]]),
      'customers',
      [row({ name: 'Shared Legacy Name' }, 1)],
      contactDecisions({ '1': { action: 'apply', target_existing_id: 31 } }),
    )
    assert.strictEqual(drifted[0].action, 'error', 'a selected id that left the live candidate set is refused')
    assert.strictEqual(drifted[0].contactMatchTargetInvalid, true)
    assert.match(drifted[0].message, /no longer a current match/)

    for (const invalidTarget of [true, [31], '31']) {
      const invalid = await classifyContactsForAmbiguity(
        makeContactDb(legacyDuplicates),
        'customers',
        [row({ name: 'Shared Legacy Name' }, 1)],
        contactDecisions({ '1': { action: 'apply', target_existing_id: invalidTarget } }),
      )
      assert.strictEqual(invalid[0].action, 'error', `non-number target ${JSON.stringify(invalidTarget)} must not select a contact`)
      assert.strictEqual(invalid[0].existingId, null)
      assert.strictEqual(invalid[0].contactMatchTargetInvalid, true)
    }
  }

  // 9) only the active canonical Shop can carry a historical sale. Unknown,
  // Warehouse, and inactive Shop names refuse before apply has any opportunity
  // to create/backfill a branch or mutate stock. A legacy blank branch safely
  // defaults only when exactly one active Shop exists.
  {
    const db = makeFakeDb()
    const known = await classifySales(db, [row({ receipt_number: 'R-9', sku: 'SKU-1', quantity: 1, branch: 'Shop' }, 1)], null)
    assert.strictEqual(known[0].data.branch_id, 5)
    assert.strictEqual(known[0].data.branch_name_pending, undefined)

    const unknown = await classifySales(db, [row({ receipt_number: 'R-9b', sku: 'SKU-1', quantity: 1, branch: 'New Branch' }, 1)], null)
    assert.strictEqual(unknown[0].action, 'error')
    assert.match(unknown[0].message, /New Branch/)
    assert.strictEqual(unknown[0].data.branch_name_pending, undefined)

    const warehouseDb = makeFakeDb({ branches: [{ id: 5, name: 'Shop', is_active: 1 }, { id: 6, name: 'Warehouse', is_active: 1 }] })
    const warehouse = await classifySales(warehouseDb, [row({ receipt_number: 'R-9c', sku: 'SKU-1', quantity: 1, branch: 'Warehouse' }, 1)], null)
    assert.strictEqual(warehouse[0].action, 'error')

    const inactiveDb = makeFakeDb({ branches: [{ id: 5, name: 'Shop', is_active: 0 }] })
    const inactive = await classifySales(inactiveDb, [row({ receipt_number: 'R-9d', sku: 'SKU-1', quantity: 1, branch: 'Shop' }, 1)], null)
    assert.strictEqual(inactive[0].action, 'error')

    const duplicateShopDb = makeFakeDb({ branches: [{ id: 5, name: 'Shop', is_active: 1 }, { id: 7, name: ' shop ', is_active: 1 }] })
    const duplicateShop = await classifySales(duplicateShopDb, [row({ receipt_number: 'R-9-duplicate', sku: 'SKU-1', quantity: 1, branch: 'Shop' }, 1)], null)
    assert.strictEqual(duplicateShop[0].action, 'error', 'two active Shop rows are ambiguous; load order must not select one')
    assert.strictEqual(duplicateShop[0].data.branch_id, undefined)

    const blankBranch = await classifySales(db, [row({ receipt_number: 'R-9e', sku: 'SKU-1', quantity: 1 }, 1)], null)
    assert.strictEqual(blankBranch[0].action, 'create')
    assert.strictEqual(blankBranch[0].data.branch_id, 5)

    const noShopDb = makeFakeDb({ branches: [{ id: 6, name: 'Warehouse', is_active: 1 }] })
    const noShop = await classifySales(noShopDb, [row({ receipt_number: 'R-9f', sku: 'SKU-1', quantity: 1 }, 1)], null)
    assert.strictEqual(noShop[0].action, 'error')
  }

  // 10) order_reference is still accepted as a fallback grouping key for a
  // hand-built/external CSV that doesn't use receipt_number.
  {
    const db = makeFakeDb()
    const results = await classifySales(db, [
      row({ order_reference: 'ORD-1', sku: 'SKU-1', quantity: 1 }, 1),
      row({ order_reference: 'ORD-1', sku: 'SKU-2', quantity: 1 }, 2),
    ], null)
    assert.strictEqual(results.length, 1, 'order_reference still groups two lines into one order')
    assert.strictEqual(results[0].data.items.length, 2)
  }

  // 11) Track F parity gap (found this session): each item must carry the
  // matched product's cost_price_usd/khr through to the classified result.
  // salesAnalytics.ts's COGS/profit queries sum sale_items.cost_price_usd *
  // quantity directly -- the same column a manual POS sale populates from
  // routes/sales.ts's own product lookup. The initial `products` SELECT at
  // the top of classifySales already fetches cost_price_usd/khr for this
  // exact reason; previously it was fetched and then never read again, so
  // every imported sale line recorded 0 cost regardless of the product's
  // real cost (the column's DEFAULT), silently overstating margin on any
  // historical/imported sales data.
  {
    const db = makeFakeDb()
    const results = await classifySales(db, [row({ receipt_number: 'R-11', sku: 'SKU-1', quantity: 3 }, 1)], null)
    const item = results[0].data.items[0]
    // S8 (15 Oct 2026): a line whose sheet states no cost is UNKNOWN (null), never today's catalogue cost (6 / 24600),
    // which is not what the goods cost when the sale happened; a stated cost, a stated 0 included, is kept.
    assert.strictEqual(item.cost_price_usd, null, 'a blank sheet cost is unknown, not the matched product\'s cost_price_usd')
    const freeLine = await classifySales(db, [row({ receipt_number: 'R-11a', sku: 'SKU-1', quantity: 1, cost_price_usd: '0', cost_price_khr: '0' }, 1)], null)
    assert.strictEqual(freeLine[0].data.items[0].cost_price_usd, 0, 'a typed 0 is a recorded free cost and stays 0')
    assert.strictEqual(freeLine[0].data.items[0].cost_price_khr, 0)
    assert.strictEqual(item.cost_price_khr, null, 'a blank sheet cost is unknown, not the matched product\'s cost_price_khr')

    const preserved = await classifySales(db, [row({
      receipt_number: 'R-11b', sku: 'SKU-1', quantity: 1,
      cost_price_usd: '4.25', cost_price_khr: '17425',
      base_price_usd: '6', product_discount_type: 'fixed', product_discount_label: 'Promo', product_discount_usd: '0.5',
      manual_discount_type: 'percent', manual_discount_value: '10', manual_discount_usd: '0.5',
    }, 1)], null)
    assert.strictEqual(preserved[0].data.items[0].cost_price_usd, 4.25, 'an exported historical cost snapshot overrides today\'s product cost')
    assert.strictEqual(preserved[0].data.items[0].cost_price_khr, 17425)
    assert.strictEqual(preserved[0].data.items[0].base_price_usd, 6)
    assert.strictEqual(preserved[0].data.items[0].product_discount_label, 'Promo')
    assert.strictEqual(preserved[0].data.items[0].product_discount_usd, 0.5)
    assert.strictEqual(preserved[0].data.items[0].manual_discount_type, 'percent')
    assert.strictEqual(preserved[0].data.items[0].manual_discount_value, 10)

    const invalidCost = await classifySales(db, [row({ receipt_number: 'R-11c', sku: 'SKU-1', quantity: 1, cost_price_usd: '-1' }, 1)], null)
    assert.strictEqual(invalidCost[0].action, 'error', 'a negative historical cost is rejected instead of corrupting COGS')
  }

  // 11b) Strict, deterministic historical timestamps: compact 24-hour
  // wall-clock values are Phnom Penh time; explicit offsets remain exact;
  // impossible dates and 24:00 fail closed instead of silently becoming a
  // different date or falling back to import time.
  {
    assert.strictEqual(parseSalesImportDateTime('2026-08-28 14:30'), '2026-08-28T07:30:00.000Z')
    assert.strictEqual(parseSalesImportDateTime('08/28/2026 23:59:58'), '2026-08-28T16:59:58.000Z')
    assert.strictEqual(parseSalesImportDateTime('2026-08-28T14:30:00+07:00'), '2026-08-28T07:30:00.000Z')
    assert.strictEqual(parseSalesImportDateTime(''), null)
    assert.throws(() => parseSalesImportDateTime('2026-02-31 12:00'), /Invalid sale_date/)
    assert.throws(() => parseSalesImportDateTime('2026-08-28 24:00'), /Invalid sale_date/)

    const db = makeFakeDb()
    const invalid = await classifySales(db, [row({ receipt_number: 'R-11d', sku: 'SKU-1', quantity: 1, sale_date: 'not a date' }, 1)], null)
    assert.strictEqual(invalid[0].action, 'error', 'invalid sale_date blocks the row instead of silently importing at now')
    const valid = await classifySales(db, [row({ receipt_number: 'R-11e', sku: 'SKU-1', quantity: 1, sale_date: '2026-08-28 14:30' }, 1)], null)
    assert.strictEqual(valid[0].data.created_at, '2026-08-28T07:30:00.000Z')
  }

  // 12) Track F parity gap (found this session): an imported sale whose
  // customer_phone/customer_name match a real existing customer must
  // resolve customer_id, same as a manual POS checkout does when the
  // cashier picks that customer -- contacts.ts's per-customer purchase
  // history and notifications.ts's top-customer aggregation both key
  // strictly on sales.customer_id with no name-based fallback. Phone match
  // takes priority over name match (more precise/unique); an ambiguous
  // name (shared by more than one customer) must resolve to no match
  // rather than guessing; an unmatched phone/name must still import fine,
  // just with customer_id null (same as before this fix, not a new error
  // case).
  {
    const customers = [
      { id: 101, name: 'Dara', phone: '012345678' },
      { id: 102, name: 'Dara', phone: '099999999' }, // ambiguous name, different customer
      { id: 103, name: 'Sreymom', phone: null },
      { id: 104, name: 'General', phone: null, is_anonymous: 1 },
      { id: 105, name: 'General', phone: '088123456', is_anonymous: 0 },
    ]
    const db = makeFakeDb({ customers })

    const byPhone = await classifySales(db, [row({ receipt_number: 'R-12a', sku: 'SKU-1', quantity: 1, customer_name: 'Someone Else', customer_phone: '012-345-678' }, 1)], null)
    assert.strictEqual(byPhone[0].data.customer_id, 101, 'phone match (formatting-tolerant) resolves customer_id even when the name on the row differs from what is on file')
    assert.deepStrictEqual({
      basis: byPhone[0].data.customer_match_basis,
      key: byPhone[0].data.customer_match_key,
      name: byPhone[0].data.customer_match_name_snapshot,
      phone: byPhone[0].data.customer_match_phone_snapshot,
    }, { basis: 'phone', key: '012345678', name: 'Dara', phone: '012345678' })

    const byName = await classifySales(db, [row({ receipt_number: 'R-12b', sku: 'SKU-1', quantity: 1, customer_name: 'Sreymom' }, 1)], null)
    assert.strictEqual(byName[0].data.customer_id, 103, 'unambiguous name match resolves customer_id when no phone is given')

    const ambiguous = await classifySales(db, [row({ receipt_number: 'R-12c', sku: 'SKU-1', quantity: 1, customer_name: 'Dara' }, 1)], null)
    assert.strictEqual(ambiguous[0].data.customer_id, null, 'a name shared by more than one customer must not guess which one')

    const noMatch = await classifySales(db, [row({ receipt_number: 'R-12d', sku: 'SKU-1', quantity: 1, customer_name: 'Nobody On File', customer_phone: '011000000' }, 1)], null)
    assert.strictEqual(noMatch[0].data.customer_id, null, 'no phone/name match still imports fine, just with no customer_id -- not a new error case')

    const ambiguousGeneral = await classifySales(db, [row({ receipt_number: 'R-12e', sku: 'SKU-1', quantity: 1, customer_name: 'General', customer_phone: '' }, 1)], null)
    assert.strictEqual(ambiguousGeneral[0].data.customer_id, null, 'blank-phone General must not name-match the real profile when an explicit anonymous identity shares that name')
    assert.strictEqual(ambiguousGeneral[0].data.customer_name, 'General', 'ambiguous name-only evidence remains historical free text rather than being fabricated as anonymous')

    const phoneGeneral = await classifySales(db, [row({ receipt_number: 'R-12f', sku: 'SKU-1', quantity: 1, customer_name: 'General', customer_phone: '088-123-456' }, 1)], null)
    assert.strictEqual(phoneGeneral[0].data.customer_id, 105, 'an exact real-profile phone remains authoritative even when the display name is shared with General')

    const explicitAnonymousId = await classifySales(db, [row({ receipt_number: 'R-12g', sku: 'SKU-1', quantity: 1, customer_id: 104, customer_name: 'General', customer_phone: '088-123-456' }, 1)], null)
    assert.strictEqual(explicitAnonymousId[0].data.customer_id, null)
    assert.strictEqual(explicitAnonymousId[0].data.customer_name, null)
    assert.strictEqual(explicitAnonymousId[0].data.customer_phone, null)
    assert.strictEqual(explicitAnonymousId[0].data.customer_is_anonymous, 1, 'an explicit marked source normalizes to canonical General even when another profile phone is present')

    const duplicatePhoneCustomers = [
      { id: 106, name: 'First phone owner', phone: '077 123 456' },
      { id: 107, name: 'Second phone owner', phone: '077-123-456' },
    ]
    for (const ordered of [duplicatePhoneCustomers, [...duplicatePhoneCustomers].reverse()]) {
      const duplicatePhone = await classifySales(makeFakeDb({ customers: ordered }), [row({
        receipt_number: 'R-12h', sku: 'SKU-1', quantity: 1,
        customer_name: 'First phone owner', customer_phone: '077123456',
      }, 1)], null)
      assert.strictEqual(duplicatePhone[0].data.customer_id, null, 'a duplicated normalized phone stays unlinked regardless of customer row order')
      assert.strictEqual(duplicatePhone[0].data.customer_match_basis, null, 'an ambiguous phone must not fall back to a matching name')
    }

    const invalidPhone = await classifySales(makeFakeDb({ customers: [{ id: 108, name: 'Exact Name', phone: '012345678' }] }), [row({
      receipt_number: 'R-12i', sku: 'SKU-1', quantity: 1,
      customer_name: 'Exact Name', customer_phone: 'not-a-phone',
    }, 1)], null)
    assert.strictEqual(invalidPhone[0].data.customer_id, null, 'a supplied nonnumeric phone must not fall back to an exact name')
    assert.strictEqual(invalidPhone[0].data.customer_match_basis, null)
  }

  // 13) Track F parity gap (part 70): cashier_id/delivery_contact_id
  // resolution plus the discount/tax/total/amount_paid/change/membership
  // money math must match routes/sales.ts POST /'s own sequence exactly
  // (exchangeRate -> discount -> tax -> total -> amountPaid -> change), not
  // just carry the bare item subtotal through as total_usd/khr.
  {
    const users = [
      { id: 201, name: 'Sophea', is_active: 1 },
      { id: 202, name: 'Rithy', is_active: 1 },
    ]
    const deliveryContacts = [
      { id: 301, name: 'Delivery Guy', phone: '070999888' },
    ]
    const db = makeFakeDb({ users, deliveryContacts })

    // Cashier resolves by name (active users only); a name matching no
    // active user leaves cashier_id null without erroring the row.
    const cashierMatch = await classifySales(db, [row({ receipt_number: 'R-13a', sku: 'SKU-1', quantity: 1, cashier_name: 'Sophea' }, 1)], null)
    assert.strictEqual(cashierMatch[0].data.cashier_id, 201, 'cashier_name matching an active user resolves cashier_id')
    const cashierNoMatch = await classifySales(db, [row({ receipt_number: 'R-13b', sku: 'SKU-1', quantity: 1, cashier_name: 'Nobody Employed Here' }, 1)], null)
    assert.strictEqual(cashierNoMatch[0].data.cashier_id, null, 'an unmatched cashier_name imports fine with cashier_id null')

    // Cashier identity reconciliation (this lane): resolve cashier_name by
    // USERNAME and NAME, include INACTIVE users, and fall back to the
    // user_aliases table for legacy POS display names that equal neither (e.g.
    // "Aza" -> account "Za"; "Dev-Usmart" -> "admin"). A name two different
    // accounts share stays ambiguous -> null (never guessed).
    {
      const idUsers = [
        { id: 1, username: 'admin', name: 'Admin', is_active: 1 },
        { id: 2, username: 'james', name: 'ung sethy pagna', is_active: 1 },
        { id: 3, username: 'Za', name: 'Oun Raksa', is_active: 1 },
        { id: 4, username: 'Rath', name: 'Roune Rath', is_active: 1 },
        { id: 5, username: 'former-cashier', name: 'Former Cashier', is_active: 0 }, // deactivated, must still match
        { id: 6, username: 'dup', name: 'Zzz', is_active: 1 },
        { id: 7, username: 'Yyy', name: 'dup', is_active: 1 }, // makes 'dup' a shared key
      ]
      const userAliases = [
        { user_id: 3, alias: 'aza' },
        { user_id: 4, alias: 'routh' },
        { user_id: 4, alias: 'rout' },
        { user_id: 2, alias: 'sethyka' },
        { user_id: 2, alias: 'pagna' },
        { user_id: 1, alias: 'super admin' },
        { user_id: 1, alias: 'dev-usmart' },
      ]
      const idb = makeFakeDb({ users: idUsers, userAliases })
      const resolve = async (cashierName, n) =>
        (await classifySales(idb, [row({ receipt_number: `RC-${n}`, sku: 'SKU-1', quantity: 1, cashier_name: cashierName }, 1)], null))[0].data.cashier_id

      assert.strictEqual(await resolve('Aza', 1), 3, 'legacy "Aza" resolves via user_aliases to account "Za" (id 3), matching neither its username nor name')
      assert.strictEqual(await resolve('Rath', 2), 4, 'a username match wins even when the account name differs ("Roune Rath")')
      assert.strictEqual(await resolve('Oun Raksa', 3), 3, 'a full-name match still resolves')
      assert.strictEqual(await resolve('sethyka', 4), 2, 'an explicit reviewed alias overrides a stale direct username (Sethyka -> James)')
      assert.strictEqual(await resolve('routh', 5), 4, 'a legacy spelling variant resolves via alias')
      assert.strictEqual(await resolve('Dev-Usmart', 6), 1, 'the POS vendor/system account maps to admin via alias')
      assert.strictEqual(await resolve('Nobody', 7), null, 'an unknown cashier name stays null, never guessed')
      assert.strictEqual(await resolve('dup', 8), null, 'a key two different accounts share (one username, one name) stays ambiguous -> null')
      assert.strictEqual(await resolve('former-cashier', 9), 5, 'an inactive user still matches normally when no reviewed alias overrides it')
      assert.strictEqual(await resolve('Rout', 10), 4, 'Rout resolves to Rath')
      assert.strictEqual(await resolve('Super Admin', 11), 1, 'Super Admin resolves to Admin')
    }

    // Full money-math sequence: subtotal 1x$10, $2 discount, $1 tax,
    // membership $0.50 off, 4100 exchange rate -> total = 10 - 2 - 0.5 + 1
    // = 8.5; amount_paid explicitly $10 -> change = 1.5.
    const priced = await classifySales(db, [row({
      receipt_number: 'R-13c', sku: 'SKU-1', quantity: 1,
      discount_usd: '2', tax_usd: '1', amount_paid_usd: '10',
      membership_discount_usd: '0.5', membership_points_redeemed: '50',
    }, 1)], null)
    const pricedData = priced[0].data
    assert.strictEqual(pricedData.discount_usd, 2)
    assert.strictEqual(pricedData.tax_usd, 1)
    assert.strictEqual(pricedData.membership_discount_usd, 0.5)
    assert.strictEqual(pricedData.membership_points_redeemed, 50)
    assert.strictEqual(pricedData.total_usd, 8.5, 'total_usd = subtotal - discount - membership_discount + tax, matching routes/sales.ts POST / exactly')
    assert.strictEqual(pricedData.total_khr, Math.round(8.5 * 4100), 'total_khr = round(total_usd * exchange_rate)')
    assert.strictEqual(pricedData.change_usd, 1.5, 'change_usd = amount_paid - total')

    // An explicit amount_paid_usd of 0 (fully unpaid/on credit) must be
    // honored, not treated the same as a blank cell defaulting to "paid in
    // full" -- the exact gap a bare `Number(...) || totalUsd` would cause.
    const unpaid = await classifySales(db, [row({ receipt_number: 'R-13d', sku: 'SKU-1', quantity: 1, amount_paid_usd: '0' }, 1)], null)
    // Math.abs (not strictEqual) -- normalizeImportMoney's roundUpToDecimals
    // returns -0 for a "0" input (pre-existing quirk of that shared
    // utility, unrelated to this session's change); -0 and 0 are the same
    // amount, just distinguished by Object.is, which strictEqual uses.
    assert.strictEqual(Math.abs(unpaid[0].data.amount_paid_usd), 0, 'an explicit amount_paid_usd of 0 is honored, not defaulted to total_usd')

    // A row with no discount/tax/amount_paid columns at all still behaves
    // exactly like before this session -- total_usd equals the bare
    // subtotal, amount_paid defaults to full payment, no change due.
    const plain = await classifySales(db, [row({ receipt_number: 'R-13e', sku: 'SKU-1', quantity: 1 }, 1)], null)
    assert.strictEqual(plain[0].data.total_usd, 10, 'no discount/tax columns -> total_usd is still just the bare subtotal')
    assert.strictEqual(plain[0].data.amount_paid_usd, 10, 'amount_paid defaults to total_usd when the column is blank')
    assert.strictEqual(plain[0].data.change_usd, 0)

    // Delivery fields only resolve/populate when is_delivery is truthy on
    // the row -- an is_delivery-less row leaves every delivery_* column at
    // its schema default, same as a normal in-store manual sale.
    const notDelivery = await classifySales(db, [row({ receipt_number: 'R-13f', sku: 'SKU-1', quantity: 1, delivery_contact_phone: '070999888', delivery_fee_usd: '3' }, 1)], null)
    assert.strictEqual(notDelivery[0].data.is_delivery, 0)
    assert.strictEqual(notDelivery[0].data.delivery_contact_id, null, 'delivery fields are ignored when is_delivery is not set, even if a phone/fee column has a value')
    assert.strictEqual(notDelivery[0].data.delivery_fee_usd, 0)

    const delivery = await classifySales(db, [row({
      receipt_number: 'R-13g', sku: 'SKU-1', quantity: 1, is_delivery: '1',
      delivery_contact_phone: '070-999-888', delivery_fee_usd: '3',
    }, 1)], null)
    assert.strictEqual(delivery[0].data.is_delivery, 1)
    assert.strictEqual(delivery[0].data.delivery_contact_id, 301, 'delivery_contact_phone (formatting-tolerant) resolves delivery_contact_id when is_delivery is set')
    assert.strictEqual(delivery[0].data.delivery_fee_usd, 3)
  }

  console.log('PASS classifySales: compact grouping, strict 24-hour dates, safe sku/barcode/name matching, historical cost snapshots, statuses/returns/batches/branches/customers, and full checkout money parity')
}

// -- Track F parity regression guard (companion to the products one above):
// the sales-import apply path's INSERT INTO sale_items must still include
// cost_price_usd/khr. This is a source-text assertion, not a live-DB one (no
// fake-D1 harness for runImportApply's write half yet, see this file's
// header comment) -- but it directly guards the exact bug this session's
// Track F pass found: classifySales computing cost_price_usd/khr per item
// (tested above) is only half the fix if the INSERT that actually writes
// sale_items drops the column again.
{
  const salesCommitSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'salesImportCommit.ts'), 'utf8')
  const insertMatch = salesCommitSource.match(/INSERT INTO sale_items \(([^)]+)\)[\s\S]*?SELECT/)
  assert.ok(insertMatch, 'runImportApply should still build an INSERT INTO sale_items(...) statement for imported sales')
  const insertColumns = insertMatch[1].split(',').map((c) => c.trim())
  for (const column of [
    'cost_price_usd', 'cost_price_khr', 'base_price_usd', 'base_price_khr',
    'product_discount_type', 'product_discount_label', 'product_discount_usd', 'product_discount_khr',
    'manual_discount_type', 'manual_discount_value', 'manual_discount_usd', 'manual_discount_khr',
    'returned_quantity',
  ]) {
    assert.ok(insertColumns.includes(column), `sale_items INSERT (import apply path) is missing column "${column}" -- COGS/profit reporting would silently read 0 for every imported sale`)
  }

  console.log('PASS sale_items import-apply INSERT still writes cost_price_usd/khr')
}

// -- Track F parity regression guard (companion to the customer_id
// value-level test above): the sales-import apply path's INSERT INTO
// sales(...) header statement must still include customer_id, or
// classifySales resolving it on `data` (tested above) is only half the
// fix -- same "computed but never reaches the actual write" bug class as
// the cost_price_usd/khr and products Track F gaps this file already
// guards against.
{
  const salesCommitSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'salesImportCommit.ts'), 'utf8')
  const insertMatch = salesCommitSource.match(/INSERT INTO sales \(([^)]+)\)[\s\S]*?SELECT/)
  assert.ok(insertMatch, 'runImportApply should still build an INSERT INTO sales(...) statement for imported sales')
  const insertColumns = insertMatch[1].split(',').map((c) => c.trim())
  assert.ok(insertColumns.includes('customer_id'), 'sales INSERT (import apply path) is missing column "customer_id" -- contacts.ts\'s per-customer purchase history and notifications.ts\'s top-customer aggregation would silently never see imported sales for a real matched customer')

  console.log('PASS sales import-apply INSERT still writes customer_id')
}

// -- Track F parity regression guard (part 70, companion to the value-level
// cashier/delivery/money-math test above): the sales-import apply path's
// INSERT INTO sales(...) header statement must still include every column
// classifySales now computes, or the computation is only half the fix --
// same "computed but never reaches the actual write" bug class this file
// already guards cost_price_usd/khr and customer_id against.
{
  const salesCommitSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'salesImportCommit.ts'), 'utf8')
  const insertMatch = salesCommitSource.match(/INSERT INTO sales \(([^)]+)\)[\s\S]*?SELECT/)
  assert.ok(insertMatch, 'runImportApply should still build an INSERT INTO sales(...) statement for imported sales')
  const insertColumns = insertMatch[1].split(',').map((c) => c.trim())
  for (const column of [
    'cashier_id', 'exchange_rate', 'discount_usd', 'discount_khr', 'tax_usd', 'tax_khr',
    'amount_paid_usd', 'amount_paid_khr', 'change_usd', 'change_khr',
    'membership_discount_usd', 'membership_discount_khr', 'membership_points_redeemed',
    'is_delivery', 'delivery_contact_id', 'delivery_contact_name', 'delivery_contact_phone',
    'delivery_contact_address', 'delivery_fee_usd', 'delivery_fee_khr', 'delivery_fee_paid_by',
  ]) {
    assert.ok(insertColumns.includes(column), `sales INSERT (import apply path) is missing column "${column}" -- an imported historical sale would silently lose this field even though classifySales computed it`)
  }

  console.log('PASS sales import-apply INSERT still writes cashier_id/exchange_rate/discount/tax/amount_paid/change/membership/delivery columns')
}

// -- classifyProducts: the products-review "Details" field-rule preset
// (BulkImportModal.tsx's Fill blanks only / Keep existing / Use imported,
// sent per-row as a `_field_rules` JSON column) was previously read
// nowhere in classifyProducts -- every matched row always took the CSV's
// value for category/brand/unit/supplier/description/low_stock_threshold
// regardless of what the reviewer picked, and the `existing` products
// SELECT didn't even fetch those columns to compare against. Real
// transpiled classifyProducts against a fake products row that already
// has values set for these fields, confirming all three rules actually
// change `data` (and therefore both the reviewer's changes-diff and the
// real UPDATE write, which both read off this same object).
{
  const { classifyProducts } = moduleObj.exports
  const makeFakeProductsDb = (existingProducts = [], branches = [{ id: 1, name: 'Shop', is_default: 1 }]) => ({
    prepare: (sql) => ({
      all: async () => {
        if (/FROM import_job_files/.test(sql)) return []
        if (/FROM products/.test(sql)) return existingProducts.map(product => ({ is_active: 1, ...product }))
        if (/FROM branches/.test(sql)) return branches
        return []
      },
    }),
  })
  const row = (fields, rowNumber) => ({ _rowNumber: rowNumber, ...fields })
  const noImages = new Map()
  const existingMatch = {
    id: 42, sku: 'SKU-1', barcode: null, name: 'Existing Widget',
    cost_price_usd: 5, cost_price_khr: null, selling_price_usd: 10, selling_price_khr: null,
    category: 'Existing Category', brand: 'Existing Brand', unit: 'box',
    supplier: 'Existing Supplier', description: 'Existing description', low_stock_threshold: 25,
  }

  // 1) 'keep_existing' -- the CSV's value for that field must never reach
  // `data`; the existing product's own value survives untouched.
  {
    const db = makeFakeProductsDb([existingMatch])
    const results = await classifyProducts(db, [row({
      name: 'Existing Widget', sku: 'SKU-1', selling_price_usd: '10', cost_price_usd: '5',
      category: 'New Category From CSV', brand: 'New Brand From CSV',
      _field_rules: JSON.stringify({ category: 'keep_existing', brand: 'keep_existing' }),
    }, 1)], 'job-keep', null, noImages)
    const d = results[0].data
    assert.strictEqual(d.category, 'Existing Category', '"Keep existing" must preserve the existing category, not the CSV\'s')
    assert.strictEqual(d.brand, 'Existing Brand', '"Keep existing" must preserve the existing brand, not the CSV\'s')
  }

  // 2) 'merge_blank_only' ("Fill blanks only") -- an existing field that
  // already has a value is preserved even though the CSV carries a
  // different one; the low_stock_threshold case also confirms this
  // isn't string-only (existing value is a number).
  {
    const db = makeFakeProductsDb([existingMatch])
    const results = await classifyProducts(db, [row({
      name: 'Existing Widget', sku: 'SKU-1', selling_price_usd: '10', cost_price_usd: '5',
      supplier: 'New Supplier From CSV', low_stock_threshold: '5',
      _field_rules: JSON.stringify({ supplier: 'merge_blank_only', low_stock_threshold: 'merge_blank_only' }),
    }, 1)], 'job-fill-blanks-existing-set', null, noImages)
    const d = results[0].data
    assert.strictEqual(d.supplier, 'Existing Supplier', '"Fill blanks only" must not overwrite an already-filled existing supplier')
    assert.strictEqual(d.low_stock_threshold, 25, '"Fill blanks only" must not overwrite an already-set existing low_stock_threshold')
  }

  // 3) 'merge_blank_only' when the EXISTING field actually is blank -- the
  // CSV's value should land, since there's nothing existing to preserve.
  {
    const blankMatch = { ...existingMatch, description: null }
    const db = makeFakeProductsDb([blankMatch])
    const results = await classifyProducts(db, [row({
      name: 'Existing Widget', sku: 'SKU-1', selling_price_usd: '10', cost_price_usd: '5',
      description: 'New description from CSV',
      _field_rules: JSON.stringify({ description: 'merge_blank_only' }),
    }, 1)], 'job-fill-blanks-existing-blank', null, noImages)
    assert.strictEqual(results[0].data.description, 'New description from CSV', '"Fill blanks only" should let the CSV fill in a field the existing product left blank')
  }

  // 4) 'use_imported' (and no rule at all) -- unchanged default behavior,
  // CSV value wins, same as before this fix existed.
  {
    const db = makeFakeProductsDb([existingMatch])
    const results = await classifyProducts(db, [row({
      name: 'Existing Widget', sku: 'SKU-1', selling_price_usd: '10', cost_price_usd: '5',
      category: 'New Category From CSV', unit: 'case',
      _field_rules: JSON.stringify({ category: 'use_imported' }),
    }, 1)], 'job-use-imported', null, noImages)
    const d = results[0].data
    assert.strictEqual(d.category, 'New Category From CSV', '"Use imported" must still let the CSV value win')
    assert.strictEqual(d.unit, 'case', 'A field with no rule set at all must still default to using the imported value')
  }

  // 5) A brand-new product (no match) ignores _field_rules entirely --
  // there's nothing existing to reconcile against, so the CSV's values
  // pass through exactly as a create always has.
  {
    const db = makeFakeProductsDb([])
    const results = await classifyProducts(db, [row({
      name: 'Brand New Widget', selling_price_usd: '10', cost_price_usd: '5',
      category: 'Whatever Category',
      _field_rules: JSON.stringify({ category: 'keep_existing' }),
    }, 1)], 'job-no-match', null, noImages)
    assert.strictEqual(results[0].data.category, 'Whatever Category', 'A new-product row has no existing match to keep, so the CSV value is used regardless of the field rule')
  }

  console.log('PASS classifyProducts now actually applies the Details field-rule preset (keep_existing/merge_blank_only/use_imported) sent via `_field_rules`, previously a no-op read nowhere in this file')
}

// Part 327: 'fill_blank' job-level import mode -- applyFillBlankOnlyMode,
// exercised through the real classifyProducts (same pattern as the
// _field_rules block above: real transpiled source, fake products/
// branches db). Confirms (1) an already-filled existing field survives a
// differing CSV value, (2) a genuinely blank existing field still gets
// filled from the CSV, and (3) an unmatched (brand-new) row is
// unaffected -- the mode only ever reconciles against something that
// already exists. The write-time half of this mode's contract (stock/
// batch statements never emitted for a fill_blank matched row) lives in
// materializeImportChunk, which needs a full D1-batch mock this pure
// test file doesn't have -- not covered here, flagged in progress.md.
{
  const { classifyProducts } = moduleObj.exports
  const makeFakeProductsDb = (existingProducts = [], branches = [{ id: 1, name: 'Shop', is_default: 1 }]) => ({
    prepare: (sql) => ({
      all: async () => {
        if (/FROM import_job_files/.test(sql)) return []
        if (/FROM products/.test(sql)) return existingProducts.map(product => ({ is_active: 1, ...product }))
        if (/FROM branches/.test(sql)) return branches
        return []
      },
    }),
  })
  const row = (fields, rowNumber) => ({ _rowNumber: rowNumber, ...fields })
  const noImages = new Map()
  const fillBlankPolicy = JSON.stringify({ import_mode: 'fill_blank' })
  const existingFilled = {
    id: 77, sku: 'SKU-FB', barcode: null, name: 'Fillable Widget',
    cost_price_usd: 5, cost_price_khr: null, selling_price_usd: 10, selling_price_khr: null,
    category: 'Existing Category', categories: 'Existing Category', brand: 'Existing Brand', brands: 'Existing Brand',
    unit: 'box', supplier: 'Existing Supplier', description: 'Existing description', low_stock_threshold: 25,
    barcode_col_placeholder: undefined,
  }

  // 1) Already-filled existing fields survive a differing CSV value.
  {
    const db = makeFakeProductsDb([existingFilled])
    const results = await classifyProducts(db, [row({
      name: 'Fillable Widget', sku: 'SKU-FB', selling_price_usd: '10', cost_price_usd: '5',
      category: 'New Category From CSV', description: 'New description from CSV', unit: 'case',
    }, 1)], 'job-fill-blank-existing-set', fillBlankPolicy, noImages)
    const d = results[0].data
    assert.strictEqual(d.category, 'Existing Category', 'fill_blank must not overwrite an already-filled existing category')
    assert.strictEqual(d.description, 'Existing description', 'fill_blank must not overwrite an already-filled existing description')
    assert.strictEqual(d.unit, 'box', 'fill_blank must not overwrite an already-filled existing unit')
  }

  // 2) A genuinely blank existing field still gets filled from the CSV.
  {
    const blankMatch = { ...existingFilled, barcode: null, supplier: null }
    const db = makeFakeProductsDb([blankMatch])
    const results = await classifyProducts(db, [row({
      name: 'Fillable Widget', sku: 'SKU-FB', selling_price_usd: '10', cost_price_usd: '5',
      barcode: 'NEWBARCODE123', supplier: 'New Supplier From CSV',
    }, 1)], 'job-fill-blank-existing-blank', fillBlankPolicy, noImages)
    const d = results[0].data
    assert.strictEqual(d.barcode, 'NEWBARCODE123', 'fill_blank should let the CSV fill in a barcode the existing product left blank')
    assert.strictEqual(d.supplier, 'New Supplier From CSV', 'fill_blank should let the CSV fill in a supplier the existing product left blank')
  }

  // 3) An unmatched (brand-new) row is unaffected by fill_blank -- CSV
  // values pass through exactly as an ordinary create always has.
  {
    const db = makeFakeProductsDb([])
    const results = await classifyProducts(db, [row({
      name: 'Brand New Fillable Widget', selling_price_usd: '10', cost_price_usd: '5',
      category: 'Whatever Category', description: 'Whatever description',
    }, 1)], 'job-fill-blank-no-match', fillBlankPolicy, noImages)
    const d = results[0].data
    assert.strictEqual(d.category, 'Whatever Category', 'A new-product row has no existing match to preserve, so the CSV value is used regardless of fill_blank')
    assert.strictEqual(d.description, 'Whatever description', 'A new-product row has no existing match to preserve, so the CSV value is used regardless of fill_blank')
  }

  console.log('PASS classifyProducts fill_blank mode (Part 327): already-filled existing fields survive a differing CSV value, a genuinely blank existing field still gets filled, and an unmatched row is unaffected')
}

// Part 329: Customer Portal description-column import mapping --
// buildDescriptionFromColumns (pure) plus classifyProducts confirming an
// explicit `description` column still wins outright over the named
// section columns.
{
  const { buildDescriptionFromColumns, classifyProducts } = moduleObj.exports

  // 1) Introduction alone stays a plain, unlabeled paragraph -- no
  // section columns present means nothing for parseProductDescription
  // to key off, same shape as a hand-typed one-paragraph description.
  {
    const text = buildDescriptionFromColumns({ introduction: 'A gentle everyday cleanser.' })
    assert.strictEqual(text, 'A gentle everyday cleanser.', 'Introduction alone should come back as plain unlabeled text')
  }

  // 2) All five columns assemble into the labeled text
  // productDetailSections.ts's parser recognizes, in a stable order,
  // official product name/features/who-for/ingredients each on their
  // own labeled block.
  {
    const text = buildDescriptionFromColumns({
      introduction: 'Daily face wash for sensitive skin.',
      official_product_name: 'Gentle Face Wash 200ml',
      'features_&_benefits': 'Soap-free\nFragrance-free',
      'who_is_it_for?': 'Sensitive or reactive skin types',
      ingredients: 'Aqua, Glycerin, Panthenol',
    })
    assert.ok(text.startsWith('Daily face wash for sensitive skin.'), 'Leading text should be the unlabeled intro')
    assert.ok(text.includes('Official Product Name: Gentle Face Wash 200ml'), 'Official product name should be labeled')
    assert.ok(text.includes('Features & Benefits:\nSoap-free\nFragrance-free'), 'Features & Benefits should be labeled with its content')
    assert.ok(text.includes('Who is it for?:\nSensitive or reactive skin types'), 'Who is it for? should be labeled with its content')
    assert.ok(text.includes('Ingredients:\nAqua, Glycerin, Panthenol'), 'Ingredients should be labeled with its content')
  }

  // 3) Punctuation-free header fallbacks (an export tool that strips
  // "&"/"?" from headers) still resolve to the same sections.
  {
    const text = buildDescriptionFromColumns({
      features_and_benefits: 'Long-lasting',
      who_is_it_for: 'Everyone',
    })
    assert.ok(text.includes('Features & Benefits:\nLong-lasting'), 'features_and_benefits fallback header should still map to Features & Benefits')
    assert.ok(text.includes('Who is it for?:\nEveryone'), 'who_is_it_for fallback header should still map to Who is it for?')
  }

  // 4) No description columns at all -> empty string, not a stray
  // separator or whitespace.
  {
    assert.strictEqual(buildDescriptionFromColumns({}), '', 'No description-section columns present should produce an empty string')
  }

  // 5) Through classifyProducts: a row with only the named section
  // columns (no `description` column) gets the assembled text written
  // to data.description for a brand-new product.
  {
    const db = {
      prepare: (sql) => ({
        all: async () => {
          if (/FROM import_job_files/.test(sql)) return []
          if (/FROM products/.test(sql)) return []
          if (/FROM branches/.test(sql)) return [{ id: 1, name: 'Shop', is_default: 1 }]
          return []
        },
      }),
    }
    const results = await classifyProducts(db, [{
      _rowNumber: 1,
      product: 'Gentle Face Wash',
      selling_price_usd: '12', cost_price_usd: '6',
      introduction: 'Daily face wash for sensitive skin.',
      ingredients: 'Aqua, Glycerin',
    }], 'job-description-columns', null, new Map())
    assert.strictEqual(results[0].data.name, 'Gentle Face Wash', 'The "Product" column should match by name, same as the name/product_name aliases')
    assert.ok(String(results[0].data.description).includes('Daily face wash for sensitive skin.'), 'Assembled description should include the intro text')
    assert.ok(String(results[0].data.description).includes('Ingredients:\nAqua, Glycerin'), 'Assembled description should include the labeled Ingredients section')
  }

  // 6) An explicit `description` column wins outright over the named
  // section columns, even when both are present on the same row.
  {
    const db = {
      prepare: (sql) => ({
        all: async () => {
          if (/FROM import_job_files/.test(sql)) return []
          if (/FROM products/.test(sql)) return []
          if (/FROM branches/.test(sql)) return [{ id: 1, name: 'Shop', is_default: 1 }]
          return []
        },
      }),
    }
    const results = await classifyProducts(db, [{
      _rowNumber: 1,
      name: 'Widget With Explicit Description',
      selling_price_usd: '12', cost_price_usd: '6',
      description: 'The explicit description column.',
      introduction: 'This should be ignored.',
    }], 'job-description-column-wins', null, new Map())
    assert.strictEqual(results[0].data.description, 'The explicit description column.', 'An explicit description column must win outright over the assembled section columns')
  }

  console.log('PASS buildDescriptionFromColumns / classifyProducts Customer Portal description-column import mapping (Part 329)')
}

// preserveExistingMoneyOnBlankCells -- a matched merge row whose money cell
// is BLANK must keep the product's existing value, never write the
// normalizer's 0 over it. Measured on the Aug-30 migration audit: the
// snapshot file's warehouse twin rows carry blank cost cells and wiped 61
// products' real costs (an explicit "0" in the file must still land as 0).
{
  const { classifyProducts, preserveExistingMoneyOnBlankCells } = moduleObj.exports
  assert.strictEqual(typeof preserveExistingMoneyOnBlankCells, 'function', 'preserveExistingMoneyOnBlankCells should be exported')

  // Pure helper behavior first.
  {
    const data = { cost_price_usd: 0, cost_price_khr: 0, selling_price_usd: 45, wholesale_price_usd: 0 }
    const match = { cost_price_usd: 38, cost_price_khr: 155800, selling_price_usd: 45, wholesale_price_usd: 40 }
    preserveExistingMoneyOnBlankCells(data, match, { name: 'X', selling_price_usd: '45' })
    assert.strictEqual(data.cost_price_usd, 38, 'blank cost cell must keep the existing cost')
    assert.strictEqual(data.cost_price_khr, 155800, 'blank khr cost cell must keep the existing khr cost')
    assert.strictEqual(data.wholesale_price_usd, 40, 'blank wholesale cell on a matched row must keep the existing wholesale price')
    assert.strictEqual(data.selling_price_usd, 45, 'provided selling cell is untouched')
  }
  {
    const data = { cost_price_usd: 0 }
    preserveExistingMoneyOnBlankCells(data, { cost_price_usd: 38 }, { cost_price_usd: '0' })
    assert.strictEqual(data.cost_price_usd, 0, 'an EXPLICIT 0 in the file must still land as 0')
  }
  {
    const data = { cost_price_usd: 0 }
    preserveExistingMoneyOnBlankCells(data, { cost_price_usd: 38 }, { purchase_price_usd: '7.5' })
    assert.strictEqual(data.cost_price_usd, 0, 'a value under a legacy alias header counts as provided (normalizer already read it)')
  }
  {
    const data = { cost_price_usd: 0 }
    preserveExistingMoneyOnBlankCells(data, null, {})
    assert.strictEqual(data.cost_price_usd, 0, 'no match (create path) is a no-op')
  }

  for (const currency of ['usd', 'khr']) {
    const field = `cost_price_${currency}`
    for (const unknown of [null, '', 'NULL']) {
      const data = { [field]: null }
      preserveExistingMoneyOnBlankCells(data, { [field]: 38 }, { [field]: unknown, [`purchase_price_${currency}`]: '9', [`cost_${currency}`]: '8' })
      assert.strictEqual(data[field], 38, 'blank canonical keeps existing despite stale lower alias')
    }
  }

  // End-to-end through the real classify: matched row, blank cost cell.
  const makeFakeProductsDb = (existingProducts = [], branches = [{ id: 1, name: 'Shop', is_default: 1 }]) => ({
    prepare: (sql) => ({
      all: async () => {
        if (/FROM import_job_files/.test(sql)) return []
        if (/FROM products/.test(sql)) return existingProducts.map(product => ({ is_active: 1, ...product }))
        if (/FROM branches/.test(sql)) return branches
        return []
      },
    }),
  })
  const existing = {
    id: 61, sku: 'SKU-COST', barcode: null, name: 'Cost Keeper',
    cost_price_usd: 38, cost_price_khr: null, selling_price_usd: 45, selling_price_khr: null,
    category: 'Cat', brand: 'Brand', unit: 'pcs', supplier: null, description: null, low_stock_threshold: 10,
  }
  {
    const db = makeFakeProductsDb([existing])
    const results = await classifyProducts(db, [{
      _rowNumber: 1, name: 'Cost Keeper', sku: 'SKU-COST',
      selling_price_usd: '45', cost_price_usd: '',
    }], 'job-blank-cost-keeps', null, new Map())
    assert.strictEqual(results[0].data.cost_price_usd, 38, 'merge: a matched row with a blank cost cell must keep the existing cost, not zero it')
  }
  {
    const db = makeFakeProductsDb([existing])
    const results = await classifyProducts(db, [{
      _rowNumber: 1, name: 'Cost Keeper', sku: 'SKU-COST',
      selling_price_usd: '45', cost_price_usd: '0',
    }], 'job-explicit-zero-lands', null, new Map())
    // `=== 0` not strictEqual: normalizeImportMoney('0') yields -0 (round-up
    // implementation detail; stores as 0.0 in SQLite) and strictEqual is
    // SameValue, which tells -0 from 0.
    assert.ok(results[0].data.cost_price_usd === 0, 'merge: an explicit 0 cost in the file must still land as 0')
  }
  {
    const db = makeFakeProductsDb([existing])
    const results = await classifyProducts(db, [{
      _rowNumber: 1, name: 'Cost Keeper', sku: 'SKU-COST',
      selling_price_usd: '45', cost_price_usd: '', _action: 'override_replace',
    }], 'job-override-respected', null, new Map())
    assert.strictEqual(results[0].data.cost_price_usd, 38, 'the choice "update details" takes what the row states, and an empty cell states nothing')
  }

  console.log('PASS preserveExistingMoneyOnBlankCells -- blank money cells on matched merge rows keep existing values (61-product cost-wipe regression)')
}

}

runAsyncTests().catch((error) => {
  console.error('FAIL', error)
  process.exitCode = 1
})
