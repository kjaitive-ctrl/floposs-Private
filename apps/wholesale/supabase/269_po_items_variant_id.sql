-- ============================================================
-- 269: 주문 줄에 SKU(옵션) ID — SKU 정합 A단계
--
-- 작성: 2026-12-07
-- 배경: 주문 줄은 상품 ID + 옵션 "글자"(variant_label)만 갖고 있어서 재고·출고·판매량·품절이
--   SKU 와 이어지지 않았음. 사장 결정 (12-07): 플로포스 원칙대로 SKU(product_variants.id) 기준.
--   - variant_id 가 주 연결, variant_label 은 화면 표시용 스냅샷으로만 남김 (지우지 않음)
--   - SKU 를 고르면 상품 ID 는 DB 가 SKU 에서 따라 채움 (둘이 어긋날 수 없게)
--   - 기존 줄: 옵션 글자가 그 상품의 SKU 하나와 정확히 같을 때만 연결 (켜진 SKU 우선, 없으면 꺼진 SKU)
--     못 붙인 줄은 그대로 두고 화면에서 직접 연결
--   - "입고할 때 SKU 필수"는 여기서 켜지 않음 — 미연결 줄 정리 후 별도 마이그
-- SKU 는 지우지 않고 끄기만 하므로(is_active) ON DELETE 는 SET NULL 로 충분.
-- ============================================================

BEGIN;

ALTER TABLE purchase_order_items
  ADD COLUMN IF NOT EXISTS variant_id UUID REFERENCES product_variants(id) ON DELETE SET NULL;
COMMENT ON COLUMN purchase_order_items.variant_id IS 'SKU — 주문·재고·출고·판매량·품절의 기준. variant_label 은 표시용 스냅샷';
CREATE INDEX IF NOT EXISTS idx_po_items_variant ON purchase_order_items(variant_id) WHERE variant_id IS NOT NULL;

-- SKU 가 있으면 상품 ID 는 SKU 의 상품으로 맞춤.
-- 단, SKU 는 그대로인데 상품만 다른 상품으로 바꾼 경우(상품 다시 고름)는 옛 SKU 를 비움.
CREATE OR REPLACE FUNCTION po_items_sync_product_from_variant() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  v_product UUID;
BEGIN
  IF NEW.variant_id IS NULL THEN RETURN NEW; END IF;
  SELECT product_id INTO v_product FROM product_variants WHERE id = NEW.variant_id;
  IF TG_OP = 'UPDATE'
     AND NEW.variant_id IS NOT DISTINCT FROM OLD.variant_id
     AND NEW.product_id IS DISTINCT FROM OLD.product_id
     AND NEW.product_id IS DISTINCT FROM v_product THEN
    NEW.variant_id := NULL;
  ELSE
    NEW.product_id := v_product;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_po_items_sync_product_from_variant ON purchase_order_items;
CREATE TRIGGER trg_po_items_sync_product_from_variant
  BEFORE INSERT OR UPDATE OF variant_id, product_id ON purchase_order_items
  FOR EACH ROW EXECUTE FUNCTION po_items_sync_product_from_variant();

-- 기존 줄 연결 — 옵션 글자("블랙 / F") = 색상/사이즈/옵션3 중 값 있는 것을 " / " 로 이은 것
WITH labels AS (
  SELECT v.id, v.product_id, COALESCE(v.is_active, true) AS active,
         concat_ws(' / ', NULLIF(v.color, ''), NULLIF(v.size, ''), NULLIF(v.option3, '')) AS label
    FROM product_variants v
), cand AS (
  SELECT i.id AS item_id, l.id AS variant_id, l.active
    FROM purchase_order_items i
    JOIN labels l ON l.product_id = i.product_id AND l.label = btrim(i.variant_label)
   WHERE i.variant_id IS NULL AND i.product_id IS NOT NULL AND NULLIF(btrim(i.variant_label), '') IS NOT NULL
), pick AS (
  -- 켜진 SKU 가 정확히 하나면 그것, 켜진 게 없고 꺼진 SKU 가 정확히 하나면 그것
  SELECT item_id,
         CASE WHEN count(*) FILTER (WHERE active) = 1 THEN (array_agg(variant_id) FILTER (WHERE active))[1]
              WHEN count(*) FILTER (WHERE active) = 0 AND count(*) = 1 THEN (array_agg(variant_id))[1]
         END AS variant_id
    FROM cand GROUP BY item_id
)
UPDATE purchase_order_items i
   SET variant_id = p.variant_id
  FROM pick p
 WHERE i.id = p.item_id AND p.variant_id IS NOT NULL;

COMMIT;

-- 확인: 연결된 줄 / 상품은 있는데 SKU 못 붙인 줄 / 상품도 없는 줄
SELECT count(*) FILTER (WHERE variant_id IS NOT NULL)                         AS sku_linked,
       count(*) FILTER (WHERE variant_id IS NULL AND product_id IS NOT NULL)  AS product_only,
       count(*) FILTER (WHERE product_id IS NULL)                             AS no_product
  FROM purchase_order_items WHERE NOT COALESCE(is_sample_request, false);
