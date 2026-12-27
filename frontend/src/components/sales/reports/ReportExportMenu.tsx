// A report's export: the download arrow with its word, so it is never a second "..." beside the column menu.
import Download from 'lucide-react/dist/esm/icons/download.js'
import LazyPortalMenu from '../../shared/LazyPortalMenu'
import type { OverflowMenuItem } from '../../shared/kit/OverflowMenu'

export default function ReportExportMenu({ label, items }: { label: string; items: OverflowMenuItem[] }) {
  return (
    <LazyPortalMenu
      align="auto"
      trigger={(
        <button type="button" className="reports-export-trigger">
          <Download className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{label}</span>
        </button>
      )}
      items={items.map((item) => ({ label: item.label, icon: item.icon, onClick: item.onSelect, disabled: item.disabled, color: 'gray' as const }))}
    />
  )
}
