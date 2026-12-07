-- ============================================================
-- 274: 거래처 품절 · SKU별 판매량 — SKU 정합 D단계
--
-- 작성: 2026-12-07
-- 사장 요청 (12-07): 주문했는데 거래처가 품절이라고 하면 "미입고" 말고 "품절" 표시.
--   그리고 그 상품은 품절 처리 (컬러 품절 / 전체 품절).
-- 규칙:
--   - 주문 줄 품절 = held_reason 'sold_out' (held_at 같이 씀). 그 줄은 끝난 줄 — 입고 대기·이미지 복사에서 빠짐.
--     일부만 들어온 줄은 "들어온 것까지"로 끝남 (안 들어온 수량만 품절).
--   - 범위 (SKU 기준, 이름 매칭 없음):
--       line    : 이 줄만 (재입고 예정 등)
--       color   : 이 줄 SKU 와 같은 상품·같은 색상의 SKU 전부 product_variants.sold_out = true
--       product : 상품 전체 products.sold_out = true
--   - p_include_waiting = true 면 같은 범위(같은 SKU/같은 색/같은 상품)의 다른 입고 대기 줄도 품절 표시
--   - 돌려주는 값에 지그재그 주문번호 — 고객 주문 품절 취소용
--   - 해제는 줄만 (상품·컬러 품절 해제는 상품 화면 / 주문서에서 품절 SKU 를 고를 때)
-- 판매량: 268 의 판매 이벤트에 SKU 를 붙이고 SKU 별 뷰 추가.
-- ============================================================

BEGIN;

-- ── 1. held_reason 에 'sold_out' 추가 ──
DO $$
DECLARE c TEXT;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'purchase_order_items'::regclass AND contype = 'c'
              AND pg_get_constraintdef(oid) LIKE '%held_reason%' LOOP
    EXECUTE format('ALTER TABLE purchase_order_items DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE purchase_order_items
  ADD CONSTRAINT purchase_order_items_held_reason_check CHECK (held_reason IN ('not_received', 'sold_out'));
COMMENT ON COLUMN purchase_order_items.held_reason IS 'held_at 의 이유. NULL = 보류, not_received = 미입고, sold_out = 거래처 품절(끝난 줄)';

-- ── 2. 품절 표시 ──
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

  -- 범위 안 SKU
  IF p_scope = 'color' THEN
    SELECT color INTO v_color FROM product_variants WHERE id = it.variant_id;
    SELECT array_agg(id) INTO v_skus FROM product_variants
     WHERE product_id = it.product_id AND color IS NOT DISTINCT FROM v_color AND COALESCE(is_active, true);
    UPDATE product_variants SET sold_out = true WHERE id = ANY(v_skus) AND NOT COALESCE(sold_out, false);
    GET DIAGNOSTICS v_skus_n = ROW_COUNT;
  ELSIF p_scope = 'product' THEN
    UPDATE products SET sold_out = true, updated_at = now() WHERE id = it.product_id AND NOT COALESCE(sold_out, false);
  END IF;

  -- 품절 표시할 줄: 이 줄 + (선택) 같은 범위의 다른 입고 대기 줄
  SELECT array_agg(i.id) INTO v_lines FROM purchase_order_items i
   WHERE i.tenant_id = v_tenant
     AND (i.id = it.id OR (p_include_waiting
          AND i.quantity > COALESCE(i.received_quantity, 0)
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

-- 줄 품절 해제 (상품·컬러 품절은 그대로 — 상품 화면에서)
CREATE OR REPLACE FUNCTION po_sold_out_release(p_item_id UUID) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE v_tenant UUID := current_tenant_id();
BEGIN
  UPDATE purchase_order_items
     SET held_at = NULL, held_reason = NULL, updated_at = now()
   WHERE id = p_item_id AND tenant_id = v_tenant AND held_reason = 'sold_out';
  IF NOT FOUND THEN RAISE EXCEPTION '품절 표시된 줄이 아닙니다'; END IF;
END $$;

-- 주문서에서 품절 SKU/상품을 다시 고를 때 — 품절 해제 (재입고)
CREATE OR REPLACE FUNCTION po_restock(p_product_id UUID, p_variant_id UUID DEFAULT NULL) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE v_tenant UUID := current_tenant_id();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM products WHERE id = p_product_id AND tenant_id = v_tenant) THEN
    RAISE EXCEPTION '상품을 찾을 수 없습니다';
  END IF;
  UPDATE products SET sold_out = false, updated_at = now() WHERE id = p_product_id AND COALESCE(sold_out, false);
  IF p_variant_id IS NOT NULL THEN
    UPDATE product_variants SET sold_out = false WHERE id = p_variant_id AND product_id = p_product_id;
  END IF;
END $$;

GRANT EXECUTE ON FUNCTION po_sold_out(UUID, TEXT, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION po_sold_out_release(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION po_restock(UUID, UUID) TO authenticated;

-- ── 3. 판매량에 SKU (268 이벤트 뷰에 variant_id 추가 — 칼럼 맨 뒤에 붙임) ──
CREATE OR REPLACE VIEW po_sales_events WITH (security_invoker = true) AS
WITH items AS (
  SELECT i.id, i.tenant_id, i.product_id, i.counterparty_id, i.variant_id,
         COALESCE(c.retail_supplier_id, p.retail_supplier_id) AS retail_supplier_id
    FROM purchase_order_items i
    LEFT JOIN counterparties c ON c.id = i.counterparty_id
    LEFT JOIN products p ON p.id = i.product_id
   WHERE NOT COALESCE(i.is_sample_request, false)
)
SELECT it.tenant_id, it.retail_supplier_id, it.counterparty_id, it.product_id, it.id AS item_id,
       s.shipped_at AS at, s.quantity AS qty, it.variant_id
  FROM po_shipments s JOIN items it ON it.id = s.item_id
 WHERE s.kind = 'sale' AND s.cancelled_at IS NULL
UNION ALL
SELECT it.tenant_id, it.retail_supplier_id, it.counterparty_id, it.product_id, it.id,
       cl.collected_at, -cl.quantity, it.variant_id
  FROM po_customer_claims cl JOIN items it ON it.id = cl.item_id
 WHERE cl.status = 'collected' AND cl.collected_at IS NOT NULL;

CREATE OR REPLACE VIEW sku_sales WITH (security_invoker = true) AS
SELECT e.tenant_id, e.variant_id, e.product_id,
       SUM(e.qty)::int                                                                AS sold_total,
       COALESCE(SUM(e.qty) FILTER (WHERE e.at >= now() - interval '7 days'), 0)::int  AS sold_7d,
       COALESCE(SUM(e.qty) FILTER (WHERE e.at >= now() - interval '30 days'), 0)::int AS sold_30d,
       MAX(e.at) FILTER (WHERE e.qty > 0)                                             AS last_sold_at
  FROM po_sales_events e
 WHERE e.variant_id IS NOT NULL
 GROUP BY e.tenant_id, e.variant_id, e.product_id;
GRANT SELECT ON po_sales_events, sku_sales TO authenticated;

COMMIT;

-- 확인: 판매 합계가 268 상품별 합계와 같아야 함 (SKU 없는 옛 줄 몫만큼 SKU 쪽이 작을 수 있음)
SELECT (SELECT COALESCE(SUM(sold_total), 0) FROM product_sales) AS product_total,
       (SELECT COALESCE(SUM(sold_total), 0) FROM sku_sales)     AS sku_total;
