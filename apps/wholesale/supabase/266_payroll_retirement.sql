-- ============================================================
-- 266: 급여 (급여구성·공제 항목, 월 급여대장 → 확정 시 말일 전표) + 퇴직급여 자동
--
-- 작성: 2026-12-06
-- 사장 결정
--   - 급여 = 매월 말일 전표: 급여(지급총액) / 예수금(공제 합계) + 미지급금(실지급액, 직원 거래처). 실제 이체는 다음 달 10일 → 통장 줄 "미지급금"
--   - 공제의 4대보험 본인분·소득세·지방세 = 4대보험·세금 탭 직원 설정 그대로 (같은 숫자 → 고지서 전표의 예수금과 맞물림)
--   - 항목(엑셀 지급대장 기준): 지급 = 기본급·식대(비과세 월 20만)·직책수당·격려금·기타지급 / 공제 = 국민연금·건강·장기요양·고용·소득세·지방세·소득세(환급)·지방세(환급)·기타공제
--   - 매월 반복 항목(기본급·식대·직책수당 등)은 지난달 줄에서 그대로 가져옴, 격려금 같은 건 그 달만
--   - 퇴직급여: 근속 1년이 넘으면 그 1년치를 "달마다" 한꺼번에 (급여 확정된 달마다 지급총액 ÷ 12, 그 달 말일), 1년 안 되면 0
--     임원(employees.is_executive)은 안 쌓음 (정관에 임원 퇴직금 규정 없음 — 사장)
--   - 급여 계정은 하나 (급여). 임원급여 분리는 나중에 필요하면
-- 계정은 모두 고유키: salaries · withholding · accrued_payable · retirement_expense(퇴직급여) · retirement_liability(퇴직급여충당부채)
-- ============================================================

BEGIN;

-- ── 1. 계정 고유키 ─────────────────────────────────────────
ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_system_key_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_system_key_check
  CHECK (system_key IN ('cash', 'vat_input', 'vat_output', 'inventory', 'depreciation_expense', 'accumulated_depreciation',
                        'withholding', 'accrued_payable', 'taxes_dues', 'welfare', 'outsourcing_expense', 'salaries',
                        'retirement_expense', 'retirement_liability'));
SELECT ensure_key_account(t.id, 'retirement_expense',   '퇴직급여',         '판관비'),
       ensure_key_account(t.id, 'retirement_liability', '퇴직급여충당부채', '비유동부채')
  FROM tenants t WHERE EXISTS (SELECT 1 FROM accounts a WHERE a.tenant_id = t.id);

-- ── 2. 직원 정보 (엑셀 지급대장 칸) ────────────────────────────
ALTER TABLE employees ADD COLUMN IF NOT EXISTS emp_no        TEXT;                         -- 사번
ALTER TABLE employees ADD COLUMN IF NOT EXISTS department    TEXT;                         -- 부서
-- 직급 = 표로 (이름 말고 id 로 연결). 직급별 기준보수는 나중에 입력
CREATE TABLE IF NOT EXISTS job_ranks (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL DEFAULT current_tenant_id() REFERENCES tenants(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  base_pay    BIGINT,                 -- 직급별 기준보수 (월, 비우면 없음)
  sort_order  INT NOT NULL DEFAULT 0,
  is_active   BOOLEAN NOT NULL DEFAULT true,
  memo        TEXT
);
ALTER TABLE job_ranks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON job_ranks;
CREATE POLICY tenant_only ON job_ranks FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
INSERT INTO job_ranks (tenant_id, name, sort_order)
SELECT t.id, v.name, v.ord FROM tenants t, (VALUES ('대표', 10), ('이사', 20)) AS v(name, ord)
 WHERE EXISTS (SELECT 1 FROM accounts a WHERE a.tenant_id = t.id)
   AND NOT EXISTS (SELECT 1 FROM job_ranks j WHERE j.tenant_id = t.id AND j.name = v.name);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS job_rank_id   UUID REFERENCES job_ranks(id) ON DELETE SET NULL;   -- 직급
ALTER TABLE employees ADD COLUMN IF NOT EXISTS job_title     TEXT;                         -- 직책
ALTER TABLE employees ADD COLUMN IF NOT EXISTS is_executive  BOOLEAN NOT NULL DEFAULT false; -- 임원 (퇴직급여 안 쌓음, 특수관계인이면 고용보험도 없음)
ALTER TABLE employees ADD COLUMN IF NOT EXISTS regular_hours NUMERIC(5,1) NOT NULL DEFAULT 209;  -- 월 정규근로시간 (명세서 통상시급 계산)

-- ── 3. 급여 항목 ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pay_items (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL DEFAULT current_tenant_id() REFERENCES tenants(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK (kind IN ('earning', 'deduction')),
  code          TEXT,             -- 프로그램이 찾는 항목 (base·meal·np·hi·ltc·ei·income_tax·local_tax·income_tax_adj·local_tax_adj). 직접 만든 건 NULL
  name          TEXT NOT NULL,
  taxable       BOOLEAN NOT NULL DEFAULT true,   -- 지급 항목: 과세 여부
  nontax_limit  BIGINT,                          -- 비과세 월 한도 (식대 200,000). 넘는 부분은 과세
  recurring     BOOLEAN NOT NULL DEFAULT true,   -- 매월 반복 (다음 달 급여대장에 그대로)
  sort_order    INT NOT NULL DEFAULT 0,
  is_active     BOOLEAN NOT NULL DEFAULT true,
  UNIQUE (tenant_id, code)
);
ALTER TABLE pay_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON pay_items;
CREATE POLICY tenant_only ON pay_items FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

CREATE OR REPLACE FUNCTION ensure_pay_items(p_tenant UUID) RETURNS VOID
LANGUAGE sql AS $$
  INSERT INTO pay_items (tenant_id, kind, code, name, taxable, nontax_limit, recurring, sort_order)
  SELECT p_tenant, v.kind, v.code, v.name, v.taxable, v.lim, v.rec, v.ord FROM (VALUES
    ('earning',   'base',           '기본급',       true,  NULL::bigint, true,  10),
    ('earning',   'meal',           '식대',         false, 200000,       true,  20),
    ('earning',   NULL,             '직책수당',     true,  NULL,         true,  30),
    ('earning',   NULL,             '격려금',       true,  NULL,         false, 40),
    ('earning',   NULL,             '기타지급',     true,  NULL,         false, 90),
    ('deduction', 'np',             '국민연금',     true,  NULL,         true,  10),
    ('deduction', 'hi',             '건강보험',     true,  NULL,         true,  20),
    ('deduction', 'ltc',            '장기요양',     true,  NULL,         true,  30),
    ('deduction', 'ei',             '고용보험',     true,  NULL,         true,  40),
    ('deduction', 'income_tax',     '소득세',       true,  NULL,         true,  50),
    ('deduction', 'local_tax',      '지방세',       true,  NULL,         true,  60),
    ('deduction', 'income_tax_adj', '소득세(환급)', true,  NULL,         false, 70),
    ('deduction', 'local_tax_adj',  '지방세(환급)', true,  NULL,         false, 80),
    ('deduction', NULL,             '기타공제',     true,  NULL,         false, 90)
  ) AS v(kind, code, name, taxable, lim, rec, ord)
  WHERE NOT EXISTS (SELECT 1 FROM pay_items p WHERE p.tenant_id = p_tenant AND (p.code = v.code OR (v.code IS NULL AND p.name = v.name)))
$$;
SELECT ensure_pay_items(t.id) FROM tenants t WHERE EXISTS (SELECT 1 FROM accounts a WHERE a.tenant_id = t.id);

-- ── 4. 월 급여대장 ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS payroll_runs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL DEFAULT current_tenant_id() REFERENCES tenants(id) ON DELETE CASCADE,
  month         DATE NOT NULL CHECK (month = date_trunc('month', month)::date),   -- 귀속 달 1일
  pay_date      DATE NOT NULL,                                                    -- 지급일 (기본 다음 달 10일)
  status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed')),
  confirmed_at  TIMESTAMPTZ,
  UNIQUE (tenant_id, month)
);
ALTER TABLE payroll_runs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON payroll_runs;
CREATE POLICY tenant_only ON payroll_runs FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

CREATE TABLE IF NOT EXISTS payroll_lines (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL DEFAULT current_tenant_id() REFERENCES tenants(id) ON DELETE CASCADE,
  run_id           UUID NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
  employee_id      UUID NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
  earnings         JSONB NOT NULL DEFAULT '{}',   -- {pay_item_id: 금액}
  deductions       JSONB NOT NULL DEFAULT '{}',   -- {pay_item_id: 금액} (환급은 마이너스)
  gross            BIGINT NOT NULL DEFAULT 0,     -- 지급총액 (DB 계산)
  nontaxable       BIGINT NOT NULL DEFAULT 0,     -- 비과세 (한도까지)
  taxable          BIGINT NOT NULL DEFAULT 0,     -- 과세
  deduction_total  BIGINT NOT NULL DEFAULT 0,     -- 공제총액
  net              BIGINT NOT NULL DEFAULT 0,     -- 실지급액
  memo             TEXT,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (run_id, employee_id)
);
CREATE INDEX IF NOT EXISTS idx_payroll_lines_employee ON payroll_lines(employee_id);
ALTER TABLE payroll_lines ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON payroll_lines;
CREATE POLICY tenant_only ON payroll_lines FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

-- 합계는 DB 가 계산 (확정된 달은 못 고침 — [확정 취소] 먼저)
CREATE OR REPLACE FUNCTION payroll_lines_calc() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE v_status TEXT;
BEGIN
  SELECT status INTO v_status FROM payroll_runs WHERE id = NEW.run_id;
  IF v_status = 'confirmed' THEN RAISE EXCEPTION '확정된 달이에요 — [확정 취소] 후 고쳐 주세요'; END IF;
  SELECT COALESCE(SUM(e.value::text::bigint), 0),
         COALESCE(SUM(CASE WHEN COALESCE(p.taxable, true) THEN 0 ELSE LEAST(e.value::text::bigint, COALESCE(p.nontax_limit, e.value::text::bigint)) END), 0)
    INTO NEW.gross, NEW.nontaxable
    FROM jsonb_each(NEW.earnings) e LEFT JOIN pay_items p ON p.id::text = e.key;
  NEW.taxable := NEW.gross - NEW.nontaxable;
  SELECT COALESCE(SUM(d.value::text::bigint), 0) INTO NEW.deduction_total FROM jsonb_each(NEW.deductions) d;
  NEW.net := NEW.gross - NEW.deduction_total;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_payroll_lines_calc ON payroll_lines;
CREATE TRIGGER trg_payroll_lines_calc BEFORE INSERT OR UPDATE ON payroll_lines
FOR EACH ROW EXECUTE FUNCTION payroll_lines_calc();

CREATE OR REPLACE FUNCTION payroll_lines_block_delete() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM payroll_runs WHERE id = OLD.run_id AND status = 'confirmed') THEN
    RAISE EXCEPTION '확정된 달이에요 — [확정 취소] 후 지워 주세요';
  END IF;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS trg_payroll_lines_block_delete ON payroll_lines;
CREATE TRIGGER trg_payroll_lines_block_delete BEFORE DELETE ON payroll_lines
FOR EACH ROW EXECUTE FUNCTION payroll_lines_block_delete();

-- 그 달 급여대장 만들기: 재직 중인 직원마다 한 줄 (이미 있으면 건너뜀)
--   지급 = 지난달 줄의 매월 반복 항목 / 처음이면 기본급 = 설정 과세급여, 식대 = 설정 비과세
--   공제 = 그 달 직원 설정의 4대보험 본인분·소득세·지방세
CREATE OR REPLACE FUNCTION payroll_build(p_month DATE) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  v_month DATE := date_trunc('month', p_month)::date;
  v_run payroll_runs%ROWTYPE; e RECORD; s employee_pay_settings%ROWTYPE; v_prev JSONB;
  v_earn JSONB; v_ded JSONB; v_n INT := 0;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 정보가 없어요'; END IF;
  PERFORM ensure_pay_items(v_tenant);
  INSERT INTO payroll_runs (tenant_id, month, pay_date) VALUES (v_tenant, v_month, (v_month + INTERVAL '1 month' + INTERVAL '9 days')::date)
  ON CONFLICT (tenant_id, month) DO NOTHING;
  SELECT * INTO v_run FROM payroll_runs WHERE tenant_id = v_tenant AND month = v_month;
  IF v_run.status = 'confirmed' THEN RAISE EXCEPTION '확정된 달이에요'; END IF;
  FOR e IN SELECT * FROM employees
            WHERE tenant_id = v_tenant AND is_active
              AND (hire_date IS NULL OR hire_date < (v_month + INTERVAL '1 month')::date)
              AND (leave_date IS NULL OR leave_date >= v_month)
              AND NOT EXISTS (SELECT 1 FROM payroll_lines l WHERE l.run_id = v_run.id AND l.employee_id = employees.id)
            ORDER BY emp_no NULLS LAST, name LOOP
    s := NULL;
    SELECT * INTO s FROM employee_pay_settings WHERE employee_id = e.id AND effective_from <= v_month ORDER BY effective_from DESC LIMIT 1;
    SELECT l.earnings INTO v_prev FROM payroll_lines l JOIN payroll_runs r ON r.id = l.run_id
     WHERE l.employee_id = e.id AND r.month < v_month ORDER BY r.month DESC LIMIT 1;
    IF v_prev IS NOT NULL THEN
      SELECT COALESCE(jsonb_object_agg(x.key, x.value), '{}') INTO v_earn
        FROM jsonb_each(v_prev) x JOIN pay_items p ON p.id::text = x.key AND p.recurring AND p.is_active;
    ELSE
      SELECT COALESCE(jsonb_object_agg(p.id::text, CASE p.code WHEN 'base' THEN s.pay_taxable ELSE s.pay_nontaxable END), '{}') INTO v_earn
        FROM pay_items p WHERE p.tenant_id = v_tenant AND p.code IN ('base', 'meal')
         AND COALESCE(CASE p.code WHEN 'base' THEN s.pay_taxable ELSE s.pay_nontaxable END, 0) > 0;
    END IF;
    SELECT COALESCE(jsonb_object_agg(p.id::text, a.amt), '{}') INTO v_ded
      FROM pay_items p
      JOIN (VALUES ('np', s.np_emp), ('hi', s.hi_emp), ('ltc', s.ltc_emp), ('ei', s.ei_emp),
                   ('income_tax', s.income_tax), ('local_tax', s.local_tax)) AS a(code, amt) ON a.code = p.code
     WHERE p.tenant_id = v_tenant AND COALESCE(a.amt, 0) <> 0;
    INSERT INTO payroll_lines (tenant_id, run_id, employee_id, earnings, deductions)
    VALUES (v_tenant, v_run.id, e.id, COALESCE(v_earn, '{}'), COALESCE(v_ded, '{}'));
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END $$;
GRANT EXECUTE ON FUNCTION payroll_build(DATE) TO authenticated;

-- ── 5. 급여 전표 (확정하면 말일) ──────────────────────────────
ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS source_payroll_run_id UUID REFERENCES payroll_runs(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS idx_journal_entries_payroll ON journal_entries(source_payroll_run_id) WHERE source_payroll_run_id IS NOT NULL;

CREATE OR REPLACE FUNCTION payroll_post(p_run UUID) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE r payroll_runs%ROWTYPE; v_day DATE; v_je UUID; v_gross BIGINT; v_ded BIGINT; l RECORD; v_pay UUID; v_sort INT := 10;
BEGIN
  DELETE FROM journal_entries WHERE source_payroll_run_id = p_run;
  SELECT * INTO r FROM payroll_runs WHERE id = p_run;
  IF NOT FOUND OR r.status <> 'confirmed' THEN RETURN; END IF;
  SELECT COALESCE(SUM(gross), 0), COALESCE(SUM(deduction_total), 0) INTO v_gross, v_ded FROM payroll_lines WHERE run_id = p_run;
  IF v_gross = 0 THEN RETURN; END IF;
  v_day := (r.month + INTERVAL '1 month' - INTERVAL '1 day')::date;
  v_pay := ensure_key_account(r.tenant_id, 'accrued_payable', '미지급금', '유동부채');
  INSERT INTO journal_entries (tenant_id, entry_date, memo, source_payroll_run_id)
  VALUES (r.tenant_id, v_day, '급여 · ' || to_char(r.month, 'YYYY-MM') || ' (지급일 ' || to_char(r.pay_date, 'MM-DD') || ')', r.id) RETURNING id INTO v_je;
  INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, debit_amount, credit_amount, sort_order)
  VALUES (v_je, r.tenant_id, v_day, ensure_key_account(r.tenant_id, 'salaries', '급여', '판관비'), v_gross, 0, 1);
  IF v_ded <> 0 THEN
    INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, debit_amount, credit_amount, sort_order)
    VALUES (v_je, r.tenant_id, v_day, ensure_key_account(r.tenant_id, 'withholding', '예수금', '유동부채'),
            GREATEST(-v_ded, 0), GREATEST(v_ded, 0), 2);
  END IF;
  FOR l IN SELECT pl.net, e.counterparty_id FROM payroll_lines pl JOIN employees e ON e.id = pl.employee_id
            WHERE pl.run_id = p_run AND pl.net <> 0 ORDER BY e.emp_no NULLS LAST, e.name LOOP
    INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order)
    VALUES (v_je, r.tenant_id, v_day, v_pay, l.counterparty_id, GREATEST(-l.net, 0), GREATEST(l.net, 0), v_sort);
    v_sort := v_sort + 1;
  END LOOP;
END $$;

-- ── 6. 퇴직급여 (1년 넘으면 그 1년치를 달마다) ──────────────────
ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS source_retirement_line_id UUID REFERENCES payroll_lines(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS idx_journal_entries_retirement ON journal_entries(source_retirement_line_id) WHERE source_retirement_line_id IS NOT NULL;

-- 직원 한 명: 쌓아야 할 달(확정된 급여 줄)과 금액을 맞춤 — 빠진 건 넣고, 안 맞는 건 지움
--   대상: 임원 아님 + 입사일 있음 + 근속 1년 지남 (오늘 기준, 퇴사했으면 퇴사일 기준)
--   금액: 그 달 지급총액 ÷ 12 (원 미만 버림), 그 달 말일 · 퇴직급여 / 퇴직급여충당부채
CREATE OR REPLACE FUNCTION retirement_sync(p_employee UUID) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
  e employees%ROWTYPE; v_ok BOOLEAN; l RECORD; v_je UUID; v_day DATE; v_n INT := 0; v_exp UUID; v_liab UUID;
BEGIN
  SELECT * INTO e FROM employees WHERE id = p_employee;
  IF NOT FOUND THEN RETURN 0; END IF;
  v_ok := NOT e.is_executive AND e.hire_date IS NOT NULL
          AND (e.hire_date + INTERVAL '1 year')::date <= LEAST((now() AT TIME ZONE 'Asia/Seoul')::date, COALESCE(e.leave_date + 1, 'infinity'::date));
  -- 맞지 않는 전표 지움 (대상 아님 / 확정 취소 / 금액 바뀜)
  DELETE FROM journal_entries je
   USING payroll_lines pl
   WHERE je.source_retirement_line_id = pl.id AND pl.employee_id = p_employee
     AND (NOT v_ok
          OR NOT EXISTS (SELECT 1 FROM payroll_runs r WHERE r.id = pl.run_id AND r.status = 'confirmed')
          OR (SELECT SUM(jl.debit_amount) FROM journal_lines jl WHERE jl.entry_id = je.id) <> floor(pl.gross / 12.0));
  IF NOT v_ok THEN RETURN 0; END IF;
  FOR l IN SELECT pl.id, pl.gross, r.month FROM payroll_lines pl JOIN payroll_runs r ON r.id = pl.run_id
            WHERE pl.employee_id = p_employee AND r.status = 'confirmed' AND floor(pl.gross / 12.0) > 0
              AND NOT EXISTS (SELECT 1 FROM journal_entries x WHERE x.source_retirement_line_id = pl.id)
            ORDER BY r.month LOOP
    IF v_exp IS NULL THEN
      v_exp  := ensure_key_account(e.tenant_id, 'retirement_expense', '퇴직급여', '판관비');
      v_liab := ensure_key_account(e.tenant_id, 'retirement_liability', '퇴직급여충당부채', '비유동부채');
    END IF;
    v_day := (l.month + INTERVAL '1 month' - INTERVAL '1 day')::date;
    INSERT INTO journal_entries (tenant_id, entry_date, memo, source_retirement_line_id)
    VALUES (e.tenant_id, v_day, '퇴직급여 · ' || e.name || ' · ' || to_char(l.month, 'YYYY-MM'), l.id) RETURNING id INTO v_je;
    INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, debit_amount, credit_amount, sort_order) VALUES
      (v_je, e.tenant_id, v_day, v_exp, floor(l.gross / 12.0), 0, 1),
      (v_je, e.tenant_id, v_day, v_liab, 0, floor(l.gross / 12.0), 2);
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END $$;

-- 내 매장 전체 (화면 열 때 — 1년이 지난 날 바로 잡히게)
CREATE OR REPLACE FUNCTION retirement_run() RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE v UUID; v_n INT := 0;
BEGIN
  FOR v IN SELECT id FROM employees WHERE tenant_id = current_tenant_id() LOOP v_n := v_n + retirement_sync(v); END LOOP;
  RETURN v_n;
END $$;
GRANT EXECUTE ON FUNCTION retirement_run() TO authenticated;

-- 직원별 퇴직급여 현황 (근속, 대상일, 쌓인 금액)
CREATE OR REPLACE FUNCTION retirement_status()
RETURNS TABLE (employee_id UUID, name TEXT, is_executive BOOLEAN, hire_date DATE, leave_date DATE, eligible_from DATE, accrued BIGINT, months INT)
LANGUAGE sql STABLE AS $$
  SELECT e.id, e.name, e.is_executive, e.hire_date, e.leave_date,
         CASE WHEN e.hire_date IS NULL THEN NULL ELSE (e.hire_date + INTERVAL '1 year')::date END,
         COALESCE(SUM(jl.credit_amount), 0)::bigint, COUNT(DISTINCT je.id)::int
    FROM employees e
    LEFT JOIN payroll_lines pl ON pl.employee_id = e.id
    LEFT JOIN journal_entries je ON je.source_retirement_line_id = pl.id
    LEFT JOIN journal_lines jl ON jl.entry_id = je.id
   WHERE e.tenant_id = current_tenant_id()
   GROUP BY e.id
   ORDER BY e.emp_no NULLS LAST, e.name
$$;
GRANT EXECUTE ON FUNCTION retirement_status() TO authenticated;

-- 확정 / 확정 취소 → 급여 전표 + 그 달 직원들 퇴직급여 맞춤
CREATE OR REPLACE FUNCTION payroll_runs_after_change() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE v UUID;
BEGIN
  PERFORM payroll_post(NEW.id);
  FOR v IN SELECT employee_id FROM payroll_lines WHERE run_id = NEW.id LOOP PERFORM retirement_sync(v); END LOOP;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_payroll_runs_after_change ON payroll_runs;
CREATE TRIGGER trg_payroll_runs_after_change AFTER UPDATE OF status, pay_date ON payroll_runs
FOR EACH ROW EXECUTE FUNCTION payroll_runs_after_change();

-- 직원 이름·거래처·입퇴사·임원이 바뀌면 급여 전표·퇴직급여 다시
CREATE OR REPLACE FUNCTION employees_payroll_after_change() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE v UUID;
BEGIN
  IF NEW.counterparty_id IS DISTINCT FROM OLD.counterparty_id THEN
    FOR v IN SELECT DISTINCT run_id FROM payroll_lines WHERE employee_id = NEW.id LOOP PERFORM payroll_post(v); END LOOP;
  END IF;
  IF NEW.hire_date IS DISTINCT FROM OLD.hire_date OR NEW.leave_date IS DISTINCT FROM OLD.leave_date
     OR NEW.is_executive IS DISTINCT FROM OLD.is_executive OR NEW.name IS DISTINCT FROM OLD.name THEN
    IF NEW.name IS DISTINCT FROM OLD.name THEN
      DELETE FROM journal_entries je USING payroll_lines pl WHERE je.source_retirement_line_id = pl.id AND pl.employee_id = NEW.id;
    END IF;
    PERFORM retirement_sync(NEW.id);
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_employees_payroll_after_change ON employees;
CREATE TRIGGER trg_employees_payroll_after_change AFTER UPDATE ON employees
FOR EACH ROW EXECUTE FUNCTION employees_payroll_after_change();

COMMIT;

-- 확인: 계정 2개 · 항목 14개 · 표
SELECT a.name, a.system_key FROM accounts a WHERE a.system_key IN ('retirement_expense', 'retirement_liability') ORDER BY a.tenant_id;
SELECT kind, name, code, taxable, nontax_limit, recurring FROM pay_items ORDER BY tenant_id, kind, sort_order;
