-- ============================================================
-- 289: 일정 프로젝트 소속 — 촬영1·촬영2를 "언타일" 같은 프로젝트 아래에 (2026-12-22)
--
-- 사장 결정 (12-22):
--   - 루틴 프로젝트(촬영N)는 일반 프로젝트 한 곳에 소속될 수 있음. 달력에서 소속 프로젝트 바로 아래 줄.
--   - 한 단계만 (촬영1 아래에 또 소속 X). 소속 없음(NULL)도 됨 — 288 때처럼.
--   - 번호(촬영N)는 소속과 상관없이 이어짐. 소속 프로젝트를 지우면(is_active=false) 촬영도 화면에서 같이 숨김(앱).
-- 두 번 실행해도 됨. 적용 전에도 화면은 예전처럼 동작(소속 고르기만 안 보임).
-- [[project_retail_work_routines]]
-- ============================================================

BEGIN;

ALTER TABLE schedule_projects
  ADD COLUMN IF NOT EXISTS parent_id UUID REFERENCES schedule_projects(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_schedule_projects_parent ON schedule_projects(parent_id);

-- 소속 규칙: 같은 매장 + 소속 프로젝트는 일반 프로젝트(루틴 X, 자기도 소속 없음) + 자기 아래 소속이 있으면 자기는 소속 못 됨
CREATE OR REPLACE FUNCTION schedule_projects_check_parent() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE par schedule_projects%ROWTYPE;
BEGIN
  IF NEW.parent_id IS NULL THEN RETURN NEW; END IF;
  IF NEW.parent_id = NEW.id THEN RAISE EXCEPTION '자기 자신에 소속될 수 없습니다'; END IF;
  SELECT * INTO par FROM schedule_projects WHERE id = NEW.parent_id;
  IF par.id IS NULL OR par.tenant_id <> NEW.tenant_id THEN RAISE EXCEPTION '소속 프로젝트를 찾을 수 없습니다 — 새로고침해 주세요'; END IF;
  IF par.parent_id IS NOT NULL OR par.template_id IS NOT NULL THEN
    RAISE EXCEPTION '''%''에는 소속시킬 수 없습니다 (일반 프로젝트만)', par.name;
  END IF;
  IF EXISTS (SELECT 1 FROM schedule_projects WHERE parent_id = NEW.id) THEN
    RAISE EXCEPTION '아래에 소속된 프로젝트가 있어 다른 곳에 소속시킬 수 없습니다';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_schedule_projects_check_parent ON schedule_projects;
CREATE TRIGGER trg_schedule_projects_check_parent BEFORE INSERT OR UPDATE OF parent_id ON schedule_projects
FOR EACH ROW EXECUTE FUNCTION schedule_projects_check_parent();

-- 루틴 시작에 소속 추가 (p_parent 없이 부르면 288 과 같음)
DROP FUNCTION IF EXISTS schedule_start_routine(UUID, TEXT);
CREATE OR REPLACE FUNCTION schedule_start_routine(p_template UUID, p_color TEXT, p_parent UUID DEFAULT NULL) RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE v_tenant UUID := current_tenant_id(); t schedule_templates%ROWTYPE; v_id UUID;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  UPDATE schedule_templates SET next_no = next_no + 1
   WHERE id = p_template AND tenant_id = v_tenant AND is_active RETURNING * INTO t;
  IF t.id IS NULL THEN RAISE EXCEPTION '루틴 틀을 찾을 수 없습니다 — 새로고침해 주세요'; END IF;
  INSERT INTO schedule_projects (tenant_id, name, color, sort_order, template_id, parent_id)
  VALUES (v_tenant, t.name || (t.next_no - 1), COALESCE(p_color, 'sky'),
          (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM schedule_projects WHERE tenant_id = v_tenant), t.id, p_parent)
  RETURNING id INTO v_id;
  INSERT INTO schedule_project_steps (tenant_id, project_id, title, sort_order)
  SELECT v_tenant, v_id, s.title, s.ord FROM unnest(t.steps) WITH ORDINALITY AS s(title, ord);
  RETURN v_id;
END $$;
GRANT EXECUTE ON FUNCTION schedule_start_routine(UUID, TEXT, UUID) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;

-- 확인: 프로젝트와 소속 (지금은 전부 소속 없음)
SELECT p.name, par.name AS 소속, p.template_id IS NOT NULL AS 루틴
  FROM schedule_projects p LEFT JOIN schedule_projects par ON par.id = p.parent_id
 WHERE p.is_active ORDER BY p.sort_order;
