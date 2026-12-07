-- ============================================================
-- 270: 차감계정 + 전표 마이너스 기록 (ERP 마이너스 전기 방식)
--
-- 작성: 2026-12-07
-- 사장 결정 (12-07):
--   - 계정에 "차감 대상" 칸 (예: 운반비 차감 → 운반비, 감가상각누계액 → 비품)
--   - 입출금 칸은 통장 그대로 양수. 마이너스는 전표에서만 (영림원 방식)
--   - 손익 계정은 늘 "기준 쪽"에 적고, 돈이 반대로 움직이면 그 쪽에 마이너스
--       판관비·매출원가 = 차변 / 매출 = 대변
--       차감계정 = 원래 계정의 기준 쪽 (자산의 차감 = 차변, 부채·자본·매출의 차감 = 대변)
--       자산·부채·자본(차감 아님)·영업외손익 = 지금 그대로 (영업외손익은 수익·비용이 섞여 기준 쪽을 못 정함)
--     예) 교반품비 입금 22,000 과세 → 보통예금 차 22,000 / 운반비 차감 차 −20,000 / 부가세예수금 대 2,000
--         감가상각 → 감가상각비 차 74,654 / 감가상각누계액 차 −74,654
--   - 수동 전표도 마이너스 입력 가능
--
-- 방식: 전표 줄(journal_lines)에 BEFORE 트리거 하나 — 입출금·감가상각·급여·수동 전표 전부 이 한 곳을 지남.
--   반대쪽에 들어온 금액을 기준 쪽 마이너스로 옮김. 차변 합 − 대변 합 은 그대로라 전표 균형은 안 깨짐.
-- 잔액·순액 계산(차변 − 대변)은 결과가 같음. 바뀌는 건 차변·대변 "발생액" 뿐.
-- 기존 전표: 감가상각누계액 대변 11줄만 해당 (12-07 조회) → 차변 마이너스로 바뀜.
-- ============================================================

BEGIN;

-- ── 1. 차감 대상 칸 ─────────────────────────────────────────────
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS contra_of UUID REFERENCES accounts(id) ON DELETE SET NULL;
COMMENT ON COLUMN accounts.contra_of IS '이 계정이 차감하는 원래 계정 (운반비 차감 → 운반비). 분류는 원래 계정을 따라감';
CREATE INDEX IF NOT EXISTS idx_accounts_contra_of ON accounts(contra_of) WHERE contra_of IS NOT NULL;

-- 차감 연결 검사 + 분류를 원래 계정에 맞춤
CREATE OR REPLACE FUNCTION accounts_contra_guard() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  p accounts%ROWTYPE;
BEGIN
  IF NEW.contra_of IS NULL THEN RETURN NEW; END IF;
  IF NEW.contra_of = NEW.id THEN RAISE EXCEPTION '자기 자신을 차감할 수 없어요.'; END IF;
  SELECT * INTO p FROM accounts WHERE id = NEW.contra_of;
  IF NOT FOUND OR p.tenant_id <> NEW.tenant_id THEN RAISE EXCEPTION '이 매장 계정만 차감 대상으로 고를 수 있어요.'; END IF;
  IF p.contra_of IS NOT NULL THEN RAISE EXCEPTION '"%"은(는) 이미 차감계정이라 차감 대상이 될 수 없어요.', p.name; END IF;
  IF p.gubun = '영업외손익' THEN RAISE EXCEPTION '영업외손익 계정은 차감 대상으로 고를 수 없어요 (수익·비용이 섞여 있음).'; END IF;
  IF EXISTS (SELECT 1 FROM accounts c WHERE c.contra_of = NEW.id AND c.is_active) THEN
    RAISE EXCEPTION '"%"을(를) 차감하는 계정이 있어서 이 계정은 차감계정이 될 수 없어요.', NEW.name;
  END IF;
  NEW.gubun := p.gubun;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_accounts_contra_guard ON accounts;
CREATE TRIGGER trg_accounts_contra_guard BEFORE INSERT OR UPDATE OF contra_of, gubun ON accounts
  FOR EACH ROW EXECUTE FUNCTION accounts_contra_guard();

-- ── 2. 계정의 기준 쪽 ───────────────────────────────────────────
CREATE OR REPLACE FUNCTION journal_base_side(p_account UUID) RETURNS TEXT
LANGUAGE sql STABLE AS $$
  SELECT CASE
           WHEN a.contra_of IS NOT NULL THEN
             CASE WHEN p.gubun IN ('유동자산', '비유동자산', '매출원가', '판관비') THEN 'debit'
                  WHEN p.gubun IN ('유동부채', '비유동부채', '자본', '매출') THEN 'credit' END
           WHEN a.gubun IN ('매출원가', '판관비') THEN 'debit'
           WHEN a.gubun = '매출' THEN 'credit'
         END
    FROM accounts a LEFT JOIN accounts p ON p.id = a.contra_of
   WHERE a.id = p_account
$$;

-- ── 3. 전표 줄 — 반대쪽 금액을 기준 쪽 마이너스로 ────────────────
CREATE OR REPLACE FUNCTION journal_lines_minus_posting() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  v_side TEXT := journal_base_side(NEW.account_id);
BEGIN
  IF v_side = 'debit' AND NEW.credit_amount <> 0 THEN
    NEW.debit_amount := NEW.debit_amount - NEW.credit_amount;
    NEW.credit_amount := 0;
  ELSIF v_side = 'credit' AND NEW.debit_amount <> 0 THEN
    NEW.credit_amount := NEW.credit_amount - NEW.debit_amount;
    NEW.debit_amount := 0;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_journal_lines_minus_posting ON journal_lines;
CREATE TRIGGER trg_journal_lines_minus_posting BEFORE INSERT OR UPDATE OF account_id, debit_amount, credit_amount ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION journal_lines_minus_posting();

-- 계정의 차감 연결·분류가 바뀌면 그 계정 전표 줄을 다시 맞추고, 차감계정들 분류도 따라가게
CREATE OR REPLACE FUNCTION accounts_contra_after() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.gubun IS DISTINCT FROM OLD.gubun THEN
    UPDATE accounts SET gubun = NEW.gubun WHERE contra_of = NEW.id AND gubun <> NEW.gubun;
  END IF;
  UPDATE journal_lines SET debit_amount = debit_amount WHERE account_id = NEW.id;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS trg_accounts_contra_after ON accounts;
CREATE TRIGGER trg_accounts_contra_after AFTER UPDATE OF contra_of, gubun ON accounts
  FOR EACH ROW WHEN (NEW.contra_of IS DISTINCT FROM OLD.contra_of OR NEW.gubun IS DISTINCT FROM OLD.gubun)
  EXECUTE FUNCTION accounts_contra_after();

-- ── 4. 감가상각누계액 → 고정자산이 쓰는 자산 계정의 차감 ─────────
-- 매장 안 고정자산 계정이 하나일 때만 (지금 언타일 = 비품). 둘 이상이면 설정 탭에서 직접.
UPDATE accounts a SET contra_of = x.account_id
  FROM (SELECT tenant_id, MIN(account_id::text)::uuid AS account_id
          FROM fixed_assets WHERE account_id IS NOT NULL
         GROUP BY tenant_id HAVING COUNT(DISTINCT account_id) = 1) x
 WHERE a.tenant_id = x.tenant_id AND a.system_key = 'accumulated_depreciation' AND a.contra_of IS NULL;

-- 기존 전표 줄 전부 새 규칙으로 (해당 안 되는 줄은 그대로)
UPDATE journal_lines SET debit_amount = debit_amount;

-- ── 5. 수동 전표 — 마이너스 허용 ─────────────────────────────────
CREATE OR REPLACE FUNCTION create_manual_journal_entry(
  p_tenant_id UUID,
  p_entry_date DATE,
  p_memo TEXT,
  p_lines JSONB
) RETURNS UUID AS $$
DECLARE
  v_entry_id   UUID;
  v_debit_sum  BIGINT;
  v_credit_sum BIGINT;
BEGIN
  IF p_tenant_id IS DISTINCT FROM current_tenant_id() THEN
    RAISE EXCEPTION '다른 매장 전표는 만들 수 없어요.';
  END IF;
  IF jsonb_array_length(p_lines) < 2 THEN
    RAISE EXCEPTION '전표는 최소 2줄 이상이어야 해요.';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_lines) l
              WHERE COALESCE((l->>'debit_amount')::BIGINT, 0) <> 0 AND COALESCE((l->>'credit_amount')::BIGINT, 0) <> 0) THEN
    RAISE EXCEPTION '한 줄에 차변/대변을 동시에 넣을 수 없어요.';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_lines) l
              WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = (l->>'account_id')::UUID AND a.tenant_id = p_tenant_id)) THEN
    RAISE EXCEPTION '이 매장 계정이 아닌 줄이 있어요.';
  END IF;
  SELECT COALESCE(SUM((l->>'debit_amount')::BIGINT), 0), COALESCE(SUM((l->>'credit_amount')::BIGINT), 0)
    INTO v_debit_sum, v_credit_sum
    FROM jsonb_array_elements(p_lines) l;
  IF v_debit_sum != v_credit_sum THEN
    RAISE EXCEPTION '차변 합(%)과 대변 합(%)이 일치하지 않아요.', v_debit_sum, v_credit_sum;
  END IF;
  -- 마이너스가 있으면 합이 0 인 전표도 정상 (예: 보통예금 차 20,000 / 운반비 차 −20,000)
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_lines) l
                  WHERE COALESCE((l->>'debit_amount')::BIGINT, 0) <> 0 OR COALESCE((l->>'credit_amount')::BIGINT, 0) <> 0) THEN
    RAISE EXCEPTION '금액이 비어있는 전표는 저장할 수 없어요.';
  END IF;

  INSERT INTO journal_entries (tenant_id, entry_date, memo)
  VALUES (p_tenant_id, p_entry_date, NULLIF(p_memo, ''))
  RETURNING id INTO v_entry_id;

  INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order)
  SELECT v_entry_id, p_tenant_id, p_entry_date,
         (l->>'account_id')::UUID,
         NULLIF(l->>'counterparty_id', '')::UUID,
         COALESCE((l->>'debit_amount')::BIGINT, 0),
         COALESCE((l->>'credit_amount')::BIGINT, 0),
         (ord - 1)::INT
    FROM jsonb_array_elements(p_lines) WITH ORDINALITY AS t(l, ord);

  RETURN v_entry_id;
END;
$$ LANGUAGE plpgsql;

COMMIT;

-- 확인 1: 감가상각누계액이 비품의 차감으로 연결됐는지
SELECT a.name, p.name AS contra_of, a.gubun FROM accounts a JOIN accounts p ON p.id = a.contra_of;
-- 확인 2: 감가상각누계액 줄이 전부 차변 마이너스 (대변 0)
SELECT count(*) AS lines, sum(l.debit_amount) AS debit_sum, sum(l.credit_amount) AS credit_sum
  FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.system_key = 'accumulated_depreciation';
-- 확인 3: 균형 안 맞는 전표 0건
SELECT count(*) AS unbalanced FROM (
  SELECT entry_id FROM journal_lines GROUP BY entry_id HAVING sum(debit_amount) <> sum(credit_amount)) x;
