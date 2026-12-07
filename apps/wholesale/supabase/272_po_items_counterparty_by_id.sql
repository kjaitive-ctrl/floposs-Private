-- ============================================================
-- 272: 주문 줄 거래처를 ID 로 — SKU 정합 B단계
--
-- 작성: 2026-12-07
-- 배경: 주문 줄의 회계 거래처(counterparty_id)를 "거래처 이름 글자"로 찾아 붙였음(251).
--   상품을 골라도 상품의 거래처 ID 가 아니라 이름을 복사 → 이름 오타면 다른/새 거래처가 붙을 수 있음.
--   원칙: 연결은 ID 로, 이름 금지 [[feedback_link_by_id_never_name]].
-- 바뀌는 규칙 (주문 줄 거래처를 정하는 순서):
--   ① 상품이 있고 그 상품에 거래처(호수 retail_supplier_id)가 있으면 → 그 호수의 회계 거래처. 이름 안 봄.
--      (상품이 새로 정해지거나 바뀔 때만. 회계 거래처가 아직 없으면 상품의 거래처 이름으로 만듦)
--   ② 화면에서 거래처를 목록에서 골라 counterparty_id 를 보냄 → 그 ID 그대로
--   ③ 상품 없는 줄에 거래처 이름을 직접 적음 → 이름으로 찾고 없으면 새로 만듦 (지금과 같음)
--   supplier_name 은 표시용 — 항상 붙은 회계 거래처 이름으로 맞춤.
-- 기존 줄은 건드리지 않음 (점검 결과 상품 거래처와 어긋난 줄 0개).
-- 거래처가 바뀌면 상품매입 다시 맞춤은 기존 트리거(po_items_resync_on_change)가 그대로 함.
-- ============================================================

BEGIN;

CREATE OR REPLACE FUNCTION po_items_set_counterparty() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  v_rs    UUID;
  v_pname TEXT;
  v_cp    UUID;
  v_name  TEXT;
BEGIN
  IF NEW.product_id IS NOT NULL THEN
    SELECT p.retail_supplier_id, NULLIF(btrim(p.wholesale_supplier), '') INTO v_rs, v_pname
      FROM products p WHERE p.id = NEW.product_id;
  END IF;

  -- ① 상품의 거래처(호수)로
  IF v_rs IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.product_id IS DISTINCT FROM OLD.product_id) THEN
    SELECT id INTO v_cp FROM counterparties
     WHERE tenant_id = NEW.tenant_id AND retail_supplier_id = v_rs
     ORDER BY is_active DESC, created_at LIMIT 1;
    IF v_cp IS NULL THEN
      -- 이 호수의 회계 거래처가 아직 없음 — 상품의 거래처 이름(없으면 매장 이름)으로 만들면서 호수 연결
      v_name := COALESCE(v_pname,
        (SELECT NULLIF(btrim(ss.store_name), '') FROM retail_suppliers rs
           JOIN slot_stores ss ON ss.id = rs.selected_store_id WHERE rs.id = v_rs),
        NULLIF(btrim(NEW.supplier_name), ''));
      v_cp := counterparty_for_name(NEW.tenant_id, v_name, v_rs);
    END IF;
    NEW.counterparty_id := v_cp;

  -- ② 화면에서 거래처를 ID 로 고름 (또는 줄 나누기처럼 ID 를 들고 들어옴)
  ELSIF NEW.counterparty_id IS NOT NULL
        AND (TG_OP = 'INSERT' OR NEW.counterparty_id IS DISTINCT FROM OLD.counterparty_id) THEN
    NULL; -- 그대로

  -- ③ 상품 없는 줄에 이름을 직접 적음
  ELSIF TG_OP = 'INSERT' OR NEW.supplier_name IS DISTINCT FROM OLD.supplier_name THEN
    NEW.counterparty_id := counterparty_for_name(NEW.tenant_id, NEW.supplier_name, v_rs);
  END IF;

  -- 표시용 이름은 붙은 거래처 이름으로
  IF NEW.counterparty_id IS NOT NULL THEN
    SELECT name INTO v_name FROM counterparties WHERE id = NEW.counterparty_id;
    IF v_name IS NOT NULL THEN NEW.supplier_name := v_name; END IF;
  END IF;
  RETURN NEW;
END $$;

-- 상품·거래처 ID 가 바뀔 때도 돌도록 (전에는 거래처 이름이 바뀔 때만)
-- 같은 시점 트리거는 이름순으로 돎. 269 트리거(SKU → 상품, trg_po_items_sync_…)가 먼저 돌아 상품이
-- 맞춰진 뒤에 거래처를 정해야 하므로 이름을 trg_po_items_zset_… 로 바꿔 맨 뒤에 돌게 함.
DROP TRIGGER IF EXISTS trg_po_items_set_counterparty ON purchase_order_items;
DROP TRIGGER IF EXISTS trg_po_items_zset_counterparty ON purchase_order_items;
CREATE TRIGGER trg_po_items_zset_counterparty
  BEFORE INSERT OR UPDATE OF supplier_name, product_id, variant_id, counterparty_id ON purchase_order_items
  FOR EACH ROW EXECUTE FUNCTION po_items_set_counterparty();

COMMIT;

-- 확인: 상품 거래처(호수)와 주문 줄 거래처가 어긋난 줄 (0 이어야 함)
SELECT count(*) AS mismatched
  FROM purchase_order_items i
  JOIN products p ON p.id = i.product_id
  JOIN counterparties c ON c.id = i.counterparty_id
 WHERE p.retail_supplier_id IS NOT NULL AND c.retail_supplier_id IS DISTINCT FROM p.retail_supplier_id;
