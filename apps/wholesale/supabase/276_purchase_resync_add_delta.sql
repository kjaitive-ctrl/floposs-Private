-- 276: 입고 → 상품매입 칸, 차이만큼 더하기 (2026-12-08)
-- 문제: 256 은 "칸 = 지금까지 계산 금액" 일 때만 칸을 바꿈. 밀린 대금을 오늘 칸으로 옮겨
--       칸이 계산과 달라지면, 그 뒤 입고해도 칸에 더해지지 않았음.
-- 바꿈: 칸 = 지금 칸 + (새 계산 − 옛 계산). 칸이 계산과 같으면 256 과 결과 같음.
--       단 빼서 0 아래로 내려가면(이미 다른 날로 옮긴 칸에서 입고 취소) 칸은 그대로 — 주황 표시로 알림.
--       확정한 날은 지금처럼 안 건드림. 계산 금액(purchase_cash_calc)은 늘 새 값으로.

BEGIN;

CREATE OR REPLACE FUNCTION po_purchase_resync(p_tenant UUID, p_cp UUID, p_date DATE) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE
  v_new    BIGINT;
  v_old    BIGINT;
  v_cur    BIGINT;
  v_target BIGINT;
  v_line   UUID;
BEGIN
  IF p_cp IS NULL OR p_date IS NULL OR p_date < po_purchase_sync_from(p_tenant) THEN RETURN; END IF;
  v_new := po_purchase_expected(p_cp, p_date);

  SELECT id INTO v_line FROM cash_line_items
   WHERE tenant_id = p_tenant AND counterparty_id = p_cp AND kind = 'purchase' AND is_active;
  IF v_line IS NULL THEN
    IF v_new = 0 THEN RETURN; END IF;
    v_line := purchase_line_for(p_tenant, p_cp);
  END IF;

  SELECT computed_amount INTO v_old FROM purchase_cash_calc WHERE line_item_id = v_line AND txn_date = p_date;
  v_old := COALESCE(v_old, 0);
  IF v_new = v_old THEN RETURN; END IF;

  SELECT amount INTO v_cur FROM cash_entries WHERE line_item_id = v_line AND txn_date = p_date;
  v_cur := COALESCE(v_cur, 0);
  v_target := v_cur + (v_new - v_old);

  IF v_target >= 0 AND NOT cash_day_is_closed(v_line, p_date) THEN
    IF v_target = 0 THEN
      DELETE FROM cash_entries WHERE line_item_id = v_line AND txn_date = p_date;
    ELSE
      INSERT INTO cash_entries (tenant_id, line_item_id, txn_date, amount)
      VALUES (p_tenant, v_line, p_date, v_target)
      ON CONFLICT (line_item_id, txn_date) DO UPDATE SET amount = EXCLUDED.amount, updated_at = now();
    END IF;
  END IF;

  IF v_new = 0 THEN
    DELETE FROM purchase_cash_calc WHERE line_item_id = v_line AND txn_date = p_date;
  ELSE
    INSERT INTO purchase_cash_calc (tenant_id, line_item_id, txn_date, computed_amount)
    VALUES (p_tenant, v_line, p_date, v_new)
    ON CONFLICT (line_item_id, txn_date) DO UPDATE SET computed_amount = EXCLUDED.computed_amount, updated_at = now();
  END IF;
END $$;

COMMIT;
