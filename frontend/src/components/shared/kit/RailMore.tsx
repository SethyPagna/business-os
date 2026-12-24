import type { RefObject } from 'react'
import MoreHorizontal from 'lucide-react/dist/esm/icons/more-horizontal.js'
import { useApp } from '../../../app/AppContextCore.tsx'
import ActionListMenu from '../../receipt/ActionListMenu.tsx'
import type { FoldedItem } from './railFold.ts'

/**
 * The "..." button of a folded row and its vertical list. Always rendered so its width can be measured. When a choice
 * that is on had to fold, the button takes the open look and names it. `multiple`: several choices can be on at once.
 */
export default function RailMore({ moreRef, hidden, className, multiple, rowLabel }: { moreRef: RefObject<HTMLDivElement | null>; hidden: FoldedItem[]; className: string; multiple?: boolean; rowLabel?: string }) {
  const { t } = useApp() as { t?: (key: string) => string | undefined }
  const on = hidden.filter((item) => item.checked)
  // The row's name too, so two "..." buttons on one page do not sound alike.
  const more = [t?.('more') || 'More', rowLabel].filter(Boolean).join(', ')
  // Two by name, the rest as a number: ten filter names make a label nobody can use.
  const named = on.slice(0, 2).map((item) => item.label)
  if (on.length > named.length) named.push(`+${on.length - named.length}`)
  const label = on.length ? `${more}, ${t?.('selected') || 'Selected'}: ${named.join(', ')}` : more
  return (
    <div ref={moreRef} className="shrink-0" data-rail-more="" data-folded="">
      <ActionListMenu
        label={label}
        className={on.length ? `${className} chip-rail-item-on` : className}
        groups={[{ items: hidden.map((item) => ({ label: item.label, checked: item.checked, multiple, disabled: item.disabled, onSelect: () => item.element.click() })) }]}
      >
        <MoreHorizontal aria-hidden="true" className="h-4 w-4" />
      </ActionListMenu>
    </div>
  )
}
