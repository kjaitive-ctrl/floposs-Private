-- ============================================================
-- 279: 안 쓰는 상품매입 계산 표·함수 정리 (2026-12-08)
--
-- 278 부터 상품매입 칸은 DB 가 입고 건(결제일 pay_on)으로 직접 씀 → "입고 계산 금액" 비교(주황)는 없어짐.
--   purchase_cash_calc  — 251 에서 만든 비교용 계산 금액. 278 이후 아무도 안 씀
--   po_purchase_expected — 입고일 기준 계산. 278 의 po_purchase_cell_amount 로 바뀜
-- 화면(CashMatrix)은 917f320 에서 이미 안 읽음. sku-baseline 스크립트는 cash_entries 로 바꿈.
-- ============================================================

BEGIN;

DROP TABLE IF EXISTS purchase_cash_calc;
DROP FUNCTION IF EXISTS po_purchase_expected(UUID, DATE);

SELECT to_regclass('public.purchase_cash_calc') AS calc_table_left,
       (SELECT count(*) FROM pg_proc WHERE proname = 'po_purchase_expected') AS expected_fn_left;

COMMIT;
