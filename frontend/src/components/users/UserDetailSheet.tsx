import KeyRound from 'lucide-react/dist/esm/icons/key-round.js'
import Pencil from 'lucide-react/dist/esm/icons/pencil.js'
import ShieldOff from 'lucide-react/dist/esm/icons/shield-off.js'
import Modal from '../shared/Modal'
import { fmtDate } from '../../utils/formatters'
import { normalizePermissionState } from '../../utils/permissions.ts'
import PermissionSummaryList from './PermissionSummaryList.tsx'
import { UserAvatarImage } from './UserAvatar.tsx'

type TranslateFunction = (key: string) => string

type UserRole = {
  id: string | number
  name?: string | null
  permissions?: string | Record<string, unknown> | null
}

type UserDetail = {
  role_id?: string | number | null
  role_name?: string | null
  phone?: string | null
  email?: string | null
  is_active?: boolean | number
  otp_enabled?: boolean | number
  permissions?: string | Record<string, unknown> | null
  created_at?: string | number | Date | null
  avatar_path?: string | null
  name?: string | null
  username?: string | null
}

type UserDetailSheetProps = {
  user: UserDetail
  roles?: UserRole[]
  canManage?: boolean
  canRecoverOtp?: boolean
  onEdit?: () => void
  onResetPw?: () => void
  onRecoverOtp?: () => void
  onClose: () => void
  t?: TranslateFunction
}

function translateLabel(t: TranslateFunction | undefined, key: string, fallback: string): string {
  const value = typeof t === 'function' ? t(key) : null
  return value && value !== key ? value : fallback
}

function buildRowData(user: UserDetail, role: UserRole | undefined, t: TranslateFunction | undefined): Array<[string, string]> {
  return [
    [translateLabel(t, 'role', 'Role'), user.role_name || role?.name || translateLabel(t, 'no_role', 'No role')],
    [translateLabel(t, 'phone', 'Phone'), user.phone || '-'],
    [translateLabel(t, 'email', 'Email'), user.email || '-'],
    [translateLabel(t, 'status', 'Status'), user.is_active ? translateLabel(t, 'active', 'Active') : translateLabel(t, 'inactive', 'Inactive')],
    [translateLabel(t, 'email_login', 'Email login'), user.email ? translateLabel(t, 'enabled', 'Enabled') : translateLabel(t, 'setup_needed', 'Setup needed')],
    ['2FA', user.otp_enabled ? translateLabel(t, 'enabled', 'Enabled') : translateLabel(t, 'off', 'Off')],
    [translateLabel(t, 'added_on', 'Added'), fmtDate(user.created_at)],
  ]
}

// Icon-only actions: the name rides the tooltip and the aria-label, and touch screens get a 44px target.
const ICON_BUTTON = 'flex h-9 w-9 shrink-0 items-center justify-center rounded-md hover:bg-gray-100 dark:hover:bg-slate-700 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11'

export default function UserDetailSheet({ user, roles, canManage, canRecoverOtp, onEdit, onResetPw, onRecoverOtp, onClose, t }: UserDetailSheetProps) {
  const role = roles?.find((item) => Number(item.id) === Number(user.role_id))
  const tr = (key: string, fallback: string) => translateLabel(t, key, fallback)
  const exceptionCount = Object.keys(normalizePermissionState(user.permissions)).length
  const rowData = buildRowData(user, role, t)

  return (
    <Modal
      title={(
        <span className="flex min-w-0 items-center gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-full bg-blue-100 text-lg font-bold text-blue-600 dark:bg-blue-900/40 dark:text-blue-300">
            <UserAvatarImage src={user.avatar_path} alt={user.name || 'Avatar'} className="h-10 w-10 object-cover" fallback={(user.name?.[0]?.toUpperCase() || 'U')} />
          </span>
          <span className="min-w-0">
            <span className="block">{user.name}</span>
            <span className="block text-xs font-normal text-gray-500 dark:text-gray-400">{user.username}</span>
          </span>
        </span>
      )}
      onClose={onClose}
      size="sm"
      beside
      unsavedChanges="read-only"
    >
      <div className="space-y-3">
        <div className="beside-rows gap-y-3 space-y-3">
          {rowData.map(([label, value]) => (
            <div key={label} className="flex gap-3">
              <span className="w-28 flex-shrink-0 pt-0.5 text-xs text-gray-400">{label}</span>
              <span className="text-sm text-gray-800 dark:text-gray-200">{value}</span>
            </div>
          ))}
        </div>

        <div className="flex gap-3">
          <span className="w-28 flex-shrink-0 pt-0.5 text-xs text-gray-400">{translateLabel(t, 'permissions', 'Permissions')}</span>
          <div className="min-w-0 flex-1">
            <PermissionSummaryList permissions={role?.permissions} mode="role" tr={tr} />
          </div>
        </div>

        {exceptionCount > 0 ? (
          <div className="flex gap-3">
            <span className="w-28 flex-shrink-0 pt-0.5 text-xs text-gray-400">{translateLabel(t, 'perm_user_exceptions_heading', 'Individual exceptions')}</span>
            <div className="min-w-0 flex-1">
              <div className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                {exceptionCount === 1
                  ? translateLabel(t, 'perm_user_exceptions_one', '1 individual exception')
                  : translateLabel(t, 'perm_user_exceptions_other', '{n} individual exceptions').replace('{n}', String(exceptionCount))}
              </div>
              <PermissionSummaryList permissions={user.permissions} mode="exceptions" tr={tr} />
            </div>
          </div>
        ) : null}

        {canManage ? (
          <div className="sticky bottom-0 z-10 -mx-3 -mb-3 flex items-center gap-2 border-t border-gray-200 bg-white p-3 dark:border-gray-700 dark:bg-gray-800 sm:-mx-4 sm:-mb-4 sm:px-4">
            <button type="button" className="btn-primary inline-flex flex-1 items-center justify-center gap-1.5 [@media(pointer:coarse)]:h-11" onClick={onEdit}>
              <Pencil className="h-4 w-4" aria-hidden="true" />
              {translateLabel(t, 'edit', 'Edit')}
            </button>
            <button
              type="button"
              className={`${ICON_BUTTON} text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-100`}
              title={translateLabel(t, 'reset_password', 'Reset password')}
              aria-label={translateLabel(t, 'reset_password', 'Reset password')}
              onClick={onResetPw}
            >
              <KeyRound className="h-4 w-4" aria-hidden="true" />
            </button>
            {canRecoverOtp && onRecoverOtp ? (
              <button
                type="button"
                className={`${ICON_BUTTON} text-red-600 dark:text-red-300`}
                title={translateLabel(t, 'reset_2fa', 'Reset 2FA')}
                aria-label={translateLabel(t, 'reset_2fa', 'Reset 2FA')}
                onClick={onRecoverOtp}
              >
                <ShieldOff className="h-4 w-4" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </Modal>
  )
}
