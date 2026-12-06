-- ============================================================
-- 268: 거래처별·상품별 판매 수량 (상품현황 화면) — 계산은 DB 뷰가 함
--
-- 작성: 2026-12-06
-- 사장 결정 (12-06): 판매량으로 거래처를 솎아냄. 기준은 수량.
--   - 판매 수량 = 판매 출고(취소 제외) − 고객 반품·교환 수거완료 수량
--     → 교환: 나감 1 + 다시 나감 1 − 수거 1 = 1장 / 반품: 1 − 1 = 0
--   - 샘플요청 줄, 협찬 출고(kind='sponsor') 제외
--   - 거래처는 ID 로: 주문 줄의 회계 거래처 → 호수(retail_supplier_id). 없으면 상품에 붙은 호수.
--     우리 상품에 없는 줄도 호수만 있으면 잡힘.
--   - 출고 기록은 249(11-30)부터. 기록은 출고할 때마다 계속 쌓임.
-- security_invoker: 보는 사람 권한으로 원본 표 RLS(내 매장 줄만)가 그대로 걸림.
-- ============================================================

BEGIN;

-- 판매 이벤트 한 줄 = 출고(+) 또는 수거완료(−)
CREATE OR REPLACE VIEW po_sales_events WITH (security_invoker = true) AS
WITH items AS (
  SELECT i.id, i.tenant_id, i.product_id, i.counterparty_id,
         COALESCE(c.retail_supplier_id, p.retail_supplier_id) AS retail_supplier_id
    FROM purchase_order_items i
    LEFT JOIN counterparties c ON c.id = i.counterparty_id
    LEFT JOIN products p ON p.id = i.product_id
   WHERE NOT COALESCE(i.is_sample_request, false)
)
SELECT it.tenant_id, it.retail_supplier_id, it.counterparty_id, it.product_id, it.id AS item_id,
       s.shipped_at AS at, s.quantity AS qty
  FROM po_shipments s JOIN items it ON it.id = s.item_id
 WHERE s.kind = 'sale' AND s.cancelled_at IS NULL
UNION ALL
SELECT it.tenant_id, it.retail_supplier_id, it.counterparty_id, it.product_id, it.id,
       cl.collected_at, -cl.quantity
  FROM po_customer_claims cl JOIN items it ON it.id = cl.item_id
 WHERE cl.status = 'collected' AND cl.collected_at IS NOT NULL;

-- 거래처(호수)별 — retail_supplier_id NULL 이면 호수 없는 거래처(counterparty 단위로 따로)
CREATE OR REPLACE VIEW supplier_sales WITH (security_invoker = true) AS
SELECT e.tenant_id, e.retail_supplier_id,
       CASE WHEN e.retail_supplier_id IS NULL THEN e.counterparty_id END AS counterparty_id,
       SUM(e.qty)::int                                                         AS sold_total,
       COALESCE(SUM(e.qty) FILTER (WHERE e.at >= now() - interval '7 days'), 0)::int  AS sold_7d,
       COALESCE(SUM(e.qty) FILTER (WHERE e.at >= now() - interval '30 days'), 0)::int AS sold_30d,
       MAX(e.at) FILTER (WHERE e.qty > 0)                                      AS last_sold_at
  FROM po_sales_events e
 GROUP BY e.tenant_id, e.retail_supplier_id, CASE WHEN e.retail_supplier_id IS NULL THEN e.counterparty_id END;

-- 상품별
CREATE OR REPLACE VIEW product_sales WITH (security_invoker = true) AS
SELECT e.tenant_id, e.product_id,
       SUM(e.qty)::int                                                         AS sold_total,
       COALESCE(SUM(e.qty) FILTER (WHERE e.at >= now() - interval '7 days'), 0)::int  AS sold_7d,
       COALESCE(SUM(e.qty) FILTER (WHERE e.at >= now() - interval '30 days'), 0)::int AS sold_30d,
       MAX(e.at) FILTER (WHERE e.qty > 0)                                      AS last_sold_at
  FROM po_sales_events e
 WHERE e.product_id IS NOT NULL
 GROUP BY e.tenant_id, e.product_id;

GRANT SELECT ON po_sales_events, supplier_sales, product_sales TO authenticated;

COMMIT;

-- 확인: 거래처별 판매 (많은 순) / 호수 없는 거래처
SELECT ss.store_name, s.sold_7d, s.sold_30d, s.sold_total, s.last_sold_at
  FROM supplier_sales s
  LEFT JOIN retail_suppliers rs ON rs.id = s.retail_supplier_id
  LEFT JOIN slot_stores ss ON ss.id = rs.selected_store_id
 WHERE s.retail_supplier_id IS NOT NULL
 ORDER BY s.sold_total DESC;
SELECT c.name, s.sold_total FROM supplier_sales s JOIN counterparties c ON c.id = s.counterparty_id
 WHERE s.retail_supplier_id IS NULL ORDER BY s.sold_total DESC;
