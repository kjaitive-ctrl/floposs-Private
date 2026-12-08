-- ============================================================
-- 280: 미송 선결제 (2026-12-08) — 주문·입고 재설계 2단계
--
-- 사장 결정 (12-08):
--   - 미송 = 거래처 주문이 밀려 물건보다 돈을 먼저 보내고 기다림. 나중에 취소되기도 함.
--   - [미송] → 수량(기본 남은 수량)·단가(기본 주문 단가, 고칠 수 있음)·결제일(기본 오늘)
--     → 선결제 기록. 금액 = 수량 × 단가 × 1.1 (거래처 10원 버림) → 그 결제일 상품매입 칸에 더해짐 (= 대량이체 엑셀)
--   - 입고되면 선결제 수량만큼은 이미 낸 돈 → 상품매입 칸에 다시 안 잡힘. 넘친 수량만 평소처럼.
--   - 미송 취소: 결제 전(그날 확정 전) → 안 들어온 수량만 선결제에서 빠짐(칸 다시 씀)
--               결제 끝남(확정된 날) → 안 들어온 만큼 거래처 예치금 + (source misong_cancel). 예치금 자동 차감은 안 함.
--   - 대납(payment_method cash)·샘플요청 줄은 상품매입에서 빠짐 (278 과 같음)
-- 278 모델 위에 얹음: 칸 쓰기는 po_purchase_write_cell 만, 칸 금액은 po_purchase_cell_amount.
-- [[feedback_accounting_integrity]] [[feedback_money_recorded_in_db_not_frontend]]
-- ============================================================

BEGIN;

-- ── 1. 선결제 표 ──
CREATE TABLE IF NOT EXISTS po_prepayments (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  item_id            UUID NOT NULL REFERENCES purchase_order_items(id) ON DELETE CASCADE,
  quantity           INT NOT NULL CHECK (quantity > 0),
  unit_price         NUMERIC NOT NULL CHECK (unit_price >= 0),
  pay_on             DATE NOT NULL,
  cancelled_quantity INT NOT NULL DEFAULT 0 CHECK (cancelled_quantity >= 0),   -- 결제 전 취소 (칸 계산에서 빠짐)
  refunded_quantity  INT NOT NULL DEFAULT 0 CHECK (refunded_quantity >= 0),    -- 결제 후 취소 → 예치금 (칸은 그대로)
  memo               TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (cancelled_quantity + refunded_quantity <= quantity)
);
COMMENT ON TABLE po_prepayments IS '미송 선결제 (280). 금액 = (quantity − cancelled_quantity) × unit_price ×1.1 → pay_on 상품매입 칸';
CREATE INDEX IF NOT EXISTS idx_po_prepayments_item ON po_prepayments(item_id);
CREATE INDEX IF NOT EXISTS idx_po_prepayments_pay ON po_prepayments(tenant_id, pay_on);

ALTER TABLE po_prepayments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON po_prepayments;
CREATE POLICY tenant_only ON po_prepayments FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

-- 입고 기록이 어느 선결제로 덮였는지 (덮인 입고는 상품매입 칸에서 빠짐)
ALTER TABLE po_receipts ADD COLUMN IF NOT EXISTS prepayment_id UUID REFERENCES po_prepayments(id) ON DELETE SET NULL;
COMMENT ON COLUMN po_receipts.prepayment_id IS '미송 선결제로 이미 낸 입고 (280) — 상품매입 칸 계산에서 빠짐';

-- 예치금: 미송 취소
ALTER TABLE counterparty_deposits ADD COLUMN IF NOT EXISTS prepayment_id UUID REFERENCES po_prepayments(id) ON DELETE SET NULL;
ALTER TABLE counterparty_deposits DROP CONSTRAINT IF EXISTS counterparty_deposits_source_check;
ALTER TABLE counterparty_deposits ADD CONSTRAINT counterparty_deposits_source_check
  CHECK (source IN ('supplier_return', 'use', 'manual', 'receipt_cancel', 'misong_cancel'));

-- 선결제에서 입고로 덮인 수량 / 아직 안 들어온 수량
CREATE OR REPLACE FUNCTION po_prepay_covered(p_id UUID) RETURNS INT
LANGUAGE sql STABLE AS $$
  SELECT GREATEST(0, COALESCE(SUM(quantity), 0))::INT FROM po_receipts WHERE prepayment_id = p_id
$$;
CREATE OR REPLACE FUNCTION po_prepay_open(p po_prepayments) RETURNS INT
LANGUAGE sql STABLE AS $$
  SELECT GREATEST(0, p.quantity - p.cancelled_quantity - p.refunded_quantity - po_prepay_covered(p.id))
$$;

-- ── 2. 칸 금액: 입고 건(선결제로 덮인 건 제외) + 그날 결제일인 선결제 ──
CREATE OR REPLACE FUNCTION po_purchase_cell_amount(p_cp UUID, p_pay_on DATE) RETURNS BIGINT
LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_tenant UUID;
  v_from   DATE;
  v_total  BIGINT := 0;
  v_prepay NUMERIC;
  b        RECORD;
BEGIN
  SELECT tenant_id INTO v_tenant FROM counterparties WHERE id = p_cp;
  IF v_tenant IS NULL THEN RETURN 0; END IF;
  v_from := po_purchase_sync_from(v_tenant);

  FOR b IN
    WITH r AS (
      SELECT r.received_on, r.pay_on, r.quantity * r.unit_price AS raw
        FROM po_receipts r JOIN purchase_order_items i ON i.id = r.item_id
       WHERE i.counterparty_id = p_cp
         AND r.received_on >= v_from
         AND r.prepayment_id IS NULL
         AND COALESCE(i.payment_method, 'transfer') <> 'cash'
         AND NOT COALESCE(i.is_sample_request, false)
         AND NOT EXISTS (SELECT 1 FROM counterparty_deposits d WHERE d.receipt_id = r.id AND d.cancelled_at IS NULL)
         AND r.received_on IN (SELECT r2.received_on FROM po_receipts r2 JOIN purchase_order_items i2 ON i2.id = r2.item_id
                                WHERE i2.counterparty_id = p_cp AND r2.pay_on = p_pay_on AND r2.prepayment_id IS NULL)
    ), g AS (
      SELECT received_on, pay_on, SUM(raw) AS raw FROM r GROUP BY received_on, pay_on
    )
    SELECT received_on, pay_on, raw,
           MAX(pay_on) OVER (PARTITION BY received_on) AS last_pay,
           SUM(raw)    OVER (PARTITION BY received_on) AS bundle_raw
      FROM g
  LOOP
    CONTINUE WHEN b.pay_on <> p_pay_on;
    IF b.pay_on = b.last_pay THEN
      v_total := v_total + po_purchase_round(p_cp, b.bundle_raw)
        - COALESCE((SELECT SUM(po_purchase_round(p_cp, g2.raw))
                      FROM (SELECT r.pay_on, SUM(r.quantity * r.unit_price) AS raw
                              FROM po_receipts r JOIN purchase_order_items i ON i.id = r.item_id
                             WHERE i.counterparty_id = p_cp AND r.received_on = b.received_on AND r.pay_on <> b.pay_on
                               AND r.prepayment_id IS NULL
                               AND COALESCE(i.payment_method, 'transfer') <> 'cash'
                               AND NOT COALESCE(i.is_sample_request, false)
                               AND NOT EXISTS (SELECT 1 FROM counterparty_deposits d WHERE d.receipt_id = r.id AND d.cancelled_at IS NULL)
                             GROUP BY r.pay_on) g2), 0);
    ELSE
      v_total := v_total + po_purchase_round(p_cp, b.raw);
    END IF;
  END LOOP;

  -- 미송 선결제 (거래처 × 결제일 한 묶음, 결제 전 취소분 제외)
  SELECT SUM((p.quantity - p.cancelled_quantity) * p.unit_price) INTO v_prepay
    FROM po_prepayments p JOIN purchase_order_items i ON i.id = p.item_id
   WHERE i.counterparty_id = p_cp AND p.pay_on = p_pay_on AND p.pay_on >= v_from
     AND COALESCE(i.payment_method, 'transfer') <> 'cash'
     AND NOT COALESCE(i.is_sample_request, false);
  IF COALESCE(v_prepay, 0) > 0 THEN
    v_total := v_total + po_purchase_round(p_cp, v_prepay);
  END IF;

  RETURN GREATEST(v_total, 0);
END $$;

-- 주문 줄 하나가 걸린 칸 전부 (입고 건 + 선결제) — 거래처·결제방식이 바뀔 때
CREATE OR REPLACE FUNCTION po_purchase_resync_item(p_tenant UUID, p_item UUID, p_cp UUID) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE rec RECORD;
BEGIN
  IF p_cp IS NULL THEN RETURN; END IF;
  FOR rec IN SELECT DISTINCT received_on, pay_on FROM po_receipts WHERE item_id = p_item LOOP
    PERFORM po_purchase_resync(p_tenant, p_cp, rec.received_on);
    PERFORM po_purchase_write_cell(p_tenant, p_cp, rec.pay_on);
  END LOOP;
  FOR rec IN SELECT DISTINCT pay_on FROM po_prepayments WHERE item_id = p_item LOOP
    PERFORM po_purchase_write_cell(p_tenant, p_cp, rec.pay_on);
  END LOOP;
END $$;

-- ── 3. 입고 기록 트리거: 선결제 남은 수량만큼 덮인 입고로 ──
CREATE OR REPLACE FUNCTION po_items_log_receipt() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  v_delta INT := COALESCE(NEW.received_quantity, 0) - CASE WHEN TG_OP = 'INSERT' THEN 0 ELSE COALESCE(OLD.received_quantity, 0) END;
  v_today DATE := (now() AT TIME ZONE 'Asia/Seoul')::date;
  v_line  UUID;
  v_left  INT;
  v_take  INT;
  v_price NUMERIC;
  v_id    UUID;
  rec     RECORD;
  p       po_prepayments%ROWTYPE;
BEGIN
  IF v_delta > 0 THEN
    v_left := v_delta;
    -- 미송 선결제로 이미 낸 수량부터 (오래된 선결제부터)
    FOR p IN SELECT * FROM po_prepayments WHERE item_id = NEW.id ORDER BY created_at, id LOOP
      EXIT WHEN v_left = 0;
      v_take := LEAST(v_left, po_prepay_open(p));
      CONTINUE WHEN v_take <= 0;
      INSERT INTO po_receipts (tenant_id, item_id, quantity, received_on, unit_price, pay_on, prepayment_id)
      -- 결제일은 입고일 그대로 (278: 같은 줄·입고일 건은 같은 결제일). 덮인 입고라 칸 계산에는 안 들어감
      VALUES (NEW.tenant_id, NEW.id, v_take, v_today, p.unit_price, v_today, p.id);
      v_left := v_left - v_take;
    END LOOP;
    IF v_left > 0 THEN
      INSERT INTO po_receipts (tenant_id, item_id, quantity, received_on, unit_price, pay_on)
      VALUES (NEW.tenant_id, NEW.id, v_left, v_today, COALESCE(NEW.unit_price, 0), v_today);
    END IF;
  ELSIF v_delta < 0 THEN
    v_left := -v_delta;
    SELECT id INTO v_line FROM cash_line_items
     WHERE tenant_id = NEW.tenant_id AND counterparty_id = NEW.counterparty_id AND kind = 'purchase' AND is_active;
    -- 최근 입고일부터, 같은 날 안에서는 평소 입고(돈 낼 것) 먼저 되돌리고 선결제로 덮인 것은 나중에
    FOR rec IN SELECT received_on, prepayment_id, MAX(pay_on) AS pay_on, SUM(quantity)::INT AS net FROM po_receipts
                WHERE item_id = NEW.id GROUP BY received_on, prepayment_id HAVING SUM(quantity) > 0
                ORDER BY received_on DESC, (prepayment_id IS NOT NULL) LOOP
      EXIT WHEN v_left = 0;
      v_take := LEAST(v_left, rec.net);
      SELECT unit_price INTO v_price FROM po_receipts
       WHERE item_id = NEW.id AND received_on = rec.received_on AND quantity > 0
         AND prepayment_id IS NOT DISTINCT FROM rec.prepayment_id
       ORDER BY created_at DESC LIMIT 1;
      INSERT INTO po_receipts (tenant_id, item_id, quantity, received_on, unit_price, pay_on, prepayment_id)
      VALUES (NEW.tenant_id, NEW.id, -v_take, rec.received_on, COALESCE(v_price, 0), rec.pay_on, rec.prepayment_id)
      RETURNING id INTO v_id;
      -- 선결제로 덮인 입고를 취소하면 다시 선결제(미송) 대기로 돌아갈 뿐 — 돈은 그대로
      -- 평소 입고: 이미 결제한 날(확정)이면 칸은 못 바꾸니 돌려받을 돈을 예치금으로 (278)
      IF rec.prepayment_id IS NULL
         AND v_line IS NOT NULL AND NEW.counterparty_id IS NOT NULL
         AND rec.received_on >= po_purchase_sync_from(NEW.tenant_id)
         AND COALESCE(NEW.payment_method, 'transfer') <> 'cash' AND NOT COALESCE(NEW.is_sample_request, false)
         AND cash_day_is_closed(v_line, rec.pay_on) THEN
        INSERT INTO counterparty_deposits (tenant_id, counterparty_id, amount, source, receipt_id, entry_date, memo)
        VALUES (NEW.tenant_id, NEW.counterparty_id, po_purchase_round(NEW.counterparty_id, v_take * COALESCE(v_price, 0)),
                'receipt_cancel', v_id, v_today, '입고 취소 (' || rec.pay_on || ' 결제분)');
        PERFORM po_purchase_resync(NEW.tenant_id, NEW.counterparty_id, rec.received_on);
      END IF;
      v_left := v_left - v_take;
    END LOOP;
  END IF;
  RETURN NEW;
END $$;

-- ── 4. 주문 줄 삭제: 결제 끝난 선결제가 남은 줄은 못 지움. 아니면 선결제·입고분 빼고 칸 다시 씀 ──
CREATE OR REPLACE FUNCTION po_items_resync_on_delete() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  v_recv DATE[];
  v_pay  DATE[];
  v_pre  DATE[];
  v_line UUID;
  d      DATE;
BEGIN
  SELECT id INTO v_line FROM cash_line_items
   WHERE tenant_id = OLD.tenant_id AND counterparty_id = OLD.counterparty_id AND kind = 'purchase' AND is_active;
  IF v_line IS NOT NULL AND EXISTS (
       SELECT 1 FROM po_prepayments p
        WHERE p.item_id = OLD.id AND p.quantity - p.cancelled_quantity > 0 AND cash_day_is_closed(v_line, p.pay_on)) THEN
    RAISE EXCEPTION '미송 선결제가 이미 결제된(확정된) 줄은 지울 수 없습니다 — 입고·출고 화면에서 [미송 취소] 먼저';
  END IF;

  SELECT array_agg(DISTINCT pay_on) INTO v_pre FROM po_prepayments WHERE item_id = OLD.id;
  SELECT array_agg(DISTINCT received_on), array_agg(DISTINCT pay_on) INTO v_recv, v_pay
    FROM po_receipts WHERE item_id = OLD.id;
  DELETE FROM po_receipts WHERE item_id = OLD.id;
  DELETE FROM po_prepayments WHERE item_id = OLD.id;
  IF v_recv IS NOT NULL THEN
    FOREACH d IN ARRAY v_recv LOOP PERFORM po_purchase_resync(OLD.tenant_id, OLD.counterparty_id, d); END LOOP;
    FOREACH d IN ARRAY v_pay  LOOP PERFORM po_purchase_write_cell(OLD.tenant_id, OLD.counterparty_id, d); END LOOP;
  END IF;
  IF v_pre IS NOT NULL THEN
    FOREACH d IN ARRAY v_pre LOOP PERFORM po_purchase_write_cell(OLD.tenant_id, OLD.counterparty_id, d); END LOOP;
  END IF;
  RETURN OLD;
END $$;

-- ── 5. 화면 RPC ──
-- [미송] 선결제 기록 + 줄을 미송으로
CREATE OR REPLACE FUNCTION po_misong(p_item_id UUID, p_quantity INT, p_unit_price NUMERIC, p_pay_on DATE, p_memo TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  r        purchase_order_items%ROWTYPE;
  v_open   INT;
  v_max    INT;
  v_line   UUID;
  v_id     UUID;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  SELECT * INTO r FROM purchase_order_items WHERE id = p_item_id AND tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '주문 줄을 찾을 수 없습니다'; END IF;
  IF r.held_reason = 'sold_out' THEN RAISE EXCEPTION '품절로 끝난 줄입니다'; END IF;
  IF p_pay_on IS NULL THEN RAISE EXCEPTION '결제일을 골라 주세요'; END IF;
  IF p_unit_price IS NULL OR p_unit_price < 0 THEN RAISE EXCEPTION '단가가 잘못됐습니다'; END IF;

  SELECT COALESCE(SUM(po_prepay_open(p)), 0) INTO v_open FROM po_prepayments p WHERE p.item_id = r.id;
  v_max := po_remaining(r) - v_open;
  IF p_quantity IS NULL OR p_quantity <= 0 OR p_quantity > v_max THEN
    RAISE EXCEPTION '미송 수량은 1~%장 (남은 수량 % − 이미 선결제 %)', GREATEST(v_max, 0), po_remaining(r), v_open;
  END IF;

  SELECT id INTO v_line FROM cash_line_items
   WHERE tenant_id = v_tenant AND counterparty_id = r.counterparty_id AND kind = 'purchase' AND is_active;
  IF v_line IS NOT NULL AND cash_day_is_closed(v_line, p_pay_on) THEN
    RAISE EXCEPTION '확정된 날짜(%)로는 결제일을 잡을 수 없습니다', p_pay_on;
  END IF;

  INSERT INTO po_prepayments (tenant_id, item_id, quantity, unit_price, pay_on, memo)
  VALUES (v_tenant, r.id, p_quantity, p_unit_price, p_pay_on, NULLIF(trim(p_memo), ''))
  RETURNING id INTO v_id;
  UPDATE purchase_order_items SET held_at = COALESCE(held_at, now()), held_reason = 'misong', updated_at = now() WHERE id = r.id;
  PERFORM po_purchase_write_cell(v_tenant, r.counterparty_id, p_pay_on);

  RETURN jsonb_build_object('prepayment_id', v_id,
    'amount', CASE WHEN COALESCE(r.payment_method, 'transfer') = 'cash' OR COALESCE(r.is_sample_request, false) THEN 0
                   ELSE po_purchase_round(r.counterparty_id, p_quantity * p_unit_price) END);
END $$;

-- [미송 취소] 이 줄의 안 들어온 선결제 전부. 결제 전 = 선결제에서 빠짐, 결제 끝남 = 예치금 +
CREATE OR REPLACE FUNCTION po_misong_cancel(p_item_id UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant  UUID := current_tenant_id();
  r         purchase_order_items%ROWTYPE;
  p         po_prepayments%ROWTYPE;
  v_line    UUID;
  v_open    INT;
  v_dep     BIGINT := 0;
  v_amt     BIGINT;
  v_cancel  INT := 0;
  v_dates   DATE[] := ARRAY[]::DATE[];
  d         DATE;
  v_today   DATE := (now() AT TIME ZONE 'Asia/Seoul')::date;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  SELECT * INTO r FROM purchase_order_items WHERE id = p_item_id AND tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '주문 줄을 찾을 수 없습니다'; END IF;
  SELECT id INTO v_line FROM cash_line_items
   WHERE tenant_id = v_tenant AND counterparty_id = r.counterparty_id AND kind = 'purchase' AND is_active;

  FOR p IN SELECT * FROM po_prepayments WHERE item_id = r.id ORDER BY created_at FOR UPDATE LOOP
    v_open := po_prepay_open(p);
    CONTINUE WHEN v_open <= 0;
    IF v_line IS NOT NULL AND cash_day_is_closed(v_line, p.pay_on)
       AND COALESCE(r.payment_method, 'transfer') <> 'cash' AND NOT COALESCE(r.is_sample_request, false) THEN
      -- 이미 보낸 돈 → 예치금 (칸은 확정이라 그대로)
      v_amt := po_purchase_round(r.counterparty_id, v_open * p.unit_price);
      UPDATE po_prepayments SET refunded_quantity = refunded_quantity + v_open WHERE id = p.id;
      IF v_amt <> 0 THEN
        INSERT INTO counterparty_deposits (tenant_id, counterparty_id, amount, source, prepayment_id, entry_date, memo)
        VALUES (v_tenant, r.counterparty_id, v_amt, 'misong_cancel', p.id, v_today,
                '미송 취소 ' || v_open || '장 (' || p.pay_on || ' 결제분) ' || COALESCE(r.product_name, r.wholesale_name, ''));
        v_dep := v_dep + v_amt;
      END IF;
    ELSE
      UPDATE po_prepayments SET cancelled_quantity = cancelled_quantity + v_open WHERE id = p.id;
      v_dates := v_dates || p.pay_on;
    END IF;
    v_cancel := v_cancel + v_open;
  END LOOP;

  UPDATE purchase_order_items SET held_at = NULL, held_reason = NULL, updated_at = now()
   WHERE id = r.id AND held_reason = 'misong';
  FOREACH d IN ARRAY v_dates LOOP PERFORM po_purchase_write_cell(v_tenant, r.counterparty_id, d); END LOOP;

  RETURN jsonb_build_object('cancelled_quantity', v_cancel, 'deposit', v_dep);
END $$;

-- 선결제 결제일 바꾸기 (결제 전만)
CREATE OR REPLACE FUNCTION po_prepay_set_pay_on(p_prepayment_id UUID, p_to DATE) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  p        po_prepayments%ROWTYPE;
  v_cp     UUID;
  v_line   UUID;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  IF p_to IS NULL THEN RAISE EXCEPTION '날짜가 없습니다'; END IF;
  SELECT * INTO p FROM po_prepayments WHERE id = p_prepayment_id AND tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '선결제를 찾을 수 없습니다'; END IF;
  IF p.pay_on = p_to THEN RETURN; END IF;
  SELECT counterparty_id INTO v_cp FROM purchase_order_items WHERE id = p.item_id;
  SELECT id INTO v_line FROM cash_line_items
   WHERE tenant_id = v_tenant AND counterparty_id = v_cp AND kind = 'purchase' AND is_active;
  IF v_line IS NOT NULL AND cash_day_is_closed(v_line, p.pay_on) THEN
    RAISE EXCEPTION '확정된 날짜(%)의 선결제는 옮길 수 없습니다', p.pay_on;
  END IF;
  IF v_line IS NOT NULL AND cash_day_is_closed(v_line, p_to) THEN
    RAISE EXCEPTION '확정된 날짜(%)로는 옮길 수 없습니다', p_to;
  END IF;
  UPDATE po_prepayments SET pay_on = p_to WHERE id = p.id;
  PERFORM po_purchase_write_cell(v_tenant, v_cp, p.pay_on);
  PERFORM po_purchase_write_cell(v_tenant, v_cp, p_to);
END $$;

GRANT EXECUTE ON FUNCTION po_prepay_covered(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION po_prepay_open(po_prepayments) TO authenticated;
GRANT EXECUTE ON FUNCTION po_misong(UUID, INT, NUMERIC, DATE, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION po_misong_cancel(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION po_prepay_set_pay_on(UUID, DATE) TO authenticated;

-- 확인: 표 생김, 미송 줄 수
SELECT to_regclass('public.po_prepayments') AS prepay_table,
       (SELECT count(*) FROM purchase_order_items WHERE held_reason = 'misong') AS misong_lines;

COMMIT;
