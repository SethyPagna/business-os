// The sale-records count statement exactly as it was at 32cbe34c0 (before 0324 and INDEXED BY), frozen verbatim from that commit's lib/saleRecords.ts.
module.exports = function baseSaleRecordsCountSql(placeholders) {
  return `
    SELECT s.id AS sale_id,
      (SELECT COUNT(*) FROM sale_amendments sa
        WHERE sa.sale_id = s.id
          AND NOT (
            sa.group_id IS NOT NULL
            AND EXISTS (SELECT 1 FROM sale_amendments dec
              WHERE dec.sale_id=sa.sale_id AND dec.group_id=sa.group_id
                AND COALESCE(dec.via,'amend')=COALESCE(sa.via,'amend')
                AND COALESCE(dec.quantity_before,0)>COALESCE(dec.quantity_after,0))
            AND EXISTS (SELECT 1 FROM sale_amendments inc
              WHERE inc.sale_id=sa.sale_id AND inc.group_id=sa.group_id
                AND COALESCE(inc.via,'amend')=COALESCE(sa.via,'amend')
                AND COALESCE(inc.quantity_after,0)>COALESCE(inc.quantity_before,0))
            AND sa.id<>(SELECT MIN(first.id) FROM sale_amendments first
              WHERE first.sale_id=sa.sale_id AND first.group_id=sa.group_id
                AND COALESCE(first.via,'amend')=COALESCE(sa.via,'amend'))
          ))
      + (SELECT COUNT(*) FROM audit_logs a
        WHERE a.entity = 'sale' AND a.entity_id = CAST(s.id AS TEXT)
          AND NOT EXISTS (
            SELECT 1 FROM sale_record_events sre
            WHERE json_valid(a.details)
              AND json_type(a.details,'$.record_event.source_kind')='text'
              AND json_type(a.details,'$.record_event.source_id')='text'
              AND json_type(a.details,'$.record_event.generation')='integer'
              AND json_type(a.details,'$.record_event.sale_id')='integer'
              AND sre.sale_id=s.id
              AND sre.source_kind=json_extract(a.details,'$.record_event.source_kind')
              AND sre.source_id=json_extract(a.details,'$.record_event.source_id')
              AND sre.generation=json_extract(a.details,'$.record_event.generation')
              AND sre.sale_id=json_extract(a.details,'$.record_event.sale_id')
          )
          AND COALESCE(CASE WHEN json_valid(a.details) THEN json_extract(a.details, '$.action') END, '') <> 'amend'
          AND NOT (a.action IN ('action_undo','action_redo')
                   AND CASE WHEN json_valid(a.details) THEN json_extract(a.details, '$.applier') END = 'sale.add_items')
          AND NOT (a.action='sale_settlement' AND json_valid(a.details) AND EXISTS (
            SELECT 1 FROM sale_mutation_receipts smr
            WHERE smr.sale_id=s.id AND smr.mutation_kind='settlement'
              AND smr.id=json_extract(a.details,'$.operationId')
          ))
          AND NOT (a.action = 'update' AND json_valid(a.details)
            AND COALESCE(json_extract(a.details, '$.operationId'), '') <> '' AND EXISTS (
            SELECT 1 FROM audit_logs explicit
            WHERE explicit.entity = a.entity
              AND explicit.entity_id = a.entity_id
              AND explicit.action IN ('sale_payment_correction_opened','sale_settlement')
              AND json_valid(explicit.details)
              AND json_extract(explicit.details, '$.operationId') = json_extract(a.details, '$.operationId')
          ))
      )
      + (SELECT COUNT(*) FROM sale_record_events sre WHERE sre.sale_id=s.id)
      + COALESCE((SELECT SUM(MAX(0, 1 + MAX(0, COALESCE(smr.generation,0)) - (
          SELECT COUNT(*) FROM sale_record_events sre
          WHERE sre.sale_id=s.id AND sre.source_kind='sale_settlement'
            AND sre.source_id=smr.id AND sre.generation BETWEEN 0 AND MAX(0,COALESCE(smr.generation,0))
        )))
        FROM sale_mutation_receipts smr
        WHERE smr.sale_id=s.id AND smr.mutation_kind='settlement'),0)
      + COALESCE((SELECT SUM(MAX(0, 1 + MAX(0, COALESCE(sbo.generation,0)) - (
          SELECT COUNT(*) FROM sale_record_events sre
          WHERE sre.sale_id=s.id
            AND sre.source_kind=CASE
              WHEN json_valid(sbo.request_json) AND json_extract(sbo.request_json,'$.target_status') IS NOT NULL
                THEN 'sale_bulk_status' ELSE 'sale_bulk_update' END
            AND sre.source_id=sbo.id AND sre.generation BETWEEN 0 AND MAX(0,COALESCE(sbo.generation,0))
        )))
        FROM sale_bulk_members sbm
        JOIN sale_bulk_operations sbo ON sbo.id=sbm.operation_id
        WHERE sbm.sale_id = s.id),0)
      + (SELECT COUNT(*) FROM returns
        WHERE sale_id = s.id
          AND COALESCE(return_scope, 'customer') = 'customer'
          AND NOT EXISTS (
            SELECT 1 FROM audit_logs ra
            WHERE ra.entity = 'return' AND ra.entity_id = CAST(returns.id AS TEXT)
              AND ra.action = 'create'
          )
          AND NOT EXISTS (
            SELECT 1 FROM sale_record_events sre
            WHERE sre.sale_id=s.id AND sre.source_kind='return_create'
              AND sre.source_id='return:' || CAST(returns.id AS TEXT) AND sre.generation=0
          )
      )
      + (SELECT COUNT(*) FROM audit_logs ra
        JOIN returns r ON ra.entity = 'return' AND ra.entity_id = CAST(r.id AS TEXT)
        WHERE r.sale_id = s.id
          AND COALESCE(r.return_scope, 'customer') = 'customer'
          AND ra.action IN ('create','update')
          AND NOT EXISTS (
            SELECT 1 FROM sale_record_events sre
            WHERE json_valid(ra.details)
              AND json_type(ra.details,'$.record_event.source_kind')='text'
              AND json_type(ra.details,'$.record_event.source_id')='text'
              AND json_type(ra.details,'$.record_event.generation')='integer'
              AND json_type(ra.details,'$.record_event.sale_id')='integer'
              AND sre.sale_id=s.id
              AND sre.source_kind=json_extract(ra.details,'$.record_event.source_kind')
              AND sre.source_id=json_extract(ra.details,'$.record_event.source_id')
              AND sre.generation=json_extract(ra.details,'$.record_event.generation')
              AND sre.sale_id=json_extract(ra.details,'$.record_event.sale_id')
          )
      )
      + COALESCE((SELECT SUM(MAX(0, 1 + MAX(0, COALESCE(ro.generation, 0)) - (
          SELECT COUNT(*) FROM sale_record_events sre
          WHERE sre.sale_id=s.id AND sre.source_kind='return_bulk'
            AND sre.source_id=ro.id AND sre.generation BETWEEN 0 AND MAX(0,COALESCE(ro.generation,0))
        )))
        FROM return_bulk_members m
        JOIN return_bulk_operations ro ON ro.id = m.operation_id
        JOIN action_history rh ON rh.id = ro.history_id
        WHERE m.sale_id = s.id
          AND json_valid(ro.request_json)
          AND json_extract(ro.request_json, '$.field') = 'status'
          AND json_valid(ro.receipt_json)
          AND EXISTS (
            SELECT 1 FROM json_each(ro.receipt_json, '$.items') item
            WHERE CAST(json_extract(item.value, '$.id') AS TEXT) = CAST(m.return_id AS TEXT)
              AND COALESCE(json_extract(item.value, '$.changed'), 1) <> 0
              AND json_type(item.value, '$.before') IS NOT NULL
              AND json_type(item.value, '$.after') IS NOT NULL
          )
      ), 0) AS n
    FROM sales s
    WHERE s.id IN (${placeholders})
  `
}
