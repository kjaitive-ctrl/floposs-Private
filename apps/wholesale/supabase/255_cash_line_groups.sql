-- ============================================================
-- 255: 회계 입출금 줄 묶음(카테고리) — 밑작업
--
-- 작성: 2026-12-04
-- 사장 요청: 입금 = "매출/정산금" · "기타입금", 출금 = "상품매입" · "판관비" 로 묶어서 접고 펼침.
--   나중에 묶음을 직접 만들고(이름·순서) 줄을 옮길 수 있게 할 것 → 묶음을 화면 코드가 아니라 DB 표로 둠.
-- 지금 단계: 매장마다 기본 묶음 4개 + 줄마다 group_id. 화면은 이 표 순서대로 묶어서 보여줌.
--   다음 단계(미착수): 묶음 추가·이름 바꾸기·순서, 줄을 다른 묶음으로 옮기기.
-- system_key = 코드가 알아야 하는 묶음 (purchase = 입고 자동 상품매입이 들어가는 곳). 사장이 만든 묶음은 NULL.
-- ============================================================

BEGIN;

CREATE OR REPLACE FUNCTION current_tenant_id() RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(auth.jwt() -> 'app_metadata' ->> 'tenant_id', '')::uuid
$$;

CREATE TABLE IF NOT EXISTS cash_line_groups (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  direction  TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  name       TEXT NOT NULL,
  system_key TEXT CHECK (system_key IN ('sales', 'other_in', 'purchase', 'expense')),
  sort_order INT NOT NULL DEFAULT 0,
  is_active  BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cash_line_groups_system ON cash_line_groups(tenant_id, system_key) WHERE system_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cash_line_groups_tenant ON cash_line_groups(tenant_id, direction, sort_order);

ALTER TABLE cash_line_groups ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON cash_line_groups;
CREATE POLICY tenant_only ON cash_line_groups FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

-- 기본 묶음 (없으면 만듦)
CREATE OR REPLACE FUNCTION ensure_cash_line_groups(p_tenant UUID) RETURNS VOID
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO cash_line_groups (tenant_id, direction, name, system_key, sort_order)
  SELECT p_tenant, g.direction, g.name, g.system_key, g.sort_order
    FROM (VALUES ('in', '매출/정산금', 'sales', 1), ('in', '기타입금', 'other_in', 2),
                 ('out', '상품매입', 'purchase', 1), ('out', '판관비', 'expense', 2))
         AS g(direction, name, system_key, sort_order)
   WHERE NOT EXISTS (SELECT 1 FROM cash_line_groups x WHERE x.tenant_id = p_tenant AND x.system_key = g.system_key);
END $$;

SELECT ensure_cash_line_groups(t.tenant_id) FROM (SELECT DISTINCT tenant_id FROM cash_line_items) t;

-- 줄 → 묶음
ALTER TABLE cash_line_items ADD COLUMN IF NOT EXISTS group_id UUID REFERENCES cash_line_groups(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_cash_line_items_group ON cash_line_items(group_id);

-- 기존 줄 나누기: 상품매입(kind) / 나머지 출금 = 판관비 / 입금 중 적요·거래처·계정 있는 줄 = 매출/정산금, 빈 줄 = 기타입금
UPDATE cash_line_items l SET group_id = g.id
  FROM cash_line_groups g
 WHERE l.group_id IS NULL AND g.tenant_id = l.tenant_id
   AND g.system_key = CASE
         WHEN l.kind = 'purchase' THEN 'purchase'
         WHEN l.direction = 'out' THEN 'expense'
         WHEN l.memo IS NOT NULL OR l.counterparty_id IS NOT NULL OR l.account_id IS NOT NULL THEN 'sales'
         ELSE 'other_in' END;

-- 묶음을 안 정하고 만든 줄 → 상품매입 줄은 상품매입, 그 밖은 방향별 기본(입금=기타입금, 출금=판관비)
CREATE OR REPLACE FUNCTION cash_line_items_default_group() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.group_id IS NULL THEN
    PERFORM ensure_cash_line_groups(NEW.tenant_id);
    SELECT id INTO NEW.group_id FROM cash_line_groups
     WHERE tenant_id = NEW.tenant_id AND system_key = CASE
             WHEN NEW.kind = 'purchase' THEN 'purchase'
             WHEN NEW.direction = 'out' THEN 'expense'
             ELSE 'other_in' END;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_cash_line_items_default_group ON cash_line_items;
CREATE TRIGGER trg_cash_line_items_default_group
  BEFORE INSERT ON cash_line_items FOR EACH ROW EXECUTE FUNCTION cash_line_items_default_group();

COMMIT;

-- 확인: 묶음 4개, 줄 전부 묶음 있음(no_group 0)
SELECT g.direction, g.name, (SELECT count(*) FROM cash_line_items l WHERE l.group_id = g.id AND l.is_active) AS lines
  FROM cash_line_groups g ORDER BY g.tenant_id, g.direction, g.sort_order;
SELECT count(*) AS no_group FROM cash_line_items WHERE group_id IS NULL;
