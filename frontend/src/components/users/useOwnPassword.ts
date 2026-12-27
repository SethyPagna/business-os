import { useCallback } from 'react'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import { sendWithOwnPassword } from './ownPassword.ts'

type Tr = (key: string, fallback: string) => string

/** `withOwnPassword(send)` asks for the administrator's own password when the Worker wants it; null means the person closed the question. */
export function useOwnPassword(t: (key: string) => string | undefined, tr: Tr) {
  const { askForPassword, confirmDialog } = useConfirmDialog(t)
  const withOwnPassword = useCallback(<T>(send: (own: { currentPassword?: string }) => Promise<T>) => sendWithOwnPassword(send, (attempt) => askForPassword({
    title: tr('own_password_title', 'Enter your password'),
    message: tr('own_password_message', 'This change decides who controls the shop.'),
    note: tr('own_password_forgot', 'Forgot it? Another administrator can set a new one, or the person who looks after your system can give you a one-time link.'),
  }, attempt), tr), [askForPassword, tr])
  return { withOwnPassword, ownPasswordDialog: confirmDialog }
}
