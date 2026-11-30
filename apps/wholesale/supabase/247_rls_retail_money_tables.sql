-- ============================================================
-- 247: 돈·계좌 관련 표 잠금 (RLS) — 로그인한 내 매장 줄만
--
-- 작성: 2026-11-30
-- 배경: 회계·주문 표가 RLS 꺼짐 + 정책 없음 → 브라우저에 노출되는 공개키(anon)만으로
--   거래처 계좌·주문이 조회됨(11-25 확인). 거래처 계좌를 대량으로 넣고 대량이체를 붙이기 전에 막음.
-- 규칙: 로그인 토큰 app_metadata.tenant_id = 줄의 tenant_id 일 때만 읽기/쓰기.
--   - retail 로그인 계정은 app_metadata.tenant_id 를 가짐 (TenantContext 가 같은 값 사용).
--   - 관리자 A/S 진입(impersonate)도 그 매장 계정 세션이라 그대로 통과.
--   - service_role(서버·스크립트)은 RLS 를 건너뜀.
--   - 이 표들은 retail 앱만 씀 (admin·wholesale·logi 코드에서 사용 없음 확인).
-- 함수들(트리거·RPC)은 호출자 권한이라 같은 규칙 안에서 동작 — 자기 매장 줄만 만들고 지움.
-- 되돌리기: 아래 표에 ALTER TABLE ... DISABLE ROW LEVEL SECURITY.
-- ============================================================

BEGIN;

CREATE OR REPLACE FUNCTION current_tenant_id() RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(auth.jwt() -> 'app_metadata' ->> 'tenant_id', '')::uuid
$$;
GRANT EXECUTE ON FUNCTION current_tenant_id() TO anon, authenticated;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'accounts', 'counterparties', 'cash_line_items', 'cash_entries',
    'journal_entries', 'journal_lines', 'cash_balance_anchors', 'accounting_periods',
    'purchase_order_items'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_only ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_only ON %I FOR ALL TO authenticated USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
  END LOOP;
END $$;

COMMIT;

-- 확인: 9개 모두 rls = true, 정책 tenant_only 1개씩
SELECT c.relname, c.relrowsecurity AS rls, count(p.policyname) AS policies
  FROM pg_class c LEFT JOIN pg_policies p ON p.tablename = c.relname AND p.schemaname = 'public'
 WHERE c.relnamespace = 'public'::regnamespace
   AND c.relname IN ('accounts', 'counterparties', 'cash_line_items', 'cash_entries', 'journal_entries',
                     'journal_lines', 'cash_balance_anchors', 'accounting_periods', 'purchase_order_items')
 GROUP BY c.relname, c.relrowsecurity ORDER BY c.relname;
