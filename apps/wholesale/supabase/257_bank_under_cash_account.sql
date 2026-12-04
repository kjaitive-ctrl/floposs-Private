-- ============================================================
-- 257: 통장 = 보통예금 계정 아래 세부(보조원장) — 통장마다 계정 따로 만들지 않음
--
-- 작성: 2026-12-04  (253 설계 바로잡음)
-- 사장 지적: "보통예금 계정이 있고 계좌가 나눠지는 것. 통장 자체가 보통예금이면 안 됨. 통장이 보통예금에 포함."
--   253 은 통장을 추가할 때마다 "보통예금(통장이름)" 계정을 새로 만들게 했음 → 틀림.
-- 바로잡음
--   - 계정은 보통예금(system_key='cash') 하나. 모든 통장의 돈은 보통예금으로 전표가 잡힘 (재무제표 = 보통예금 한 줄)
--   - 어느 통장인지는 전표 줄(journal_lines.bank_account_id)에 기록 → 통장별 잔액·원장은 이걸로 나눠 봄
--   - 통장 추가(bank_account_create)는 계정을 만들지 않음
-- 지금 통장은 기본 통장 하나뿐이고 이미 보통예금을 쓰고 있어 숫자는 바뀌지 않음.
-- ============================================================

BEGIN;

CREATE OR REPLACE FUNCTION current_tenant_id() RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(auth.jwt() -> 'app_metadata' ->> 'tenant_id', '')::uuid
$$;

-- 전표 줄에 통장 (보통예금 줄에만 채움)
ALTER TABLE journal_lines ADD COLUMN IF NOT EXISTS bank_account_id UUID REFERENCES bank_accounts(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_journal_lines_bank ON journal_lines(bank_account_id) WHERE bank_account_id IS NOT NULL;

-- 모든 통장의 전표 계정 = 보통예금 하나
UPDATE bank_accounts SET gl_account_id = ensure_cash_account(tenant_id), updated_at = now()
 WHERE gl_account_id IS DISTINCT FROM ensure_cash_account(tenant_id);

-- 253 이 만들었을 수 있는 "보통예금(통장이름)" 계정 → 쓰인 전표 줄은 보통예금으로 옮기고 계정은 목록에서 뺌
UPDATE journal_lines jl SET account_id = ensure_cash_account(a.tenant_id)
  FROM accounts a
 WHERE jl.account_id = a.id AND a.name LIKE '보통예금(%' AND a.system_key IS NULL;
UPDATE accounts SET is_active = false, updated_at = now()
 WHERE name LIKE '보통예금(%' AND system_key IS NULL AND is_active;

-- 통장 추가 — 계정은 만들지 않음 (보통예금 아래 통장)
CREATE OR REPLACE FUNCTION bank_account_create(p_name TEXT, p_bank TEXT DEFAULT NULL, p_number TEXT DEFAULT NULL)
RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  v_name   TEXT := NULLIF(btrim(p_name), '');
  v_id     UUID;
  v_sort   INT;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  IF v_name IS NULL THEN RAISE EXCEPTION '통장 이름을 적어 주세요'; END IF;
  PERFORM default_bank_account(v_tenant);
  SELECT COALESCE(MAX(sort_order), 0) + 1 INTO v_sort FROM bank_accounts WHERE tenant_id = v_tenant;
  INSERT INTO bank_accounts (tenant_id, name, bank_name, account_number, gl_account_id, sort_order)
  VALUES (v_tenant, v_name, NULLIF(btrim(p_bank), ''), NULLIF(btrim(p_number), ''), ensure_cash_account(v_tenant), v_sort)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- 칸 하나의 전표 (256 과 같고: 현금 쪽 계정은 늘 보통예금, 그 줄에 통장 기록)
CREATE OR REPLACE FUNCTION journal_build_for_entry(p_entry UUID) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE
  e          cash_entries%ROWTYPE;
  v_li       RECORD;
  v_je       UUID;
  v_cash_acc UUID;
  v_vat_acc  UUID;
  v_amt      BIGINT;
  v_dir      TEXT;
  v_supply   BIGINT;
  v_vat      BIGINT;
  v_bank     UUID;
BEGIN
  SELECT * INTO e FROM cash_entries WHERE id = p_entry;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT account_id, counterparty_id, direction, vat_type, bank_account_id INTO v_li FROM cash_line_items WHERE id = e.line_item_id;
  SELECT id INTO v_je FROM journal_entries WHERE source_cash_entry_id = e.id;

  IF v_li.account_id IS NULL THEN
    IF v_je IS NOT NULL THEN DELETE FROM journal_entries WHERE id = v_je; END IF;
    RETURN;
  END IF;

  IF v_je IS NULL THEN
    INSERT INTO journal_entries (tenant_id, entry_date, source_cash_entry_id) VALUES (e.tenant_id, e.txn_date, e.id)
    RETURNING id INTO v_je;
  ELSE
    UPDATE journal_entries SET entry_date = e.txn_date WHERE id = v_je;
    DELETE FROM journal_lines WHERE entry_id = v_je;
  END IF;

  v_amt := ABS(e.amount);
  v_dir := CASE WHEN e.amount < 0 THEN (CASE v_li.direction WHEN 'out' THEN 'in' ELSE 'out' END) ELSE v_li.direction END;
  v_cash_acc := ensure_cash_account(e.tenant_id);   -- 계정은 보통예금 하나
  v_bank := v_li.bank_account_id;                   -- 어느 통장인지는 줄에

  IF v_li.vat_type = '과세' THEN
    v_supply := ROUND(v_amt / 1.1)::BIGINT;
    v_vat := v_amt - v_supply;
    v_vat_acc := ensure_vat_account(e.tenant_id, v_dir);
    IF v_dir = 'out' THEN
      INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order, bank_account_id) VALUES
        (v_je, e.tenant_id, e.txn_date, v_li.account_id, v_li.counterparty_id, v_supply, 0, 1, NULL),
        (v_je, e.tenant_id, e.txn_date, v_vat_acc, v_li.counterparty_id, v_vat, 0, 2, NULL),
        (v_je, e.tenant_id, e.txn_date, v_cash_acc, v_li.counterparty_id, 0, v_amt, 3, v_bank);
    ELSE
      INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order, bank_account_id) VALUES
        (v_je, e.tenant_id, e.txn_date, v_cash_acc, v_li.counterparty_id, v_amt, 0, 1, v_bank),
        (v_je, e.tenant_id, e.txn_date, v_li.account_id, v_li.counterparty_id, 0, v_supply, 2, NULL),
        (v_je, e.tenant_id, e.txn_date, v_vat_acc, v_li.counterparty_id, 0, v_vat, 3, NULL);
    END IF;
  ELSIF v_dir = 'out' THEN
    INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order, bank_account_id) VALUES
      (v_je, e.tenant_id, e.txn_date, v_li.account_id, v_li.counterparty_id, v_amt, 0, 1, NULL),
      (v_je, e.tenant_id, e.txn_date, v_cash_acc, v_li.counterparty_id, 0, v_amt, 2, v_bank);
  ELSE
    INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order, bank_account_id) VALUES
      (v_je, e.tenant_id, e.txn_date, v_cash_acc, v_li.counterparty_id, v_amt, 0, 1, v_bank),
      (v_je, e.tenant_id, e.txn_date, v_li.account_id, v_li.counterparty_id, 0, v_amt, 2, NULL);
  END IF;
END $$;

-- 이미 있는 전표의 보통예금 줄에 통장 채우기
UPDATE journal_lines jl SET bank_account_id = li.bank_account_id
  FROM journal_entries je
  JOIN cash_entries ce ON ce.id = je.source_cash_entry_id
  JOIN cash_line_items li ON li.id = ce.line_item_id
 WHERE jl.entry_id = je.id AND jl.bank_account_id IS NULL
   AND jl.account_id = (SELECT a.id FROM accounts a WHERE a.tenant_id = jl.tenant_id AND a.system_key = 'cash');

COMMIT;

-- 확인: 통장 전부 보통예금 계정, "보통예금(…)" 계정 0
SELECT b.name, a.name AS gl FROM bank_accounts b LEFT JOIN accounts a ON a.id = b.gl_account_id;
SELECT count(*) AS extra_cash_accounts FROM accounts WHERE name LIKE '보통예금(%' AND is_active;
