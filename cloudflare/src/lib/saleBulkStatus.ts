import { stockTransactionStatementCount } from './stockTransaction'
import { executeGoodsMove, goodsOrigins, productListVersions, strandedDateRefusal, type GoodsOrigin, type ProductNotes } from './removedProducts'
import { productStockGuardStatement, productStockGuardError } from './productStockGuard'
import { getDb, type D1Compat } from './db';
import type { Env } from '../index';
import type { SessionUser } from './auth';
import { getActionTier, isAdminControlUser } from './permissions';
import { D1_MAX_BOUND_PARAMS } from './sqlBinding';
import { RETURN_STATUSES, SALE_STATE_SET_SQL, VALID_SALE_STATUSES, requestedSaleState, sameSaleState, saleStateParams, saleStatusWord } from './salesStatus';
import { addImportedReturnedQuantities, allocateReturnedQuantities, cancelReasonLabel, guardSaleStatusTransition, heldQuantity, normalizeCancelReason, planSaleStockTransition, returnedToDateSql, SKIP_STOCK_RETIRED, skipStockRefused, soldDamagedLotGuard, soldDamagedLotRefusal, statusNoteState, typedStatusNote, type TransitionItem, type StockStatement } from './saleTransitions';
import { bumpVersions } from './cache';
import { broadcast } from '../durable-objects/broadcastHub';
import { actorSnapshot } from './actorSnapshot';
import { branchCanSell } from './branchRoles';
import { BranchEffectResolver, branchEffectGuardPredicate, branchEffectRefusal, readBranchDirectory, redirectStockItems } from './branchEffect';
import { sellingBranchConditionSql } from './branchRoleGuards';
import { assertSaleRecordBatchBounds, buildSaleRecordEventsInsert } from './saleRecordEvents';
import { businessToday } from './businessDateWindow';
import type { SaleRecordChange, SaleRecordValueState } from './saleRecords';
import { returnSaleAwaitsPayment, RIEL_CASH_NOT_HUNDREDS, rielCashAmountValid, saleStoredState, statusChangeNeedsPayment, sumRefundsUsd, type SaleStoredState } from './saleStatusResolution';
import { returnDebtLoweredSql } from './returnRefundSplit';
export const BULK_STATUS_KIND = 'sale.status.bulk';
export const BULK_STATUS_LIMIT = 25;
export const BULK_STATUS_MOVEMENT_LIMIT = 256;
type Row = Record<string, unknown>;
type Item = TransitionItem & {
    sale_id: number;
    damaged_lot_id: number | null;
    damaged_lot_unit_cost_usd?: number | null;
};
type Allocation = Row & {
    id: number;
    sale_item_id: number;
    batch_id: number;
    quantity: number;
    released_quantity: number;
    released_at: string | null;
    returned_quantity?: number;
};
type StockDelta = {
    product: number;
    branch: number;
    quantity: number;
    batch: number | null;
    lot: number | null;
    name: string | null;
    costUsd: number | null;
    costKhr: number | null;
    sale: number;
    // Present only when the line's branch was retired and the movement landed at its successor (older
    // snapshots simply lack it): the branch the stock really moved at, and the label the sale was made under.
    branchName?: string | null;
    addressed?: string | null;
};
type BatchDelta = {
    batch: number;
    branch: number;
    product: number;
    quantity: number;
};
type Member = {
    id: number;
    receipt: string;
    before: Row;
    after: Row;
    changed: boolean;
    skipped: boolean;
    items: Item[];
    returned: [
        number,
        number
    ][];
    stock: StockDelta[];
    batches: BatchDelta[];
    allocations: {
        before: Allocation;
        after: Allocation;
    }[];
    fee: Row | null;
    createdFee: Row | null;
};
type Snapshot = {
    version: 1;
    operationId: string;
    members: Member[];
};
export type BulkStatusRequest = {
    client_request_id: string;
    items: {
        id: number;
        expected_status: string;
        expected_updated_at: string | null;
        cancel?: {
            reason: string;
            note?: string;
            fee_usd?: number;
            fee_khr?: number;
            fee_note?: string;
        };
    }[];
    source_status?: string;
    target_status: string;
    notes?: string;
    cancel_reason?: string;
    cancel_note?: string;
    skip_stock?: boolean;
};
export class SaleBulkError extends Error {
    // `details` rides next to `error` in the route's JSON (a machine-readable
    // code and the sales it names), for refusals a client acts on.
    constructor(message: string, readonly statusCode: 400 | 403 | 409 = 409, readonly details: Record<string, unknown> = {}) { super(message); }
}
// A line sold from damaged stock whose held lot cannot give or take the units names that, not "sale changed".
function refuseDamagedStock(error: unknown): void {
    const refusal = soldDamagedLotRefusal(error);
    if (refusal)
        // `code` on the error itself is what an Undo or Redo answers with (replayRefusalCode).
        throw Object.assign(new SaleBulkError(refusal.error, 409, { code: refusal.code }), { code: refusal.code });
}
// S4-41: a member moving from Not Paid to a paid status must already be paid
// for (lib/saleStatusResolution.ts). The whole group is refused, like every
// other per-sale refusal here, and the answer names each sale that owes money.
function refuseUnpaid(unpaid: Row[], statusCode: 400 | 409 = 400): never {
    throw new SaleBulkError(`Not fully paid: ${unpaid.map(s => String(s.receipt_number || s.id)).join(', ')}. Record the payment before marking a sale Completed or Awaiting Delivery. Nothing in the group was changed.`, statusCode, { code: 'insufficient_payment_for_status', sale_ids: unpaid.map(s => Number(s.id)) });
}
// Snapshot columns. Older snapshots lack status_before_return and the two tags;
// memberStatements writes every snapshot in the two-status model.
const fields = ['sale_status', 'notes', 'cancel_reason', 'cancel_note', 'cancelled_at', 'cancelled_by_name', 'status_before_cancel', 'cancel_fee_id', 'status_before_return', 'return_state', 'delivery_pending'] as const;
const STATE_FIELDS: readonly string[] = ['sale_status', 'status_before_return', 'return_state', 'delivery_pending', 'status_before_cancel'];
// A row (or saved snapshot) in the two-status model (owner, 20 Oct 2026). A
// cancelled row whose status_before_cancel is a retired word keeps that word's
// tags, and status_before_cancel holds the payment state only.
function writableState(row: Row): { state: SaleStoredState; statusBeforeCancel: string | null } {
    const state = saleStoredState(row);
    const beforeCancel = row.status_before_cancel ? saleStoredState({ ...row, sale_status: row.status_before_cancel }) : null;
    if (state.saleStatus !== 'cancelled' || !beforeCancel)
        return { state, statusBeforeCancel: beforeCancel ? beforeCancel.saleStatus : null };
    return { state: { saleStatus: 'cancelled', returnState: state.returnState ?? beforeCancel.returnState, deliveryPending: state.deliveryPending || beforeCancel.deliveryPending }, statusBeforeCancel: beforeCancel.saleStatus };
}
function statusWordOf(row: Row): string { return saleStatusWord(writableState(row).state); }
// What a Not Paid sale with returns owes is its total less the debt its active returns lowered (owner, 29 Sep 2026).
async function withDebtLowered(db: D1Compat, sales: Row[]): Promise<(sale: Row) => Row> {
    const refundRows = await rowsIn<{ sale_id: number; debt_lowered_usd: number | string | null }>(db, sales.filter(s => returnSaleAwaitsPayment(s)).map(s => Number(s.id)), m => `SELECT sale_id,${returnDebtLoweredSql('returns')} AS debt_lowered_usd FROM returns WHERE sale_id IN (${m}) AND COALESCE(status,'completed')<>'cancelled' AND COALESCE(return_scope,'customer')='customer' ORDER BY id LIMIT 301`);
    if (refundRows.length > 300)
        throw new SaleBulkError('Select fewer return records (maximum 300).', 400);
    return (sale: Row): Row => returnSaleAwaitsPayment(sale) ? { ...sale, refund_usd: sumRefundsUsd(refundRows.filter(r => r.sale_id === sale.id).map(r => r.debt_lowered_usd ?? 0)) } : sale;
}
// reference_id is polymorphic: use a conservative read guard, never revision
// triggers that would write to an unrelated sale with the same numeric id.
export function saleMovementFingerprint(idSql: string) {
    // Read at most one sentinel past the cap, including inside commit/replay
    // guards. NULL means overflow, never a fingerprint of a truncated history.
    // The NOT NULL member column also rolls back a transition whose appended
    // movements cross this bound, keeping its saved precondition usable.
    return `(SELECT CASE WHEN COUNT(*)>${BULK_STATUS_MOVEMENT_LIMIT} THEN NULL ELSE json_group_array(json_array(id,product_id,branch_id,batch_id,movement_type,quantity,unit_cost_usd,unit_cost_khr)) END FROM (SELECT id,product_id,branch_id,batch_id,movement_type,quantity,unit_cost_usd,unit_cost_khr FROM inventory_movements WHERE reference_id=${idSql} AND movement_type IN ('sale','return','damage_in','damage_out') ORDER BY id LIMIT ${BULK_STATUS_MOVEMENT_LIMIT + 1}))`;
}
function fail(message: string): never { throw new SaleBulkError(message); }
function permission(user: SessionUser) { if (getActionTier(user, 'sales', 'bulk') !== 'full' || getActionTier(user, 'sales', 'status') !== 'full')
    throw new SaleBulkError('No permission to change multiple sales.', 403); }
export function bulkAssertion(predicate: string, params: Row = {}): StockStatement {
    return { sql: `INSERT INTO sale_bulk_guards(guard_value) SELECT CASE WHEN (${predicate}) THEN 1 ELSE 0 END`, params };
}
export function saleRevisionGuard(id: number, revision: number): StockStatement {
    return bulkAssertion("NOT EXISTS(SELECT 1 FROM system_flags WHERE key='maintenance') AND EXISTS(SELECT 1 FROM sales WHERE id=@id) AND COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=@id),0)=@revision", { id, revision });
}
function parseRequest(raw: Row): BulkStatusRequest {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new SaleBulkError('A bulk status object is required.', 400);
    const allowed = ['client_request_id', 'items', 'source_status', 'target_status', 'notes', 'cancel_reason', 'cancel_note', 'skip_stock'];
    if (Object.keys(raw).some(k => !allowed.includes(k)))
        throw new SaleBulkError('Unsupported bulk status field; payment and lost fees are per-sale actions.', 400);
    if (typeof raw.client_request_id !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(raw.client_request_id))
        throw new SaleBulkError('A stable request id is required.', 400);
    if (!Array.isArray(raw.items) || !raw.items.length || raw.items.length > BULK_STATUS_LIMIT)
        throw new SaleBulkError(`Select between 1 and ${BULK_STATUS_LIMIT} sales.`, 400);
    const ids = new Set<number>();
    for (const item of raw.items) {
        if (!item || typeof item !== 'object' || Object.keys(item).some(k => !['id', 'expected_status', 'expected_updated_at', 'cancel'].includes(k)) || !Number.isSafeInteger(item.id) || item.id <= 0 || ids.has(item.id) || !VALID_SALE_STATUSES.includes(item.expected_status) || !(typeof item.expected_updated_at === 'string' || item.expected_updated_at === null))
            throw new SaleBulkError('Unique sale ids and expected states are required.', 400);
        if (item.cancel !== undefined) {
            if (!item.cancel || typeof item.cancel !== 'object' || Array.isArray(item.cancel)
                || Object.keys(item.cancel).some(k => !['reason', 'note', 'fee_usd', 'fee_khr', 'fee_note'].includes(k)))
                throw new SaleBulkError('Invalid per-sale cancellation details.', 400);
            if (!normalizeCancelReason(item.cancel.reason)
                || (item.cancel.reason === 'other' && !String(item.cancel.note || '').trim()))
                throw new SaleBulkError('Choose a cancellation reason and supply a note for Other.', 400);
            for (const key of ['note', 'fee_note'])
                if (item.cancel[key] !== undefined && (typeof item.cancel[key] !== 'string' || String(item.cancel[key]).length > 1000))
                    throw new SaleBulkError('Invalid per-sale cancellation note.', 400);
            for (const key of ['fee_usd', 'fee_khr'])
                if (item.cancel[key] !== undefined && (!Number.isFinite(Number(item.cancel[key])) || Number(item.cancel[key]) < 0))
                    throw new SaleBulkError('Invalid per-sale cancellation fee.', 400);
        }
        ids.add(item.id);
    }
    if (raw.source_status !== undefined && !VALID_SALE_STATUSES.includes(String(raw.source_status)))
        throw new SaleBulkError('Invalid source sale status.', 400);
    if (!VALID_SALE_STATUSES.includes(String(raw.target_status)))
        throw new SaleBulkError('Invalid sale status.', 400);
    if (raw.skip_stock !== undefined && typeof raw.skip_stock !== 'boolean')
        throw new SaleBulkError('skip_stock must be boolean.', 400);
    for (const key of ['notes', 'cancel_reason', 'cancel_note'])
        if (raw[key] !== undefined && (typeof raw[key] !== 'string' || String(raw[key]).length > 1000))
            throw new SaleBulkError('Invalid notes.', 400);
    const hasSharedCancel = raw.cancel_reason !== undefined || raw.cancel_note !== undefined;
    if (raw.target_status === 'cancelled' && hasSharedCancel && (!normalizeCancelReason(raw.cancel_reason) || (raw.cancel_reason === 'other' && !String(raw.cancel_note || '').trim())))
        throw new SaleBulkError('Choose a cancellation reason and supply a note for Other.', 400);
    // Fixed key order and sorted ids make semantically identical retries identical.
    return {
        client_request_id: raw.client_request_id,
        items: raw.items.map(i => ({
            id: i.id,
            expected_status: i.expected_status,
            expected_updated_at: i.expected_updated_at,
            ...(i.cancel ? { cancel: {
                reason: String(i.cancel.reason),
                ...(i.cancel.note !== undefined ? { note: String(i.cancel.note) } : {}),
                ...(i.cancel.fee_usd !== undefined ? { fee_usd: Number(i.cancel.fee_usd) } : {}),
                ...(i.cancel.fee_khr !== undefined ? { fee_khr: Number(i.cancel.fee_khr) } : {}),
                ...(i.cancel.fee_note !== undefined ? { fee_note: String(i.cancel.fee_note) } : {}),
            } } : {}),
        })).sort((a, b) => a.id - b.id),
        ...(raw.source_status !== undefined ? { source_status: String(raw.source_status) } : {}),
        target_status: String(raw.target_status),
        ...(raw.notes !== undefined ? { notes: raw.notes as string } : {}),
        ...(raw.cancel_reason !== undefined ? { cancel_reason: raw.cancel_reason as string } : {}),
        ...(raw.cancel_note !== undefined ? { cancel_note: raw.cancel_note as string } : {}),
        skip_stock: raw.skip_stock === true,
    };
}
async function rowsIn<T>(db: D1Compat, ids: number[], sql: (marks: string) => string): Promise<T[]> {
    // sql-bound-params: bounded by construction -- both the 25-ID ceiling and
    // D1's parameter ceiling are enforced below before constructing placeholders.
    if (!ids.length) return [];
    // Every caller uses <=25 sale ids (or linked fee ids), including the
    // allocation query's join. Never split a global LIMIT into per-chunk caps.
    if (ids.length > BULK_STATUS_LIMIT || ids.length > D1_MAX_BOUND_PARAMS)
        throw new SaleBulkError('Selection exceeds the single-query bound.', 400);
    return db.prepare(sql(ids.map(() => '?').join(','))).all<T>(ids);
}
/** What these sales give back to the shelf and the held lots, and what they take. */
function goodsMoved(members: readonly Member[], sign: 1 | -1): { back: GoodsOrigin[]; away: GoodsOrigin[] } {
    const sides = members.map(member => goodsOrigins(`sale:${member.id}`, member.receipt, [
        ...member.stock.map(move => ({ product: move.product, date: move.batch, quantity: move.quantity * sign })),
        ...member.batches.map(move => ({ product: move.product, date: move.batch, quantity: move.quantity * sign })),
    ]));
    return { back: sides.flatMap(side => side.back), away: sides.flatMap(side => side.away) };
}
function scalar(row: Row): Row { return Object.fromEntries(fields.map(k => [k, row[k] ?? null])); }
function bounded(statements: StockStatement[], snapshot: Snapshot, eventsBytes = 0) {
    try {
        assertSaleRecordBatchBounds(snapshot.members.some(member => member.stock.length > 0) ? stockTransactionStatementCount(statements.length) : statements.length, snapshot, eventsBytes);
    }
    catch (_) {
        throw new SaleBulkError('Selection is too large for one atomic action. Select fewer sales.', 400);
    }
}
function recordState(value: unknown): SaleRecordValueState {
    return value === null || value === undefined ? { state: 'known_none' } : { state: 'known_value', value };
}
// Records and receipts show the payment state (and delivery) that moved; a return tag is not a status.
function statusChanges(before: Row, after: Row, cancelled: boolean): SaleRecordChange[] {
    const keys = cancelled ? ['sale_status', 'cancel_reason', 'cancel_note', 'notes'] as const : ['sale_status', 'notes'] as const;
    // 2000 bytes a side: 25 sales share one bounded history write. The snapshot keeps the whole note for Undo.
    const state = (field: typeof keys[number], row: Row) => field === 'notes' ? statusNoteState(row.notes, 2000) : recordState(field === 'sale_status' ? statusWordOf(row) : row[field]);
    return keys.flatMap(field => {
        const left = state(field, before), right = state(field, after);
        return JSON.stringify(left) === JSON.stringify(right) ? [] : [{ field, before: left, after: right }];
    });
}
function receiptStatuses(m: Member): Row {
    const returnState = writableState(m.before).state.returnState;
    return { before: statusWordOf(m.before), after: statusWordOf(m.after), ...(returnState ? { return_state: returnState } : {}) };
}
function statusRecordEvents(members: Member[], operationId: string, generation: number, via: 'apply' | 'undo' | 'redo', user: SessionUser, stamp: string) {
    return buildSaleRecordEventsInsert(members.filter(member => member.changed).map(member => {
        const before = via === 'undo' ? member.after : member.before;
        const after = via === 'undo' ? member.before : member.after;
        const cancelled = statusWordOf(before) === 'cancelled' || statusWordOf(after) === 'cancelled';
        return {
            saleId: member.id, sourceKind: 'sale_bulk_status' as const, sourceId: operationId, generation,
            kind: cancelled ? 'cancelled' as const : 'status_changed' as const, via,
            subject: member.receipt, actorId: user.id, actorUsername: actorSnapshot(user), occurredAt: stamp,
            changes: statusChanges(before, after, cancelled),
        };
    }));
}
function stockStatements(member: Member, sign: number, user: SessionUser, stamp: string): StockStatement[] {
    const out: StockStatement[] = [];
    for (const move of member.stock) {
        const q = move.quantity * sign;
        const p = { product: move.product, branch: move.branch, q, lot: move.lot, stamp };
        if (q > 0) out.unshift(productStockGuardStatement([Number(move.product)], 'active'));
        if (move.lot) {
            out.push(soldDamagedLotGuard({ lotId: move.lot, productId: move.product, branchId: move.branch, quantity: q }));
            out.push({ sql: 'UPDATE damaged_stock_lots SET quantity_remaining=quantity_remaining+@q, updated_at=@stamp WHERE id=@lot', params: p });
        }
        else {
            out.push(bulkAssertion('EXISTS(SELECT 1 FROM products WHERE id=@product AND stock_quantity+@q>=0) AND EXISTS(SELECT 1 FROM branches WHERE id=@branch) AND (@q>=0 OR EXISTS(SELECT 1 FROM branch_stock WHERE product_id=@product AND branch_id=@branch AND quantity+@q>=0))', p));
            out.push({ sql: 'INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(@product,@branch,@q) ON CONFLICT(product_id,branch_id) DO UPDATE SET quantity=quantity+@q', params: p });
            // The INSERT value must itself satisfy CHECK on an existing row too.
            if (q < 0)
                out[out.length - 1] = { sql: 'UPDATE branch_stock SET quantity=quantity+@q WHERE product_id=@product AND branch_id=@branch', params: p };
            out.push({ sql: 'UPDATE products SET stock_quantity=stock_quantity+@q, updated_at=@stamp WHERE id=@product', params: p });
        }
        const labelled = !!move.addressed;
        out.push({ sql: `INSERT INTO inventory_movements(product_id,product_name,branch_id${labelled ? ',branch_name,addressed_branch_name' : ''},movement_type,quantity,unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr,reason,reference_id,user_id,user_name,batch_id) VALUES(@product,@name,@branch${labelled ? ',@branchName,@addressed' : ''},@type,@q,@usd,@khr,ROUND(@usd*ABS(@q),4),ROUND(@khr*ABS(@q),4),@reason,@sale,@uid,@uname,@batch)`, params: { ...p, ...(labelled ? { branchName: move.branchName ?? null, addressed: move.addressed } : {}), name: move.name, type: move.lot ? (q > 0 ? 'damage_in' : 'damage_out') : (q > 0 ? 'return' : 'sale'), usd: move.costUsd, khr: move.costKhr, reason: `${sign < 0 ? 'Undo' : 'Apply'} grouped sale status`, sale: member.id, uid: user.id, uname: actorSnapshot(user), batch: move.batch } });
    }
    for (const move of member.batches) {
        const p = { ...move, q: move.quantity * sign, stamp };
        out.push(bulkAssertion('EXISTS(SELECT 1 FROM product_batches WHERE id=@batch AND variant_product_id=@product) AND (@q>=0 OR EXISTS(SELECT 1 FROM branch_batch_stock WHERE batch_id=@batch AND branch_id=@branch AND quantity+@q>=0))', p));
        // A depleted lot may have been archived. Restore its selectable parent
        // before the positive stock write, in this same guarded transaction.
        if (p.q > 0)
            out.push({ sql: 'UPDATE product_batches SET is_active=1 WHERE id=@batch AND variant_product_id=@product AND is_active IS NOT 1', params: p });
        out.push({ sql: p.q < 0 ? 'UPDATE branch_batch_stock SET quantity=quantity+@q, updated_at=@stamp WHERE batch_id=@batch AND branch_id=@branch' : 'INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(@batch,@branch,@q) ON CONFLICT(batch_id,branch_id) DO UPDATE SET quantity=quantity+@q,updated_at=@stamp', params: p });
    }
    for (const a of member.allocations) {
        const target = sign < 0 ? a.before : a.after;
        out.push({ sql: 'UPDATE sale_item_batch_allocations SET released_quantity=@quantity,released_at=@released WHERE id=@id', params: { id: target.id, quantity: target.released_quantity, released: target.released_at } });
    }
    return out;
}
function memberStatements(member: Member, sign: number, user: SessionUser, stamp: string): StockStatement[] {
    if (!member.changed)
        return [];
    const target = sign < 0 ? member.before : member.after;
    const out = stockStatements(member, sign, user, stamp);
    if (member.createdFee) {
        if (sign > 0) {
            out.push(bulkAssertion('NOT EXISTS(SELECT 1 FROM fees WHERE id=@id)', { id: member.createdFee.id }));
            const keys = Object.keys(member.createdFee);
            out.push({ sql: `INSERT INTO fees(${keys.join(',')}) VALUES(${keys.map(k => `@${k}`).join(',')})`, params: member.createdFee });
        }
        else {
            out.push(bulkAssertion(`EXISTS(SELECT 1 FROM fees WHERE id=@id AND sale_id=@sale AND fee_type=@type AND COALESCE(label,'')=@label AND amount_usd=@usd AND amount_khr=@khr AND fee_date=@date AND COALESCE(branch_id,0)=COALESCE(@branch,0) AND COALESCE(delivery_contact_id,0)=COALESCE(@contact,0) AND COALESCE(notes,'')=@notes AND COALESCE(created_by,0)=COALESCE(@actor,0) AND COALESCE(created_by_name,'')=@actor_name AND created_at=@created_at AND updated_at=@updated_at)`, {
                id: member.createdFee.id, sale: member.id, type: member.createdFee.fee_type, label: member.createdFee.label,
                usd: member.createdFee.amount_usd, khr: member.createdFee.amount_khr, date: member.createdFee.fee_date,
                branch: member.createdFee.branch_id, contact: member.createdFee.delivery_contact_id, notes: member.createdFee.notes,
                actor: member.createdFee.created_by, actor_name: member.createdFee.created_by_name,
                created_at: member.createdFee.created_at, updated_at: member.createdFee.updated_at,
            }));
            out.push({ sql: 'DELETE FROM fees WHERE id=@id AND sale_id=@sale', params: { id: member.createdFee.id, sale: member.id } });
        }
    }
    if (member.fee) {
        if (sign > 0)
            out.push({ sql: 'DELETE FROM fees WHERE id=@id', params: { id: member.fee.id } });
        else {
            // Only server-captured fee columns; identifiers are validated and the
            // target table is fixed. Generic history APIs cannot create this snapshot.
            const keys = Object.keys(member.fee);
            if (keys.some(k => !/^[a-z_]+$/.test(k)))
                fail('Invalid saved fee.');
            out.push({ sql: `INSERT INTO fees(${keys.join(',')}) VALUES(${keys.map(k => `@${k}`).join(',')})`, params: member.fee });
        }
    }
    // A retired status in a saved snapshot is written in the two-status model; status_before_return is never written.
    const { state, statusBeforeCancel } = writableState(target);
    const columns = fields.filter(k => !STATE_FIELDS.includes(k) && Object.prototype.hasOwnProperty.call(target, k)).map(k => `${k}=@${k}`);
    out.push({ sql: `UPDATE sales SET ${[SALE_STATE_SET_SQL, 'status_before_cancel=@status_before_cancel', ...columns].join(',')}, updated_at=@stamp WHERE id=@id`, params: { ...target, ...saleStateParams(state), status_before_cancel: statusBeforeCancel, id: member.id, stamp } });
    return out;
}
function auditStatement(user: SessionUser, operationId: string, direction: string, count: number): StockStatement {
    return { sql: 'INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,details,table_name,record_id,new_value) VALUES(@uid,@name,@action,\'sale\',@id,@details,\'sales\',@id,@details)', params: { uid: user.id, name: actorSnapshot(user), action: direction, id: operationId, details: JSON.stringify({ kind: BULK_STATUS_KIND, count }) } };
}
// W3 Slice A: a route awaits the bump before its response and hands the announce to waitUntil, in that order. notifyBulkStatus keeps both for the History replay.
export async function bumpBulkStatus(env: Env, moved: ProductNotes = {}) {
    await bumpVersions(env, ['sales', 'stock', ...productListVersions(moved)]);
}
/** A stored answer does not say whether a removed product came back, so the kept product lists go to be sure. */
const listsAfterLostAnswer = (env: Env) => bumpVersions(env, ['products']);
export async function announceBulkStatus(env: Env) {
    await Promise.allSettled((['sales', 'products', 'inventory', 'returns', 'fees'] as const).map(channel => broadcast(env, channel, { action: 'update' })));
}
export async function notifyBulkStatus(env: Env) {
    await bumpBulkStatus(env);
    await announceBulkStatus(env);
}
/** Units a bulk status change TAKES out of branch stock (a restore of cancelled sales), for the low / out-of-stock alert. */
export type BulkStockTaken = Array<{ productId: number; branchId: number; quantity: number }>;
export async function applySaleBulkStatus(env: Env, user: SessionUser, raw: Row, redirectTarget: number | null = null, onStockTaken?: (lines: BulkStockTaken) => void) {
    permission(user);
    const request = parseRequest(raw);
    if (request.skip_stock && !isAdminControlUser(user))
        throw new SaleBulkError('Administrator access required to skip stock.', 403);
    const db = getDb(env), canonical = JSON.stringify(request);
    const previous = await db.prepare('SELECT * FROM sale_bulk_operations WHERE actor_id=@actor AND request_id=@request').get<Row>({ actor: user.id, request: request.client_request_id });
    if (previous) {
        if (previous.request_json !== canonical)
            fail('Request id was already used with different data.');
        await listsAfterLostAnswer(env);
        return JSON.parse(String(previous.receipt_json));
    }
    // A lost fee is paid out of the drawer: its riel is whole 100-riel notes (owner, 27 Oct 2026). Asked after the receipt
    // lookup, so a group committed before the rule still replays its receipt.
    const rielFee = request.items.find(item => item.cancel && !rielCashAmountValid(Math.round(Number(item.cancel.fee_khr) || 0)));
    if (rielFee)
        throw new SaleBulkError('Riel paid in cash must be whole 100 riel notes.', 400, { code: RIEL_CASH_NOT_HUNDREDS, sale_ids: [rielFee.id] });
    const ids = request.items.map(i => i.id);
    // The money columns feed only the S4-41 check below; the revision guard
    // every changed member carries makes the batch refuse if they move before
    // it commits.
    const sales = await rowsIn<Row>(db, ids, m => `SELECT s.id,s.receipt_number,s.branch_id,b.name AS branch_name,s.branch_name AS sale_branch_label,b.role AS branch_role,b.is_active AS branch_active,s.sale_status,s.updated_at,s.stock_skipped,s.notes,s.cancel_reason,s.cancel_note,s.cancelled_at,s.cancelled_by_name,s.status_before_cancel,s.cancel_fee_id,s.status_before_return,s.return_state,s.delivery_pending,s.total_usd,s.amount_paid_usd,s.amount_paid_khr,s.exchange_rate,s.money_precision_version,s.calculated_total_usd,COALESCE(v.revision,0) AS write_revision,${saleMovementFingerprint('s.id')} AS movement_fingerprint FROM sales s LEFT JOIN branches b ON b.id=s.branch_id LEFT JOIN sale_write_revisions v ON v.sale_id=s.id WHERE s.id IN (${m})`);
    const withRefunds = await withDebtLowered(db, sales);
    // A source or target word reads the two-status model: Completed includes a
    // returned or delivery-pending paid sale.
    const sourceMatches = (sale: Row) => request.source_status === undefined || String(sale.sale_status || 'completed') === request.source_status
        || statusWordOf(sale) === request.source_status || saleStoredState(sale).saleStatus === request.source_status;
    const sourceMatchedIds: number[] = [], unpaid: Row[] = [];
    for (const expected of request.items) {
        const sale = sales.find(s => s.id === expected.id);
        if (!sale)
            fail(`Sale ${expected.id} was not found.`);
        if (!sourceMatches(sale))
            continue;
        if ((sale.sale_status || 'completed') !== expected.expected_status || (sale.updated_at ?? null) !== expected.expected_updated_at)
            fail(`Sale ${expected.id} changed. Refresh before retrying.`);
        if (sale.movement_fingerprint === null)
            throw new SaleBulkError(`A selected sale exceeds ${BULK_STATUS_MOVEMENT_LIMIT} stock movements and cannot join a bulk action.`, 400);
        sourceMatchedIds.push(expected.id);
        if (statusChangeNeedsPayment(saleStoredState(sale).saleStatus, request.target_status, withRefunds(sale)))
            unpaid.push(sale);
    }
    if (unpaid.length)
        refuseUnpaid(unpaid);
    const items = await rowsIn<Item>(db, sourceMatchedIds, m => `SELECT si.*, dl.unit_cost_usd AS damaged_lot_unit_cost_usd FROM sale_items si LEFT JOIN damaged_stock_lots dl ON dl.id=si.damaged_lot_id WHERE si.sale_id IN (${m}) ORDER BY si.id LIMIT 151`);
    if (items.length > 150)
        throw new SaleBulkError('Select fewer sale lines (maximum 150).', 400);
    // The held lot's own cost is read with the lines but kept out of them: the saved undo snapshot stores the lines as they were.
    const heldLotCostUsd = new Map<number, number | null>();
    for (const item of items) {
        if (item.damaged_lot_id)
            heldLotCostUsd.set(item.id, item.damaged_lot_unit_cost_usd ?? null);
        delete item.damaged_lot_unit_cost_usd;
    }
    const allocations = await rowsIn<Allocation>(db, sourceMatchedIds, m => `SELECT a.*,${returnedToDateSql('a')} AS returned_quantity FROM sale_item_batch_allocations a JOIN sale_items si ON si.id=a.sale_item_id WHERE si.sale_id IN (${m}) ORDER BY a.id LIMIT 301`);
    if (allocations.length > 300)
        throw new SaleBulkError('Select fewer received-date allocations (maximum 300).', 400);
    const returns = await rowsIn<{
        sale_id: number;
        sale_item_id: number | null;
        product_id: number | null;
        quantity: number;
    }>(db, sourceMatchedIds, m => `SELECT r.sale_id,ri.sale_item_id,ri.product_id,ri.quantity FROM returns r JOIN return_items ri ON ri.return_id=r.id WHERE r.sale_id IN (${m}) AND COALESCE(r.status,'completed')!='cancelled' AND COALESCE(r.return_scope,'customer')='customer' ORDER BY ri.id LIMIT 301`);
    // Bound raw return rows before aggregation; even millions of rows sharing
    // one group must not be materialized or aggregated for this request.
    if (returns.length > 300)
        throw new SaleBulkError('Select fewer return records (maximum 300).', 400);
    const fees = await rowsIn<Row>(db, sales.filter(s => sourceMatchedIds.includes(Number(s.id))).map(s => Number(s.cancel_fee_id)).filter(Boolean), m => `SELECT * FROM fees WHERE id IN (${m})`);
    const stamp = new Date().toISOString(), operationId = crypto.randomUUID(), members: Member[] = [], guards: StockStatement[] = [];
    // A line recorded at a retired branch (Old Shop -> LC Store) moves its stock at the active branch the operator
    // confirmed (X-Branch-Redirect; the group is refused with branch_redirect_required until then); the directory is
    // read once for the whole group and every redirect is re-proved inside the commit batch.
    const resolver = new BranchEffectResolver(await readBranchDirectory(db), redirectTarget);
    for (const expected of request.items) {
        const sale = sales.find(s => s.id === expected.id);
        if (!sale)
            fail(`Sale ${expected.id} was not found.`);
        const old = String(sale.sale_status || 'completed');
        const sourceMatched = sourceMatches(sale);
        // Same reading as PATCH /:id/status: payment moves keep the tags, and un-cancel goes back to where the sale was.
        const { state: current, statusBeforeCancel } = writableState(sale);
        const beforeCancel: SaleStoredState | null = current.saleStatus === 'cancelled' ? { ...current, saleStatus: statusBeforeCancel || 'completed' } : null;
        const targetState = beforeCancel && request.target_status !== 'cancelled' ? beforeCancel : requestedSaleState(current, request.target_status);
        const requestedPayment = beforeCancel && request.target_status === String(sale.status_before_cancel || 'completed') ? beforeCancel.saleStatus : requestedSaleState(beforeCancel ?? current, request.target_status).saleStatus;
        const changed = sourceMatched && !sameSaleState(current, targetState) && !(RETURN_STATUSES.has(request.target_status) && old === request.target_status);
        if (changed && skipStockRefused(!!request.skip_stock, sale.stock_skipped))
            throw new SaleBulkError(SKIP_STOCK_RETIRED.error, 400, { code: SKIP_STOCK_RETIRED.code, sale_ids: [expected.id] });
        if (sourceMatched) {
            guards.push(saleRevisionGuard(expected.id, Number(sale.write_revision)));
            guards.push(bulkAssertion(`${saleMovementFingerprint('@id')}=@fingerprint`, { id: expected.id, fingerprint: sale.movement_fingerprint }));
        }
        const guard = guardSaleStatusTransition(current.saleStatus, RETURN_STATUSES.has(request.target_status) && !beforeCancel ? request.target_status : requestedPayment, beforeCancel?.saleStatus ?? null, current.returnState !== null);
        if (changed && !guard.ok)
            throw new SaleBulkError(guard.error || 'Invalid transition.', 400);
        const before = scalar(sale), after: Row = !changed ? { ...before } : { ...before, sale_status: targetState.saleStatus, return_state: targetState.returnState, delivery_pending: targetState.deliveryPending ? 1 : 0 };
        const typedNote = typedStatusNote(request.notes);
        if (changed && typedNote !== undefined)
            after.notes = typedNote;
        const itemCancel = expected.cancel;
        const createsCancellationFee = changed && request.target_status === 'cancelled' && !!itemCancel
            && (Number(itemCancel.fee_usd) > 0 || Number(itemCancel.fee_khr) > 0);
        // Where the expense is booked: the sale's branch while it is active, the active selling branch the operator
        // confirmed once it is retired.
        let feeLanding: { id: number; name: string | null } | null = null;
        if (createsCancellationFee) {
            const branchId = Number(sale.branch_id);
            const feeBranch = resolver.directory.find(row => Number(row.id) === branchId);
            const feeBranchActive = !!feeBranch && Number(feeBranch.is_active ?? 1) === 1;
            if (!Number.isSafeInteger(branchId) || branchId <= 0 || !feeBranch || !branchCanSell(feeBranch))
                throw new SaleBulkError('Cancellation expenses require a sale recorded at the active Shop.', 400);
            if (!feeBranchActive) {
                try {
                    const effect = resolver.effect(branchId, { sells: true })!;
                    feeLanding = { id: effect.effectBranchId, name: effect.effectName };
                }
                catch (error) {
                    const refusal = branchEffectRefusal(error);
                    if (refusal)
                        throw new SaleBulkError(refusal.error, 409, { ...refusal, sale_ids: [expected.id] });
                    throw error;
                }
            }
            if (feeBranchActive)
                guards.push(bulkAssertion("EXISTS(SELECT 1 FROM sales s JOIN branches b ON b.id=s.branch_id WHERE s.id=@id AND s.branch_id=@branch AND " + sellingBranchConditionSql('b') + ")", { id: expected.id, branch: branchId }));
            else
                guards.push(bulkAssertion(branchEffectGuardPredicate('@effects'), { effects: JSON.stringify([{ addressed: branchId, effect: feeLanding!.id, sells: 1 }]) }));
        }
        const cancelReason = itemCancel?.reason || request.cancel_reason;
        const cancelNote = itemCancel?.note || request.cancel_note;
        if (request.target_status === 'cancelled' && changed) {
            if (!normalizeCancelReason(cancelReason) || (cancelReason === 'other' && !String(cancelNote || '').trim()))
                throw new SaleBulkError(`Sale ${expected.id} needs its cancellation answers.`, 400);
            Object.assign(after, { cancel_reason: cancelReason, cancel_note: String(cancelNote || '').trim() || null, cancelled_at: stamp, cancelled_by_name: actorSnapshot(user), status_before_cancel: current.saleStatus });
        }
        else if (old === 'cancelled' && changed)
            Object.assign(after, { cancel_reason: null, cancel_note: null, cancelled_at: null, cancelled_by_name: null, status_before_cancel: null, cancel_fee_id: null });
        const own = items.filter(i => i.sale_id === expected.id), itemReturned = new Map<number, number>(), productReturned = new Map<number, number>();
        for (const r of returns.filter(r => r.sale_id === expected.id)) {
            const map = r.sale_item_id ? itemReturned : productReturned;
            const key = Number(r.sale_item_id || r.product_id);
            map.set(key, (map.get(key) || 0) + r.quantity);
        }
        // RET-B F4: imported return-status lines (sale_items.returned_quantity), as the single route.
        addImportedReturnedQuantities(itemReturned, own as Array<Item & { returned_quantity?: unknown }>);
        const returned = allocateReturnedQuantities(own, itemReturned, productReturned);
        for (const item of own)
            item.allocations = allocations.filter(a => a.sale_item_id === item.id);
        const skipped = Number(sale.stock_skipped) === 1;
        try {
            await redirectStockItems(db, resolver, own, {
                moves: item => changed && !skipped && !!item.product_id && !!item.branch_id
                    && heldQuantity(old, item.quantity, returned.get(item.id) || 0) !== heldQuantity(request.target_status, item.quantity, returned.get(item.id) || 0),
                saleBranchId: Number(sale.branch_id) || null, saleLabel: typeof sale.sale_branch_label === 'string' && sale.sale_branch_label ? sale.sale_branch_label : null,
            });
        }
        catch (error) {
            const refusal = branchEffectRefusal(error);
            if (refusal)
                throw new SaleBulkError(refusal.error, 409, { ...refusal, sale_ids: [expected.id] });
            throw error;
        }
        for (const item of own) {
            if (allocations.some(a => a.sale_item_id === item.id && a.branch_id != null && Number(a.branch_id) !== item.branch_id))
                fail('Sale allocation belongs to a different branch.');
        }
        const member: Member = { id: expected.id, receipt: String(sale.receipt_number || expected.id), before, after, changed, skipped, items: own, returned: [...returned], stock: [], batches: [], allocations: [], fee: null, createdFee: null };
        if (createsCancellationFee && itemCancel) {
            const random = crypto.getRandomValues(new Uint32Array(2));
            // Explicit negative ids do not advance fees' AUTOINCREMENT
            // sequence. The 52-bit random space plus the in-batch NOT EXISTS
            // guard makes a collision an atomic refusal, never an overwrite.
            const feeId = -Math.max(1, random[0] * 0x100000 + (random[1] & 0xfffff));
            member.createdFee = {
                id: feeId,
                fee_type: 'expense',
                label: `Cancelled sale ${member.receipt} -- lost fee`,
                amount_usd: Math.round(Math.max(0, Number(itemCancel.fee_usd) || 0) * 100) / 100,
                amount_khr: Math.max(0, Math.round(Number(itemCancel.fee_khr) || 0)),
                fee_date: businessToday(Date.parse(stamp)),
                sale_id: expected.id,
                branch_id: feeLanding ? feeLanding.id : sale.branch_id ?? null,
                // The fee's own label, written once (fees.branch_name, 0236): the name of the branch it is booked to.
                branch_name: feeLanding ? feeLanding.name : sale.branch_name ?? null,
                delivery_contact_id: null,
                notes: String(itemCancel.fee_note || '').trim() || `Fee lost to cancellation (${cancelReasonLabel(normalizeCancelReason(cancelReason)!)})`,
                created_by: user.id,
                created_by_name: actorSnapshot(user),
                created_at: stamp,
                updated_at: stamp,
            };
            after.cancel_fee_id = feeId;
        }
        if (changed && old === 'cancelled' && sale.cancel_fee_id) {
            member.fee = fees.find(f => f.id === sale.cancel_fee_id) || null;
            if (!member.fee)
                fail('Linked cancellation fee is missing.');
        }
        const plan = planSaleStockTransition({ saleId: expected.id, oldStatus: old, newStatus: request.target_status, items: own.filter(i => !i.damaged_lot_id), returnedByItem: returned, reason: 'Grouped sale status', userId: user.id, userName: actorSnapshot(user), skipStock: skipped });
        // The existing transition kernel decides every regular movement and batch delta.
        // Persist typed deltas, never executable SQL, for an exact inverse after reload.
        for (const statement of plan.statements) {
            const p = statement.params;
            if (statement.sql.startsWith('INSERT INTO inventory_movements'))
                member.stock.push({ product: Number(p.product_id), branch: Number(p.branch_id), quantity: Number(p.quantity), batch: p.batch_id ? Number(p.batch_id) : null, lot: null, name: p.product_name as string | null, costUsd: p.unit_cost_usd == null ? null : Number(p.unit_cost_usd), costKhr: p.unit_cost_khr == null ? null : Number(p.unit_cost_khr), sale: expected.id, ...(p.addressed_branch_name ? { branchName: (p.branch_name as string | null) ?? null, addressed: String(p.addressed_branch_name) } : {}) });
            if (statement.sql.startsWith('UPDATE branch_batch_stock') || statement.sql.startsWith('INSERT INTO branch_batch_stock')) {
                const item = own.find(i => i.batch_id === p.batchId || i.allocations?.some(a => a.batch_id === p.batchId))!;
                member.batches.push({ batch: Number(p.batchId), branch: Number(p.branchId), product: Number(item.product_id), quantity: Number(p.quantity) * (statement.sql.startsWith('UPDATE') ? -1 : 1) });
            }
            if (statement.sql.includes('UPDATE sale_item_batch_allocations') && p.id) {
                const { returned_quantity: _read, ...a } = allocations.find(a => a.id === p.id)!, next = { ...a };
                next.released_quantity += Number(p.give || 0) - Number(p.take || 0);
                next.released_at = next.released_quantity <= 0 ? null : next.released_quantity >= next.quantity ? stamp : a.released_at;
                member.allocations.push({ before: { ...a }, after: next });
            }
        }
        if (changed && !skipped)
            for (const item of own) {
                const delta = heldQuantity(old, item.quantity, returned.get(item.id) || 0) - heldQuantity(request.target_status, item.quantity, returned.get(item.id) || 0);
                if (!delta)
                    continue;
                if (!item.product_id || !item.branch_id)
                    fail('A stock-moving line has no product or branch.');
                if (item.damaged_lot_id)
                    member.stock.push({ product: item.product_id, branch: item.branch_id, quantity: delta, batch: null, lot: item.damaged_lot_id, name: item.product_name, costUsd: heldLotCostUsd.get(item.id) ?? null, costKhr: null, sale: expected.id });
                else if (item.allocations?.length) {
                    const capacity = item.allocations.reduce((n, a) => n + (delta > 0 ? a.quantity - a.released_quantity : a.released_quantity), 0);
                    if (capacity < Math.abs(delta) || item.allocations.some(a => a.released_quantity < 0 || a.released_quantity > a.quantity))
                        fail('Sale received-date allocations cannot cover the transition.');
                }
            }
        // Do not create an undoable action already at the fingerprint ceiling:
        // reserve room for its forward movements AND its first full undo.
        if (JSON.parse(String(sale.movement_fingerprint)).length + 2 * member.stock.length > BULK_STATUS_MOVEMENT_LIMIT)
            throw new SaleBulkError('This sale has too much stock history for a bulk action and its undo.', 400);
        members.push(member);
    }
    const snapshot: Snapshot = { version: 1, operationId, members };
    const changedIds = members.filter(m => m.changed).map(m => m.id), unchangedIds = members.filter(m => !m.changed).map(m => m.id);
    const receipt = { operationId, changedIds, unchangedIds, changedCount: changedIds.length, unchangedCount: unchangedIds.length, currentReplayGeneration: 0, items: members.map(m => ({ id: m.id, receipt_number: m.receipt, ...receiptStatuses(m), changed: m.changed, reason: m.changed ? 'changed' : (request.source_status !== undefined && m.before.sale_status !== request.source_status ? 'source_mismatch' : 'already_target'), stock_skipped: m.skipped })) };
    const effectGuards = resolver.guards();
    if (effectGuards.length)
        guards.push(bulkAssertion(branchEffectGuardPredicate('@effects'), { effects: JSON.stringify(effectGuards) }));
    const announceStockTaken = (done: Member[]) => {
        if (!onStockTaken)
            return;
        const lines: BulkStockTaken = done.filter(member => member.changed).flatMap(member => member.stock.filter(move => !move.lot && move.quantity < 0).map(move => ({ productId: Number(move.product), branchId: Number(move.branch), quantity: -move.quantity })));
        if (lines.length)
            onStockTaken(lines);
    };
    const statements: StockStatement[] = [...guards, { sql: 'INSERT INTO sale_bulk_operations(id,actor_id,request_id,request_json,receipt_json) VALUES(@id,@actor,@request,@canonical,@receipt)', params: { id: operationId, actor: user.id, request: request.client_request_id, canonical, receipt: JSON.stringify(receipt) } }];
    for (const m of members)
        statements.push(...memberStatements(m, 1, user, stamp));
    const recordEvents = statusRecordEvents(members, operationId, 0, 'apply', user, stamp);
    if (recordEvents)
        statements.push(recordEvents.statement);
    statements.push({ sql: 'INSERT INTO undo_snapshots(kind,payload_json,created_by_id,created_by_name) VALUES(@kind,@payload,@actor,@name)', params: { kind: BULK_STATUS_KIND, payload: JSON.stringify(snapshot), actor: user.id, name: actorSnapshot(user) } });
    statements.push({ sql: 'UPDATE sale_bulk_operations SET snapshot_id=last_insert_rowid() WHERE id=@id', params: { id: operationId } });
    const historyStatementIndex = statements.length;
    statements.push({ sql: `INSERT INTO action_history(scope,entity,entity_id,label,reversible,status,undo_payload,redo_payload,created_by_id,created_by_name) SELECT 'global','sale',id,@label,@reversible,@status,json_object('applier',@kind,'snapshot_id',snapshot_id,'operation_id',id,'generation',0,'changed_count',@changed,'unchanged_count',@unchanged,'target_status',@target),json_object('applier',@kind,'snapshot_id',snapshot_id,'operation_id',id,'generation',0,'changed_count',@changed,'unchanged_count',@unchanged,'target_status',@target),@actor,@name FROM sale_bulk_operations WHERE id=@id`, params: { id: operationId, label: `${changedIds.length} sales → ${request.target_status}; ${unchangedIds.length} unchanged`, reversible: changedIds.length ? 1 : 0, status: changedIds.length ? 'undoable' : 'recorded', kind: BULK_STATUS_KIND, actor: user.id, name: actorSnapshot(user), changed: changedIds.length, unchanged: unchangedIds.length, target: request.target_status } });
    statements.push({ sql: "UPDATE sale_bulk_operations SET history_id=last_insert_rowid(),receipt_json=json_set(receipt_json,'$.actionHistoryId',last_insert_rowid()) WHERE id=@id", params: { id: operationId } });
    for (const m of members.filter(member => member.changed))
        statements.push({ sql: `INSERT INTO sale_bulk_members(operation_id,sale_id,revision,movement_fingerprint) VALUES(@op,@id,COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=@id),0),${saleMovementFingerprint('@id')})`, params: { op: operationId, id: m.id } });
    statements.push(auditStatement(user, operationId, 'sale_status_bulk', changedIds.length), { sql: 'DELETE FROM sale_bulk_guards', params: {} });
    bounded(statements, snapshot, recordEvents?.eventsBytes || 0);
    try {
        const { results, notes } = members.some(member => member.stock.length > 0)
            ? await executeGoodsMove(db, statements, { user, policy: 'retry', ...goodsMoved(members, 1) }) : { results: await db.batch(statements), notes: {} };
        announceStockTaken(members);
        return { ...receipt, actionHistoryId: Number(results[historyStatementIndex].meta.last_row_id), ...notes };
    }
    catch (error) {
        const retry = await db.prepare('SELECT request_json,receipt_json FROM sale_bulk_operations WHERE actor_id=@actor AND request_id=@request').get<Row>({ actor: user.id, request: request.client_request_id });
        if (retry?.request_json === canonical) {
            // Committed, only the answer was lost: the alert may never have run, and its claim keys make a second run safe.
            announceStockTaken(members);
            await listsAfterLostAnswer(env);
            return JSON.parse(String(retry.receipt_json));
        }
        const activeGuard = productStockGuardError(error)

        if (activeGuard) throw activeGuard
        refuseDamagedStock(error);
        if (/constraint/i.test(String(error))) {
            const stranded = await strandedDateRefusal(db, goodsMoved(members, 1).back);
            if (stranded) throw stranded;
            fail('Sale or stock changed. The entire group was rejected; refresh before retrying.');
        }
        throw error;
    }
}
export async function replaySaleBulkStatus(env: Env, user: SessionUser, direction: 'undo' | 'redo', historyId: number, generation: unknown, payload: Row): Promise<ProductNotes> {
    permission(user);
    if (!Number.isSafeInteger(generation) || Number(generation) < 0)
        fail('Refresh history before replaying this group.');
    const db = getDb(env);
    const op = await db.prepare('SELECT o.*,s.payload_json,s.kind,s.status snapshot_status FROM sale_bulk_operations o JOIN undo_snapshots s ON s.id=o.snapshot_id WHERE o.history_id=?').get<Row>([historyId]);
    if (!op || op.kind !== BULK_STATUS_KIND || op.id !== payload.operation_id || op.snapshot_id !== payload.snapshot_id || op.generation !== generation)
        fail('This group has changed or its snapshot does not match.');
    const snapshot = JSON.parse(String(op.payload_json)) as Snapshot;
    if (snapshot.version !== 1 || snapshot.operationId !== op.id || snapshot.members.length > BULK_STATUS_LIMIT)
        fail('Unsupported bulk snapshot.');
    const sign = direction === 'undo' ? -1 : 1, expected = direction === 'undo' ? 'undoable' : 'redoable', next = direction === 'undo' ? 'redoable' : 'undoable', stamp = new Date().toISOString();
    // S4-41: undo and redo move statuses too. A redo can re-apply a group
    // recorded before the payment check existed, and undoing a group reopen
    // puts each sale back to a paid status; either is refused for a sale its
    // recorded payment does not cover, the same as a new group (409, which the
    // history route passes on). The member assertions below pin the money read
    // here: any write to a sale since bumps its revision.
    const moved = snapshot.members.filter(m => m.changed);
    const money = await rowsIn<Row>(db, moved.map(m => m.id), marks => `SELECT id,receipt_number,sale_status,status_before_return,return_state,total_usd,amount_paid_usd,amount_paid_khr,exchange_rate,money_precision_version,calculated_total_usd,stock_skipped FROM sales WHERE id IN (${marks})`);
    // A redo leaves stock out only where a new group still may: an administrator, on sales the import marked.
    if (direction === 'redo' && JSON.parse(String(op.request_json)).skip_stock === true && (!isAdminControlUser(user) || money.some(sale => skipStockRefused(true, sale.stock_skipped))))
        throw Object.assign(new SaleBulkError(SKIP_STOCK_RETIRED.error, 409), { code: SKIP_STOCK_RETIRED.code });
    const withRefunds = await withDebtLowered(db, money);
    const unpaid = money.filter(sale => {
        const member = moved.find(m => m.id === Number(sale.id))!;
        const [from, to] = sign > 0 ? [member.before, member.after] : [member.after, member.before];
        return statusChangeNeedsPayment(writableState(from).state.saleStatus, statusWordOf(to), withRefunds(sale));
    });
    if (unpaid.length)
        refuseUnpaid(unpaid, 409);
    const statements: StockStatement[] = [bulkAssertion("NOT EXISTS(SELECT 1 FROM system_flags WHERE key='maintenance') AND EXISTS(SELECT 1 FROM sale_bulk_operations o JOIN action_history h ON h.id=o.history_id JOIN undo_snapshots s ON s.id=o.snapshot_id WHERE o.id=@op AND o.generation=@generation AND h.id=@history AND h.status=@expected AND s.kind=@kind AND s.status=@snap AND s.payload_json=@payload)", { op: op.id, generation, history: historyId, expected, kind: BULK_STATUS_KIND, snap: direction === 'undo' ? 'applied' : 'reversed', payload: op.payload_json })];
    for (const m of moved)
        statements.push(bulkAssertion(`EXISTS(SELECT 1 FROM sales s JOIN sale_bulk_members m ON m.sale_id=s.id WHERE m.operation_id=@op AND s.id=@id AND m.revision=COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=s.id),0) AND m.movement_fingerprint=${saleMovementFingerprint('s.id')})`, { op: op.id, id: m.id }));
    for (const m of snapshot.members)
        statements.push(...memberStatements(m, sign, user, stamp));
    const nextGeneration = Number(generation) + 1;
    const recordEvents = statusRecordEvents(snapshot.members, String(op.id), nextGeneration, direction, user, stamp);
    if (recordEvents)
        statements.push(recordEvents.statement);
    for (const m of moved)
        statements.push({ sql: `UPDATE sale_bulk_members SET revision=COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=@id),0),movement_fingerprint=${saleMovementFingerprint('@id')} WHERE operation_id=@op AND sale_id=@id`, params: { op: op.id, id: m.id } });
    statements.push({ sql: 'UPDATE sale_bulk_operations SET generation=generation+1 WHERE id=@op', params: { op: op.id } });
    statements.push({ sql: 'UPDATE undo_snapshots SET status=@status,updated_at=@stamp WHERE id=@id', params: { id: op.snapshot_id, status: direction === 'undo' ? 'reversed' : 'applied', stamp } });
    statements.push({ sql: "UPDATE action_history SET status=@status,last_error=NULL,updated_at=@stamp,undo_payload=json_set(undo_payload,'$.generation',@generation),redo_payload=json_set(redo_payload,'$.generation',@generation) WHERE id=@id", params: { id: historyId, status: next, stamp, generation: Number(generation) + 1 } });
    statements.push(auditStatement(user, String(op.id), `action_${direction}`, moved.length), { sql: 'DELETE FROM sale_bulk_guards', params: {} });
    bounded(statements, snapshot, recordEvents?.eventsBytes || 0);
    try {
        if (snapshot.members.some(member => member.stock.length > 0))
            return (await executeGoodsMove(db, statements, { user, policy: 'retry', ...goodsMoved(snapshot.members, sign) })).notes;
        await db.batch(statements);
        return {};
    }
    catch (error) {
        const activeGuard = productStockGuardError(error)

        if (activeGuard) throw activeGuard
        refuseDamagedStock(error);
        if (/constraint/i.test(String(error)))
            fail('A sale, its stock, or this replay changed. Nothing in the group was applied.');
        throw error;
    }
}
