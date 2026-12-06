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
  stock: number;
  claimable: number;      // 출고됐고 아직 반품·교환 접수 안 된 수량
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
      option: (item.variant_label ?? "").trim(), suppliers: [], items: [], received: 0, shipped: 0, returned: 0, stock: 0, claimable: 0,
    };
    const supplier = (item.supplier_name ?? "").trim();
    if (supplier && !g.suppliers.includes(supplier)) g.suppliers.push(supplier);
    g.items.push(item);
    g.received += item.received_quantity ?? 0;
    g.shipped += item.shipped_quantity ?? 0;
    g.returned += item.returned_quantity ?? 0;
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

export async function loadShipments(tenantId: string, fromIso: string): Promise<{ list: ShipmentRow[]; error: string | null }> {
  const { rows, error } = await fetchAllRows<ShipmentRow>(() => supabase.from("po_shipments")
    .select("id, item_id, quantity, kind, recipient, memo, shipped_at, cancelled_at")
    .eq("tenant_id", tenantId).gte("shipped_at", fromIso)
    .order("shipped_at", { ascending: false }).order("id"));
  return { list: rows, error };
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
