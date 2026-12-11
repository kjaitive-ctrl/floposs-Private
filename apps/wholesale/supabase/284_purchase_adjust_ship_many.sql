-- ============================================================
-- 284: 상품매입 에누리·추가 + 여러 줄 한 번에 출고 (2026-12-11)
--
-- 배경 (12-11 사장):
--   1) 12/9 아우라 3장을 19,700 인데 20,000 으로 결제 → 990원 더 보냄. 업체가 나중에 말해 주면 그날 이체에서
--      빼거나 더해야 하는데, 상품매입 칸은 입고 건 계산이라 방법이 없었음.
--   2) 출고 칸이 "그날 합계"라 1장 나가고 또 1장 나가면 2로 고쳐 적어야 했음 → 적고 [출고], 여러 줄 [모두 출고].
--
-- A. 에누리·추가 (po_purchase_adjustments)
--   - 칸 금액 = 입고 건·선결제 금액(전과 같음) + 조정 합계. 조정 금액은 부가세 포함, 실제 보내는 돈 기준 (−에누리 / +추가)
--   - 입고 단가·원가는 안 바뀜. 확정된 날은 넣기·취소 안 됨. 합계가 0 아래로는 안 됨.
--   - po_purchase_goods_amount = 조정 전 금액 (280 의 계산 함수를 이름만 바꿈)
-- B. 출고
--   - po_ship_many        : 여러 줄을 한 번에 판매 출고. 한 줄이라도 안 되면 전부 취소, 어느 줄인지 알려 줌
--   - po_ship_cancel_many : 같이 나간 기록(여러 주문 줄로 나뉜 것) 한 번에 취소
--   - po_ship_cancel      : 고객 반품·교환 접수된 수량보다 적게 줄이는 취소는 막음 (283 과 같은 규칙)
-- 기존 기록은 바꾸지 않음. 두 번 실행해도 됨.
-- ============================================================

BEGIN;

-- ── A-1. 표 ──
CREATE TABLE IF NOT EXISTS po_purchase_adjustments (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  counterparty_id UUID NOT NULL REFERENCES counterparties(id),
  pay_on          DATE NOT NULL,
  amount          BIGINT NOT NULL CHECK (amount <> 0),
  memo            TEXT NOT NULL,
  cancelled_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE po_purchase_adjustments IS '상품매입 칸 에누리(−)·추가(+) (284). 부가세 포함 금액, pay_on 칸에 더해짐';
CREATE INDEX IF NOT EXISTS idx_po_purchase_adj_cell ON po_purchase_adjustments(tenant_id, counterparty_id, pay_on);

ALTER TABLE po_purchase_adjustments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON po_purchase_adjustments;
CREATE POLICY tenant_only ON po_purchase_adjustments FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

-- ── A-2. 칸 금액 = 전 계산 + 조정 ──
DO $$
BEGIN
  IF to_regprocedure('po_purchase_goods_amount(uuid, date)') IS NULL THEN
    ALTER FUNCTION po_purchase_cell_amount(UUID, DATE) RENAME TO po_purchase_goods_amount;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION po_purchase_adjust_sum(p_cp UUID, p_pay_on DATE) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(SUM(amount), 0)::BIGINT FROM po_purchase_adjustments
   WHERE counterparty_id = p_cp AND pay_on = p_pay_on AND cancelled_at IS NULL
$$;

CREATE OR REPLACE FUNCTION po_purchase_cell_amount(p_cp UUID, p_pay_on DATE) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
  SELECT GREATEST(po_purchase_goods_amount(p_cp, p_pay_on) + po_purchase_adjust_sum(p_cp, p_pay_on), 0)::BIGINT
$$;

-- ── A-3. 화면 RPC ──
CREATE OR REPLACE FUNCTION po_purchase_adjust(p_cp UUID, p_pay_on DATE, p_amount BIGINT, p_memo TEXT) RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  v_line   UUID;
  v_now    BIGINT;
  v_id     UUID;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  IF p_pay_on IS NULL THEN RAISE EXCEPTION '날짜가 없습니다'; END IF;
  IF COALESCE(p_amount, 0) = 0 THEN RAISE EXCEPTION '금액을 적어 주세요'; END IF;
  IF NULLIF(btrim(p_memo), '') IS NULL THEN RAISE EXCEPTION '사유를 적어 주세요'; END IF;
  IF p_pay_on < po_purchase_sync_from(v_tenant) THEN RAISE EXCEPTION '입고 자동 기입 시작일 전 날짜입니다'; END IF;
  -- 같은 거래처 조정이 겹치지 않게 잠금
  PERFORM 1 FROM counterparties WHERE id = p_cp AND tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '거래처를 찾을 수 없습니다'; END IF;
  SELECT id INTO v_line FROM cash_line_items
   WHERE tenant_id = v_tenant AND counterparty_id = p_cp AND kind = 'purchase' AND is_active;
  IF v_line IS NOT NULL AND cash_day_is_closed(v_line, p_pay_on) THEN
    RAISE EXCEPTION '확정된 날짜(%)에는 넣을 수 없습니다 — [확정]을 풀고 넣으세요', p_pay_on;
  END IF;
  v_now := po_purchase_goods_amount(p_cp, p_pay_on) + po_purchase_adjust_sum(p_cp, p_pay_on);
  IF p_amount < 0 AND v_now + p_amount < 0 THEN
    RAISE EXCEPTION '에누리가 이 날 금액(%원)보다 큽니다', v_now;
  END IF;

  INSERT INTO po_purchase_adjustments (tenant_id, counterparty_id, pay_on, amount, memo)
  VALUES (v_tenant, p_cp, p_pay_on, p_amount, btrim(p_memo)) RETURNING id INTO v_id;
  PERFORM po_purchase_write_cell(v_tenant, p_cp, p_pay_on);
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION po_purchase_adjust_cancel(p_id UUID) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  v_line   UUID;
  a        po_purchase_adjustments%ROWTYPE;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  SELECT * INTO a FROM po_purchase_adjustments WHERE id = p_id AND tenant_id = v_tenant AND cancelled_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '취소할 에누리·추가 기록이 없습니다'; END IF;
  SELECT id INTO v_line FROM cash_line_items
   WHERE tenant_id = v_tenant AND counterparty_id = a.counterparty_id AND kind = 'purchase' AND is_active;
  IF v_line IS NOT NULL AND cash_day_is_closed(v_line, a.pay_on) THEN
    RAISE EXCEPTION '확정된 날짜(%)는 고칠 수 없습니다 — [확정]을 풀고 취소하세요', a.pay_on;
  END IF;
  IF a.amount > 0 AND po_purchase_goods_amount(a.counterparty_id, a.pay_on)
       + po_purchase_adjust_sum(a.counterparty_id, a.pay_on) - a.amount < 0 THEN
    RAISE EXCEPTION '이 추가를 빼면 에누리가 이 날 금액보다 커집니다 — 에누리부터 취소하세요';
  END IF;
  UPDATE po_purchase_adjustments SET cancelled_at = now() WHERE id = a.id;
  PERFORM po_purchase_write_cell(v_tenant, a.counterparty_id, a.pay_on);
END $$;

-- ── B-1. 여러 줄 한 번에 판매 출고 ──
-- p_rows = [{"item_ids": ["..."], "quantity": 1, "label": "상품 옵션"}, ...]
CREATE OR REPLACE FUNCTION po_ship_many(p_rows JSONB, p_date DATE) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
  r       RECORD;
  v_ids   UUID[];
  v_total INT := 0;
BEGIN
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows) = 0 THEN
    RAISE EXCEPTION '출고할 줄이 없습니다';
  END IF;
  FOR r IN SELECT value AS v FROM jsonb_array_elements(p_rows) LOOP
    SELECT array_agg(x::uuid) INTO v_ids FROM jsonb_array_elements_text(r.v->'item_ids') x;
    BEGIN
      v_total := v_total + po_ship_on(v_ids, (r.v->>'quantity')::int, 'sale', NULL, NULL, p_date);
    EXCEPTION WHEN raise_exception THEN
      -- 다시 던져서 앞줄 출고까지 전부 취소
      RAISE EXCEPTION '% — %', COALESCE(r.v->>'label', '출고'), SQLERRM;
    END;
  END LOOP;
  RETURN v_total;
END $$;

-- ── B-2. 출고 취소 ──
CREATE OR REPLACE FUNCTION po_ship_cancel(p_shipment_id UUID DEFAULT NULL, p_item_id UUID DEFAULT NULL) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  s        po_shipments%ROWTYPE;
  v_total  INT := 0;
BEGIN
  IF p_shipment_id IS NULL AND p_item_id IS NULL THEN RAISE EXCEPTION '취소할 출고가 없습니다'; END IF;
  FOR s IN SELECT * FROM po_shipments
            WHERE tenant_id = v_tenant AND cancelled_at IS NULL
              AND (id = p_shipment_id OR (p_shipment_id IS NULL AND item_id = p_item_id))
            FOR UPDATE LOOP
    UPDATE po_shipments SET cancelled_at = now() WHERE id = s.id;
    UPDATE purchase_order_items SET shipped_quantity = GREATEST(0, shipped_quantity - s.quantity), updated_at = now()
     WHERE id = s.item_id;
    IF EXISTS (
      SELECT 1 FROM purchase_order_items i
       WHERE i.id = s.item_id
         AND i.shipped_quantity < (SELECT COALESCE(SUM(c.quantity), 0) FROM po_customer_claims c
                                    WHERE c.item_id = i.id AND c.status <> 'cancelled')) THEN
      RAISE EXCEPTION '고객 반품·교환이 접수된 출고라 취소할 수 없습니다 — 접수부터 취소하세요';
    END IF;
    v_total := v_total + s.quantity;
  END LOOP;
  IF v_total = 0 THEN RAISE EXCEPTION '취소할 출고가 없습니다'; END IF;
  RETURN v_total;
END $$;

CREATE OR REPLACE FUNCTION po_ship_cancel_many(p_shipment_ids UUID[]) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
  v_id    UUID;
  v_total INT := 0;
BEGIN
  IF COALESCE(array_length(p_shipment_ids, 1), 0) = 0 THEN RAISE EXCEPTION '취소할 출고가 없습니다'; END IF;
  FOREACH v_id IN ARRAY p_shipment_ids LOOP
    v_total := v_total + po_ship_cancel(p_shipment_id => v_id);
  END LOOP;
  RETURN v_total;
END $$;

GRANT EXECUTE ON FUNCTION po_purchase_goods_amount(UUID, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION po_purchase_adjust_sum(UUID, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION po_purchase_cell_amount(UUID, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION po_purchase_adjust(UUID, DATE, BIGINT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION po_purchase_adjust_cancel(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION po_ship_many(JSONB, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION po_ship_cancel_many(UUID[]) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;

-- 확인: 7 이 나오면 됨
SELECT count(*) AS functions_ok FROM pg_proc
 WHERE proname IN ('po_purchase_goods_amount', 'po_purchase_adjust_sum', 'po_purchase_cell_amount',
                   'po_purchase_adjust', 'po_purchase_adjust_cancel', 'po_ship_many', 'po_ship_cancel_many');
