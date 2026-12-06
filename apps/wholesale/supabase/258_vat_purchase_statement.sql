-- ============================================================
-- 258: 부가세자료 — 거래처별 월 상품매입 합계 (확정된 날만)
--
-- 작성: 2026-12-06
-- 사장 결정
--   - 입출금 표의 상품매입 줄(kind='purchase')만, 그 달 1일~말일, 거래처별 합계
--   - "확정"(cash_day_closes)된 날만 셈 — 월말엔 다 확정됨. 확정 안 된 금액은 따로 돌려줘 화면에서 경고
--   - 통장은 전부 합침 (어느 통장에서 보냈든 같은 거래처면 한 줄)
--   - 부가세 '과세' 줄만 (면세·'-' 로 바꾼 줄은 부가세 자료가 아님)
--   - 공급가 = ROUND(합계 / 1.1), 부가세 = 합계 - 공급가 (12/3 엑셀 양식과 같은 식)
--   - 지운 줄이라도 숫자가 있으면 셈 (잔액과 같은 기준)
-- 합계는 DB 가 계산 (1000행 한도로 틀어지지 않게).
-- ============================================================

BEGIN;

CREATE OR REPLACE FUNCTION vat_purchase_statement(p_from DATE, p_to DATE)
RETURNS TABLE (
  counterparty_id   UUID,
  counterparty      TEXT,
  total             BIGINT,   -- 확정된 날 합계 (그림에 들어가는 값)
  supply            BIGINT,
  vat               BIGINT,
  unconfirmed_total BIGINT,   -- 확정 안 된 날 금액 (그림엔 안 들어감, 경고용)
  unconfirmed_days  INT
)
LANGUAGE sql STABLE AS $$
  WITH src AS (
    SELECT l.counterparty_id,
           e.amount,
           e.txn_date,
           (d.txn_date IS NOT NULL) AS closed
      FROM cash_entries e
      JOIN cash_line_items l ON l.id = e.line_item_id
      LEFT JOIN cash_day_closes d ON d.bank_account_id = l.bank_account_id AND d.txn_date = e.txn_date
     WHERE e.tenant_id = current_tenant_id()
       AND l.kind = 'purchase'
       AND l.vat_type = '과세'
       AND e.txn_date BETWEEN p_from AND p_to
       AND e.amount <> 0
  ), agg AS (
    SELECT counterparty_id,
           COALESCE(SUM(amount) FILTER (WHERE closed), 0)::BIGINT       AS total,
           COALESCE(SUM(amount) FILTER (WHERE NOT closed), 0)::BIGINT   AS unconfirmed_total,
           COUNT(DISTINCT txn_date) FILTER (WHERE NOT closed)::INT      AS unconfirmed_days
      FROM src
     GROUP BY counterparty_id
  )
  SELECT a.counterparty_id,
         COALESCE(c.name, '(거래처 없음)'),
         a.total,
         ROUND(a.total / 1.1)::BIGINT,
         a.total - ROUND(a.total / 1.1)::BIGINT,
         a.unconfirmed_total,
         a.unconfirmed_days
    FROM agg a
    LEFT JOIN counterparties c ON c.id = a.counterparty_id
   ORDER BY COALESCE(c.name, '(거래처 없음)')
$$;
GRANT EXECUTE ON FUNCTION vat_purchase_statement(DATE, DATE) TO authenticated;

COMMIT;

-- 확인: 함수가 만들어졌는지 (SQL 편집기에선 로그인 매장이 없어 0줄이 정상)
SELECT proname FROM pg_proc WHERE proname = 'vat_purchase_statement';
