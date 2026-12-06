-- ============================================================
-- 269: 쇼핑몰 Q&A 새 문의 알림함 (메뉴 Q&A 옆 빨간 숫자)
--
-- 작성: 2026-12-07
-- 사장 결정 (12-07): 5분마다 화면이 카페24를 부르던 방식 → 하루 1번 서버(매일 예약작업)가 확인해 여기 적음.
--   - 로그인 안 해 있어도 예약작업이 채움. Q&A 탭을 열면 그때도 최신으로 갱신.
--   - 빨간 숫자 = 최근 7일 문의 중 read_at 이 비어 있는 것. 열어본 기록이 DB라 기기 상관없이 같음.
--   - 카페24 문의 = 게시판 번호 + 글 번호로 식별 (이름 X)
-- ============================================================

BEGIN;

CREATE TABLE IF NOT EXISTS cafe24_qna_inbox (
  tenant_id   UUID NOT NULL DEFAULT current_tenant_id() REFERENCES tenants(id) ON DELETE CASCADE,
  board_no    INT  NOT NULL,
  article_no  INT  NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL,          -- 고객이 문의를 쓴 시각
  read_at     TIMESTAMPTZ,                   -- 내가 처음 열어본 시각 (비어 있으면 빨간 숫자에 셈)
  synced_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, board_no, article_no)
);
CREATE INDEX IF NOT EXISTS cafe24_qna_inbox_unread
  ON cafe24_qna_inbox (tenant_id, created_at) WHERE read_at IS NULL;

ALTER TABLE cafe24_qna_inbox ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON cafe24_qna_inbox;
CREATE POLICY tenant_only ON cafe24_qna_inbox FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT SELECT, INSERT, UPDATE ON cafe24_qna_inbox TO authenticated;

COMMIT;
