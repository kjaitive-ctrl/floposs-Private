-- ============================================================
-- 252: 회계 입출금 맨 위 "정산예정액" 줄 — 날짜별로 자유롭게 적는 숫자 (입금·출금·잔액·전표와 무관)
--
-- 작성: 2026-12-04
-- 사장 요청: 입금/출금과 별개로 정산 예정 금액을 날짜 칸에 적어 두고 보는 줄 하나.
--   통장에 찍힌 돈이 아니라서 cash_entries 에 넣지 않음 (넣으면 잔액·전표에 섞임).
-- ============================================================

BEGIN;

CREATE OR REPLACE FUNCTION current_tenant_id() RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(auth.jwt() -> 'app_metadata' ->> 'tenant_id', '')::uuid
$$;

CREATE TABLE IF NOT EXISTS cash_forecasts (
  tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  txn_date   DATE NOT NULL,
  amount     BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, txn_date)
);
COMMENT ON TABLE cash_forecasts IS '회계 입출금 맨 위 정산예정액 — 메모용 숫자, 잔액·전표 계산에 안 들어감';

ALTER TABLE cash_forecasts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON cash_forecasts;
CREATE POLICY tenant_only ON cash_forecasts FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

COMMIT;

-- 확인: rls = true, policies = 1
SELECT c.relrowsecurity AS rls,
       (SELECT count(*) FROM pg_policies p WHERE p.tablename = 'cash_forecasts') AS policies
  FROM pg_class c WHERE c.relname = 'cash_forecasts';
