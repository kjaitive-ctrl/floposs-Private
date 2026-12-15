// 주문서(하루 한 장) · 거래처별 "보냄" 기록 — browser-direct. 마이그 287.
//   줄은 sheet_date 로 주문서에 붙음. sheet_date 가 비면 "다음 주문서 대기" ([새 주문서] 때 들어감).
//   "확정" 단계는 없음 (12-15 사장 결정) — 거래처별 보냄 시각과 "보낸 뒤 바뀜"이 그 역할.
import { supabase } from "@/lib/supabase";
import { fetchAllRows } from "@/lib/fetchAll";
import { type OrderItem, remainingOf } from "@/lib/purchaseOrder";

export interface OrderSheetRow {
  order_date: string;
  sends_tracked: boolean;   // false = 보냄 기록이 생기기 전 주문서
  created_at: string;
}
export interface SentLine {
  id: string;
  product_id: string | null;
  variant_id: string | null;
  label: string | null;
  quantity: number;
}
export interface SheetSend {
  id: string;
  order_date: string;
  counterparty_id: string | null;
  lines: SentLine[];
  sent_at: string;
}

// DB 오류 문구에 남은 옛 화면 이름 정리 (280·282 문구)
export function cleanError(message: string): string {
  return message.replace("입고·출고 화면에서 ", "");
}

export async function loadSheets(tenantId: string): Promise<{ sheets: OrderSheetRow[]; sends: SheetSend[]; error: string | null }> {
  const [s, d] = await Promise.all([
    fetchAllRows<OrderSheetRow>(() => supabase.from("po_order_sheets")
      .select("order_date, sends_tracked, created_at").eq("tenant_id", tenantId).order("order_date")),
    fetchAllRows<SheetSend>(() => supabase.from("po_sheet_sends")
      .select("id, order_date, counterparty_id, lines, sent_at").eq("tenant_id", tenantId).order("sent_at").order("id")),
  ]);
  return { sheets: s.rows, sends: d.rows, error: s.error ?? d.error };
}

// [새 주문서] 오늘 날짜로 — 대기(재주문)·보류 줄이 넘어옴
export async function createSheet(): Promise<{ date: string; waiting: number; held: number; error: string | null }> {
  const { data, error } = await supabase.rpc("po_sheet_create");
  if (error) return { date: "", waiting: 0, held: 0, error: error.message };
  const r = data as { order_date: string; waiting: number; held: number };
  return { date: r.order_date, waiting: r.waiting, held: r.held, error: null };
}

export async function deleteSheet(date: string): Promise<string | null> {
  const { error } = await supabase.rpc("po_sheet_delete", { p_date: date });
  return error?.message ?? null;
}

// 대기 줄을 가장 최근 주문서에 바로
export async function takeWaiting(itemIds: string[]): Promise<string | null> {
  const { error } = await supabase.rpc("po_sheet_take", { p_item_ids: itemIds });
  return error?.message ?? null;
}

// ── 보냄 ──
export function toSentLines(rows: OrderItem[]): SentLine[] {
  return rows.map(i => ({
    id: i.id, product_id: i.product_id, variant_id: i.variant_id ?? null, label: i.variant_label || null, quantity: i.quantity,
  }));
}

export async function markSent(tenantId: string, date: string, counterpartyId: string | null, lines: SentLine[]):
  Promise<{ send: SheetSend | null; error: string | null }> {
  const { data, error } = await supabase.from("po_sheet_sends")
    .insert({ tenant_id: tenantId, order_date: date, counterparty_id: counterpartyId, lines })
    .select("id, order_date, counterparty_id, lines, sent_at").single();
  return { send: (data as SheetSend | null) ?? null, error: error?.message ?? null };
}

export async function clearSent(ids: string[]): Promise<string | null> {
  const { error } = await supabase.from("po_sheet_sends").delete().in("id", ids);
  return error?.message ?? null;
}

// 마지막으로 보낸 뒤 바뀐 줄 수 — 추가·삭제·수량·옵션·상품·보류. (입고·재주문·품절 같은 보낸 다음 처리는 안 셈)
export function changedSinceSent(send: SheetSend, rows: OrderItem[], orderable: (i: OrderItem) => boolean): number {
  const now = new Map(rows.map(i => [i.id, i]));
  const sent = new Set(send.lines.map(l => l.id));
  let n = 0;
  for (const l of send.lines) {
    const cur = now.get(l.id);
    if (!cur || cur.quantity !== l.quantity || (cur.product_id ?? null) !== l.product_id
      || (cur.variant_id ?? null) !== l.variant_id || (cur.variant_label || null) !== l.label
      || (cur.held_at && !cur.held_reason)) n += 1;
  }
  return n + rows.filter(i => !sent.has(i.id) && orderable(i)).length;
}

// ── 미송 (주문할 때) ──
// 남은 수량 전부를 주문 단가로 선결제. 결제일 = 주문서 날짜(마감됐으면 그다음 안 마감된 날) — DB 가 정함
export async function misongOrder(itemId: string):
  Promise<{ payOn: string; amount: number; inCell: boolean; error: string | null }> {
  const { data, error } = await supabase.rpc("po_misong_order", { p_item_id: itemId });
  if (error) return { payOn: "", amount: 0, inCell: false, error: error.message };
  const r = data as { pay_on: string; amount: number; in_cell: boolean };
  return { payOn: r.pay_on, amount: Number(r.amount ?? 0), inCell: r.in_cell, error: null };
}

// 미송 줄의 수량·단가 → 선결제도 같이 (결제 전일 때만)
export async function misongResize(itemId: string, quantity: number, unitPrice: number): Promise<string | null> {
  const { error } = await supabase.rpc("po_misong_resize", { p_item_id: itemId, p_quantity: quantity, p_unit_price: unitPrice });
  return error?.message ?? null;
}

// ── 줄 상태 ──
export const isHeld = (i: OrderItem) => !!i.held_at && !i.held_reason;                     // 보류 = 아직 안 보냄
export const isWaitingMisong = (i: OrderItem) => i.held_reason === "misong" && remainingOf(i) > 0;
export const needsAction = (i: OrderItem) => !i.held_at && remainingOf(i) > 0;             // 남은 수량을 아직 처리 안 함
