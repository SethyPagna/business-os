// An inline fallback (`tr('key', 'English', 'Khmer')`, `t('key') || 'English'`) must say what the language pack says for that
// key. The website editor, the bell and the three failure keys must match exactly. Older files still carry differences:
// their counts below may only go down, and a file not listed here must have none.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { SRC, parseSource } from './storefrontCopyScan.ts'
import { getPortalLanguageText } from '../src/components/catalog/portalLanguagePacks.ts'

const IN_STOREFRONT = /[\\/]components[\\/]catalog[\\/]/

type Pack = Record<string, string>
// The same leaf-key flattening AppContext.tsx applies: the last one wins.
function flatten(input: Record<string, unknown>, target: Pack = {}): Pack {
  for (const [key, value] of Object.entries(input)) {
    if (value == null || Array.isArray(value)) continue
    if (typeof value === 'object') flatten(value as Record<string, unknown>, target)
    else target[key] = String(value)
  }
  return target
}
const pack = (name: string): Pack => flatten(JSON.parse(fs.readFileSync(path.join(SRC, 'lang', name), 'utf8')))
const en = pack('en.json')
const km = pack('km.json')

const EXACT_FILES = /^components\/(catalog\/|shared\/NotificationCenter\.tsx)/
const EXACT_KEYS = new Set(['update_failed', 'load_failed', 'cannot_manage_admin_account'])
// Calls whose string arguments are not a key and its words.
const NOT_COPY = /^(can|getAttribute\|\||setProperty|setAttribute|isActionOverriddenOff|exportReceiptPdf|toggleActionOverride|createContact|updateContact|deleteContact|push|replayRecorded.*|hubAnchor|group|get\|\||current|useHubSection|sortChoice|value|field|row|act|selectedConflictErrorMessage)$/

// The public website is read by Google Translate, which gets these short pack words wrong ("Retry" becomes Spanish "to
// review"), so the storefront keeps its own English for keys the admin app shares (portalGoogleWording.test.ts).
const STOREFRONT_WORDS: Record<string, string> = {
  retry: 'Try again', back: 'Go back', clear: 'Reset', refreshing: 'Updating…', selected: 'selected', products: 'products', perPage: 'Per page', discounts: 'Discount',
}

type Difference = { key: string; line: number; english: string | null }
const literal = (node: ts.Node | undefined): string | null => (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null)
const calleeName = (node: ts.Expression): string => (ts.isIdentifier(node) ? node.text : ts.isPropertyAccessExpression(node) ? node.name.text : '')
const hasKhmer = (value: string): boolean => /[ក-៿]/.test(value)

function differences(source: ts.SourceFile): Difference[] {
  const found: Difference[] = []
  const add = (node: ts.Node, key: string, english: string | null, khmer: string | null, callee: string) => {
    if (NOT_COPY.test(callee) || english === '' || khmer === '') return
    const enBad = english !== null && english !== en[key]
    // A storefront visitor's Khmer has one source, the storefront's own word list (storefrontKhmerPackAgreement.test.ts).
    const wantKhmer = (IN_STOREFRONT.test(source.fileName) && !key.startsWith('portal_a11y_') && getPortalLanguageText('km', key)) || km[key]
    const kmBad = khmer !== null && wantKhmer !== undefined && hasKhmer(khmer) && khmer !== wantKhmer
    if (enBad || kmBad) found.push({ key, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, english: enBad ? english : null })
  }
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const args = node.arguments
      for (let i = 0; i + 1 < args.length; i += 1) {
        const key = literal(args[i])
        if (key !== null && en[key] !== undefined && literal(args[i + 1]) !== null) {
          add(node, key, literal(args[i + 1]), literal(args[i + 2]), calleeName(node.expression))
          break
        }
      }
    }
    if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.BarBarToken || node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
      let left: ts.Expression = node.left
      while (ts.isParenthesizedExpression(left)) left = left.expression
      const right = literal(node.right)
      if (right !== null && ts.isCallExpression(left) && left.arguments.length >= 1) {
        const key = literal(left.arguments[0])
        if (key !== null && en[key] !== undefined) add(node, key, hasKhmer(right) ? null : right, hasKhmer(right) ? right : null, `${calleeName(left.expression)}||`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

// Control: a planted difference is seen, a matching fallback is not.
const planted = ts.createSourceFile('planted.ts', "tr('retry', 'Try again'); t('retry') || 'Retry'; copy('back', 'Back', 'ថយ')", ts.ScriptTarget.Latest, true)
assert.deepEqual(differences(planted).map((difference) => difference.key), ['retry', 'back'])

const BASELINE: Record<string, number> = {
  'api/branchRuleErrors.ts': 3, 'components/auth/Login.tsx': 10, 'components/auth/password/NewPasswordFields.tsx': 1, 'components/branches/Branches.tsx': 27,
  'components/branches/BranchesHubPage.tsx': 1, 'components/branches/TransferModal.tsx': 15, 'components/contacts/ArInvoicesSection.tsx': 1, 'components/contacts/ContactImportModal.tsx': 4,
  'components/contacts/contactResolveAdapter.ts': 1, 'components/contacts/Contacts.tsx': 4, 'components/contacts/CustomerFormModal.tsx': 2, 'components/contacts/CustomerGenderRestorationModal.tsx': 2,
  'components/contacts/CustomerPurchasesReportModal.tsx': 5, 'components/contacts/CustomersTab.tsx': 11, 'components/contacts/DeliveryContactReportModal.tsx': 4, 'components/contacts/DeliveryTab.tsx': 14,
  'components/contacts/DuplicatesTab.tsx': 3, 'components/contacts/SaleLinkConflictsSection.tsx': 2, 'components/contacts/shared.tsx': 1, 'components/contacts/StockInInvoicesSection.tsx': 6,
  'components/contacts/SupplierPurchasesModal.tsx': 7, 'components/contacts/SuppliersTab.tsx': 16, 'components/dashboard/Dashboard.tsx': 50, 'components/fees/ExpenseLabelManagerModal.tsx': 1,
  'components/fees/FeeForm.tsx': 12, 'components/fees/FeesPage.tsx': 4, 'components/files/FilePickerModal.tsx': 3, 'components/files/FilesPage.tsx': 16,
  'components/files/FilesProvidersTab.tsx': 2, 'components/files/FilesResponsesTab.tsx': 3, 'components/imports/ServerImportReviewScreen.tsx': 2, 'components/inventory/FastStockInModal.tsx': 4,
  'components/inventory/Inventory.tsx': 48, 'components/inventory/InventoryImportModal.tsx': 10, 'components/inventory/InventoryMovementsSurface.tsx': 9, 'components/inventory/InventoryProductsSurface.tsx': 6,
  'components/inventory/InventoryStockModals.tsx': 1, 'components/inventory/ManageBatchesModal.tsx': 10, 'components/inventory/MovementDetailFloat.tsx': 1, 'components/inventory/ProductDetailModal.tsx': 6,
  'components/inventory/StockConditionTagRow.tsx': 2, 'components/loyalty-points/LoyaltyPointsPage.tsx': 9, 'components/navigation/Sidebar.tsx': 2, 'components/notes/NotesPage.tsx': 1,
  'components/pos/AddressPresetPicker.tsx': 6, 'components/pos/CartItem.tsx': 3, 'components/pos/POS.tsx': 32, 'components/pos/ProductDetailSheet.tsx': 8,
  'components/pos/QuickAddModal.tsx': 1, 'components/products/DeleteConfirmModal.tsx': 2, 'components/products/DuplicateResolverControl.tsx': 2, 'components/products/ExportFieldsModal.tsx': 1,
  'components/products/forms/ProductForm.tsx': 53, 'components/products/forms/VariantFormModal.tsx': 11, 'components/products/helpers/productGroupViewHelpers.ts': 5, 'components/products/helpers/productMenuHelpers.ts': 4,
  'components/products/import/BulkImportModal.tsx': 28, 'components/products/import/ImportHub.tsx': 1, 'components/products/import/importTemplateRouter.ts': 11, 'components/products/import/ProductServerImportReviewScreen.tsx': 2,
  'components/products/import/StockActionImportModal.tsx': 15, 'components/products/lookups/ManageBrandsModal.tsx': 2, 'components/products/MergeDuplicatesReviewModal.tsx': 3, 'components/products/MergeStockChoiceDialog.tsx': 4,
  'components/products/ProductDuplicatesTab.tsx': 10, 'components/products/productResolveAdapter.ts': 2, 'components/products/Products.tsx': 15, 'components/products/ProductsImageOnlyView.tsx': 3,
  'components/products/SelectedConflictMergeReviewModal.tsx': 14, 'components/products/StockChangeSection.tsx': 4, 'components/products/StockInSessionsSection.tsx': 11, 'components/products/surfaces/AttributeSupplierModal.tsx': 1,
  'components/products/surfaces/HeaderActions.tsx': 2, 'components/products/surfaces/ProductDetailModal.tsx': 5, 'components/products/surfaces/ProductDetailReport.tsx': 6, 'components/products/TaggedStockRows.tsx': 1,
  'components/promotions/PromotionsPage.tsx': 11, 'components/receipt-settings/AllFieldsPanel.tsx': 2, 'components/receipt-settings/constants.ts': 19, 'components/receipt-settings/FieldOrderManager.tsx': 10,
  'components/receipt-settings/PrintSettings.tsx': 2, 'components/receipt-settings/ReceiptSettings.tsx': 22, 'components/returns/EditReturnModal.tsx': 19, 'components/returns/helpers/returnReasonPresets.ts': 5,
  'components/returns/NewReturnModal.tsx': 42, 'components/returns/NewSupplierReturnModal.tsx': 16, 'components/returns/ReplacementChoiceList.tsx': 2, 'components/returns/ReturnDetailModal.tsx': 8,
  'components/returns/Returns.tsx': 14, 'components/returns/ReturnsBulkActionModal.tsx': 6, 'components/returns/ReturnsListSurface.tsx': 4, 'components/review/ReviewLogsPage.tsx': 2,
  'components/review/ReviewQueue.tsx': 2,
  'components/sales/BulkSaleCancelModal.tsx': 4, 'components/sales/BulkSaleChangeModal.tsx': 8, 'components/sales/ExportModal.tsx': 9, 'components/sales/reports/GroupedReport.tsx': 7,
  'components/sales/reports/OverviewReport.tsx': 1, 'components/sales/reports/PeriodReport.tsx': 2, 'components/sales/reports/reportModel.ts': 18, 'components/sales/reports/SalesListReport.tsx': 6,
  'components/sales/reports/ShiftReport.tsx': 4, 'components/sales/ReportsHub.tsx': 8, 'components/sales/SaleCustomerActionModal.tsx': 1, 'components/sales/SaleDetailModal.tsx': 41,
  'components/sales/saleRecordValue.ts': 5, 'components/sales/Sales.tsx': 25, 'components/sales/SaleSettlementEditor.tsx': 5, 'components/sales/SalesImportModal.tsx': 6,
  'components/sales/SaleStatusWorkflow.tsx': 1, 'components/server/ServerPage.tsx': 32, 'components/shared/ActionHistoryBar.tsx': 4, 'components/shared/AvailabilityFilterOptions.tsx': 2,
  'components/shared/BackgroundImportTracker.tsx': 1, 'components/shared/CostCalculationFloat.tsx': 3, 'components/shared/DateEntryInput.tsx': 2, 'components/shared/DateTimeRangePicker.tsx': 13,
  'components/shared/ExportOptionsDialog.tsx': 2, 'components/shared/ExportRangeDialog.tsx': 1, 'components/shared/MinimizedWorkDismissButton.tsx': 1, 'components/shared/MinimizedWorkTray.tsx': 1,
  'components/shared/NotesWidget.tsx': 2, 'components/shared/ReasonListEditor.tsx': 1, 'components/shared/RecordDetailFloat.tsx': 1, 'components/shared/RecordsFloat.tsx': 1,
  'components/shared/SearchModeFilterOptions.tsx': 1, 'components/shared/StatsStrip.tsx': 2, 'components/shared/SupplierPickerField.tsx': 2, 'components/shared/WriteConflictModal.tsx': 3,
  'components/shifts/ShiftHeaderRow.tsx': 1, 'components/shifts/ShiftReportFigures.tsx': 2, 'components/shifts/ShiftSummary.tsx': 2, 'components/stock-session/StockSessionReviewStep.tsx': 1,
  'components/users/DeviceApprovals.tsx': 2, 'components/users/PasswordResetRequests.tsx': 2, 'components/users/PermissionSummaryList.tsx': 1, 'components/users/roleDiff.ts': 1,
  'components/users/SessionDurationPasswordDialog.tsx': 1, 'components/users/UserDetailSheet.tsx': 3, 'components/users/UserProfileModal.tsx': 21, 'components/users/Users.tsx': 25,
  'components/utils-settings/AuditLog.tsx': 6, 'components/utils-settings/Backup.tsx': 36, 'components/utils-settings/GeneralCustomerRepair.tsx': 1, 'components/utils-settings/LegacySubtotalRepair.tsx': 2,
  'components/utils-settings/OtpModal.tsx': 9, 'components/utils-settings/ResetData.tsx': 23, 'components/utils-settings/Settings.tsx': 3, 'components/utils-settings/SettingsHubPage.tsx': 1,
}

const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const full = path.join(dir, entry.name)
  return entry.isDirectory() ? walk(full) : /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : []
})

const problems: string[] = []
let total = 0
for (const file of walk(SRC)) {
  const name = path.relative(SRC, file).split(path.sep).join('/')
  const found = differences(parseSource(file))
    .filter((difference) => !(name.startsWith('components/catalog/') && difference.english !== null && STOREFRONT_WORDS[difference.key] === difference.english))
  total += found.length
  const where = (list: Difference[]) => list.map((difference) => `${name}:${difference.line} ${difference.key}`)
  const exact = EXACT_FILES.test(name) ? found : found.filter((difference) => EXACT_KEYS.has(difference.key))
  if (exact.length) problems.push(...where(exact))
  else if (found.length > (BASELINE[name] ?? 0)) problems.push(`${name}: ${found.length} differences, ${BASELINE[name] ?? 0} allowed`, ...where(found))
}
assert.deepEqual(problems, [], `inline fallbacks disagree with the language packs:\n${problems.join('\n')}`)

console.log(`PASS fallbacks match the packs where required (${total} older differences still allowed)`)
