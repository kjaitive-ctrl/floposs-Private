// 주문(사입 발주) 시트 — browser-direct. [[feedback_retail_browser_supabase_direct]]
// 마이그 231. 상품명/도매상품명/단가/거래처는 products 에서 골랐을 때 자동
// 채워지는 스냅샷 — 라이브 조인이 아니라서 product 가 나중에 바뀌어도
// 이미 적어둔 행은 그대로 남음.
import { supabase } from "@/lib/supabase";
import { fetchAllRows } from "@/lib/fetchAll";

export interface OrderProductVariant {
  id: string;
  color: string | null;
  size: string | null;
  option3: string | null;
  sold_out?: boolean | null;   // SKU(컬러) 품절 — 마이그 188/274
}

export interface OrderProduct {
  id: string;
  consumer_name: string | null;
  wholesale_name: string | null;
  wholesale_supplier: string | null;
  effective_price: number;
  sold_out: boolean;
  variants: OrderProductVariant[];
}

// 옵션 콤보 표시 라벨 — "블랙 / F" 식으로 색상/사이즈/옵션3 중 값 있는 것만 이어붙임.
export function variantLabel(v: OrderProductVariant): string {
  return [v.color, v.size, v.option3].filter(Boolean).join(" / ");
}

// 상품이 1000개를 넘어도 다 받음 (fetchAllRows)
export async function loadOrderProducts(tenantId: string): Promise<OrderProduct[]> {
  type Row = { id: string; consumer_name: string | null; wholesale_name: string | null; wholesale_supplier: string | null; wholesale_price: number | null; wholesale_discount_price: number | null; wholesale_price_current: number | null; sold_out: boolean | null; product_variants: (OrderProductVariant & { is_active: boolean | null })[] | null };
  const { rows: data, error } = await fetchAllRows<Row>(() => supabase
    .from("products")
    .select("id, consumer_name, wholesale_name, wholesale_supplier, wholesale_price, wholesale_discount_price, wholesale_price_current, sold_out, product_variants(id, color, size, option3, is_active, sold_out)")
    .eq("tenant_id", tenantId)
    .eq("is_active", true)
    .order("id"));
  if (error) { console.error("loadOrderProducts:", error); return []; }
  return data.map(p => {
    const cur = p.wholesale_price_current == null ? null : Number(p.wholesale_price_current);
    const disc = p.wholesale_discount_price == null ? null : Number(p.wholesale_discount_price);
    const price = Number(p.wholesale_price ?? 0);
    const effective_price = cur != null && cur > 0 ? cur : (disc != null && disc > 0 ? disc : price);
    return {
      id: p.id,
      consumer_name: p.consumer_name,
      wholesale_name: p.wholesale_name,
      wholesale_supplier: p.wholesale_supplier,
      effective_price,
      sold_out: p.sold_out ?? false,
      variants: (p.product_variants ?? []).filter((v) => v.is_active !== false),
    };
  });
}

export interface OrderItem {
  id: string;
  product_id: string | null;
  // 마이그 269 — SKU(product_variants.id). 주문·재고·출고·판매량의 기준. variant_label 은 표시용 스냅샷.
  variant_id?: string | null;
  product_name: string | null;
  wholesale_name: string | null;
  variant_label: string | null;
  supplier_name: string | null;   // 표시용 — 붙은 회계 거래처 이름 (DB 트리거가 맞춤)
  // 마이그 251/272 — 회계 거래처. 상품이 있으면 상품의 거래처(호수)로 DB 가 정함.
  counterparty_id?: string | null;
  unit_price: number | null;
  quantity: number;
  sort_order: number;
  created_at: string;
  // 마이그 237 — 반품·교환·수거완료·메모·보류. 주문 이미지에는 나가지 않음.
  claim_type?: OrderClaimType | null;
  claim_quantity?: number | null;
  claim_collected_at?: string | null;
  memo?: string | null;
  held_at?: string | null;
  // 마이그 238 — 입고수량 + 미입고(held_at 을 같이 쓰고 이유로 구분).
  received_quantity?: number | null;
  // 마이그 274 — sold_out = 거래처 품절(끝난 줄, 입고 대기·이미지에서 빠짐)
  held_reason?: "not_received" | "sold_out" | null;
  // 마이그 239 — 보유재고 출고(누적).
  shipped_quantity?: number | null;
  shipped_at?: string | null;
  // 마이그 249 — 고객 반품·교환 수거완료 누적 (보유에 +)
  returned_quantity?: number | null;
  // 마이그 273 — 거래처반품(보냄·처리완료) + 재고조정 누적 (보유에서 −)
  removed_quantity?: number | null;
  // 마이그 242 — 스타일링에서 온 샘플요청 줄. 입고 시 샘플 탭 상품(sample_product_id) 생성.
  is_sample_request?: boolean;
  styling_cell_id?: string | null;
  sample_product_id?: string | null;
  // 마이그 243 — 결제방식 (기본 이체)
  payment_method?: "transfer" | "cash";
  // 마이그 246 — 지그재그 주문 엑셀에서 온 줄
  zigzag_order_nos?: string[] | null;
  zigzag_product_no?: string | null;
  zigzag_source?: unknown;
}

// 보유 = 입고 + 고객 반품·교환 수거완료 − 출고 − 거래처반품·조정. 입고를 안 적은 줄은 0.
// DB 함수 po_stock(마이그 273) · 뷰 po_sku_stock 과 같은 식.
// 샘플요청 줄은 빌린 물건이라 보유재고가 아님 (반납은 샘플 탭). 샘결(구매 전환)은 나중에.
export function stockOf(item: OrderItem): number {
  if (item.is_sample_request) return 0;
  return Math.max(0, (item.received_quantity ?? 0) + (item.returned_quantity ?? 0)
    - (item.shipped_quantity ?? 0) - (item.removed_quantity ?? 0));
}

// ── 거래처 품절 (마이그 274) — 범위: 이 줄만 / 같은 컬러 SKU 전부 / 상품 전체 ──
export type SoldOutScope = "line" | "color" | "product";
export async function markSoldOut(itemId: string, scope: SoldOutScope, includeWaiting: boolean):
  Promise<{ lineIds: string[]; skusMarked: number; zigzagOrderNos: string[]; error: string | null }> {
  const { data, error } = await supabase.rpc("po_sold_out", { p_item_id: itemId, p_scope: scope, p_include_waiting: includeWaiting });
  if (error) return { lineIds: [], skusMarked: 0, zigzagOrderNos: [], error: error.message };
  const r = data as { line_ids: string[]; skus_marked: number; zigzag_order_nos: string[] };
  return { lineIds: r.line_ids ?? [], skusMarked: r.skus_marked ?? 0, zigzagOrderNos: r.zigzag_order_nos ?? [], error: null };
}

export async function releaseSoldOut(itemId: string): Promise<string | null> {
  const { error } = await supabase.rpc("po_sold_out_release", { p_item_id: itemId });
  return error?.message ?? null;
}

// 품절 상품·SKU 를 주문서에서 다시 고를 때 — 품절 해제 (재입고)
export async function restockProduct(productId: string, variantId?: string | null): Promise<string | null> {
  const { error } = await supabase.rpc("po_restock", { p_product_id: productId, p_variant_id: variantId ?? null });
  return error?.message ?? null;
}

// ── 거래처 반품 · 재고 조정 (마이그 273) — 수량 변경은 DB 함수만 ──
export async function moveStock(
  itemIds: string[], quantity: number, kind: "supplier_return" | "adjust", reason?: string, memo?: string
): Promise<string | null> {
  const { error } = await supabase.rpc("po_stock_move", {
    p_item_ids: itemIds, p_quantity: quantity, p_kind: kind, p_reason: reason ?? null, p_memo: memo ?? null,
  });
  return error?.message ?? null;
}

export async function updateStockMove(
  moveId: string, action: "done" | "undone" | "rejected" | "cancel", amount?: number, memo?: string
): Promise<string | null> {
  const { error } = await supabase.rpc("po_stock_move_update", {
    p_move_id: moveId, p_action: action, p_amount: amount ?? null, p_memo: memo ?? null,
  });
  return error?.message ?? null;
}

// ── 출고·고객 반품 (마이그 249) — 수량 변경은 DB 함수만 (기록 표와 같이 바뀜) ──
export async function shipItems(
  itemIds: string[], quantity: number, kind: "sale" | "sponsor" = "sale", recipient?: string, memo?: string
): Promise<string | null> {
  const { error } = await supabase.rpc("po_ship", {
    p_item_ids: itemIds, p_quantity: quantity, p_kind: kind, p_recipient: recipient ?? null, p_memo: memo ?? null,
  });
  return error?.message ?? null;
}

// 출고 기록 한 줄 취소, 또는 itemId 만 주면 그 주문 줄의 출고 전부 취소
export async function cancelShipment(opts: { shipmentId?: string; itemId?: string }): Promise<string | null> {
  const { error } = await supabase.rpc("po_ship_cancel", {
    p_shipment_id: opts.shipmentId ?? null, p_item_id: opts.itemId ?? null,
  });
  return error?.message ?? null;
}

export type OrderClaimType = "return" | "exchange";

// 주문 줄이 1000개를 넘어도 다 받음 — 보유·입고 대기 계산이 잘리면 안 됨
export async function loadOrderItems(tenantId: string): Promise<OrderItem[]> {
  const { rows, error } = await fetchAllRows<OrderItem>(() => supabase.from("purchase_order_items")
    .select("*")
    .eq("tenant_id", tenantId)
    .order("sort_order").order("created_at").order("id"));
  if (error) { console.error("loadOrderItems:", error); return []; }
  return rows;
}

export type OrderItemPatch = Partial<Omit<OrderItem, "id" | "sort_order" | "created_at">>;

// 맨 위 입력 줄에서 Enter 로 등록할 때 한 행 생성 — 샘플 등록과 같은 방식.
export async function addOrderItem(tenantId: string, fields: OrderItemPatch): Promise<{ item: OrderItem | null; error: string | null }> {
  const { data: maxRow, error: maxErr } = await supabase.from("purchase_order_items").select("sort_order")
    .eq("tenant_id", tenantId).order("sort_order", { ascending: false }).limit(1).maybeSingle();
  if (maxErr) { console.error("addOrderItem (sort_order lookup):", maxErr); return { item: null, error: maxErr.message }; }
  const { data, error } = await supabase.from("purchase_order_items")
    .insert({ ...fields, tenant_id: tenantId, sort_order: (maxRow?.sort_order ?? 0) + 1 })
    .select("*").single();
  if (error) { console.error("addOrderItem:", error); return { item: null, error: error.message }; }
  return { item: data as OrderItem, error: null };
}

// 거래처·상품을 바꾼 뒤 DB 트리거가 정한 값(회계 거래처 ID·표시 이름·상품)을 받아옴 — 마이그 272.
export async function updateOrderItemAndRead(id: string, patch: OrderItemPatch):
  Promise<{ row: Pick<OrderItem, "product_id" | "variant_id" | "counterparty_id" | "supplier_name"> | null; error: string | null }> {
  const { data, error } = await supabase.from("purchase_order_items")
    .update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id)
    .select("product_id, variant_id, counterparty_id, supplier_name").single();
  if (error) { console.error("updateOrderItemAndRead:", error); return { row: null, error: error.message }; }
  return { row: data, error: null };
}

export async function updateOrderItem(id: string, patch: OrderItemPatch): Promise<string | null> {
  const { error } = await supabase.from("purchase_order_items").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) console.error("updateOrderItem:", error);
  return error?.message ?? null;
}

// [오늘로] — DB 함수 po_move_to_today (마이그 271).
// 일부만 입고된 줄은 원래 줄을 입고수량으로 닫고 남은 수량만 오늘 새 줄로 나눔.
// 입고가 없는 줄(보류·전량 미입고)은 줄 전체를 오늘로.
export type MoveToTodayResult = {
  split: boolean; item_id: string; created_at: string; moved_quantity: number; kept_quantity?: number;
};
export async function moveOrderItemToToday(id: string): Promise<{ result: MoveToTodayResult | null; error: string | null }> {
  const { data, error } = await supabase.rpc("po_move_to_today", { p_item_id: id });
  if (error) { console.error("moveOrderItemToToday:", error); return { result: null, error: error.message }; }
  return { result: data as MoveToTodayResult, error: null };
}

// 자식 레코드가 이 테이블을 참조하는 곳이 없어서 완전삭제로 충분.
export async function deleteOrderItem(id: string): Promise<string | null> {
  const { error } = await supabase.from("purchase_order_items").delete().eq("id", id);
  if (error) console.error("deleteOrderItem:", error);
  return error?.message ?? null;
}
