-- ============================================================
-- 278: 상품매입 = 입고 건별 결제일 (2026-12-08)
--
-- 사장 결정 (12-08):
--   - 상품매입 칸은 DB만 씀. 사람이 칸 숫자를 직접 고치지 않음 → 칸 눌러 입고 건 목록에서 미루기·단가 수정
--   - 새 표 최소: 입고 기록(po_receipts)에 칸 2개만 — unit_price(입고 순간 단가), pay_on(결제 예정일, 기본 입고일)
--   - 금액은 거래처 영수증 단위(거래처 × 입고일)로 ×1.1·10원 버림. 나눠 미루면 앞 결제일들은 그 건들 금액,
--     마지막 결제일이 남은 금액 전부 → 몇 번 나눠도 합계 = 영수증 금액
--   - 결제 끝난(확정된 날) 입고를 나중에 취소하면 거래처 예치금 + (273 counterparty_deposits, source receipt_cancel)
--   - 기존 데이터(12/4~12/8 시험 기간)는 그대로. 확정된 날이라 이 함수들이 안 건드림. 1/1 정식 런칭 후 교정
--
-- 바뀐 규칙:
--   - 칸(거래처, 날짜 d) = 결제일 d 인 입고 건들의 금액 (위 영수증 나눔 규칙)
--   - 확정된 날 칸은 안 건드림 (전처럼)
--   - 주문 줄 단가를 바꾸면 결제 전(확정 안 된 날) 입고 건 단가만 따라 바뀜. 결제 끝난 건은 그대로
--   - 입고 취소(−) 기록은 같은 주문 줄·같은 입고일 건의 결제일을 따라감
--   - purchase_cash_calc(입고 계산 금액, 주황 비교용)은 더 안 씀. 화면 정리 후 지움
--   - 대납(payment_method cash)·샘플요청은 전처럼 빠짐
--
-- 함수: po_purchase_round · po_purchase_cell_amount · po_purchase_write_cell (새)
--       po_purchase_resync(입고일 묶음) · po_purchase_resync_item · po_items_log_receipt
--       · po_items_resync_on_change · po_items_resync_on_delete (고침)
--       po_purchase_postpone · po_receipt_set_price (화면 RPC, 새)
-- 277 함수(po_remaining·po_reorder·po_skip·po_ship_today·po_sold_out)는 안 건드림.
-- [[feedback_accounting_integrity]] [[feedback_money_recorded_in_db_not_frontend]]
-- ============================================================

BEGIN;

-- ── 1. 입고 기록에 단가·결제일 ──
ALTER TABLE po_receipts ADD COLUMN IF NOT EXISTS unit_price NUMERIC;
ALTER TABLE po_receipts ADD COLUMN IF NOT EXISTS pay_on DATE;
COMMENT ON COLUMN po_receipts.unit_price IS '입고 순간 단가. 주문 줄 단가를 바꾸면 결제 전 건만 따라 바뀜';
COMMENT ON COLUMN po_receipts.pay_on IS '결제 예정일 (기본 입고일). 상품매입 칸은 이 날짜에 들어감. 같은 주문 줄·입고일 건은 늘 같은 날';

UPDATE po_receipts r SET unit_price = COALESCE(i.unit_price, 0)
  FROM purchase_order_items i WHERE i.id = r.item_id AND r.unit_price IS NULL;
UPDATE po_receipts SET pay_on = received_on WHERE pay_on IS NULL;

ALTER TABLE po_receipts ALTER COLUMN unit_price SET NOT NULL;
ALTER TABLE po_receipts ALTER COLUMN pay_on SET NOT NULL;
ALTER TABLE po_receipts DROP CONSTRAINT IF EXISTS po_receipts_pay_on_check;
ALTER TABLE po_receipts ADD CONSTRAINT po_receipts_pay_on_check CHECK (pay_on >= received_on);
CREATE INDEX IF NOT EXISTS idx_po_receipts_pay_on ON po_receipts(tenant_id, pay_on);

-- ── 2. 예치금: 결제 끝난 입고 취소 ──
ALTER TABLE counterparty_deposits ADD COLUMN IF NOT EXISTS receipt_id UUID REFERENCES po_receipts(id) ON DELETE SET NULL;
COMMENT ON COLUMN counterparty_deposits.receipt_id IS '결제 끝난 입고를 취소한 기록(po_receipts − 줄). 이 줄은 상품매입 칸 계산에서 빠짐';
ALTER TABLE counterparty_deposits DROP CONSTRAINT IF EXISTS counterparty_deposits_source_check;
ALTER TABLE counterparty_deposits ADD CONSTRAINT counterparty_deposits_source_check
  CHECK (source IN ('supplier_return', 'use', 'manual', 'receipt_cancel'));
CREATE UNIQUE INDEX IF NOT EXISTS uq_cp_deposits_receipt ON counterparty_deposits(receipt_id)
  WHERE receipt_id IS NOT NULL AND cancelled_at IS NULL;

-- ── 3. 금액 계산 ──
-- 부가세 포함 + 거래처 10원 버림 (251 po_purchase_expected 와 같은 규칙)
CREATE OR REPLACE FUNCTION po_purchase_round(p_cp UUID, p_raw NUMERIC) RETURNS BIGINT
LANGUAGE plpgsql STABLE AS $$
DECLARE v_amt BIGINT; v_down BOOLEAN;
BEGIN
  v_amt := ROUND(COALESCE(p_raw, 0) * 1.1)::BIGINT;
  SELECT round_down_10 INTO v_down FROM counterparties WHERE id = p_cp;
  IF COALESCE(v_down, false) THEN v_amt := (FLOOR(v_amt / 10.0) * 10)::BIGINT; END IF;
  RETURN v_amt;
END $$;

-- 칸(거래처, 결제일) 금액. 영수증(거래처 × 입고일)마다:
--   결제일이 하나면 영수증 금액 그대로
--   여러 결제일로 나뉘면 마지막 결제일 = 영수증 금액 − 다른 결제일 금액들
CREATE OR REPLACE FUNCTION po_purchase_cell_amount(p_cp UUID, p_pay_on DATE) RETURNS BIGINT
LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_tenant UUID;
  v_from   DATE;
  v_total  BIGINT := 0;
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
         AND COALESCE(i.payment_method, 'transfer') <> 'cash'
         AND NOT COALESCE(i.is_sample_request, false)
         AND NOT EXISTS (SELECT 1 FROM counterparty_deposits d WHERE d.receipt_id = r.id AND d.cancelled_at IS NULL)
         AND r.received_on IN (SELECT r2.received_on FROM po_receipts r2 JOIN purchase_order_items i2 ON i2.id = r2.item_id
                                WHERE i2.counterparty_id = p_cp AND r2.pay_on = p_pay_on)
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
      -- 영수증 금액 − 이 영수증의 다른 결제일 금액들
      v_total := v_total + po_purchase_round(p_cp, b.bundle_raw)
        - COALESCE((SELECT SUM(po_purchase_round(p_cp, g2.raw))
                      FROM (SELECT r.pay_on, SUM(r.quantity * r.unit_price) AS raw
                              FROM po_receipts r JOIN purchase_order_items i ON i.id = r.item_id
                             WHERE i.counterparty_id = p_cp AND r.received_on = b.received_on AND r.pay_on <> b.pay_on
                               AND COALESCE(i.payment_method, 'transfer') <> 'cash'
                               AND NOT COALESCE(i.is_sample_request, false)
                               AND NOT EXISTS (SELECT 1 FROM counterparty_deposits d WHERE d.receipt_id = r.id AND d.cancelled_at IS NULL)
                             GROUP BY r.pay_on) g2), 0);
    ELSE
      v_total := v_total + po_purchase_round(p_cp, b.raw);
    END IF;
  END LOOP;
  RETURN GREATEST(v_total, 0);
END $$;

-- 칸 쓰기 (상품매입 칸을 쓰는 유일한 길). 확정된 날은 안 건드림.
CREATE OR REPLACE FUNCTION po_purchase_write_cell(p_tenant UUID, p_cp UUID, p_pay_on DATE) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE v_line UUID; v_amt BIGINT;
BEGIN
  IF p_cp IS NULL OR p_pay_on IS NULL OR p_pay_on < po_purchase_sync_from(p_tenant) THEN RETURN; END IF;
  v_amt := po_purchase_cell_amount(p_cp, p_pay_on);

  SELECT id INTO v_line FROM cash_line_items
   WHERE tenant_id = p_tenant AND counterparty_id = p_cp AND kind = 'purchase' AND is_active;
  IF v_line IS NULL THEN
    IF v_amt = 0 THEN RETURN; END IF;
    v_line := purchase_line_for(p_tenant, p_cp);
  END IF;
  IF cash_day_is_closed(v_line, p_pay_on) THEN RETURN; END IF;

  PERFORM set_config('app.purchase_write', 'on', true);
  IF v_amt = 0 THEN
    DELETE FROM cash_entries WHERE line_item_id = v_line AND txn_date = p_pay_on;
  ELSE
    INSERT INTO cash_entries (tenant_id, line_item_id, txn_date, amount)
    VALUES (p_tenant, v_line, p_pay_on, v_amt)
    ON CONFLICT (line_item_id, txn_date) DO UPDATE SET amount = EXCLUDED.amount, updated_at = now()
     WHERE cash_entries.amount IS DISTINCT FROM EXCLUDED.amount;
  END IF;
  PERFORM set_config('app.purchase_write', 'off', true);
END $$;

-- 영수증(거래처 × 입고일) 다시 맞춤 — 그 영수증이 걸린 결제일 칸 전부 + 입고일 칸.
-- 이름·인자는 예전 그대로 (입고 기록 트리거·10원 버림 트리거가 부름)
CREATE OR REPLACE FUNCTION po_purchase_resync(p_tenant UUID, p_cp UUID, p_date DATE) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE d DATE;
BEGIN
  IF p_cp IS NULL OR p_date IS NULL OR p_date < po_purchase_sync_from(p_tenant) THEN RETURN; END IF;
  FOR d IN SELECT DISTINCT r.pay_on FROM po_receipts r JOIN purchase_order_items i ON i.id = r.item_id
            WHERE i.counterparty_id = p_cp AND r.received_on = p_date
           UNION SELECT p_date LOOP
    PERFORM po_purchase_write_cell(p_tenant, p_cp, d);
  END LOOP;
END $$;

-- 주문 줄 하나가 걸린 영수증·결제일 전부 다시 맞춤 (p_cp = 그 줄의 예전/지금 거래처)
CREATE OR REPLACE FUNCTION po_purchase_resync_item(p_tenant UUID, p_item UUID, p_cp UUID) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE rec RECORD;
BEGIN
  IF p_cp IS NULL THEN RETURN; END IF;
  FOR rec IN SELECT DISTINCT received_on, pay_on FROM po_receipts WHERE item_id = p_item LOOP
    PERFORM po_purchase_resync(p_tenant, p_cp, rec.received_on);
    PERFORM po_purchase_write_cell(p_tenant, p_cp, rec.pay_on);
  END LOOP;
END $$;

-- ── 4. 상품매입 칸 직접 입력 막기 ──
CREATE OR REPLACE FUNCTION cash_entries_guard_purchase() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE v_line UUID := CASE WHEN TG_OP = 'DELETE' THEN OLD.line_item_id ELSE NEW.line_item_id END;
BEGIN
  -- 줄 자체를 지울 때(FK CASCADE)는 줄이 이미 없어서 통과
  IF EXISTS (SELECT 1 FROM cash_line_items WHERE id = v_line AND kind = 'purchase')
     AND COALESCE(current_setting('app.purchase_write', true), 'off') <> 'on' THEN
    RAISE EXCEPTION '상품매입 칸은 직접 고칠 수 없습니다 — 칸을 눌러 입고 건에서 미루기·단가 수정을 해 주세요';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
DROP TRIGGER IF EXISTS trg_cash_entries_guard_purchase ON cash_entries;
CREATE TRIGGER trg_cash_entries_guard_purchase
  BEFORE INSERT OR UPDATE OR DELETE ON cash_entries
  FOR EACH ROW EXECUTE FUNCTION cash_entries_guard_purchase();

-- ── 5. 입고 기록 트리거: 단가·결제일 채움, 결제 끝난 입고 취소는 예치금 ──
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
BEGIN
  IF v_delta > 0 THEN
    INSERT INTO po_receipts (tenant_id, item_id, quantity, received_on, unit_price, pay_on)
    VALUES (NEW.tenant_id, NEW.id, v_delta, v_today, COALESCE(NEW.unit_price, 0), v_today);
  ELSIF v_delta < 0 THEN
    v_left := -v_delta;
    SELECT id INTO v_line FROM cash_line_items
     WHERE tenant_id = NEW.tenant_id AND counterparty_id = NEW.counterparty_id AND kind = 'purchase' AND is_active;
    FOR rec IN SELECT received_on, MAX(pay_on) AS pay_on, SUM(quantity)::INT AS net FROM po_receipts
                WHERE item_id = NEW.id GROUP BY received_on HAVING SUM(quantity) > 0
                ORDER BY received_on DESC LOOP
      EXIT WHEN v_left = 0;
      v_take := LEAST(v_left, rec.net);
      SELECT unit_price INTO v_price FROM po_receipts
       WHERE item_id = NEW.id AND received_on = rec.received_on AND quantity > 0
       ORDER BY created_at DESC LIMIT 1;
      INSERT INTO po_receipts (tenant_id, item_id, quantity, received_on, unit_price, pay_on)
      VALUES (NEW.tenant_id, NEW.id, -v_take, rec.received_on, COALESCE(v_price, 0), rec.pay_on)
      RETURNING id INTO v_id;
      -- 이미 결제한 날(확정)이면 칸은 못 바꾸니 돌려받을 돈을 예치금으로
      IF v_line IS NOT NULL AND NEW.counterparty_id IS NOT NULL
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
-- 트리거 정의(251)는 그대로 — 함수만 바뀜

-- ── 6. 주문 줄 단가·결제방식·샘플·거래처가 바뀌면 ──
CREATE OR REPLACE FUNCTION po_items_resync_on_change() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE v_line UUID;
BEGIN
  -- 단가: 결제 전(확정 안 된 날) 입고 건만 새 단가로. 결제 끝난 건은 그대로
  IF NEW.unit_price IS DISTINCT FROM OLD.unit_price THEN
    SELECT id INTO v_line FROM cash_line_items
     WHERE tenant_id = NEW.tenant_id AND counterparty_id = NEW.counterparty_id AND kind = 'purchase' AND is_active;
    UPDATE po_receipts SET unit_price = COALESCE(NEW.unit_price, 0)
     WHERE item_id = NEW.id AND (v_line IS NULL OR NOT cash_day_is_closed(v_line, pay_on));
  END IF;
  IF NEW.counterparty_id IS DISTINCT FROM OLD.counterparty_id THEN
    PERFORM po_purchase_resync_item(NEW.tenant_id, NEW.id, OLD.counterparty_id);
  END IF;
  PERFORM po_purchase_resync_item(NEW.tenant_id, NEW.id, NEW.counterparty_id);
  RETURN NEW;
END $$;

-- ── 7. 주문 줄을 지우면 (재주문 줄 × 포함) 그 줄 입고분을 빼고 영수증·결제일 다시 맞춤 ──
CREATE OR REPLACE FUNCTION po_items_resync_on_delete() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  v_recv DATE[];
  v_pay  DATE[];
  d      DATE;
BEGIN
  SELECT array_agg(DISTINCT received_on), array_agg(DISTINCT pay_on) INTO v_recv, v_pay
    FROM po_receipts WHERE item_id = OLD.id;
  IF v_recv IS NULL THEN RETURN OLD; END IF;
  DELETE FROM po_receipts WHERE item_id = OLD.id;
  FOREACH d IN ARRAY v_recv LOOP PERFORM po_purchase_resync(OLD.tenant_id, OLD.counterparty_id, d); END LOOP;
  FOREACH d IN ARRAY v_pay  LOOP PERFORM po_purchase_write_cell(OLD.tenant_id, OLD.counterparty_id, d); END LOOP;
  RETURN OLD;
END $$;

-- ── 8. 화면 RPC ──
-- 미루기: 칸(거래처, p_from) 안의 입고 건(주문 줄 × 입고일)을 p_to 로. 되돌리기도 같은 함수.
CREATE OR REPLACE FUNCTION po_purchase_postpone(
  p_cp UUID, p_from DATE, p_item_ids UUID[], p_received_ons DATE[], p_to DATE
) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  v_line   UUID;
  v_n      INT := 0;
  v_cnt    INT;
  k        INT;
  d        DATE;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  IF p_to IS NULL OR p_from IS NULL THEN RAISE EXCEPTION '날짜가 없습니다'; END IF;
  IF COALESCE(array_length(p_item_ids, 1), 0) = 0 OR array_length(p_item_ids, 1) <> array_length(p_received_ons, 1) THEN
    RAISE EXCEPTION '옮길 입고 건을 골라 주세요';
  END IF;
  IF p_to = p_from THEN RETURN 0; END IF;
  IF NOT EXISTS (SELECT 1 FROM counterparties WHERE id = p_cp AND tenant_id = v_tenant) THEN
    RAISE EXCEPTION '거래처를 찾을 수 없습니다';
  END IF;
  SELECT id INTO v_line FROM cash_line_items
   WHERE tenant_id = v_tenant AND counterparty_id = p_cp AND kind = 'purchase' AND is_active;
  IF v_line IS NOT NULL AND cash_day_is_closed(v_line, p_from) THEN
    RAISE EXCEPTION '확정된 날짜(%)에서는 옮길 수 없습니다 — [확정]을 풀고 옮기세요', p_from;
  END IF;
  IF v_line IS NOT NULL AND cash_day_is_closed(v_line, p_to) THEN
    RAISE EXCEPTION '확정된 날짜(%)로는 옮길 수 없습니다', p_to;
  END IF;

  FOR k IN 1 .. array_length(p_item_ids, 1) LOOP
    IF p_to < p_received_ons[k] THEN
      RAISE EXCEPTION '입고일(%)보다 앞으로는 옮길 수 없습니다', p_received_ons[k];
    END IF;
    UPDATE po_receipts r SET pay_on = p_to
      FROM purchase_order_items i
     WHERE i.id = r.item_id AND i.counterparty_id = p_cp AND r.tenant_id = v_tenant
       AND r.item_id = p_item_ids[k] AND r.received_on = p_received_ons[k] AND r.pay_on = p_from;
    GET DIAGNOSTICS v_cnt = ROW_COUNT;
    IF v_cnt = 0 THEN RAISE EXCEPTION '입고 건을 찾을 수 없습니다 — 화면을 새로고침해 주세요'; END IF;
    v_n := v_n + 1;
  END LOOP;

  FOR d IN SELECT DISTINCT unnest(p_received_ons) LOOP
    PERFORM po_purchase_resync(v_tenant, p_cp, d);
  END LOOP;
  PERFORM po_purchase_write_cell(v_tenant, p_cp, p_from);
  PERFORM po_purchase_write_cell(v_tenant, p_cp, p_to);
  RETURN v_n;
END $$;

-- 입고 건 단가 고치기 (결제 전만). 주문 줄 단가·상품 공급가는 안 바꿈 (그건 주문 화면에서)
CREATE OR REPLACE FUNCTION po_receipt_set_price(p_item_id UUID, p_received_on DATE, p_price NUMERIC) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  v_cp     UUID;
  v_line   UUID;
  v_pay    DATE;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  IF p_price IS NULL OR p_price < 0 THEN RAISE EXCEPTION '단가가 잘못됐습니다'; END IF;
  SELECT counterparty_id INTO v_cp FROM purchase_order_items WHERE id = p_item_id AND tenant_id = v_tenant;
  IF NOT FOUND THEN RAISE EXCEPTION '주문 줄을 찾을 수 없습니다'; END IF;
  SELECT MAX(pay_on) INTO v_pay FROM po_receipts WHERE item_id = p_item_id AND received_on = p_received_on;
  IF v_pay IS NULL THEN RAISE EXCEPTION '입고 건을 찾을 수 없습니다'; END IF;
  SELECT id INTO v_line FROM cash_line_items
   WHERE tenant_id = v_tenant AND counterparty_id = v_cp AND kind = 'purchase' AND is_active;
  IF v_line IS NOT NULL AND cash_day_is_closed(v_line, v_pay) THEN
    RAISE EXCEPTION '결제 끝난(확정된 %) 입고 건은 단가를 고칠 수 없습니다', v_pay;
  END IF;
  UPDATE po_receipts SET unit_price = p_price WHERE item_id = p_item_id AND received_on = p_received_on;
  PERFORM po_purchase_resync(v_tenant, v_cp, p_received_on);
END $$;

GRANT EXECUTE ON FUNCTION po_purchase_postpone(UUID, DATE, UUID[], DATE[], DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION po_receipt_set_price(UUID, DATE, NUMERIC) TO authenticated;
GRANT EXECUTE ON FUNCTION po_purchase_cell_amount(UUID, DATE) TO authenticated;

-- ── 9. 확인 ──
SELECT count(*) AS receipts, count(*) FILTER (WHERE pay_on <> received_on) AS moved,
       count(*) FILTER (WHERE unit_price = 0) AS zero_price
  FROM po_receipts;

COMMIT;
