// 출고·반품 화면 데이터 (마이그 249) — browser-direct. [[feedback_retail_browser_supabase_direct]]
// 수량 변경(출고·반품 수거)은 전부 DB 함수 — 기록 표와 주문 줄 누적 수량이 같이 바뀜.
import { supabase } from "@/lib/supabase";
import { fetchAllRows } from "@/lib/fetchAll";
import { type OrderItem, stockOf } from "@/lib/purchaseOrder";

// 같은 상품·옵션의 주문 줄들을 한 줄로 (여러 날 주문해도 출고는 상품 기준)
export interface StockGroup {
  key: string;
  name: string;           // 상품명 (없으면 도매상품명)
  wholesaleName: string;
  option: string;
  suppliers: string[];
  items: OrderItem[];     // 오래된 주문부터
  received: number;
  shipped: number;
  returned: number;
  removed: number;        // 거래처반품·재고조정 (마이그 273)
  stock: number;
  claimable: number;      // 출고됐고 아직 반품·교환 접수 안 된 수량
}

// 거래처 반품은 그 거래처에서 산 줄에서만 빠져야 함 — 그룹 안 줄을 거래처(ID)별로 나눔
export function itemsByCounterparty(g: StockGroup): { counterpartyId: string | null; name: string; items: OrderItem[]; stock: number }[] {
  const map = new Map<string, { counterpartyId: string | null; name: string; items: OrderItem[]; stock: number }>();
  for (const item of g.items) {
    const key = item.counterparty_id ?? "-";
    const cur = map.get(key) ?? { counterpartyId: item.counterparty_id ?? null, name: (item.supplier_name ?? "").trim() || "거래처 없음", items: [], stock: 0 };
    cur.items.push(item);
    cur.stock += stockOf(item);
    map.set(key, cur);
  }
  return Array.from(map.values());
}

// SKU 가 있으면 SKU 로 묶음 (마이그 269). SKU 없는 옛 줄만 상품 + 옵션 글자로.
function groupKey(item: OrderItem) {
  if (item.variant_id) return `v:${item.variant_id}`;
  const base = item.product_id ? `p:${item.product_id}` : `n:${(item.product_name || item.wholesale_name || "").trim()}`;
  return `${base}|${(item.variant_label ?? "").trim()}`;
}

export function groupStock(items: OrderItem[], claimedByItem: Map<string, number>): StockGroup[] {
  const map = new Map<string, StockGroup>();
  const sorted = [...items].sort((a, b) => a.created_at.localeCompare(b.created_at));
  for (const item of sorted) {
    if (item.is_sample_request) continue; // 샘플은 재고 아님
    if (!(item.received_quantity ?? 0) && !(item.shipped_quantity ?? 0)) continue;
    const key = groupKey(item);
    const g = map.get(key) ?? {
      key, name: (item.product_name || item.wholesale_name || "(이름 없음)").trim(), wholesaleName: (item.wholesale_name ?? "").trim(),
      option: (item.variant_label ?? "").trim(), suppliers: [], items: [], received: 0, shipped: 0, returned: 0, removed: 0, stock: 0, claimable: 0,
    };
    const supplier = (item.supplier_name ?? "").trim();
    if (supplier && !g.suppliers.includes(supplier)) g.suppliers.push(supplier);
    g.items.push(item);
    g.received += item.received_quantity ?? 0;
    g.shipped += item.shipped_quantity ?? 0;
    g.returned += item.returned_quantity ?? 0;
    g.removed += item.removed_quantity ?? 0;
    g.stock += stockOf(item);
    g.claimable += Math.max(0, (item.shipped_quantity ?? 0) - (claimedByItem.get(item.id) ?? 0));
    map.set(key, g);
  }
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name, "ko") || a.option.localeCompare(b.option, "ko"));
}

export function matchesSearch(g: StockGroup, q: string) {
  const s = q.trim().toLowerCase();
  if (!s) return true;
  return [g.name, g.wholesaleName, g.option, ...g.suppliers].some(v => v.toLowerCase().includes(s));
}

// ── 그날 들어온 것 (입고 기록, 마이그 251 po_receipts) — 출고·재고 화면 날짜별 표 맨 위 ──
// 줄(item_id)별 그날 입고 장수 합 (취소·줄임 − 포함, 0 이하는 뺌)
export async function loadDayReceived(tenantId: string, date: string): Promise<{ byItem: Map<string, number>; error: string | null }> {
  const { data, error } = await supabase.from("po_receipts")
    .select("item_id, quantity").eq("tenant_id", tenantId).eq("received_on", date);
  if (error) return { byItem: new Map(), error: error.message };
  const byItem = new Map<string, number>();
  for (const r of (data ?? []) as { item_id: string; quantity: number }[]) byItem.set(r.item_id, (byItem.get(r.item_id) ?? 0) + r.quantity);
  for (const [k, v] of byItem) if (v <= 0) byItem.delete(k);
  return { byItem, error: null };
}

// ── 출고 기록 ──
export interface ShipmentRow {
  id: string;
  item_id: string;
  quantity: number;
  kind: "sale" | "sponsor";
  recipient: string | null;
  memo: string | null;
  shipped_at: string;
  cancelled_at: string | null;
}

export async function loadShipments(tenantId: string, fromIso: string, beforeIso?: string): Promise<{ list: ShipmentRow[]; error: string | null }> {
  const { rows, error } = await fetchAllRows<ShipmentRow>(() => {
    const q = supabase.from("po_shipments")
      .select("id, item_id, quantity, kind, recipient, memo, shipped_at, cancelled_at")
      .eq("tenant_id", tenantId).gte("shipped_at", fromIso);
    return (beforeIso ? q.lt("shipped_at", beforeIso) : q).order("shipped_at", { ascending: false }).order("id");
  });
  return { list: rows, error };
}

// 판매 출고 "한 번 누른 것" = 한 건. 여러 주문 줄로 나뉘어 나가면 기록은 여러 개지만 시각이 같음 → 묶어서 보여주고 같이 취소
export interface SaleOut { ids: string[]; quantity: number; time: string; at: string }
export function saleOuts(list: ShipmentRow[]): SaleOut[] {
  const map = new Map<string, SaleOut>();
  for (const s of list) {
    if (s.cancelled_at || s.kind !== "sale") continue;
    const cur = map.get(s.shipped_at);
    if (cur) { cur.ids.push(s.id); cur.quantity += s.quantity; continue; }
    map.set(s.shipped_at, {
      ids: [s.id], quantity: s.quantity, at: s.shipped_at,
      time: new Date(s.shipped_at).toLocaleTimeString("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit" }),
    });
  }
  return Array.from(map.values()).sort((a, b) => a.at.localeCompare(b.at));
}

// ── 고객 반품·교환 ──
export interface ClaimRow {
  id: string;
  item_id: string;
  claim_type: "return" | "exchange";
  quantity: number;
  status: "collecting" | "collected" | "cancelled";
  memo: string | null;
  requested_at: string;
  collected_at: string | null;
}

export async function loadClaims(tenantId: string): Promise<{ list: ClaimRow[]; error: string | null }> {
  const { rows, error } = await fetchAllRows<ClaimRow>(() => supabase.from("po_customer_claims")
    .select("id, item_id, claim_type, quantity, status, memo, requested_at, collected_at")
    .eq("tenant_id", tenantId).neq("status", "cancelled")
    .order("requested_at", { ascending: false }).order("id"));
  return { list: rows, error };
}

export async function createClaim(itemIds: string[], type: "return" | "exchange", quantity: number, memo?: string): Promise<string | null> {
  const { error } = await supabase.rpc("po_claim_create", {
    p_item_ids: itemIds, p_type: type, p_quantity: quantity, p_memo: memo ?? null,
  });
  return error?.message ?? null;
}

export async function updateClaim(claimId: string, action: "collect" | "uncollect" | "cancel"): Promise<string | null> {
  const { error } = await supabase.rpc("po_claim_update", { p_claim_id: claimId, p_action: action });
  return error?.message ?? null;
}

// ── 거래처 반품 · 재고 조정 기록 (마이그 273) ──
export interface StockMoveRow {
  id: string;
  item_id: string;
  kind: "supplier_return" | "adjust";
  quantity: number;
  status: "sent" | "done" | "rejected" | "active" | "cancelled";
  expected_amount: number | null;
  amount: number | null;
  reason: string | null;
  memo: string | null;
  moved_at: string;
  done_at: string | null;
  closed_at: string | null;
}

export async function loadStockMoves(tenantId: string): Promise<{ list: StockMoveRow[]; error: string | null }> {
  const { rows, error } = await fetchAllRows<StockMoveRow>(() => supabase.from("po_stock_moves")
    .select("id, item_id, kind, quantity, status, expected_amount, amount, reason, memo, moved_at, done_at, closed_at")
    .eq("tenant_id", tenantId)
    .order("moved_at", { ascending: false }).order("id"));
  return { list: rows, error };
}

// 거래처별 예치금 잔액 — DB 뷰가 계산 (counterparty_deposit_balance)
export async function loadDepositBalances(tenantId: string): Promise<{ list: { counterparty_id: string; name: string; balance: number }[]; error: string | null }> {
  const { data, error } = await supabase.from("counterparty_deposit_balance")
    .select("counterparty_id, balance")
    .eq("tenant_id", tenantId).neq("balance", 0);
  if (error) return { list: [], error: error.message };
  const rows = (data ?? []) as { counterparty_id: string; balance: number }[];
  if (rows.length === 0) return { list: [], error: null };
  const { data: cps } = await supabase.from("counterparties").select("id, name").in("id", rows.map(r => r.counterparty_id));
  const names = new Map((cps ?? []).map(c => [c.id as string, c.name as string]));
  const list = rows.map(r => ({ counterparty_id: r.counterparty_id, name: names.get(r.counterparty_id) ?? "(거래처)", balance: Number(r.balance) }))
    .sort((a, b) => b.balance - a.balance);
  return { list, error: null };
}
