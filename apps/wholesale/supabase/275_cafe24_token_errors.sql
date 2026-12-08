-- 275: 카페24 연동 끊김 원인 기록 (2026-12-08)
-- 토큰 자동 갱신이 실패하면 카페24 오류 메시지를 남겨 설정 화면에 보여준다.
--   last_error / last_error_at : 가장 최근 실패 (성공해도 지우지 않음 — 이력 확인용)
--   refresh_failed_at          : 지금 끊긴 상태면 값 있음. 갱신 성공·재연동 시 NULL 로 비움

BEGIN;

ALTER TABLE tenant_cafe24_tokens
  ADD COLUMN IF NOT EXISTS last_error        TEXT,
  ADD COLUMN IF NOT EXISTS last_error_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS refresh_failed_at TIMESTAMPTZ;

COMMIT;
