-- ============================================================
-- 256: 회계 입출금·주문 연동 정합성 (점검 12-04 결과 수정)
--
-- 작성: 2026-12-04
-- 사장 지시: 입출금·주문 연동부터 확실하게. 잔액은 DB 가 계산 (1000행 한도로 틀어지면 안 됨).
--   1/1 베타 종료 후 시작 → 자동 기입 시작일은 SQL 이 아니라 설정값으로.
-- 고치는 것
--   A. 잔액·일별 입출금 합계 = DB 계산 (cash_month_summary, cash_opening_balance). 지운 줄 숫자도 포함(통장 사실 그대로)
--   B. 입고 자동 기입 시작일 = accounting_settings.purchase_sync_from (매장별, 화면에서 바꿈. 기본 2027-01-01)
--   C. 재고자산 계정을 이름이 아니라 system_key='inventory' 로 찾음 (이름 바꿔도 안 깨짐)
--   D. 줄의 계정·거래처·부가세·통장을 바꾸면 전표만 다시 만듦 — 칸(cash_entries)을 건드리지 않아 확정일 잠금에 안 막힘
--   E. 전표번호 = 매장별 카운터(행 잠금)로 발급 → 동시 저장에도 안 겹침. 칸을 고쳐도 전표 번호는 그대로(줄만 다시)
--   F. 회계 거래처 이름을 바꾸면 연결된 주문 줄 거래처 이름도 같이 → 다음 주문에서 옛 이름으로 거래처가 또 안 생김
--   G. 줄 순서(sort_order) = DB 가 매김 (브라우저 max+1 계산 제거)
--   H. 대량이체 엑셀 = DB 에 저장된 그날 상품매입 칸에서 바로 (화면 값 아님)
--   I. 수동 전표 = 로그인 매장만, 계정이 그 매장 것인지·음수 아닌지 검사
-- ============================================================

BEGIN;

CREATE OR REPLACE FUNCTION current_tenant_id() RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(auth.jwt() -> 'app_metadata' ->> 'tenant_id', '')::uuid
$$;

-- ── B. 매장별 회계 설정 ──
CREATE TABLE IF NOT EXISTS accounting_settings (
  tenant_id          UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  purchase_sync_from DATE NOT NULL DEFAULT DATE '2027-01-01',   -- 이 날 이후 입고만 회계 상품매입에 자동 기입
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE accounting_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON accounting_settings;
CREATE POLICY tenant_only ON accounting_settings FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
-- 이미 회계를 쓰는 매장은 지금 시험 중인 날짜(12/4)를 그대로 — 1/1 에 화면에서 바꾸면 됨
INSERT INTO accounting_settings (tenant_id, purchase_sync_from)
SELECT DISTINCT tenant_id, DATE '2026-12-04' FROM bank_accounts
ON CONFLICT (tenant_id) DO NOTHING;

CREATE OR REPLACE FUNCTION po_purchase_sync_from(p_tenant UUID) RETURNS DATE
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT purchase_sync_from FROM accounting_settings WHERE tenant_id = p_tenant), DATE '2027-01-01')
$$;

-- ── C. 재고자산 계정 = system_key 'inventory' ──
ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_system_key_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_system_key_check
  CHECK (system_key IN ('cash', 'vat_input', 'vat_output', 'inventory'));

CREATE OR REPLACE FUNCTION ensure_inventory_account(p_tenant UUID) RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE v_id UUID;
BEGIN
  SELECT id INTO v_id FROM accounts WHERE tenant_id = p_tenant AND system_key = 'inventory';
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  SELECT id INTO v_id FROM accounts WHERE tenant_id = p_tenant AND name = '재고자산' ORDER BY is_active DESC LIMIT 1;
  IF v_id IS NOT NULL THEN
    UPDATE accounts SET system_key = 'inventory', is_active = true, updated_at = now() WHERE id = v_id;
    RETURN v_id;
  END IF;
  INSERT INTO accounts (tenant_id, name, gubun, system_key) VALUES (p_tenant, '재고자산', '유동자산', 'inventory')
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
SELECT ensure_inventory_account(t.tenant_id) FROM (SELECT DISTINCT tenant_id FROM bank_accounts) t;

-- 상품매입 줄 (없으면 만듦) — 계정은 system_key 로, 순서는 G 트리거가
CREATE OR REPLACE FUNCTION purchase_line_for(p_tenant UUID, p_cp UUID) RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE v_id UUID;
BEGIN
  SELECT id INTO v_id FROM cash_line_items
   WHERE tenant_id = p_tenant AND counterparty_id = p_cp AND kind = 'purchase' AND is_active;
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  INSERT INTO cash_line_items (tenant_id, direction, account_id, counterparty_id, memo, vat_type, kind)
  VALUES (p_tenant, 'out', ensure_inventory_account(p_tenant), p_cp, '상품매입', '과세', 'purchase')
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- 입고 → 상품매입 다시 맞춤 (253 과 같고 시작일만 매장 설정에서)
CREATE OR REPLACE FUNCTION po_purchase_resync(p_tenant UUID, p_cp UUID, p_date DATE) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE
  v_new  BIGINT;
  v_old  BIGINT;
  v_cur  BIGINT;
  v_line UUID;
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

  IF v_cur = v_old AND NOT cash_day_is_closed(v_line, p_date) THEN
    IF v_new = 0 THEN
      DELETE FROM cash_entries WHERE line_item_id = v_line AND txn_date = p_date;
    ELSE
      INSERT INTO cash_entries (tenant_id, line_item_id, txn_date, amount)
      VALUES (p_tenant, v_line, p_date, v_new)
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

-- ── E. 전표번호 카운터 ──
CREATE TABLE IF NOT EXISTS journal_counters (
  tenant_id UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  last_no   INT NOT NULL
);
ALTER TABLE journal_counters ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON journal_counters;
CREATE POLICY tenant_only ON journal_counters FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
INSERT INTO journal_counters (tenant_id, last_no)
SELECT tenant_id, MAX(entry_no) FROM journal_entries GROUP BY tenant_id
ON CONFLICT (tenant_id) DO UPDATE SET last_no = GREATEST(journal_counters.last_no, EXCLUDED.last_no);

CREATE OR REPLACE FUNCTION set_journal_entry_no() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.entry_no IS NULL THEN
    INSERT INTO journal_counters (tenant_id, last_no) VALUES (NEW.tenant_id, 1)
    ON CONFLICT (tenant_id) DO UPDATE SET last_no = journal_counters.last_no + 1   -- 행 잠금 → 동시 저장에도 안 겹침
    RETURNING last_no INTO NEW.entry_no;
  END IF;
  RETURN NEW;
END $$;

-- ── D·E. 칸 하나의 전표 만들기 — 전표(번호)는 그대로 두고 줄만 다시. 칸은 건드리지 않음 ──
CREATE OR REPLACE FUNCTION journal_build_for_entry(p_entry UUID) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE
  e          cash_entries%ROWTYPE;
  v_li       RECORD;
  v_je       UUID;
  v_cash_acc UUID;
  v_vat_acc  UUID;
  v_amt      BIGINT;
  v_dir      TEXT;
  v_supply   BIGINT;
  v_vat      BIGINT;
BEGIN
  SELECT * INTO e FROM cash_entries WHERE id = p_entry;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT account_id, counterparty_id, direction, vat_type, bank_account_id INTO v_li FROM cash_line_items WHERE id = e.line_item_id;
  SELECT id INTO v_je FROM journal_entries WHERE source_cash_entry_id = e.id;

  IF v_li.account_id IS NULL THEN   -- 계정 미배정이면 전표 없음 (불완전 전표 방지)
    IF v_je IS NOT NULL THEN DELETE FROM journal_entries WHERE id = v_je; END IF;
    RETURN;
  END IF;

  IF v_je IS NULL THEN
    INSERT INTO journal_entries (tenant_id, entry_date, source_cash_entry_id) VALUES (e.tenant_id, e.txn_date, e.id)
    RETURNING id INTO v_je;
  ELSE
    UPDATE journal_entries SET entry_date = e.txn_date WHERE id = v_je;
    DELETE FROM journal_lines WHERE entry_id = v_je;
  END IF;

  v_amt := ABS(e.amount);
  v_dir := CASE WHEN e.amount < 0 THEN (CASE v_li.direction WHEN 'out' THEN 'in' ELSE 'out' END) ELSE v_li.direction END;
  SELECT gl_account_id INTO v_cash_acc FROM bank_accounts WHERE id = v_li.bank_account_id;
  v_cash_acc := COALESCE(v_cash_acc, ensure_cash_account(e.tenant_id));

  IF v_li.vat_type = '과세' THEN
    v_supply := ROUND(v_amt / 1.1)::BIGINT;
    v_vat := v_amt - v_supply;
    v_vat_acc := ensure_vat_account(e.tenant_id, v_dir);
    IF v_dir = 'out' THEN
      INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order) VALUES
        (v_je, e.tenant_id, e.txn_date, v_li.account_id, v_li.counterparty_id, v_supply, 0, 1),
        (v_je, e.tenant_id, e.txn_date, v_vat_acc, v_li.counterparty_id, v_vat, 0, 2),
        (v_je, e.tenant_id, e.txn_date, v_cash_acc, v_li.counterparty_id, 0, v_amt, 3);
    ELSE
      INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order) VALUES
        (v_je, e.tenant_id, e.txn_date, v_cash_acc, v_li.counterparty_id, v_amt, 0, 1),
        (v_je, e.tenant_id, e.txn_date, v_li.account_id, v_li.counterparty_id, 0, v_supply, 2),
        (v_je, e.tenant_id, e.txn_date, v_vat_acc, v_li.counterparty_id, 0, v_vat, 3);
    END IF;
  ELSIF v_dir = 'out' THEN
    INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order) VALUES
      (v_je, e.tenant_id, e.txn_date, v_li.account_id, v_li.counterparty_id, v_amt, 0, 1),
      (v_je, e.tenant_id, e.txn_date, v_cash_acc, v_li.counterparty_id, 0, v_amt, 2);
  ELSE
    INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order) VALUES
      (v_je, e.tenant_id, e.txn_date, v_cash_acc, v_li.counterparty_id, v_amt, 0, 1),
      (v_je, e.tenant_id, e.txn_date, v_li.account_id, v_li.counterparty_id, 0, v_amt, 2);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION sync_journal_for_cash_entry() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM journal_build_for_entry(NEW.id);
  RETURN NEW;
END $$;

-- 줄의 계정·거래처·부가세·통장·방향이 바뀌면 그 줄 칸들의 전표만 다시 (칸 UPDATE 없음 → 확정일에도 됨)
CREATE OR REPLACE FUNCTION resync_journal_for_line_item() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE r RECORD;
BEGIN
  IF NEW.account_id IS DISTINCT FROM OLD.account_id
     OR NEW.counterparty_id IS DISTINCT FROM OLD.counterparty_id
     OR NEW.vat_type IS DISTINCT FROM OLD.vat_type
     OR NEW.bank_account_id IS DISTINCT FROM OLD.bank_account_id
     OR NEW.direction IS DISTINCT FROM OLD.direction THEN
    FOR r IN SELECT id FROM cash_entries WHERE line_item_id = NEW.id LOOP
      PERFORM journal_build_for_entry(r.id);
    END LOOP;
  END IF;
  RETURN NEW;
END $$;

-- ── F. 회계 거래처 이름을 바꾸면 연결된 주문 줄 거래처 이름도 ──
CREATE OR REPLACE FUNCTION counterparties_sync_order_names() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE purchase_order_items SET supplier_name = NEW.name, updated_at = now()
   WHERE counterparty_id = NEW.id AND supplier_name IS DISTINCT FROM NEW.name;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_counterparties_sync_order_names ON counterparties;
CREATE TRIGGER trg_counterparties_sync_order_names
  AFTER UPDATE OF name ON counterparties
  FOR EACH ROW WHEN (OLD.name IS DISTINCT FROM NEW.name)
  EXECUTE FUNCTION counterparties_sync_order_names();

-- ── G. 줄 순서는 DB 가 (0 이면 맨 뒤로) ──
CREATE OR REPLACE FUNCTION cash_line_items_default_sort() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF COALESCE(NEW.sort_order, 0) = 0 THEN
    PERFORM pg_advisory_xact_lock(hashtext(NEW.tenant_id::text || ':cash_line_sort'));
    SELECT COALESCE(MAX(sort_order), 0) + 1 INTO NEW.sort_order FROM cash_line_items WHERE tenant_id = NEW.tenant_id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_cash_line_items_default_sort ON cash_line_items;
CREATE TRIGGER trg_cash_line_items_default_sort
  BEFORE INSERT ON cash_line_items FOR EACH ROW EXECUTE FUNCTION cash_line_items_default_sort();

CREATE OR REPLACE FUNCTION cash_forecast_lines_default_sort() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF COALESCE(NEW.sort_order, 0) = 0 THEN
    SELECT COALESCE(MAX(sort_order), 0) + 1 INTO NEW.sort_order FROM cash_forecast_lines WHERE tenant_id = NEW.tenant_id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_cash_forecast_lines_default_sort ON cash_forecast_lines;
CREATE TRIGGER trg_cash_forecast_lines_default_sort
  BEFORE INSERT ON cash_forecast_lines FOR EACH ROW EXECUTE FUNCTION cash_forecast_lines_default_sort();
-- 예전 화면이 넣은 큰 순서값(시각 기반)을 1,2,3… 으로 정리
UPDATE cash_forecast_lines f SET sort_order = r.rn
  FROM (SELECT id, row_number() OVER (PARTITION BY tenant_id ORDER BY sort_order, created_at) AS rn FROM cash_forecast_lines) r
 WHERE f.id = r.id;

-- ── A. 잔액·일별 합계 = DB 계산 (행 수 한도와 무관) ──
-- 통장 하나의 기간 순증감(입금 − 출금). 지운 줄(is_active=false)의 숫자도 포함 — 통장에서 실제로 움직인 돈이라서
CREATE OR REPLACE FUNCTION cash_net(p_bank UUID, p_from DATE, p_to DATE) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(SUM(CASE WHEN l.direction = 'in' THEN e.amount ELSE -e.amount END), 0)::BIGINT
    FROM cash_entries e JOIN cash_line_items l ON l.id = e.line_item_id
   WHERE l.bank_account_id = p_bank AND e.txn_date BETWEEN p_from AND p_to
$$;

-- p_from 날 아침(그 전날 마감) 잔액. 기준잔액 = 기준일 마감 잔액. 기준잔액 없으면 NULL
CREATE OR REPLACE FUNCTION cash_opening_balance(p_bank UUID, p_from DATE) RETURNS BIGINT
LANGUAGE plpgsql STABLE AS $$
DECLARE a RECORD;
BEGIN
  SELECT as_of_date, amount INTO a FROM cash_balance_anchors WHERE bank_account_id = p_bank;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF a.as_of_date >= p_from THEN
    RETURN a.amount - cash_net(p_bank, p_from, a.as_of_date);
  ELSE
    RETURN a.amount + cash_net(p_bank, a.as_of_date + 1, p_from - 1);
  END IF;
END $$;

-- 한 달(기간) 날짜별 입금·출금 합계 + 그날 아침 잔액. 화면의 입금/출금 제목 줄·기초/기말잔액이 이걸 씀
CREATE OR REPLACE FUNCTION cash_month_summary(p_bank UUID, p_from DATE, p_to DATE)
RETURNS TABLE (txn_date DATE, in_amount BIGINT, out_amount BIGINT)
LANGUAGE sql STABLE AS $$
  SELECT e.txn_date,
         COALESCE(SUM(e.amount) FILTER (WHERE l.direction = 'in'), 0)::BIGINT,
         COALESCE(SUM(e.amount) FILTER (WHERE l.direction = 'out'), 0)::BIGINT
    FROM cash_entries e JOIN cash_line_items l ON l.id = e.line_item_id
   WHERE l.bank_account_id = p_bank AND e.txn_date BETWEEN p_from AND p_to
   GROUP BY e.txn_date
$$;

-- ── H. 대량이체 엑셀 = DB 에 저장된 그날 상품매입 칸 ──
CREATE OR REPLACE FUNCTION purchase_transfer_rows(p_bank UUID, p_date DATE)
RETURNS TABLE (counterparty TEXT, bank_name TEXT, account_number TEXT, account_holder TEXT, amount BIGINT)
LANGUAGE sql STABLE AS $$
  SELECT c.name, c.bank_name, c.account_number, c.account_holder, e.amount
    FROM cash_entries e
    JOIN cash_line_items l ON l.id = e.line_item_id
    LEFT JOIN counterparties c ON c.id = l.counterparty_id
   WHERE l.bank_account_id = p_bank AND l.kind = 'purchase' AND e.txn_date = p_date AND e.amount > 0
   ORDER BY c.name
$$;

-- ── I. 수동 전표: 로그인 매장만, 계정은 그 매장 것, 금액은 0 이상 ──
CREATE OR REPLACE FUNCTION create_manual_journal_entry(
  p_tenant_id UUID,
  p_entry_date DATE,
  p_memo TEXT,
  p_lines JSONB
) RETURNS UUID AS $$
DECLARE
  v_entry_id   UUID;
  v_debit_sum  BIGINT;
  v_credit_sum BIGINT;
BEGIN
  IF p_tenant_id IS DISTINCT FROM current_tenant_id() THEN
    RAISE EXCEPTION '다른 매장 전표는 만들 수 없어요.';
  END IF;
  IF jsonb_array_length(p_lines) < 2 THEN
    RAISE EXCEPTION '전표는 최소 2줄 이상이어야 해요.';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_lines) l
              WHERE COALESCE((l->>'debit_amount')::BIGINT, 0) < 0 OR COALESCE((l->>'credit_amount')::BIGINT, 0) < 0) THEN
    RAISE EXCEPTION '금액은 0 이상이어야 해요.';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_lines) l
              WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = (l->>'account_id')::UUID AND a.tenant_id = p_tenant_id)) THEN
    RAISE EXCEPTION '이 매장 계정이 아닌 줄이 있어요.';
  END IF;
  SELECT COALESCE(SUM((l->>'debit_amount')::BIGINT), 0), COALESCE(SUM((l->>'credit_amount')::BIGINT), 0)
    INTO v_debit_sum, v_credit_sum
    FROM jsonb_array_elements(p_lines) l;
  IF v_debit_sum != v_credit_sum THEN
    RAISE EXCEPTION '차변 합(%)과 대변 합(%)이 일치하지 않아요.', v_debit_sum, v_credit_sum;
  END IF;
  IF v_debit_sum = 0 THEN
    RAISE EXCEPTION '금액이 비어있는 전표는 저장할 수 없어요.';
  END IF;

  INSERT INTO journal_entries (tenant_id, entry_date, memo)
  VALUES (p_tenant_id, p_entry_date, NULLIF(p_memo, ''))
  RETURNING id INTO v_entry_id;

  INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order)
  SELECT v_entry_id, p_tenant_id, p_entry_date,
         (l->>'account_id')::UUID,
         NULLIF(l->>'counterparty_id', '')::UUID,
         COALESCE((l->>'debit_amount')::BIGINT, 0),
         COALESCE((l->>'credit_amount')::BIGINT, 0),
         (ord - 1)::INT
    FROM jsonb_array_elements(p_lines) WITH ORDINALITY AS t(l, ord);

  RETURN v_entry_id;
END;
$$ LANGUAGE plpgsql;

GRANT EXECUTE ON FUNCTION cash_net(UUID, DATE, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION cash_opening_balance(UUID, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION cash_month_summary(UUID, DATE, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION purchase_transfer_rows(UUID, DATE) TO authenticated;

COMMIT;

-- 확인 1: 시작일 설정(12/04), 재고자산 계정 system_key
SELECT tenant_id, purchase_sync_from FROM accounting_settings;
SELECT name, system_key FROM accounts WHERE system_key = 'inventory';
-- 확인 2: 기본 통장 12/1 아침 잔액 — 12/4 마감 756,203 에서 12/1~12/4 순증감을 뺀 값
SELECT b.name, cash_opening_balance(b.id, DATE '2026-12-01') AS opening_1201,
       cash_net(b.id, DATE '2026-12-01', DATE '2026-12-04') AS net_1201_1204
  FROM bank_accounts b WHERE b.is_default;
-- 확인 3: 전표번호 카운터
SELECT tenant_id, last_no FROM journal_counters;
