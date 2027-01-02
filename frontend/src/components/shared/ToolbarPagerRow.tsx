import type { ReactNode } from 'react'

// 'phone' = one line from 390px: below it a Khmer button beside the pager cannot leave the pager on the centre line.
const ONE_LINE = {
  phone: {
    row: 'min-[390px]:grid-cols-[1fr_auto_1fr]',
    leading: '',
    pager: 'min-[390px]:col-span-1 min-[390px]:col-start-2 min-[390px]:row-start-1',
    trailing: 'min-[390px]:col-start-3',
    onePage: 'max-[389px]:hidden',
  },
  sm: {
    // Beside the menu of a small tablet a long count needs the room: the pager then gives way by a few pixels, a button never lies on it.
    row: 'sm:grid-cols-[minmax(max-content,1fr)_auto_minmax(max-content,1fr)]',
    leading: '',
    pager: 'sm:col-span-1 sm:col-start-2 sm:row-start-1',
    trailing: 'sm:col-start-3',
    onePage: 'max-sm:hidden',
  },
} as const

/**
 * Buttons at the two ends of a row and the pager on its exact centre line. When the three do not fit on one line the pager takes
 * its own centred line below; a button never does. Both side tracks are equal while there is room, so a missing button does not move the pager.
 * With a single page that second line is left out: the same pager stands below the list.
 * `inline-grid`, not `grid`: a phone-wide rule gives every `.grid` its own gap.
 */
export default function ToolbarPagerRow({ leading, children, trailing, oneLineFrom, onePage = false }: {
  leading?: ReactNode
  children: ReactNode
  trailing?: ReactNode
  oneLineFrom: 'phone' | 'sm'
  onePage?: boolean
}) {
  const at = ONE_LINE[oneLineFrom]
  const sides = Boolean(leading || trailing)
  return (
    <div data-toolbar-pager-row="" className={`inline-grid w-full min-w-0 grid-cols-2 items-center gap-x-1 gap-y-1 ${at.row}`}>
      {sides ? <div data-row-leading="" className={`col-start-1 row-start-1 flex min-w-0 items-center justify-start ${at.leading}`}>{leading}</div> : null}
      <div data-row-pager="" className={`col-span-2 col-start-1 flex min-w-0 items-center justify-center ${sides ? 'row-start-2' : 'row-start-1'} ${at.pager} ${onePage && sides ? at.onePage : ''}`}>{children}</div>
      {sides ? <div data-row-trailing="" className={`col-start-2 row-start-1 flex min-w-0 items-center justify-end ${at.trailing}`}>{trailing}</div> : null}
    </div>
  )
}
