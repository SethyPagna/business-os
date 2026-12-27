import { useVisualViewportInset } from '../../utils/useVisualViewportInset.ts'

/** Put inside a window that a page draws itself: while it is open the window rises above a phone keyboard. A window component of its own calls useVisualViewportInset() instead. */
export default function KeyboardRoom() {
  useVisualViewportInset()
  return null
}
