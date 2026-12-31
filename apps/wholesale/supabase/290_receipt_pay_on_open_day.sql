-- ============================================================
-- 290: 확정한 날 입고 → 다음 평일 결제 + 동시 입고 금액 누락 수정 (2026-12-31)
--
-- 배경:
--   1) 12/30 13:34 [확정] 후 19:31 입고 6건(158,950원) — 결제일이 무조건 입고일이라 잠긴 칸에 못 들어가고 조용히 빠짐.
--      → 결제일 = 입고일. 그날이 확정됐으면 그 뒤 확정 안 된 첫 평일(토·일 건너뜀). 공휴일은 [미루기]로.
--   2) 12/31 비비티코 2건이 0.014초 차이로 저장 → 서로의 입고를 못 본 채 칸을 써서 한 건 금액만 남음.
--      → 칸을 쓰기 전에 거래처를 잠가 한 건씩 차례로 계산.
--   3) 1)로 같은 줄·같은 입고일 건이 결제일 둘로 나뉠 수 있음 (확정 전 1장 + 확정 후 1장)
--      → 입고 취소는 결제일별로 (나중 결제일 = 아직 안 낸 것부터), 단가 수정은 확정 안 된 건만.
-- 기존 기록은 바꾸지 않음. 두 번 실행해도 됨.
-- ============================================================

BEGIN;

-- ── 1. 결제일로 쓸 날: 그날이 확정 전이면 그날, 확정됐으면 그 뒤 확정 안 된 첫 평일 ──
CREATE OR REPLACE FUNCTION po_purchase_open_day(p_tenant UUID, p_cp UUID, p_date DATE) RETURNS DATE
LANGUAGE plpgsql AS $$
DECLARE
  v_bank UUID;
  d      DATE := p_date;
BEGIN
  SELECT bank_account_id INTO v_bank FROM cash_line_items
   WHERE tenant_id = p_tenant AND counterparty_id = p_cp AND kind = 'purchase' AND is_active;
  -- 처음 사는 거래처는 줄이 아직 없음 → 줄이 생길 기본 통장 기준
  IF v_bank IS NULL THEN
    SELECT id INTO v_bank FROM bank_accounts WHERE tenant_id = p_tenant AND is_default AND is_active;
  END IF;
  WHILE EXISTS (SELECT 1 FROM cash_day_closes WHERE bank_account_id = v_bank AND txn_date = d)
     OR (d > p_date AND EXTRACT(ISODOW FROM d) >= 6) LOOP
    d := d + 1;
    IF d > p_date + 60 THEN RAISE EXCEPTION '결제일로 쓸 확정 안 된 날짜를 찾지 못했습니다'; END IF;
  END LOOP;
  RETURN d;
END $$;

-- ── 2. 칸 쓰기 (278 과 같고 맨 앞에 거래처 잠금만 추가) ──
CREATE OR REPLACE FUNCTION po_purchase_write_cell(p_tenant UUID, p_cp UUID, p_pay_on DATE) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE v_line UUID; v_amt BIGINT;
BEGIN
  IF p_cp IS NULL OR p_pay_on IS NULL OR p_pay_on < po_purchase_sync_from(p_tenant) THEN RETURN; END IF;
  -- 같은 거래처를 동시에 저장하면 앞 저장이 끝난 뒤 계산 (뒤쪽이 앞쪽 입고까지 보고 씀)
  PERFORM 1 FROM counterparties WHERE id = p_cp FOR NO KEY UPDATE;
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

-- ── 3. 입고 기록 (280 과 같고 결제일·취소 묶음만 바뀜) ──
CREATE OR REPLACE FUNCTION po_items_log_receipt() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  v_delta INT := COALESCE(NEW.received_quantity, 0) - CASE WHEN TG_OP = 'INSERT' THEN 0 ELSE COALESCE(OLD.received_quantity, 0) END;
  v_today DATE := (now() AT TIME ZONE 'Asia/Seoul')::date;
  v_pay   DATE;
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
      -- 덮인 입고라 칸 계산에는 안 들어감 → 결제일은 입고일 그대로
      VALUES (NEW.tenant_id, NEW.id, v_take, v_today, p.unit_price, v_today, p.id);
      v_left := v_left - v_take;
    END LOOP;
    IF v_left > 0 THEN
      v_pay := v_today;
      -- 오늘을 이미 확정했으면 다음 평일로 (290). 대납·샘플은 칸에 안 들어가니 그대로
      IF NEW.counterparty_id IS NOT NULL
         AND COALESCE(NEW.payment_method, 'transfer') <> 'cash' AND NOT COALESCE(NEW.is_sample_request, false) THEN
        v_pay := po_purchase_open_day(NEW.tenant_id, NEW.counterparty_id, v_today);
      END IF;
      INSERT INTO po_receipts (tenant_id, item_id, quantity, received_on, unit_price, pay_on)
      VALUES (NEW.tenant_id, NEW.id, v_left, v_today, COALESCE(NEW.unit_price, 0), v_pay);
    END IF;
  ELSIF v_delta < 0 THEN
    v_left := -v_delta;
    SELECT id INTO v_line FROM cash_line_items
     WHERE tenant_id = NEW.tenant_id AND counterparty_id = NEW.counterparty_id AND kind = 'purchase' AND is_active;
    -- 최근 입고일부터, 같은 날 안에서는 평소 입고(돈 낼 것) 먼저, 그중 결제일이 늦은 것(아직 안 낸 것)부터
    FOR rec IN SELECT received_on, prepayment_id, pay_on, SUM(quantity)::INT AS net FROM po_receipts
                WHERE item_id = NEW.id GROUP BY received_on, prepayment_id, pay_on HAVING SUM(quantity) > 0
                ORDER BY received_on DESC, (prepayment_id IS NOT NULL), pay_on DESC LOOP
      EXIT WHEN v_left = 0;
      v_take := LEAST(v_left, rec.net);
      SELECT unit_price INTO v_price FROM po_receipts
       WHERE item_id = NEW.id AND received_on = rec.received_on AND pay_on = rec.pay_on AND quantity > 0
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

-- ── 4. 입고 건 단가 고치기: 확정 안 된 건만 (전부 확정됐으면 막음) ──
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
  SELECT MAX(pay_on) INTO v_pay FROM po_receipts
   WHERE item_id = p_item_id AND received_on = p_received_on AND prepayment_id IS NULL;
  IF v_pay IS NULL THEN RAISE EXCEPTION '입고 건을 찾을 수 없습니다'; END IF;
  SELECT id INTO v_line FROM cash_line_items
   WHERE tenant_id = v_tenant AND counterparty_id = v_cp AND kind = 'purchase' AND is_active;
  UPDATE po_receipts SET unit_price = p_price
   WHERE item_id = p_item_id AND received_on = p_received_on AND prepayment_id IS NULL
     AND (v_line IS NULL OR NOT cash_day_is_closed(v_line, pay_on));
  IF NOT FOUND THEN RAISE EXCEPTION '결제 끝난(확정된 %) 입고 건은 단가를 고칠 수 없습니다', v_pay; END IF;
  PERFORM po_purchase_resync(v_tenant, v_cp, p_received_on);
END $$;

GRANT EXECUTE ON FUNCTION po_purchase_open_day(UUID, UUID, DATE) TO authenticated;
NOTIFY pgrst, 'reload schema';

COMMIT;

-- 확인: 1 이 나오면 됨
SELECT count(*) AS functions_ok FROM pg_proc WHERE proname = 'po_purchase_open_day';
