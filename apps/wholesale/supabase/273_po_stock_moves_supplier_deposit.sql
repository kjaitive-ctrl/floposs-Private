-- ============================================================
-- 273: 거래처 반품 · 재고 조정 · 거래처 예치금 — SKU 정합 C단계
--
-- 작성: 2026-12-07
-- 사장 결정 (12-07):
--   - 거래처 반품: [보냄] 재고 바로 − (처리 대기) → 거래처가 처리해 주면 [처리완료] = 그 금액이 그 거래처
--     "예치금"(맡겨둔 돈)이 됨. 거래처가 거절하면 [반려] = 물건이 보유로 돌아옴.
--     처리완료 금액은 거래처 영수증을 보고 직접 확정 — 보낼 때 예상액(단가×수량×1.1, 10원 버림 거래처는 버림)만 계산해 둠.
--   - 예치금은 이체에서 자동으로 빼지 않음 (거래처 영수증 보고 처리). 이체·전표 연결은 회계 작업과 맞춰 다음에.
--   - 재고 조정: 줄이기만 (분실·불량폐기·실사 부족, 사유 필수). 기초재고(늘리기)는 나중.
-- 보유 = 입고 + 고객반품 수거 − 판매·협찬 출고 − 거래처반품(보냄·처리완료) − 조정
--   → removed_quantity 칸에 모아 둠 (po_stock_move_* 함수만 바꿈). 판매량(268)·고객반품 접수 대상은 그대로(출고만).
-- 기록은 지우지 않고 상태만 바꿈 (cancelled / rejected).
-- ============================================================

BEGIN;

-- ── 1. 재고에서 빠지는 기록 (출고 말고) ──
CREATE TABLE IF NOT EXISTS po_stock_moves (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  item_id         UUID NOT NULL REFERENCES purchase_order_items(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('supplier_return', 'adjust')),
  quantity        INT NOT NULL CHECK (quantity > 0),
  -- 거래처반품: sent(보냄·처리 대기) → done(처리완료) / rejected(반려) / cancelled(잘못 적음)
  -- 조정: active / cancelled
  status          TEXT NOT NULL CHECK (status IN ('sent', 'done', 'rejected', 'active', 'cancelled')),
  expected_amount BIGINT,          -- 거래처반품 예상액 (보낼 때 계산)
  amount          BIGINT,          -- 거래처가 처리해 준 금액 (영수증 보고 확정)
  reason          TEXT,            -- 조정 사유 (분실·불량폐기·실사 등)
  memo            TEXT,
  moved_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  done_at         TIMESTAMPTZ,
  closed_at       TIMESTAMPTZ,     -- 반려·취소 시각
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((kind = 'supplier_return' AND status IN ('sent', 'done', 'rejected', 'cancelled'))
      OR (kind = 'adjust' AND status IN ('active', 'cancelled')))
);
CREATE INDEX IF NOT EXISTS idx_po_stock_moves_tenant ON po_stock_moves(tenant_id, kind, status, moved_at DESC);
CREATE INDEX IF NOT EXISTS idx_po_stock_moves_item ON po_stock_moves(item_id);

ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS removed_quantity INT NOT NULL DEFAULT 0;
COMMENT ON COLUMN purchase_order_items.removed_quantity IS '거래처반품(보냄·처리완료)+재고조정 누적 — 보유에서 빠짐. po_stock_move_* 함수만 바꿈';

-- ── 2. 거래처 예치금 (맡겨둔 돈) ──
CREATE TABLE IF NOT EXISTS counterparty_deposits (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  counterparty_id UUID NOT NULL REFERENCES counterparties(id),
  amount          BIGINT NOT NULL CHECK (amount <> 0),   -- + 맡김(반품 처리완료) / − 씀(이체에서 차감, 다음 단계)
  source          TEXT NOT NULL CHECK (source IN ('supplier_return', 'use', 'manual')),
  move_id         UUID REFERENCES po_stock_moves(id),
  entry_date      DATE NOT NULL DEFAULT (now() AT TIME ZONE 'Asia/Seoul')::date,
  memo            TEXT,
  cancelled_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cp_deposits_cp ON counterparty_deposits(tenant_id, counterparty_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cp_deposits_move ON counterparty_deposits(move_id)
  WHERE move_id IS NOT NULL AND cancelled_at IS NULL;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['po_stock_moves', 'counterparty_deposits'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_only ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_only ON %I FOR ALL TO authenticated USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
  END LOOP;
END $$;

-- 거래처별 예치금 잔액 (보는 사람 권한 = 내 매장만)
CREATE OR REPLACE VIEW counterparty_deposit_balance WITH (security_invoker = true) AS
SELECT tenant_id, counterparty_id, SUM(amount)::BIGINT AS balance, MAX(entry_date) AS last_date
  FROM counterparty_deposits WHERE cancelled_at IS NULL
 GROUP BY tenant_id, counterparty_id;
GRANT SELECT ON counterparty_deposit_balance TO authenticated;

-- ── 3. 보유 (한 곳에서 같은 식, 화면 stockOf 와 동일) ──
CREATE OR REPLACE FUNCTION po_stock(i purchase_order_items) RETURNS INT
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN i.is_sample_request THEN 0
              ELSE GREATEST(0, COALESCE(i.received_quantity, 0) + i.returned_quantity - i.shipped_quantity - i.removed_quantity) END
$$;

-- SKU 별 보유 — SKU 없는 옛 줄은 variant_id NULL 로 상품·옵션 글자 단위 (화면이 "SKU 미연결"로 표시)
CREATE OR REPLACE VIEW po_sku_stock WITH (security_invoker = true) AS
SELECT i.tenant_id, i.variant_id,
       CASE WHEN i.variant_id IS NULL THEN i.product_id END AS product_id,
       CASE WHEN i.variant_id IS NULL THEN NULLIF(btrim(i.variant_label), '') END AS variant_label,
       SUM(COALESCE(i.received_quantity, 0))::INT AS received,
       SUM(i.returned_quantity)::INT              AS returned,
       SUM(i.shipped_quantity)::INT               AS shipped,
       SUM(i.removed_quantity)::INT               AS removed,
       SUM(po_stock(i))::INT                      AS stock
  FROM purchase_order_items i
 WHERE NOT COALESCE(i.is_sample_request, false)
 GROUP BY i.tenant_id, i.variant_id,
          CASE WHEN i.variant_id IS NULL THEN i.product_id END,
          CASE WHEN i.variant_id IS NULL THEN NULLIF(btrim(i.variant_label), '') END;
GRANT SELECT ON po_sku_stock TO authenticated;

-- 거래처 반품 예상액 (상품매입 계산과 같은 규칙: 부가세 포함, 10원 버림 거래처는 버림)
CREATE OR REPLACE FUNCTION po_return_expected(p_item purchase_order_items, p_qty INT) RETURNS BIGINT
LANGUAGE plpgsql STABLE AS $$
DECLARE v_amt BIGINT; v_down BOOLEAN;
BEGIN
  v_amt := ROUND(p_qty * COALESCE(p_item.unit_price, 0) * 1.1)::BIGINT;
  SELECT round_down_10 INTO v_down FROM counterparties WHERE id = p_item.counterparty_id;
  IF COALESCE(v_down, false) THEN v_amt := (FLOOR(v_amt / 10.0) * 10)::BIGINT; END IF;
  RETURN v_amt;
END $$;

-- ── 4. 빼기 — 거래처반품 보냄 / 조정. 여러 주문 줄(같은 SKU)에서 오래된 줄부터 ──
CREATE OR REPLACE FUNCTION po_stock_move(
  p_item_ids UUID[], p_quantity INT, p_kind TEXT, p_reason TEXT DEFAULT NULL, p_memo TEXT DEFAULT NULL
) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  v_left   INT := p_quantity;
  v_take   INT;
  r        purchase_order_items%ROWTYPE;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  IF p_quantity IS NULL OR p_quantity <= 0 THEN RAISE EXCEPTION '수량을 적어 주세요'; END IF;
  IF p_kind NOT IN ('supplier_return', 'adjust') THEN RAISE EXCEPTION '구분이 잘못됐습니다'; END IF;
  IF p_kind = 'adjust' AND NULLIF(btrim(p_reason), '') IS NULL THEN RAISE EXCEPTION '조정 사유를 적어 주세요 (분실·불량폐기·실사 등)'; END IF;

  FOR r IN SELECT * FROM purchase_order_items
            WHERE id = ANY(p_item_ids) AND tenant_id = v_tenant
            ORDER BY created_at, sort_order FOR UPDATE LOOP
    EXIT WHEN v_left = 0;
    v_take := LEAST(v_left, po_stock(r));
    CONTINUE WHEN v_take <= 0;
    INSERT INTO po_stock_moves (tenant_id, item_id, kind, quantity, status, expected_amount, reason, memo)
    VALUES (v_tenant, r.id, p_kind, v_take,
            CASE WHEN p_kind = 'supplier_return' THEN 'sent' ELSE 'active' END,
            CASE WHEN p_kind = 'supplier_return' THEN po_return_expected(r, v_take) END,
            NULLIF(btrim(p_reason), ''), NULLIF(btrim(p_memo), ''));
    UPDATE purchase_order_items SET removed_quantity = removed_quantity + v_take, updated_at = now() WHERE id = r.id;
    v_left := v_left - v_take;
  END LOOP;

  IF v_left > 0 THEN RAISE EXCEPTION '보유가 모자랍니다 (% 장 부족)', v_left; END IF;
  RETURN p_quantity;
END $$;

-- ── 5. 상태 바꾸기 ──
--   done     : 거래처반품 처리완료 — 금액 확정, 예치금 +
--   undone   : 처리완료 되돌림 — 예치금 기록 취소, 다시 처리 대기
--   rejected : 거래처반품 반려 — 물건이 보유로 돌아옴
--   cancel   : 잘못 적은 것 취소 (거래처반품 처리 대기 / 조정) — 보유로 돌아옴
CREATE OR REPLACE FUNCTION po_stock_move_update(p_move_id UUID, p_action TEXT, p_amount BIGINT DEFAULT NULL, p_memo TEXT DEFAULT NULL)
RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  m        po_stock_moves%ROWTYPE;
  v_cp     UUID;
BEGIN
  SELECT * INTO m FROM po_stock_moves WHERE id = p_move_id AND tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '기록을 찾을 수 없습니다'; END IF;

  IF p_action = 'done' THEN
    IF m.kind <> 'supplier_return' OR m.status <> 'sent' THEN RAISE EXCEPTION '처리 대기 중인 거래처 반품만 처리완료할 수 있습니다'; END IF;
    IF p_amount IS NULL OR p_amount <= 0 THEN RAISE EXCEPTION '거래처가 처리해 준 금액을 적어 주세요'; END IF;
    SELECT counterparty_id INTO v_cp FROM purchase_order_items WHERE id = m.item_id;
    IF v_cp IS NULL THEN RAISE EXCEPTION '이 주문 줄에 거래처가 없습니다 — 거래처를 먼저 정해 주세요'; END IF;
    UPDATE po_stock_moves SET status = 'done', amount = p_amount, done_at = now(),
           memo = COALESCE(NULLIF(btrim(p_memo), ''), memo) WHERE id = m.id;
    INSERT INTO counterparty_deposits (tenant_id, counterparty_id, amount, source, move_id, memo)
    VALUES (v_tenant, v_cp, p_amount, 'supplier_return', m.id, '거래처 반품 처리');

  ELSIF p_action = 'undone' THEN
    IF m.status <> 'done' THEN RAISE EXCEPTION '처리완료된 반품만 되돌릴 수 있습니다'; END IF;
    UPDATE counterparty_deposits SET cancelled_at = now() WHERE move_id = m.id AND cancelled_at IS NULL;
    UPDATE po_stock_moves SET status = 'sent', amount = NULL, done_at = NULL WHERE id = m.id;

  ELSIF p_action IN ('rejected', 'cancel') THEN
    IF p_action = 'rejected' AND (m.kind <> 'supplier_return' OR m.status <> 'sent') THEN
      RAISE EXCEPTION '처리 대기 중인 거래처 반품만 반려할 수 있습니다';
    END IF;
    IF p_action = 'cancel' AND m.status NOT IN ('sent', 'active') THEN
      RAISE EXCEPTION '처리 대기 중이거나 적용 중인 기록만 취소할 수 있습니다 (처리완료는 먼저 되돌리세요)';
    END IF;
    UPDATE po_stock_moves SET status = CASE WHEN p_action = 'rejected' THEN 'rejected' ELSE 'cancelled' END,
           closed_at = now(), memo = COALESCE(NULLIF(btrim(p_memo), ''), memo) WHERE id = m.id;
    UPDATE purchase_order_items SET removed_quantity = GREATEST(0, removed_quantity - m.quantity), updated_at = now()
     WHERE id = m.item_id;
  ELSE
    RAISE EXCEPTION '알 수 없는 동작: %', p_action;
  END IF;
END $$;

GRANT EXECUTE ON FUNCTION po_stock_move(UUID[], INT, TEXT, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION po_stock_move_update(UUID, TEXT, BIGINT, TEXT) TO authenticated;

COMMIT;

-- 확인: 새 표 2개 비어 있음 / 보유 합계 (작업 전과 같아야 함)
SELECT (SELECT count(*) FROM po_stock_moves) AS moves,
       (SELECT count(*) FROM counterparty_deposits) AS deposits,
       (SELECT COALESCE(SUM(stock), 0) FROM po_sku_stock) AS stock_total;
