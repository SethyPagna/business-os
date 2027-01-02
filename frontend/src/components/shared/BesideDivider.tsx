import { useLayoutEffect, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { useApp as useAppHook } from '../../app/AppContextCore.tsx'
import { useRoomBeside } from '../../utils/useViewport.ts'
import { holdSplit, moveSplit, rememberOpenRow, type Split } from './besideSplit.ts'

const useApp = useAppHook as unknown as () => { t: (key: string) => string }
const KEY_STEP_PX = 24
// A press that hardly moves is a click, not a drag.
const DRAG_FROM_PX = 3

/** The border of the details that stand beside a list (styles/main.css, body[data-beside]). Every window that stands there draws one. */
export default function BesideDivider() {
  const { t } = useApp()
  const room = useRoomBeside()
  const [split, setSplit] = useState<Split | null>(null)
  useLayoutEffect(rememberOpenRow)
  useLayoutEffect(() => room ? holdSplit(setSplit) : undefined, [room])
  // Both smallest widths fill the room: nothing to drag, and the details' own edge is the border.
  if (!room || (split && split.max <= split.min)) return null

  const percent = (px: number) => split ? Math.round(px / split.room * 100) : undefined

  // Only the line follows the pointer; the list and the details are laid out once, when it is let go.
  const drag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !split) return
    const line = event.currentTarget, fromX = event.clientX
    let moved = 0
    line.setPointerCapture(event.pointerId)
    const move = (next: globalThis.PointerEvent) => {
      const width = Math.min(split.max, Math.max(split.min, split.width - (next.clientX - fromX)))
      moved = split.width - width
      line.style.transform = `translateX(${moved}px)`
    }
    const drop = () => { if (Math.abs(moved) >= DRAG_FROM_PX) setSplit(moveSplit(split.width - moved)) }
    const end = () => {
      line.style.transform = ''
      line.removeEventListener('pointermove', move)
      line.removeEventListener('pointerup', drop)
      line.removeEventListener('lostpointercapture', end)
    }
    line.addEventListener('pointermove', move)
    line.addEventListener('pointerup', drop)
    line.addEventListener('lostpointercapture', end)
  }
  const step = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!split || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
    event.preventDefault()
    setSplit(moveSplit(split.width + (event.key === 'ArrowLeft' ? KEY_STEP_PX : -KEY_STEP_PX)))
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t('details_width')}
      aria-valuenow={percent(split?.width ?? 0)}
      aria-valuemin={percent(split?.min ?? 0)}
      aria-valuemax={percent(split?.max ?? 0)}
      title={t('resize_cart_panel_tip')}
      tabIndex={0}
      className="beside-divider"
      onPointerDown={drag}
      onKeyDown={step}
      onDoubleClick={() => setSplit(moveSplit(null))}
      onClick={(event) => event.stopPropagation()}
    />
  )
}
