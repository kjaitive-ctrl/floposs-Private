-- ============================================================
-- 251: 주문 거래처 ↔ 회계 거래처 연결 + 입고 → 회계 출금 "상품매입" 자동 기입
--
-- 작성: 2026-12-01  (247·249 다음. 옛 248_bulk_transfer.sql 은 적용 안 하고 이 파일로 대체)
-- 사장 결정 (12-01):
--   - 거래처 중심 = 회계 거래처(counterparties). 이름만으로 등록 가능(우리은행 등 도매 아닌 곳도).
--     도매처는 선택으로 호수(retail_suppliers → slots·slot_stores)를 붙임.
--   - 주문서 거래처 칸 = 이 목록. 없는 이름을 적으면 그 이름으로 거래처가 새로 생김.
--   - 입고되면 회계 출금의 "상품매입" 줄(거래처마다 한 줄)에, 입고한 날짜 칸으로 금액이 쌓임.
--     금액 = 그날 입고수량 × 단가 × 1.1 (거래처별 10원 미만 버림 옵션). 대납·샘플요청은 빠짐.
--   - 자동 확정·체크 없음. 사장이 출금목록(엑셀)을 뽑아 이체하고 숫자를 직접 맞춤.
--   - 사장이 칸을 손으로 고쳤으면(옮김·차감 등) 다시 덮어쓰지 않음 → 화면에 "입고 금액과 다름" 표시만.
--     (purchase_cash_calc = 시스템이 계산한 금액. cash_entries = 실제 칸 금액. 둘이 다르면 표시)
--   - 2026-12-01 이전 입고는 회계에 넣지 않음 (이미 손으로 송금·기록함). po_purchase_sync_from() 한 곳.
-- 전표: 상품매입 줄 = 재고자산(106) · 과세 → 기존 트리거가 재고자산+부가세대급금 / 보통예금 으로 나눔.
-- ============================================================

BEGIN;

CREATE OR REPLACE FUNCTION current_tenant_id() RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(auth.jwt() -> 'app_metadata' ->> 'tenant_id', '')::uuid
$$;

-- 회계에 넣기 시작하는 입고일 (이 날짜 이전 입고는 기록만, 회계 칸은 안 만듦)
CREATE OR REPLACE FUNCTION po_purchase_sync_from() RETURNS DATE
LANGUAGE sql IMMUTABLE AS $$ SELECT DATE '2026-12-01' $$;

-- ── 1. 회계 거래처에 붙는 정보 ──
ALTER TABLE counterparties
  ADD COLUMN IF NOT EXISTS phone              TEXT,
  ADD COLUMN IF NOT EXISTS retail_supplier_id UUID REFERENCES retail_suppliers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS round_down_10      BOOLEAN NOT NULL DEFAULT false;
COMMENT ON COLUMN counterparties.retail_supplier_id IS '도매처면 우리 거래처(호수) 연결 — 없어도 됨(이름만 거래처)';
COMMENT ON COLUMN counterparties.round_down_10 IS '상품매입 금액 10원 미만 버림 (예: 27001 → 27000)';
CREATE UNIQUE INDEX IF NOT EXISTS uq_counterparties_retail_supplier
  ON counterparties(tenant_id, retail_supplier_id) WHERE retail_supplier_id IS NOT NULL;

-- 이름으로 거래처 찾기, 없으면 만들기. 도매처 연결(p_retail_supplier)은 아직 아무 거래처에도 안 붙었을 때만 붙임.
CREATE OR REPLACE FUNCTION counterparty_for_name(p_tenant UUID, p_name TEXT, p_retail_supplier UUID DEFAULT NULL)
RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE
  v_name TEXT := NULLIF(btrim(p_name), '');
  v_id   UUID;
  v_rs   UUID;
  v_free BOOLEAN;
BEGIN
  IF v_name IS NULL OR p_tenant IS NULL THEN RETURN NULL; END IF;
  v_free := p_retail_supplier IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM counterparties WHERE tenant_id = p_tenant AND retail_supplier_id = p_retail_supplier);

  SELECT id, retail_supplier_id INTO v_id, v_rs FROM counterparties
   WHERE tenant_id = p_tenant AND lower(btrim(name)) = lower(v_name)
   ORDER BY is_active DESC, created_at LIMIT 1;

  IF v_id IS NULL THEN
    INSERT INTO counterparties (tenant_id, name, retail_supplier_id)
    VALUES (p_tenant, v_name, CASE WHEN v_free THEN p_retail_supplier END)
    ON CONFLICT (tenant_id, name) DO UPDATE SET is_active = true, updated_at = now()
    RETURNING id INTO v_id;
  ELSE
    UPDATE counterparties
       SET is_active = true,
           retail_supplier_id = COALESCE(retail_supplier_id, CASE WHEN v_free THEN p_retail_supplier END),
           updated_at = now()
     WHERE id = v_id AND (NOT is_active OR (v_rs IS NULL AND v_free));
  END IF;
  RETURN v_id;
END $$;

-- ── 2. 주문 줄 → 회계 거래처 ──
ALTER TABLE purchase_order_items
  ADD COLUMN IF NOT EXISTS counterparty_id UUID REFERENCES counterparties(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_po_items_counterparty ON purchase_order_items(counterparty_id);

-- ── 3. 입고 기록 (언제 몇 장 들어왔는지 — 부분입고·입고 취소 포함) ──
CREATE TABLE IF NOT EXISTS po_receipts (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  item_id     UUID NOT NULL REFERENCES purchase_order_items(id) ON DELETE CASCADE,
  quantity    INT NOT NULL CHECK (quantity <> 0),   -- 들어옴 +, 입고 취소·줄임 −
  received_on DATE NOT NULL,                        -- 한국 날짜
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_po_receipts_item ON po_receipts(item_id, received_on);
CREATE INDEX IF NOT EXISTS idx_po_receipts_tenant ON po_receipts(tenant_id, received_on);

-- ── 4. 회계 출금 "상품매입" 줄 (거래처마다 하나) + 시스템 계산 금액 ──
ALTER TABLE cash_line_items ADD COLUMN IF NOT EXISTS kind TEXT CHECK (kind IN ('purchase'));
COMMENT ON COLUMN cash_line_items.kind IS 'purchase = 입고로 자동 기입되는 상품매입 줄 (거래처마다 하나)';
CREATE UNIQUE INDEX IF NOT EXISTS uq_cash_line_items_purchase
  ON cash_line_items(tenant_id, counterparty_id) WHERE kind = 'purchase' AND is_active;

CREATE TABLE IF NOT EXISTS purchase_cash_calc (
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  line_item_id    UUID NOT NULL REFERENCES cash_line_items(id) ON DELETE CASCADE,
  txn_date        DATE NOT NULL,
  computed_amount BIGINT NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (line_item_id, txn_date)
);
COMMENT ON TABLE purchase_cash_calc IS '입고로 계산된 상품매입 금액. 실제 칸(cash_entries)과 다르면 화면에 "입고 금액과 다름"';

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['po_receipts', 'purchase_cash_calc'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_only ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_only ON %I FOR ALL TO authenticated USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
  END LOOP;
END $$;

-- 거래처의 상품매입 줄 (없으면 만듦)
CREATE OR REPLACE FUNCTION purchase_line_for(p_tenant UUID, p_cp UUID) RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE v_id UUID; v_acc UUID; v_sort INT;
BEGIN
  SELECT id INTO v_id FROM cash_line_items
   WHERE tenant_id = p_tenant AND counterparty_id = p_cp AND kind = 'purchase' AND is_active;
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  SELECT id INTO v_acc FROM accounts WHERE tenant_id = p_tenant AND name = '재고자산' AND is_active LIMIT 1;
  SELECT COALESCE(MAX(sort_order), 0) + 1 INTO v_sort FROM cash_line_items WHERE tenant_id = p_tenant;
  INSERT INTO cash_line_items (tenant_id, direction, account_id, counterparty_id, memo, vat_type, kind, sort_order)
  VALUES (p_tenant, 'out', v_acc, p_cp, '상품매입', '과세', 'purchase', v_sort)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- 그 거래처·그 날짜에 들어온 물건값 (부가세 포함, 버림 옵션 적용)
CREATE OR REPLACE FUNCTION po_purchase_expected(p_cp UUID, p_date DATE) RETURNS BIGINT
LANGUAGE plpgsql STABLE AS $$
DECLARE v_sum NUMERIC; v_amt BIGINT; v_down BOOLEAN;
BEGIN
  SELECT COALESCE(SUM(r.quantity * COALESCE(i.unit_price, 0)), 0) INTO v_sum
    FROM po_receipts r JOIN purchase_order_items i ON i.id = r.item_id
   WHERE i.counterparty_id = p_cp AND r.received_on = p_date
     AND COALESCE(i.payment_method, 'transfer') <> 'cash'      -- 대납은 사입삼촌이 냄
     AND NOT COALESCE(i.is_sample_request, false);              -- 샘플요청은 빌린 물건
  v_amt := ROUND(v_sum * 1.1)::BIGINT;
  SELECT round_down_10 INTO v_down FROM counterparties WHERE id = p_cp;
  IF COALESCE(v_down, false) THEN v_amt := (FLOOR(v_amt / 10.0) * 10)::BIGINT; END IF;
  RETURN v_amt;
END $$;

-- 계산 금액 다시 맞추기. 칸을 손으로 안 건드렸으면(칸 금액 = 예전 계산 금액) 칸도 같이 바꾸고,
-- 손으로 고쳤으면 칸은 그대로 두고 계산 금액만 바꿈 → 화면에서 "입고 금액과 다름".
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

  IF v_cur = v_old THEN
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

-- 한 주문 줄의 입고 날짜들을 전부 다시 맞춤 (단가·결제·거래처가 바뀌었을 때)
CREATE OR REPLACE FUNCTION po_purchase_resync_item(p_tenant UUID, p_item UUID, p_cp UUID) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE d DATE;
BEGIN
  IF p_cp IS NULL THEN RETURN; END IF;
  FOR d IN SELECT DISTINCT received_on FROM po_receipts WHERE item_id = p_item LOOP
    PERFORM po_purchase_resync(p_tenant, p_cp, d);
  END LOOP;
END $$;

-- ── 5. 옛 데이터 연결 (트리거 만들기 전에) ──
-- 5-1. 주문 줄 거래처 이름 → 회계 거래처 (상품에 붙은 도매처가 있으면 같이 연결)
UPDATE purchase_order_items i
   SET counterparty_id = counterparty_for_name(i.tenant_id, i.supplier_name,
         (SELECT p.retail_supplier_id FROM products p WHERE p.id = i.product_id))
 WHERE i.counterparty_id IS NULL AND NULLIF(btrim(i.supplier_name), '') IS NOT NULL;

-- 5-2. 상품 연결이 없던 거래처는 우리 거래처의 매장 이름이 같으면 연결
UPDATE counterparties c
   SET retail_supplier_id = m.rs_id, updated_at = now()
  FROM (
    SELECT DISTINCT ON (rs.retail_tenant_id, btrim(ss.store_name))
           rs.retail_tenant_id AS tenant_id, btrim(ss.store_name) AS store_name, rs.id AS rs_id
      FROM retail_suppliers rs JOIN slot_stores ss ON ss.id = rs.selected_store_id
     ORDER BY rs.retail_tenant_id, btrim(ss.store_name), rs.created_at
  ) m
 WHERE c.tenant_id = m.tenant_id AND btrim(c.name) = m.store_name AND c.retail_supplier_id IS NULL
   AND NOT EXISTS (SELECT 1 FROM counterparties o WHERE o.tenant_id = c.tenant_id AND o.retail_supplier_id = m.rs_id);

-- 5-3. 지금까지 입고 → 입고 기록 (날짜는 마지막 수정일로 근사. 12/1 이전이라 회계 칸은 안 생김)
INSERT INTO po_receipts (tenant_id, item_id, quantity, received_on)
SELECT i.tenant_id, i.id, i.received_quantity, (i.updated_at AT TIME ZONE 'Asia/Seoul')::date
  FROM purchase_order_items i
 WHERE COALESCE(i.received_quantity, 0) > 0
   AND NOT EXISTS (SELECT 1 FROM po_receipts r WHERE r.item_id = i.id);

-- ── 6. 트리거 ──
-- 6-1. 거래처 이름이 바뀌면 회계 거래처 연결 (없으면 만듦)
CREATE OR REPLACE FUNCTION po_items_set_counterparty() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.supplier_name IS DISTINCT FROM OLD.supplier_name THEN
    NEW.counterparty_id := counterparty_for_name(NEW.tenant_id, NEW.supplier_name,
      (SELECT p.retail_supplier_id FROM products p WHERE p.id = NEW.product_id));
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_po_items_set_counterparty ON purchase_order_items;
CREATE TRIGGER trg_po_items_set_counterparty
  BEFORE INSERT OR UPDATE OF supplier_name ON purchase_order_items
  FOR EACH ROW EXECUTE FUNCTION po_items_set_counterparty();

-- 6-2. 입고수량이 바뀌면 입고 기록. 줄어들면(입고 취소) 최근 입고 날짜부터 되돌림.
CREATE OR REPLACE FUNCTION po_items_log_receipt() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  v_delta INT := COALESCE(NEW.received_quantity, 0) - CASE WHEN TG_OP = 'INSERT' THEN 0 ELSE COALESCE(OLD.received_quantity, 0) END;
  v_today DATE := (now() AT TIME ZONE 'Asia/Seoul')::date;
  v_left  INT;
  v_take  INT;
  rec     RECORD;
BEGIN
  IF v_delta > 0 THEN
    INSERT INTO po_receipts (tenant_id, item_id, quantity, received_on) VALUES (NEW.tenant_id, NEW.id, v_delta, v_today);
  ELSIF v_delta < 0 THEN
    v_left := -v_delta;
    FOR rec IN SELECT received_on, SUM(quantity)::INT AS net FROM po_receipts
                WHERE item_id = NEW.id GROUP BY received_on HAVING SUM(quantity) > 0
                ORDER BY received_on DESC LOOP
      EXIT WHEN v_left = 0;
      v_take := LEAST(v_left, rec.net);
      INSERT INTO po_receipts (tenant_id, item_id, quantity, received_on) VALUES (NEW.tenant_id, NEW.id, -v_take, rec.received_on);
      v_left := v_left - v_take;
    END LOOP;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_po_items_log_receipt ON purchase_order_items;
CREATE TRIGGER trg_po_items_log_receipt
  AFTER INSERT OR UPDATE OF received_quantity ON purchase_order_items
  FOR EACH ROW EXECUTE FUNCTION po_items_log_receipt();

-- 6-3. 입고 기록이 생기면 그 날짜 상품매입 다시 맞춤
CREATE OR REPLACE FUNCTION po_receipts_resync() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE v_cp UUID;
BEGIN
  SELECT counterparty_id INTO v_cp FROM purchase_order_items WHERE id = NEW.item_id;
  PERFORM po_purchase_resync(NEW.tenant_id, v_cp, NEW.received_on);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_po_receipts_resync ON po_receipts;
CREATE TRIGGER trg_po_receipts_resync
  AFTER INSERT ON po_receipts
  FOR EACH ROW EXECUTE FUNCTION po_receipts_resync();

-- 6-4. 단가·결제방식·샘플·거래처가 바뀌면 그 줄의 입고 날짜 전부 다시 맞춤
CREATE OR REPLACE FUNCTION po_items_resync_on_change() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.counterparty_id IS DISTINCT FROM OLD.counterparty_id THEN
    PERFORM po_purchase_resync_item(NEW.tenant_id, NEW.id, OLD.counterparty_id);
  END IF;
  PERFORM po_purchase_resync_item(NEW.tenant_id, NEW.id, NEW.counterparty_id);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_po_items_resync_on_change ON purchase_order_items;
CREATE TRIGGER trg_po_items_resync_on_change
  -- supplier_name 도 넣어야 함: 거래처 이름을 바꾸면 BEFORE 트리거(6-1)가 counterparty_id 를 바꾸는데,
  -- "UPDATE OF 칸" 트리거는 SET 에 적힌 칸만 보고 불리기 때문
  AFTER UPDATE OF unit_price, payment_method, is_sample_request, counterparty_id, supplier_name ON purchase_order_items
  FOR EACH ROW
  WHEN (OLD.unit_price IS DISTINCT FROM NEW.unit_price
     OR OLD.payment_method IS DISTINCT FROM NEW.payment_method
     OR OLD.is_sample_request IS DISTINCT FROM NEW.is_sample_request
     OR OLD.counterparty_id IS DISTINCT FROM NEW.counterparty_id)
  EXECUTE FUNCTION po_items_resync_on_change();

-- 6-5. 주문 줄을 지우면 그 줄 입고분을 빼고 다시 맞춤
CREATE OR REPLACE FUNCTION po_items_resync_on_delete() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE d DATE;
BEGIN
  FOR d IN SELECT DISTINCT received_on FROM po_receipts WHERE item_id = OLD.id LOOP
    DELETE FROM po_receipts WHERE item_id = OLD.id AND received_on = d;
    PERFORM po_purchase_resync(OLD.tenant_id, OLD.counterparty_id, d);
  END LOOP;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS trg_po_items_resync_on_delete ON purchase_order_items;
CREATE TRIGGER trg_po_items_resync_on_delete
  BEFORE DELETE ON purchase_order_items
  FOR EACH ROW EXECUTE FUNCTION po_items_resync_on_delete();

-- 6-6. 거래처의 10원 버림 옵션을 바꾸면 그 거래처 상품매입 전부 다시 맞춤
CREATE OR REPLACE FUNCTION counterparties_resync_round() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE d DATE;
BEGIN
  FOR d IN SELECT DISTINCT r.received_on FROM po_receipts r JOIN purchase_order_items i ON i.id = r.item_id
            WHERE i.counterparty_id = NEW.id LOOP
    PERFORM po_purchase_resync(NEW.tenant_id, NEW.id, d);
  END LOOP;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_counterparties_resync_round ON counterparties;
CREATE TRIGGER trg_counterparties_resync_round
  AFTER UPDATE OF round_down_10 ON counterparties
  FOR EACH ROW WHEN (OLD.round_down_10 IS DISTINCT FROM NEW.round_down_10)
  EXECUTE FUNCTION counterparties_resync_round();

-- 혹시 12/1 이후 입고가 이미 있으면 지금 한 번 맞춤
DO $$
DECLARE rec RECORD;
BEGIN
  FOR rec IN SELECT DISTINCT i.tenant_id, i.counterparty_id, r.received_on
               FROM po_receipts r JOIN purchase_order_items i ON i.id = r.item_id
              WHERE r.received_on >= po_purchase_sync_from() AND i.counterparty_id IS NOT NULL LOOP
    PERFORM po_purchase_resync(rec.tenant_id, rec.counterparty_id, rec.received_on);
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION counterparty_for_name(UUID, TEXT, UUID) TO authenticated;

COMMIT;

-- 확인 1: 주문 거래처 연결 — no_counterparty 0 이어야 함 (거래처 이름이 빈 줄 제외)
SELECT count(*) FILTER (WHERE counterparty_id IS NOT NULL) AS linked,
       count(*) FILTER (WHERE counterparty_id IS NULL AND NULLIF(btrim(supplier_name), '') IS NOT NULL) AS no_counterparty
  FROM purchase_order_items;
-- 확인 2: 회계 거래처 — 호수 연결된 곳 / 이름만 있는 곳
SELECT c.name, (c.retail_supplier_id IS NOT NULL) AS has_slot, c.account_number IS NOT NULL AS has_account
  FROM counterparties c
 WHERE EXISTS (SELECT 1 FROM purchase_order_items i WHERE i.counterparty_id = c.id)
 ORDER BY has_slot, c.name;
-- 확인 3: 입고 기록 수 = 입고된 줄 수, 상품매입 칸 (12/1 이후 입고가 없으면 0)
SELECT (SELECT count(DISTINCT item_id) FROM po_receipts) AS receipt_items,
       (SELECT count(*) FROM purchase_order_items WHERE COALESCE(received_quantity, 0) > 0) AS received_items,
       (SELECT count(*) FROM purchase_cash_calc) AS purchase_cells;
