import { useEffect, useState, useSyncExternalStore } from 'react'
import { useApp } from '../../app/AppContextCore.tsx'
import { listWaitingDiscounts, onRequestNews, type WaitingDiscount } from '../../api/discountRequestTransport.ts'

// The requests that wait for the signed-in person: one list for the pop-up on every page and for the bell.

type WaitingApprovals = {
  waiting: readonly WaitingDiscount[]
  /** Closed with the x: still in the bell. */
  closed: ReadonlySet<number>
  /** The bell is open and shows them itself. */
  bellOpen: boolean
  /** The pages with an open window that nothing may lie over: a sale, a return. */
  busyPages: readonly string[]
}

const NOTHING: WaitingApprovals = { waiting: [], closed: new Set(), bellOpen: false, busyPages: [] }
let state = NOTHING
const answered = new Set<number>()
const listeners = new Set<() => void>()

function change(patch: Partial<WaitingApprovals>): void {
  state = { ...state, ...patch }
  for (const listener of [...listeners]) listener()
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

export const useWaitingApprovals = (): WaitingApprovals => useSyncExternalStore(subscribe, () => state)

export const closeApprovalPopup = (id: number): void => change({ closed: new Set([...state.closed, id]) })

/**
 * For a window in which somebody works on a sale or a return: while it is open the requests only count up in the bell.
 * `where` names the page for a part that can be drawn before its page is the open one; null holds nothing back.
 */
export function useNoApprovalPopups(where?: string | null): void {
  const { page } = useApp() as { page?: string }
  const [openedOn] = useState(page ?? '')
  const held = where === undefined ? openedOn : where
  useEffect(() => {
    if (held === null) return
    change({ busyPages: [...state.busyPages, held] })
    return () => { const at = state.busyPages.indexOf(held); change({ busyPages: state.busyPages.filter((_, index) => index !== at) }) }
  }, [held])
}

export const bellShowsApprovals = (bellOpen: boolean): void => { if (state.bellOpen !== bellOpen) change({ bellOpen }) }

export function approvalAnswered(id: number): void {
  answered.add(id)
  if (state.waiting.some((request) => request.id === id)) change({ waiting: state.waiting.filter((request) => request.id !== id) })
}

/** Reads the list now, and again only when a request was asked or may have been missed. Returns what stops it. */
export function watchWaitingApprovals(): () => void {
  let stopped = false
  const read = async () => {
    const waiting = await listWaitingDiscounts().catch(() => null)
    if (!waiting || stopped) return
    change({ waiting: waiting.filter((request) => !answered.has(request.id)) })
    // The bell comes half a minute after the page (App.tsx). With somebody waiting it comes now, so that a closed pop-up is found there.
    if (state.waiting.length) window.dispatchEvent(new Event('notification:activity'))
  }
  const stopListening = onRequestNews((news) => {
    if (news && news.status !== 'open') approvalAnswered(news.id)
    else if (!news || news.discount) void read()
  })
  void read()
  return () => { stopped = true; stopListening(); change({ ...NOTHING, busyPages: state.busyPages }) }
}
