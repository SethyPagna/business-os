import type { KeyboardEvent, PointerEvent } from 'react'
import { WIDTH_STEP_PX, widthAfterMove, type ResizeEdge } from './columnWidths.ts'

type Props = {
  label: string
  edge: ResizeEdge
  onResize: (rem: number) => void
  onReset: () => void
}

const startRem = (handle: HTMLElement): number => (handle.parentElement?.getBoundingClientRect().width ?? 0) / 16

/** The grip on the edge of a heading cell (which must be positioned). Mouse and keyboard only; it is not there below 1024px or on touch. */
export default function ColumnResizeHandle({ label, edge, onResize, onReset }: Props) {
  const drag = (event: PointerEvent<HTMLSpanElement>) => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return
    event.preventDefault()
    const handle = event.currentTarget
    const fromX = event.clientX
    const fromRem = startRem(handle)
    handle.setPointerCapture(event.pointerId)
    const move = (next: globalThis.PointerEvent) => onResize(widthAfterMove(fromRem, next.clientX - fromX, edge))
    const stop = () => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('lostpointercapture', stop)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('lostpointercapture', stop)
  }
  const step = (event: KeyboardEvent<HTMLSpanElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    onResize(widthAfterMove(startRem(event.currentTarget), event.key === 'ArrowRight' ? WIDTH_STEP_PX : -WIDTH_STEP_PX, edge))
  }
  return (
    <span
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      tabIndex={0}
      data-column-resize={edge}
      className={`absolute inset-y-0 z-10 hidden w-2 cursor-col-resize beside:!hidden select-none hover:bg-blue-400/50 focus-visible:bg-blue-500/70 focus-visible:outline-none lg:block [@media(pointer:coarse)]:!hidden ${edge === 'left' ? 'left-0' : 'right-0'}`}
      onPointerDown={drag}
      onKeyDown={step}
      onDoubleClick={onReset}
      onClick={(event) => event.stopPropagation()}
    />
  )
}
