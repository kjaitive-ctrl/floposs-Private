-- ============================================================
-- 282: 미송 선결제 지키기 + 수량 검사 (2026-12-08 점검 ①③④)
--   ① 미송 줄에서 [재주문]·[주문 안 함]·[품절]을 누르면 선결제가 "안 들어옴"인 채 남아
--      돈은 나갔는데 기다리는 물건이 없어지고, 재주문 줄 입고 때 한 번 더 결제됐음.
--      → 안 들어온 선결제보다 남은 수량이 작아지는 변경을 막음 ([미송 취소] 먼저).
--        상품·컬러 품절로 같이 끝나는 다른 줄 중 선결제가 남은 줄은 건너뜀.
--   ③ 주문 수량을 입고 + 재주문 + 주문 안 함 보다 작게 못 줄임.
--   ④ 미송 줄이 다 들어오면 미송 표시를 풂 (입고를 줄여 선결제가 다시 남으면 미송으로 돌아감).
-- ============================================================

BEGIN;

-- 줄의 안 들어온 선결제 장수
CREATE OR REPLACE FUNCTION po_item_open_prepay(p_item UUID) RETURNS INT
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(SUM(po_prepay_open(p)), 0)::INT FROM po_prepayments p WHERE p.item_id = p_item
$$;
GRANT EXECUTE ON FUNCTION po_item_open_prepay(UUID) TO authenticated;

-- ①③ 수량·재주문·주문 안 함·품절 바뀔 때 검사
CREATE OR REPLACE FUNCTION po_items_guard_qty() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  v_used INT := COALESCE(NEW.received_quantity, 0) + COALESCE(NEW.reordered_quantity, 0) + COALESCE(NEW.skipped_quantity, 0);
  v_open INT;
  v_d    INT;
BEGIN
  IF NEW.quantity IS DISTINCT FROM OLD.quantity AND COALESCE(NEW.quantity, 0) < v_used THEN
    RAISE EXCEPTION '주문 수량은 입고·재주문·주문 안 함 합계(%장)보다 작을 수 없습니다', v_used;
  END IF;

  IF NEW.quantity IS NOT DISTINCT FROM OLD.quantity
     AND NEW.reordered_quantity IS NOT DISTINCT FROM OLD.reordered_quantity
     AND NEW.skipped_quantity IS NOT DISTINCT FROM OLD.skipped_quantity
     AND NOT (NEW.held_reason = 'sold_out' AND OLD.held_reason IS DISTINCT FROM 'sold_out') THEN
    RETURN NEW;
  END IF;

  v_open := po_item_open_prepay(NEW.id);
  IF v_open = 0 THEN RETURN NEW; END IF;
  -- 같은 변경에서 입고가 늘면 그만큼 선결제가 먼저 채워짐 (입고 기록은 AFTER 트리거에서)
  v_d := COALESCE(NEW.received_quantity, 0) - COALESCE(OLD.received_quantity, 0);
  IF v_d > 0 THEN v_open := v_open - LEAST(v_d, v_open); END IF;
  IF v_open = 0 THEN RETURN NEW; END IF;

  IF NEW.held_reason = 'sold_out' AND OLD.held_reason IS DISTINCT FROM 'sold_out' THEN
    RAISE EXCEPTION '미송 선결제 %장이 아직 안 들어온 줄입니다 — 입고·출고 화면에서 [미송 취소] 먼저 하세요', v_open;
  END IF;
  IF COALESCE(NEW.quantity, 0) - v_used < v_open THEN
    RAISE EXCEPTION '미송 선결제 %장이 아직 안 들어온 줄입니다 — 입고·출고 화면에서 [미송 취소] 먼저 하세요', v_open;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_po_items_guard_qty ON purchase_order_items;
CREATE TRIGGER trg_po_items_guard_qty
  BEFORE UPDATE OF quantity, reordered_quantity, skipped_quantity, held_reason ON purchase_order_items
  FOR EACH ROW EXECUTE FUNCTION po_items_guard_qty();

-- ④ 입고가 바뀐 뒤 미송 표시 맞춤 (trg_po_items_log_receipt 다음에 돌도록 이름 순서 m > l)
CREATE OR REPLACE FUNCTION po_items_misong_flag() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE v_open INT;
BEGIN
  IF NEW.held_reason = 'misong' AND po_remaining(NEW) <= 0 THEN
    UPDATE purchase_order_items SET held_at = NULL, held_reason = NULL, updated_at = now() WHERE id = NEW.id;
  ELSIF NEW.held_at IS NULL AND NEW.held_reason IS NULL AND po_remaining(NEW) > 0 THEN
    v_open := po_item_open_prepay(NEW.id);
    IF v_open > 0 THEN
      UPDATE purchase_order_items SET held_at = now(), held_reason = 'misong', updated_at = now() WHERE id = NEW.id;
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_po_items_misong_flag ON purchase_order_items;
CREATE TRIGGER trg_po_items_misong_flag
  AFTER UPDATE OF received_quantity ON purchase_order_items
  FOR EACH ROW EXECUTE FUNCTION po_items_misong_flag();

-- ① 품절: 같이 끝나는 다른 줄 중 선결제가 남은 줄은 건너뜀 (277 에서 그 조건만 추가)
CREATE OR REPLACE FUNCTION po_sold_out(p_item_id UUID, p_scope TEXT, p_include_waiting BOOLEAN DEFAULT false)
RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant  UUID := current_tenant_id();
  it        purchase_order_items%ROWTYPE;
  v_color   TEXT;
  v_skus    UUID[];
  v_lines   UUID[];
  v_zigzag  TEXT[];
  v_skus_n  INT := 0;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  IF p_scope NOT IN ('line', 'color', 'product') THEN RAISE EXCEPTION '품절 범위가 잘못됐습니다'; END IF;
  SELECT * INTO it FROM purchase_order_items WHERE id = p_item_id AND tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '주문 줄을 찾을 수 없습니다'; END IF;
  IF p_scope IN ('color', 'product') AND it.product_id IS NULL THEN
    RAISE EXCEPTION '상품이 연결되지 않은 줄은 "이 줄만" 품절할 수 있습니다';
  END IF;
  IF p_scope = 'color' AND it.variant_id IS NULL THEN
    RAISE EXCEPTION '옵션(SKU)이 연결되지 않은 줄은 컬러 품절을 할 수 없습니다 — 옵션을 먼저 고르세요';
  END IF;

  IF p_scope = 'color' THEN
    SELECT color INTO v_color FROM product_variants WHERE id = it.variant_id;
    SELECT array_agg(id) INTO v_skus FROM product_variants
     WHERE product_id = it.product_id AND color IS NOT DISTINCT FROM v_color AND COALESCE(is_active, true);
    UPDATE product_variants SET sold_out = true WHERE id = ANY(v_skus) AND NOT COALESCE(sold_out, false);
    GET DIAGNOSTICS v_skus_n = ROW_COUNT;
  ELSIF p_scope = 'product' THEN
    UPDATE products SET sold_out = true, updated_at = now() WHERE id = it.product_id AND NOT COALESCE(sold_out, false);
  END IF;

  SELECT array_agg(i.id) INTO v_lines FROM purchase_order_items i
   WHERE i.tenant_id = v_tenant
     AND (i.id = it.id OR (p_include_waiting
          AND po_remaining(i) > 0
          AND (i.held_reason IS DISTINCT FROM 'sold_out')
          AND po_item_open_prepay(i.id) = 0                              -- 미송 선결제 남은 줄은 그대로 (282)
          AND NOT (i.held_at IS NOT NULL AND i.held_reason IS NULL)     -- 보류(아직 주문 안 함)는 제외
          AND CASE p_scope
                WHEN 'line'    THEN it.variant_id IS NOT NULL AND i.variant_id = it.variant_id
                WHEN 'color'   THEN i.variant_id = ANY(v_skus)
                WHEN 'product' THEN i.product_id = it.product_id
              END));

  UPDATE purchase_order_items
     SET held_at = COALESCE(held_at, now()), held_reason = 'sold_out', updated_at = now()
   WHERE id = ANY(v_lines);

  SELECT array_agg(DISTINCT z) INTO v_zigzag
    FROM purchase_order_items i, unnest(COALESCE(i.zigzag_order_nos, ARRAY[]::TEXT[])) z
   WHERE i.id = ANY(v_lines);

  RETURN jsonb_build_object(
    'lines', COALESCE(array_length(v_lines, 1), 0),
    'line_ids', to_jsonb(COALESCE(v_lines, ARRAY[]::UUID[])),
    'skus_marked', v_skus_n,
    'zigzag_order_nos', to_jsonb(COALESCE(v_zigzag, ARRAY[]::TEXT[])));
END $$;

-- 지금 데이터: 다 들어왔는데 미송 표시 남은 줄 정리
UPDATE purchase_order_items i SET held_at = NULL, held_reason = NULL, updated_at = now()
 WHERE held_reason = 'misong' AND po_remaining(i) <= 0;

SELECT (SELECT count(*) FROM purchase_order_items WHERE held_reason = 'misong') AS misong_lines,
       (SELECT count(*) FROM purchase_order_items i
         WHERE COALESCE(quantity,0) < COALESCE(received_quantity,0) + COALESCE(reordered_quantity,0) + COALESCE(skipped_quantity,0)) AS over_used_lines;

COMMIT;
