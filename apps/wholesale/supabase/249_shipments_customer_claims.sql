-- ============================================================
-- 249: 출고 기록 + 고객 반품·교환 — 출고·반품 화면 (/shipping)
--
-- 작성: 2026-11-30  (247 다음에 적용. 248 대량이체와는 무관)
-- 배경: 출고 = 판매(나중에 매출원가 전표), 협찬 출고(유튜버) 구분, 출고 날짜 이력이 필요.
--   고객 반품·교환은 주문일을 찾아가지 않고 "출고된 상품"을 검색해서 접수 → 수거중 → 수거완료.
--   한 주문 줄에 반품·교환 1건만 되던 구조(237 claim_*)를 별도 표로 옮김.
-- 보유 = 입고수량 + 고객 반품·교환 수거완료(returned_quantity) − 출고(shipped_quantity)
--   shipped_quantity / returned_quantity 는 아래 함수들만 바꿈(기록 표와 항상 같이).
-- 237 의 claim_* 칸은 지우지 않고 남김(옛 기록 보존). 화면은 더 이상 안 씀.
-- ============================================================

BEGIN;

-- 247 이 먼저지만, 혹시 순서가 바뀌어도 동작하도록 같은 정의
CREATE OR REPLACE FUNCTION current_tenant_id() RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(auth.jwt() -> 'app_metadata' ->> 'tenant_id', '')::uuid
$$;

ALTER TABLE purchase_order_items
  ADD COLUMN IF NOT EXISTS returned_quantity INT NOT NULL DEFAULT 0;
COMMENT ON COLUMN purchase_order_items.returned_quantity IS '고객 반품·교환 수거완료 누적 (보유에 더해짐) — po_claim_* 함수만 바꿈';

-- ── 출고 기록 (한 번 내보낼 때마다 한 줄) ──
CREATE TABLE IF NOT EXISTS po_shipments (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  item_id      UUID NOT NULL REFERENCES purchase_order_items(id) ON DELETE CASCADE,
  quantity     INT NOT NULL CHECK (quantity > 0),
  kind         TEXT NOT NULL DEFAULT 'sale' CHECK (kind IN ('sale', 'sponsor')),  -- 판매 / 협찬(마케팅)
  recipient    TEXT,          -- 협찬 받는 사람 (유튜버명)
  memo         TEXT,
  shipped_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  cancelled_at TIMESTAMPTZ,   -- 출고 취소 (기록은 남김)
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_po_shipments_tenant ON po_shipments(tenant_id, shipped_at DESC);
CREATE INDEX IF NOT EXISTS idx_po_shipments_item ON po_shipments(item_id);

-- ── 고객 반품·교환 (접수 → 수거중 → 수거완료) ──
CREATE TABLE IF NOT EXISTS po_customer_claims (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  item_id      UUID NOT NULL REFERENCES purchase_order_items(id) ON DELETE CASCADE,
  claim_type   TEXT NOT NULL CHECK (claim_type IN ('return', 'exchange')),
  quantity     INT NOT NULL CHECK (quantity > 0),
  status       TEXT NOT NULL DEFAULT 'collecting' CHECK (status IN ('collecting', 'collected', 'cancelled')),
  memo         TEXT,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  collected_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_po_claims_tenant ON po_customer_claims(tenant_id, status, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_po_claims_item ON po_customer_claims(item_id);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['po_shipments', 'po_customer_claims'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_only ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_only ON %I FOR ALL TO authenticated USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
  END LOOP;
END $$;

-- ── 옛 데이터 옮기기 (한 번만: 표가 비어 있을 때) ──
-- 지금까지 출고 수량 → 출고 기록 한 줄씩(판매, 마지막 출고 시각)
INSERT INTO po_shipments (tenant_id, item_id, quantity, kind, shipped_at, memo)
SELECT i.tenant_id, i.id, i.shipped_quantity, 'sale', COALESCE(i.shipped_at, i.updated_at, i.created_at), '이전 기록'
  FROM purchase_order_items i
 WHERE i.shipped_quantity > 0
   AND NOT EXISTS (SELECT 1 FROM po_shipments);

-- 237 반품·교환 표시 → 고객 반품·교환 기록, 수거완료분은 returned_quantity 로
INSERT INTO po_customer_claims (tenant_id, item_id, claim_type, quantity, status, requested_at, collected_at, memo)
SELECT i.tenant_id, i.id, i.claim_type, GREATEST(COALESCE(i.claim_quantity, 1), 1),
       CASE WHEN i.claim_collected_at IS NOT NULL THEN 'collected' ELSE 'collecting' END,
       i.updated_at, i.claim_collected_at, '이전 기록'
  FROM purchase_order_items i
 WHERE i.claim_type IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM po_customer_claims);

UPDATE purchase_order_items i
   SET returned_quantity = c.qty
  FROM (SELECT item_id, SUM(quantity)::INT AS qty FROM po_customer_claims WHERE status = 'collected' GROUP BY item_id) c
 WHERE i.id = c.item_id AND i.returned_quantity = 0;

-- ── 보유 (한 곳에서 같은 식, 화면 stockOf 와 동일) ──
-- 샘플요청 줄은 빌린 물건이라 보유가 아님 (반납은 샘플 탭). 샘결(구매 전환)은 나중 단계.
CREATE OR REPLACE FUNCTION po_stock(i purchase_order_items) RETURNS INT
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN i.is_sample_request THEN 0
              ELSE GREATEST(0, COALESCE(i.received_quantity, 0) + i.returned_quantity - i.shipped_quantity) END
$$;

-- ── 출고: 여러 주문 줄(같은 상품·옵션)에서 오래된 줄부터 나눠 내보냄 ──
CREATE OR REPLACE FUNCTION po_ship(
  p_item_ids UUID[], p_quantity INT, p_kind TEXT DEFAULT 'sale', p_recipient TEXT DEFAULT NULL, p_memo TEXT DEFAULT NULL
) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  v_left   INT := p_quantity;
  v_take   INT;
  r        purchase_order_items%ROWTYPE;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  IF p_quantity IS NULL OR p_quantity <= 0 THEN RAISE EXCEPTION '출고 수량을 적어 주세요'; END IF;
  IF p_kind NOT IN ('sale', 'sponsor') THEN RAISE EXCEPTION '출고 구분이 잘못됐습니다'; END IF;
  IF p_kind = 'sponsor' AND NULLIF(trim(p_recipient), '') IS NULL THEN RAISE EXCEPTION '협찬은 받는 사람(유튜버명)을 적어 주세요'; END IF;

  FOR r IN SELECT * FROM purchase_order_items
            WHERE id = ANY(p_item_ids) AND tenant_id = v_tenant
            ORDER BY created_at, sort_order FOR UPDATE LOOP
    EXIT WHEN v_left = 0;
    v_take := LEAST(v_left, po_stock(r));
    CONTINUE WHEN v_take <= 0;
    INSERT INTO po_shipments (tenant_id, item_id, quantity, kind, recipient, memo)
    VALUES (v_tenant, r.id, v_take, p_kind, NULLIF(trim(p_recipient), ''), NULLIF(trim(p_memo), ''));
    UPDATE purchase_order_items SET shipped_quantity = shipped_quantity + v_take, shipped_at = now(), updated_at = now()
     WHERE id = r.id;
    v_left := v_left - v_take;
  END LOOP;

  IF v_left > 0 THEN
    RAISE EXCEPTION '보유가 모자랍니다 (% 장 부족)', v_left;
  END IF;
  RETURN p_quantity;
END $$;

-- ── 출고 취소: 기록 한 줄 / 또는 그 주문 줄의 출고 전부 ──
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
    v_total := v_total + s.quantity;
  END LOOP;
  IF v_total = 0 THEN RAISE EXCEPTION '취소할 출고가 없습니다'; END IF;
  RETURN v_total;
END $$;

-- ── 고객 반품·교환 접수: 출고된 줄 중 최근 것부터 (이미 접수된 수량 제외) ──
CREATE OR REPLACE FUNCTION po_claim_create(
  p_item_ids UUID[], p_type TEXT, p_quantity INT, p_memo TEXT DEFAULT NULL
) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  v_left   INT := p_quantity;
  v_take   INT;
  v_open   INT;
  r        purchase_order_items%ROWTYPE;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  IF p_type NOT IN ('return', 'exchange') THEN RAISE EXCEPTION '반품/교환 구분이 잘못됐습니다'; END IF;
  IF p_quantity IS NULL OR p_quantity <= 0 THEN RAISE EXCEPTION '수량을 적어 주세요'; END IF;

  FOR r IN SELECT * FROM purchase_order_items
            WHERE id = ANY(p_item_ids) AND tenant_id = v_tenant
            ORDER BY shipped_at DESC NULLS LAST, created_at DESC FOR UPDATE LOOP
    EXIT WHEN v_left = 0;
    SELECT COALESCE(SUM(quantity), 0) INTO v_open FROM po_customer_claims
     WHERE item_id = r.id AND status <> 'cancelled';
    v_take := LEAST(v_left, r.shipped_quantity - v_open);
    CONTINUE WHEN v_take <= 0;
    INSERT INTO po_customer_claims (tenant_id, item_id, claim_type, quantity, memo)
    VALUES (v_tenant, r.id, p_type, v_take, NULLIF(trim(p_memo), ''));
    v_left := v_left - v_take;
  END LOOP;

  IF v_left > 0 THEN
    RAISE EXCEPTION '출고된 수량보다 많습니다 (% 장 초과)', v_left;
  END IF;
  RETURN p_quantity;
END $$;

-- ── 수거완료 / 수거완료 취소 / 접수 취소 ──
-- p_action: 'collect' = 수거완료(보유 +), 'uncollect' = 수거중으로 되돌림(보유 −), 'cancel' = 접수 취소
CREATE OR REPLACE FUNCTION po_claim_update(p_claim_id UUID, p_action TEXT) RETURNS TEXT
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  c        po_customer_claims%ROWTYPE;
  r        purchase_order_items%ROWTYPE;
BEGIN
  SELECT * INTO c FROM po_customer_claims WHERE id = p_claim_id AND tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '반품·교환 기록을 찾을 수 없습니다'; END IF;
  SELECT * INTO r FROM purchase_order_items WHERE id = c.item_id FOR UPDATE;

  IF p_action = 'collect' THEN
    IF c.status <> 'collecting' THEN RAISE EXCEPTION '수거중인 건만 수거완료할 수 있습니다'; END IF;
    UPDATE po_customer_claims SET status = 'collected', collected_at = now() WHERE id = c.id;
    UPDATE purchase_order_items SET returned_quantity = returned_quantity + c.quantity, updated_at = now() WHERE id = r.id;
  ELSIF p_action = 'uncollect' THEN
    IF c.status <> 'collected' THEN RAISE EXCEPTION '수거완료된 건만 되돌릴 수 있습니다'; END IF;
    IF po_stock(r) < c.quantity THEN RAISE EXCEPTION '돌아온 물건이 이미 다시 출고돼 되돌릴 수 없습니다'; END IF;
    UPDATE po_customer_claims SET status = 'collecting', collected_at = NULL WHERE id = c.id;
    UPDATE purchase_order_items SET returned_quantity = returned_quantity - c.quantity, updated_at = now() WHERE id = r.id;
  ELSIF p_action = 'cancel' THEN
    IF c.status <> 'collecting' THEN RAISE EXCEPTION '수거중인 건만 접수 취소할 수 있습니다 (수거완료는 먼저 되돌리세요)'; END IF;
    UPDATE po_customer_claims SET status = 'cancelled', cancelled_at = now() WHERE id = c.id;
  ELSE
    RAISE EXCEPTION '알 수 없는 동작: %', p_action;
  END IF;
  RETURN p_action;
END $$;

GRANT EXECUTE ON FUNCTION po_stock(purchase_order_items) TO authenticated;
GRANT EXECUTE ON FUNCTION po_ship(UUID[], INT, TEXT, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION po_ship_cancel(UUID, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION po_claim_create(UUID[], TEXT, INT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION po_claim_update(UUID, TEXT) TO authenticated;

COMMIT;

-- 확인: 옮긴 건수와 보유 합계가 예전 식과 같은지
SELECT (SELECT count(*) FROM po_shipments) AS shipments,
       (SELECT count(*) FROM po_customer_claims) AS claims,
       (SELECT SUM(GREATEST(0, COALESCE(received_quantity, 0) + returned_quantity - shipped_quantity)) FROM purchase_order_items) AS stock_new,
       (SELECT SUM(GREATEST(0, COALESCE(received_quantity, 0)
               + CASE WHEN claim_type IS NOT NULL AND claim_collected_at IS NOT NULL THEN COALESCE(claim_quantity, 0) ELSE 0 END
               - shipped_quantity)) FROM purchase_order_items) AS stock_old;
