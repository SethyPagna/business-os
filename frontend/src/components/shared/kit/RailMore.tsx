import type { RefObject } from 'react'
import MoreHorizontal from 'lucide-react/dist/esm/icons/more-horizontal.js'
import { useApp } from '../../../app/AppContextCore.tsx'
import ActionListMenu from '../../receipt/ActionListMenu.tsx'
import type { FoldedItem } from './railFold.ts'

/** The "..." button of a folded row and its vertical list. Always rendered so its width can be measured. */
export default function RailMore({ moreRef, hidden, className }: { moreRef: RefObject<HTMLDivElement | null>; hidden: FoldedItem[]; className: string }) {
  const { t } = useApp() as { t?: (key: string) => string | undefined }
  const label = t?.('more') || 'More'
  return (
    <div ref={moreRef} className="shrink-0" data-rail-more="" data-folded="">
      <ActionListMenu
        label={label}
        className={className}
        groups={[{ items: hidden.map((item) => ({ label: item.label, checked: item.checked, disabled: item.disabled, onSelect: () => item.element.click() })) }]}
      >
        <MoreHorizontal aria-hidden="true" className="h-4 w-4" />
      </ActionListMenu>
    </div>
  )
}
