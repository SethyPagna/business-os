// Where each plan feature is enforced, and what stays open and why. Data only:
// scripts/test-plan-guard-map-pure.cjs reads the source files against it, so a
// new write route in a listed file fails that test until it is added here.

// A route guard sits in the handler or in the file's plan middleware; a job
// guard is the plain question asked by background work and configuration.
export type PlanGuard =
  | { readonly file: string; readonly route: string; readonly at: 'handler' | 'middleware'; readonly call: string }
  | { readonly file: string; readonly route: null; readonly call: string }

export type PlanOpenRoute = { readonly file: string; readonly route: string; readonly reason: string }

export type PlanGuardEntry = {
  // Refused from PRODUCT_PLAN alone. Other features are refused only when the shop is told to enforce.
  readonly fromPlanAlone: boolean
  readonly guarded: readonly PlanGuard[]
  readonly open: readonly PlanOpenRoute[]
}

const handler = (file: string, route: string, call: string): PlanGuard => ({ file, route, at: 'handler', call })
const middleware = (file: string, route: string, call: string): PlanGuard => ({ file, route, at: 'middleware', call })
const job = (file: string, call: string): PlanGuard => ({ file, route: null, call })
const open = (file: string, route: string, reason: string): PlanOpenRoute => ({ file, route, reason })

const AI = "planGate(c, 'ai')"
const DRIVE = 'driveNotInPlan(c)'

export const PLAN_GUARD_MAP = {
  backup_auto: {
    fromPlanAlone: true,
    guarded: [job('lib/backup.ts', "planHasFeature(env, 'backup_auto')")],
    open: [],
  },
  gdrive: {
    fromPlanAlone: true,
    guarded: [
      handler('routes/compat.ts', 'POST /system/drive-sync/preferences', DRIVE),
      handler('routes/compat.ts', 'POST /system/drive-sync/oauth/start', DRIVE),
      handler('routes/compat.ts', 'POST /system/drive-sync/jobs', DRIVE),
      handler('routes/compat.ts', 'POST /system/drive-sync/restore-stage/jobs', DRIVE),
      handler('routes/compat.ts', 'GET /system/drive-sync/oauth/callback', "planGate(c, 'gdrive')"),
      job('index.ts', "planHasFeature(env, 'gdrive')"),
      job('queue.ts', "planHasFeature(env, 'gdrive')"),
    ],
    open: [
      open('routes/compat.ts', 'GET /system/drive-sync/status', 'a screen must see whether a connection is stored'),
      open('routes/compat.ts', 'POST /system/drive-sync/disconnect', 'removing is never refused'),
      open('routes/compat.ts', 'POST /system/drive-sync/forget-credentials', 'removing is never refused'),
    ],
  },
  ai: {
    fromPlanAlone: true,
    guarded: [
      middleware('routes/ai.ts', 'POST /providers', AI),
      middleware('routes/ai.ts', 'PUT /providers/:id', AI),
      middleware('routes/ai.ts', 'POST /providers/:id/test', AI),
      middleware('routes/ai.ts', 'GET /responses', AI),
      handler('routes/settings.ts', 'POST /', AI),
      job('routes/portal.ts', "planHasFeature(env, 'ai')"),
    ],
    open: [
      open('routes/ai.ts', 'GET /providers', 'stored keys stay visible so they can be removed'),
      open('routes/ai.ts', 'DELETE /providers/:id', 'removing is never refused'),
    ],
  },
} as const satisfies Record<string, PlanGuardEntry>

// Write routes in the files above that no plan feature owns.
export const PLAN_OPEN_ROUTES: readonly PlanOpenRoute[] = [
  open('routes/compat.ts', 'DELETE /system/audit-logs/retention', 'audit log, in every plan'),
  open('routes/compat.ts', 'POST /system/integration-doctor', 'health check, in every plan'),
  open('routes/compat.ts', 'POST /system/data-path', 'answers that it does not apply here'),
  open('routes/compat.ts', 'DELETE /system/data-path', 'answers that it does not apply here'),
  open('routes/compat.ts', 'POST /system/scale-migration/prepare', 'answers that it does not apply here'),
  open('routes/compat.ts', 'POST /system/scale-migration/run', 'answers that it does not apply here'),
  open('routes/compat.ts', 'POST /system/browse-dir', 'answers that it does not apply here'),
  open('routes/compat.ts', 'POST /system/open-path', 'answers that it does not apply here'),
  open('routes/compat.ts', 'POST /system/pick-folder', 'answers that it does not apply here'),
  open('routes/compat.ts', 'POST /system/jobs/:id/cancel', 'stopping is never refused'),
  open('routes/settings.ts', 'POST /payment-methods/backfill', 'payment methods, in every plan'),
  open('routes/settings.ts', 'POST /payment-methods/replace', 'payment methods, in every plan'),
  open('routes/settings.ts', 'PUT /audit-log-retention', 'audit log, in every plan'),
]

// Built features whose routes have no guard yet. A key leaves this list in the change that adds its rows above.
export const PLAN_GUARDS_PENDING = [
  'website', 'site_editor', 'loyalty', 'telegram', 'inv_check', 'roles_custom', 'import', 'branch2', 'reports_all', 'import_history',
] as const
