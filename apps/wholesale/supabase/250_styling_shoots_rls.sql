-- ============================================================
-- 250: 스타일링 촬영 회차(styling_shoots) 보안 규칙 — "촬영 목록 불러오기 실패: new row violates row-level security"
--
-- 작성: 2026-12-01
-- 증상: 스타일링 화면이 촬영 목록을 못 읽음 → 진행 중 회차가 없다고 보고 새로 만들려다 막힘.
-- 원인: styling_shoots 에 보안(RLS)이 켜져 있는데 규칙이 하나도 없음 → 로그인해도 0줄로 보이고 추가도 막힘.
--   (데이터는 멀쩡: 11/30 촬영 마감 1개 + 다음 촬영 진행 중 1개, 코디 13줄)
-- 해결: 끄지 않고 247 과 같은 "자기 매장만" 규칙을 붙임. 로그인한 매장은 읽기·쓰기 되고, 공개키로는 안 보임.
-- ============================================================

-- 247 에서 만든 함수 (혹시 없을 때를 위해 같은 정의)
CREATE OR REPLACE FUNCTION current_tenant_id() RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(auth.jwt() -> 'app_metadata' ->> 'tenant_id', '')::uuid
$$;

ALTER TABLE styling_shoots ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON styling_shoots;
CREATE POLICY tenant_only ON styling_shoots FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- 확인: rls = true, policies = 1
SELECT c.relrowsecurity AS rls,
       (SELECT count(*) FROM pg_policies p WHERE p.tablename = 'styling_shoots') AS policies
  FROM pg_class c WHERE c.relname = 'styling_shoots';
