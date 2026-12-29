import { readReasons, splitCountReason } from './stockReason'
import { localDateExpr } from './businessDateWindow'
import type { D1Compat } from './db'
import { catalogProductSql, stockVisibleProductSql } from './productStockGuard'
import { spreadTotal } from './countSpread'
import { newestLotStatement, stockedDatesTillOrderStatement } from './inventoryCheckLots'
import { setRecordVisibleSql } from './inventoryCheckSetRecord'

// Count tasks (owner, 18 Nov 2026): an admin issues products to count, an employee picks the task up, and the counts they submit tick the products off.
// Nothing here is a new table: a task is an open row of inventory_check_sessions whose scope_json says {"membership":"task"}, a pickup is the picker's own open session
// {"membership":"pickup","task":"<task id>"} with no items, and a count made for a task is an ordinary submission whose scope also names the task. This module holds the SQL
// text and the reads; the writers (issue, pickup, release, close, the auto-close inside a count writer) are in lib/inventoryCheckSessions.ts, which owns the session rows.
// It imports nothing from that file, so the two can reference each other's text without a cycle.
//
// THE DONE RULE (owner, 18 Nov): a product of a task is done once any count of it at the task's branch (Done or Differs) exists at or after the moment the task was issued, wherever it was made.
// The count is an item with state done|issue and an updated_at (the time of the count) at or after the task's started_at. A task's own items are `unstarted` with no updated_at, so a task is never a count itself.
// A count ticks a task only when it is FINAL (owner, 19 Nov: counts reach the server on Submit): its session is closed. A count in an open session can still be set back, so it ticks nothing until that session closes.
// An Undo or a Redo of a Set is NOT a count (owner ruling, 19 Nov): it restores a record made earlier, so its session (kind stock_set_undo, or scope restore) never ticks or closes a task.
// Only products that can still be counted take part (taskItemCountableSql): one deactivated, merged away or made a header leaves the task's total and no longer blocks its close.

/**
 * The cache namespace of one branch's TASK BOARD (P2.3/P2.4): the board (GET /tasks) keys on it and on 'products' (countability), NOT on 'inventory_checks'. It is moved, in the writer's own awaited bump call (a KV write, no D1
 * statement), by exactly the writers that can change a figure of the board at that branch: a final count appearing or disappearing there, or a task row changing. The complete table is pinned in
 * test-inventory-check-tasks-board-version-pure.cjs; an observation, an approval decision and a new open session move 'inventory_checks' only.
 */
export const icTasksNamespace = (branchId: number | string): string => `ic_tasks:${Number(branchId)}`
export const TASK_MEMBERSHIP = 'task'
export const PICKUP_MEMBERSHIP = 'pickup'
const S = 'inventory_check_sessions'
const I = 'inventory_check_items'

/** The kind of a session row, as the expression the index of migration 0318 holds. */
export const kindOf = (alias: string): string => `json_extract(${alias}.scope_json, '$.membership')`
/** The task a session names (a pickup, or a submission that counted a task), as the index holds it. */
export const taskOf = (alias: string): string => `json_extract(${alias}.scope_json, '$.task')`

/** A product row (alias p) a person may count: not a family header that still has children. The one text every count writer and the task reads use. */
export const CHECKABLE_SQL = `(NOT(COALESCE(p.is_group,0)=1 AND EXISTS(SELECT 1 FROM products child WHERE child.id<>p.id
  AND (child.parent_id=p.id OR child.name_key=p.name_key) AND ${stockVisibleProductSql('child')})))`
/**
 * THE rule of what a task may hold and count (alias p): exactly what the wired list shows (lead ruling, 19 Nov). That list reads active products only (catalogOnly in routes/products.ts, which uses catalogProductSql),
 * and never shows a family header, with or without children, so the rule is that function's own text plus the header rule. A product with stock but not active is not counted: the owner's rule is that no stock sits on an
 * inactive product, and migration 0242's triggers refuse it. The products are read by primary key, so `+p.is_active` (not indexed) keeps the planner from choosing another index.
 * The older list (inventoryCheckProducts.ts) still shows a childless header as countable: it is left as it is.
 * ONE text for the issue by ids, the issue by filter (which follows the list) and every read of the task's total, done and removed.
 */
export const TASK_COUNTABLE_SQL = `(${catalogProductSql('p', false)} AND ${CHECKABLE_SQL} AND COALESCE(p.is_group,0)=0)`
/** Can the product of this task item still be counted? */
export const taskItemCountableSql = (item: string): string => `EXISTS(SELECT 1 FROM products p WHERE p.id=${item}.product_id AND ${TASK_COUNTABLE_SQL})`

/** A FINAL count (x the item, xs its session): the done rule's own predicate. taskItemDoneSql, the reopen's skip and its `l` all use this one text, so they can never disagree. */
export const finalCountSql = (x: string, xs: string, org: string): string => `${x}.state IN ('done','issue') AND ${xs}.status='closed' AND ${xs}.organization_id IS ${org} AND ${xs}.branch_id=${x}.branch_id
      AND ${kindOf(xs)} IS NOT 'stock_set_undo' AND json_extract(${xs}.scope_json,'$.restore') IS NOT 1`

/**
 * Is this product of the task counted? `item` is the task's item row alias; `branch`, `since` and `org` are SQL expressions or parameters. One seek of the 0285 index per product:
 * the counts of the product at the branch from `since` on, of which any one that is Done or Differs and FINAL (its session is closed) makes the product done. Items of other organizations are never read.
 */
export const taskItemDoneSql = (item: string, branch: string, since: string, org: string): string => `EXISTS(SELECT 1 FROM ${I} x INDEXED BY inventory_check_items_product_latest
    CROSS JOIN ${S} xs ON xs.id=x.session_id
    WHERE x.product_id=${item}.product_id AND x.branch_id=${branch} AND x.updated_at>=${since} AND ${finalCountSql('x', 'xs', org)})`

/** How many tasks are open at one branch of an organization (the cap guard of the issue and its refusal's count): the partial index of migration 0319 holds only open sessions, so no closed task is read. Parameters: @organization @branchId. */
export const OPEN_TASK_COUNT_SQL = `SELECT COUNT(*) FROM ${S} s INDEXED BY inventory_check_sessions_open_task WHERE s.organization_id IS @organization AND ${kindOf('s')}='${TASK_MEMBERSHIP}' AND s.branch_id=@branchId AND s.status='open'`

/** Does this task have an open pickup? (the one-picker rule). Uses migration 0318: organization, kind, task. */
export const OPEN_PICKUP_SQL = (task: string, org: string): string => `EXISTS(SELECT 1 FROM ${S} pk INDEXED BY inventory_check_sessions_kind_task WHERE pk.organization_id IS ${org} AND ${kindOf('pk')}='${PICKUP_MEMBERSHIP}' AND ${taskOf('pk')}=${task} AND pk.status='open')`

/**
 * The statements that close the open pickups of a task and record it: the events first (they select the rows that are still open), then the update. Used by the close by hand.
 * Parameters: @task @org @actorId @actorName @key @hash @now.
 */
export function closePickupsStatements(): Array<{ sql: string }> {
  const open = `pk.organization_id IS @org AND ${kindOf('pk')}='${PICKUP_MEMBERSHIP}' AND ${taskOf('pk')}=@task AND pk.status='open'`
  return [
    { sql: `INSERT INTO inventory_check_events(session_id,product_id,actor_id,actor_name,action,request_id,request_hash,before_json,after_json,result_json,created_at)
      SELECT pk.id,NULL,@actorId,@actorName,'close',@key||'-pickup-'||pk.id,@hash,json_object('status','open','revision',pk.revision),
        json_object('status','closed','revision',pk.revision+1,'task',@task),json_object('sessionRevision',pk.revision+1),@now FROM ${S} pk INDEXED BY inventory_check_sessions_kind_task WHERE ${open}` },
    { sql: `UPDATE inventory_check_sessions SET status='closed',revision=revision+1,updated_at=@now,closed_at=@now WHERE id IN (SELECT pk.id FROM ${S} pk INDEXED BY inventory_check_sessions_kind_task WHERE ${open})` },
  ]
}

export type AutoCloseArgs = { src: string; task?: string | null; organization: number | null; branchId: number; actorId: number; actorName: string | null; key: string; hash: string; now: string }
/** The parameters every auto-close statement reads. `src` is the session the write's counts are in; `task` the task a submission named (or null). */
export function autoCloseParams(a: AutoCloseArgs): Record<string, unknown> {
  const range = (suffix: string): { from: string; to: string } => ({ from: `${a.key}${suffix}`, to: `${a.key}${suffix.slice(0, -1)}.` }) // '.' sorts right after '-': the keys that start with the prefix
  const waiting = range('-task-waiting-')
  return { src: a.src, task: a.task ?? null, org: a.organization, branchId: a.branchId, actorId: a.actorId, actorName: a.actorName, key: a.key, hash: a.hash, now: a.now,
    tcFrom: waiting.from, tcTo: waiting.to }
}

/**
 * THE AUTO-WAIT (owner, 4 Dec; was the auto-close of 18 Nov): a task whose last product is counted does NOT close, it waits for approval (approval_state 'waiting', status stays 'open'; the picker stays responsible).
 * These are the statements every writer that makes counts FINAL appends to its own batch (a submission, a lot submission, the close of a count session, a Set that closes a difference): no D1 call of its own.
 * A task starts waiting when it is open and not yet waiting, at this organization and branch, holds a product this write made final (or is the task the submission named) and every one of its still-countable
 * products is done under the done rule.
 *   1. The waiting events of those tasks (they read the rows while still unmarked), an 'observe' event with request id `<key>-task-waiting-<task id>`: one per task, so a write that completes two tasks does not abort on the unique key.
 *   2. The tasks are marked (found by the events of 1: a seek of the events' unique key, by this request's prefix), answering their ids.
 * The candidates are the OPEN tasks of the organization at the branch (migration 0319), each tested by one primary-key seek of its item per product the write made final; a candidate then reads one seek of the 0285
 * index per product until the first product that is not done. Nothing reads a closed task or an old session, so the cost does not grow with history: at most the open tasks (the cap) x their products.
 * The event records which session completed the task (after_json.closedBy = the write's session), so a later ruling on a count that is taken back can find the tasks that rested on it.
 * Statement 2 finds nothing in the events when no task completes. Parameters: autoCloseParams.
 */
export function autoCloseTaskStatements(src = '@src'): { statements: Array<{ sql: string }>; closedAt: number } {
  // The candidates start from the OPEN tasks of this organization at the branch (the partial index of migration 0319, which holds only open sessions): never from the history of counts or closed tasks, so
  // the rows read do not grow with it. A task is a candidate when it is the one a submission named, or it holds one of the products this write made final (a seek of its item by primary key).
  const candidate = `t.organization_id IS @org AND ${kindOf('t')}='${TASK_MEMBERSHIP}' AND t.branch_id=@branchId AND t.status='open' AND t.approval_state IS NULL
        AND (t.id=@task OR EXISTS(SELECT 1 FROM ${I} w CROSS JOIN ${I} m ON m.session_id=t.id AND m.product_id=w.product_id AND m.branch_id=@branchId WHERE w.session_id=${src} AND w.state IN ('done','issue')))
        AND NOT EXISTS(SELECT 1 FROM ${I} n WHERE n.session_id=t.id AND NOT ${taskItemDoneSql('n', '@branchId', 't.started_at', '@org')} AND ${taskItemCountableSql('n')})`
  const ofWaiting = `e.actor_id=@actorId AND e.request_id>=@tcFrom AND e.request_id<@tcTo AND e.request_hash=@hash AND e.action='observe' AND e.created_at=@now`
  // The update finds its rows by the events of this request only, and checks the row's kind, organization and branch THERE (a join by key), so the planner never starts from the 0318 index and walks every task.
  const waitingTasks = `SELECT e.session_id FROM inventory_check_events e CROSS JOIN ${S} k ON k.id=e.session_id WHERE ${ofWaiting} AND k.organization_id IS @org AND k.branch_id=@branchId AND ${kindOf('k')}='${TASK_MEMBERSHIP}'`
  const statements = [
    { sql: `INSERT INTO inventory_check_events(session_id,product_id,actor_id,actor_name,action,request_id,request_hash,before_json,after_json,result_json,created_at)
      SELECT t.id,NULL,@actorId,@actorName,'observe',@key||'-task-waiting-'||t.id,@hash,json_object('status','open','revision',t.revision),
        json_object('status','open','revision',t.revision+1,'waiting',1,'closedBy',${src}),json_object('sessionRevision',t.revision+1),@now
      FROM ${S} t INDEXED BY inventory_check_sessions_open_task WHERE ${candidate}` },
    { sql: `UPDATE inventory_check_sessions SET approval_state='waiting',waiting_at=@now,revision=revision+1,updated_at=@now
      WHERE id IN (${waitingTasks}) AND status='open' AND approval_state IS NULL RETURNING id` },
  ]
  return { statements, closedAt: 1 }
}
const EV = 'INSERT INTO inventory_check_events(session_id,product_id,actor_id,actor_name,action,request_id,request_hash,before_json,after_json,result_json,created_at)'
/** The counts a write took back: the items of `src` at the branch (@undo=1 for a Set Undo: the Set's one item, already turned unstarted in the same batch), of a session the done rule counts. */
const takenSql = (src: string): string => `SELECT w.product_id AS product_id, w.updated_at AS at FROM ${I} w CROSS JOIN ${S} ws ON ws.id=w.session_id
    WHERE w.session_id=${src} AND w.branch_id=@branchId AND w.updated_at IS NOT NULL AND (@undo=1 OR w.state IN ('done','issue'))
      AND ws.organization_id IS @org AND ws.branch_id=w.branch_id AND ${kindOf('ws')} IS NOT 'stock_set_undo' AND json_extract(ws.scope_json,'$.restore') IS NOT 1`
/** The taken-back products no remaining final count covers at or after `at` (the others are skipped whole: every task that count ticked is still ticked), each with l = the newest remaining final count before it. */
const gapSql = (src: string): string => `SELECT k.product_id AS product_id, k.at AS at,
      (SELECT x.updated_at FROM ${I} x INDEXED BY inventory_check_items_product_latest CROSS JOIN ${S} xs ON xs.id=x.session_id
        WHERE x.product_id=k.product_id AND x.branch_id=@branchId AND x.updated_at<k.at AND ${finalCountSql('x', 'xs', '@org')} ORDER BY x.updated_at DESC LIMIT 1) AS l
    FROM (${takenSql(src)}) k WHERE NOT ${taskItemDoneSql('k', '@branchId', 'k.at', '@org')}`
/** The closed tasks that rested on a taken-back count: the never-counted task items of each gap product at the branch (the 0285 prefix (P, B, NULL)), their task by key, in the exact window l < started_at <= at. */
const restedSql = (src: string, state: string): string => `SELECT DISTINCT r.id AS id FROM (SELECT n.session_id AS id, n.product_id AS product_id FROM (${gapSql(src)}) g
      CROSS JOIN ${I} n INDEXED BY inventory_check_items_product_latest ON n.product_id=g.product_id AND n.branch_id=@branchId AND n.updated_at IS NULL
      CROSS JOIN ${S} c ON c.id=n.session_id
    WHERE c.organization_id IS @org AND ${kindOf('c')}='${TASK_MEMBERSHIP}' AND c.branch_id=@branchId AND ${state} AND c.started_at<=g.at AND (g.l IS NULL OR c.started_at>g.l) LIMIT -1) r
    WHERE ${taskItemCountableSql('r')}`
const autoClosedSql = (t: string): string => `(SELECT json_extract(e.after_json,'$.auto') FROM inventory_check_events e WHERE e.session_id=${t}.id AND e.action='close' ORDER BY e.id DESC LIMIT 1) IS 1`

export type ReopenArgs = { src: string | null; undo: boolean; cause: 'resumed' | 'set_undone'; organization: number | null; branchId: number; actorId: number; actorName: string | null; key: string; hash: string; now: string }
/** The parameters the reopen statements read (a Set Undo adds its own: product, setActor, setKey). */
export function reopenParams(a: ReopenArgs): Record<string, unknown> {
  return { src: a.src, undo: a.undo ? 1 : 0, cause: a.cause, org: a.organization, branchId: a.branchId, actorId: a.actorId, actorName: a.actorName, key: a.key, hash: a.hash, now: a.now,
    roFrom: `${a.key}-task-reopened-`, roTo: `${a.key}-task-reopened.` }
}
/**
 * THE REOPEN (owner, 19 Nov: a task's state always follows the counts in effect): appended to the batch of a write that takes counts back, AFTER the statement that takes them back. A closed task that the
 * auto-close closed reopens when a taken-back product stopped being done for it (the exact window of the design: no remaining final count at or after the taken-back one, and the newest earlier one older than the task).
 *   1. one resume event per task (request id `<key>-task-reopened-<task id>`, after_json.reopened=1, cause, by = the session whose count was taken back);
 *   2. the tasks reopen (found by those events), answering their ids.
 * No cap guard (a take-back is never refused) and no D1 call of its own. `src` is the SQL of the session whose counts were taken back ('@src', or the Set session's lookup).
 */
export function reopenTaskStatements(src = '@src'): { statements: Array<{ sql: string }>; reopenedAt: number; waitingReopenedAt: number } {
  return { reopenedAt: 1, waitingReopenedAt: 2, statements: [
    // ONE walk of the taken-back counts finds both kinds of task (closed by the old rule, and waiting for approval); the events say which.
    { sql: `${EV}
      SELECT t.id,NULL,@actorId,@actorName,'resume',@key||'-task-reopened-'||t.id,@hash,json_object('status',t.status,'revision',t.revision),
        CASE WHEN t.status='closed' THEN json_object('status','open','revision',t.revision+1,'reopened',1,'cause',@cause,'by',${src})
          ELSE json_object('status','open','revision',t.revision+1,'reopened',1,'cause',@cause,'by',${src},'waiting',0) END,json_object('sessionRevision',t.revision+1),@now
      FROM (${restedSql(src, `(c.status='closed' OR (c.status='open' AND c.approval_state='waiting'))`)}) r CROSS JOIN ${S} t ON t.id=r.id
      WHERE (t.status='closed' AND ${autoClosedSql('t')}) OR (t.status='open' AND t.approval_state='waiting') ORDER BY t.status<>'closed'` },
    { sql: `UPDATE inventory_check_sessions SET status='open',revision=revision+1,updated_at=@now,closed_at=NULL
      WHERE id IN (SELECT e.session_id FROM inventory_check_events e CROSS JOIN ${S} k ON k.id=e.session_id WHERE e.actor_id=@actorId AND e.request_id>=@roFrom AND e.request_id<@roTo
        AND e.request_hash=@hash AND e.action='resume' AND e.created_at=@now AND k.organization_id IS @org AND k.branch_id=@branchId AND ${kindOf('k')}='${TASK_MEMBERSHIP}') AND status='closed' RETURNING id` },
    // A task that WAITS for approval returns to plain open when a count it rested on is taken back (same window); an approved (closed) task is never reopened: a person decided.
    { sql: `UPDATE inventory_check_sessions SET approval_state=NULL,waiting_at=NULL,revision=revision+1,updated_at=@now
      WHERE id IN (SELECT e.session_id FROM inventory_check_events e CROSS JOIN ${S} k ON k.id=e.session_id WHERE e.actor_id=@actorId AND e.request_id>=@roFrom AND e.request_id<@roTo
        AND e.request_hash=@hash AND e.action='resume' AND e.created_at=@now AND k.organization_id IS @org AND k.branch_id=@branchId AND ${kindOf('k')}='${TASK_MEMBERSHIP}') AND status='open' AND approval_state='waiting' RETURNING id` },
  ] }
}
/** The ids of the tasks a write closed, from the answer of the statement at `closedAt` (the rows its RETURNING gave). */
export function closedTaskIds(result: { results?: unknown[] } | undefined): string[] {
  return (result?.results ?? []).map((row) => String((row as { id: unknown }).id))
}
/** The ids of the tasks a write reopened (the same shape: the rows the reopen's UPDATE returned). */
export const reopenedTaskIds = closedTaskIds
/** SQL: the countable product of task `t` (a table name or alias) that is not counted yet (the auto-wait's own predicate). */
export const taskLeftSql = (t: string): string => `EXISTS(SELECT 1 FROM ${I} n WHERE n.session_id=${t}.id AND NOT ${taskItemDoneSql('n', `${t}.branch_id`, `${t}.started_at`, '@org')} AND ${taskItemCountableSql('n')})`
/** How many countable products a task has and how many of them are not counted yet (one statement). A task is complete, and waits for approval, when it has one and none is left. */
export async function readTaskLeftToCount(db: D1Compat, args: { organization: number | null; id: string }): Promise<{ countable: number; left: number }> {
  const rows = await db.prepare(`SELECT n.product_id AS product_id, ${taskItemCountableSql('n')} AS countable, ${taskItemDoneSql('n', 't.branch_id', 't.started_at', '@org')} AS done FROM ${S} t CROSS JOIN ${I} n ON n.session_id=t.id
    WHERE t.id=@id AND t.organization_id IS @org AND ${kindOf('t')}='${TASK_MEMBERSHIP}' LIMIT 1000`).all<{ countable: number; done: number }>({ id: args.id, org: args.organization })
  const countable = rows.filter((row) => Number(row.countable) === 1)
  return { countable: countable.length, left: countable.filter((row) => Number(row.done) !== 1).length }
}

/**
 * THE FIGURES OF A TASK IN ONE NUMBER (P2.2). total, done and removed come from ONE walk of the task's items: each item adds ONE_TOTAL (counted in total), plus ONE_DONE more when it is done, or 1 when it can no longer be
 * counted (removed). The three figures are read back with decodeTaskFigures. Exact while a task holds fewer than 1000 items, which both plan tiers' maxProducts guarantee (test-inventory-check-tasks-figures-pure.cjs).
 */
export const TASK_FIGURE_TOTAL = 1000000, TASK_FIGURE_DONE = 1000, TASK_FIGURE_REMOVED = 1
export const decodeTaskFigures = (figures: number | null | undefined): { total: number; done: number; removed: number } => {
  const f = Number(figures ?? 0)
  return { total: Math.floor(f / TASK_FIGURE_TOTAL), done: Math.floor(f / TASK_FIGURE_DONE) % 1000, removed: f % 1000 }
}
/** The task's figures by ONE walk of its items (alias `page` is the task row). Live: total, done and removed as the done rule counts them now. */
const liveFiguresSql = (): string => `(SELECT SUM(CASE WHEN ${taskItemCountableSql('t')} THEN CASE WHEN ${taskItemDoneSql('t', 'page.branch_id', 'page.started_at', '@org')} THEN ${TASK_FIGURE_TOTAL + TASK_FIGURE_DONE} ELSE ${TASK_FIGURE_TOTAL} END ELSE ${TASK_FIGURE_REMOVED} END)
      FROM ${I} t WHERE t.session_id=page.id)`
/** The figures a CLOSED task was closed with: those of its newest close event (one seek of inventory_check_events_session), NULL when that event carries none (a task closed before the figures were recorded). */
const frozenFiguresSql = (): string => `(SELECT json_extract(e.after_json,'$.total')*${TASK_FIGURE_TOTAL}+json_extract(e.after_json,'$.done')*${TASK_FIGURE_DONE}+json_extract(e.after_json,'$.removed')*${TASK_FIGURE_REMOVED}
      FROM inventory_check_events e WHERE e.session_id=page.id AND e.action='close' ORDER BY e.id DESC LIMIT 1)`

/**
 * The close event of a task closed BY HAND: the usual event row (the statement that records the request) plus the figures the admin saw, read from the task row in the same batch (P2.1: the board shows a closed task's figures
 * from this event, so its items are never walked again). Parameters: @sessionId @actorId @actorName @key @hash @before @after @result @now @org.
 */
export const taskCloseEventSql = (): string => `INSERT INTO inventory_check_events(session_id,product_id,actor_id,actor_name,action,request_id,request_hash,before_json,after_json,result_json,created_at)
      SELECT g.id,NULL,@actorId,@actorName,'close',@key,@hash,@before,
        json_set(@after,'$.total',g.f/${TASK_FIGURE_TOTAL},'$.done',(g.f/${TASK_FIGURE_DONE})%1000,'$.removed',g.f%1000),@result,@now
      FROM (SELECT page.id AS id, COALESCE(${liveFiguresSql()},0) AS f FROM ${S} page WHERE page.id=@sessionId) g`

/**
 * THE OWN-COUNT RULE of an approval (one rule for the approve writer, the details read and the board's can_approve): the ids, among `taskIds`, that this account counted. Two ways, one statement:
 *   1. it submitted a count that names the task (a seek of the 0318 index by organization, kind and task);
 *   2. a count made OUTSIDE the task is the one in effect for a product of the task: the newest final count of the product at the task's branch since the task was issued (the figure the task relies on) was made by
 *      this account. One seek of the 0285 index per task product, reading the newest final count only (LIMIT 1), so a task costs at most its products (maxProducts) plus the not-final counts the seek passes.
 * A person who counted a task does not approve it while another approver exists.
 */
const inEffectCounterSql = (t: string): string => `(SELECT x.updated_by FROM ${I} x INDEXED BY inventory_check_items_product_latest CROSS JOIN ${S} xs ON xs.id=x.session_id
        WHERE x.product_id=n.product_id AND x.branch_id=${t}.branch_id AND x.updated_at>=${t}.started_at AND ${finalCountSql('x', 'xs', '@org')} ORDER BY x.updated_at DESC LIMIT 1)`
/** The own-count rule as a condition on one task row `t` (binds @org, @actor): the same two ways as tasksCountedBy, for a guard inside a write. */
export const taskCountedByActorSql = (t: string): string => `(EXISTS(SELECT 1 FROM ${S} s INDEXED BY inventory_check_sessions_kind_task WHERE s.organization_id IS @org AND ${kindOf('s')}='submission' AND ${taskOf('s')}=${t}.id AND s.created_by=@actor)
  OR EXISTS(SELECT 1 FROM ${I} n WHERE n.session_id=${t}.id AND ${taskItemCountableSql('n')} AND ${inEffectCounterSql(t)} IS @actor))`
export async function tasksCountedBy(db: D1Compat, args: { organization: number | null; actorId: number; taskIds: string[] }): Promise<Set<string>> {
  if (!args.taskIds.length) return new Set()
  const params: Record<string, unknown> = { org: args.organization, actor: args.actorId }
  const marks = args.taskIds.map((id, index) => { params[`t${index}`] = id; return `@t${index}` }).join(',')
  const inEffect = inEffectCounterSql('t')
  const rows = await db.prepare(`SELECT DISTINCT ${taskOf('s')} AS task FROM ${S} s INDEXED BY inventory_check_sessions_kind_task WHERE s.organization_id IS @org AND ${kindOf('s')}='submission' AND ${taskOf('s')} IN (${marks}) AND s.created_by=@actor
    UNION SELECT t.id FROM ${S} t WHERE t.id IN (${marks}) AND t.organization_id IS @org AND ${kindOf('t')}='${TASK_MEMBERSHIP}'
      AND EXISTS(SELECT 1 FROM ${I} n WHERE n.session_id=t.id AND ${taskItemCountableSql('n')} AND ${inEffect} IS @actor)`).all<{ task: string }>(params)
  return new Set(rows.map((row) => String(row.task)))
}

export type TaskRow = {
  id: string; branch_id: number; title: string; status: 'open' | 'closed'; revision: number; started_at: string; closed_at: string | null; created_by: number; issuer: string | null; task_no: number | null
  approval_state: 'waiting' | 'approved' | null; waiting_at: string | null; approved_by_name: string | null; approved_at: string | null
  selection: unknown; total: number; done: number; removed: number
  /** True only for a closed task whose figures come from its close event; absent for open, reopened and legacy-closed tasks (their figures are live). */
  atClose?: true; pickup_id: string | null; picked_by: number | null; picker: string | null; picked_at: string | null
  /** An OPEN task whose newest event is its reopen (a count it relied on was taken back, or it was handed back for a recount with `note`): when, why, and the account that did it (the route shows the name only to a viewer who may see staff identity). */
  reopened: { at: string; cause: 'resumed' | 'set_undone' | 'recount'; note: string | null; by: number | null; name: string | null } | null
}

/** The Tasks page's filters: the task's issue day (a Cambodia business day) and "mine". */
export type TaskBoardFilter = { mine: boolean; startDate: string | null; endDate: string | null }
// The conditions the filters add on one task row `t`, none without a filter (the plain board's statement is then what it was). "Mine": issued by me, or picked up by me (an open task: the pickup that holds it;
// a closed one: any pickup of it).
const narrowSql = (t: string, filter: TaskBoardFilter | null): string => !filter ? '' : [
  filter.startDate ? ` AND ${localDateExpr(`${t}.started_at`)}>=@startDate` : '',
  filter.endDate ? ` AND ${localDateExpr(`${t}.started_at`)}<=@endDate` : '',
  filter.mine ? ` AND (${t}.created_by=@actor OR EXISTS(SELECT 1 FROM ${S} mine INDEXED BY inventory_check_sessions_kind_task WHERE mine.organization_id IS @org AND ${kindOf('mine')}='${PICKUP_MEMBERSHIP}' AND ${taskOf('mine')}=${t}.id AND mine.created_by=@actor AND (mine.status='open' OR ${t}.status='closed')))` : '',
].join('')
// A closed task was closed after it was issued, so a start date also ends the walk of the closed index early.
const closedNarrowSql = (t: string, filter: TaskBoardFilter | null): string => `${narrowSql(t, filter)}${filter?.startDate ? ` AND ${t}.closed_at>=date(@startDate,'-1 day')` : ''}`
const boardHeads = (filter: TaskBoardFilter | null): string => `open_t AS (SELECT s.* FROM ${S} s INDEXED BY inventory_check_sessions_open_task WHERE s.organization_id IS @org AND ${kindOf('s')}='${TASK_MEMBERSHIP}' AND s.branch_id=@branchId AND s.status='open'${narrowSql('s', filter)}
      ORDER BY s.started_at DESC, s.id DESC),
    closed_t AS (SELECT s.* FROM ${S} s INDEXED BY inventory_check_sessions_task_board WHERE s.organization_id IS @org AND ${kindOf('s')}='${TASK_MEMBERSHIP}' AND s.branch_id=@branchId AND s.status='closed'${closedNarrowSql('s', filter)}
      ORDER BY s.closed_at DESC, s.id DESC LIMIT @closedShown OFFSET @closedOffset),
    page_t AS (SELECT * FROM open_t UNION ALL SELECT * FROM closed_t),`
/** Whether a closed task exists beyond the requested page (one seek past its end of the 0319 task index). */
const boardMore = (filter: TaskBoardFilter | null): string => `EXISTS(SELECT 1 FROM ${S} m INDEXED BY inventory_check_sessions_task_board WHERE m.organization_id IS @org AND ${kindOf('m')}='${TASK_MEMBERSHIP}' AND m.branch_id=@branchId AND m.status='closed'${closedNarrowSql('m', filter)} ORDER BY m.closed_at DESC, m.id DESC LIMIT 1 OFFSET @closedEnd)`
const taskRowsSql = (heads: string, more: string): string => `WITH ${heads}
    page AS MATERIALIZED (SELECT page.*, CASE WHEN page.status='closed' THEN ${frozenFiguresSql()} END AS frozen FROM page_t page)
    SELECT page.id AS id, page.branch_id AS branch_id, page.title AS title, page.status AS status, page.revision AS revision, page.started_at AS started_at, page.closed_at AS closed_at, page.created_by AS created_by,
      page.task_no AS task_no, page.approval_state AS approval_state, page.waiting_at AS waiting_at, page.approved_by_name AS approved_by_name, page.approved_at AS approved_at,
      ${more} AS more,
      iu.username AS issuer, json_extract(page.scope_json,'$.selection') AS selection,
      CASE WHEN page.status='closed' THEN COALESCE(page.frozen,${liveFiguresSql()}) ELSE ${liveFiguresSql()} END AS figures, page.frozen IS NOT NULL AS at_close,
      pk.id AS pickup_id, pk.created_by AS picked_by, pu.username AS picker, pk.started_at AS picked_at,
      CASE WHEN page.status='open' THEN (SELECT CASE WHEN e.action='resume' AND json_extract(e.after_json,'$.reopened')=1 THEN json_object('at',e.created_at,'cause',json_extract(e.after_json,'$.cause'),'note',json_extract(e.after_json,'$.note'),'by',e.actor_id,'name',(SELECT ru.username FROM users ru WHERE ru.id=e.actor_id)) END
        FROM inventory_check_events e WHERE e.session_id=page.id ORDER BY e.id DESC LIMIT 1) END AS reopened
    FROM page LEFT JOIN users iu ON iu.id=page.created_by
      LEFT JOIN ${S} pk INDEXED BY inventory_check_sessions_kind_task ON pk.organization_id IS @org AND ${kindOf('pk')}='${PICKUP_MEMBERSHIP}' AND ${taskOf('pk')}=+page.id AND pk.status='open'
      LEFT JOIN users pu ON pu.id=pk.created_by
    ORDER BY (page.status='open') DESC, CASE WHEN page.status='open' THEN page.started_at ELSE page.closed_at END DESC, page.id DESC`
/**
 * The tasks of one branch, open ones first (newest issued first, EVERY open one: a reopen can take a branch over maxOpenTasks) and then the most recently closed (at most `closedShown`), with who issued each, its product count, its done count
 * (the done rule), and who has it open. ONE statement: the page of sessions is cut first (the open ones by the open index and the closed ones by the task index, both migration 0319), then the counts and the pickup are read for those rows only. `total` and `done` are over the
 * products that can still be counted; `removed` is how many of the task's products can not (deactivated, merged away, a header). Reads: the open tasks of the branch and the last few closed ones (a short walk of the task index, however many tasks were closed before), 1 + one seek per
 * product for each shown task, one pickup seek per task.
 */
type TaskSqlRow = Omit<TaskRow, 'selection' | 'reopened' | 'total' | 'done' | 'removed' | 'atClose'> & { selection: string | null; reopened: string | null; figures: number | null; at_close: number; more: number }
/** A task waits for approval when it is open, has a countable product and none is left, however it got there (a count, or a product deactivated or merged out): stored when a count made it so, derived from the figures otherwise. */
const withWaiting = (row: TaskRow): TaskRow => row.status === 'open' && row.approval_state == null && row.total > 0 && row.done >= row.total ? { ...row, approval_state: 'waiting' } : row
const shapeRows = (rows: TaskSqlRow[]): TaskRow[] => rows.map(({ figures, at_close, more: _more, ...row }) => withWaiting({ ...row, ...(Number(at_close) === 1 ? { atClose: true as const } : {}), revision: Number(row.revision), ...decodeTaskFigures(figures), selection: parseSelection(row.selection), reopened: parseReopened(row.reopened) }))
export type TaskBoardRows = { rows: TaskRow[]; more: boolean }
export async function readTaskRows(db: D1Compat, args: { organization: number | null; branchId: number; closedShown: number; closedPage?: number; filter?: TaskBoardFilter | null; actorId?: number }): Promise<TaskBoardRows> {
  const filter = args.filter ?? null
  const rows = await db.prepare(taskRowsSql(boardHeads(filter), boardMore(filter)))
    .all<TaskSqlRow>({ org: args.organization, branchId: args.branchId, closedShown: args.closedShown, closedOffset: ((args.closedPage ?? 1) - 1) * args.closedShown, closedEnd: (args.closedPage ?? 1) * args.closedShown,
      ...(filter?.startDate ? { startDate: filter.startDate } : {}), ...(filter?.endDate ? { endDate: filter.endDate } : {}), ...(filter?.mine ? { actor: args.actorId } : {}) })
  return { more: rows.some((row) => Number(row.more) === 1), rows: shapeRows(rows) }
}
/** One task as a board row, whatever its state (the details read and the approve answer): null when the id is not a task of the organization. */
export async function readTaskRow(db: D1Compat, args: { organization: number | null; id: string }): Promise<TaskRow | null> {
  const rows = await db.prepare(taskRowsSql(`page_t AS (SELECT s.* FROM ${S} s WHERE s.id=@id AND s.organization_id IS @org AND ${kindOf('s')}='${TASK_MEMBERSHIP}'),`, '0'))
    .all<TaskSqlRow>({ org: args.organization, id: args.id })
  return rows.length ? shapeRows(rows)[0] : null
}

export type TaskEventCode = 'issued' | 'picked_up' | 'handed_back' | 'reopened' | 'waiting_for_approval' | 'approved' | 'closed' | 'closed_without_approval'
/** `counts`: the count sessions a recount took the numbers of; their history holds the old figures. */
export type TaskEvent = { at: string; code: TaskEventCode; by: string | null; reason?: 'count_reopened' | 'set_undone' | 'recount'; note?: string; counts?: string[] }
export type TaskDetails = { events: TaskEvent[]; closedHow: 'hand' | 'approval' | 'auto' | 'unapproved' | 'unknown' | null; closedBy: string | null }
type EventSqlRow = { id: number; session_id: string; action: string; actor_name: string | null; request_id: string; after_json: string | null; created_at: string }
const EVENT_COLUMNS = 'e.id,e.session_id,e.action,e.actor_name,e.request_id,e.after_json,e.created_at'

/**
 * The details of one task (D4): its newest events in plain codes and how it closed. Two bounded seeks of the events table by session: the task's own newest `limit` events, and the newest `limit` events of its pickups
 * (found by the 0318 index: organization, kind, task). A pickup's close is "handed back" only when it was a release (the close of a task writes its own '-pickup-' request ids). No count history is read.
 */
export async function readTaskDetails(db: D1Compat, args: { organization: number | null; id: string; limit: number }): Promise<TaskDetails> {
  const rows = await db.prepare(`SELECT * FROM (SELECT ${EVENT_COLUMNS} FROM inventory_check_events e WHERE e.session_id=@id ORDER BY e.id DESC LIMIT @limit)
    UNION ALL SELECT * FROM (SELECT ${EVENT_COLUMNS} FROM inventory_check_events e WHERE e.session_id IN (SELECT pk.id FROM ${S} pk INDEXED BY inventory_check_sessions_kind_task
      WHERE pk.organization_id IS @org AND ${kindOf('pk')}='${PICKUP_MEMBERSHIP}' AND ${taskOf('pk')}=@id) ORDER BY e.id DESC LIMIT @limit)`).all<EventSqlRow>({ id: args.id, org: args.organization, limit: args.limit })
  const parse = (text: string | null): Record<string, unknown> => { try { const value = JSON.parse(text ?? '{}'); return value && typeof value === 'object' ? value as Record<string, unknown> : {} } catch { return {} } }
  const events: Array<TaskEvent & { id: number }> = []
  let close: { how: 'hand' | 'approval' | 'auto' | 'unapproved'; by: string | null; id: number } | null = null
  for (const row of rows) {
    const after = parse(row.after_json), own = row.session_id === args.id
    if (own && row.action === 'create') events.push({ id: row.id, at: row.created_at, code: 'issued', by: row.actor_name })
    else if (own && row.action === 'observe' && after.waiting === 1) events.push({ id: row.id, at: row.created_at, code: 'waiting_for_approval', by: row.actor_name })
    else if (own && row.action === 'resume' && after.reopened === 1) events.push({ id: row.id, at: row.created_at, code: 'reopened', by: row.actor_name,
      reason: after.cause === 'set_undone' || after.cause === 'recount' ? after.cause : 'count_reopened', ...(after.cause === 'recount' && typeof after.note === 'string' ? { note: after.note } : {}),
      ...(after.cause === 'recount' && Array.isArray(after.counts) ? { counts: after.counts.filter((id): id is string => typeof id === 'string') } : {}) })
    else if (own && row.action === 'close') {
      const how = after.approved === 1 ? 'approval' : after.auto === 1 ? 'auto' : after.waitingClosed === 1 ? 'unapproved' : 'hand'
      events.push({ id: row.id, at: row.created_at, code: how === 'approval' ? 'approved' : how === 'unapproved' ? 'closed_without_approval' : 'closed', by: how === 'auto' ? null : row.actor_name })
      if (!close || row.id > close.id) close = { how, by: how === 'auto' ? null : row.actor_name, id: row.id }
    } else if (!own && row.action === 'create') events.push({ id: row.id, at: row.created_at, code: 'picked_up', by: row.actor_name })
    else if (!own && row.action === 'close' && !row.request_id.includes('-pickup-')) events.push({ id: row.id, at: row.created_at, code: 'handed_back', by: row.actor_name })
  }
  events.sort((a, b) => b.id - a.id)
  return { events: events.slice(0, args.limit).map(({ id: _id, ...event }) => event), closedHow: close ? close.how : null, closedBy: close ? close.by : null }
}

export type TaskStockDifference = { /** What the counter said of a count that differs (saved reason and note): the Set after the approval writes it. */ stock_reason?: string; note?: string; product_id: number; name: string; scope: 'lot' | 'branch'; batch_id: number | null; received_at: string | null; counted: number; stock_now: number; /** A received-date unit only: the branch quantity now, which the one Set of all the product's dates is guarded by. */ branch_now?: number; seen: number | null; counted_at: string; moved_since_count: boolean; /** A branch-total unit that differs: the date figures its Set writes, oldest first. */ spread?: Array<{ batch_id: number; received_at: string | null; expiry_date: string | null; from: number; to: number }> }
type CountedRow = { product_id: number; name: string; branch_id: number; stock_now: number; counted: number | null; seen: number | null; counted_at: string | null; session_id: string | null; lot_lined: number; moved: number; reason?: string | null }
type LotLineRow = { product_id: number; batch_id: number; seen: number | null; counted: number; received_at: string | null; lot_quantity: number }
/**
 * The SET UNITS of a task (contract section 11): what a Set after the approval writes, the same units the approval plan writes. For each product whose newest final count since the issue exists, one unit per received-date
 * line of that count (scope 'lot': stock_now is that received date's quantity at the branch), or one branch-total unit (scope 'branch': stock_now is the branch total) that lands on the lot the approval plan chooses (batch_id null when the
 * product has no lot). A unit is listed only when counted differs from stock_now, at most `limit` products. `moved_since_count`: the line's seen figure is unknown or is not its stock now, OR any stock movement of the product at the branch
 * is stamped at or after the count's instant (stamps are compared as instants whatever their form: space or T, Z or an offset, fractions; a bare date or an unreadable stamp counts as after, so a line is never missed); that last part marks every unit of the product.
 * Rows and calls: one statement for the task's items (<= limit): per item one seek of the 0285 index for the count in effect, one branch_stock key seek, one lot-line existence seek, and for a counted item the movements of the product from the count's DAY on
 * (the product + date range of idx_inventory_movements_product_created_pg). Then ONE batch of two statements: the received-date lines of the counts in effect (primary-key prefix seeks session + product, one received-date and one branch_batch_stock key seek per line)
 * and the approval plan's lot choice for the products counted as a total (the lots of those products).
 */
/** A unit of a count: what Set would write when it differs, and what the approver is shown either way. `differs`: the counted figure is not the stock now. */
export type StockUnit = TaskStockDifference & { differs: boolean }
const MOVED_SQL = `EXISTS(SELECT 1 FROM inventory_movements m WHERE m.product_id=n.product_id AND m.branch_id=BRANCH AND m.created_at>=COALESCE(date(c.updated_at,'-1 day'),'')
        AND (length(m.created_at)<=10 OR COALESCE(CAST(strftime('%s',m.created_at) AS INTEGER)>=CAST(strftime('%s',c.updated_at) AS INTEGER),1)))`
/** Every counted product of a task, matching or not (the approve dialog lists them all); the units that differ are what a Set writes. */
export async function readTaskCountedUnits(db: D1Compat, args: { organization: number | null; id: string; limit: number }): Promise<StockUnit[]> {
  const rows = await db.prepare(`SELECT n.product_id AS product_id, p.name AS name, t.branch_id AS branch_id, COALESCE(bs.quantity,0) AS stock_now, c.counted_quantity AS counted, c.baseline_quantity AS seen, c.updated_at AS counted_at, c.session_id AS session_id, c.reason AS reason,
      EXISTS(SELECT 1 FROM inventory_check_lot_lines l WHERE l.session_id=c.session_id AND l.product_id=n.product_id AND l.scope='lot') AS lot_lined,
      ${MOVED_SQL.replace('BRANCH', 't.branch_id')} AS moved
    FROM ${S} t CROSS JOIN ${I} n ON n.session_id=t.id CROSS JOIN products p ON p.id=n.product_id LEFT JOIN branch_stock bs ON bs.product_id=n.product_id AND bs.branch_id=t.branch_id
    LEFT JOIN ${I} c ON c.rowid=(SELECT x.rowid FROM ${I} x INDEXED BY inventory_check_items_product_latest CROSS JOIN ${S} xs ON xs.id=x.session_id
        WHERE x.product_id=n.product_id AND x.branch_id=t.branch_id AND x.updated_at>=t.started_at AND ${finalCountSql('x', 'xs', '@org')} ORDER BY x.updated_at DESC LIMIT 1)
    WHERE t.id=@id AND t.organization_id IS @org AND ${kindOf('t')}='${TASK_MEMBERSHIP}' AND ${TASK_COUNTABLE_SQL} ORDER BY n.product_id LIMIT @limit`)
    .all<CountedRow>({ id: args.id, org: args.organization, limit: args.limit })
  return stockUnits(db, args.organization, rows)
}
/**
 * A later SUBMITTED count of the product at its branch exists than `i` (a draft in a session that is not closed counts for nothing, as on every list; by time then session id).
 * One seek of the 0285 index per item; `org` is the SQL of the organization.
 */
export const newerCountSql = (i: string, org: string): string => `EXISTS(SELECT 1 FROM ${I} x INDEXED BY inventory_check_items_product_latest CROSS JOIN ${S} xs ON xs.id=x.session_id
    WHERE x.product_id=${i}.product_id AND x.branch_id=${i}.branch_id AND x.state<>'unstarted' AND xs.status='closed' AND ${setRecordVisibleSql('xs')} AND xs.organization_id IS ${org}
      AND (x.updated_at>${i}.updated_at OR (x.updated_at=${i}.updated_at AND x.session_id>${i}.session_id)))`
/**
 * The set units of ONE submitted count (a count with no task, or a task's submission after the task closed): the same units as a task's, for the items of this session that are still the newest count of their
 * product at the branch (newerCountSql). A line a newer count replaced is not here: it can never offer a Set over the newer count. `all` also returns the units that match stock.
 */
export async function readSessionCountedUnits(db: D1Compat, args: { organization: number | null; id: string; limit: number }): Promise<StockUnit[]> {
  const rows = await db.prepare(`SELECT n.product_id AS product_id, p.name AS name, s.branch_id AS branch_id, COALESCE(bs.quantity,0) AS stock_now, n.counted_quantity AS counted, n.baseline_quantity AS seen, n.updated_at AS counted_at, n.session_id AS session_id, n.reason AS reason,
      EXISTS(SELECT 1 FROM inventory_check_lot_lines l WHERE l.session_id=n.session_id AND l.product_id=n.product_id AND l.scope='lot') AS lot_lined,
      ${MOVED_SQL.replace('BRANCH', 's.branch_id').replace(/c\.updated_at/g, 'n.updated_at')} AS moved
    FROM ${S} s CROSS JOIN ${I} n ON n.session_id=s.id CROSS JOIN products p ON p.id=n.product_id LEFT JOIN branch_stock bs ON bs.product_id=n.product_id AND bs.branch_id=s.branch_id
    WHERE s.id=@id AND s.organization_id IS @org AND s.status='closed' AND ${kindOf('s')} IS NOT '${TASK_MEMBERSHIP}' AND ${kindOf('s')} IS NOT '${PICKUP_MEMBERSHIP}' AND ${kindOf('s')} IS NOT 'stock_set_undo' AND json_extract(s.scope_json,'$.restore') IS NOT 1
      AND n.state<>'unstarted' AND ${TASK_COUNTABLE_SQL} AND NOT ${newerCountSql('n', '@org')} ORDER BY n.product_id LIMIT @limit`)
    .all<CountedRow>({ id: args.id, org: args.organization, limit: args.limit })
  return stockUnits(db, args.organization, rows)
}
/** The units of already-read counted rows (one batch of at most three statements: the received-date lines, the lot a branch-total Set lands on, and the stocked dates its difference is spread over). */
async function stockUnits(db: D1Compat, organization: number | null, rows: CountedRow[]): Promise<StockUnit[]> {
  const counted = rows.filter((row) => row.counted !== null)
  if (!counted.length) return []
  const branchId = Number(counted[0].branch_id)
  const dated = counted.filter((row) => Number(row.lot_lined) === 1), totals = counted.filter((row) => Number(row.lot_lined) !== 1 && Number(row.counted) !== Number(row.stock_now))
  const statements = [
    ...(dated.length ? [{ sql: `SELECT l.product_id AS product_id, l.batch_id AS batch_id, l.seen_quantity AS seen, l.counted_quantity AS counted, b.received_at AS received_at, COALESCE(bb.quantity,0) AS lot_quantity
      FROM json_each(@pairs) j CROSS JOIN ${S} s ON s.id=json_extract(j.value,'$.s') AND s.organization_id IS @org
      CROSS JOIN inventory_check_lot_lines l ON l.session_id=s.id AND l.product_id=json_extract(j.value,'$.p') AND l.scope='lot'
      LEFT JOIN product_batches b ON b.id=l.batch_id AND b.variant_product_id=l.product_id LEFT JOIN branch_batch_stock bb ON bb.batch_id=l.batch_id AND bb.branch_id=@branchId
      WHERE l.branch_id=@branchId ORDER BY l.product_id, b.received_at, l.batch_id`,
      params: { org: organization, branchId, pairs: JSON.stringify(dated.map((row) => ({ s: row.session_id, p: Number(row.product_id) }))) } }] : []),
    ...(totals.length ? [(() => { const chosen = newestLotStatement(branchId, totals.map((row) => Number(row.product_id)), '', false)
      return { sql: `SELECT n.product_id AS product_id, n.id AS batch_id, b.received_at AS received_at FROM (${chosen.sql}) n JOIN product_batches b ON b.id=n.id`, params: chosen.params } })(),
    stockedDatesTillOrderStatement(branchId, totals.map((row) => Number(row.product_id)))] : []),
  ]
  const results = statements.length ? await db.batch(statements) : []
  const lines = (dated.length ? results.shift()?.results ?? [] : []) as LotLineRow[]
  const landing = new Map<number, { batch_id: number; received_at: string | null }>()
  if (totals.length) for (const lot of (results.shift()?.results ?? []) as Array<{ product_id: number; batch_id: number; received_at: string | null }>) landing.set(Number(lot.product_id), { batch_id: Number(lot.batch_id), received_at: lot.received_at })
  // A total goes on the dates as they are NOW (owner A203). No stocked date, or dates that cannot hold the shortage: no spread, and the choice above stands.
  // A page that does not know `spread` writes ONE line on batch_id: that is the spread's date only when one date holds the whole difference; otherwise the newest, as before.
  const spreads = new Map<number, NonNullable<TaskStockDifference['spread']>>()
  if (totals.length) {
    const dates = (results.shift()?.results ?? []) as Array<{ product_id: number; batch_id: number; received_at: string | null; expiry_date: string | null; quantity: number }>
    for (const row of totals) {
      const own = dates.filter((date) => Number(date.product_id) === Number(row.product_id))
      const { lines: spread, uncovered } = spreadTotal(own.map((date) => ({ batchId: Number(date.batch_id), quantity: Number(date.quantity) })), Number(row.stock_now), Number(row.counted))
      if (!spread.length || uncovered) continue
      const made = spread.map((line) => { const date = own.find((candidate) => Number(candidate.batch_id) === line.batchId)!
        return { batch_id: line.batchId, received_at: date.received_at ?? null, expiry_date: date.expiry_date || null, from: line.from, to: line.to } })
      spreads.set(Number(row.product_id), made)
      if (made.length === 1) landing.set(Number(row.product_id), { batch_id: made[0].batch_id, received_at: made[0].received_at })
    }
  }
  const reasons = counted.some((row) => row.reason) ? await readReasons(db) : []
  const units: StockUnit[] = []
  for (const row of counted) {
    const said = splitCountReason(reasons, row.reason)
    const own = { product_id: Number(row.product_id), name: row.name, counted_at: String(row.counted_at), ...(said.stock_reason ? { stock_reason: said.stock_reason } : {}), ...(said.note ? { note: said.note } : {}) }, movedAfter = Number(row.moved) === 1
    const unit = (scope: 'lot' | 'branch', batch: number | null, receivedAt: string | null, countedFigure: number, stockNow: number, seen: number | null): StockUnit =>
      ({ ...own, scope, batch_id: batch, received_at: receivedAt, counted: countedFigure, stock_now: stockNow, ...(scope === 'lot' ? { branch_now: Number(row.stock_now) } : {}), seen, moved_since_count: movedAfter || seen === null || Math.abs(seen - stockNow) > 1e-9, differs: countedFigure !== stockNow })
    const made = Number(row.lot_lined) === 1
      ? lines.filter((line) => Number(line.product_id) === own.product_id).map((line) => unit('lot', Number(line.batch_id), line.received_at, Number(line.counted), Number(line.lot_quantity), line.seen === null ? null : Number(line.seen)))
      : [{ ...unit('branch', landing.get(own.product_id)?.batch_id ?? null, landing.get(own.product_id)?.received_at ?? null, Number(row.counted), Number(row.stock_now), row.seen === null ? null : Number(row.seen)),
        ...(spreads.has(own.product_id) ? { spread: spreads.get(own.product_id) } : {}) }]
    // The dates a count was typed on must be the whole product now, and none of them moved: they are Set together or not at all, so otherwise the branch would not end at what was counted.
    const partOnly = Number(row.lot_lined) === 1 && (made.some((line) => line.moved_since_count) || Math.abs(made.reduce((sum, line) => sum + (line.seen ?? 0), 0) - Number(row.stock_now)) > 1e-9)
    units.push(...(partOnly ? made.map((line) => ({ ...line, moved_since_count: true })) : made))
  }
  return units
}

function parseReopened(value: string | null | undefined): TaskRow['reopened'] {
  if (value == null) return null
  try {
    const parsed = JSON.parse(value) as { at?: unknown; cause?: unknown; note?: unknown; by?: unknown; name?: unknown }
    if (typeof parsed.at !== 'string') return null
    return { at: parsed.at, cause: parsed.cause === 'set_undone' || parsed.cause === 'recount' ? parsed.cause : 'resumed', note: typeof parsed.note === 'string' ? parsed.note : null,
      by: typeof parsed.by === 'number' ? parsed.by : null, name: typeof parsed.name === 'string' ? parsed.name : null }
  } catch { return null }
}

function parseSelection(value: string | null | undefined): unknown {
  if (value == null) return null
  try { return JSON.parse(value) } catch { return null }
}

/** One task's identity and the ids of its products that can still be counted (one statement; the same rule as the board's total). Null when the id is not a task of the organization. */
export async function readTaskProducts(db: D1Compat, args: { organization: number | null; taskId: string }): Promise<{ branchId: number; status: 'open' | 'closed'; startedAt: string; productIds: number[] } | null> {
  const rows = await db.prepare(`SELECT s.branch_id AS branch_id, s.status AS status, s.started_at AS started_at, i.product_id AS product_id, ${taskItemCountableSql('i')} AS countable FROM ${S} s JOIN ${I} i ON i.session_id=s.id
    WHERE s.id=@id AND s.organization_id IS @org AND ${kindOf('s')}='${TASK_MEMBERSHIP}' ORDER BY i.product_id`).all<{ branch_id: number; status: 'open' | 'closed'; started_at: string; product_id: number; countable: number }>({ id: args.taskId, org: args.organization })
  if (!rows.length) return null
  return { branchId: Number(rows[0].branch_id), status: rows[0].status, startedAt: rows[0].started_at, productIds: rows.filter((row) => Number(row.countable) === 1).map((row) => Number(row.product_id)) }
}
