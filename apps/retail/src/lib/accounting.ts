// 회계 — 입출금 매트릭스 데이터 레이어 (browser-direct). 마이그 225.
// 셀(거래처×날짜) 하나 = cash_entries 한 행 = 통장 숫자 그대로(분해 없음).
// DB 트리거가 자동으로 단순 2줄 전표(journal_entries/lines)를 생성 —
// 부가세/원천징수 같은 실제 분개는 전표 화면에서 라인을 직접 고치는
// "후처리"로 처리(이번 라운드 스코프 밖, 입출금 매트릭스가 먼저).
// [[feedback_retail_browser_supabase_direct]]
import { supabase } from "@/lib/supabase";
import { shortSlotLabel } from "@/lib/retailSuppliers";
import { fetchAllRows } from "@/lib/fetchAll";

// 진단용 — 회계 테이블이 실제로 존재/접근 가능한지 가벼운 프로브. 마이그 225 적용 여부 확인용.
// 9분류(유동/비유동 구분 등, 한국 전산회계 관행) — 마이그 230.
export const GUBUN_LIST = [
  "유동자산", "비유동자산", "유동부채", "비유동부채", "자본", "매출", "매출원가", "판관비", "영업외손익",
] as const;
export type Gubun = (typeof GUBUN_LIST)[number];

export interface Account {
  id: string;
  code: number;
  name: string;
  gubun: Gubun;
  is_system: boolean;
  // 코드가 찾는 계정 — 이름이 아니라 이 키로 엮음 (재고자산 256, 감가상각비·누계액 262)
  system_key?: "cash" | "vat_input" | "vat_output" | "inventory" | "depreciation_expense" | "accumulated_depreciation"
    | "withholding" | "accrued_payable" | "taxes_dues" | "welfare" | "outsourcing_expense" | "salaries"   // 263
    | "retirement_expense" | "retirement_liability" | null;   // 266
  depreciable?: boolean;   // 감가상각 대상 자산 계정 (비품·차량운반구 등, 마이그 262)
  contra_of?: string | null;   // 차감 대상 계정 id — 전표에서 그 계정 쪽 마이너스로 적힘 (마이그 270)
}

export interface Counterparty {
  id: string;
  name: string;
  account_holder: string | null;
  bank_name: string | null;
  account_number: string | null;
  memo: string | null;
  // 마이그 251 — 전화, 도매처면 호수(우리 거래처) 연결, 상품매입 10원 미만 버림
  phone?: string | null;
  retail_supplier_id?: string | null;
  round_down_10?: boolean;
}
const CP_COLS = "id, name, account_holder, bank_name, account_number, memo, phone, retail_supplier_id, round_down_10";

export const VAT_TYPES = ["과세", "영세", "면세"] as const;
export type VatType = (typeof VAT_TYPES)[number];

export interface CashLineItem {
  id: string;
  direction: "in" | "out";
  account_id: string | null;
  counterparty_id: string | null;
  management_tag: string | null;
  memo: string | null;
  vat_type: VatType | null;
  sort_order: number;
  // 자동 줄 (마이그 251·286) — purchase = 입고로 쌓이는 상품매입, outsourcing = 외주용역비 탭 지급(송금일 칸).
  // 거래처가 붙은 자동 줄은 입출금에서 지우기·계정·거래처 바꾸기 안 됨 (DB 285)
  kind?: "purchase" | "outsourcing" | null;
  bank_account_id?: string | null;  // 통장 (마이그 253)
  group_id?: string | null;         // 묶음 (마이그 255)
  is_active?: boolean;              // false = 지운 줄인데 이 달에 숫자가 있어 보이는 줄
  account?: Pick<Account, "code" | "name" | "gubun"> | null;
  counterparty?: Counterparty | null;
}

// 매트릭스와 전표 화면이 같은 달을 공유하도록 앵커 계산을 한 곳에 둠.
export function monthRange(anchor: Date): { fromIso: string; toIso: string; label: string; days: number[] } {
  const y = anchor.getFullYear(), m = anchor.getMonth();
  const lastDay = new Date(y, m + 1, 0).getDate();
  const iso = (d: number) => `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return { fromIso: iso(1), toIso: iso(lastDay), label: `${y}년 ${m + 1}월`, days: Array.from({ length: lastDay }, (_, i) => i + 1) };
}

// ── 계정과목 ──────────────────────────────
export async function loadAccounts(tenantId: string, opts?: { includeSystem?: boolean }): Promise<Account[]> {
  let q = supabase.from("accounts").select("id, code, name, gubun, is_system, system_key, depreciable, contra_of")
    .eq("tenant_id", tenantId).eq("is_active", true);
  if (!opts?.includeSystem) q = q.eq("is_system", false);
  const { data, error } = await q.order("code");
  if (error) { console.error("loadAccounts:", error); return []; }
  return (data ?? []) as Account[];
}

export async function addAccount(tenantId: string, name: string, gubun: Gubun): Promise<Account | null> {
  const { data, error } = await supabase.from("accounts")
    .insert({ tenant_id: tenantId, name: name.trim(), gubun })
    .select("id, code, name, gubun, is_system")
    .single();
  if (error) { console.error("addAccount:", error); return null; }
  return data as Account;
}

export async function deactivateAccount(id: string): Promise<void> {
  await supabase.from("accounts").update({ is_active: false, updated_at: new Date().toISOString() }).eq("id", id);
}

export async function updateAccount(id: string, patch: Partial<{ name: string; gubun: Gubun; depreciable: boolean; contra_of: string | null }>): Promise<{ error: string | null }> {
  const { error } = await supabase.from("accounts").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) { console.error("updateAccount:", error); return { error: error.message }; }
  return { error: null };
}

// 표준 계정과목(9분류) 시딩 — 세팅탭 "표준 계정과목 불러오기" 버튼. 이름 겹치면
// 건너뛰므로(마이그 230, ON CONFLICT DO NOTHING) 몇 번을 눌러도 안전.
export async function seedStandardAccounts(tenantId: string): Promise<{ added: number; error: string | null }> {
  const { data, error } = await supabase.rpc("seed_standard_accounts", { p_tenant_id: tenantId });
  if (error) { console.error("seedStandardAccounts:", error); return { added: 0, error: error.message }; }
  return { added: (data as number) ?? 0, error: null };
}

// ── 거래처 ──────────────────────────────
export async function loadCounterparties(tenantId: string): Promise<Counterparty[]> {
  const { rows, error } = await fetchAllRows<Counterparty>(() => supabase.from("counterparties")
    .select(CP_COLS)
    .eq("tenant_id", tenantId).eq("is_active", true).order("name").order("id"));
  if (error) { console.error("loadCounterparties:", error); return []; }
  return rows;
}

export async function addCounterparty(tenantId: string, name: string): Promise<Counterparty | null> {
  const { data, error } = await supabase.from("counterparties")
    .insert({ tenant_id: tenantId, name: name.trim() })
    .select(CP_COLS)
    .single();
  if (error) { console.error("addCounterparty:", error); return null; }
  return data as Counterparty;
}

export async function updateCounterparty(id: string, patch: Partial<Omit<Counterparty, "id">>): Promise<string | null> {
  const { error } = await supabase.from("counterparties").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) console.error("updateCounterparty:", error);
  return error?.message ?? null;
}

// 거래처에 붙은 도매 호수 — "디오트 1층 C 124호" + 매장 전화 (우리 거래처 → 호수·매장). 키 = retail_supplier_id
export interface CounterpartyPlace { label: string; phone: string | null }
export async function loadCounterpartyPlaces(retailSupplierIds: string[]): Promise<Map<string, CounterpartyPlace>> {
  const out = new Map<string, CounterpartyPlace>();
  const ids = Array.from(new Set(retailSupplierIds.filter(Boolean)));
  if (ids.length === 0) return out;
  const { data: rs } = await supabase.from("retail_suppliers").select("id, slot_id, selected_store_id").in("id", ids);
  const slotIds = (rs ?? []).map(r => r.slot_id).filter(Boolean) as string[];
  const storeIds = (rs ?? []).map(r => r.selected_store_id).filter(Boolean) as string[];
  const [slotsRes, storesRes] = await Promise.all([
    slotIds.length ? supabase.from("slots").select("id, building, floor, section, unit").in("id", slotIds) : null,
    storeIds.length ? supabase.from("slot_stores").select("id, phone, smartphone").in("id", storeIds) : null,
  ]);
  const slotById = new Map((slotsRes?.data ?? []).map(s => [s.id as string, s]));
  const storeById = new Map((storesRes?.data ?? []).map(s => [s.id as string, s]));
  for (const r of rs ?? []) {
    const slot = r.slot_id ? slotById.get(r.slot_id) : undefined;
    const store = r.selected_store_id ? storeById.get(r.selected_store_id) : undefined;
    out.set(r.id, {
      label: slot ? shortSlotLabel(slot) : "",
      phone: store?.smartphone || store?.phone || null,
    });
  }
  return out;
}

// 정산예정액 줄 (마이그 252·254) — 메모용 숫자, 잔액·전표에 안 들어감. 줄 여러 개(이름 고치기·추가·빼기)
export interface ForecastLine { id: string; title: string }
export async function loadForecastLines(tenantId: string): Promise<{ lines: ForecastLine[]; error: string | null }> {
  const { data, error } = await supabase.from("cash_forecast_lines")
    .select("id, title").eq("tenant_id", tenantId).eq("is_active", true).order("sort_order").order("created_at");
  return { lines: (data ?? []) as ForecastLine[], error: error?.message ?? null };
}
export async function addForecastLine(tenantId: string, title: string): Promise<{ line: ForecastLine | null; error: string | null }> {
  const { data, error } = await supabase.from("cash_forecast_lines")
    .insert({ tenant_id: tenantId, title }).select("id, title").single();   // 순서는 DB 가 (마이그 256)
  return { line: (data ?? null) as ForecastLine | null, error: error?.message ?? null };
}
export async function updateForecastLine(id: string, patch: { title?: string; is_active?: boolean }): Promise<string | null> {
  const { error } = await supabase.from("cash_forecast_lines").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
  return error?.message ?? null;
}
// 키 = "줄id:일"
export async function loadCashForecasts(tenantId: string, fromIso: string, toIso: string): Promise<{ map: Map<string, number>; error: string | null }> {
  const { rows, error } = await fetchAllRows<{ line_id: string; txn_date: string; amount: number }>(() => supabase.from("cash_forecasts")
    .select("line_id, txn_date, amount").eq("tenant_id", tenantId).gte("txn_date", fromIso).lte("txn_date", toIso)
    .order("line_id").order("txn_date"));
  const map = new Map<string, number>();
  for (const r of rows) map.set(`${r.line_id}:${Number(r.txn_date.slice(-2))}`, Number(r.amount));
  return { map, error };
}

export async function setCashForecast(tenantId: string, lineId: string, txnDate: string, amount: number): Promise<string | null> {
  const { error } = amount === 0
    ? await supabase.from("cash_forecasts").delete().eq("line_id", lineId).eq("txn_date", txnDate)
    : await supabase.from("cash_forecasts").upsert(
        { tenant_id: tenantId, line_id: lineId, txn_date: txnDate, amount, updated_at: new Date().toISOString() },
        { onConflict: "line_id,txn_date" });
  return error?.message ?? null;
}

// ── 상품매입 칸 = 결제일(pay_on)인 입고 건 합계 (마이그 278). 칸 숫자는 DB 만 씀 ──
// 입고 건 = 주문 줄 × 입고일 (같은 건은 늘 같은 결제일). 수량은 입고 − 입고 취소.
export interface PurchaseReceiptRow {
  item_id: string;
  received_on: string;
  pay_on: string;
  quantity: number;
  unit_price: number;
  product_name: string | null;
  variant_label: string | null;
  ordered_on: string;   // 주문 줄 만든 시각 (created_at) — 표시용
}

export async function loadPurchaseReceipts(cpId: string, payOn: string): Promise<{ rows: PurchaseReceiptRow[]; error: string | null }> {
  type Raw = { item_id: string; received_on: string; pay_on: string; quantity: number; unit_price: number;
    item: { counterparty_id: string | null; product_name: string | null; variant_label: string | null; created_at: string;
      payment_method: string | null; is_sample_request: boolean | null } | null };
  const { data, error } = await supabase.from("po_receipts")
    .select("item_id, received_on, pay_on, quantity, unit_price, item:purchase_order_items!inner(counterparty_id, product_name, variant_label, created_at, payment_method, is_sample_request)")
    .eq("pay_on", payOn).eq("item.counterparty_id", cpId)
    .is("prepayment_id", null)   // 미송 선결제로 이미 낸 입고는 결제 대상 아님 (마이그 280)
    .order("received_on").order("created_at");
  if (error) return { rows: [], error: error.message };
  const byKey = new Map<string, PurchaseReceiptRow>();
  for (const r of (data ?? []) as unknown as Raw[]) {
    if (!r.item || r.item.payment_method === "cash" || r.item.is_sample_request) continue;   // 대납·샘플은 결제 대상 아님
    const key = `${r.item_id}|${r.received_on}`;
    const cur = byKey.get(key);
    if (cur) { cur.quantity += r.quantity; if (r.quantity > 0) cur.unit_price = Number(r.unit_price); continue; }
    byKey.set(key, {
      item_id: r.item_id, received_on: r.received_on, pay_on: r.pay_on, quantity: r.quantity, unit_price: Number(r.unit_price),
      product_name: r.item.product_name, variant_label: r.item.variant_label, ordered_on: r.item.created_at,
    });
  }
  return { rows: Array.from(byKey.values()).filter(r => r.quantity !== 0), error: null };
}

// DB 가 계산한 칸 금액 (영수증 나눔 규칙 포함) — 칸 숫자와 다르면 옛(278 전) 기록
export async function purchaseCellAmount(cpId: string, payOn: string): Promise<number | null> {
  const { data, error } = await supabase.rpc("po_purchase_cell_amount", { p_cp: cpId, p_pay_on: payOn });
  return error ? null : Number(data ?? 0);
}

// 미루기·되돌리기 — 고른 입고 건(주문 줄 × 입고일)의 결제일을 p_to 로
export async function postponePurchase(cpId: string, fromIso: string, rows: { item_id: string; received_on: string }[], toIso: string): Promise<string | null> {
  const { error } = await supabase.rpc("po_purchase_postpone", {
    p_cp: cpId, p_from: fromIso, p_item_ids: rows.map(r => r.item_id), p_received_ons: rows.map(r => r.received_on), p_to: toIso,
  });
  return error?.message ?? null;
}

// 날짜 하나 통째로 미루기 — 그날 상품매입(입고 건·미송 선결제·에누리/추가) 거래처 전부 (마이그 285).
// 확정된 날이 걸린 거래처는 건너뜀
export async function postponePurchaseDay(fromIso: string, toIso: string): Promise<{ moved: string[]; skipped: string[]; error: string | null }> {
  const { data, error } = await supabase.rpc("po_purchase_postpone_day", { p_from: fromIso, p_to: toIso });
  if (error) return { moved: [], skipped: [], error: error.message };
  const d = (data ?? {}) as { moved?: string[]; skipped?: string[] };
  return { moved: d.moved ?? [], skipped: d.skipped ?? [], error: null };
}

// ── 입출금 통로 (마이그 286) — 다른 탭 기록이 입출금 자동 칸으로 ──
export type AutoKind = "outsourcing";
export interface PostingRow {
  id: string; source_id: string; amount: number; memo: string | null;
  source_date: string | null;   // 외주 = 촬영일 (발생)
  person: string | null; gross: number | null; tax: number | null;
}
export async function loadCellPostings(kind: AutoKind, cpId: string, payOn: string): Promise<{ rows: PostingRow[]; error: string | null }> {
  const { data, error } = await supabase.rpc("cash_postings_cell", { p_kind: kind, p_cp: cpId, p_pay_on: payOn });
  const rows = ((data ?? []) as PostingRow[]).map(r => ({
    ...r, amount: Number(r.amount), gross: r.gross == null ? null : Number(r.gross), tax: r.tax == null ? null : Number(r.tax),
  }));
  return { rows, error: error?.message ?? null };
}
// 송금일 옮기기 — 원천(외주 지급)의 송금일을 바꿈. 발생일(촬영일)은 그대로
export async function movePosting(kind: AutoKind, sourceId: string, toIso: string): Promise<string | null> {
  const { error } = await supabase.rpc("cash_posting_move", { p_kind: kind, p_source: sourceId, p_to: toIso });
  return error?.message ?? null;
}
// 칸을 통로 합계로 다시 맞춤 (확정 풀고)
export async function resyncPostingCell(kind: AutoKind, cpId: string, payOn: string): Promise<string | null> {
  const { error } = await supabase.rpc("cash_posting_resync_cell", { p_kind: kind, p_cp: cpId, p_pay_on: payOn });
  return error?.message ?? null;
}

// 입고 건 단가 (결제 전만, 부가세 전 단가)
export async function setReceiptPrice(itemId: string, receivedOn: string, price: number): Promise<string | null> {
  const { error } = await supabase.rpc("po_receipt_set_price", { p_item_id: itemId, p_received_on: receivedOn, p_price: price });
  return error?.message ?? null;
}

// ── 미송 선결제 (마이그 280) — 결제일 칸에 입고 건과 같이 들어감 ──
export interface PrepayRow {
  id: string;
  item_id: string;
  quantity: number;           // 선결제 수량 − 결제 전 취소분 (= 칸에 들어간 수량)
  unit_price: number;
  pay_on: string;
  product_name: string | null;
  variant_label: string | null;
}

export async function loadCellPrepayments(cpId: string, payOn: string): Promise<{ rows: PrepayRow[]; error: string | null }> {
  type Raw = { id: string; item_id: string; quantity: number; cancelled_quantity: number; unit_price: number; pay_on: string;
    item: { counterparty_id: string | null; product_name: string | null; variant_label: string | null; payment_method: string | null; is_sample_request: boolean | null } | null };
  const { data, error } = await supabase.from("po_prepayments")
    .select("id, item_id, quantity, cancelled_quantity, unit_price, pay_on, item:purchase_order_items!inner(counterparty_id, product_name, variant_label, payment_method, is_sample_request)")
    .eq("pay_on", payOn).eq("item.counterparty_id", cpId).order("created_at");
  if (error) return { rows: [], error: error.message };
  const rows = ((data ?? []) as unknown as Raw[])
    .filter(r => r.item && r.item.payment_method !== "cash" && !r.item.is_sample_request && r.quantity - r.cancelled_quantity > 0)
    .map(r => ({ id: r.id, item_id: r.item_id, quantity: r.quantity - r.cancelled_quantity, unit_price: Number(r.unit_price), pay_on: r.pay_on,
      product_name: r.item!.product_name, variant_label: r.item!.variant_label }));
  return { rows, error: null };
}

export async function setPrepayPayOn(prepaymentId: string, toIso: string): Promise<string | null> {
  const { error } = await supabase.rpc("po_prepay_set_pay_on", { p_prepayment_id: prepaymentId, p_to: toIso });
  return error?.message ?? null;
}

// ── 에누리(−)·추가(+) (마이그 284) — 부가세 포함, 실제 덜/더 보내는 돈. 칸 = 입고 건·선결제 금액 + 이 합계 ──
export interface PurchaseAdjustRow { id: string; amount: number; memo: string }

export async function loadCellAdjustments(cpId: string, payOn: string): Promise<{ rows: PurchaseAdjustRow[]; goods: number | null; error: string | null }> {
  const [list, goods] = await Promise.all([
    supabase.from("po_purchase_adjustments").select("id, amount, memo")
      .eq("counterparty_id", cpId).eq("pay_on", payOn).is("cancelled_at", null).order("created_at"),
    supabase.rpc("po_purchase_goods_amount", { p_cp: cpId, p_pay_on: payOn }),
  ]);
  return {
    rows: (list.data ?? []).map(r => ({ id: r.id, amount: Number(r.amount), memo: r.memo })),
    goods: goods.error ? null : Number(goods.data ?? 0),
    error: list.error?.message ?? goods.error?.message ?? null,
  };
}

export async function addPurchaseAdjustment(cpId: string, payOn: string, amount: number, memo: string): Promise<string | null> {
  const { error } = await supabase.rpc("po_purchase_adjust", { p_cp: cpId, p_pay_on: payOn, p_amount: amount, p_memo: memo });
  return error?.message ?? null;
}

export async function cancelPurchaseAdjustment(id: string): Promise<string | null> {
  const { error } = await supabase.rpc("po_purchase_adjust_cancel", { p_id: id });
  return error?.message ?? null;
}

// 소프트 삭제 — 목록/자동완성에서만 빠짐. 이미 연결된 행의 숫자는 그대로 남음(통장 대조로 나중에 다시 맞춤).
export async function deactivateCounterparty(id: string): Promise<string | null> {
  const { error } = await supabase.from("counterparties").update({ is_active: false, updated_at: new Date().toISOString() }).eq("id", id);
  return error?.message ?? null;
}

// ── 회계 설정 (마이그 256) — 입고 자동 기입 시작일 (1/1 베타 종료 때 바꿈) ──
export async function loadPurchaseSyncFrom(tenantId: string): Promise<{ date: string; error: string | null }> {
  const { data, error } = await supabase.from("accounting_settings").select("purchase_sync_from").eq("tenant_id", tenantId).maybeSingle();
  return { date: data?.purchase_sync_from ?? "2027-01-01", error: error?.message ?? null };
}
export async function setPurchaseSyncFrom(tenantId: string, date: string): Promise<string | null> {
  const { error } = await supabase.from("accounting_settings")
    .upsert({ tenant_id: tenantId, purchase_sync_from: date, updated_at: new Date().toISOString() }, { onConflict: "tenant_id" });
  return error?.message ?? null;
}

// ── 잔액·일별 합계 = DB 계산 (마이그 256, 행 수 한도와 무관) ──
export interface DaySum { in: number; out: number }
export async function loadCashSummary(bankId: string, fromIso: string, toIso: string): Promise<{ byDay: Map<number, DaySum>; opening: number | null; error: string | null }> {
  const [sum, open] = await Promise.all([
    supabase.rpc("cash_month_summary", { p_bank: bankId, p_from: fromIso, p_to: toIso }),
    supabase.rpc("cash_opening_balance", { p_bank: bankId, p_from: fromIso }),
  ]);
  const byDay = new Map<number, DaySum>();
  for (const r of (sum.data ?? []) as { txn_date: string; in_amount: number; out_amount: number }[]) {
    byDay.set(Number(r.txn_date.slice(-2)), { in: Number(r.in_amount), out: Number(r.out_amount) });
  }
  const error = sum.error?.message ?? open.error?.message ?? null;
  return { byDay, opening: open.data == null ? null : Number(open.data), error };
}

// 대량이체 엑셀 줄 = DB 에 저장된 그날 상품매입 칸 (화면 값 아님)
export interface TransferSourceRow { counterparty: string | null; bank_name: string | null; account_number: string | null; account_holder: string | null; amount: number }
export async function loadTransferRows(bankId: string, date: string): Promise<{ rows: TransferSourceRow[]; error: string | null }> {
  const { data, error } = await supabase.rpc("purchase_transfer_rows", { p_bank: bankId, p_date: date });
  return { rows: ((data ?? []) as TransferSourceRow[]).map(r => ({ ...r, amount: Number(r.amount) })), error: error?.message ?? null };
}

// ── 부가세자료 (마이그 258) ──────────────────────────────
// 거래처별 그 달 상품매입 합계 — 확정된 날만 total 에, 확정 안 된 금액은 unconfirmed_* 로 (경고용). 계산은 DB.
export interface VatStatementRow {
  counterparty_id: string | null; counterparty: string;
  total: number; supply: number; vat: number;
  unconfirmed_total: number; unconfirmed_days: number;
}
export async function loadVatPurchaseStatement(from: string, to: string): Promise<{ rows: VatStatementRow[]; error: string | null }> {
  const { data, error } = await supabase.rpc("vat_purchase_statement", { p_from: from, p_to: to });
  const rows = ((data ?? []) as VatStatementRow[]).map(r => ({
    ...r, total: Number(r.total), supply: Number(r.supply), vat: Number(r.vat),
    unconfirmed_total: Number(r.unconfirmed_total), unconfirmed_days: Number(r.unconfirmed_days),
  }));
  return { rows, error: error?.message ?? null };
}

// 그림에 들어가는 사업자 정보 — 매장(tenants) 한 곳에서 읽고 씀
export interface BizInfo {
  store_name: string | null; company_name: string | null; owner_name: string | null;
  business_number: string | null; address: string | null; biz_address: string | null;
  business_type: string | null; business_category: string | null; tax_invoice_email: string | null;
}
const BIZ_COLS = "store_name, company_name, owner_name, business_number, address, biz_address, business_type, business_category, tax_invoice_email";
export async function loadBizInfo(tenantId: string): Promise<{ info: BizInfo | null; error: string | null }> {
  const { data, error } = await supabase.from("tenants").select(BIZ_COLS).eq("id", tenantId).maybeSingle();
  return { info: (data as BizInfo | null) ?? null, error: error?.message ?? null };
}
// ── 매트릭스 행 (cash_line_items) ──────────────────────────────
const LINE_ITEM_COLS = "id, direction, account_id, counterparty_id, management_tag, memo, vat_type, sort_order, kind, bank_account_id, group_id";

// ── 통장 (마이그 253) — 회계 입출금은 통장별. 줄·기준잔액·확정이 통장마다 따로 ──
export interface BankAccount {
  id: string;
  name: string;
  bank_name: string | null;
  account_number: string | null;
  is_default: boolean;
}
export async function loadBankAccounts(tenantId: string): Promise<{ banks: BankAccount[]; error: string | null }> {
  const { data, error } = await supabase.from("bank_accounts")
    .select("id, name, bank_name, account_number, is_default")
    .eq("tenant_id", tenantId).eq("is_active", true)
    .order("is_default", { ascending: false }).order("sort_order");
  return { banks: (data ?? []) as BankAccount[], error: error?.message ?? null };
}
export async function createBankAccount(name: string, bankName: string, accountNumber: string): Promise<string | null> {
  const { error } = await supabase.rpc("bank_account_create", { p_name: name, p_bank: bankName, p_number: accountNumber });
  return error?.message ?? null;
}
// 날짜 [확정] — 확정한 날은 그 통장 칸 전부 잠김 (DB 트리거가 막음). 키 = 일(1~31)
export async function loadDayCloses(bankId: string, fromIso: string, toIso: string): Promise<{ days: Set<number>; error: string | null }> {
  const { data, error } = await supabase.from("cash_day_closes")
    .select("txn_date").eq("bank_account_id", bankId).gte("txn_date", fromIso).lte("txn_date", toIso);
  return { days: new Set((data ?? []).map(r => Number(String(r.txn_date).slice(-2)))), error: error?.message ?? null };
}
export async function setDayClosed(tenantId: string, bankId: string, txnDate: string, closed: boolean): Promise<string | null> {
  const { error } = closed
    // 이미 확정된 날을 또 눌러도(두 번 클릭 등) 오류 없이 그대로
    ? await supabase.from("cash_day_closes").upsert({ tenant_id: tenantId, bank_account_id: bankId, txn_date: txnDate }, { onConflict: "bank_account_id,txn_date", ignoreDuplicates: true })
    : await supabase.from("cash_day_closes").delete().eq("bank_account_id", bankId).eq("txn_date", txnDate);
  return error?.message ?? null;
}

// ── 줄 묶음 (마이그 255) — 입금: 매출/정산금·기타입금, 출금: 상품매입·판관비. 나중에 사장이 만들고 옮기게 할 자리 ──
export type CashGroupKey = "sales" | "other_in" | "purchase" | "labor" | "expense";
export interface CashGroup { id: string; direction: "in" | "out"; name: string; system_key: CashGroupKey | null; sort_order: number }
export async function loadCashGroups(tenantId: string): Promise<{ groups: CashGroup[]; error: string | null }> {
  const { data, error } = await supabase.from("cash_line_groups")
    .select("id, direction, name, system_key, sort_order").eq("tenant_id", tenantId).eq("is_active", true)
    .order("direction").order("sort_order");
  return { groups: (data ?? []) as CashGroup[], error: error?.message ?? null };
}

// 그 통장의 줄 — 쓰는 줄 전부 + 지운 줄 중 이 달에 숫자가 있는 줄(extraIds, is_active=false 로 표시).
// 지운 줄 숫자도 통장에서 실제로 움직인 돈이라 잔액(DB 계산)에 들어가므로, 화면에서도 보여서 합계가 맞게.
export async function loadCashLineItems(tenantId: string, bankId: string, extraIds: string[] = []): Promise<{ items: CashLineItem[]; error: string | null }> {
  const select = `${LINE_ITEM_COLS}, is_active, account:accounts(code, name, gubun), counterparty:counterparties(${CP_COLS})`;
  const active = await fetchAllRows<Record<string, unknown>>(() => supabase.from("cash_line_items")
    .select(select)
    .eq("tenant_id", tenantId).eq("bank_account_id", bankId).eq("is_active", true)
    .order("sort_order").order("created_at").order("id"));
  let rows = active.rows;
  let error = active.error;
  const have = new Set(rows.map(r => r.id as string));
  const missing = Array.from(new Set(extraIds)).filter(id => !have.has(id));
  if (missing.length > 0) {
    const res = await supabase.from("cash_line_items").select(select).in("id", missing);
    if (res.error) error = error ?? res.error.message;
    rows = [...rows, ...((res.data ?? []) as Record<string, unknown>[])];
  }
  const items = rows.map(r => ({
    ...r,
    account: Array.isArray(r.account) ? r.account[0] ?? null : r.account,
    counterparty: Array.isArray(r.counterparty) ? r.counterparty[0] ?? null : r.counterparty,
  })) as unknown as CashLineItem[];
  if (error) console.error("loadCashLineItems:", error);
  return { items, error };
}

export interface AddLineItemInput {
  direction: "in" | "out";
  account_id: string | null;
  counterparty_id: string | null;
  management_tag: string | null;
  memo: string;
  vat_type: VatType | null;
}

// 순서(sort_order)는 DB 가 매김 (마이그 256)
// 빈 행 여러 개를 한 번에 생성 — 전부 비워둔 채로, 그 자리에서 바로 채워 넣는 방식.
// Enter로 한 줄씩 만드는 것보다 편함(한글 IME Enter 이슈도 회피).
// extra = 상품매입 줄처럼 처음부터 정해진 값 (kind·계정·부가세·적요)
export async function addBlankLineItems(
  tenantId: string, direction: "in" | "out", count: number,
  extra?: { kind?: "purchase"; account_id?: string | null; vat_type?: VatType | null; memo?: string | null; bank_account_id?: string; group_id?: string },
): Promise<{ items: CashLineItem[]; error: string | null }> {
  // 순서(sort_order)는 DB 가 매김 (마이그 256) — 브라우저가 max+1 을 계산하면 동시에 누를 때 겹침
  const rows = Array.from({ length: count }, () => ({ tenant_id: tenantId, direction, ...(extra ?? {}) }));
  const { data, error } = await supabase.from("cash_line_items").insert(rows).select(LINE_ITEM_COLS);
  if (error) { console.error("addBlankLineItems:", error); return { items: [], error: error.message }; }
  return { items: (data ?? []) as CashLineItem[], error: null };
}

// 줄 수정 — 실패하면 오류 문구를 돌려줌 (화면이 되돌리고 알려야 함)
export async function updateCashLineItem(id: string, patch: Partial<AddLineItemInput>): Promise<string | null> {
  const { error } = await supabase.from("cash_line_items").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) console.error("updateCashLineItem:", error);
  return error?.message ?? null;
}

// 줄 순서 바꾸기·다른 묶음으로 옮기기 (끌어다 놓기) — 바뀐 줄만 저장. 하나라도 실패하면 오류 문구
export async function moveCashLines(changes: { id: string; sort_order: number; group_id?: string }[]): Promise<string | null> {
  const now = new Date().toISOString();
  const results = await Promise.all(changes.map(c => supabase.from("cash_line_items")
    .update({ sort_order: c.sort_order, ...(c.group_id ? { group_id: c.group_id } : {}), updated_at: now }).eq("id", c.id)));
  return results.find(r => r.error)?.error?.message ?? null;
}

// 소프트 삭제 — 목록에서만 빠짐. 행은 월과 무관하게 영속(이월)이라 완전 삭제하면
// 이 항목에 걸린 과거 달 cash_entries/전표까지 FK CASCADE 로 같이 사라짐.
export async function deactivateCashLineItem(id: string): Promise<string | null> {
  const { error } = await supabase.from("cash_line_items").update({ is_active: false, updated_at: new Date().toISOString() }).eq("id", id);
  return error?.message ?? null;
}

// ── 매트릭스 셀 (cash_entries, 통장 숫자 그대로) ──────────────────────
// 그 통장·그 달 칸 전부 (1000개 넘어도 끝까지). 키 = "줄id:일"
export async function loadCashEntries(bankId: string, fromIso: string, toIso: string): Promise<{ map: Map<string, number>; error: string | null }> {
  const { rows, error } = await fetchAllRows<{ line_item_id: string; txn_date: string; amount: number }>(() => supabase.from("cash_entries")
    .select("line_item_id, txn_date, amount, line_item:cash_line_items!inner(bank_account_id)")
    .eq("line_item.bank_account_id", bankId).gte("txn_date", fromIso).lte("txn_date", toIso)
    .order("txn_date").order("id"));
  if (error) console.error("loadCashEntries:", error);
  const map = new Map<string, number>();
  for (const r of rows) map.set(`${r.line_item_id}:${Number(r.txn_date.slice(-2))}`, Number(r.amount));
  return { map, error };
}

// 있으면 갱신, 없으면 생성, 0이면 삭제. 음수는 허용(반제/환입 전표 — DB 트리거가 방향을 뒤집어 처리).
// 실패하면 오류 문구(확정된 날 등)를 돌려줌, 성공이면 null.
export async function setCashEntry(tenantId: string, lineItemId: string, txnDate: string, amount: number): Promise<string | null> {
  const { data: existing, error: findErr } = await supabase.from("cash_entries").select("id")
    .eq("line_item_id", lineItemId).eq("txn_date", txnDate).maybeSingle();
  if (findErr) return findErr.message;

  if (amount === 0) {
    if (!existing) return null;
    const { error } = await supabase.from("cash_entries").delete().eq("id", existing.id);
    return error?.message ?? null;
  }
  if (existing) {
    const { error } = await supabase.from("cash_entries")
      .update({ amount, updated_at: new Date().toISOString() }).eq("id", existing.id);
    return error?.message ?? null;
  }
  const { error } = await supabase.from("cash_entries")
    .insert({ tenant_id: tenantId, line_item_id: lineItemId, txn_date: txnDate, amount });
  return error?.message ?? null;
}

// ── 통장 기준잔액 (cash_balance_anchors, 마이그 226) ──────────────────
// 특정 날짜의 실제 통장 잔액 하나만 저장 — 이후 모든 날의 기초/기말잔액은
// 이 기준점 + cash_entries 순증감 누적으로 매번 다시 계산(고정 저장 X).
export interface CashBalanceAnchor { as_of_date: string; amount: number }

export async function setCashBalanceAnchor(tenantId: string, bankId: string, asOfDate: string, amount: number): Promise<string | null> {
  const { error } = await supabase.from("cash_balance_anchors")
    .upsert({ tenant_id: tenantId, bank_account_id: bankId, as_of_date: asOfDate, amount, updated_at: new Date().toISOString() }, { onConflict: "bank_account_id" });
  return error?.message ?? null;
}

// (옛 loadNetCashDelta — 브라우저에서 행을 받아 더하던 방식, 1000행 한도로 잘림 → DB 함수 cash_net/cash_opening_balance 로 대체, 256)

// ── 전표 (journal_entries/lines, 마이그 225/229) ──────────────────────
// 입출금 매트릭스에서 자동생성된 것(source_cash_entry_id 있음, 읽기 위주) +
// 현금 흐름 없는 계상을 위해 수동으로 만든 것(source_cash_entry_id 없음)이
// 한 화면(같은 목록)에 같이 보임.
export interface JournalLine {
  id: string;
  account_id: string;
  counterparty_id: string | null;
  debit_amount: number;
  credit_amount: number;
  sort_order: number;
  account: Pick<Account, "code" | "name" | "gubun"> | null;
  counterparty: Pick<Counterparty, "id" | "name"> | null;
}

export interface JournalEntry {
  id: string;
  entry_no: number;
  entry_date: string;
  memo: string | null;
  is_finalized: boolean;
  source_cash_entry_id: string | null;
  source_asset_id?: string | null;   // 감가상각 전표 (마이그 259) — 자산 쪽에서 관리
  source_insurance_bill_id?: string | null;   // 4대보험 고지 전표 (마이그 263) — 4대보험 탭에서 관리
  source_outsourcing_id?: string | null;      // 외주용역비 전표 (마이그 263) — 외주용역비 탭에서 관리
  source_payroll_run_id?: string | null;      // 급여 전표 (마이그 266) — 급여 탭 확정
  source_retirement_line_id?: string | null;  // 퇴직급여 전표 (마이그 266) — 자동
  lines: JournalLine[];
}

export async function loadJournalEntries(tenantId: string, fromIso: string, toIso: string): Promise<JournalEntry[]> {
  const { data, error } = await supabase.from("journal_entries")
    .select(`id, entry_no, entry_date, memo, is_finalized, source_cash_entry_id, source_asset_id, source_insurance_bill_id, source_outsourcing_id, source_payroll_run_id, source_retirement_line_id,
      lines:journal_lines(id, account_id, counterparty_id, debit_amount, credit_amount, sort_order,
        account:accounts(code, name, gubun), counterparty:counterparties(id, name))`)
    .eq("tenant_id", tenantId).gte("entry_date", fromIso).lte("entry_date", toIso)
    .order("entry_date").order("entry_no");
  if (error) { console.error("loadJournalEntries:", error); return []; }
  return (data ?? []).map(r => ({
    ...r,
    lines: (r.lines ?? [])
      .map((l) => ({
        ...l,
        account: Array.isArray(l.account) ? l.account[0] ?? null : l.account,
        counterparty: Array.isArray(l.counterparty) ? l.counterparty[0] ?? null : l.counterparty,
      }))
      .sort((a, b) => a.sort_order - b.sort_order),
  })) as JournalEntry[];
}

export interface ManualJournalLineInput {
  account_id: string;
  counterparty_id: string | null;
  debit_amount: number;
  credit_amount: number;
}

// 서버(RPC)가 차변/대변 합계 일치를 검증 — 브라우저 직통이라 클라 검증만으론
// 정합성이 보장 안 됨. 잔액 안 맞으면 RPC가 에러를 던짐.
export async function createManualJournalEntry(
  tenantId: string, entryDate: string, memo: string, lines: ManualJournalLineInput[],
): Promise<{ id: string | null; error: string | null }> {
  const { data, error } = await supabase.rpc("create_manual_journal_entry", {
    p_tenant_id: tenantId, p_entry_date: entryDate, p_memo: memo, p_lines: lines,
  });
  if (error) { console.error("createManualJournalEntry:", error); return { id: null, error: error.message }; }
  return { id: data as string, error: null };
}

// 자동생성 전표(source_cash_entry_id 있음)는 이 경로로 못 지움 — 그건 입출금 셀 쪽에서 관리.
export async function deleteManualJournalEntry(id: string): Promise<{ error: string | null }> {
  const { error } = await supabase.from("journal_entries").delete().eq("id", id).is("source_cash_entry_id", null).is("source_asset_id", null)
    .is("source_insurance_bill_id", null).is("source_outsourcing_id", null)
    .is("source_payroll_run_id", null).is("source_retirement_line_id", null);
  if (error) { console.error("deleteManualJournalEntry:", error); return { error: error.message }; }
  return { error: null };
}

// ── 감가상각 (마이그 259) ──────────────────────────────
// 세법(법인세법 시행규칙 별표5) 기준내용연수 — 화면 위 기준표와 종류 고르기에 같이 씀
// 정액(straight) · 정률(declining, 세법 미신고 시 비품 기본 — 마이그 260) · 즉시상각(immediate)
export type DepMethod = "straight" | "declining" | "immediate";
export type AssetType = "equipment" | "building_masonry" | "building_rc" | "other";
export const ASSET_TYPES: { key: AssetType; label: string; example: string; years: number; range: string; basis: string }[] = [
  { key: "equipment", label: "비품·공구·기구·차량", example: "휴대폰, 카메라, 조명, 컴퓨터, 가구, 차", years: 5, range: "4~6년", basis: "별표5 구분1" },
  { key: "building_masonry", label: "건물 (연와·블록·콘크리트조 등)", example: "일반 건물", years: 20, range: "15~25년", basis: "별표5 구분3" },
  { key: "building_rc", label: "건물 (철근콘크리트·철골)", example: "빌딩", years: 40, range: "30~50년", basis: "별표5 구분4" },
  { key: "other", label: "기타", example: "직접 연수 입력", years: 5, range: "-", basis: "-" },
];

export interface FixedAsset {
  id: string; name: string; asset_type: AssetType; account_name: string | null;
  acquired_date: string; cost: number; useful_life_years: number; method: DepMethod;
  opening_accumulated: number; opening_through: string | null; source_journal_line_id: string | null; memo: string | null;
  end_month: string | null; accumulated: number; book_value: number; year_amount: number; last_amount: number;
  start_month: string | null; model_number: string | null; serial_number: string | null;
  account_id: string | null;   // 마이그 262
}
export interface AssetCandidate {
  journal_line_id: string; entry_no: number; entry_date: string; account_id: string; account_name: string;
  amount: number; counterparty: string | null; memo: string | null;
}
export interface FixedAssetInput {
  name: string; model_number: string | null; serial_number: string | null;   // 마이그 261
  asset_type: AssetType; account_id: string | null; source_journal_line_id: string | null;
  acquired_date: string; start_month: string | null; cost: number; useful_life_years: number; method: DepMethod;
  opening_accumulated: number; opening_through: string | null; memo: string | null;
}

// 지난 말일까지 빠진 감가상각 전표 채우기 (DB)
export async function runDepreciation(): Promise<string | null> {
  const { error } = await supabase.rpc("depreciation_run");
  return error?.message ?? null;
}
export async function loadFixedAssets(asOf: string): Promise<{ assets: FixedAsset[]; error: string | null }> {
  const { data, error } = await supabase.rpc("depreciation_asset_list", { p_as_of: asOf });
  const num = ["cost", "opening_accumulated", "accumulated", "book_value", "year_amount", "last_amount"] as const;
  const assets = ((data ?? []) as FixedAsset[]).map(a => {
    const o = { ...a };
    for (const k of num) o[k] = Number(a[k] ?? 0);
    return o;
  });
  return { assets, error: error?.message ?? null };
}
export async function loadAssetCandidates(): Promise<{ rows: AssetCandidate[]; error: string | null }> {
  const { data, error } = await supabase.rpc("depreciation_candidates");
  return { rows: ((data ?? []) as AssetCandidate[]).map(r => ({ ...r, amount: Number(r.amount) })), error: error?.message ?? null };
}
export async function createFixedAsset(tenantId: string, input: FixedAssetInput): Promise<string | null> {
  const { error } = await supabase.from("fixed_assets").insert({ tenant_id: tenantId, ...input });
  return error?.message ?? null;
}
export async function updateFixedAsset(id: string, patch: Partial<FixedAssetInput>): Promise<string | null> {
  const { error } = await supabase.from("fixed_assets").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
  return error?.message ?? null;
}
// 자산 지우기 — 그 자산 감가상각 전표도 같이 지워짐 (DB cascade)
export async function deleteFixedAsset(id: string): Promise<string | null> {
  const { error } = await supabase.from("fixed_assets").delete().eq("id", id);
  return error?.message ?? null;
}
