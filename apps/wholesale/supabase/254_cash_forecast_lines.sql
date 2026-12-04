-- ============================================================
-- 254: 정산예정액 줄을 여러 개로 — 이름 고치기, [+] 로 줄 추가, [×] 로 줄 빼기
--
-- 작성: 2026-12-04  (252 의 한 줄짜리 정산예정액을 대체)
-- 사장 요청: 정산예정액 줄 이름(앞 칸)을 고칠 수 있게, + 로 칸을 늘리고 줄일 수 있게
--   (예: 카카오스타일 정산예정 / 에이블리 정산예정 …). 여전히 메모용 — 잔액·합계·전표와 무관.
-- 기존 숫자는 "정산예정액" 줄 하나로 그대로 옮김.
-- ============================================================

BEGIN;

CREATE OR REPLACE FUNCTION current_tenant_id() RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(auth.jwt() -> 'app_metadata' ->> 'tenant_id', '')::uuid
$$;

CREATE TABLE IF NOT EXISTS cash_forecast_lines (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title      TEXT NOT NULL DEFAULT '정산예정액',
  sort_order INT NOT NULL DEFAULT 0,
  is_active  BOOLEAN NOT NULL DEFAULT true,   -- [×] = 목록에서만 뺌 (숫자는 남김)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cash_forecast_lines_tenant ON cash_forecast_lines(tenant_id, sort_order);

ALTER TABLE cash_forecast_lines ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON cash_forecast_lines;
CREATE POLICY tenant_only ON cash_forecast_lines FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

-- 매장마다 기본 줄 하나 (기존 숫자가 있거나 회계를 쓰는 매장)
INSERT INTO cash_forecast_lines (tenant_id, title)
SELECT t.tenant_id, '정산예정액'
  FROM (SELECT tenant_id FROM cash_forecasts UNION SELECT tenant_id FROM bank_accounts) t
 WHERE NOT EXISTS (SELECT 1 FROM cash_forecast_lines l WHERE l.tenant_id = t.tenant_id);

-- 숫자 칸은 줄에 속함
ALTER TABLE cash_forecasts ADD COLUMN IF NOT EXISTS line_id UUID REFERENCES cash_forecast_lines(id) ON DELETE CASCADE;
UPDATE cash_forecasts f
   SET line_id = (SELECT l.id FROM cash_forecast_lines l WHERE l.tenant_id = f.tenant_id ORDER BY l.created_at LIMIT 1)
 WHERE f.line_id IS NULL;
ALTER TABLE cash_forecasts ALTER COLUMN line_id SET NOT NULL;
ALTER TABLE cash_forecasts DROP CONSTRAINT IF EXISTS cash_forecasts_pkey;
ALTER TABLE cash_forecasts ADD PRIMARY KEY (line_id, txn_date);

COMMIT;

-- 확인: 줄 1개(정산예정액), 숫자 칸 전부 줄에 붙음 (no_line 0)
SELECT l.title, (SELECT count(*) FROM cash_forecasts f WHERE f.line_id = l.id) AS cells FROM cash_forecast_lines l;
SELECT count(*) AS no_line FROM cash_forecasts WHERE line_id IS NULL;
