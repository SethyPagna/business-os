// ICONS pass 1 (owner, 24 Dec 2026): one icon per meaning on the staff screens.
// Each row names a file, what the user reads there, what must be drawn and what
// that meaning no longer uses.
import assert from 'node:assert/strict'
import fs from 'node:fs'

type Row = {
  file: string
  meaning: string
  has?: RegExp[]
  lacks?: RegExp[]
}

const icon = (name: string) => new RegExp(`lucide-react/dist/esm/icons/${name}\\.js'`)

const ROWS: Row[] = [
  // Destinations
  { file: 'navigation/Sidebar.tsx', meaning: 'Branches, Users, Loyalty, Audit log', has: [/branches: Store,/, /users: UserCog,/, /loyalty_points: Gift,/, /audit_log: ScrollText,/], lacks: [icon('building-2'), icon('users'), icon('ticket')] },
  { file: 'navigation/Sidebar.tsx', meaning: 'Inventory page', has: [/inventory: PackageSearch,/], lacks: [icon('clipboard-list')] },
  { file: 'branches/BranchesHubPage.tsx', meaning: 'Branches overview', has: [/id: 'overview'[^\n]*icon: Store,/], lacks: [icon('building-2')] },
  { file: 'sales/SalesHubPage.tsx', meaning: 'Returns', has: [/id: 'returns'[^\n]*icon: Undo2,/], lacks: [icon('rotate-ccw')] },
  { file: 'contacts/Contacts.tsx', meaning: 'Suppliers', has: [/id: 'suppliers'[^\n]*icon: Factory /], lacks: [icon('warehouse')] },
  { file: 'utils-settings/SettingsHubPage.tsx', meaning: 'Users', has: [/id: 'users'[^\n]*icon: UserCog,/], lacks: [icon('users')] },
  { file: 'utils-settings/TelegramSummarySections.tsx', meaning: 'Returns and Expenses switches', has: [/returns_enabled', Icon: Undo2,/, /expenses_enabled', Icon: HandCoins,/], lacks: [icon('rotate-ccw'), icon('receipt')] },
  { file: 'loyalty-points/LoyaltyPointsPage.tsx', meaning: 'Loyalty point policy', has: [/<Gift className="h-5 w-5" \/>/], lacks: [icon('ticket')] },
  { file: 'products/surfaces/ProductDetailReport.tsx', meaning: 'Suppliers', has: [/icon: Factory,/], lacks: [icon('users')] },
  { file: 'stock-session/StockSessionSharedDetails.tsx', meaning: 'Supplier field', has: [/<IconField icon=\{Factory\}/], lacks: [icon('truck')] },
  { file: 'fees/FeesPage.tsx', meaning: 'No expenses', has: [/<HandCoins className="h-8 w-8/], lacks: [/<Receipt className="h-8 w-8/] },
  // Settings, Manage, Filters, Adjust stock
  { file: 'inventory/InventoryStockModals.tsx', meaning: 'Manage reasons', has: [/<Tags className="h-4 w-4"/], lacks: [icon('settings-2')] },
  { file: 'products/DeleteConfirmModal.tsx', meaning: 'Manage reasons', has: [/<Tags className="h-4 w-4"/], lacks: [icon('settings-2')] },
  { file: 'stock-session/StockSessionLineEntry.tsx', meaning: 'Manage reasons', has: [/<Tags className="h-4 w-4"/], lacks: [icon('settings-2')] },
  { file: 'inventory/ProductDetailModal.tsx', meaning: 'Adjust stock', has: [/<Boxes className="h-4 w-4 shrink-0" \/>\s*<span className="truncate">\{T\('adjust_stock'/], lacks: [icon('sliders-horizontal')] },
  { file: 'products/surfaces/ProductDetailModal.tsx', meaning: 'Adjust stock', has: [/<Boxes className="h-4 w-4" \/>/], lacks: [icon('sliders-horizontal')] },
  { file: 'server/ReadSwitchesPanel.tsx', meaning: 'Read switches', has: [/<ToggleRight className="h-4 w-4" \/>/], lacks: [icon('sliders-horizontal')] },
  // Refresh and Retry are one picture; Reopen keeps rotate-ccw
  { file: 'inventory/InventoryCheckCountEditor.tsx', meaning: 'Retry', has: [/failed \? <RefreshCw /], lacks: [icon('rotate-ccw')] },
  { file: 'inventory/InventoryCheckHistoryFloat.tsx', meaning: 'Retry', has: [/<RefreshCw /], lacks: [icon('rotate-ccw')] },
  { file: 'inventory/InventoryCheckRows.tsx', meaning: 'Retry', has: [/<RefreshCw /], lacks: [icon('rotate-ccw')] },
  { file: 'inventory/InventoryCheckTasksList.tsx', meaning: 'Retry', has: [/onClick=\{onRetry\}><RefreshCw /], lacks: [icon('rotate-ccw')] },
  { file: 'inventory/ProductDetailModal.tsx', meaning: 'Retry', has: [/<RefreshCw /], lacks: [icon('rotate-ccw')] },
  { file: 'products/ProductsImageOnlyView.tsx', meaning: 'Retry', has: [/<RefreshCw /], lacks: [icon('rotate-ccw')] },
  { file: 'shared/BackgroundImportTracker.tsx', meaning: 'Retry', has: [/<RefreshCw [^\n]*\{retryLabel\}/], lacks: [icon('rotate-ccw')] },
  { file: 'shifts/ShiftHistoryModal.tsx', meaning: 'Refresh', has: [/<RefreshCw [^\n]*t\('refresh'\)/], lacks: [icon('rotate-ccw')] },
  { file: 'pos/ShiftGate.tsx', meaning: 'Reload', has: [/<RefreshCw /], lacks: [icon('rotate-cw')] },
  { file: 'products/ProductDataGapsSection.tsx', meaning: 'Retry', has: [/<RefreshCw /], lacks: [icon('rotate-cw')] },
  { file: 'files/FilesProvidersTab.tsx', meaning: 'Refresh', has: [/<RefreshCw /], lacks: [icon('refresh-ccw')] },
  { file: 'files/FilesResponsesTab.tsx', meaning: 'Refresh', has: [/<RefreshCw /], lacks: [icon('refresh-ccw')] },
  { file: 'inventory/InventoryCheckApprovalPanel.tsx', meaning: 'Reopen line', has: [/<RotateCcw [^\n]*\/><\/LineButton>/], lacks: [icon('undo-2')] },
  // Records are History; Notes is a sticky note so the pencil means Edit
  { file: 'inventory/ProductDetailModal.tsx', meaning: 'Records', has: [/<History [^\n]*\/>[\s\S]{0,200}'field_history'/], lacks: [icon('scroll-text')] },
  { file: 'products/surfaces/ProductDetailModal.tsx', meaning: 'Stock records', has: [/<History [^\n]*\/>[\s\S]{0,200}'stock_records'/], lacks: [icon('scroll-text')] },
  { file: 'products/surfaces/ProductDetailReport.tsx', meaning: 'Stock records', has: [/movements: \{\s*icon: History,/], lacks: [icon('scroll-text')] },
  { file: 'navigation/Sidebar.tsx', meaning: 'Notes', has: [/notes: StickyNote,/], lacks: [icon('pencil')] },
  { file: 'notes/NotesPage.tsx', meaning: 'Notes', has: [/<StickyNote /], lacks: [icon('pencil')] },
  { file: 'shared/NotesWidget.tsx', meaning: 'Notes button', has: [/<StickyNote /], lacks: [icon('pencil')] },
  // Export downloads
  { file: 'shared/ExportMenu.tsx', meaning: 'Export', has: [/<Download className=\{iconClassName\} \/>/], lacks: [icon('upload')] },
  // Delete, remove, close, cancel, add, quantity, approve, close a count
  { file: 'shared/BackgroundImportTracker.tsx', meaning: 'Cancel, Approve, Close', has: [/<X [^\n]*\{cancelLabel\}/, /<Check [^\n]*\{approveLabel\}/, /<X [^\n]*\{closeLabel\}/], lacks: [icon('play-circle')] },
  { file: 'shared/AppUpdateBanner.tsx', meaning: 'Dismiss', has: [/<X className="h-4 w-4"/], lacks: [/>×</] },
  { file: 'pos/CartItem.tsx', meaning: 'Quantity', has: [/<Minus [^>]*\/><\/button>/, /<Plus [^>]*\/><\/button>/], lacks: [/>[-+−]<\/button>/] },
  { file: 'returns/EditReturnModal.tsx', meaning: 'Quantity', has: [/<Minus [^>]*\/><\/button>/, /<Plus [^>]*\/><\/button>/], lacks: [/>[-+−]<\/button>/] },
  { file: 'returns/NewReturnModal.tsx', meaning: 'Quantity and remove line', has: [/<Minus [^>]*\/><\/button>/, /<Plus [^>]*\/><\/button>/, /title=\{T\('remove', 'Remove'\)\}><X /], lacks: [/>[-+−]<\/button>/] },
  { file: 'sales/SaleSettlementEditor.tsx', meaning: 'Remove payment line', has: [/<X className="h-4 w-4"/], lacks: [icon('trash-2')] },
  { file: 'stock-session/StockSessionItems.tsx', meaning: 'Remove line', has: [/<X className="h-4 w-4" \/>/], lacks: [icon('trash-2')] },
  { file: 'receipt-settings/FieldOrderManager.tsx', meaning: 'Remove divider', has: [/<X className="h-4 w-4" \/>/], lacks: [icon('trash-2')] },
  { file: 'inventory/InventoryCheckSessionsList.tsx', meaning: 'Closed count', has: [/Icon: Lock \}/], lacks: [icon('ban')] },
  { file: 'inventory/InventoryCheckApprovalPanel.tsx', meaning: 'Close count', has: [/<Lock className="h-5 w-5"/], lacks: [icon('ban')] },
  { file: 'inventory/InventoryCheckTasksList.tsx', meaning: 'Approve task', has: [/<Check className="h-4 w-4"/], lacks: [icon('badge-check')] },
  { file: 'products/ProductsImageOnlyView.tsx', meaning: 'Discard photo', has: [/<Trash2 /], lacks: [icon('x')] },
  { file: 'products/surfaces/ProductDetailModal.tsx', meaning: 'Add variant', has: [/<Plus className="h-4 w-4" \/>/], lacks: [icon('plus-circle')] },
  // View, Back, columns, expand, move, warning, error, merge, date, return options
  { file: 'shared/RecordsFloat.tsx', meaning: 'More details', has: [/<Eye className="h-4 w-4"/], lacks: [icon('info')] },
  { file: 'inventory/InventoryCheckTaskDetails.tsx', meaning: 'Task details', has: [/<Eye className=\{icon\}/], lacks: [icon('info'), icon('package')] },
  { file: 'notes/NotesPage.tsx', meaning: 'Back', has: [/<ArrowLeft /], lacks: [icon('chevron-left')] },
  { file: 'shared/NotesWidget.tsx', meaning: 'Back', has: [/<ArrowLeft /], lacks: [icon('chevron-left')] },
  { file: 'returns/NewReturnModal.tsx', meaning: 'Back', has: [/<ArrowLeft /], lacks: [icon('chevron-left')] },
  { file: 'sales/SaleStatusWorkflow.tsx', meaning: 'Back', has: [/<ArrowLeft /], lacks: [icon('chevron-left')] },
  { file: 'shared/BranchRedirectHost.tsx', meaning: 'Back', has: [/<ArrowLeft /], lacks: [icon('chevron-left')] },
  { file: 'shared/ColumnChooser.tsx', meaning: 'Choose columns', has: [/<Columns3 /], lacks: [icon('more-vertical')] },
  { file: 'inventory/InventoryProductsSurface.tsx', meaning: 'Expand and collapse', has: [/<ChevronRight /, /<ChevronDown /], lacks: [/[▸▾]/] },
  { file: 'inventory/InventoryMovementsSurface.tsx', meaning: 'Section collapse is named', has: [/toggleMovementSectionCollapsed\(section\.id\)\} aria-label=\{[^\n]*title=\{/] },
  { file: 'receipt-settings/FieldOrderManager.tsx', meaning: 'Move up and down', has: [/<ArrowUp /, /<ArrowDown /], lacks: [icon('chevron-up'), icon('chevron-down')] },
  { file: 'returns/EditReturnModal.tsx', meaning: 'Edit, warning, return options', has: [/<Pencil [^>]*\/>\{T\('edit'/, /<AlertTriangle [^>]*\/>\{T\('edit_return_warning'/, /<StockActionIcon action=\{option\.value\}/], lacks: [/option\.icon/, /[✏⚠]/] },
  { file: 'returns/helpers/returnOptions.ts', meaning: 'Return options', lacks: [/icon:/] },
  { file: 'utils-settings/GeneralCustomerMembershipRepair.tsx', meaning: 'Error box', has: [/role="alert"><AlertCircle /] },
  { file: 'utils-settings/GeneralCustomerRepair.tsx', meaning: 'Error box', has: [/role="alert"><AlertCircle /] },
  { file: 'utils-settings/SaleNotPaidStockRecovery.tsx', meaning: 'Error box', has: [/role="alert"><AlertCircle /] },
  { file: 'utils-settings/LegacySubtotalRepair.tsx', meaning: 'Warning or error box', has: [/needsNewPreview \? <AlertTriangle [^>]*\/> : <AlertCircle /] },
  { file: 'products/MergeDuplicatesReviewModal.tsx', meaning: 'Merge', has: [/<Merge /], lacks: [icon('git-merge')] },
  { file: 'branches/TransferModal.tsx', meaning: 'Date', has: [/<CalendarDays /], lacks: [icon('calendar')] },
  { file: 'products/ProductsImageOnlyControls.tsx', meaning: 'Category and Brand filters', has: [/t\('category'\), FolderTree,/, /t\('brand'\), Award,/], lacks: [icon('layers'), icon('tag')] },
]

let failures = 0
for (const row of ROWS) {
  try {
    const source = fs.readFileSync(new URL(`../src/components/${row.file}`, import.meta.url), 'utf8')
    for (const pattern of row.has || []) assert.ok(pattern.test(source), `${row.file} (${row.meaning}): expected ${pattern}`)
    for (const pattern of row.lacks || []) assert.ok(!pattern.test(source), `${row.file} (${row.meaning}): retired icon ${pattern}`)
    console.log(`PASS ${row.file} -- ${row.meaning}`)
  } catch (error) {
    failures++
    console.error(`FAIL ${(error as Error).message}`)
  }
}

if (failures) {
  console.error(`staffIconMeanings: ${failures} failing row(s)`)
  process.exit(1)
}
