-- ============================================================
-- 271: 주문 줄 [오늘로] — 일부만 들어온 줄은 남은 수량만 오늘 새 줄로 나눔
--
-- 작성: 2026-12-07
-- 배경: 3장 주문 → 2장 입고·출고 → 미입고 1장을 [오늘로] 했더니
--   줄 전체(주문일·3장·입고2·출고2)가 오늘로 옮겨짐. 오늘 이미지 복사에 3장이 나가고
--   미입고 표시도 사라짐.
-- 바뀐 동작:
--   - 입고가 일부(0 < 입고 < 주문)면: 원래 줄은 주문수량 = 입고수량으로 줄이고 그 날짜에 남김.
--     남은 수량은 오늘 날짜 새 줄(입고·출고·반품 없음)로 만듦.
--   - 입고가 없으면(보류·전량 미입고): 지금처럼 줄 전체를 오늘로.
-- 상품매입(회계)은 입고 기록(po_receipts, 입고한 날짜 기준)이라 영향 없음.
--   원래 줄 입고수량은 안 바뀌고, 새 줄은 입고 0 으로 시작.
-- ============================================================

BEGIN;

CREATE OR REPLACE FUNCTION po_move_to_today(p_item_id UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  r        purchase_order_items%ROWTYPE;
  v_got    INT;
  v_rest   INT;
  v_sort   INT;
  v_new_id UUID;
  v_now    TIMESTAMPTZ := now();
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  SELECT * INTO r FROM purchase_order_items WHERE id = p_item_id AND tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '주문 줄을 찾을 수 없습니다'; END IF;

  v_got := COALESCE(r.received_quantity, 0);

  -- 입고 없음 → 줄 전체를 오늘로 (예전 동작)
  IF v_got <= 0 OR v_got >= r.quantity THEN
    UPDATE purchase_order_items
       SET created_at = v_now, held_at = NULL, held_reason = NULL, updated_at = v_now
     WHERE id = r.id;
    RETURN jsonb_build_object('split', false, 'item_id', r.id, 'created_at', v_now, 'moved_quantity', r.quantity);
  END IF;

  -- 일부 입고 → 원래 줄은 들어온 만큼으로 닫고, 남은 수량만 오늘 새 줄
  v_rest := r.quantity - v_got;

  UPDATE purchase_order_items
     SET quantity = v_got, held_at = NULL, held_reason = NULL, updated_at = v_now
   WHERE id = r.id;

  SELECT COALESCE(MAX(sort_order), 0) + 1 INTO v_sort FROM purchase_order_items WHERE tenant_id = v_tenant;

  INSERT INTO purchase_order_items (
    tenant_id, product_id, variant_id, product_name, wholesale_name, variant_label,
    supplier_name, counterparty_id, unit_price, quantity, payment_method,
    is_sample_request, styling_cell_id, sort_order, created_at, updated_at
  ) VALUES (
    r.tenant_id, r.product_id, r.variant_id, r.product_name, r.wholesale_name, r.variant_label,
    r.supplier_name, r.counterparty_id, r.unit_price, v_rest, r.payment_method,
    r.is_sample_request, r.styling_cell_id, v_sort, v_now, v_now
  ) RETURNING id INTO v_new_id;

  RETURN jsonb_build_object('split', true, 'item_id', v_new_id, 'created_at', v_now,
                            'moved_quantity', v_rest, 'kept_quantity', v_got);
END $$;

GRANT EXECUTE ON FUNCTION po_move_to_today(UUID) TO authenticated;

DO $$ BEGIN
  RAISE NOTICE '[271] po_move_to_today — 일부 입고 줄은 남은 수량만 오늘 새 줄로.';
END $$;

COMMIT;
