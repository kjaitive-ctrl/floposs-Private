-- ============================================================
-- 263: 직원 · 4대보험/소득세 설정 · 4대보험 고지서 · 외주용역비(3.3%) · 주민번호 암호화
--
-- 작성: 2026-12-06
-- 사장 결정
--   - 모든 연결은 고유 ID/키. 자동으로 쓰는 계정은 system_key 로 (이름 X)
--   - 직원 목록은 따로 (employees). 프리랜서는 모델 정보(models)에 붙임
--   - 직원마다 4대보험 본인/회사 부담분 · 소득세 · 지방세를 한 번 정하면 "급여가 바뀌기 전까지" 그대로
--     → employee_pay_settings (적용 시작 달별 이력). 그 달엔 시작 달이 가장 늦은 설정을 씀
--   - 소득세 = 국세청 근로소득 간이세액표 (100% 기준). 2~3년마다 바뀜 → 엑셀 올리면 그 시작 달부터 반영
--   - 고지서는 사람별이 아니라 합쳐서 옴 → 달마다 종류별 고지액 입력. 고지서를 따름:
--       회사 부담분 = 고지액 - 직원 본인 부담분 합계 (원 단위 차이는 회사 부담분이 흡수)
--   - 회사 부담분 계정: 국민연금·고용·산재 = 세금과공과, 건강·장기요양 = 복리후생비 (insurance_employer_key 한 곳)
--   - 외주용역비 = 3.3% (소득세 3% + 지방소득세 0.3%). 지급할 때마다 그 사람(거래처) 일별 기록 → 신고 때 붙여넣기
-- 전표 (모두 자동, 원본이 바뀌면 다시 만듦)
--   - 4대보험 고지 (귀속 달 말일): 예수금(본인분) + 세금과공과/복리후생비(회사분) / 미지급금(고지액)
--       → 다음 달 통장 출금 줄은 "미지급금" 으로 적으면 맞음
--   - 외주용역비 (지급일): 외주용역비(총액) / 예수금(3.3%) + 미지급금(실지급액, 그 사람 거래처)
--       → 통장 송금 줄은 "미지급금", 원천세 납부 줄은 "예수금"
--   - (다음 단계 급여) 매월 말일: 급여 / 예수금(4대보험 본인분+소득세+지방세) + 미지급금(실지급액)
--       → 이 표의 금액을 그대로 가져감. 급여 전표가 생기기 전까지는 예수금이 마이너스로 보일 수 있음
-- 주민번호 = 법상 고유식별정보 → DB 안에서 생성한 키(Supabase Vault)로 암호화. 화면엔 뒷자리 가림
--   키는 이 파일에 없음 (DB 가 무작위로 만들어 Vault 에 보관)
-- ============================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- ── 1. 계정 고유키 추가 ─────────────────────────────────────
ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_system_key_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_system_key_check
  CHECK (system_key IN ('cash', 'vat_input', 'vat_output', 'inventory', 'depreciation_expense', 'accumulated_depreciation',
                        'withholding', 'accrued_payable', 'taxes_dues', 'welfare', 'outsourcing_expense', 'salaries'));

SELECT ensure_key_account(t.id, 'withholding',         '예수금',     '유동부채'),
       ensure_key_account(t.id, 'accrued_payable',     '미지급금',   '유동부채'),
       ensure_key_account(t.id, 'taxes_dues',          '세금과공과', '판관비'),
       ensure_key_account(t.id, 'welfare',             '복리후생비', '판관비'),
       ensure_key_account(t.id, 'outsourcing_expense', '외주용역비', '판관비'),
       ensure_key_account(t.id, 'salaries',            '급여',       '판관비')
  FROM tenants t WHERE EXISTS (SELECT 1 FROM accounts a WHERE a.tenant_id = t.id);

-- 회사 부담분 계정 — 종류별 키 (여기 한 곳만 고치면 됨)
CREATE OR REPLACE FUNCTION insurance_employer_key(p_kind TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_kind WHEN 'hi' THEN 'welfare' WHEN 'ltc' THEN 'welfare' ELSE 'taxes_dues' END
$$;

-- ── 2. 주민번호 암호화 (키는 DB 가 만들어 Vault 에 둠) ─────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'national_id_key') THEN
    PERFORM vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'national_id_key', '주민번호 암호화 키 (263)');
  END IF;
END $$;

-- ── 3. 직원 ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS employees (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL DEFAULT current_tenant_id() REFERENCES tenants(id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  national_id_enc  BYTEA,            -- 암호화된 주민번호 (set_national_id 로만 씀)
  national_id_mask TEXT,             -- 화면용 "900101-2******"
  phone            TEXT,
  hire_date        DATE,
  leave_date       DATE,
  counterparty_id  UUID REFERENCES counterparties(id) ON DELETE SET NULL,   -- 급여 받는 거래처 (다음 단계 급여)
  is_active        BOOLEAN NOT NULL DEFAULT true,
  memo             TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_employees_tenant ON employees(tenant_id);
ALTER TABLE employees ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON employees;
CREATE POLICY tenant_only ON employees FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

-- ── 4. 요율 (적용 시작일별) ───────────────────────────────────
CREATE TABLE IF NOT EXISTS insurance_rates (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL DEFAULT current_tenant_id() REFERENCES tenants(id) ON DELETE CASCADE,
  effective_from  DATE NOT NULL,                       -- 그 달 1일
  np_rate         NUMERIC(6,4) NOT NULL,               -- 국민연금 전체 % (반반)
  np_base_min     BIGINT NOT NULL,                     -- 국민연금 기준소득월액 하한
  np_base_max     BIGINT NOT NULL,                     -- 상한
  hi_rate         NUMERIC(6,4) NOT NULL,               -- 건강보험 전체 % (반반)
  ltc_ratio       NUMERIC(6,4) NOT NULL,               -- 장기요양 = 건강보험료의 % (반반)
  ei_emp_rate     NUMERIC(6,4) NOT NULL,               -- 고용보험 본인 %
  ei_er_rate      NUMERIC(6,4) NOT NULL,               -- 고용보험 회사 % (실업급여 + 고용안정·직업능력개발)
  ia_rate         NUMERIC(6,4) NOT NULL,               -- 산재보험 회사 % (업종별)
  memo            TEXT,
  UNIQUE (tenant_id, effective_from)
);
ALTER TABLE insurance_rates ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON insurance_rates;
CREATE POLICY tenant_only ON insurance_rates FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

-- 2026년 값으로 한 줄 (화면에서 고침 — 공단 고시 확인)
INSERT INTO insurance_rates (tenant_id, effective_from, np_rate, np_base_min, np_base_max, hi_rate, ltc_ratio,
                             ei_emp_rate, ei_er_rate, ia_rate, memo)
SELECT t.id, DATE '2026-01-01', 9.5, 400000, 6370000, 7.19, 13.14, 0.9, 1.15, 0.9,
       '2026 — 국민연금 기준소득월액 하·상한은 매년 7월 바뀜, 산재는 업종별 고지 요율로 고칠 것'
  FROM tenants t WHERE EXISTS (SELECT 1 FROM accounts a WHERE a.tenant_id = t.id)
ON CONFLICT (tenant_id, effective_from) DO NOTHING;

-- ── 5. 근로소득 간이세액표 (엑셀 올림, 적용 시작 달별) ─────────
CREATE TABLE IF NOT EXISTS income_tax_tables (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL DEFAULT current_tenant_id() REFERENCES tenants(id) ON DELETE CASCADE,
  effective_from  DATE NOT NULL,
  name            TEXT,              -- 올린 파일 이름
  row_count       INT NOT NULL DEFAULT 0,
  uploaded_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, effective_from)
);
CREATE TABLE IF NOT EXISTS income_tax_brackets (
  table_id   UUID NOT NULL REFERENCES income_tax_tables(id) ON DELETE CASCADE,
  pay_from   BIGINT NOT NULL,        -- 월급여 이상 (원)
  pay_to     BIGINT NOT NULL,        -- 미만 (원)
  taxes      INT[] NOT NULL,         -- 공제대상가족 수 1~11명 세액 (원)
  PRIMARY KEY (table_id, pay_from)
);
ALTER TABLE income_tax_tables ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON income_tax_tables;
CREATE POLICY tenant_only ON income_tax_tables FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
ALTER TABLE income_tax_brackets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON income_tax_brackets;
CREATE POLICY tenant_only ON income_tax_brackets FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM income_tax_tables t WHERE t.id = table_id AND t.tenant_id = current_tenant_id()))
  WITH CHECK (EXISTS (SELECT 1 FROM income_tax_tables t WHERE t.id = table_id AND t.tenant_id = current_tenant_id()));

-- 올리기: 같은 시작 달이면 통째로 바꿈. p_rows = [{"from":1060000,"to":1065000,"taxes":[1040,0,...]}, ...]
CREATE OR REPLACE FUNCTION income_tax_table_upload(p_effective_from DATE, p_name TEXT, p_rows JSONB) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE v_id UUID; v_n INT;
BEGIN
  IF current_tenant_id() IS NULL THEN RAISE EXCEPTION '로그인 정보가 없어요'; END IF;
  DELETE FROM income_tax_tables WHERE tenant_id = current_tenant_id() AND effective_from = date_trunc('month', p_effective_from)::date;
  INSERT INTO income_tax_tables (tenant_id, effective_from, name)
  VALUES (current_tenant_id(), date_trunc('month', p_effective_from)::date, p_name) RETURNING id INTO v_id;
  INSERT INTO income_tax_brackets (table_id, pay_from, pay_to, taxes)
  SELECT v_id, (r ->> 'from')::bigint, (r ->> 'to')::bigint,
         ARRAY(SELECT e.value::int FROM jsonb_array_elements_text(r -> 'taxes') WITH ORDINALITY AS e(value, n) ORDER BY e.n)
    FROM jsonb_array_elements(p_rows) r
  ON CONFLICT (table_id, pay_from) DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  UPDATE income_tax_tables SET row_count = v_n WHERE id = v_id;
  RETURN v_n;
END $$;
GRANT EXECUTE ON FUNCTION income_tax_table_upload(DATE, TEXT, JSONB) TO authenticated;

-- ── 6. 직원별 설정 (적용 시작 달별 이력, 금액은 확정값) ─────────
CREATE TABLE IF NOT EXISTS employee_pay_settings (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL DEFAULT current_tenant_id() REFERENCES tenants(id) ON DELETE CASCADE,
  employee_id     UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  effective_from  DATE NOT NULL CHECK (effective_from = date_trunc('month', effective_from)::date),
  pay_taxable     BIGINT NOT NULL DEFAULT 0 CHECK (pay_taxable >= 0),     -- 과세 월급여
  pay_nontaxable  BIGINT NOT NULL DEFAULT 0 CHECK (pay_nontaxable >= 0),  -- 비과세 (식대 등)
  dependents      INT NOT NULL DEFAULT 1 CHECK (dependents BETWEEN 1 AND 11),  -- 공제대상가족 수 (본인 포함)
  np_on BOOLEAN NOT NULL DEFAULT true, hi_on BOOLEAN NOT NULL DEFAULT true,
  ei_on BOOLEAN NOT NULL DEFAULT true, ia_on BOOLEAN NOT NULL DEFAULT true,
  np_emp  BIGINT NOT NULL DEFAULT 0, np_er  BIGINT NOT NULL DEFAULT 0,
  hi_emp  BIGINT NOT NULL DEFAULT 0, hi_er  BIGINT NOT NULL DEFAULT 0,
  ltc_emp BIGINT NOT NULL DEFAULT 0, ltc_er BIGINT NOT NULL DEFAULT 0,
  ei_emp  BIGINT NOT NULL DEFAULT 0, ei_er  BIGINT NOT NULL DEFAULT 0,
  ia_er   BIGINT NOT NULL DEFAULT 0,
  income_tax BIGINT NOT NULL DEFAULT 0, local_tax BIGINT NOT NULL DEFAULT 0,
  memo            TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (employee_id, effective_from)
);
CREATE INDEX IF NOT EXISTS idx_employee_pay_settings_tenant ON employee_pay_settings(tenant_id, effective_from);
ALTER TABLE employee_pay_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON employee_pay_settings;
CREATE POLICY tenant_only ON employee_pay_settings FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

-- 계산 (저장 안 함 — 화면이 받아서 칸에 채우고, 고지서에 맞게 고친 뒤 저장)
--   국민연금: 기준소득월액(천원 미만 버림, 하·상한) × 요율/2, 10원 미만 버림
--   건강: 보수월액 × 요율/2, 10원 미만 버림 / 장기요양: 건강보험료 × 비율, 10원 미만 버림
--   고용: 보수월액 × 본인·회사 요율, 10원 미만 버림 / 산재: 회사만
--   소득세: 그 달 간이세액표에서 과세 월급여·가족 수 (표 밖이면 NULL), 지방세 = 소득세 10% (10원 미만 버림)
CREATE OR REPLACE FUNCTION pay_setting_calc(p_month DATE, p_pay_taxable BIGINT, p_dependents INT,
                                            p_np BOOLEAN, p_hi BOOLEAN, p_ei BOOLEAN, p_ia BOOLEAN)
RETURNS TABLE (np_emp BIGINT, np_er BIGINT, hi_emp BIGINT, hi_er BIGINT, ltc_emp BIGINT, ltc_er BIGINT,
               ei_emp BIGINT, ei_er BIGINT, ia_er BIGINT, income_tax BIGINT, local_tax BIGINT, note TEXT)
LANGUAGE plpgsql STABLE AS $$
DECLARE
  r insurance_rates%ROWTYPE;
  v_np_base BIGINT; v_np BIGINT := 0; v_hi BIGINT := 0; v_ltc BIGINT := 0;
  v_tax BIGINT; v_note TEXT := NULL;
BEGIN
  SELECT * INTO r FROM insurance_rates WHERE tenant_id = current_tenant_id() AND effective_from <= p_month
   ORDER BY effective_from DESC LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION '요율이 없어요 — 요율을 먼저 넣어 주세요'; END IF;
  IF p_np THEN
    v_np_base := LEAST(GREATEST((p_pay_taxable / 1000) * 1000, r.np_base_min), r.np_base_max);
    v_np := floor(v_np_base * r.np_rate / 200 / 10) * 10;
  END IF;
  IF p_hi THEN
    v_hi  := floor(p_pay_taxable * r.hi_rate / 200 / 10) * 10;
    v_ltc := floor(v_hi * r.ltc_ratio / 100 / 10) * 10;
  END IF;
  SELECT b.taxes[LEAST(GREATEST(p_dependents, 1), 11)] INTO v_tax
    FROM income_tax_brackets b
   WHERE b.table_id = (SELECT t.id FROM income_tax_tables t WHERE t.tenant_id = current_tenant_id() AND t.effective_from <= p_month
                        ORDER BY t.effective_from DESC LIMIT 1)
     AND p_pay_taxable >= b.pay_from AND p_pay_taxable < b.pay_to;
  IF v_tax IS NULL THEN
    v_note := CASE WHEN NOT EXISTS (SELECT 1 FROM income_tax_tables t WHERE t.tenant_id = current_tenant_id() AND t.effective_from <= p_month)
                   THEN '간이세액표가 없어요 — 엑셀을 올려 주세요' ELSE '간이세액표 범위 밖 — 소득세를 직접 넣어 주세요' END;
  END IF;
  RETURN QUERY SELECT v_np, v_np, v_hi, v_hi, v_ltc, v_ltc,
    CASE WHEN p_ei THEN (floor(p_pay_taxable * r.ei_emp_rate / 100 / 10) * 10)::bigint ELSE 0::bigint END,
    CASE WHEN p_ei THEN (floor(p_pay_taxable * r.ei_er_rate / 100 / 10) * 10)::bigint ELSE 0::bigint END,
    CASE WHEN p_ia THEN (floor(p_pay_taxable * r.ia_rate / 100 / 10) * 10)::bigint ELSE 0::bigint END,
    v_tax, CASE WHEN v_tax IS NULL THEN NULL ELSE (floor(v_tax * 0.1 / 10) * 10)::bigint END,
    v_note;
END $$;
GRANT EXECUTE ON FUNCTION pay_setting_calc(DATE, BIGINT, INT, BOOLEAN, BOOLEAN, BOOLEAN, BOOLEAN) TO authenticated;

-- 그 달 직원별 설정 (그 달에 재직 중 + 시작 달이 가장 늦은 설정)
CREATE OR REPLACE FUNCTION pay_settings_for_month(p_month DATE)
RETURNS SETOF employee_pay_settings
LANGUAGE sql STABLE AS $$
  SELECT DISTINCT ON (s.employee_id) s.*
    FROM employee_pay_settings s
    JOIN employees e ON e.id = s.employee_id
   WHERE s.tenant_id = current_tenant_id()
     AND s.effective_from <= date_trunc('month', p_month)::date
     AND (e.hire_date IS NULL OR e.hire_date < (date_trunc('month', p_month) + INTERVAL '1 month')::date)
     AND (e.leave_date IS NULL OR e.leave_date >= date_trunc('month', p_month)::date)
   ORDER BY s.employee_id, s.effective_from DESC
$$;
GRANT EXECUTE ON FUNCTION pay_settings_for_month(DATE) TO authenticated;

-- ── 7. 4대보험 고지서 (달마다 종류별 고지액) ──────────────────
CREATE TABLE IF NOT EXISTS insurance_bills (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL DEFAULT current_tenant_id() REFERENCES tenants(id) ON DELETE CASCADE,
  month       DATE NOT NULL CHECK (month = date_trunc('month', month)::date),   -- 귀속 달 1일
  np  BIGINT NOT NULL DEFAULT 0 CHECK (np  >= 0),    -- 국민연금 고지액 (본인+회사)
  hi  BIGINT NOT NULL DEFAULT 0 CHECK (hi  >= 0),    -- 건강보험
  ltc BIGINT NOT NULL DEFAULT 0 CHECK (ltc >= 0),    -- 장기요양
  ei  BIGINT NOT NULL DEFAULT 0 CHECK (ei  >= 0),    -- 고용보험
  ia  BIGINT NOT NULL DEFAULT 0 CHECK (ia  >= 0),    -- 산재보험
  memo        TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, month)
);
ALTER TABLE insurance_bills ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON insurance_bills;
CREATE POLICY tenant_only ON insurance_bills FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS source_insurance_bill_id UUID REFERENCES insurance_bills(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS idx_journal_entries_insurance_bill ON journal_entries(source_insurance_bill_id) WHERE source_insurance_bill_id IS NOT NULL;

-- 그 달 종류별: 고지액 · 본인분 합 · 계산상 회사분 합 · 고지서 기준 회사분
CREATE OR REPLACE FUNCTION insurance_bill_breakdown(p_tenant UUID, p_month DATE)
RETURNS TABLE (kind TEXT, billed BIGINT, emp_sum BIGINT, er_calc BIGINT, er_billed BIGINT)
LANGUAGE sql STABLE AS $$
  WITH s AS (
    SELECT DISTINCT ON (x.employee_id) x.*
      FROM employee_pay_settings x JOIN employees e ON e.id = x.employee_id
     WHERE x.tenant_id = p_tenant AND x.effective_from <= p_month
       AND (e.hire_date IS NULL OR e.hire_date < (p_month + INTERVAL '1 month')::date)
       AND (e.leave_date IS NULL OR e.leave_date >= p_month)
     ORDER BY x.employee_id, x.effective_from DESC
  ), t AS (
    SELECT COALESCE(SUM(np_emp),0) np_e, COALESCE(SUM(np_er),0) np_r, COALESCE(SUM(hi_emp),0) hi_e, COALESCE(SUM(hi_er),0) hi_r,
           COALESCE(SUM(ltc_emp),0) ltc_e, COALESCE(SUM(ltc_er),0) ltc_r, COALESCE(SUM(ei_emp),0) ei_e, COALESCE(SUM(ei_er),0) ei_r,
           COALESCE(SUM(ia_er),0) ia_r FROM s
  ), b AS (SELECT * FROM insurance_bills WHERE tenant_id = p_tenant AND month = p_month)
  SELECT k.kind, k.billed, k.emp, k.er, CASE WHEN k.billed IS NULL THEN NULL ELSE k.billed - k.emp END
    FROM t LEFT JOIN b ON true,
    LATERAL (VALUES ('np', b.np, t.np_e::bigint, t.np_r::bigint), ('hi', b.hi, t.hi_e::bigint, t.hi_r::bigint),
                    ('ltc', b.ltc, t.ltc_e::bigint, t.ltc_r::bigint), ('ei', b.ei, t.ei_e::bigint, t.ei_r::bigint),
                    ('ia', b.ia, 0::bigint, t.ia_r::bigint)) AS k(kind, billed, emp, er)
$$;

CREATE OR REPLACE FUNCTION insurance_bill_view(p_month DATE)
RETURNS TABLE (kind TEXT, billed BIGINT, emp_sum BIGINT, er_calc BIGINT, er_billed BIGINT)
LANGUAGE sql STABLE AS $$
  SELECT * FROM insurance_bill_breakdown(current_tenant_id(), date_trunc('month', p_month)::date)
$$;
GRANT EXECUTE ON FUNCTION insurance_bill_view(DATE) TO authenticated;

-- 고지서 전표 다시 만들기 (귀속 달 말일)
CREATE OR REPLACE FUNCTION insurance_bill_post(p_bill UUID) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE
  b insurance_bills%ROWTYPE; k RECORD;
  v_je UUID; v_day DATE; v_total BIGINT; v_emp BIGINT := 0; v_sort INT := 1;
  v_wh UUID; v_pay UUID;
BEGIN
  DELETE FROM journal_entries WHERE source_insurance_bill_id = p_bill;
  SELECT * INTO b FROM insurance_bills WHERE id = p_bill;
  IF NOT FOUND THEN RETURN; END IF;
  v_total := b.np + b.hi + b.ltc + b.ei + b.ia;
  IF v_total = 0 THEN RETURN; END IF;
  v_day := (b.month + INTERVAL '1 month' - INTERVAL '1 day')::date;
  v_wh  := ensure_key_account(b.tenant_id, 'withholding', '예수금', '유동부채');
  v_pay := ensure_key_account(b.tenant_id, 'accrued_payable', '미지급금', '유동부채');
  INSERT INTO journal_entries (tenant_id, entry_date, memo, source_insurance_bill_id)
  VALUES (b.tenant_id, v_day, '4대보험 고지 · ' || to_char(b.month, 'YYYY-MM'), b.id) RETURNING id INTO v_je;
  FOR k IN SELECT * FROM insurance_bill_breakdown(b.tenant_id, b.month) WHERE billed > 0 LOOP
    -- 본인분은 고지액을 넘지 않게 (고지서를 따름)
    v_emp := v_emp + LEAST(k.emp_sum, k.billed);
    IF k.billed - LEAST(k.emp_sum, k.billed) > 0 THEN
      INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, debit_amount, credit_amount, sort_order)
      VALUES (v_je, b.tenant_id, v_day,
              ensure_key_account(b.tenant_id, insurance_employer_key(k.kind),
                                 CASE insurance_employer_key(k.kind) WHEN 'welfare' THEN '복리후생비' ELSE '세금과공과' END, '판관비'),
              k.billed - LEAST(k.emp_sum, k.billed), 0, v_sort);
      v_sort := v_sort + 1;
    END IF;
  END LOOP;
  IF v_emp > 0 THEN
    INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, debit_amount, credit_amount, sort_order)
    VALUES (v_je, b.tenant_id, v_day, v_wh, v_emp, 0, 0);
  END IF;
  INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, debit_amount, credit_amount, sort_order)
  VALUES (v_je, b.tenant_id, v_day, v_pay, 0, v_total, 99);
END $$;

CREATE OR REPLACE FUNCTION insurance_bills_after_change() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'DELETE' THEN PERFORM insurance_bill_post(NEW.id); END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_insurance_bills_after_change ON insurance_bills;
CREATE TRIGGER trg_insurance_bills_after_change AFTER INSERT OR UPDATE ON insurance_bills
FOR EACH ROW EXECUTE FUNCTION insurance_bills_after_change();

-- 직원 설정·입퇴사일이 바뀌면 그 뒤 달 고지서 전표를 다시 만듦 (하나 바뀌면 연결된 것 다)
CREATE OR REPLACE FUNCTION insurance_repost_from(p_tenant UUID, p_from DATE) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE v UUID;
BEGIN
  FOR v IN SELECT id FROM insurance_bills WHERE tenant_id = p_tenant AND month >= COALESCE(p_from, DATE '1900-01-01') LOOP
    PERFORM insurance_bill_post(v);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION employee_pay_settings_after_change() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN PERFORM insurance_repost_from(OLD.tenant_id, OLD.effective_from);
  ELSIF TG_OP = 'UPDATE' THEN PERFORM insurance_repost_from(NEW.tenant_id, LEAST(NEW.effective_from, OLD.effective_from));
  ELSE PERFORM insurance_repost_from(NEW.tenant_id, NEW.effective_from);
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_employee_pay_settings_after_change ON employee_pay_settings;
CREATE TRIGGER trg_employee_pay_settings_after_change AFTER INSERT OR UPDATE OR DELETE ON employee_pay_settings
FOR EACH ROW EXECUTE FUNCTION employee_pay_settings_after_change();

CREATE OR REPLACE FUNCTION employees_after_change() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN PERFORM insurance_repost_from(OLD.tenant_id, NULL); RETURN NULL; END IF;
  IF NEW.hire_date IS DISTINCT FROM OLD.hire_date OR NEW.leave_date IS DISTINCT FROM OLD.leave_date THEN
    PERFORM insurance_repost_from(NEW.tenant_id, NULL);
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_employees_after_change ON employees;
CREATE TRIGGER trg_employees_after_change AFTER UPDATE OR DELETE ON employees
FOR EACH ROW EXECUTE FUNCTION employees_after_change();

-- ── 8. 외주용역비 (프리랜서 = 모델) ───────────────────────────
ALTER TABLE models ADD COLUMN IF NOT EXISTS national_id_enc  BYTEA;
ALTER TABLE models ADD COLUMN IF NOT EXISTS national_id_mask TEXT;
ALTER TABLE models ADD COLUMN IF NOT EXISTS counterparty_id  UUID REFERENCES counterparties(id) ON DELETE SET NULL;  -- 돈 받는 거래처
ALTER TABLE models ADD COLUMN IF NOT EXISTS income_code      TEXT NOT NULL DEFAULT '940303';   -- 원천징수 업종코드 (모델)

CREATE TABLE IF NOT EXISTS outsourcing_payments (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL DEFAULT current_tenant_id() REFERENCES tenants(id) ON DELETE CASCADE,
  model_id    UUID NOT NULL REFERENCES models(id) ON DELETE RESTRICT,
  pay_date    DATE NOT NULL,
  gross       BIGINT NOT NULL CHECK (gross > 0),   -- 지급 총액 (세전)
  income_tax  BIGINT NOT NULL DEFAULT 0,           -- 3% (DB 계산)
  local_tax   BIGINT NOT NULL DEFAULT 0,           -- 0.3% (DB 계산)
  net         BIGINT NOT NULL DEFAULT 0,           -- 실지급액 (DB 계산)
  memo        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_outsourcing_payments_tenant ON outsourcing_payments(tenant_id, pay_date);
ALTER TABLE outsourcing_payments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON outsourcing_payments;
CREATE POLICY tenant_only ON outsourcing_payments FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

-- 세금: 소득세 = 총액 × 3% (10원 미만 버림, 1,000원 미만이면 안 뗌 — 소액부징수), 지방소득세 = 소득세 × 10% (10원 미만 버림)
CREATE OR REPLACE FUNCTION outsourcing_payments_calc() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  NEW.income_tax := floor(NEW.gross * 0.03 / 10) * 10;
  IF NEW.income_tax < 1000 THEN NEW.income_tax := 0; END IF;
  NEW.local_tax := floor(NEW.income_tax * 0.1 / 10) * 10;
  NEW.net := NEW.gross - NEW.income_tax - NEW.local_tax;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_outsourcing_payments_calc ON outsourcing_payments;
CREATE TRIGGER trg_outsourcing_payments_calc BEFORE INSERT OR UPDATE ON outsourcing_payments
FOR EACH ROW EXECUTE FUNCTION outsourcing_payments_calc();

ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS source_outsourcing_id UUID REFERENCES outsourcing_payments(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS idx_journal_entries_outsourcing ON journal_entries(source_outsourcing_id) WHERE source_outsourcing_id IS NOT NULL;

CREATE OR REPLACE FUNCTION outsourcing_post(p_payment UUID) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE p outsourcing_payments%ROWTYPE; v_cp UUID; v_name TEXT; v_je UUID;
BEGIN
  DELETE FROM journal_entries WHERE source_outsourcing_id = p_payment;
  SELECT * INTO p FROM outsourcing_payments WHERE id = p_payment;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT counterparty_id, name INTO v_cp, v_name FROM models WHERE id = p.model_id;
  INSERT INTO journal_entries (tenant_id, entry_date, memo, source_outsourcing_id)
  VALUES (p.tenant_id, p.pay_date, '외주용역비 · ' || v_name || COALESCE(' · ' || p.memo, ''), p.id) RETURNING id INTO v_je;
  INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order) VALUES
    (v_je, p.tenant_id, p.pay_date, ensure_key_account(p.tenant_id, 'outsourcing_expense', '외주용역비', '판관비'), v_cp, p.gross, 0, 1),
    (v_je, p.tenant_id, p.pay_date, ensure_key_account(p.tenant_id, 'accrued_payable', '미지급금', '유동부채'), v_cp, 0, p.net, 3);
  IF p.income_tax + p.local_tax > 0 THEN
    INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order)
    VALUES (v_je, p.tenant_id, p.pay_date, ensure_key_account(p.tenant_id, 'withholding', '예수금', '유동부채'), v_cp, 0, p.income_tax + p.local_tax, 2);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION outsourcing_payments_after_change() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM outsourcing_post(NEW.id);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_outsourcing_payments_after_change ON outsourcing_payments;
CREATE TRIGGER trg_outsourcing_payments_after_change AFTER INSERT OR UPDATE ON outsourcing_payments
FOR EACH ROW EXECUTE FUNCTION outsourcing_payments_after_change();

-- 모델 이름·거래처가 바뀌면 그 사람 지급 전표도 다시
CREATE OR REPLACE FUNCTION models_outsourcing_repost() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE v UUID;
BEGIN
  IF NEW.counterparty_id IS DISTINCT FROM OLD.counterparty_id OR NEW.name IS DISTINCT FROM OLD.name THEN
    FOR v IN SELECT id FROM outsourcing_payments WHERE model_id = NEW.id LOOP PERFORM outsourcing_post(v); END LOOP;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_models_outsourcing_repost ON models;
CREATE TRIGGER trg_models_outsourcing_repost AFTER UPDATE ON models
FOR EACH ROW EXECUTE FUNCTION models_outsourcing_repost();

-- 신고용 목록 (그 달 지급분, 주민번호는 가림)
CREATE OR REPLACE FUNCTION outsourcing_month(p_month DATE)
RETURNS TABLE (id UUID, pay_date DATE, model_id UUID, name TEXT, national_id_mask TEXT, income_code TEXT,
               gross BIGINT, income_tax BIGINT, local_tax BIGINT, net BIGINT, memo TEXT, counterparty TEXT)
LANGUAGE sql STABLE AS $$
  SELECT p.id, p.pay_date, m.id, m.name, m.national_id_mask, m.income_code, p.gross, p.income_tax, p.local_tax, p.net, p.memo, c.name
    FROM outsourcing_payments p
    JOIN models m ON m.id = p.model_id
    LEFT JOIN counterparties c ON c.id = m.counterparty_id
   WHERE p.tenant_id = current_tenant_id()
     AND p.pay_date >= date_trunc('month', p_month)::date
     AND p.pay_date < (date_trunc('month', p_month) + INTERVAL '1 month')::date
   ORDER BY p.pay_date, m.name
$$;
GRANT EXECUTE ON FUNCTION outsourcing_month(DATE) TO authenticated;

-- ── 9. 주민번호 쓰기·읽기 (내 매장 것만) ──────────────────────
CREATE OR REPLACE FUNCTION set_national_id(p_kind TEXT, p_id UUID, p_value TEXT) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE v_digits TEXT := regexp_replace(COALESCE(p_value, ''), '\D', '', 'g'); v_key TEXT; v_enc BYTEA; v_mask TEXT; v_n INT;
BEGIN
  IF current_tenant_id() IS NULL THEN RAISE EXCEPTION '로그인 정보가 없어요'; END IF;
  IF v_digits = '' THEN v_enc := NULL; v_mask := NULL;
  ELSIF length(v_digits) <> 13 THEN RAISE EXCEPTION '주민번호는 13자리예요';
  ELSE
    SELECT decrypted_secret INTO v_key FROM vault.decrypted_secrets WHERE name = 'national_id_key';
    v_enc  := pgp_sym_encrypt(v_digits, v_key);
    v_mask := substr(v_digits, 1, 6) || '-' || substr(v_digits, 7, 1) || '******';
  END IF;
  IF p_kind = 'model' THEN
    UPDATE models SET national_id_enc = v_enc, national_id_mask = v_mask, updated_at = now() WHERE id = p_id AND tenant_id = current_tenant_id();
  ELSIF p_kind = 'employee' THEN
    UPDATE employees SET national_id_enc = v_enc, national_id_mask = v_mask, updated_at = now() WHERE id = p_id AND tenant_id = current_tenant_id();
  ELSE RAISE EXCEPTION 'kind 는 model / employee';
  END IF;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n = 0 THEN RAISE EXCEPTION '대상을 찾지 못했어요'; END IF;
  RETURN v_mask;
END $$;

CREATE OR REPLACE FUNCTION get_national_id(p_kind TEXT, p_id UUID) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE v_enc BYTEA; v_key TEXT; v TEXT;
BEGIN
  IF current_tenant_id() IS NULL THEN RAISE EXCEPTION '로그인 정보가 없어요'; END IF;
  IF p_kind = 'model' THEN SELECT national_id_enc INTO v_enc FROM models WHERE id = p_id AND tenant_id = current_tenant_id();
  ELSIF p_kind = 'employee' THEN SELECT national_id_enc INTO v_enc FROM employees WHERE id = p_id AND tenant_id = current_tenant_id();
  ELSE RAISE EXCEPTION 'kind 는 model / employee';
  END IF;
  IF v_enc IS NULL THEN RETURN NULL; END IF;
  SELECT decrypted_secret INTO v_key FROM vault.decrypted_secrets WHERE name = 'national_id_key';
  v := pgp_sym_decrypt(v_enc, v_key);
  RETURN substr(v, 1, 6) || '-' || substr(v, 7);
END $$;

REVOKE ALL ON FUNCTION set_national_id(TEXT, UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION get_national_id(TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION set_national_id(TEXT, UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION get_national_id(TEXT, UUID) TO authenticated;

COMMIT;

-- 확인: 키 붙은 계정 · 새 표 · 암호화 키 있음
SELECT a.name, a.system_key FROM accounts a WHERE a.system_key IN ('withholding', 'accrued_payable', 'taxes_dues', 'welfare', 'outsourcing_expense', 'salaries') ORDER BY a.tenant_id, a.code;
SELECT table_name FROM information_schema.tables WHERE table_name IN ('employees', 'employee_pay_settings', 'insurance_rates', 'insurance_bills', 'income_tax_tables', 'income_tax_brackets', 'outsourcing_payments') ORDER BY 1;
SELECT count(*) AS key_ok FROM vault.secrets WHERE name = 'national_id_key';
