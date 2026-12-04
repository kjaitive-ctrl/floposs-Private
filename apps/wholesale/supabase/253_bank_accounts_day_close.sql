-- ============================================================
-- 253: 통장별 입출금 + 날짜 [확정](잠금) + 12/3 까지 회계 자료 정리
--
-- 작성: 2026-12-04  (252 다음)
-- 사장 결정 (12-04):
--   - 통장을 둘 이상 운영 → 회계 입출금을 통장별로 나눔 (통장 탭). 기본 = 국민 통장.
--     통장마다 줄(입금·상품매입·판관비)·기준잔액·확정이 따로. 전표의 보통예금 계정도 통장마다 따로.
--     기존 자료·입고 자동 기입(상품매입)은 기본 통장. 정산예정액 줄(252)은 기본 통장에만.
--   - 날짜 위 [확정] = 그 통장의 그날 칸 전부 잠금(입금·출금 모두). 다시 누르면 풀림.
--     잠긴 날 칸은 DB 에서도 못 바꿈. 확정한 날에 입고가 더 들어오면 칸은 그대로, 계산 금액만 바뀜(→ "입고 금액과 다름").
--   - 12/3 까지 회계 자료 전부 삭제하고 12/4 부터 새로 봄. 입고 자동 기입 시작일도 12/4 로.
-- ============================================================

BEGIN;

CREATE OR REPLACE FUNCTION current_tenant_id() RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(auth.jwt() -> 'app_metadata' ->> 'tenant_id', '')::uuid
$$;

-- ── 0. 12/3 까지 회계 자료 삭제 (전표는 cash_entries 를 따라 같이 지워짐) ──
DELETE FROM cash_entries WHERE txn_date <= DATE '2026-12-03';
DELETE FROM purchase_cash_calc WHERE txn_date <= DATE '2026-12-03';
DELETE FROM journal_entries WHERE source_cash_entry_id IS NULL AND entry_date <= DATE '2026-12-03';
DO $$ BEGIN
  IF to_regclass('public.cash_forecasts') IS NOT NULL THEN
    DELETE FROM cash_forecasts WHERE txn_date <= DATE '2026-12-03';
  END IF;
END $$;

-- 입고 자동 기입 시작일 12/4 (그 전 입고는 단가를 고쳐도 회계 칸이 다시 안 생김)
CREATE OR REPLACE FUNCTION po_purchase_sync_from() RETURNS DATE
LANGUAGE sql IMMUTABLE AS $$ SELECT DATE '2026-12-04' $$;

-- ── 1. 통장 ──
CREATE TABLE IF NOT EXISTS bank_accounts (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,                 -- 탭에 보이는 이름 (예: 국민 기본)
  bank_name      TEXT,
  account_number TEXT,
  is_default     BOOLEAN NOT NULL DEFAULT false,
  gl_account_id  UUID REFERENCES accounts(id),  -- 전표의 보통예금 계정 (통장마다 따로)
  sort_order     INT NOT NULL DEFAULT 0,
  is_active      BOOLEAN NOT NULL DEFAULT true,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_bank_accounts_default ON bank_accounts(tenant_id) WHERE is_default AND is_active;
CREATE INDEX IF NOT EXISTS idx_bank_accounts_tenant ON bank_accounts(tenant_id, sort_order);

-- 회계를 쓰는 매장마다 기본 통장 하나 (전표 계정 = 기존 보통예금)
INSERT INTO bank_accounts (tenant_id, name, is_default, gl_account_id)
SELECT t.tenant_id, '기본 통장', true, ensure_cash_account(t.tenant_id)
  FROM (SELECT DISTINCT tenant_id FROM cash_line_items) t
 WHERE NOT EXISTS (SELECT 1 FROM bank_accounts b WHERE b.tenant_id = t.tenant_id AND b.is_default);

-- 기본 통장의 은행·계좌번호는 이 파일에 적지 않음(저장소에 계좌번호를 남기지 않기 위해) — 적용 후 화면/DB 에서 채움

-- 기본 통장 (없으면 만듦)
CREATE OR REPLACE FUNCTION default_bank_account(p_tenant UUID) RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE v_id UUID;
BEGIN
  SELECT id INTO v_id FROM bank_accounts WHERE tenant_id = p_tenant AND is_default AND is_active;
  IF v_id IS NULL THEN
    INSERT INTO bank_accounts (tenant_id, name, is_default, gl_account_id)
    VALUES (p_tenant, '기본 통장', true, ensure_cash_account(p_tenant))
    RETURNING id INTO v_id;
  END IF;
  RETURN v_id;
END $$;

-- [+ 통장 추가] — 전표용 보통예금 계정도 같이 만듦 (예: "보통예금(신한 추가)")
CREATE OR REPLACE FUNCTION bank_account_create(p_name TEXT, p_bank TEXT DEFAULT NULL, p_number TEXT DEFAULT NULL)
RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  v_name   TEXT := NULLIF(btrim(p_name), '');
  v_gl     UUID;
  v_id     UUID;
  v_sort   INT;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  IF v_name IS NULL THEN RAISE EXCEPTION '통장 이름을 적어 주세요'; END IF;
  PERFORM default_bank_account(v_tenant);
  SELECT id INTO v_gl FROM accounts WHERE tenant_id = v_tenant AND name = '보통예금(' || v_name || ')';
  IF v_gl IS NULL THEN
    INSERT INTO accounts (tenant_id, name, gubun) VALUES (v_tenant, '보통예금(' || v_name || ')', '유동자산')
    RETURNING id INTO v_gl;
  END IF;
  SELECT COALESCE(MAX(sort_order), 0) + 1 INTO v_sort FROM bank_accounts WHERE tenant_id = v_tenant;
  INSERT INTO bank_accounts (tenant_id, name, bank_name, account_number, gl_account_id, sort_order)
  VALUES (v_tenant, v_name, NULLIF(btrim(p_bank), ''), NULLIF(btrim(p_number), ''), v_gl, v_sort)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- ── 2. 줄은 통장에 속함 ──
ALTER TABLE cash_line_items ADD COLUMN IF NOT EXISTS bank_account_id UUID REFERENCES bank_accounts(id);
UPDATE cash_line_items l SET bank_account_id = b.id
  FROM bank_accounts b WHERE b.tenant_id = l.tenant_id AND b.is_default AND l.bank_account_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_cash_line_items_bank ON cash_line_items(bank_account_id);

-- 통장을 안 정하고 만든 줄(입고 자동 상품매입 등)은 기본 통장으로
CREATE OR REPLACE FUNCTION cash_line_items_default_bank() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.bank_account_id IS NULL THEN NEW.bank_account_id := default_bank_account(NEW.tenant_id); END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_cash_line_items_default_bank ON cash_line_items;
CREATE TRIGGER trg_cash_line_items_default_bank
  BEFORE INSERT ON cash_line_items FOR EACH ROW EXECUTE FUNCTION cash_line_items_default_bank();

-- ── 3. 기준잔액도 통장별 ──
ALTER TABLE cash_balance_anchors ADD COLUMN IF NOT EXISTS bank_account_id UUID REFERENCES bank_accounts(id) ON DELETE CASCADE;
UPDATE cash_balance_anchors a SET bank_account_id = b.id
  FROM bank_accounts b WHERE b.tenant_id = a.tenant_id AND b.is_default AND a.bank_account_id IS NULL;
DELETE FROM cash_balance_anchors WHERE bank_account_id IS NULL;
ALTER TABLE cash_balance_anchors DROP CONSTRAINT IF EXISTS cash_balance_anchors_pkey;
ALTER TABLE cash_balance_anchors ALTER COLUMN bank_account_id SET NOT NULL;
ALTER TABLE cash_balance_anchors ADD PRIMARY KEY (bank_account_id);

-- ── 4. 날짜 확정 (통장별) ──
CREATE TABLE IF NOT EXISTS cash_day_closes (
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  bank_account_id UUID NOT NULL REFERENCES bank_accounts(id) ON DELETE CASCADE,
  txn_date        DATE NOT NULL,
  closed_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (bank_account_id, txn_date)
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['bank_accounts', 'cash_day_closes'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_only ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_only ON %I FOR ALL TO authenticated USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION cash_day_is_closed(p_line UUID, p_date DATE) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM cash_line_items l JOIN cash_day_closes c ON c.bank_account_id = l.bank_account_id
     WHERE l.id = p_line AND c.txn_date = p_date)
$$;

-- 확정된 날 칸은 넣기·고치기·지우기 전부 막음
CREATE OR REPLACE FUNCTION cash_entries_guard_closed() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND cash_day_is_closed(OLD.line_item_id, OLD.txn_date) THEN
    RAISE EXCEPTION '확정된 날짜(%)는 고칠 수 없습니다 — 날짜 위 [확정]을 풀고 고치세요', OLD.txn_date;
  END IF;
  IF TG_OP <> 'DELETE' AND cash_day_is_closed(NEW.line_item_id, NEW.txn_date) THEN
    RAISE EXCEPTION '확정된 날짜(%)는 고칠 수 없습니다 — 날짜 위 [확정]을 풀고 고치세요', NEW.txn_date;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
DROP TRIGGER IF EXISTS trg_cash_entries_guard_closed ON cash_entries;
CREATE TRIGGER trg_cash_entries_guard_closed
  BEFORE INSERT OR UPDATE OR DELETE ON cash_entries
  FOR EACH ROW EXECUTE FUNCTION cash_entries_guard_closed();

-- ── 5. 입고 자동 기입: 확정한 날은 칸을 안 건드리고 계산 금액만 (251 과 같고 확정 확인만 추가) ──
CREATE OR REPLACE FUNCTION po_purchase_resync(p_tenant UUID, p_cp UUID, p_date DATE) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE
  v_new  BIGINT;
  v_old  BIGINT;
  v_cur  BIGINT;
  v_line UUID;
BEGIN
  IF p_cp IS NULL OR p_date IS NULL OR p_date < po_purchase_sync_from() THEN RETURN; END IF;
  v_new := po_purchase_expected(p_cp, p_date);

  SELECT id INTO v_line FROM cash_line_items
   WHERE tenant_id = p_tenant AND counterparty_id = p_cp AND kind = 'purchase' AND is_active;
  IF v_line IS NULL THEN
    IF v_new = 0 THEN RETURN; END IF;
    v_line := purchase_line_for(p_tenant, p_cp);
  END IF;

  SELECT computed_amount INTO v_old FROM purchase_cash_calc WHERE line_item_id = v_line AND txn_date = p_date;
  v_old := COALESCE(v_old, 0);
  IF v_new = v_old THEN RETURN; END IF;

  SELECT amount INTO v_cur FROM cash_entries WHERE line_item_id = v_line AND txn_date = p_date;
  v_cur := COALESCE(v_cur, 0);

  IF v_cur = v_old AND NOT cash_day_is_closed(v_line, p_date) THEN
    IF v_new = 0 THEN
      DELETE FROM cash_entries WHERE line_item_id = v_line AND txn_date = p_date;
    ELSE
      INSERT INTO cash_entries (tenant_id, line_item_id, txn_date, amount)
      VALUES (p_tenant, v_line, p_date, v_new)
      ON CONFLICT (line_item_id, txn_date) DO UPDATE SET amount = EXCLUDED.amount, updated_at = now();
    END IF;
  END IF;

  IF v_new = 0 THEN
    DELETE FROM purchase_cash_calc WHERE line_item_id = v_line AND txn_date = p_date;
  ELSE
    INSERT INTO purchase_cash_calc (tenant_id, line_item_id, txn_date, computed_amount)
    VALUES (p_tenant, v_line, p_date, v_new)
    ON CONFLICT (line_item_id, txn_date) DO UPDATE SET computed_amount = EXCLUDED.computed_amount, updated_at = now();
  END IF;
END $$;

-- ── 6. 전표: 보통예금 계정 = 그 줄 통장의 계정 (229 와 같고 v_cash_acc 만 바뀜) ──
CREATE OR REPLACE FUNCTION sync_journal_for_cash_entry() RETURNS TRIGGER AS $$
DECLARE
  v_cash_acc UUID;
  v_vat_acc  UUID;
  v_entry_id UUID;
  v_li       RECORD;
  v_amt      BIGINT;
  v_dir      TEXT;
  v_supply   BIGINT;
  v_vat      BIGINT;
BEGIN
  DELETE FROM journal_entries WHERE source_cash_entry_id = NEW.id;
  SELECT account_id, counterparty_id, direction, vat_type, bank_account_id INTO v_li FROM cash_line_items WHERE id = NEW.line_item_id;
  IF v_li.account_id IS NULL THEN
    RETURN NEW;  -- 계정 미배정 상태면 전표 생성 보류 (불완전 전표 방지)
  END IF;
  v_amt := ABS(NEW.amount);
  v_dir := CASE WHEN NEW.amount < 0 THEN (CASE v_li.direction WHEN 'out' THEN 'in' ELSE 'out' END) ELSE v_li.direction END;
  SELECT gl_account_id INTO v_cash_acc FROM bank_accounts WHERE id = v_li.bank_account_id;
  v_cash_acc := COALESCE(v_cash_acc, ensure_cash_account(NEW.tenant_id));
  INSERT INTO journal_entries (tenant_id, entry_date, source_cash_entry_id)
  VALUES (NEW.tenant_id, NEW.txn_date, NEW.id)
  RETURNING id INTO v_entry_id;
  IF v_li.vat_type = '과세' THEN
    v_supply := ROUND(v_amt / 1.1)::BIGINT;
    v_vat := v_amt - v_supply;
    v_vat_acc := ensure_vat_account(NEW.tenant_id, v_dir);
    IF v_dir = 'out' THEN
      INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order) VALUES
        (v_entry_id, NEW.tenant_id, NEW.txn_date, v_li.account_id, v_li.counterparty_id, v_supply, 0, 1),
        (v_entry_id, NEW.tenant_id, NEW.txn_date, v_vat_acc, v_li.counterparty_id, v_vat, 0, 2),
        (v_entry_id, NEW.tenant_id, NEW.txn_date, v_cash_acc, v_li.counterparty_id, 0, v_amt, 3);
    ELSE
      INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order) VALUES
        (v_entry_id, NEW.tenant_id, NEW.txn_date, v_cash_acc, v_li.counterparty_id, v_amt, 0, 1),
        (v_entry_id, NEW.tenant_id, NEW.txn_date, v_li.account_id, v_li.counterparty_id, 0, v_supply, 2),
        (v_entry_id, NEW.tenant_id, NEW.txn_date, v_vat_acc, v_li.counterparty_id, 0, v_vat, 3);
    END IF;
  ELSE
    IF v_dir = 'out' THEN
      INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order)
      VALUES (v_entry_id, NEW.tenant_id, NEW.txn_date, v_li.account_id, v_li.counterparty_id, v_amt, 0, 1);
      INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order)
      VALUES (v_entry_id, NEW.tenant_id, NEW.txn_date, v_cash_acc, v_li.counterparty_id, 0, v_amt, 2);
    ELSE
      INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order)
      VALUES (v_entry_id, NEW.tenant_id, NEW.txn_date, v_cash_acc, v_li.counterparty_id, v_amt, 0, 1);
      INSERT INTO journal_lines (entry_id, tenant_id, entry_date, account_id, counterparty_id, debit_amount, credit_amount, sort_order)
      VALUES (v_entry_id, NEW.tenant_id, NEW.txn_date, v_li.account_id, v_li.counterparty_id, 0, v_amt, 2);
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

GRANT EXECUTE ON FUNCTION bank_account_create(TEXT, TEXT, TEXT) TO authenticated;

COMMIT;

-- 확인 1: 통장 — 국민 기본 1개(is_default=true), 줄 전부 통장 있음(no_bank 0)
SELECT b.name, b.bank_name, b.account_number, b.is_default,
       (SELECT count(*) FROM cash_line_items l WHERE l.bank_account_id = b.id) AS lines
  FROM bank_accounts b ORDER BY b.tenant_id, b.sort_order;
SELECT count(*) AS no_bank FROM cash_line_items WHERE bank_account_id IS NULL;
-- 확인 2: 12/3 까지 자료 0, 기준잔액은 기본 통장에 (12/04 756,203)
SELECT (SELECT count(*) FROM cash_entries WHERE txn_date <= DATE '2026-12-03') AS entries_until_1203,
       (SELECT count(*) FROM purchase_cash_calc WHERE txn_date <= DATE '2026-12-03') AS calc_until_1203;
SELECT a.as_of_date, a.amount, b.name FROM cash_balance_anchors a JOIN bank_accounts b ON b.id = a.bank_account_id;
