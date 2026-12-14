-- ============================================================
-- 286: 입출금 통로(cash_postings) + 외주용역비 연결 (2026-12-14)
--
-- 사장 결정 (12-14):
--   - 외주를 외주용역비 탭에도, 입출금에도 두 번 적던 것 → 외주 탭에서만 적고 입출금은 자동.
--   - 세부 줄은 절대 따로 두지 않음 — 항상 연결. 입출금에서 고치거나 지울 수 없음 (285 자동 줄 보호).
--   - 발생 = 촬영일: 외주용역비 / 예수금(3.3%) + 미지급금(실지급) — 지금 그대로 (pay_date)
--     지급 = 송금일(paid_on, 기본 촬영일): 입출금 칸 = 미지급금 / 보통예금. 나중에 보내면 송금일만 미룸.
--
-- 통로 = cash_postings: "이 날 이 거래처에게 이만큼 보낸다" 한 줄 = 원천 기록 하나.
--   종류(kind)마다 원천 표가 다름 — 지금은 outsourcing(외주 지급). 다음 = 급여 실지급·원천세·4대보험.
--   입출금 칸(종류 × 거래처 × 송금일) = 그 칸 통로 합계. DB(cash_posting_write_cell)만 씀.
--   확정된 날 칸이 바뀌는 원천 수정은 막음 (확정 풀고 다시) — 이미 보낸 돈이 조용히 바뀌지 않게.
--   상품매입은 이 통로에 안 넣음 (영수증별 끝전·나눠 미루기 규칙이 따로 있음, 278~285).
--
-- 묶음: 출금에 "인건비·세금"(system_key labor) 추가 — 상품매입 다음, 판관비 앞.
-- 기존 외주 기록: 통로에 넣음. 확정된 날은 칸을 안 건드림 (칸 누르면 차이가 보이고, 확정 풀고 [다시 맞추기]).
-- 두 번 실행해도 됨.
-- [[feedback_accounting_integrity]] [[feedback_money_recorded_in_db_not_frontend]] [[feedback_link_by_id_never_name]]
-- ============================================================

BEGIN;

-- ── 1. 자동 줄 종류 ──
ALTER TABLE cash_line_items DROP CONSTRAINT IF EXISTS cash_line_items_kind_check;
ALTER TABLE cash_line_items ADD CONSTRAINT cash_line_items_kind_check CHECK (kind IN ('purchase', 'outsourcing'));
-- 종류 × 거래처마다 쓰는 줄 하나 (상품매입은 예전 규칙 그대로)
CREATE UNIQUE INDEX IF NOT EXISTS uq_cash_line_items_auto
  ON cash_line_items(tenant_id, kind, counterparty_id)
  WHERE is_active AND kind IS NOT NULL AND kind <> 'purchase' AND counterparty_id IS NOT NULL;

-- ── 2. 묶음 "인건비·세금" ──
ALTER TABLE cash_line_groups DROP CONSTRAINT IF EXISTS cash_line_groups_system_key_check;
ALTER TABLE cash_line_groups ADD CONSTRAINT cash_line_groups_system_key_check
  CHECK (system_key IN ('sales', 'other_in', 'purchase', 'labor', 'expense'));

CREATE OR REPLACE FUNCTION ensure_cash_line_groups(p_tenant UUID) RETURNS VOID
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO cash_line_groups (tenant_id, direction, name, system_key, sort_order)
  SELECT p_tenant, g.direction, g.name, g.system_key, g.sort_order
    FROM (VALUES ('in', '매출/정산금', 'sales', 1), ('in', '기타입금', 'other_in', 2),
                 ('out', '상품매입', 'purchase', 1), ('out', '인건비·세금', 'labor', 2), ('out', '판관비', 'expense', 3))
         AS g(direction, name, system_key, sort_order)
   WHERE NOT EXISTS (SELECT 1 FROM cash_line_groups x WHERE x.tenant_id = p_tenant AND x.system_key = g.system_key);
END $$;

-- 판관비를 인건비·세금 뒤로 (처음 순서 그대로인 매장만)
UPDATE cash_line_groups SET sort_order = 3, updated_at = now() WHERE system_key = 'expense' AND sort_order = 2;
SELECT ensure_cash_line_groups(t.tenant_id) FROM (SELECT DISTINCT tenant_id FROM cash_line_groups) t;

CREATE OR REPLACE FUNCTION cash_line_items_default_group() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.group_id IS NULL THEN
    PERFORM ensure_cash_line_groups(NEW.tenant_id);
    SELECT id INTO NEW.group_id FROM cash_line_groups
     WHERE tenant_id = NEW.tenant_id AND system_key = CASE
             WHEN NEW.kind = 'purchase' THEN 'purchase'
             WHEN NEW.kind IS NOT NULL THEN 'labor'
             WHEN NEW.direction = 'out' THEN 'expense'
             ELSE 'other_in' END;
  END IF;
  RETURN NEW;
END $$;

-- ── 3. 통로 표 ──
CREATE TABLE IF NOT EXISTS cash_postings (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('outsourcing')),
  source_id       UUID NOT NULL,                   -- 원천 기록 (outsourcing = outsourcing_payments.id)
  counterparty_id UUID NOT NULL REFERENCES counterparties(id),
  pay_on          DATE NOT NULL,                   -- 송금일 = 입출금 칸 날짜
  amount          BIGINT NOT NULL CHECK (amount > 0),
  memo            TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (kind, source_id)
);
COMMENT ON TABLE cash_postings IS '입출금 통로 (286) — 다른 탭 기록이 입출금 자동 칸으로 가는 길. 칸 = 종류×거래처×송금일 합계';
CREATE INDEX IF NOT EXISTS idx_cash_postings_cell ON cash_postings(tenant_id, kind, counterparty_id, pay_on);
ALTER TABLE cash_postings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON cash_postings;
CREATE POLICY tenant_only ON cash_postings FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

-- ── 4. 자동 줄 만들기 · 칸 쓰기 ──
CREATE OR REPLACE FUNCTION auto_line_for(p_tenant UUID, p_kind TEXT, p_cp UUID) RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE v_id UUID;
BEGIN
  SELECT id INTO v_id FROM cash_line_items
   WHERE tenant_id = p_tenant AND kind = p_kind AND counterparty_id = p_cp AND is_active;
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  PERFORM ensure_cash_line_groups(p_tenant);
  INSERT INTO cash_line_items (tenant_id, direction, account_id, counterparty_id, memo, vat_type, kind, group_id)
  VALUES (p_tenant, 'out', ensure_key_account(p_tenant, 'accrued_payable', '미지급금', '유동부채'), p_cp,
          CASE p_kind WHEN 'outsourcing' THEN '외주용역비 지급' ELSE p_kind END, NULL, p_kind,
          (SELECT id FROM cash_line_groups WHERE tenant_id = p_tenant AND system_key = 'labor'))
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- 칸 하나 = 그 칸 통로 합계. p_strict = 확정된 날 칸이 바뀌어야 하면 에러 (기본). false = 조용히 건너뜀 (처음 옮겨 담을 때만)
CREATE OR REPLACE FUNCTION cash_posting_write_cell(p_tenant UUID, p_kind TEXT, p_cp UUID, p_date DATE, p_strict BOOLEAN DEFAULT true)
RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE v_line UUID; v_amt BIGINT; v_cur BIGINT;
BEGIN
  IF p_cp IS NULL OR p_date IS NULL THEN RETURN; END IF;
  SELECT COALESCE(SUM(amount), 0) INTO v_amt FROM cash_postings
   WHERE tenant_id = p_tenant AND kind = p_kind AND counterparty_id = p_cp AND pay_on = p_date;
  SELECT id INTO v_line FROM cash_line_items
   WHERE tenant_id = p_tenant AND kind = p_kind AND counterparty_id = p_cp AND is_active;
  IF v_line IS NULL THEN
    IF v_amt = 0 THEN RETURN; END IF;
    v_line := auto_line_for(p_tenant, p_kind, p_cp);
  END IF;
  SELECT amount INTO v_cur FROM cash_entries WHERE line_item_id = v_line AND txn_date = p_date;
  IF COALESCE(v_cur, 0) = v_amt THEN RETURN; END IF;
  IF cash_day_is_closed(v_line, p_date) THEN
    IF p_strict THEN
      RAISE EXCEPTION '입출금 %는 확정된 날이라 바꿀 수 없습니다 (이미 보낸 돈) — 입출금에서 그날 [확정]을 풀고 다시 해 주세요', p_date;
    END IF;
    RETURN;
  END IF;
  PERFORM set_config('app.linked_write', 'on', true);
  IF v_amt = 0 THEN
    DELETE FROM cash_entries WHERE line_item_id = v_line AND txn_date = p_date;
  ELSE
    INSERT INTO cash_entries (tenant_id, line_item_id, txn_date, amount)
    VALUES (p_tenant, v_line, p_date, v_amt)
    ON CONFLICT (line_item_id, txn_date) DO UPDATE SET amount = EXCLUDED.amount, updated_at = now();
  END IF;
  PERFORM set_config('app.linked_write', 'off', true);
END $$;

-- 원천 기록 하나 → 통로 한 줄 (넣기·바꾸기·지우기). 예전 칸과 새 칸을 둘 다 다시 씀
CREATE OR REPLACE FUNCTION cash_posting_set(p_kind TEXT, p_source UUID, p_tenant UUID, p_cp UUID, p_pay_on DATE,
                                            p_amount BIGINT, p_memo TEXT, p_strict BOOLEAN DEFAULT true)
RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE v_old_cp UUID; v_old_on DATE;
BEGIN
  SELECT counterparty_id, pay_on INTO v_old_cp, v_old_on FROM cash_postings WHERE kind = p_kind AND source_id = p_source;
  IF p_cp IS NULL OR p_pay_on IS NULL OR COALESCE(p_amount, 0) <= 0 THEN
    DELETE FROM cash_postings WHERE kind = p_kind AND source_id = p_source;
  ELSE
    INSERT INTO cash_postings (tenant_id, kind, source_id, counterparty_id, pay_on, amount, memo)
    VALUES (p_tenant, p_kind, p_source, p_cp, p_pay_on, p_amount, p_memo)
    ON CONFLICT (kind, source_id) DO UPDATE
      SET counterparty_id = EXCLUDED.counterparty_id, pay_on = EXCLUDED.pay_on, amount = EXCLUDED.amount,
          memo = EXCLUDED.memo, updated_at = now();
  END IF;
  IF v_old_cp IS NOT NULL THEN PERFORM cash_posting_write_cell(p_tenant, p_kind, v_old_cp, v_old_on, p_strict); END IF;
  IF p_cp IS NOT NULL AND p_pay_on IS NOT NULL THEN PERFORM cash_posting_write_cell(p_tenant, p_kind, p_cp, p_pay_on, p_strict); END IF;
END $$;

-- 입출금 자동 칸 직접 입력 막기 — 278 상품매입 가드를 자동 줄 전부로
CREATE OR REPLACE FUNCTION cash_entries_guard_purchase() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  v_line UUID := CASE WHEN TG_OP = 'DELETE' THEN OLD.line_item_id ELSE NEW.line_item_id END;
  v_kind TEXT;
BEGIN
  SELECT kind INTO v_kind FROM cash_line_items WHERE id = v_line;   -- 줄이 이미 없으면(FK CASCADE) NULL → 통과
  IF v_kind = 'purchase' AND COALESCE(current_setting('app.purchase_write', true), 'off') <> 'on' THEN
    RAISE EXCEPTION '상품매입 칸은 직접 고칠 수 없습니다 — 칸을 눌러 입고 건에서 미루기·단가 수정을 해 주세요';
  END IF;
  IF v_kind IS NOT NULL AND v_kind <> 'purchase' AND COALESCE(current_setting('app.linked_write', true), 'off') <> 'on' THEN
    RAISE EXCEPTION '자동 칸은 직접 고칠 수 없습니다 — 칸을 눌러 원래 기록(외주용역비 등)에서 고쳐 주세요';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

-- ── 5. 외주 = 촬영일 발생 + 송금일 ──
ALTER TABLE outsourcing_payments ADD COLUMN IF NOT EXISTS paid_on DATE;
COMMENT ON COLUMN outsourcing_payments.pay_date IS '촬영일 = 발생일 (외주용역비/예수금+미지급금 전표 날짜)';
COMMENT ON COLUMN outsourcing_payments.paid_on  IS '송금일 = 입출금 칸 날짜 (미지급금/보통예금). 기본 촬영일 (286)';
UPDATE outsourcing_payments SET paid_on = pay_date WHERE paid_on IS NULL;

CREATE OR REPLACE FUNCTION outsourcing_payments_paid_on() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.paid_on IS NULL THEN NEW.paid_on := NEW.pay_date; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_outsourcing_payments_paid_on ON outsourcing_payments;
CREATE TRIGGER trg_outsourcing_payments_paid_on BEFORE INSERT OR UPDATE ON outsourcing_payments
FOR EACH ROW EXECUTE FUNCTION outsourcing_payments_paid_on();
ALTER TABLE outsourcing_payments ALTER COLUMN paid_on SET NOT NULL;

CREATE OR REPLACE FUNCTION outsourcing_cash_sync(p outsourcing_payments, p_strict BOOLEAN DEFAULT true) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE v_cp UUID; v_name TEXT;
BEGIN
  SELECT counterparty_id, name INTO v_cp, v_name FROM models WHERE id = p.model_id;
  IF v_cp IS NULL THEN
    RAISE EXCEPTION '모델 "%"에 돈 받을 거래처가 없습니다 — 외주용역비 탭 아래 모델 목록에서 거래처를 연결해 주세요', v_name;
  END IF;
  PERFORM cash_posting_set('outsourcing', p.id, p.tenant_id, v_cp, p.paid_on, p.net,
                           '외주 · ' || v_name || ' · ' || to_char(p.pay_date, 'MM/DD') || ' 촬영' || COALESCE(' · ' || p.memo, ''), p_strict);
END $$;

CREATE OR REPLACE FUNCTION outsourcing_payments_cash() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM cash_posting_set('outsourcing', OLD.id, OLD.tenant_id, NULL, NULL, 0, NULL, true);
    RETURN OLD;
  END IF;
  PERFORM outsourcing_cash_sync(NEW, true);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_outsourcing_payments_cash ON outsourcing_payments;
CREATE TRIGGER trg_outsourcing_payments_cash AFTER INSERT OR UPDATE OR DELETE ON outsourcing_payments
FOR EACH ROW EXECUTE FUNCTION outsourcing_payments_cash();

-- 모델 거래처·이름이 바뀌면 그 사람 통로도 다시 (돈 받는 사람이 바뀜)
CREATE OR REPLACE FUNCTION models_outsourcing_cash() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE p outsourcing_payments%ROWTYPE;
BEGIN
  IF NEW.counterparty_id IS DISTINCT FROM OLD.counterparty_id OR NEW.name IS DISTINCT FROM OLD.name THEN
    FOR p IN SELECT * FROM outsourcing_payments WHERE model_id = NEW.id LOOP
      PERFORM outsourcing_cash_sync(p, true);
    END LOOP;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_models_outsourcing_cash ON models;
CREATE TRIGGER trg_models_outsourcing_cash AFTER UPDATE ON models
FOR EACH ROW EXECUTE FUNCTION models_outsourcing_cash();

-- 외주 목록에 송금일 (반환 칸이 바뀌어 지우고 다시 만듦 — 264 의 legal_name 그대로 + paid_on)
DROP FUNCTION IF EXISTS outsourcing_month(DATE);
CREATE FUNCTION outsourcing_month(p_month DATE)
RETURNS TABLE (id UUID, pay_date DATE, model_id UUID, name TEXT, national_id_mask TEXT, income_code TEXT,
               gross BIGINT, income_tax BIGINT, local_tax BIGINT, net BIGINT, memo TEXT, counterparty TEXT, legal_name TEXT, paid_on DATE)
LANGUAGE sql STABLE AS $$
  SELECT p.id, p.pay_date, m.id, m.name, m.national_id_mask, m.income_code, p.gross, p.income_tax, p.local_tax, p.net, p.memo, c.name,
         COALESCE(NULLIF(m.legal_name, ''), m.name), p.paid_on
    FROM outsourcing_payments p
    JOIN models m ON m.id = p.model_id
    LEFT JOIN counterparties c ON c.id = m.counterparty_id
   WHERE p.tenant_id = current_tenant_id()
     AND p.pay_date >= date_trunc('month', p_month)::date
     AND p.pay_date < (date_trunc('month', p_month) + INTERVAL '1 month')::date
   ORDER BY p.pay_date, m.name
$$;

-- ── 6. 화면 RPC ──
-- 자동 칸 하나의 통로 목록 (원천 내용 포함)
CREATE OR REPLACE FUNCTION cash_postings_cell(p_kind TEXT, p_cp UUID, p_pay_on DATE)
RETURNS TABLE (id UUID, source_id UUID, amount BIGINT, memo TEXT, source_date DATE, person TEXT, gross BIGINT, tax BIGINT)
LANGUAGE sql STABLE AS $$
  SELECT cp.id, cp.source_id, cp.amount, cp.memo, o.pay_date, m.name, o.gross, o.income_tax + o.local_tax
    FROM cash_postings cp
    LEFT JOIN outsourcing_payments o ON cp.kind = 'outsourcing' AND o.id = cp.source_id
    LEFT JOIN models m ON m.id = o.model_id
   WHERE cp.tenant_id = current_tenant_id() AND cp.kind = p_kind AND cp.counterparty_id = p_cp AND cp.pay_on = p_pay_on
   ORDER BY o.pay_date, cp.created_at
$$;

-- 송금일 옮기기 (원천의 송금일을 바꿈 → 트리거가 칸 둘 다 다시 씀, 확정일이면 막힘)
CREATE OR REPLACE FUNCTION cash_posting_move(p_kind TEXT, p_source UUID, p_to DATE) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE v_tenant UUID := current_tenant_id();
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  IF p_to IS NULL THEN RAISE EXCEPTION '날짜가 없습니다'; END IF;
  IF p_kind = 'outsourcing' THEN
    UPDATE outsourcing_payments SET paid_on = p_to WHERE id = p_source AND tenant_id = v_tenant;
    IF NOT FOUND THEN RAISE EXCEPTION '외주 지급 기록을 찾을 수 없습니다 — 새로고침해 주세요'; END IF;
  ELSE
    RAISE EXCEPTION '옮길 수 없는 종류입니다: %', p_kind;
  END IF;
END $$;

-- 칸 다시 맞추기 (확정 풀고 누름 — 처음 옮겨 담을 때 확정일이라 못 쓴 칸 등)
CREATE OR REPLACE FUNCTION cash_posting_resync_cell(p_kind TEXT, p_cp UUID, p_pay_on DATE) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE v_tenant UUID := current_tenant_id();
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  IF NOT EXISTS (SELECT 1 FROM counterparties WHERE id = p_cp AND tenant_id = v_tenant) THEN RAISE EXCEPTION '거래처를 찾을 수 없습니다'; END IF;
  PERFORM cash_posting_write_cell(v_tenant, p_kind, p_cp, p_pay_on, true);
END $$;

-- ── 7. 기존 외주 기록 옮겨 담기 (확정된 날 칸은 안 건드림) ──
DO $$
DECLARE p outsourcing_payments%ROWTYPE; v_cp UUID;
BEGIN
  FOR p IN SELECT * FROM outsourcing_payments LOOP
    SELECT counterparty_id INTO v_cp FROM models WHERE id = p.model_id;
    IF v_cp IS NULL THEN
      RAISE NOTICE '거래처 없는 모델의 외주 기록 % — 건너뜀', p.id;
      CONTINUE;
    END IF;
    PERFORM outsourcing_cash_sync(p, false);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON cash_postings TO authenticated;
GRANT EXECUTE ON FUNCTION outsourcing_month(DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION cash_postings_cell(TEXT, UUID, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION cash_posting_move(TEXT, UUID, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION cash_posting_resync_cell(TEXT, UUID, DATE) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;

-- 확인
-- groups: 출금 = 상품매입(1) · 인건비·세금(2) · 판관비(3)
SELECT direction, name, system_key, sort_order FROM cash_line_groups WHERE system_key IS NOT NULL ORDER BY tenant_id, direction, sort_order;
-- 외주 기록 수 = 통로 수 (거래처 없는 모델 기록 빼고)
SELECT (SELECT count(*) FROM outsourcing_payments) AS outsourcing, (SELECT count(*) FROM cash_postings WHERE kind = 'outsourcing') AS postings;
-- 통로 합계와 다른 자동 칸 (확정된 날이라 못 쓴 칸) — 입출금에서 칸 눌러 확인
SELECT p.pay_on, c.name, SUM(p.amount) AS posting, COALESCE(MAX(e.amount), 0) AS cell
  FROM cash_postings p JOIN counterparties c ON c.id = p.counterparty_id
  LEFT JOIN cash_line_items l ON l.kind = p.kind AND l.counterparty_id = p.counterparty_id AND l.is_active
  LEFT JOIN cash_entries e ON e.line_item_id = l.id AND e.txn_date = p.pay_on
 GROUP BY p.pay_on, c.name HAVING SUM(p.amount) <> COALESCE(MAX(e.amount), 0);
