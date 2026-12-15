-- ============================================================
-- 287: 주문서 단위 (2026-12-15) — 주문·입고를 한 화면으로
--
-- 사장 결정 (12-14~15):
--   - [새 주문서]를 누르면 오늘 주문서가 생김. 휴일이 끼어도 보류·재주문 줄이 그때 넘어옴. "확정" 단계는 없음.
--   - 줄은 주문서에 속함 (sheet_date). 만든 시각(created_at)이 아니라 주문서 기준 — 자정 넘어 적어도 펴 둔 주문서에 들어감.
--   - sheet_date NULL = 아직 어느 주문서에도 안 들어간 줄 ("다음 주문서 대기"). [새 주문서] 때 들어감.
--   - 재주문: 더 새 주문서가 있으면 거기로, 없으면 대기로. 메모에 "12/9 재주문 2장" 자동.
--   - 거래처별 "보냄" 기록 (보낸 시각 + 그때 줄 내용) → 화면이 "보낸 뒤 바뀜"을 알려줌.
--   - 미송 결제일 = 주문서 날짜 (마감된 날이면 그다음 마감 안 된 날). 미루기는 회계에서.
--   - 미송 줄의 수량·단가를 고치면 선결제도 같이 바뀜 (결제 전일 때만).
-- 285·286 과 무관 — 어느 쪽을 먼저 적용해도 됨.
-- ============================================================

BEGIN;

-- ── 1. 주문서 ──
CREATE TABLE IF NOT EXISTS po_order_sheets (
  tenant_id     UUID NOT NULL DEFAULT current_tenant_id() REFERENCES tenants(id) ON DELETE CASCADE,
  order_date    DATE NOT NULL,
  sends_tracked BOOLEAN NOT NULL DEFAULT true,   -- false = 보냄 기록 기능 전 주문서 (화면에 "아직 안 보냄"을 안 띄움)
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, order_date)
);
COMMENT ON TABLE po_order_sheets IS '주문서 (287). 하루 하나, [새 주문서]로 생김. 줄은 purchase_order_items.sheet_date 로 붙음';
ALTER TABLE po_order_sheets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON po_order_sheets;
CREATE POLICY tenant_only ON po_order_sheets FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

-- ── 2. 거래처별 보냄 기록 (보낼 때마다 한 줄, 마지막 것이 지금 상태) ──
CREATE TABLE IF NOT EXISTS po_sheet_sends (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL DEFAULT current_tenant_id() REFERENCES tenants(id) ON DELETE CASCADE,
  order_date      DATE NOT NULL,
  counterparty_id UUID REFERENCES counterparties(id) ON DELETE CASCADE,   -- NULL = 거래처 미지정 묶음
  lines           JSONB NOT NULL DEFAULT '[]'::jsonb,                     -- 그때 보낸 줄 [{id, product_id, variant_id, label, quantity}]
  sent_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, order_date) REFERENCES po_order_sheets(tenant_id, order_date) ON DELETE CASCADE
);
COMMENT ON TABLE po_sheet_sends IS '주문서 거래처별 보냄 기록 (287). 이미지 복사하면 자동, 전화 주문은 [보냄 표시]';
CREATE INDEX IF NOT EXISTS idx_po_sheet_sends_sheet ON po_sheet_sends(tenant_id, order_date);
ALTER TABLE po_sheet_sends ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_only ON po_sheet_sends;
CREATE POLICY tenant_only ON po_sheet_sends FOR ALL TO authenticated
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

-- ── 3. 줄 → 주문서 ──
ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS sheet_date DATE;
COMMENT ON COLUMN purchase_order_items.sheet_date IS '속한 주문서 날짜 (287). NULL = 다음 주문서 대기';
CREATE INDEX IF NOT EXISTS idx_po_items_sheet ON purchase_order_items(tenant_id, sheet_date);

-- 지난 줄: 만든 날 = 주문서 날짜
UPDATE purchase_order_items SET sheet_date = (created_at AT TIME ZONE 'Asia/Seoul')::date WHERE sheet_date IS NULL;
-- "재주문(보류)"로 만들어 둔 줄 = 다음 주문서 대기
UPDATE purchase_order_items SET sheet_date = NULL
 WHERE reorder_of IS NOT NULL AND held_at IS NOT NULL AND held_reason IS NULL
   AND COALESCE(received_quantity, 0) = 0;
INSERT INTO po_order_sheets (tenant_id, order_date, sends_tracked, created_at)
SELECT tenant_id, sheet_date, false, MIN(created_at) FROM purchase_order_items
 WHERE sheet_date IS NOT NULL GROUP BY tenant_id, sheet_date
ON CONFLICT DO NOTHING;

-- 주문서를 안 정하고 들어온 줄(스타일링 샘플요청 등): 오늘 주문서가 있으면 거기, 없으면 다음 주문서 대기
CREATE OR REPLACE FUNCTION po_items_default_sheet() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.sheet_date IS NULL THEN
    SELECT order_date INTO NEW.sheet_date FROM po_order_sheets
     WHERE tenant_id = NEW.tenant_id AND order_date = (now() AT TIME ZONE 'Asia/Seoul')::date;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_po_items_default_sheet ON purchase_order_items;
CREATE TRIGGER trg_po_items_default_sheet
  BEFORE INSERT ON purchase_order_items
  FOR EACH ROW EXECUTE FUNCTION po_items_default_sheet();

-- ── 4. [새 주문서] 오늘 날짜로. 대기 줄은 보통 줄로, 보류 줄은 보류인 채로 넘어옴 ──
CREATE OR REPLACE FUNCTION po_sheet_create() RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  v_today  DATE := (now() AT TIME ZONE 'Asia/Seoul')::date;
  v_wait   INT;
  v_held   INT;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  INSERT INTO po_order_sheets (tenant_id, order_date) VALUES (v_tenant, v_today) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RAISE EXCEPTION '오늘 주문서가 이미 있습니다'; END IF;

  UPDATE purchase_order_items SET sheet_date = v_today, held_at = NULL, held_reason = NULL, updated_at = now()
   WHERE tenant_id = v_tenant AND sheet_date IS NULL;
  GET DIAGNOSTICS v_wait = ROW_COUNT;

  UPDATE purchase_order_items i SET sheet_date = v_today, updated_at = now()
   WHERE i.tenant_id = v_tenant AND i.sheet_date < v_today
     AND i.held_at IS NOT NULL AND i.held_reason IS NULL AND po_remaining(i) > 0;
  GET DIAGNOSTICS v_held = ROW_COUNT;

  RETURN jsonb_build_object('order_date', v_today, 'waiting', v_wait, 'held', v_held);
END $$;

-- 실수로 만든 주문서 지우기 — 가장 최근 것만, 새로 적은 줄이 없을 때만. 넘어왔던 줄은 제자리로
CREATE OR REPLACE FUNCTION po_sheet_delete(p_date DATE) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  s        po_order_sheets%ROWTYPE;
  v_prev   DATE;
  v_n      INT;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  SELECT * INTO s FROM po_order_sheets WHERE tenant_id = v_tenant AND order_date = p_date FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '주문서를 찾을 수 없습니다'; END IF;
  IF EXISTS (SELECT 1 FROM po_order_sheets WHERE tenant_id = v_tenant AND order_date > p_date) THEN
    RAISE EXCEPTION '가장 최근 주문서만 지울 수 있습니다';
  END IF;
  IF EXISTS (SELECT 1 FROM po_sheet_sends WHERE tenant_id = v_tenant AND order_date = p_date) THEN
    RAISE EXCEPTION '이미 보낸 거래처가 있는 주문서입니다 — 보냄 표시를 먼저 푸세요';
  END IF;
  SELECT count(*) INTO v_n FROM purchase_order_items i
   WHERE i.tenant_id = v_tenant AND i.sheet_date = p_date
     AND (i.created_at >= s.created_at OR COALESCE(i.received_quantity, 0) > 0 OR i.reordered_quantity > 0 OR i.held_reason IS NOT NULL);
  IF v_n > 0 THEN RAISE EXCEPTION '이 주문서에 적은 줄이 %개 있습니다 — 줄을 먼저 지우세요', v_n; END IF;

  SELECT MAX(order_date) INTO v_prev FROM po_order_sheets WHERE tenant_id = v_tenant AND order_date < p_date;
  UPDATE purchase_order_items
     SET sheet_date = CASE WHEN held_at IS NOT NULL THEN v_prev ELSE NULL END, updated_at = now()
   WHERE tenant_id = v_tenant AND sheet_date = p_date;
  DELETE FROM po_order_sheets WHERE tenant_id = v_tenant AND order_date = p_date;
END $$;

-- 대기 줄을 가장 최근 주문서에 바로 넣기
CREATE OR REPLACE FUNCTION po_sheet_take(p_item_ids UUID[]) RETURNS DATE
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  v_last   DATE;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  SELECT MAX(order_date) INTO v_last FROM po_order_sheets WHERE tenant_id = v_tenant;
  IF v_last IS NULL THEN RAISE EXCEPTION '주문서가 없습니다 — [새 주문서]를 먼저 누르세요'; END IF;
  UPDATE purchase_order_items SET sheet_date = v_last, held_at = NULL, held_reason = NULL, updated_at = now()
   WHERE tenant_id = v_tenant AND id = ANY(p_item_ids) AND sheet_date IS NULL;
  RETURN v_last;
END $$;

-- ── 5. 재주문 (277 에서: 들어갈 주문서 + 메모) ──
CREATE OR REPLACE FUNCTION po_reorder(p_item_ids UUID[]) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  r        purchase_order_items%ROWTYPE;
  v_rest   INT;
  v_sort   INT;
  v_new_id UUID;
  v_now    TIMESTAMPTZ := now();
  v_ids    UUID[] := ARRAY[]::UUID[];
  v_qty    INT := 0;
  v_last   DATE;
  v_to     DATE;
  v_wait   INT := 0;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  SELECT COALESCE(MAX(sort_order), 0) INTO v_sort FROM purchase_order_items WHERE tenant_id = v_tenant;
  SELECT MAX(order_date) INTO v_last FROM po_order_sheets WHERE tenant_id = v_tenant;

  FOR r IN SELECT * FROM purchase_order_items
            WHERE id = ANY(p_item_ids) AND tenant_id = v_tenant
            ORDER BY created_at, sort_order FOR UPDATE LOOP
    CONTINUE WHEN r.sheet_date IS NULL;                              -- 대기 = 아직 안 보낸 줄
    CONTINUE WHEN r.held_reason = 'sold_out';
    CONTINUE WHEN r.held_at IS NOT NULL AND r.held_reason IS NULL;   -- 보류 = 아직 안 보낸 줄
    v_rest := po_remaining(r);
    CONTINUE WHEN v_rest <= 0;
    v_sort := v_sort + 1;
    v_to := CASE WHEN v_last > r.sheet_date THEN v_last END;
    INSERT INTO purchase_order_items (
      tenant_id, product_id, variant_id, product_name, wholesale_name, variant_label,
      supplier_name, counterparty_id, unit_price, quantity, payment_method,
      is_sample_request, styling_cell_id, zigzag_order_nos, zigzag_product_no,
      reorder_of, memo, sheet_date, sort_order, created_at, updated_at
    ) VALUES (
      r.tenant_id, r.product_id, r.variant_id, r.product_name, r.wholesale_name, r.variant_label,
      r.supplier_name, r.counterparty_id, r.unit_price, v_rest, r.payment_method,
      r.is_sample_request, r.styling_cell_id, r.zigzag_order_nos, r.zigzag_product_no,
      r.id, to_char(r.sheet_date, 'FMMM/FMDD') || ' 재주문 ' || v_rest || '장', v_to, v_sort, v_now, v_now
    ) RETURNING id INTO v_new_id;
    IF v_to IS NULL THEN
      -- 넣을 때 트리거가 오늘 주문서로 채웠을 수 있음 (오늘 주문서의 줄을 오늘 재주문) → 다음 주문서 대기로
      UPDATE purchase_order_items SET sheet_date = NULL WHERE id = v_new_id AND sheet_date IS NOT NULL;
      v_wait := v_wait + 1;
    END IF;
    UPDATE purchase_order_items SET reordered_quantity = reordered_quantity + v_rest, updated_at = v_now WHERE id = r.id;
    v_ids := v_ids || v_new_id;
    v_qty := v_qty + v_rest;
  END LOOP;

  RETURN jsonb_build_object('item_ids', to_jsonb(v_ids), 'lines', COALESCE(array_length(v_ids, 1), 0), 'quantity', v_qty,
                            'waiting', v_wait, 'sheet_date', v_last);
END $$;

-- 지난 재주문 줄 중 메모가 빈 것도 같은 모양으로 (화면의 "재주문(12/9분)" 글자를 없애므로)
UPDATE purchase_order_items i
   SET memo = to_char(COALESCE(p.sheet_date, (p.created_at AT TIME ZONE 'Asia/Seoul')::date), 'FMMM/FMDD') || ' 재주문 ' || i.quantity || '장'
  FROM purchase_order_items p
 WHERE p.id = i.reorder_of AND COALESCE(trim(i.memo), '') = '';

-- ── 6. 주문할 때 [미송] — 남은 수량 전부, 주문 단가, 결제일 = 주문서 날짜 ──
CREATE OR REPLACE FUNCTION po_misong_order(p_item_id UUID) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  r        purchase_order_items%ROWTYPE;
  v_line   UUID;
  v_pay    DATE;
  v_qty    INT;
  v_paid   BOOLEAN;   -- 상품매입 칸에 들어가는 줄인지 (대납·샘플 아님)
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  SELECT * INTO r FROM purchase_order_items WHERE id = p_item_id AND tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '주문 줄을 찾을 수 없습니다'; END IF;
  IF r.sheet_date IS NULL THEN RAISE EXCEPTION '아직 주문서에 안 들어간 줄입니다'; END IF;
  IF r.held_at IS NOT NULL AND r.held_reason IS NULL THEN RAISE EXCEPTION '보류 중인 줄입니다 — 보류를 먼저 푸세요'; END IF;
  v_paid := COALESCE(r.payment_method, 'transfer') <> 'cash' AND NOT COALESCE(r.is_sample_request, false);
  v_pay := r.sheet_date;
  IF v_paid THEN
    IF r.counterparty_id IS NULL THEN RAISE EXCEPTION '거래처를 먼저 정해 주세요'; END IF;
    IF COALESCE(r.unit_price, 0) <= 0 THEN RAISE EXCEPTION '단가를 먼저 적어 주세요'; END IF;
    -- 줄이 없으면 먼저 만듦 — 마감된 날인지 줄(통장) 기준으로 봐야 해서
    v_line := purchase_line_for(v_tenant, r.counterparty_id);
    WHILE cash_day_is_closed(v_line, v_pay) LOOP
      v_pay := v_pay + 1;
      IF v_pay > r.sheet_date + 60 THEN RAISE EXCEPTION '결제일로 쓸 마감 안 된 날짜를 찾지 못했습니다'; END IF;
    END LOOP;
  END IF;
  v_qty := po_remaining(r) - po_item_open_prepay(r.id);
  RETURN po_misong(r.id, v_qty, COALESCE(r.unit_price, 0), v_pay, NULL)
         || jsonb_build_object('pay_on', v_pay, 'quantity', v_qty, 'in_cell', v_paid);
END $$;

-- 미송 줄의 수량·단가 고치기 → 선결제도 같이 (결제 전일 때만)
CREATE OR REPLACE FUNCTION po_misong_resize(p_item_id UUID, p_quantity INT, p_unit_price NUMERIC) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  r        purchase_order_items%ROWTYPE;
  p        po_prepayments%ROWTYPE;
  v_line   UUID;
  v_n      INT;
  v_delta  INT;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  IF p_quantity IS NULL OR p_quantity <= 0 THEN RAISE EXCEPTION '수량이 잘못됐습니다'; END IF;
  IF p_unit_price IS NULL OR p_unit_price < 0 THEN RAISE EXCEPTION '단가가 잘못됐습니다'; END IF;
  SELECT * INTO r FROM purchase_order_items WHERE id = p_item_id AND tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '주문 줄을 찾을 수 없습니다'; END IF;

  SELECT count(*) INTO v_n FROM po_prepayments x WHERE x.item_id = r.id AND po_prepay_open(x) > 0;
  IF v_n = 0 THEN
    UPDATE purchase_order_items SET quantity = p_quantity, unit_price = p_unit_price, updated_at = now() WHERE id = r.id;
    RETURN jsonb_build_object('pay_on', NULL);
  END IF;
  IF v_n > 1 THEN RAISE EXCEPTION '미송 선결제가 여러 건인 줄입니다 — 미송을 취소하고 고친 뒤 다시 미송으로 하세요'; END IF;

  SELECT * INTO p FROM po_prepayments x WHERE x.item_id = r.id AND po_prepay_open(x) > 0 FOR UPDATE;
  SELECT id INTO v_line FROM cash_line_items
   WHERE tenant_id = v_tenant AND counterparty_id = r.counterparty_id AND kind = 'purchase' AND is_active;
  IF v_line IS NOT NULL AND cash_day_is_closed(v_line, p.pay_on)
     AND COALESCE(r.payment_method, 'transfer') <> 'cash' AND NOT COALESCE(r.is_sample_request, false) THEN
    RAISE EXCEPTION '이미 결제한(%/% 마감) 미송입니다 — 더 시키는 건 새 줄로, 줄이는 건 [미송 취소] 후에 하세요',
      EXTRACT(MONTH FROM p.pay_on)::int, EXTRACT(DAY FROM p.pay_on)::int;
  END IF;

  v_delta := p_quantity - r.quantity;
  IF po_prepay_open(p) + v_delta <= 0 THEN
    RAISE EXCEPTION '남는 미송이 없습니다 — 줄이려면 [미송 취소]를 하세요';
  END IF;
  -- 선결제 먼저, 줄은 나중 (282 검사: 남은 수량 ≥ 안 들어온 선결제). 이 줄의 미송이 남은 수량보다 적게 걸려 있어도 차이만큼만 움직임
  IF v_delta > 0 THEN
    UPDATE purchase_order_items SET quantity = p_quantity, unit_price = p_unit_price, updated_at = now() WHERE id = r.id;
  END IF;
  UPDATE po_prepayments SET quantity = quantity + v_delta, unit_price = p_unit_price WHERE id = p.id;
  IF v_delta <= 0 THEN
    UPDATE purchase_order_items SET quantity = p_quantity, unit_price = p_unit_price, updated_at = now() WHERE id = r.id;
  END IF;
  PERFORM po_purchase_write_cell(v_tenant, r.counterparty_id, p.pay_on);
  RETURN jsonb_build_object('pay_on', p.pay_on);
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON po_order_sheets, po_sheet_sends TO authenticated;
GRANT EXECUTE ON FUNCTION po_sheet_create() TO authenticated;
GRANT EXECUTE ON FUNCTION po_sheet_delete(DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION po_sheet_take(UUID[]) TO authenticated;
GRANT EXECUTE ON FUNCTION po_reorder(UUID[]) TO authenticated;
GRANT EXECUTE ON FUNCTION po_misong_order(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION po_misong_resize(UUID, INT, NUMERIC) TO authenticated;
NOTIFY pgrst, 'reload schema';

COMMIT;

-- 확인: sheets > 0, functions_ok = 6, waiting = 다음 주문서 대기 줄 수
SELECT (SELECT count(*) FROM po_order_sheets) AS sheets,
       (SELECT count(*) FROM pg_proc WHERE proname IN
         ('po_sheet_create', 'po_sheet_delete', 'po_sheet_take', 'po_misong_order', 'po_misong_resize', 'po_items_default_sheet')) AS functions_ok,
       (SELECT count(*) FROM purchase_order_items WHERE sheet_date IS NULL) AS waiting;
