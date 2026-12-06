-- ============================================================
-- 259: 감가상각 — 고정자산 등록 + 매월 말일 감가상각 전표 자동
--
-- 작성: 2026-12-06
-- 사장 결정
--   - 감가상각은 세법(법인세법 시행규칙 별표5) 기준내용연수: 비품·차량 5년, 건물(연와·블록·콘크리트) 20년, 건물(철근콘크리트·철골) 40년
--   - 방법 = 정액법 (잔존가치 0, 월할 — 산 달부터 셈). 즉시상각(산 달에 전액)도 고를 수 있음
--   - 등록 = 차변이 자산(비유동자산)인 전표를 골라서. 시스템 이전 자산은 직접 등록 + 이미 상각한 누계액
--   - 매월 말일 "감가상각비 / 감가상각누계액" 전표 자동, 연수가 끝나면 멈춤. 현금과 무관(입출금에 안 나옴)
-- 계산
--   - 그 달 금액 = (취득가 - 지금까지 누계) ÷ 남은 개월 (원 단위 버림), 마지막 달에 나머지 → 누계가 정확히 취득가가 됨
--   - 자산을 고치면(취득가·날짜·연수·방법·이월누계) 그 자산 전표를 지우고 다시 만듦. 자산을 지우면 전표도 같이 지워짐
-- 자동 실행
--   - 화면(감가상각·전표 탭)을 열 때 depreciation_run() — 지난 말일까지 빠진 달을 채움
--   - pg_cron 이 켜져 있으면 매일 새벽에도 depreciation_run_all() (모든 매장)
-- ============================================================

BEGIN;

CREATE OR REPLACE FUNCTION current_tenant_id() RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(auth.jwt() -> 'app_metadata' ->> 'tenant_id', '')::uuid
$$;

-- ── 고정자산 ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS fixed_assets (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID NOT NULL DEFAULT current_tenant_id() REFERENCES tenants(id) ON DELETE CASCADE,
  name                   TEXT NOT NULL,
  asset_type             TEXT NOT NULL DEFAULT 'equipment'
                         CHECK (asset_type IN ('equipment', 'building_masonry', 'building_rc', 'other')),
  account_id             UUID REFERENCES accounts(id) ON DELETE SET NULL,          -- 자산 계정 (비품 등)
  source_journal_line_id UUID UNIQUE REFERENCES journal_lines(id) ON DELETE SET NULL, -- 고른 전표 줄 (직접 등록이면 NULL)
  acquired_date          DATE NOT NULL,
  cost                   BIGINT NOT NULL CHECK (cost > 0),                           -- 취득가 (부가세 뺀 금액)
  useful_life_years      INT NOT NULL CHECK (useful_life_years BETWEEN 1 AND 60),
  method                 TEXT NOT NULL DEFAULT 'straight' CHECK (method IN ('straight', 'immediate')),
  opening_accumulated    BIGINT NOT NULL DEFAULT 0 CHECK (opening_accumulated >= 0), -- 시스템 이전에 이미 상각한 누계
  opening_through        DATE,                                                       -- 그 누계가 어느 달까지인지 (그 다음 달부터 자동)
  memo                   TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (opening_accumulated <= cost),
  CHECK (opening_accumulated = 0 OR opening_through IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_fixed_assets_tenant ON fixed_assets(tenant_id);

ALTER TABLE fixed_assets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON fixed_assets;
CREATE POLICY tenant_only ON fixed_assets FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

-- 감가상각 전표 = 자산에 묶임 (자산 지우면 같이 지워짐)
ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS source_asset_id UUID REFERENCES fixed_assets(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS idx_journal_entries_asset_month
  ON journal_entries(source_asset_id, entry_date) WHERE source_asset_id IS NOT NULL;

-- ── 계정 찾기/만들기 (이름으로, 없으면 만듦) ──────────────────
CREATE OR REPLACE FUNCTION ensure_named_account(p_tenant UUID, p_name TEXT, p_gubun TEXT) RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE v_id UUID;
BEGIN
  SELECT id INTO v_id FROM accounts WHERE tenant_id = p_tenant AND name = p_name AND is_active ORDER BY code LIMIT 1;
  IF v_id IS NULL THEN
    INSERT INTO accounts (tenant_id, name, gubun) VALUES (p_tenant, p_name, p_gubun) RETURNING id INTO v_id;
  END IF;
  RETURN v_id;
END $$;

-- 오늘(한국) 기준 "말일이 지난" 마지막 달의 1일 — 말일 당일이면 그 달 포함
CREATE OR REPLACE FUNCTION depreciation_last_due_month() RETURNS DATE
LANGUAGE sql STABLE AS $$
  SELECT (date_trunc('month', (now() AT TIME ZONE 'Asia/Seoul')::date + 1) - INTERVAL '1 month')::date
$$;

-- ── 자산 하나: 빠진 달 전표 채우기 ───────────────────────────
CREATE OR REPLACE FUNCTION depreciation_post_asset(p_asset UUID) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
  a          fixed_assets%ROWTYPE;
  v_months   INT;
  v_start    DATE;
  v_end      DATE;
  v_first    DATE;
  v_last     DATE;
  v_m        DATE;
  v_acc      BIGINT;
  v_left     INT;
  v_amt      BIGINT;
  v_exp      UUID;
  v_accum    UUID;
  v_je       UUID;
  v_n        INT := 0;
BEGIN
  SELECT * INTO a FROM fixed_assets WHERE id = p_asset;
  IF NOT FOUND THEN RETURN 0; END IF;

  v_months := CASE a.method WHEN 'immediate' THEN 1 ELSE a.useful_life_years * 12 END;
  v_start  := date_trunc('month', a.acquired_date)::date;
  v_end    := (v_start + make_interval(months => v_months - 1))::date;
  v_first  := GREATEST(v_start, CASE WHEN a.opening_through IS NULL THEN v_start
                                     ELSE (date_trunc('month', a.opening_through) + INTERVAL '1 month')::date END);
  v_last   := LEAST(v_end, depreciation_last_due_month());
  IF v_first > v_last THEN RETURN 0; END IF;

  v_exp   := ensure_named_account(a.tenant_id, '감가상각비', '판관비');
  v_accum := ensure_named_account(a.tenant_id, '감가상각누계액', '비유동자산');

  v_m := v_first;
  WHILE v_m <= v_last LOOP
    IF NOT EXISTS (SELECT 1 FROM journal_entries
                    WHERE source_asset_id = a.id AND entry_date = (v_m + INTERVAL '1 month' - INTERVAL '1 day')::date) THEN
      -- 지금까지 누계 = 이월 누계 + 이 자산 전표 합 (이 달 이전)
      SELECT a.opening_accumulated + COALESCE(SUM(l.debit_amount), 0) INTO v_acc
        FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id AND l.debit_amount > 0
       WHERE e.source_asset_id = a.id AND e.entry_date < v_m;
      v_left := (EXTRACT(YEAR FROM age(v_end, v_m)) * 12 + EXTRACT(MONTH FROM age(v_end, v_m)))::INT + 1;
      v_amt := CASE WHEN v_m = v_end THEN a.cost - v_acc ELSE (a.cost - v_acc) / v_left END;
      IF v_amt > 0 THEN
        INSERT INTO journal_entries (tenant_id, entry_date, memo, source_asset_id)
        VALUES (a.tenant_id, (v_m + INTERVAL '1 month' - INTERVAL '1 day')::date, '감가상각 · ' || a.name, a.id)
        RETURNING id INTO v_je;
        INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, debit_amount, credit_amount, sort_order) VALUES
          (v_je, a.tenant_id, (v_m + INTERVAL '1 month' - INTERVAL '1 day')::date, v_exp,   v_amt, 0, 1),
          (v_je, a.tenant_id, (v_m + INTERVAL '1 month' - INTERVAL '1 day')::date, v_accum, 0, v_amt, 2);
        v_n := v_n + 1;
      END IF;
    END IF;
    v_m := (v_m + INTERVAL '1 month')::date;
  END LOOP;
  RETURN v_n;
END $$;

-- 로그인 매장 전체 (화면 열 때)
CREATE OR REPLACE FUNCTION depreciation_run() RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE r RECORD; v_n INT := 0;
BEGIN
  IF current_tenant_id() IS NULL THEN RETURN 0; END IF;
  FOR r IN SELECT id FROM fixed_assets WHERE tenant_id = current_tenant_id() LOOP
    v_n := v_n + depreciation_post_asset(r.id);
  END LOOP;
  RETURN v_n;
END $$;
GRANT EXECUTE ON FUNCTION depreciation_run() TO authenticated;

-- 모든 매장 (pg_cron 용 — 로그인 없이 돎, 화면에서는 못 부름)
CREATE OR REPLACE FUNCTION depreciation_run_all() RETURNS INT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r RECORD; v_n INT := 0;
BEGIN
  FOR r IN SELECT id FROM fixed_assets LOOP
    v_n := v_n + depreciation_post_asset(r.id);
  END LOOP;
  RETURN v_n;
END $$;
REVOKE EXECUTE ON FUNCTION depreciation_run_all() FROM PUBLIC, anon, authenticated;

-- 자산을 만들거나 계산에 영향 주는 값을 고치면 → 그 자산 전표 다시 만듦
CREATE OR REPLACE FUNCTION fixed_assets_after_change() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.cost, NEW.acquired_date, NEW.useful_life_years, NEW.method, NEW.opening_accumulated, NEW.opening_through, NEW.name)
       IS DISTINCT FROM (OLD.cost, OLD.acquired_date, OLD.useful_life_years, OLD.method, OLD.opening_accumulated, OLD.opening_through, OLD.name) THEN
    DELETE FROM journal_entries WHERE source_asset_id = NEW.id;
  END IF;
  PERFORM depreciation_post_asset(NEW.id);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_fixed_assets_after_change ON fixed_assets;
CREATE TRIGGER trg_fixed_assets_after_change AFTER INSERT OR UPDATE ON fixed_assets
FOR EACH ROW EXECUTE FUNCTION fixed_assets_after_change();

-- ── 고를 수 있는 전표 줄: 차변 · 비유동자산 (누계액·보증금 제외) · 아직 등록 안 한 것 ──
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
     AND a.gubun = '비유동자산'
     AND a.name NOT IN ('감가상각누계액', '임차보증금')
     AND e.source_asset_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM fixed_assets f WHERE f.source_journal_line_id = l.id)
   ORDER BY e.entry_date DESC, e.entry_no DESC
   LIMIT 500
$$;
GRANT EXECUTE ON FUNCTION depreciation_candidates() TO authenticated;

-- ── 자산 목록 + 기준일까지 누계·장부가·그 해 상각비·월 상각비 ──
CREATE OR REPLACE FUNCTION depreciation_asset_list(p_as_of DATE)
RETURNS TABLE (id UUID, name TEXT, asset_type TEXT, account_name TEXT, acquired_date DATE, cost BIGINT,
               useful_life_years INT, method TEXT, opening_accumulated BIGINT, opening_through DATE,
               source_journal_line_id UUID, memo TEXT,
               end_month DATE, accumulated BIGINT, book_value BIGINT, year_amount BIGINT, last_amount BIGINT)
LANGUAGE sql STABLE AS $$
  SELECT f.id, f.name, f.asset_type, a.name, f.acquired_date, f.cost, f.useful_life_years, f.method,
         f.opening_accumulated, f.opening_through, f.source_journal_line_id, f.memo,
         (date_trunc('month', f.acquired_date)
           + make_interval(months => CASE f.method WHEN 'immediate' THEN 1 ELSE f.useful_life_years * 12 END - 1))::date,
         f.opening_accumulated + COALESCE(p.upto, 0),
         f.cost - f.opening_accumulated - COALESCE(p.upto, 0),
         COALESCE(p.this_year, 0),
         COALESCE(p.last_amt, 0)
    FROM fixed_assets f
    LEFT JOIN accounts a ON a.id = f.account_id
    LEFT JOIN LATERAL (
      SELECT SUM(l.debit_amount) FILTER (WHERE e.entry_date <= p_as_of)                                   AS upto,
             SUM(l.debit_amount) FILTER (WHERE e.entry_date <= p_as_of
                                          AND date_trunc('year', e.entry_date) = date_trunc('year', p_as_of)) AS this_year,
             (ARRAY_AGG(l.debit_amount ORDER BY e.entry_date DESC) FILTER (WHERE e.entry_date <= p_as_of))[1] AS last_amt
        FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id AND l.debit_amount > 0
       WHERE e.source_asset_id = f.id
    ) p ON true
   WHERE f.tenant_id = current_tenant_id()
   ORDER BY f.acquired_date DESC, f.name
$$;
GRANT EXECUTE ON FUNCTION depreciation_asset_list(DATE) TO authenticated;

COMMIT;

-- 매일 새벽 3시(한국) 자동 — pg_cron 이 켜져 있을 때만 (없으면 화면 열 때 채움)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'depreciation_run_all';
    PERFORM cron.schedule('depreciation_run_all', '0 18 * * *', 'SELECT depreciation_run_all()');
    RAISE NOTICE 'pg_cron 예약됨';
  ELSE
    RAISE NOTICE 'pg_cron 없음 — 화면 열 때 채움';
  END IF;
END $$;

-- 확인
SELECT proname FROM pg_proc WHERE proname IN ('depreciation_run', 'depreciation_post_asset', 'depreciation_candidates', 'depreciation_asset_list') ORDER BY 1;
