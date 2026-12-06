-- ============================================================
-- 261: 고정자산에 모델번호·일련번호 — 자산 대장(감가상각 탭)에 보이게
--
-- 작성: 2026-12-06
-- 사장: 자산 등록 때 취득일·자산명·모델번호·일련번호·정률/정액·자산유형·상각연한·취득가액·장부가액이 보여야 함
-- ============================================================

BEGIN;

ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS model_number  TEXT;   -- 예: MG8N4KH/A
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS serial_number TEXT;   -- 예: 기기 일련번호

-- 목록에 모델번호·일련번호도 (계산은 260 과 같음)
DROP FUNCTION IF EXISTS depreciation_asset_list(DATE);
CREATE OR REPLACE FUNCTION depreciation_asset_list(p_as_of DATE)
RETURNS TABLE (id UUID, name TEXT, asset_type TEXT, account_name TEXT, acquired_date DATE, cost BIGINT,
               useful_life_years INT, method TEXT, opening_accumulated BIGINT, opening_through DATE,
               source_journal_line_id UUID, memo TEXT,
               end_month DATE, accumulated BIGINT, book_value BIGINT, year_amount BIGINT, last_amount BIGINT,
               start_month DATE, model_number TEXT, serial_number TEXT)
LANGUAGE sql STABLE AS $$
  SELECT f.id, f.name, f.asset_type, a.name, f.acquired_date, f.cost, f.useful_life_years, f.method,
         f.opening_accumulated, f.opening_through, f.source_journal_line_id, f.memo,
         sch.end_month,
         f.opening_accumulated + COALESCE(p.upto, 0),
         f.cost - f.opening_accumulated - COALESCE(p.upto, 0),
         COALESCE(p.this_year, 0),
         COALESCE(sch.this_month, 0),
         f.start_month, f.model_number, f.serial_number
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

COMMIT;

-- 확인: 칸 2개
SELECT column_name FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name IN ('model_number', 'serial_number') ORDER BY 1;
