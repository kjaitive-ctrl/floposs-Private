-- ============================================================
-- 283: 날짜를 정해 출고 기록·수정 (2026-12-10)
--
-- 배경: 출고 탭은 "오늘 나간 장수"만 고칠 수 있어서, 다 나간 상품은 다음날 안 보이고 수정도 안 됐음.
--   출고 탭에 날짜 이동을 넣고, 지난 날짜의 판매 장수·협찬도 그날 기록으로 적고 고침.
--   po_ship_on  : 그 날짜로 출고 (판매/협찬). po_ship 은 이걸 오늘로 부름
--   po_ship_day : 그 날짜 판매 출고 합계를 적은 숫자로 맞춤. po_ship_today 는 이걸 오늘로 부름
-- 규칙:
--   - 미래 날짜는 안 됨. 그 날짜 뒤에 주문한 줄에서는 안 나감.
--   - 줄이면 그 날짜 판매 기록만 최근 것부터 취소. 일부만 줄일 때 남는 몫은 원래 출고 시각 그대로.
--   - 고객 반품·교환 접수된 수량보다 출고를 적게 줄일 수 없음 (보유가 실제보다 늘어나는 것 방지).
-- 기존 기록은 바꾸지 않음.
-- ============================================================

BEGIN;

CREATE OR REPLACE FUNCTION po_ship_on(
  p_item_ids UUID[], p_quantity INT, p_kind TEXT, p_recipient TEXT, p_memo TEXT, p_date DATE
) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  v_today  DATE := (now() AT TIME ZONE 'Asia/Seoul')::date;
  v_at     TIMESTAMPTZ;
  v_left   INT := p_quantity;
  v_take   INT;
  r        purchase_order_items%ROWTYPE;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  IF p_quantity IS NULL OR p_quantity <= 0 THEN RAISE EXCEPTION '출고 수량을 적어 주세요'; END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('sale', 'sponsor') THEN RAISE EXCEPTION '출고 구분이 잘못됐습니다'; END IF;
  IF p_kind = 'sponsor' AND NULLIF(trim(p_recipient), '') IS NULL THEN RAISE EXCEPTION '협찬은 받는 사람(유튜버명)을 적어 주세요'; END IF;
  IF p_date IS NULL OR p_date > v_today THEN RAISE EXCEPTION '출고 날짜가 잘못됐습니다'; END IF;
  -- 지난 날짜 = 그 날짜의 지금과 같은 시각
  v_at := CASE WHEN p_date = v_today THEN now()
               ELSE (p_date + (now() AT TIME ZONE 'Asia/Seoul')::time) AT TIME ZONE 'Asia/Seoul' END;

  FOR r IN SELECT * FROM purchase_order_items
            WHERE id = ANY(p_item_ids) AND tenant_id = v_tenant
              AND (created_at AT TIME ZONE 'Asia/Seoul')::date <= p_date
            ORDER BY created_at, sort_order FOR UPDATE LOOP
    EXIT WHEN v_left = 0;
    v_take := LEAST(v_left, po_stock(r));
    CONTINUE WHEN v_take <= 0;
    INSERT INTO po_shipments (tenant_id, item_id, quantity, kind, recipient, memo, shipped_at)
    VALUES (v_tenant, r.id, v_take, p_kind, NULLIF(trim(p_recipient), ''), NULLIF(trim(p_memo), ''), v_at);
    UPDATE purchase_order_items
       SET shipped_quantity = shipped_quantity + v_take, shipped_at = GREATEST(shipped_at, v_at), updated_at = now()
     WHERE id = r.id;
    v_left := v_left - v_take;
  END LOOP;

  IF v_left > 0 THEN
    RAISE EXCEPTION '%', CASE WHEN p_date = v_today THEN format('보유가 모자랍니다 (%s 장 부족)', v_left)
      ELSE format('그날까지 주문한 물건의 보유가 모자랍니다 (%s 장 부족)', v_left) END;
  END IF;
  RETURN p_quantity;
END $$;

CREATE OR REPLACE FUNCTION po_ship(
  p_item_ids UUID[], p_quantity INT, p_kind TEXT DEFAULT 'sale', p_recipient TEXT DEFAULT NULL, p_memo TEXT DEFAULT NULL
) RETURNS INT
LANGUAGE sql AS $$
  SELECT po_ship_on(p_item_ids, p_quantity, p_kind, p_recipient, p_memo, (now() AT TIME ZONE 'Asia/Seoul')::date)
$$;

CREATE OR REPLACE FUNCTION po_ship_day(p_item_ids UUID[], p_quantity INT, p_date DATE) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant UUID := current_tenant_id();
  v_start  TIMESTAMPTZ := p_date::timestamp AT TIME ZONE 'Asia/Seoul';
  v_end    TIMESTAMPTZ := (p_date + 1)::timestamp AT TIME ZONE 'Asia/Seoul';
  v_cur    INT;
  v_left   INT;
  v_take   INT;
  s        po_shipments%ROWTYPE;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION '로그인 매장을 알 수 없습니다'; END IF;
  IF p_quantity IS NULL OR p_quantity < 0 THEN RAISE EXCEPTION '출고 수량이 잘못됐습니다'; END IF;
  IF p_date IS NULL OR p_date > (now() AT TIME ZONE 'Asia/Seoul')::date THEN RAISE EXCEPTION '출고 날짜가 잘못됐습니다'; END IF;

  -- 같은 줄을 동시에 고치지 않게 먼저 잠금
  PERFORM 1 FROM purchase_order_items WHERE id = ANY(p_item_ids) AND tenant_id = v_tenant ORDER BY id FOR UPDATE;

  SELECT COALESCE(SUM(quantity), 0)::INT INTO v_cur FROM po_shipments
   WHERE tenant_id = v_tenant AND item_id = ANY(p_item_ids) AND kind = 'sale'
     AND cancelled_at IS NULL AND shipped_at >= v_start AND shipped_at < v_end;

  IF p_quantity > v_cur THEN
    PERFORM po_ship_on(p_item_ids, p_quantity - v_cur, 'sale', NULL, NULL, p_date);
  ELSIF p_quantity < v_cur THEN
    v_left := v_cur - p_quantity;
    FOR s IN SELECT * FROM po_shipments
              WHERE tenant_id = v_tenant AND item_id = ANY(p_item_ids) AND kind = 'sale'
                AND cancelled_at IS NULL AND shipped_at >= v_start AND shipped_at < v_end
              ORDER BY shipped_at DESC, id DESC FOR UPDATE LOOP
      EXIT WHEN v_left = 0;
      v_take := LEAST(v_left, s.quantity);
      UPDATE po_shipments SET cancelled_at = now() WHERE id = s.id;
      IF s.quantity > v_take THEN
        INSERT INTO po_shipments (tenant_id, item_id, quantity, kind, recipient, memo, shipped_at)
        VALUES (v_tenant, s.item_id, s.quantity - v_take, 'sale', s.recipient, s.memo, s.shipped_at);
      END IF;
      UPDATE purchase_order_items SET shipped_quantity = GREATEST(0, shipped_quantity - v_take), updated_at = now()
       WHERE id = s.item_id;
      v_left := v_left - v_take;
    END LOOP;

    IF EXISTS (
      SELECT 1 FROM purchase_order_items i
       WHERE i.id = ANY(p_item_ids) AND i.tenant_id = v_tenant
         AND i.shipped_quantity < (SELECT COALESCE(SUM(c.quantity), 0) FROM po_customer_claims c
                                    WHERE c.item_id = i.id AND c.status <> 'cancelled')) THEN
      RAISE EXCEPTION '고객 반품·교환이 접수된 수량보다 적게 줄일 수 없습니다 — 접수부터 취소하세요';
    END IF;
  END IF;
  RETURN p_quantity;
END $$;

CREATE OR REPLACE FUNCTION po_ship_today(p_item_ids UUID[], p_quantity INT) RETURNS INT
LANGUAGE sql AS $$
  SELECT po_ship_day(p_item_ids, p_quantity, (now() AT TIME ZONE 'Asia/Seoul')::date)
$$;

GRANT EXECUTE ON FUNCTION po_ship_on(UUID[], INT, TEXT, TEXT, TEXT, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION po_ship_day(UUID[], INT, DATE) TO authenticated;

-- 확인: 4 가 나오면 됨
SELECT count(*) AS ship_functions FROM pg_proc WHERE proname IN ('po_ship', 'po_ship_on', 'po_ship_day', 'po_ship_today');

COMMIT;
