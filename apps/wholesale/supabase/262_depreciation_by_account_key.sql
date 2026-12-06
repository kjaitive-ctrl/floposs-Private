-- ============================================================
-- 262: 감가상각 계정을 이름이 아니라 고유키(system_key)로 — 원칙: 모든 연결은 고유 ID/키
--
-- 작성: 2026-12-06
-- 사장: "계정 고유코드로 엮는다. 하나만 바뀌면 연관된 데 다 적용 (입출금-회계-세부설정(감가))"
-- 259·260 은 '감가상각비'·'감가상각누계액' 을 이름으로 찾았음 → 이름을 바꾸면 새 계정이 또 생기는 구멍
-- 바로잡음
--   - accounts.system_key 에 'depreciation_expense'(감가상각비) · 'accumulated_depreciation'(감가상각누계액) 추가
--   - ensure_key_account(매장, 키, 처음 이름, 구분): 키로 찾음. 키 붙은 게 없을 때만 같은 이름의 기존 계정을 "한 번" 데려와 키를 붙임, 없으면 만듦
--     → 그 뒤로는 이름을 바꿔도 같은 계정 (설정 탭에서 이름 잠금)
--   - 감가상각 대상 자산 계정 = accounts.depreciable (비품·차량운반구·건물 등). 전표에서 고를 때 이 표시로 거름 (이름으로 빼던 것 없앰)
--   - 고정자산은 자산 계정(account_id)에 연결. 직접 등록한 자산도 계정을 고름
-- 이미 만든 감가상각 전표는 같은 계정(id)이라 숫자 그대로
-- ============================================================

BEGIN;

ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_system_key_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_system_key_check
  CHECK (system_key IN ('cash', 'vat_input', 'vat_output', 'inventory', 'depreciation_expense', 'accumulated_depreciation'));

-- 키로 찾기 (없으면 같은 이름 계정을 한 번 데려오거나 새로 만듦)
CREATE OR REPLACE FUNCTION ensure_key_account(p_tenant UUID, p_key TEXT, p_name TEXT, p_gubun TEXT) RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE v_id UUID;
BEGIN
  SELECT id INTO v_id FROM accounts WHERE tenant_id = p_tenant AND system_key = p_key;
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  SELECT id INTO v_id FROM accounts WHERE tenant_id = p_tenant AND name = p_name AND system_key IS NULL ORDER BY is_active DESC, code LIMIT 1;
  IF v_id IS NOT NULL THEN
    UPDATE accounts SET system_key = p_key, is_active = true, updated_at = now() WHERE id = v_id;
    RETURN v_id;
  END IF;
  INSERT INTO accounts (tenant_id, name, gubun, system_key) VALUES (p_tenant, p_name, p_gubun, p_key) RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- 지금 있는 매장마다 키 붙이기 (감가상각 전표가 쓰던 바로 그 계정이 데려와짐)
SELECT ensure_key_account(t.id, 'depreciation_expense', '감가상각비', '판관비'),
       ensure_key_account(t.id, 'accumulated_depreciation', '감가상각누계액', '비유동자산')
  FROM tenants t WHERE EXISTS (SELECT 1 FROM accounts a WHERE a.tenant_id = t.id);

-- 감가상각 대상 자산 계정 표시 — 처음 한 번만 표준 계정에 켬, 그 뒤엔 설정 탭에서 켜고 끔
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS depreciable BOOLEAN NOT NULL DEFAULT false;
UPDATE accounts SET depreciable = true
 WHERE gubun = '비유동자산' AND system_key IS NULL AND NOT depreciable
   AND name IN ('비품', '차량운반구', '건물', '구축물', '기계장치', '공구와기구', '시설장치', '공구기구');

-- 이미 등록한 고정자산 중 계정이 비어 있으면 → 비품(대상 표시된 계정)으로
UPDATE fixed_assets f SET account_id = (
  SELECT a.id FROM accounts a WHERE a.tenant_id = f.tenant_id AND a.depreciable AND a.is_active ORDER BY a.code LIMIT 1)
 WHERE f.account_id IS NULL;

-- 감가상각 전표 — 계정은 키로
CREATE OR REPLACE FUNCTION depreciation_post_asset(p_asset UUID) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
  a       fixed_assets%ROWTYPE;
  s       RECORD;
  v_exp   UUID;
  v_accum UUID;
  v_je    UUID;
  v_day   DATE;
  v_n     INT := 0;
BEGIN
  SELECT * INTO a FROM fixed_assets WHERE id = p_asset;
  IF NOT FOUND THEN RETURN 0; END IF;
  FOR s IN SELECT * FROM depreciation_schedule(p_asset) WHERE month <= depreciation_last_due_month() ORDER BY month LOOP
    v_day := (s.month + INTERVAL '1 month' - INTERVAL '1 day')::date;
    CONTINUE WHEN EXISTS (SELECT 1 FROM journal_entries WHERE source_asset_id = a.id AND entry_date = v_day);
    IF v_exp IS NULL THEN
      v_exp   := ensure_key_account(a.tenant_id, 'depreciation_expense', '감가상각비', '판관비');
      v_accum := ensure_key_account(a.tenant_id, 'accumulated_depreciation', '감가상각누계액', '비유동자산');
    END IF;
    INSERT INTO journal_entries (tenant_id, entry_date, memo, source_asset_id)
    VALUES (a.tenant_id, v_day, '감가상각 · ' || a.name, a.id) RETURNING id INTO v_je;
    INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, debit_amount, credit_amount, sort_order) VALUES
      (v_je, a.tenant_id, v_day, v_exp,   s.amount, 0, 1),
      (v_je, a.tenant_id, v_day, v_accum, 0, s.amount, 2);
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END $$;

-- 전표에서 고르기 — 감가상각 대상 계정(depreciable)의 차변 줄만 (이름으로 빼던 것 없앰)
CREATE OR REPLACE FUNCTION depreciation_candidates()
RETURNS TABLE (journal_line_id UUID, entry_no INT, entry_date DATE, account_id UUID, account_name TEXT,
               amount BIGINT, counterparty TEXT, memo TEXT)
LANGUAGE sql STABLE AS $$
  SELECT l.id, e.entry_no, e.entry_date, a.id, a.name, l.debit_amount, c.name,
         COALESCE(e.memo, li.memo)
    FROM journal_lines l
    JOIN journal_entries e ON e.id = l.entry_id
    JOIN accounts a ON a.id = l.account_id
    LEFT JOIN counterparties c ON c.id = l.counterparty_id
    LEFT JOIN cash_entries ce ON ce.id = e.source_cash_entry_id
    LEFT JOIN cash_line_items li ON li.id = ce.line_item_id
   WHERE l.tenant_id = current_tenant_id()
     AND l.debit_amount > 0
     AND a.depreciable
     AND e.source_asset_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM fixed_assets f WHERE f.source_journal_line_id = l.id)
   ORDER BY e.entry_date DESC, e.entry_no DESC
   LIMIT 500
$$;
GRANT EXECUTE ON FUNCTION depreciation_candidates() TO authenticated;

-- 자산 목록에 계정 id 도 (화면 [수정] 에서 계정을 id 로 고름). 계산은 261 과 같음
DROP FUNCTION IF EXISTS depreciation_asset_list(DATE);
CREATE OR REPLACE FUNCTION depreciation_asset_list(p_as_of DATE)
RETURNS TABLE (id UUID, name TEXT, asset_type TEXT, account_name TEXT, acquired_date DATE, cost BIGINT,
               useful_life_years INT, method TEXT, opening_accumulated BIGINT, opening_through DATE,
               source_journal_line_id UUID, memo TEXT,
               end_month DATE, accumulated BIGINT, book_value BIGINT, year_amount BIGINT, last_amount BIGINT,
               start_month DATE, model_number TEXT, serial_number TEXT, account_id UUID)
LANGUAGE sql STABLE AS $$
  SELECT f.id, f.name, f.asset_type, a.name, f.acquired_date, f.cost, f.useful_life_years, f.method,
         f.opening_accumulated, f.opening_through, f.source_journal_line_id, f.memo,
         sch.end_month,
         f.opening_accumulated + COALESCE(p.upto, 0),
         f.cost - f.opening_accumulated - COALESCE(p.upto, 0),
         COALESCE(p.this_year, 0),
         COALESCE(sch.this_month, 0),
         f.start_month, f.model_number, f.serial_number, f.account_id
    FROM fixed_assets f
    LEFT JOIN accounts a ON a.id = f.account_id
    LEFT JOIN LATERAL (
      SELECT MAX(s.month) AS end_month,
             MAX(s.amount) FILTER (WHERE s.month = date_trunc('month', p_as_of)::date) AS this_month
        FROM depreciation_schedule(f.id) s
    ) sch ON true
    LEFT JOIN LATERAL (
      SELECT SUM(l.debit_amount) FILTER (WHERE e.entry_date <= p_as_of)                                   AS upto,
             SUM(l.debit_amount) FILTER (WHERE e.entry_date <= p_as_of
                                          AND date_trunc('year', e.entry_date) = date_trunc('year', p_as_of)) AS this_year
        FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id AND l.debit_amount > 0
       WHERE e.source_asset_id = f.id
    ) p ON true
   WHERE f.tenant_id = current_tenant_id()
   ORDER BY f.acquired_date DESC, f.name
$$;
GRANT EXECUTE ON FUNCTION depreciation_asset_list(DATE) TO authenticated;

-- 이름으로 찾던 함수는 더 안 씀
DROP FUNCTION IF EXISTS ensure_named_account(UUID, TEXT, TEXT);

COMMIT;

-- 확인: 키 붙은 감가상각 계정 2개, 대상 표시된 자산 계정, 고정자산 계정 연결
SELECT a.code, a.name, a.system_key FROM accounts a WHERE a.system_key IN ('depreciation_expense', 'accumulated_depreciation') ORDER BY a.tenant_id, a.code;
SELECT a.code, a.name FROM accounts a WHERE a.depreciable ORDER BY a.tenant_id, a.code;
SELECT f.name, a.name AS account FROM fixed_assets f LEFT JOIN accounts a ON a.id = f.account_id;
