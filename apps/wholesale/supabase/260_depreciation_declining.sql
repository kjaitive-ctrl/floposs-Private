-- ============================================================
-- 260: 감가상각 정률법 추가 + 세법 비망가액(1,000원) — 259 계산을 "일정표" 하나로
--
-- 작성: 2026-12-06
-- 사장: 감가상각방법 신고를 안 함 → 비품(아이폰 등)은 세법상 정률법 (법인세법 시행령 26조 ④, 건물은 정액법)
-- 세법 정률법 (시행령 26조, 시행규칙 별표4)
--   - 상각률 = 1 - 0.05^(1/연수), 소수 셋째 자리 올림 (5년 0.451, 4년 0.528, 6년 0.394 — 별표4 와 같음)
--   - 해마다: 연초 미상각잔액 × 상각률 × (그 해 보유 개월 ÷ 12), 원 단위 버림
--   - 미상각잔액이 처음으로 취득가 5% 이하가 되는 해에 남은 잔액까지 상각
--   - 그 해 금액은 그 해 달마다 고르게 나눠 매월 말일 전표 (끝자리는 12월)
-- 비망가액 (시행령 26조 ⑦): 다 상각해도 취득가 5% 와 1,000원 중 적은 금액은 장부에 남김 — 정액·정률 둘 다
-- 상각 시작월(start_month): 비우면 산 달. 넣으면 그 달부터 (보유 개월·정액 끝나는 달도 그 기준)
-- 이월(시스템 이전) 누계: opening_through 다음 달부터 이어서. 정률법은 해 단위라 12월 말까지로 넣어야 정확
--   (누계 0 + 12월 말 = "그 해 장부엔 상각 안 함" → 다음 해 1월부터 전체 금액 기준으로 시작)
-- 계산은 depreciation_schedule(자산) 한 곳 — 전표 만들기·목록·끝나는 달 모두 이걸 씀
-- ============================================================

BEGIN;

ALTER TABLE fixed_assets DROP CONSTRAINT IF EXISTS fixed_assets_method_check;
ALTER TABLE fixed_assets ADD CONSTRAINT fixed_assets_method_check CHECK (method IN ('straight', 'declining', 'immediate'));
-- 상각 시작월 (비우면 산 달) — 사장: 아이폰은 11/30 에 샀지만 2025-12 부터 상각
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS start_month DATE;

-- 누계 0 이어도 "언제까지 장부 처리 끝났는지" 넣을 수 있게 (259 CHECK 그대로 둠: 누계>0 이면 날짜 필수)

-- 세법 정률 상각률
CREATE OR REPLACE FUNCTION declining_rate(p_years INT) RETURNS NUMERIC
LANGUAGE sql IMMUTABLE AS $$
  SELECT CEIL((1 - power(0.05::numeric, 1.0 / p_years)) * 1000) / 1000
$$;

-- ── 자산 하나의 월별 일정 (이월 누계 다음 달부터 끝까지) ──
CREATE OR REPLACE FUNCTION depreciation_schedule(p_asset UUID)
RETURNS TABLE (month DATE, amount BIGINT)
LANGUAGE plpgsql STABLE AS $$
DECLARE
  a        fixed_assets%ROWTYPE;
  v_start  DATE;      -- 산 달
  v_first  DATE;      -- 시스템이 잡기 시작하는 달
  v_memo   BIGINT;    -- 비망가액
  v_acc    BIGINT;
  v_n      INT;
  v_end    DATE;
  v_m      DATE;
  v_left   INT;
  v_amt    BIGINT;
  v_rate   NUMERIC;
  v_y      INT;
  v_ys     DATE;      -- 그 해 첫 상각 달
  v_cnt    INT;       -- 그 해 상각 개월
  v_begin  BIGINT;
  v_yr     BIGINT;
  v_k      INT;
  v_guard  INT := 0;
BEGIN
  SELECT * INTO a FROM fixed_assets WHERE id = p_asset;
  IF NOT FOUND THEN RETURN; END IF;
  v_start := date_trunc('month', COALESCE(a.start_month, a.acquired_date))::date;
  v_first := GREATEST(v_start, CASE WHEN a.opening_through IS NULL THEN v_start
                                    ELSE (date_trunc('month', a.opening_through) + INTERVAL '1 month')::date END);
  v_memo  := LEAST(1000, a.cost / 20);
  v_acc   := a.opening_accumulated;

  IF a.method = 'immediate' THEN
    IF v_first <= v_start AND a.cost - v_acc > 0 THEN
      month := v_start; amount := a.cost - v_acc; RETURN NEXT;
    END IF;
    RETURN;
  END IF;

  IF a.method = 'straight' THEN
    v_n   := a.useful_life_years * 12;
    v_end := (v_start + make_interval(months => v_n - 1))::date;
    v_m   := v_first;
    WHILE v_m <= v_end AND a.cost - v_memo - v_acc > 0 LOOP
      v_left := (EXTRACT(YEAR FROM age(v_end, v_m)) * 12 + EXTRACT(MONTH FROM age(v_end, v_m)))::INT + 1;
      v_amt  := CASE WHEN v_m = v_end THEN a.cost - v_memo - v_acc ELSE (a.cost - v_memo - v_acc) / v_left END;
      IF v_amt > 0 THEN month := v_m; amount := v_amt; RETURN NEXT; v_acc := v_acc + v_amt; END IF;
      v_m := (v_m + INTERVAL '1 month')::date;
    END LOOP;
    RETURN;
  END IF;

  -- 정률법 (해 단위로 계산 → 그 해 달마다 나눔)
  v_rate := declining_rate(a.useful_life_years);
  v_y := EXTRACT(YEAR FROM v_first)::INT;
  LOOP
    v_guard := v_guard + 1;
    EXIT WHEN v_guard > 100;
    v_begin := a.cost - v_acc;
    EXIT WHEN v_begin <= v_memo;
    v_ys  := GREATEST(v_first, make_date(v_y, 1, 1));
    v_cnt := 13 - EXTRACT(MONTH FROM v_ys)::INT;
    v_yr  := FLOOR(v_begin * v_rate * v_cnt / 12);
    IF v_begin - v_yr <= a.cost * 5 / 100 THEN v_yr := v_begin - v_memo; END IF;   -- 5% 이하가 되는 해: 남은 것까지
    IF v_yr > 0 THEN
      FOR v_k IN 1..v_cnt LOOP
        v_amt := FLOOR(v_yr::numeric * v_k / v_cnt) - FLOOR(v_yr::numeric * (v_k - 1) / v_cnt);
        IF v_amt > 0 THEN
          month := (v_ys + make_interval(months => v_k - 1))::date; amount := v_amt; RETURN NEXT;
        END IF;
      END LOOP;
      v_acc := v_acc + v_yr;
    END IF;
    v_y := v_y + 1;
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION depreciation_schedule(UUID) TO authenticated;

-- ── 전표 채우기 = 일정 중 지난 말일까지, 아직 없는 달만 ──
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
      v_exp   := ensure_named_account(a.tenant_id, '감가상각비', '판관비');
      v_accum := ensure_named_account(a.tenant_id, '감가상각누계액', '비유동자산');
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

-- ── 목록: 끝나는 달·그 달 상각비도 일정에서 ──
DROP FUNCTION IF EXISTS depreciation_asset_list(DATE);
CREATE OR REPLACE FUNCTION depreciation_asset_list(p_as_of DATE)
RETURNS TABLE (id UUID, name TEXT, asset_type TEXT, account_name TEXT, acquired_date DATE, cost BIGINT,
               useful_life_years INT, method TEXT, opening_accumulated BIGINT, opening_through DATE,
               source_journal_line_id UUID, memo TEXT,
               end_month DATE, accumulated BIGINT, book_value BIGINT, year_amount BIGINT, last_amount BIGINT,
               start_month DATE)
LANGUAGE sql STABLE AS $$
  SELECT f.id, f.name, f.asset_type, a.name, f.acquired_date, f.cost, f.useful_life_years, f.method,
         f.opening_accumulated, f.opening_through, f.source_journal_line_id, f.memo,
         sch.end_month,
         f.opening_accumulated + COALESCE(p.upto, 0),
         f.cost - f.opening_accumulated - COALESCE(p.upto, 0),
         COALESCE(p.this_year, 0),
         COALESCE(sch.this_month, 0),
         f.start_month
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

-- 고치면 다시 만듦 — 상각 시작월도 포함
CREATE OR REPLACE FUNCTION fixed_assets_after_change() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.cost, NEW.acquired_date, NEW.start_month, NEW.useful_life_years, NEW.method, NEW.opening_accumulated, NEW.opening_through, NEW.name)
       IS DISTINCT FROM (OLD.cost, OLD.acquired_date, OLD.start_month, OLD.useful_life_years, OLD.method, OLD.opening_accumulated, OLD.opening_through, OLD.name) THEN
    DELETE FROM journal_entries WHERE source_asset_id = NEW.id;
  END IF;
  PERFORM depreciation_post_asset(NEW.id);
  RETURN NULL;
END $$;

COMMIT;

-- 확인: 5년 정률 상각률 0.451, 4년 0.528, 6년 0.394
SELECT declining_rate(5) AS r5, declining_rate(4) AS r4, declining_rate(6) AS r6;
