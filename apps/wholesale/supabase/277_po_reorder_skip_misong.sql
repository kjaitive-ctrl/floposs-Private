-- ============================================================
-- 277: 주문 = 일회성 / 입고에서 남은 수량 처리 (재주문·미송·주문 안 함) / 오늘 출고
--
-- 작성: 2026-12-08
-- 사장 결정 (12-08):
--   - 주문 줄 = 그날 거래처에 보낸 주문 그대로 (주문수량은 나중에 줄이지 않음 — 거래처와 대조하는 근거).
--   - 아침 입고 = 어제 주문서와 영수증 대조. 남은 수량은 자동 이동 없이 입고 화면에서 직접 처리:
--       [재주문]    → 오늘 날짜 새 줄 (reorder_of = 원래 줄), 원래 줄 reordered_quantity +
--       [미송]      → held_reason 'misong' (입금하고 기다림, 대금은 다음 단계)
--       [주문 안 함] → skipped_quantity + (고객 취소 등, 기록은 남음)
--       [품절]      → 274 그대로
--     처리 안 한 수량은 "처리 필요"로 계속 보임.
--   - 남은 수량 = 주문 − 입고 − 재주문 − 주문 안 함 (po_remaining).
--   - 출고 칸 = 그날 나간 장수: po_ship_today 가 오늘 판매 출고 합계를 적은 숫자로 맞춤.
-- [오늘로](271 po_move_to_today)는 원래 줄 주문수량을 줄여서 없앰.
-- 상품매입(회계)은 입고 기록(po_receipts) 기준이라 영향 없음.
-- ============================================================

BEGIN;

-- ── 1. 칸 ──
ALTER TABLE purchase_order_items
  ADD COLUMN IF NOT EXISTS reordered_quantity INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS skipped_quantity   INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reorder_of UUID REFERENCES purchase_order_items(id) ON DELETE SET NULL;
COMMENT ON COLUMN purchase_order_items.reordered_quantity IS '안 들어와서 다른 날 새 줄로 다시 주문한 수량 (277)';
COMMENT ON COLUMN purchase_order_items.skipped_quantity IS '주문 안 함 — 고객 취소 등으로 거래처에 안 보내거나 더 기다리지 않는 수량 (277)';
COMMENT ON COLUMN purchase_order_items.reorder_of IS '재주문 줄이면 원래 줄 (277)';
CREATE INDEX IF NOT EXISTS idx_po_items_reorder_of ON purchase_order_items(reorder_of) WHERE reorder_of IS NOT NULL;

DO $$
DECLARE c TEXT;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'purchase_order_items'::regclass AND contype = 'c'
              AND pg_get_constraintdef(oid) LIKE '%held_reason%' LOOP
    EXECUTE format('ALTER TABLE purchase_order_items DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
-- not_received 는 옛 값 (화면은 더 안 씀). 아래에서 지움.
ALTER TABLE purchase_order_items
  ADD CONSTRAINT purchase_order_items_held_reason_check CHECK (held_reason IN ('not_received', 'sold_out', 'misong'));
COMMENT ON COLUMN purchase_order_items.held_reason IS 'held_at 의 이유. NULL = 보류(아직 주문 안 함), sold_out = 거래처 품절(끝난 줄), misong = 미송(입금하고 기다림). not_received 는 옛 값';

-- 옛 미입고 표시 → 지움 (남은 수량은 이제 계산으로 보임)
UPDATE purchase_order_items SET held_at = NULL, held_reason = NULL, updated_at = now()
 WHERE held_reason = 'not_received';

-- ── 2. 남은 수량 (화면 remainingOf 와 같은 식) ──
CREATE OR REPLACE FUNCTION po_remaining(i purchase_order_items) RETURNS INT
LANGUAGE sql STABLE AS $$
  SELECT GREATEST(0, i.quantity - COALESCE(i.received_quantity, 0) - i.reordered_quantity - i.skipped_quantity)
$$;

-- ── 3. 재주문: 남은 수량을 오늘 새 줄로 (여러 줄 한 번에) ──
CREATE OR REPLACE FUNCTION po_reorder(p_item_ids UUID[]) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  r        purchase_order_items%ROWTYPE;
  v_rest   INT;
  v_sort   INT;
  v_new_id UUID;
  v_now    TIMESTAMPTZ := now();
  v_ids    UUID[] := ARRAY[]::UUID[];
  v_qty    INT := 0;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  SELECT COALESCE(MAX(sort_order), 0) INTO v_sort FROM purchase_order_items WHERE tenant_id = v_tenant;

  FOR r IN SELECT * FROM purchase_order_items
            WHERE id = ANY(p_item_ids) AND tenant_id = v_tenant
            ORDER BY created_at, sort_order FOR UPDATE LOOP
    CONTINUE WHEN r.held_reason = 'sold_out';
    CONTINUE WHEN r.held_at IS NOT NULL AND r.held_reason IS NULL;   -- 보류 = 아직 안 보낸 줄
    v_rest := po_remaining(r);
    CONTINUE WHEN v_rest <= 0;
    v_sort := v_sort + 1;
    INSERT INTO purchase_order_items (
      tenant_id, product_id, variant_id, product_name, wholesale_name, variant_label,
      supplier_name, counterparty_id, unit_price, quantity, payment_method,
      is_sample_request, styling_cell_id, zigzag_order_nos, zigzag_product_no,
      reorder_of, sort_order, created_at, updated_at
    ) VALUES (
      r.tenant_id, r.product_id, r.variant_id, r.product_name, r.wholesale_name, r.variant_label,
      r.supplier_name, r.counterparty_id, r.unit_price, v_rest, r.payment_method,
      r.is_sample_request, r.styling_cell_id, r.zigzag_order_nos, r.zigzag_product_no,
      r.id, v_sort, v_now, v_now
    ) RETURNING id INTO v_new_id;
    UPDATE purchase_order_items SET reordered_quantity = reordered_quantity + v_rest, updated_at = v_now WHERE id = r.id;
    v_ids := v_ids || v_new_id;
    v_qty := v_qty + v_rest;
  END LOOP;

  RETURN jsonb_build_object('item_ids', to_jsonb(v_ids), 'lines', COALESCE(array_length(v_ids, 1), 0), 'quantity', v_qty);
END $$;

-- 재주문 줄을 지우면(× — 재주문 취소) 원래 줄의 남은 수량이 돌아옴
CREATE OR REPLACE FUNCTION po_items_reorder_return() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.reorder_of IS NOT NULL THEN
    UPDATE purchase_order_items
       SET reordered_quantity = GREATEST(0, reordered_quantity - OLD.quantity), updated_at = now()
     WHERE id = OLD.reorder_of;
  END IF;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS trg_po_items_reorder_return ON purchase_order_items;
CREATE TRIGGER trg_po_items_reorder_return
  AFTER DELETE ON purchase_order_items
  FOR EACH ROW EXECUTE FUNCTION po_items_reorder_return();

-- ── 4. 주문 안 함: 남은 수량 중 p_quantity 장 (0 = 되돌리기) ──
CREATE OR REPLACE FUNCTION po_skip(p_item_id UUID, p_quantity INT) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  r        purchase_order_items%ROWTYPE;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  SELECT * INTO r FROM purchase_order_items WHERE id = p_item_id AND tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '주문 줄을 찾을 수 없습니다'; END IF;
  IF p_quantity IS NULL OR p_quantity < 0 THEN RAISE EXCEPTION '수량이 잘못됐습니다'; END IF;
  IF p_quantity = 0 THEN
    UPDATE purchase_order_items SET skipped_quantity = 0, updated_at = now() WHERE id = r.id;
    RETURN 0;
  END IF;
  IF p_quantity > po_remaining(r) THEN
    RAISE EXCEPTION '남은 수량(%장)보다 많습니다', po_remaining(r);
  END IF;
  UPDATE purchase_order_items SET skipped_quantity = skipped_quantity + p_quantity, updated_at = now() WHERE id = r.id;
  RETURN r.skipped_quantity + p_quantity;
END $$;

-- ── 5. 오늘 판매 출고 = p_quantity 장으로 맞춤 (같은 상품·옵션 여러 줄이면 오래된 줄부터) ──
CREATE OR REPLACE FUNCTION po_ship_today(p_item_ids UUID[], p_quantity INT) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  v_start  TIMESTAMPTZ := date_trunc('day', now() AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul';
  v_cur    INT;
  v_left   INT;
  v_take   INT;
  s        po_shipments%ROWTYPE;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  IF p_quantity IS NULL OR p_quantity < 0 THEN RAISE EXCEPTION '출고 수량이 잘못됐습니다'; END IF;

  SELECT COALESCE(SUM(quantity), 0)::INT INTO v_cur FROM po_shipments
   WHERE tenant_id = v_tenant AND item_id = ANY(p_item_ids) AND kind = 'sale'
     AND cancelled_at IS NULL AND shipped_at >= v_start;

  IF p_quantity > v_cur THEN
    PERFORM po_ship(p_item_ids, p_quantity - v_cur, 'sale', NULL, NULL);
  ELSIF p_quantity < v_cur THEN
    -- 오늘 기록 중 최근 것부터 취소. 일부만 줄이면 그 기록을 취소하고 남길 만큼 다시 기록.
    v_left := v_cur - p_quantity;
    FOR s IN SELECT * FROM po_shipments
              WHERE tenant_id = v_tenant AND item_id = ANY(p_item_ids) AND kind = 'sale'
                AND cancelled_at IS NULL AND shipped_at >= v_start
              ORDER BY shipped_at DESC, id DESC FOR UPDATE LOOP
      EXIT WHEN v_left = 0;
      v_take := LEAST(v_left, s.quantity);
      UPDATE po_shipments SET cancelled_at = now() WHERE id = s.id;
      UPDATE purchase_order_items SET shipped_quantity = GREATEST(0, shipped_quantity - s.quantity), updated_at = now()
       WHERE id = s.item_id;
      IF s.quantity > v_take THEN
        INSERT INTO po_shipments (tenant_id, item_id, quantity, kind, recipient, memo)
        VALUES (v_tenant, s.item_id, s.quantity - v_take, 'sale', s.recipient, s.memo);
        UPDATE purchase_order_items SET shipped_quantity = shipped_quantity + (s.quantity - v_take), shipped_at = now(), updated_at = now()
         WHERE id = s.item_id;
      END IF;
      v_left := v_left - v_take;
    END LOOP;
  END IF;
  RETURN p_quantity;
END $$;

-- ── 6. 품절 "같은 범위 입고 대기 줄"도 남은 수량 기준으로 (274 와 나머지 같음) ──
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

-- ── 7. [오늘로] 없앰 ──
DROP FUNCTION IF EXISTS po_move_to_today(UUID);

GRANT EXECUTE ON FUNCTION po_remaining(purchase_order_items) TO authenticated;
GRANT EXECUTE ON FUNCTION po_reorder(UUID[]) TO authenticated;
GRANT EXECUTE ON FUNCTION po_skip(UUID, INT) TO authenticated;
GRANT EXECUTE ON FUNCTION po_ship_today(UUID[], INT) TO authenticated;
GRANT EXECUTE ON FUNCTION po_sold_out(UUID, TEXT, BOOLEAN) TO authenticated;

DO $$ BEGIN
  RAISE NOTICE '[277] 재주문·주문 안 함·미송 + 오늘 출고 맞추기. po_move_to_today 삭제.';
END $$;

COMMIT;
