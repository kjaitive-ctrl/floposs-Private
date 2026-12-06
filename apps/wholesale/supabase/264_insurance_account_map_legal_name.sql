-- ============================================================
-- 264: 4대보험 회사분 계정 바꿈 + 모델 실명(신고용)
--
-- 작성: 2026-12-06
-- 사장 확정: 회사 부담분 = 국민연금 → 세금과공과, 건강·장기요양·고용·산재 → 복리후생비 (실무 일반)
-- 모델 이름은 부르는 이름(예: 소민) → 원천세 신고용 실명(legal_name, 예: 이소민) 따로
-- ============================================================

BEGIN;

CREATE OR REPLACE FUNCTION insurance_employer_key(p_kind TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_kind WHEN 'np' THEN 'taxes_dues' ELSE 'welfare' END
$$;

-- 이미 있는 고지서 전표도 새 계정으로
SELECT insurance_bill_post(id) FROM insurance_bills;

ALTER TABLE models ADD COLUMN IF NOT EXISTS legal_name TEXT;   -- 신고용 실명 (비우면 name)

-- 신고용 목록: 성명 = 실명
DROP FUNCTION IF EXISTS outsourcing_month(DATE);
CREATE OR REPLACE FUNCTION outsourcing_month(p_month DATE)
RETURNS TABLE (id UUID, pay_date DATE, model_id UUID, name TEXT, national_id_mask TEXT, income_code TEXT,
               gross BIGINT, income_tax BIGINT, local_tax BIGINT, net BIGINT, memo TEXT, counterparty TEXT, legal_name TEXT)
LANGUAGE sql STABLE AS $$
  SELECT p.id, p.pay_date, m.id, m.name, m.national_id_mask, m.income_code, p.gross, p.income_tax, p.local_tax, p.net, p.memo, c.name,
         COALESCE(NULLIF(m.legal_name, ''), m.name)
    FROM outsourcing_payments p
    JOIN models m ON m.id = p.model_id
    LEFT JOIN counterparties c ON c.id = m.counterparty_id
   WHERE p.tenant_id = current_tenant_id()
     AND p.pay_date >= date_trunc('month', p_month)::date
     AND p.pay_date < (date_trunc('month', p_month) + INTERVAL '1 month')::date
   ORDER BY p.pay_date, m.name
$$;
GRANT EXECUTE ON FUNCTION outsourcing_month(DATE) TO authenticated;

COMMIT;

-- 확인: np → taxes_dues, 나머지 welfare / legal_name 칸
SELECT k, insurance_employer_key(k) FROM unnest(ARRAY['np', 'hi', 'ltc', 'ei', 'ia']) k;
SELECT column_name FROM information_schema.columns WHERE table_name = 'models' AND column_name = 'legal_name';
