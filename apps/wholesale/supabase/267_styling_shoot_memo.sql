-- ============================================================
-- 267: 스타일링 촬영 회차 메모 — 시트 맨 위 자유 메모 칸 (촬영마다 1개)
--
-- 작성: 2026-12-06
-- 늘어나는 빈칸 하나. 칸에서 나오면 자동 저장.
-- ============================================================

ALTER TABLE styling_shoots ADD COLUMN IF NOT EXISTS memo TEXT NOT NULL DEFAULT '';

-- 확인: memo 칸 생김
SELECT id, title, memo FROM styling_shoots ORDER BY created_at DESC LIMIT 5;
