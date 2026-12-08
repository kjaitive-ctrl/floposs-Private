-- ============================================================
-- 281: 미송 줄 삭제 조건 고침 (2026-12-08)
--   280 은 확정된 날 선결제가 있으면 (quantity − cancelled > 0) 줄 삭제를 막았는데,
--   이미 입고로 덮였거나 [미송 취소]로 예치금이 된 수량까지 세서 정리 끝난 줄도 못 지웠음.
--   → 아직 안 들어온 선결제(po_prepay_open > 0)가 확정된 날에 있을 때만 막음.
-- ============================================================

BEGIN;

CREATE OR REPLACE FUNCTION po_items_resync_on_delete() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  v_recv DATE[];
  v_pay  DATE[];
  v_pre  DATE[];
  v_line UUID;
  d      DATE;
BEGIN
  SELECT id INTO v_line FROM cash_line_items
   WHERE tenant_id = OLD.tenant_id AND counterparty_id = OLD.counterparty_id AND kind = 'purchase' AND is_active;
  IF v_line IS NOT NULL AND EXISTS (
       SELECT 1 FROM po_prepayments p
        WHERE p.item_id = OLD.id AND po_prepay_open(p) > 0 AND cash_day_is_closed(v_line, p.pay_on)) THEN
    RAISE EXCEPTION '미송 선결제가 이미 결제된(확정된) 줄은 지울 수 없습니다 — 입고·출고 화면에서 [미송 취소] 먼저';
  END IF;

  SELECT array_agg(DISTINCT pay_on) INTO v_pre FROM po_prepayments WHERE item_id = OLD.id;
  SELECT array_agg(DISTINCT received_on), array_agg(DISTINCT pay_on) INTO v_recv, v_pay
    FROM po_receipts WHERE item_id = OLD.id;
  DELETE FROM po_receipts WHERE item_id = OLD.id;
  DELETE FROM po_prepayments WHERE item_id = OLD.id;
  IF v_recv IS NOT NULL THEN
    FOREACH d IN ARRAY v_recv LOOP PERFORM po_purchase_resync(OLD.tenant_id, OLD.counterparty_id, d); END LOOP;
    FOREACH d IN ARRAY v_pay  LOOP PERFORM po_purchase_write_cell(OLD.tenant_id, OLD.counterparty_id, d); END LOOP;
  END IF;
  IF v_pre IS NOT NULL THEN
    FOREACH d IN ARRAY v_pre LOOP PERFORM po_purchase_write_cell(OLD.tenant_id, OLD.counterparty_id, d); END LOOP;
  END IF;
  RETURN OLD;
END $$;

COMMIT;
