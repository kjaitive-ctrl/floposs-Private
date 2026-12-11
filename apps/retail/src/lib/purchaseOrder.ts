// 주문(사입 발주) 시트 — browser-direct. [[feedback_retail_browser_supabase_direct]]
// 마이그 231. 상품명/도매상품명/단가/거래처는 products 에서 골랐을 때 자동
// 채워지는 스냅샷 — 라이브 조인이 아니라서 product 가 나중에 바뀌어도
// 이미 적어둔 행은 그대로 남음.
import { supabase } from "@/lib/supabase";
import { fetchAllRows } from "@/lib/fetchAll";
import { kstDate, todayKst } from "@/lib/kst";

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
  // 마이그 274/277 — sold_out = 거래처 품절(끝난 줄), misong = 미송(입금하고 기다림). not_received 는 옛 값.
  held_reason?: "not_received" | "sold_out" | "misong" | null;
  // 마이그 277 — 남은 수량 처리: 재주문(다른 날 새 줄로), 주문 안 함. reorder_of = 재주문 줄의 원래 줄.
  reordered_quantity?: number | null;
  skipped_quantity?: number | null;
  reorder_of?: string | null;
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

// 남은 수량 = 주문 − 입고 − 재주문 − 주문 안 함. DB 함수 po_remaining(마이그 277)과 같은 식.
export function remainingOf(item: OrderItem): number {
  return Math.max(0, (item.quantity ?? 0) - (item.received_quantity ?? 0)
    - (item.reordered_quantity ?? 0) - (item.skipped_quantity ?? 0));
}

// 입고 화면 "처리 필요" — 지난 날짜 주문 중 남은 수량을 아직 처리 안 한 줄 (보류·미송·품절 제외).
// 주문 탭 안내·입고·출고 탭 이름이 같은 숫자를 쓰도록 한 곳에서.
export function pendingReceiveCount(items: OrderItem[]): number {
  const today = todayKst();
  return items.filter(i => kstDate(i.created_at) < today && !i.held_at && remainingOf(i) > 0).length;
}

// 묶음 안 줄 순서 저장 (바뀐 줄만)
export async function saveSortOrders(changes: Map<string, number>): Promise<string | null> {
  const now = new Date().toISOString();
  const results = await Promise.all(Array.from(changes, ([id, sort_order]) =>
    supabase.from("purchase_order_items").update({ sort_order, updated_at: now }).eq("id", id)));
  return results.find(r => r.error)?.error?.message ?? null;
}

// 넘어온 보류 줄을 오늘 주문으로 — 주문일을 지금으로, 보류 풂 (여러 줄 한 번에). 아직 보류인 줄만 옮기고 옮긴 id 를 돌려줌.
export async function unholdToToday(itemIds: string[]): Promise<{ at: string; ids: string[]; error: string | null }> {
  const now = new Date().toISOString();
  const { data, error } = await supabase.from("purchase_order_items")
    .update({ created_at: now, held_at: null, held_reason: null, updated_at: now })
    .in("id", itemIds).not("held_at", "is", null).is("held_reason", null).select("id");
  return { at: now, ids: (data ?? []).map(r => r.id as string), error: error?.message ?? null };
}

// 거래처에 보낼 수량 (주문 − 주문 안 함) — 주문 이미지에 나가는 숫자
export function orderedQtyOf(item: OrderItem): number {
  return Math.max(0, (item.quantity ?? 0) - (item.skipped_quantity ?? 0));
}

// 입고 칸에 적을 수 있는 최대 = 주문 − 재주문 − 주문 안 함
export function receivableOf(item: OrderItem): number {
  return Math.max(0, (item.quantity ?? 0) - (item.reordered_quantity ?? 0) - (item.skipped_quantity ?? 0));
}

// ── 남은 수량 처리 (마이그 277) — 전부 DB 함수 ──
// [재주문] 남은 수량을 오늘 새 줄로. 원래 줄은 reordered_quantity 로 마감.
export async function reorderItems(itemIds: string[]): Promise<{ newIds: string[]; quantity: number; error: string | null }> {
  const { data, error } = await supabase.rpc("po_reorder", { p_item_ids: itemIds });
  if (error) return { newIds: [], quantity: 0, error: error.message };
  const r = data as { item_ids: string[]; quantity: number };
  return { newIds: r.item_ids ?? [], quantity: r.quantity ?? 0, error: null };
}

// 재주문으로 만든 새 줄을 보류로 — 오늘 안 보내고 다음 주문 날 "보류" 묶음에 뜨게 (금요일에 미리 재주문).
export async function holdItems(itemIds: string[]): Promise<string | null> {
  const now = new Date().toISOString();
  const { error } = await supabase.from("purchase_order_items")
    .update({ held_at: now, held_reason: null, updated_at: now }).in("id", itemIds);
  return error?.message ?? null;
}

// [주문 안 함] 남은 수량 중 quantity 장. 0 = 되돌리기(주문 안 함 전부 취소).
export async function skipItem(itemId: string, quantity: number): Promise<string | null> {
  const { error } = await supabase.rpc("po_skip", { p_item_id: itemId, p_quantity: quantity });
  return error?.message ?? null;
}

// ── 미송 선결제 (마이그 280) ──
// [미송] = 돈 먼저. 금액 = 수량 × 단가 ×1.1 → 결제일 상품매입 칸 (대량이체 엑셀). 입고되면 그 수량은 다시 안 잡힘.
export interface Prepayment {
  id: string;
  item_id: string;
  quantity: number;
  unit_price: number;
  pay_on: string;
  cancelled_quantity: number;
  refunded_quantity: number;
  created_at: string;
}

export async function loadPrepayments(tenantId: string): Promise<{ list: Prepayment[]; error: string | null }> {
  const { rows, error } = await fetchAllRows<Prepayment>(() => supabase.from("po_prepayments")
    .select("id, item_id, quantity, unit_price, pay_on, cancelled_quantity, refunded_quantity, created_at")
    .eq("tenant_id", tenantId).order("created_at").order("id"));
  return { list: rows.map(r => ({ ...r, unit_price: Number(r.unit_price) })), error };
}

export async function misongItem(itemId: string, quantity: number, unitPrice: number, payOn: string, memo?: string):
  Promise<{ amount: number; error: string | null }> {
  const { data, error } = await supabase.rpc("po_misong", {
    p_item_id: itemId, p_quantity: quantity, p_unit_price: unitPrice, p_pay_on: payOn, p_memo: memo ?? null,
  });
  if (error) return { amount: 0, error: error.message };
  return { amount: Number((data as { amount: number }).amount ?? 0), error: null };
}

// [미송 취소] 안 들어온 선결제 전부 — 결제 전이면 칸에서 빠지고, 결제 끝났으면 거래처 예치금으로
export async function cancelMisong(itemId: string): Promise<{ cancelled: number; deposit: number; error: string | null }> {
  const { data, error } = await supabase.rpc("po_misong_cancel", { p_item_id: itemId });
  if (error) return { cancelled: 0, deposit: 0, error: error.message };
  const r = data as { cancelled_quantity: number; deposit: number };
  return { cancelled: r.cancelled_quantity ?? 0, deposit: Number(r.deposit ?? 0), error: null };
}

// 판매 출고 — 적은 줄 전부 한 번에 (한 줄만도 같은 길). 한 줄이라도 안 되면 전부 안 나가고 어느 줄인지 알려 줌. 마이그 284.
export interface ShipRequest { itemIds: string[]; quantity: number; label: string }
export async function shipMany(rows: ShipRequest[], date: string): Promise<string | null> {
  const { error } = await supabase.rpc("po_ship_many", {
    p_rows: rows.map(r => ({ item_ids: r.itemIds, quantity: r.quantity, label: r.label })), p_date: date,
  });
  return error?.message ?? null;
}

// 같이 나간 기록(여러 주문 줄로 나뉜 한 건) 취소 — 마이그 284
export async function cancelShipments(shipmentIds: string[]): Promise<string | null> {
  const { error } = await supabase.rpc("po_ship_cancel_many", { p_shipment_ids: shipmentIds });
  return error?.message ?? null;
}

function pastShipError(error: { code?: string; message: string } | null): string | null {
  if (error?.code === "PGRST202") return "지난 날짜 출고는 마이그 283 을 적용해야 고칠 수 있습니다";
  return error?.message ?? null;
}

// 스타일링 샘플요청 줄이 입고되면 샘플 탭 상품으로 등록 (DB 함수 po_receive_sample, 마이그 242). 이미 등록됐으면 그대로.
export async function receiveSample(itemId: string): Promise<{ productId: string; productCode: string } | { error: string }> {
  const { data, error } = await supabase.rpc("po_receive_sample", { p_item_id: itemId });
  if (error) return { error: error.message };
  const r = data as { product_id: string; product_code: string };
  return { productId: r.product_id, productCode: r.product_code };
}

// 여러 줄 다시 읽기 (DB 함수가 바꾼 수량 반영)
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
  itemIds: string[], quantity: number, kind: "sale" | "sponsor" = "sale", recipient?: string, memo?: string, date?: string
): Promise<string | null> {
  if (date && date !== todayKst()) {
    const { error } = await supabase.rpc("po_ship_on", {
      p_item_ids: itemIds, p_quantity: quantity, p_kind: kind, p_recipient: recipient ?? null, p_memo: memo ?? null, p_date: date,
    });
    return pastShipError(error);
  }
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

// 상품 공급가(현재) — 주문에서 단가를 올렸을 때 "상품 공급가도" 고르면. 바뀐 기록은 DB 트리거가 가격 이력에 남김 (마이그 207)
export async function setProductSupplyPrice(productId: string, price: number): Promise<string | null> {
  const { error } = await supabase.from("products")
    .update({ wholesale_price_current: price, updated_at: new Date().toISOString() }).eq("id", productId);
  if (error) console.error("setProductSupplyPrice:", error);
  return error?.message ?? null;
}

export async function updateOrderItem(id: string, patch: OrderItemPatch): Promise<string | null> {
  const { error } = await supabase.from("purchase_order_items").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) console.error("updateOrderItem:", error);
  return error?.message ?? null;
}

// 완전삭제. 재주문 줄을 지우면 원래 줄의 남은 수량이 돌아옴 (DB 트리거, 마이그 277).
export async function deleteOrderItem(id: string): Promise<string | null> {
  const { error } = await supabase.from("purchase_order_items").delete().eq("id", id);
  if (error) console.error("deleteOrderItem:", error);
  return error?.message ?? null;
}
