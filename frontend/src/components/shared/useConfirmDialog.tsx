import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useApp as useAppHook } from '../../app/AppContextCore.tsx'
import ConfirmDialog, { type ConfirmDialogLayer, type ConfirmReviewItem } from './ConfirmDialog'
import Sentences from './Sentences.tsx'
import { RequiredMark } from './fieldMarks.tsx'

// The awaitable form of the shared ConfirmDialog -- the drop-in replacement
// for `if (!window.confirm(text)) return` (FX-ui, 27 Sep 2026). The owner
// rule is one compact, translated review dialog for every mutating action and
// never the browser's native confirm(); the native popup is off-brand, cannot
// be translated by the app and cannot show a before/after review.
//
//   const { askToConfirm, confirmDialog } = useConfirmDialog(t)
//   if (!(await askToConfirm({ title, message, items, danger: true }))) return
//   ...
//   return <>{...}{confirmDialog}</>
//
// askToConfirm() resolves true on Confirm (or Enter: Confirm takes focus on
// open) and false on Cancel, Escape, a tap outside or an unmount -- the same two
// outcomes native confirm() had, so a call site keeps its behaviour: the
// action on true, nothing on false. A `danger` ask focuses Cancel instead,
// so Enter cannot confirm a delete. Asking again while a
// question is open answers the earlier one false first, so no caller is ever
// left awaiting a promise that can no longer settle.
//
// The dialog opens on the nested layer unless the request says otherwise: a
// question the operator must answer before anything else happens belongs
// above whatever surface asked it, and half of these callers are modals
// (shared Modal portals to <body>, default z-1050; nested is z-1070, still
// under the toast layer).

type Translate = (key: string, fallback?: string) => string | undefined

export type ConfirmRequest = {
  title: ReactNode
  message?: ReactNode
  items?: ConfirmReviewItem[]
  note?: ReactNode
  confirmLabel?: ReactNode
  cancelLabel?: ReactNode
  danger?: boolean
  layer?: ConfirmDialogLayer
  /** A password ask for somebody other than the signed-in person (an administrator at a cashier's till): asks for the user name as well. */
  otherAccount?: boolean
}

// attempt: a password ask runs the action itself while the dialog stays open. It answers null when the action
// went through (or failed for a reason the caller handles outside the dialog) and the sentence to show inline
// when the password was refused, so staff can retype it. The user name is '' unless the ask has otherAccount.
type PasswordAttempt = (password: string, username: string) => Promise<string | null>
type PendingConfirm = ConfirmRequest & { resolve: (confirmed: boolean) => void; attempt?: PasswordAttempt }

// Every outcome but Confirm answers false.
function cancelPending(pending: PendingConfirm | null) {
  pending?.resolve(false)
}

// Escape answers no to the newest question, ahead of Modal's own rule for a question: that one listens on document, where a window that opened earlier hears
// the key first (the sale window). Here, not in Modal: Modal sits in app-shared, which the public catalog loads; this hook is admin-only.
// One listener, on window, added when this file loads (App.tsx imports it): the first node a key reaches, and ahead of every window that opens later. It stops
// the key there; a window that asked and listens for Escape itself would close under its own question.
const openQuestions: Array<() => void> = []
if (typeof window !== 'undefined') {
  window.addEventListener('keydown', (event) => {
    // Held down, Escape repeats: one press answers one thing, not the question and then the window under it.
    if (event.key === 'Escape' && event.repeat) { event.stopImmediatePropagation(); return }
    const answerNo = openQuestions.at(-1)
    if (!answerNo || event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    event.stopImmediatePropagation()
    answerNo()
  }, true)
}

export function useConfirmDialog(t?: Translate) {
  // A host that passes no t still gets Cancel/Confirm in the operator's language.
  const appT = (useAppHook() as { t?: Translate }).t
  const translate = t ?? appT
  const [pending, setPending] = useState<PendingConfirm | null>(null)
  const pendingRef = useRef<PendingConfirm | null>(null)
  const [password, setPassword] = useState('')
  const passwordRef = useRef('')
  const [passwordError, setPasswordError] = useState('')
  const [passwordWorking, setPasswordWorking] = useState(false)
  // The guard reads this, not the render closure: two submits in one tick (Enter then a click) both see the old state.
  const workingRef = useRef(false)
  const passwordInputRef = useRef<HTMLInputElement | null>(null)
  const [username, setUsername] = useState('')

  const settle = useCallback((confirmed: boolean) => {
    const current = pendingRef.current
    pendingRef.current = null
    passwordRef.current = ''
    setUsername('')
    setPending(null)
    setPassword('')
    setPasswordError('')
    workingRef.current = false
    setPasswordWorking(false)
    current?.resolve(confirmed)
  }, [])

  const askToConfirm = useCallback((request: ConfirmRequest) => new Promise<boolean>((resolve) => {
    cancelPending(pendingRef.current)
    passwordRef.current = ''
    setPassword('')
    setPasswordError('')
    const next = { ...request, resolve }
    pendingRef.current = next
    setPending(next)
  }), [])

  // For a host whose reason to ask has gone.
  const cancelConfirm = useCallback(() => settle(false), [settle])

  // The same dialog with a current-password field (the step-up the Worker asks
  // for before a destructive write). Confirm stays disabled until one is typed,
  // then runs `attempt` with the dialog still open. A refusal comes back as a
  // sentence shown inline; the field is cleared and refocused for a retry, and
  // Cancel/Escape stay available (a way out). Resolves true once the attempt
  // answers null, false on every dismissal.
  const askForPassword = useCallback((request: ConfirmRequest, attempt: PasswordAttempt) => new Promise<boolean>((resolve) => {
    cancelPending(pendingRef.current)
    passwordRef.current = ''
    setPassword('')
    setUsername('')
    setPasswordError('')
    workingRef.current = false
    setPasswordWorking(false)
    const next = { ...request, resolve, attempt }
    pendingRef.current = next
    setPending(next)
  }), [])

  useEffect(() => () => {
    cancelPending(pendingRef.current)
    pendingRef.current = null
  }, [])

  const open = pending !== null
  useEffect(() => {
    if (!open) return undefined
    // Mid-attempt the write may still commit, so Escape must not report "cancelled" (Cancel is disabled too).
    const answerNo = () => { if (!workingRef.current) settle(false) }
    openQuestions.push(answerNo)
    return () => { openQuestions.splice(openQuestions.indexOf(answerNo), 1) }
  }, [open, settle])

  const nameMissing = Boolean(pending?.otherAccount) && !username.trim()
  const submitPassword = async () => {
    const current = pendingRef.current
    const typed = passwordRef.current
    if (!current?.attempt || !typed || nameMissing || workingRef.current) return
    workingRef.current = true
    setPasswordWorking(true)
    setPasswordError('')
    let refusal: string | null = null
    try { refusal = await current.attempt(typed, current.otherAccount ? username.trim() : '') } catch (error) { refusal = error instanceof Error && error.message ? error.message : 'Failed' }
    if (pendingRef.current !== current) return
    if (refusal === null) { settle(true); return }
    workingRef.current = false
    passwordRef.current = ''
    setPassword('')
    setPasswordError(refusal)
    setPasswordWorking(false)
    setTimeout(() => passwordInputRef.current?.focus(), 0)
  }

  const confirmDialog = pending ? (
    <ConfirmDialog
      title={pending.title}
      message={pending.message}
      items={pending.items}
      note={pending.note}
      confirmLabel={pending.confirmLabel}
      cancelLabel={pending.cancelLabel}
      danger={pending.danger}
      layer={pending.layer ?? 'nested'}
      keyboard={!pending.attempt}
      confirmDisabled={pending.attempt ? !password || nameMissing : false}
      working={pending.attempt ? passwordWorking : false}
      t={translate}
      onConfirm={() => { if (pending.attempt) void submitPassword(); else settle(true) }}
      onClose={() => { if (!workingRef.current) settle(false) }}
    >
      {pending.attempt ? (
        <div>
          {pending.otherAccount ? (
            <>
              <label htmlFor="confirm-dialog-username" className="mb-1 block text-xs text-gray-500 dark:text-gray-400">
                {translate?.('admin_username') || 'Admin username'}<RequiredMark />
              </label>
              <input
                id="confirm-dialog-username"
                name="admin_username"
                type="text"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                autoFocus
                aria-required="true"
                disabled={passwordWorking}
                aria-invalid={passwordError ? true : undefined}
                className="input mb-2 w-full"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); passwordInputRef.current?.focus() } }}
              />
            </>
          ) : null}
          <label htmlFor="confirm-dialog-current-password" className="mb-1 block text-xs text-gray-500 dark:text-gray-400">
            {pending.otherAccount ? translate?.('password') || 'Password' : translate?.('current_password') || 'Current password'}<RequiredMark />
          </label>
          <input
            id="confirm-dialog-current-password"
            name="current_password"
            type="password"
            autoComplete={pending.otherAccount ? 'off' : 'current-password'}
            autoFocus={!pending.otherAccount}
            aria-required="true"
            ref={passwordInputRef}
            disabled={passwordWorking}
            aria-invalid={passwordError ? true : undefined}
            className="input w-full"
            value={password}
            onChange={(event) => { passwordRef.current = event.target.value; setPassword(event.target.value) }}
            onKeyDown={(event) => { if (event.key === 'Enter' && passwordRef.current) { event.preventDefault(); void submitPassword() } }}
          />
          {passwordError ? <p role="alert" className="ui-error-field mt-1"><Sentences text={passwordError} /></p> : null}
        </div>
      ) : null}
    </ConfirmDialog>
  ) : null

  return { askToConfirm, askForPassword, cancelConfirm, confirmDialog }
}
