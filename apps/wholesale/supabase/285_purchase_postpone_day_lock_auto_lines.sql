-- ============================================================
-- 285: 상품매입 날짜 통째로 미루기 + 자동 줄 보호 (2026-12-14)
--
-- 배경 (12-14 사장):
--   1) 금요일 입고분을 월요일에 한꺼번에 이체 → 거래처 칸마다 창을 열어 미루기가 너무 불편.
--      → 날짜 하나를 통째로(거래처 전부) 다른 날로. 옮긴 날 칸은 거래처마다 "원래 그날분 + 옮겨 온 분"이 한 숫자.
--      부가세·10원 버림은 지금처럼 영수증(거래처 × 입고일)마다 따로 계산해서 더함 (합친 뒤 ×1.1 아님 — 사장 확인).
--   2) 다른 화면(주문·입고, 외주·급여)에서 자동으로 생기는 입출금 줄은 입출금에서 지우거나 바꾸면 안 됨.
--      → 자동 줄(kind 있음 + 거래처 있음)은 지우기·계정·거래처·부가세·통장·묶음 바꾸기 막음. 적요·관리항목·순서만 됨.
--      DB 함수가 쓸 때만(app.purchase_write / app.linked_write 켜짐) 통과. 다른 표가 지워지며 따라 지워질 때도 통과.
--
-- 기존 기록은 바꾸지 않음. 두 번 실행해도 됨.
-- [[feedback_accounting_integrity]] [[feedback_money_recorded_in_db_not_frontend]]
-- ============================================================

BEGIN;

-- ── 1. 날짜 통째로 미루기 ──
-- 그날(p_from) 결제로 잡힌 입고 건·미송 선결제·에누리/추가를 거래처 전부 p_to 로.
-- 확정된 날(옮기는 날 또는 받는 날)이 걸린 거래처는 건너뛰고 이름을 돌려줌.
CREATE OR REPLACE FUNCTION po_purchase_postpone_day(p_from DATE, p_to DATE) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant  UUID := current_tenant_id();
  c         RECORD;
  v_line    UUID;
  v_days    DATE[];
  d         DATE;
  v_moved   TEXT[] := '{}';
  v_skipped TEXT[] := '{}';
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  IF p_from IS NULL OR p_to IS NULL THEN RAISE EXCEPTION '날짜가 없습니다'; END IF;
  IF p_to <= p_from THEN RAISE EXCEPTION '미루기는 뒤 날짜로만 됩니다 (% → %)', p_from, p_to; END IF;

  FOR c IN
    SELECT cp.id, cp.name FROM counterparties cp
     WHERE cp.tenant_id = v_tenant AND (
           EXISTS (SELECT 1 FROM po_receipts r JOIN purchase_order_items i ON i.id = r.item_id
                    WHERE i.counterparty_id = cp.id AND r.tenant_id = v_tenant AND r.pay_on = p_from)
        OR EXISTS (SELECT 1 FROM po_prepayments p JOIN purchase_order_items i ON i.id = p.item_id
                    WHERE i.counterparty_id = cp.id AND p.tenant_id = v_tenant AND p.pay_on = p_from)
        OR EXISTS (SELECT 1 FROM po_purchase_adjustments a
                    WHERE a.counterparty_id = cp.id AND a.tenant_id = v_tenant AND a.pay_on = p_from AND a.cancelled_at IS NULL))
     ORDER BY cp.name
  LOOP
    SELECT id INTO v_line FROM cash_line_items
     WHERE tenant_id = v_tenant AND counterparty_id = c.id AND kind = 'purchase' AND is_active;
    IF v_line IS NOT NULL AND (cash_day_is_closed(v_line, p_from) OR cash_day_is_closed(v_line, p_to)) THEN
      v_skipped := v_skipped || c.name;
      CONTINUE;
    END IF;

    WITH u AS (
      UPDATE po_receipts r SET pay_on = p_to
        FROM purchase_order_items i
       WHERE i.id = r.item_id AND i.counterparty_id = c.id AND r.tenant_id = v_tenant AND r.pay_on = p_from
      RETURNING r.received_on
    ) SELECT array_agg(DISTINCT received_on) INTO v_days FROM u;

    UPDATE po_prepayments p SET pay_on = p_to
      FROM purchase_order_items i
     WHERE i.id = p.item_id AND i.counterparty_id = c.id AND p.tenant_id = v_tenant AND p.pay_on = p_from;

    UPDATE po_purchase_adjustments SET pay_on = p_to
     WHERE counterparty_id = c.id AND tenant_id = v_tenant AND pay_on = p_from AND cancelled_at IS NULL;

    -- 영수증(입고일)마다 걸린 결제일 칸 다시 + 옮긴 날·받는 날 칸
    IF v_days IS NOT NULL THEN
      FOREACH d IN ARRAY v_days LOOP
        PERFORM po_purchase_resync(v_tenant, c.id, d);
      END LOOP;
    END IF;
    PERFORM po_purchase_write_cell(v_tenant, c.id, p_from);
    PERFORM po_purchase_write_cell(v_tenant, c.id, p_to);
    v_moved := v_moved || c.name;
  END LOOP;

  RETURN jsonb_build_object('moved', to_jsonb(v_moved), 'skipped', to_jsonb(v_skipped));
END $$;

-- ── 2. 자동 줄 보호 ──
CREATE OR REPLACE FUNCTION cash_line_items_guard_auto() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  v_db_write BOOLEAN := COALESCE(current_setting('app.purchase_write', true), 'off') = 'on'
                     OR COALESCE(current_setting('app.linked_write', true), 'off') = 'on';
BEGIN
  IF v_db_write THEN RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END; END IF;

  IF TG_OP = 'DELETE' THEN
    -- 매장 삭제 등으로 따라 지워지는 경우(pg_trigger_depth > 1)는 통과
    IF OLD.kind IS NOT NULL AND OLD.counterparty_id IS NOT NULL AND pg_trigger_depth() <= 1 THEN
      RAISE EXCEPTION '자동 줄은 지울 수 없습니다 — 주문·입고 / 외주용역비 화면에서 고쳐 주세요';
    END IF;
    RETURN OLD;
  END IF;

  -- 직접 입력 줄을 자동 줄로(또는 반대로) 바꾸기 막음
  IF NEW.kind IS DISTINCT FROM OLD.kind AND NOT (OLD.kind IS NOT NULL AND OLD.counterparty_id IS NULL) THEN
    RAISE EXCEPTION '줄 종류(자동/직접)는 바꿀 수 없습니다';
  END IF;

  -- 거래처가 붙은 자동 줄: 적요·관리항목·순서만 고칠 수 있음
  IF OLD.kind IS NOT NULL AND OLD.counterparty_id IS NOT NULL AND (
       NEW.direction       IS DISTINCT FROM OLD.direction
    OR NEW.account_id      IS DISTINCT FROM OLD.account_id
    OR NEW.counterparty_id IS DISTINCT FROM OLD.counterparty_id
    OR NEW.vat_type        IS DISTINCT FROM OLD.vat_type
    OR NEW.bank_account_id IS DISTINCT FROM OLD.bank_account_id
    OR NEW.group_id        IS DISTINCT FROM OLD.group_id
    OR NEW.is_active       IS DISTINCT FROM OLD.is_active) THEN
    RAISE EXCEPTION '자동 줄은 계정·거래처·부가세·통장·묶음을 바꾸거나 지울 수 없습니다 — 원래 화면(주문·입고 / 외주용역비)에서 고쳐 주세요';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_cash_line_items_guard_auto ON cash_line_items;
CREATE TRIGGER trg_cash_line_items_guard_auto
  BEFORE UPDATE OR DELETE ON cash_line_items
  FOR EACH ROW EXECUTE FUNCTION cash_line_items_guard_auto();

GRANT EXECUTE ON FUNCTION po_purchase_postpone_day(DATE, DATE) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;

-- 확인: functions_ok = 2, trigger_ok = 1
SELECT count(*) AS functions_ok FROM pg_proc WHERE proname IN ('po_purchase_postpone_day', 'cash_line_items_guard_auto');
SELECT count(*) AS trigger_ok FROM pg_trigger WHERE tgname = 'trg_cash_line_items_guard_auto';
