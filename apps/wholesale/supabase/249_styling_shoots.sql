-- ============================================================
-- 249: 스타일링 촬영 회차 — 촬영 끝나면 [촬영 마감] → 지난 목록으로, 새 빈 시트
--
-- 작성: 2026-11-30
-- 사장 결정:
--   - 촬영 회차(styling_shoots) 단위로 코디 줄을 묶음. 화면은 회차를 골라서 봄.
--   - 지난 회차도 수정 가능 (현장에서 바뀔 수 있음) → 마감은 "목록 정리" 표시일 뿐 잠금 아님.
--   - 마감할 때 안 들어온 샘플 칸은 새 시트로 넘기지 않음 (주문 탭에서 따로 추적).
--   - 이름: 새 시트는 '다음 촬영', 마감할 때 이름을 안 바꿨으면 'MM/DD 촬영' 으로 자동.
-- 칸 id 는 그대로 → 주문 줄 연결·사진(R2) 그대로.
-- 진행 중 회차는 매장당 1개 (부분 UNIQUE) — 마감 버튼 두 번 눌러도 시트 하나만.
-- 옛 화면(새로고침 전)이 shoot_id 없이 코디를 추가해도 진행 중 회차로 들어가게 트리거.
-- ============================================================

BEGIN;

CREATE TABLE IF NOT EXISTS styling_shoots (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title       TEXT NOT NULL DEFAULT '다음 촬영',
  shoot_date  DATE,                      -- 마감한 날 (= 촬영일)
  closed_at   TIMESTAMPTZ,               -- NULL = 진행 중
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_styling_shoots_tenant ON styling_shoots(tenant_id, deleted_at, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_styling_shoots_open
  ON styling_shoots(tenant_id) WHERE closed_at IS NULL AND deleted_at IS NULL;

ALTER TABLE styling_looks ADD COLUMN IF NOT EXISTS shoot_id UUID REFERENCES styling_shoots(id);
CREATE INDEX IF NOT EXISTS idx_styling_looks_shoot ON styling_looks(shoot_id, deleted_at, sort_order);

-- 기존 코디 줄 → 매장마다 진행 중 회차 하나로 묶기
INSERT INTO styling_shoots (tenant_id, created_at)
SELECT l.tenant_id, MIN(l.created_at)
  FROM styling_looks l
 WHERE l.shoot_id IS NULL
   AND NOT EXISTS (SELECT 1 FROM styling_shoots s
                    WHERE s.tenant_id = l.tenant_id AND s.closed_at IS NULL AND s.deleted_at IS NULL)
 GROUP BY l.tenant_id;

UPDATE styling_looks l
   SET shoot_id = s.id
  FROM styling_shoots s
 WHERE l.shoot_id IS NULL
   AND s.tenant_id = l.tenant_id AND s.closed_at IS NULL AND s.deleted_at IS NULL;

-- 진행 중 회차 찾기 (없으면 만듦)
CREATE OR REPLACE FUNCTION styling_open_shoot(p_tenant_id UUID)
RETURNS UUID
LANGUAGE plpgsql
AS $$
DECLARE v_id UUID;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(p_tenant_id::text || ':styling_shoot'));
  SELECT id INTO v_id FROM styling_shoots
   WHERE tenant_id = p_tenant_id AND closed_at IS NULL AND deleted_at IS NULL;
  IF v_id IS NULL THEN
    INSERT INTO styling_shoots (tenant_id) VALUES (p_tenant_id) RETURNING id INTO v_id;
  END IF;
  RETURN v_id;
END $$;
GRANT EXECUTE ON FUNCTION styling_open_shoot(UUID) TO anon, authenticated;

-- 코디 추가 시 shoot_id 없으면 진행 중 회차로
CREATE OR REPLACE FUNCTION styling_looks_default_shoot()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.shoot_id IS NULL THEN
    NEW.shoot_id := styling_open_shoot(NEW.tenant_id);
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_styling_looks_default_shoot ON styling_looks;
CREATE TRIGGER trg_styling_looks_default_shoot
  BEFORE INSERT ON styling_looks
  FOR EACH ROW EXECUTE FUNCTION styling_looks_default_shoot();

ALTER TABLE styling_looks ALTER COLUMN shoot_id SET NOT NULL;

-- [촬영 마감] — 이 회차 마감 + 새 빈 시트. 새 회차 id 돌려줌.
-- 이미 마감된 회차면 아무것도 안 바꾸고 진행 중 회차 id 만 돌려줌 (두 번 눌러도 안전).
CREATE OR REPLACE FUNCTION styling_close_shoot(p_shoot_id UUID)
RETURNS UUID
LANGUAGE plpgsql
AS $$
DECLARE
  v_shoot styling_shoots%ROWTYPE;
  v_today DATE := (now() AT TIME ZONE 'Asia/Seoul')::date;
BEGIN
  SELECT * INTO v_shoot FROM styling_shoots WHERE id = p_shoot_id AND deleted_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION '촬영 회차를 찾을 수 없습니다'; END IF;

  PERFORM pg_advisory_xact_lock(hashtext(v_shoot.tenant_id::text || ':styling_shoot'));
  SELECT * INTO v_shoot FROM styling_shoots WHERE id = p_shoot_id FOR UPDATE;

  IF v_shoot.closed_at IS NULL THEN
    UPDATE styling_shoots
       SET closed_at  = now(),
           shoot_date = COALESCE(shoot_date, v_today),
           title      = CASE WHEN trim(title) IN ('', '다음 촬영')
                             THEN to_char(COALESCE(shoot_date, v_today), 'MM/DD') || ' 촬영'
                             ELSE title END,
           updated_at = now()
     WHERE id = p_shoot_id;
  END IF;

  RETURN styling_open_shoot(v_shoot.tenant_id);
END $$;
GRANT EXECUTE ON FUNCTION styling_close_shoot(UUID) TO anon, authenticated;

COMMIT;

-- RLS: 스타일링 표들과 같게 끔 (241 함정 — 트랜잭션 밖에서 한 번 더)
ALTER TABLE styling_shoots DISABLE ROW LEVEL SECURITY;

-- 확인: 매장별 회차 / 회차 없는 코디 줄 0 이어야 함
SELECT s.tenant_id, s.title, s.closed_at, count(l.id) AS looks
  FROM styling_shoots s LEFT JOIN styling_looks l ON l.shoot_id = s.id AND l.deleted_at IS NULL
 GROUP BY s.id ORDER BY s.created_at;
SELECT count(*) AS looks_without_shoot FROM styling_looks WHERE shoot_id IS NULL;
