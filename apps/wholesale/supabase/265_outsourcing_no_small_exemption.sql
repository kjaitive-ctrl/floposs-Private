-- ============================================================
-- 265: 외주용역비 3.3% — 소액부징수(1,000원 미만 안 뗌) 없앰
--
-- 작성: 2026-12-06
-- 2024-07-01 이후 지급분부터 계속·반복 인적용역 사업소득은 원천징수세액이 1천원 미만이어도 뗌
-- (지급대장 엑셀도 하루 20,000원 지급에 소득세 600·지방세 60 뗌). 263 의 소액부징수 규칙이 틀렸음
-- ============================================================

BEGIN;

CREATE OR REPLACE FUNCTION outsourcing_payments_calc() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  NEW.income_tax := floor(NEW.gross * 0.03 / 10) * 10;          -- 소득세 3%, 10원 미만 버림
  NEW.local_tax  := floor(NEW.income_tax * 0.1 / 10) * 10;      -- 지방소득세 = 소득세 10%, 10원 미만 버림
  NEW.net        := NEW.gross - NEW.income_tax - NEW.local_tax;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- 이미 넣은 지급도 다시 계산 (BEFORE 트리거가 계산, AFTER 트리거가 전표 다시)
UPDATE outsourcing_payments SET gross = gross;

COMMIT;

-- 확인: 0 이면 정상 (세금이 3% 와 다른 줄 수)
SELECT count(*) AS wrong FROM outsourcing_payments WHERE income_tax <> floor(gross * 0.03 / 10) * 10;
