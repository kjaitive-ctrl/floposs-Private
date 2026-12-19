-- ============================================================
-- 288: 촬영 루틴 — 일정 프로젝트에 단계(기획~업로드) (2026-12-19)
--
-- 사장 결정 (12-19):
--   - 루틴 틀(촬영 = 기획·샘플·코디·악세·촬영·보정·업로드)로 "촬영1", "촬영2" 프로젝트를 만들고
--     단계를 달력에 끌어 넣음. 프로젝트 = 진행도, 달력 = 일정.
--   - 촬영 두 개가 맞물려 가도 구분이 잘 돼야 함 → 촬영마다 자기 줄·색.
--
-- 구조:
--   schedule_templates     = 루틴 틀 (단계 이름 배열). 고쳐도 이미 만든 프로젝트는 안 바뀜
--   schedule_projects.template_id = 어느 틀로 만든 프로젝트인지 (NULL = 일반 프로젝트)
--   schedule_project_steps = 프로젝트의 단계. 날짜가 없어도 존재
--   schedule_events.step_id = 달력에 넣은 단계 (단계 하나 = 일정 하나). 달력에서 빼면 일정만 지워지고 단계는 남음
--   단계 ↔ 일정의 이름·완료는 트리거가 양쪽을 맞춤
-- 두 번 실행해도 됨.
-- [[project_retail_work_routines]] [[feedback_supabase_new_table_rls]]
-- ============================================================

BEGIN;

-- ── 1. 루틴 틀 ──
CREATE TABLE IF NOT EXISTS schedule_templates (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  steps       TEXT[] NOT NULL CHECK (cardinality(steps) > 0),
  next_no     INT  NOT NULL DEFAULT 1,          -- 다음에 만들 번호 (촬영N). 지운 번호는 다시 안 씀
  is_active   BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_schedule_templates_tenant ON schedule_templates(tenant_id);

ALTER TABLE schedule_projects
  ADD COLUMN IF NOT EXISTS template_id UUID REFERENCES schedule_templates(id) ON DELETE SET NULL;

-- ── 2. 단계 ──
CREATE TABLE IF NOT EXISTS schedule_project_steps (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id  UUID NOT NULL REFERENCES schedule_projects(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  sort_order  INT  NOT NULL DEFAULT 0,
  is_done     BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_schedule_project_steps_project ON schedule_project_steps(project_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_schedule_project_steps_tenant ON schedule_project_steps(tenant_id);

ALTER TABLE schedule_events
  ADD COLUMN IF NOT EXISTS step_id UUID REFERENCES schedule_project_steps(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS uq_schedule_events_step ON schedule_events(step_id);  -- NULL 은 여러 개 가능

-- ── 3. 권한 (자기 매장만) ──
ALTER TABLE schedule_templates ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON schedule_templates;
CREATE POLICY tenant_only ON schedule_templates FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
ALTER TABLE schedule_project_steps ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON schedule_project_steps;
CREATE POLICY tenant_only ON schedule_project_steps FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON schedule_templates, schedule_project_steps TO authenticated;

-- ── 4. 단계 ↔ 일정 맞추기 ──
-- 일정에 단계가 붙으면 프로젝트·이름·완료는 단계 것을 씀. 다른 프로젝트로는 못 옮김
CREATE OR REPLACE FUNCTION schedule_events_from_step() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE s schedule_project_steps%ROWTYPE;
BEGIN
  IF NEW.step_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.step_id IS NOT DISTINCT FROM OLD.step_id THEN
    NEW.project_id := OLD.project_id;
    RETURN NEW;
  END IF;
  SELECT * INTO s FROM schedule_project_steps WHERE id = NEW.step_id AND tenant_id = NEW.tenant_id;
  IF s.id IS NULL THEN RAISE EXCEPTION '루틴 단계를 찾을 수 없습니다 — 새로고침해 주세요'; END IF;
  NEW.project_id := s.project_id;
  NEW.title := s.title;
  NEW.is_done := s.is_done;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_schedule_events_from_step ON schedule_events;
CREATE TRIGGER trg_schedule_events_from_step BEFORE INSERT OR UPDATE ON schedule_events
FOR EACH ROW EXECUTE FUNCTION schedule_events_from_step();

CREATE OR REPLACE FUNCTION schedule_events_to_step() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.step_id IS NOT NULL THEN
    UPDATE schedule_project_steps SET title = NEW.title, is_done = NEW.is_done
     WHERE id = NEW.step_id AND (title, is_done) IS DISTINCT FROM (NEW.title, NEW.is_done);
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_schedule_events_to_step ON schedule_events;
CREATE TRIGGER trg_schedule_events_to_step AFTER UPDATE ON schedule_events
FOR EACH ROW EXECUTE FUNCTION schedule_events_to_step();

CREATE OR REPLACE FUNCTION schedule_steps_to_event() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE schedule_events SET title = NEW.title, is_done = NEW.is_done
   WHERE step_id = NEW.id AND (title, is_done) IS DISTINCT FROM (NEW.title, NEW.is_done);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_schedule_steps_to_event ON schedule_project_steps;
CREATE TRIGGER trg_schedule_steps_to_event AFTER UPDATE ON schedule_project_steps
FOR EACH ROW EXECUTE FUNCTION schedule_steps_to_event();

-- ── 5. 틀로 프로젝트 만들기 (번호 매기기 + 단계 전부, 한 번에) ──
CREATE OR REPLACE FUNCTION schedule_start_routine(p_template UUID, p_color TEXT) RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE v_tenant UUID := current_tenant_id(); t schedule_templates%ROWTYPE; v_id UUID;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  UPDATE schedule_templates SET next_no = next_no + 1
   WHERE id = p_template AND tenant_id = v_tenant AND is_active RETURNING * INTO t;
  IF t.id IS NULL THEN RAISE EXCEPTION '루틴 틀을 찾을 수 없습니다 — 새로고침해 주세요'; END IF;
  INSERT INTO schedule_projects (tenant_id, name, color, sort_order, template_id)
  VALUES (v_tenant, t.name || (t.next_no - 1), COALESCE(p_color, 'sky'),
          (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM schedule_projects WHERE tenant_id = v_tenant), t.id)
  RETURNING id INTO v_id;
  INSERT INTO schedule_project_steps (tenant_id, project_id, title, sort_order)
  SELECT v_tenant, v_id, s.title, s.ord FROM unnest(t.steps) WITH ORDINALITY AS s(title, ord);
  RETURN v_id;
END $$;
GRANT EXECUTE ON FUNCTION schedule_start_routine(UUID, TEXT) TO authenticated;

-- ── 6. 기본 틀 "촬영" (일정 프로젝트를 쓰는 매장) ──
INSERT INTO schedule_templates (tenant_id, name, steps)
SELECT t.tenant_id, '촬영', ARRAY['기획', '샘플', '코디', '악세', '촬영', '보정', '업로드']
  FROM (SELECT DISTINCT tenant_id FROM schedule_projects) t
 WHERE NOT EXISTS (SELECT 1 FROM schedule_templates x WHERE x.tenant_id = t.tenant_id);

NOTIFY pgrst, 'reload schema';

COMMIT;

-- 확인: 촬영 틀 1줄, 단계 7개
SELECT name, steps, next_no FROM schedule_templates;
