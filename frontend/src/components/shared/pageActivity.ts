import { createContext, useMemo } from 'react'
import { useApp } from '../../app/AppContextCore.tsx'

/** The page a component is drawn in, through portals too: App.tsx keeps left pages mounted. */
export const PageSlotId = createContext<string | undefined>(undefined)

type PageActivityContext = {
  page?: string
}

export function useIsPageActive(pageId: string): boolean {
  const { page } = useApp() as PageActivityContext
  return useMemo(() => page === pageId, [page, pageId])
}
