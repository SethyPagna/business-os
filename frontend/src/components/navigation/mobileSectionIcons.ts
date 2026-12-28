import type { LucideIcon } from 'lucide-react'
import ArrowRightLeft from 'lucide-react/dist/esm/icons/arrow-right-left.js'
import BadgeDollarSign from 'lucide-react/dist/esm/icons/badge-dollar-sign.js'
import BadgePercent from 'lucide-react/dist/esm/icons/badge-percent.js'
import BarChart3 from 'lucide-react/dist/esm/icons/bar-chart-3.js'
import ClipboardCheck from 'lucide-react/dist/esm/icons/clipboard-check.js'
import ClipboardList from 'lucide-react/dist/esm/icons/clipboard-list.js'
import DatabaseBackup from 'lucide-react/dist/esm/icons/database-backup.js'
import Factory from 'lucide-react/dist/esm/icons/factory.js'
import Gift from 'lucide-react/dist/esm/icons/gift.js'
import HandCoins from 'lucide-react/dist/esm/icons/hand-coins.js'
import History from 'lucide-react/dist/esm/icons/history.js'
import ListChecks from 'lucide-react/dist/esm/icons/list-checks.js'
import ListTodo from 'lucide-react/dist/esm/icons/list-todo.js'
import Package from 'lucide-react/dist/esm/icons/package.js'
import PackagePlus from 'lucide-react/dist/esm/icons/package-plus.js'
import PackageSearch from 'lucide-react/dist/esm/icons/package-search.js'
import Radio from 'lucide-react/dist/esm/icons/radio.js'
import ScrollText from 'lucide-react/dist/esm/icons/scroll-text.js'
import Settings from 'lucide-react/dist/esm/icons/settings.js'
import Store from 'lucide-react/dist/esm/icons/store.js'
import Trash2 from 'lucide-react/dist/esm/icons/trash-2.js'
import Truck from 'lucide-react/dist/esm/icons/truck.js'
import Undo2 from 'lucide-react/dist/esm/icons/undo-2.js'
import UserCheck from 'lucide-react/dist/esm/icons/user-check.js'
import UserCog from 'lucide-react/dist/esm/icons/user-cog.js'
import Users from 'lucide-react/dist/esm/icons/users.js'
import { ConflictIcon } from '../shared/ConflictIcon.ts'

const ICONS_BY_SECTION: Record<string, LucideIcon> = {
  'branches:overview': Store,
  'inventory:products': PackageSearch,
  'inventory:sessions': ClipboardList,
  'inventory:tasks': ListTodo,
  'branches:transfers': ArrowRightLeft,
  'branches:rfid': Radio,
  'sales:sales': BadgeDollarSign,
  'sales:returns': Undo2,
  'sales:fees': HandCoins,
  'sales:reports': BarChart3,
  'contacts:customers': Users,
  'contacts:suppliers': Factory,
  'contacts:delivery': Truck,
  'contacts:members': UserCheck,
  'contacts:duplicates': ConflictIcon,
  'promotions:rules': ListChecks,
  'promotions:discounts': BadgePercent,
  'promotions:loyalty': Gift,
  'settings:settings': Settings,
  'settings:users': UserCog,
  'settings:backup': DatabaseBackup,
  'products:products': Package,
  'products:stock_changes': History,
  'products:stock_in_sessions': PackagePlus,
  'products:duplicates': ConflictIcon,
  'review:review': ClipboardCheck,
  'review:audit': ScrollText,
  'review:deleted': Trash2,
}

/** Every permission-filtered hub destination has a stable, local visual cue. */
export function getMobileSectionIcon(ownerId: string, sectionId: string): LucideIcon | null {
  return ICONS_BY_SECTION[`${ownerId}:${sectionId}`] || null
}
