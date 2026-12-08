"use client";

// 주문(사입 발주) 시트 — 엑셀형 표. 상품명 고르면 도매상품명/거래처/단가/옵션이
// products 에서 자동 채워짐(스냅샷, 라이브 조인 아님) — 수량만 사용자가 입력.
// 거래처별로 묶어서 보여줌 — [이미지 복사]로 그 거래처 발주서를 카톡 등으로 수동 전송하는
// 용도(정식 발주 제출(order_notes)과는 별개, 가벼운 개인 시트). 마이그 231.
// 등록은 샘플 등록처럼 맨 위 입력 줄에서 — Enter 로 저장하면 거래처 묶음으로 들어가고 다시 입력 줄로.
// 줄마다 메모·보류·입고 — 표에서만 관리하고 이미지에는 나가지 않음. 보류·미입고 줄은 이미지에서 뺌.
// 출고·협찬·고객 반품·교환은 출고·반품 화면(/shipping, 마이그 249). 여기 [즉시출고]도 같은 출고 기록을 남김.
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import Link from "next/link";
import { styles } from "@/common/styles";
import { ws, tone, badge } from "@/common/workSheet";
import { formatComma, parseDigits, sanitizeFilename } from "@/lib/format";
import { supabase } from "@/lib/supabase";
import { copyOrderImage, renderOrderImage, type OrderImageRow } from "@/lib/orderImage";
import ProductPickerCombobox from "@/components/purchase-order/ProductPickerCombobox";
import SuggestInput from "@/components/purchase-order/SuggestInput";
import ZigzagImportModal from "@/components/purchase-order/ZigzagImportModal";
import { rememberZigzagNo } from "@/lib/zigzagImport";
import { loadCounterparties } from "@/lib/accounting";

import {
  type OrderItem, type OrderItemPatch, type OrderProduct, variantLabel, stockOf, shipItems, cancelShipment,
  loadOrderProducts, loadOrderItems, addOrderItem, updateOrderItem, updateOrderItemAndRead, deleteOrderItem, moveOrderItemToToday,
  type SoldOutScope, markSoldOut, releaseSoldOut, restockProduct,
} from "@/lib/purchaseOrder";
import { isEnter, kstDate, kstMonthDay, todayKst } from "@/lib/kst";

const EMPTY_DRAFT = {
  product_id: null as string | null,
  variant_id: null as string | null,   // SKU (마이그 269)
  product_name: "",
  wholesale_name: "",
  supplier_name: "",
  variant_label: "",
  unit_price: 0,
  quantity: 1,
};

// 예전 "+5줄 추가"로 생긴 내용 없는 행은 표에 보여주지 않음.
function hasContent(item: OrderItem) {
  return !!(item.product_id || item.product_name?.trim() || item.wholesale_name?.trim()
    || item.supplier_name?.trim() || item.variant_label?.trim() || item.quantity);
}

// 이미지로 거래처에 보낼 수 있는 줄.
function isOrderable(item: OrderItem) {
  return item.quantity > 0 && !!(item.wholesale_name || item.product_name) && !item.held_at;
}

// 주문수량만큼 다 들어온 줄 — [전체입고] 버튼이 "입고완료"로 바뀜.
function isFullyReceived(item: OrderItem) {
  return item.quantity > 0 && (item.received_quantity ?? 0) >= item.quantity;
}

// 들어온 걸 다 내보낸 줄 — [즉시출고] 버튼이 "출고됨"으로 바뀜.
function isShippedOut(item: OrderItem) {
  return (item.shipped_quantity ?? 0) > 0 && stockOf(item) === 0;
}

// 입고 대기 한 날짜의 줄들 → 거래처별 묶음. 거래처는 가나다(미지정 맨 뒤),
// 거래처 안에서는 같은 상품끼리 붙임 — 상품 순서는 그 상품을 처음 적은 순서, 상품 안은 적은 순서.
function groupWaitingRows(rows: OrderItem[]): [string, OrderItem[]][] {
  const bySupplier = new Map<string, OrderItem[]>();
  for (const item of rows) {
    const key = (item.supplier_name || "").trim() || "미지정";
    if (!bySupplier.has(key)) bySupplier.set(key, []);
    bySupplier.get(key)!.push(item);
  }
  const productKey = (i: OrderItem) =>
    i.product_id ?? `name:${(i.wholesale_name || i.product_name || "").trim()}`;
  const order = (a: OrderItem, b: OrderItem) =>
    ((a.sort_order ?? 0) - (b.sort_order ?? 0)) || a.created_at.localeCompare(b.created_at);
  return Array.from(bySupplier.entries())
    .sort(([a], [b]) => (a === "미지정" ? 1 : 0) - (b === "미지정" ? 1 : 0) || a.localeCompare(b, "ko"))
    .map(([supplier, list]) => {
      const sorted = [...list].sort(order);
      const first = new Map<string, number>();
      sorted.forEach((item, idx) => { if (!first.has(productKey(item))) first.set(productKey(item), idx); });
      sorted.sort((a, b) => (first.get(productKey(a))! - first.get(productKey(b))!) || order(a, b));
      return [supplier, sorted];
    });
}

function formatDateLabel(date: string) {
  return new Date(`${date}T00:00:00+09:00`).toLocaleDateString("ko-KR", {
    timeZone: "Asia/Seoul", month: "long", day: "numeric", weekday: "short",
  });
}

// 칸에서 Enter = 저장(blur). 한글 조합 중 Enter 는 무시.
function blurOnEnter(e: KeyboardEvent<HTMLInputElement>) {
  if (isEnter(e)) e.currentTarget.blur();
}

function focusCell(id: string) {
  setTimeout(() => document.getElementById(id)?.focus(), 50);
}

export default function OrderSheet({ tenantId }: { tenantId: string }) {
  const [products, setProducts] = useState<OrderProduct[]>([]);
  // 회계 거래처 (id·이름) — 상품 없는 줄의 거래처 칸 후보. 고르면 ID 로 저장, 목록에 없으면 새로 만들지 물음 (마이그 272).
  const [counterparties, setCounterparties] = useState<{ id: string; name: string }[]>([]);
  const [items, setItems] = useState<OrderItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  // 표가 길면 아래쪽은 화면 밖이라 등록 결과는 표 위 날짜 줄에 표시.
  const [draftMsg, setDraftMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [statusErr, setStatusErr] = useState<string | null>(null);
  const savingDraft = useRef(false);
  const [saving, setSaving] = useState(false);
  const [today, setToday] = useState(todayKst);
  const [selectedDate, setSelectedDate] = useState(today);
  const [storeName, setStoreName] = useState("");
  const [companyName, setCompanyName] = useState("");
  // 거래처별 복사 결과 문구 (잠시 표시)
  const [copyStatus, setCopyStatus] = useState<{ supplier: string; text: string; error?: boolean } | null>(null);
  const copyStatusTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 줄 순서 바꾸기 (손잡이 ⠿ 끌어다 놓기) — 같은 묶음(거래처 / 넘어온 보류·미입고) 안에서만
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<{ id: string; after: boolean } | null>(null);
  // 지그재그 주문 엑셀 가져오기 (마이그 246)
  const [zigzagOpen, setZigzagOpen] = useState(false);
  const zigzagOrderNos = useMemo(
    () => new Set(items.flatMap(item => item.zigzag_order_nos ?? [])),
    [items]
  );

  const loadAll = useCallback(async () => {
    setLoading(true);
    const [prods, its, tenantRes, cps] = await Promise.all([
      loadOrderProducts(tenantId),
      loadOrderItems(tenantId),
      supabase.from("tenants").select("store_name, company_name").eq("id", tenantId).maybeSingle(),
      loadCounterparties(tenantId),
    ]);
    setProducts(prods);
    setCounterparties(cps.map(c => ({ id: c.id, name: c.name })));
    setItems(its.filter(hasContent));
    setStoreName(tenantRes.data?.store_name ?? "");
    setCompanyName(tenantRes.data?.company_name ?? "");
    setLoading(false);
  }, [tenantId]);
  useEffect(() => { loadAll(); }, [loadAll]);

  useEffect(() => () => {
    if (copyStatusTimer.current) clearTimeout(copyStatusTimer.current);
  }, []);

  function patchLocal(id: string, patch: Partial<OrderItem>) {
    setItems(prev => prev.map(i => i.id === id ? { ...i, ...patch } : i));
  }

  // 거래처 칸에 적은 글자 → 회계 거래처 ID (목록에 있으면 ID 로 보냄). 목록에 없으면 새 거래처를 만들지 물음.
  // 반환 null = 취소. 마이그 272: 이름으로 붙이는 건 "새 거래처 만들기"일 때만.
  function supplierPatch(text: string): OrderItemPatch | null {
    const name = text.trim();
    if (!name) return { counterparty_id: null, supplier_name: null };
    const hit = counterparties.find(c => c.name.trim().toLowerCase() === name.toLowerCase());
    if (hit) return { counterparty_id: hit.id };
    if (!confirm(`"${name}" 은(는) 회계 거래처 목록에 없습니다. 새 거래처로 만들까요?`)) return null;
    return { supplier_name: name };
  }

  // 저장 후 DB 가 정한 거래처(ID·이름)를 화면에 반영. 새 거래처가 생겼으면 목록에도 추가.
  async function saveAndSyncSupplier(item: OrderItem, patch: OrderItemPatch) {
    const { row, error } = await updateOrderItemAndRead(item.id, patch);
    if (error || !row) { setStatusErr(`저장 실패: ${error ?? "알 수 없는 오류"}`); loadAll(); return; }
    patchLocal(item.id, row);
    if (row.counterparty_id && row.supplier_name && !counterparties.some(c => c.id === row.counterparty_id)) {
      setCounterparties(prev => [...prev, { id: row.counterparty_id!, name: row.supplier_name! }]);
    }
  }

  // 품절 상품·SKU 를 다시 고를 때 — 품절 해제(재입고)하고 주문할지 물음. false = 고르기 취소. (마이그 274)
  async function confirmRestock(product: OrderProduct, variantId?: string | null): Promise<boolean> {
    const variant = variantId ? product.variants.find(v => v.id === variantId) : null;
    const productOut = product.sold_out;
    const variantOut = !!variant?.sold_out;
    if (!productOut && !variantOut) return true;
    const what = productOut ? "전체 품절된 상품" : `품절된 옵션(${variantLabel(variant!)})`;
    if (!confirm(`${what}입니다. 품절 해제(재입고)하고 주문할까요?`)) return false;
    const error = await restockProduct(product.id, variantOut ? variantId : null);
    if (error) { setStatusErr(`품절 해제 실패: ${error}`); return false; }
    setProducts(prev => prev.map(p => p.id !== product.id ? p : {
      ...p, sold_out: false,
      variants: p.variants.map(v => v.id === variantId ? { ...v, sold_out: false } : v),
    }));
    return true;
  }

  async function handlePick(item: OrderItem, product: OrderProduct) {
    if (!(await confirmRestock(product))) return;
    // 거래처는 보내지 않음 — 상품의 거래처(호수)로 DB 가 정함 (마이그 272). 화면엔 상품 거래처를 먼저 보여줌.
    const patch: OrderItemPatch = {
      product_id: product.id,
      product_name: product.consumer_name || product.wholesale_name || "",
      wholesale_name: product.wholesale_name || "",
      unit_price: product.effective_price || 0,
      variant_id: null,
      variant_label: "",
    };
    // 지그재그에서 온 줄 — 옵션 칸이 비워지니 원래 옵션은 메모로 남기고,
    // 고른 상품에 지그재그 상품번호를 기억해 다음 업로드부터 바로 찾게 함
    if (item.zigzag_product_no) {
      if (item.variant_label && !item.memo) patch.memo = `지그재그 옵션: ${item.variant_label}`;
      rememberZigzagNo(product.id, item.zigzag_product_no).then(err => {
        if (err) setStatusErr(`지그재그 상품번호 기억 실패: ${err}`);
      });
    }
    patchLocal(item.id, { ...patch, supplier_name: product.wholesale_supplier || item.supplier_name });
    saveAndSyncSupplier(item, patch);
  }

  function handleZigzagDone(newItems: OrderItem[], summary: string) {
    setZigzagOpen(false);
    if (newItems.length === 0) return;
    setItems(prev => [...prev, ...newItems]);
    const createdDate = kstDate(newItems[0].created_at);
    setToday(createdDate);
    setSelectedDate(createdDate);
    setDraftMsg({ text: summary });
  }

  async function handleDraftPick(product: OrderProduct) {
    if (!(await confirmRestock(product))) return;
    setDraft(d => ({
      ...EMPTY_DRAFT,
      product_id: product.id,
      product_name: product.consumer_name || product.wholesale_name || "",
      wholesale_name: product.wholesale_name || "",
      supplier_name: (product.wholesale_supplier || "").trim(),
      unit_price: product.effective_price || 0,
      quantity: d.quantity,
    }));
    setDraftMsg(null);
    focusCell(product.variants.some(v => variantLabel(v)) ? "po-draft-option" : "po-draft-quantity");
  }

  // 고른 상품의 이름을 고치면 등록 안 된 상품으로 보고 자동으로 채운 값을 비움.
  function handleDraftNameChange(text: string) {
    setDraft(d => d.product_id
      ? { ...EMPTY_DRAFT, product_name: text, quantity: d.quantity }
      : { ...d, product_name: text });
  }

  async function submitDraft() {
    if (savingDraft.current) return;
    const name = draft.product_name.trim();
    const wholesaleName = draft.wholesale_name.trim();
    if (!name && !wholesaleName) { focusCell("po-draft-name"); return; }
    // 상품을 고른 줄은 거래처를 보내지 않음 — 상품의 거래처로 DB 가 정함. 직접 적은 줄만 거래처 ID/새 거래처.
    const supplier = draft.product_id ? {} : supplierPatch(draft.supplier_name);
    if (supplier === null) { focusCell("po-draft-supplier"); return; }
    savingDraft.current = true;
    setSaving(true);
    setDraftMsg(null);
    try {
      const { item, error } = await addOrderItem(tenantId, {
        product_id: draft.product_id,
        variant_id: draft.variant_id,
        product_name: name || null,
        wholesale_name: wholesaleName || null,
        ...supplier,
        variant_label: draft.variant_label || null,
        unit_price: draft.unit_price,
        quantity: draft.quantity,
      });
      if (error || !item) { setDraftMsg({ text: `등록 실패: ${error ?? "저장된 줄을 받지 못했습니다"}`, error: true }); return; }
      setItems(prev => [...prev, item]);
      if (item.counterparty_id && item.supplier_name && !counterparties.some(c => c.id === item.counterparty_id)) {
        setCounterparties(prev => [...prev, { id: item.counterparty_id!, name: item.supplier_name! }]);
      }
      // 지난 날짜를 보다가 등록해도 방금 넣은 줄이 보이도록 오늘로 돌아옴
      const createdDate = kstDate(item.created_at);
      setToday(createdDate);
      setSelectedDate(createdDate);
      setDraft(EMPTY_DRAFT);
      // 새 거래처 묶음은 표 맨 아래에 생겨 안 보일 수 있으니 어디로 들어갔는지 알려줌
      setDraftMsg({ text: `등록됨: ${name || wholesaleName} → 거래처 ${item.supplier_name?.trim() || "미지정"}` });
      focusCell("po-draft-name");
    } catch (e) {
      setDraftMsg({ text: `등록 실패: ${e instanceof Error ? e.message : String(e)}`, error: true });
    } finally {
      savingDraft.current = false;
      setSaving(false);
    }
  }

  function handleDraftEnter(e: KeyboardEvent<HTMLElement>) {
    if (!isEnter(e)) return;
    e.preventDefault();
    submitDraft();
  }

  // 옵션 고르기 칸은 글자 조합이 없으니 한글 입력 상태(key=Process, 229)여도 Enter 로 등록.
  function handleDraftSelectEnter(e: KeyboardEvent<HTMLElement>) {
    if (e.key !== "Enter" && e.code !== "Enter" && e.code !== "NumpadEnter") return;
    e.preventDefault();
    submitDraft();
  }

  // 같은 상품 줄 복사 — 상품·도매상품명·거래처·단가·수량은 그대로, 옵션만 비운 새 줄(오늘 날짜)을 만들고
  // 옵션 칸으로 바로 이동. 입고·반품·보류·메모 같은 진행 상태는 복사하지 않음.
  async function handleCopy(item: OrderItem) {
    if (savingDraft.current) return;
    savingDraft.current = true;
    setStatusErr(null);
    try {
      const { item: copy, error } = await addOrderItem(tenantId, {
        product_id: item.product_id,
        product_name: item.product_name,
        wholesale_name: item.wholesale_name,
        supplier_name: item.supplier_name,
        variant_label: null,
        unit_price: item.unit_price ?? 0,
        quantity: item.quantity || 1,
        // 결제방식 칼럼(마이그 243)이 있을 때만 같이 복사 — 없으면 select * 에 값이 안 옴
        ...(item.payment_method ? { payment_method: item.payment_method } : {}),
      });
      if (error || !copy) { setStatusErr(`복사 실패: ${error ?? "저장된 줄을 받지 못했습니다"}`); return; }
      setItems(prev => [...prev, copy]);
      const createdDate = kstDate(copy.created_at);
      setToday(createdDate);
      setSelectedDate(createdDate);
      setDraftMsg({ text: `복사됨: ${item.product_name || item.wholesale_name || "(이름 없음)"} — 옵션을 골라 주세요` });
      focusCell(`po-${copy.id}-option`);
    } finally {
      savingDraft.current = false;
    }
  }

  async function handleDelete(item: OrderItem) {
    if (!confirm(`"${item.product_name || "(이름 없음)"}" 행을 지울까요?`)) return;
    setStatusErr(null);
    const error = await deleteOrderItem(item.id);
    if (error) { setStatusErr(`삭제 실패: ${error}`); return; }
    setItems(prev => prev.filter(i => i.id !== item.id));
  }

  // 끌어다 놓은 순서 저장 — 묶음 안 줄들이 원래 갖던 sort_order 값들을 새 순서대로 다시 나눠 줌
  // (다른 날짜·거래처 줄은 건드리지 않음, 바뀐 줄만 저장)
  async function handleReorder(section: OrderItem[], fromId: string, toId: string, after: boolean) {
    if (fromId === toId) return;
    const moving = section.find(i => i.id === fromId);
    if (!moving || !section.some(i => i.id === toId)) return;
    const rest = section.filter(i => i.id !== fromId);
    const at = rest.findIndex(i => i.id === toId) + (after ? 1 : 0);
    const ordered = [...rest.slice(0, at), moving, ...rest.slice(at)];
    const values = section.map(i => i.sort_order ?? 0).sort((a, b) => a - b);
    for (let i = 1; i < values.length; i++) if (values[i] <= values[i - 1]) values[i] = values[i - 1] + 1;
    const changes = new Map<string, number>();
    ordered.forEach((it, i) => { if (it.sort_order !== values[i]) changes.set(it.id, values[i]); });
    if (changes.size === 0) return;
    setItems(prev => prev
      .map(i => changes.has(i.id) ? { ...i, sort_order: changes.get(i.id)! } : i)
      .sort((a, b) => (a.sort_order - b.sort_order) || a.created_at.localeCompare(b.created_at)));
    setStatusErr(null);
    const now = new Date().toISOString();
    const results = await Promise.all(Array.from(changes, ([id, sort_order]) =>
      supabase.from("purchase_order_items").update({ sort_order, updated_at: now }).eq("id", id)));
    const failed = results.find(r => r.error);
    if (failed) { setStatusErr(`순서 저장 실패: ${failed.error!.message}`); loadAll(); }
  }

  // 넘어온 보류 줄을 오늘 주문으로 — 보류가 풀리고 오늘 날짜의 거래처 묶음으로 들어가 이미지 복사에 포함됨.
  // 일부만 입고된 줄은 남은 수량만 오늘 새 줄로 나뉨(원래 줄은 입고수량으로 닫힘) — DB 함수 po_move_to_today.
  async function handleMoveToToday(item: OrderItem) {
    setStatusErr(null);
    const { result, error } = await moveOrderItemToToday(item.id);
    if (error || !result) { setStatusErr(`오늘로 옮기기 실패: ${error ?? "알 수 없는 오류"}`); return; }
    const name = item.product_name || item.wholesale_name || "(이름 없음)";
    if (result.split) {
      const { data: added, error: loadErr } = await supabase.from("purchase_order_items")
        .select("*").eq("id", result.item_id).single();
      patchLocal(item.id, { quantity: result.kept_quantity ?? item.quantity, held_at: null, held_reason: null });
      if (loadErr || !added) { loadAll(); }
      else setItems(prev => [...prev, added as OrderItem]);
      setDraftMsg({ text: `남은 ${result.moved_quantity}장만 오늘 주문으로: ${name} (${kstMonthDay(item.created_at)} 주문분은 ${result.kept_quantity}장으로 마감)` });
    } else {
      patchLocal(item.id, { created_at: result.created_at, held_at: null, held_reason: null });
      setDraftMsg({ text: `오늘 주문으로 옮김: ${name} (${kstMonthDay(item.created_at)} 주문분)` });
    }
    const movedDate = kstDate(result.created_at);
    setToday(movedDate);
    setSelectedDate(movedDate);
  }

  // 반품·교환·수거·메모·보류 저장 — 실패하면 화면을 되돌리고 알려줌.
  async function saveStatus(item: OrderItem, patch: OrderItemPatch) {
    const previous = Object.fromEntries(
      Object.keys(patch).map(key => [key, item[key as keyof OrderItem] ?? null])
    ) as OrderItemPatch;
    patchLocal(item.id, patch);
    setStatusErr(null);
    const error = await updateOrderItem(item.id, patch);
    if (error) {
      patchLocal(item.id, previous);
      setStatusErr(`저장 실패: ${error}`);
      return false;
    }
    return true;
  }

  // 스타일링에서 온 샘플요청 줄 — 입고되면(입고수량 > 0) 샘플 탭에 상품으로 등록 (DB 함수 po_receive_sample, 마이그 242).
  // 이미 등록된 줄은 다시 만들지 않음.
  async function registerSampleIfReceived(item: OrderItem, received: number | null) {
    if (!item.is_sample_request || item.sample_product_id || !received || received <= 0) return;
    const { data, error } = await supabase.rpc("po_receive_sample", { p_item_id: item.id });
    if (error) { setStatusErr(`샘플 탭 등록 실패: ${error.message}`); return; }
    const res = data as { product_id: string; product_code: string; already: boolean };
    patchLocal(item.id, { sample_product_id: res.product_id, product_id: item.product_id ?? res.product_id });
    setDraftMsg({ text: `샘플 탭에 등록됨: ${res.product_code} ${item.product_name || item.wholesale_name || ""}` });
  }

  // 결제방식 — 기본 이체, 누르면 현금 ↔ 이체 (마이그 243)
  function togglePayment(item: OrderItem) {
    saveStatus(item, { payment_method: item.payment_method === "cash" ? "transfer" : "cash" });
  }

  // 보류(아직 주문 안 함)·미입고(주문했는데 안 들어옴) — 같은 버튼을 다시 누르면 해제.
  // 둘 다 held_at 을 써서 다음 날짜부터 맨 위에 계속 보임.
  function toggleHold(item: OrderItem, reason: "not_received" | null) {
    const active = !!item.held_at && (item.held_reason ?? null) === reason;
    saveStatus(item, active
      ? { held_at: null, held_reason: null }
      : { held_at: item.held_at ?? new Date().toISOString(), held_reason: reason });
  }

  // ── 거래처 품절 (마이그 274) ──
  // [품절] → 범위 고르는 창: 이 줄만 / 이 컬러 품절 / 상품 전체 품절. 품절 줄 = 끝난 줄(입고 대기·이미지에서 빠짐).
  const [soldOutFor, setSoldOutFor] = useState<OrderItem | null>(null);
  const [soldOutWaiting, setSoldOutWaiting] = useState(true);
  const [soldOutBusy, setSoldOutBusy] = useState(false);

  // 같은 범위의 다른 입고 대기 줄 수 (DB 함수와 같은 조건)
  function waitingInScope(item: OrderItem, scope: SoldOutScope): number {
    const product = products.find(p => p.id === item.product_id);
    const color = product?.variants.find(v => v.id === item.variant_id)?.color ?? null;
    const colorSkus = new Set((product?.variants ?? []).filter(v => (v.color ?? null) === color).map(v => v.id));
    return items.filter(i => {
      if (i.id === item.id || i.quantity <= (i.received_quantity ?? 0)) return false;
      if (i.held_reason === "sold_out" || (i.held_at && !i.held_reason)) return false;
      if (scope === "line") return !!item.variant_id && i.variant_id === item.variant_id;
      if (scope === "color") return !!item.variant_id && !!i.variant_id && colorSkus.has(i.variant_id);
      return !!item.product_id && i.product_id === item.product_id;
    }).length;
  }

  async function handleSoldOut(item: OrderItem, scope: SoldOutScope) {
    setSoldOutBusy(true);
    setStatusErr(null);
    const res = await markSoldOut(item.id, scope, soldOutWaiting);
    setSoldOutBusy(false);
    if (res.error) { setStatusErr(`품절 처리 실패: ${res.error}`); return; }
    setSoldOutFor(null);
    const now = new Date().toISOString();
    const ids = new Set(res.lineIds);
    setItems(prev => prev.map(i => ids.has(i.id) ? { ...i, held_at: i.held_at ?? now, held_reason: "sold_out" } : i));
    if (scope !== "line" && item.product_id) {
      setProducts(prev => prev.map(p => {
        if (p.id !== item.product_id) return p;
        if (scope === "product") return { ...p, sold_out: true };
        const color = p.variants.find(v => v.id === item.variant_id)?.color ?? null;
        return { ...p, variants: p.variants.map(v => (v.color ?? null) === color ? { ...v, sold_out: true } : v) };
      }));
    }
    const name = item.product_name || item.wholesale_name || "(이름 없음)";
    const scopeText = scope === "product" ? " · 상품 전체 품절" : scope === "color" ? ` · 컬러 품절(옵션 ${res.skusMarked}개)` : "";
    const zigzag = res.zigzagOrderNos.length > 0 ? ` · 지그재그 주문 품절취소 필요: ${res.zigzagOrderNos.join(", ")}` : "";
    setDraftMsg({ text: `품절: ${name} — ${res.lineIds.length}줄${scopeText}${zigzag}` });
  }

  async function handleReleaseSoldOut(item: OrderItem) {
    if (!confirm("이 줄의 품절 표시를 풀까요? (상품·컬러 품절은 그대로 — 다시 주문할 때 고르면 해제를 물어봅니다)")) return;
    const error = await releaseSoldOut(item.id);
    if (error) { setStatusErr(`품절 해제 실패: ${error}`); return; }
    patchLocal(item.id, { held_at: null, held_reason: null });
  }

  // 입고수량에 맞춰 미입고를 자동으로 — 주문보다 적게 들어오면 미입고(다음 날짜로 넘어감),
  // 다 들어오면 해제. 입고를 비우면 손대지 않음.
  function receivePatch(item: OrderItem, received: number | null): OrderItemPatch {
    if (received === null) return { received_quantity: null };
    // 품절 줄은 끝난 줄 — 들어온 수량만 고치고 품절 표시는 그대로
    if (item.held_reason === "sold_out") return { received_quantity: received };
    if (received < item.quantity) {
      return { received_quantity: received, held_at: item.held_at ?? new Date().toISOString(), held_reason: "not_received" };
    }
    if (item.held_reason === "not_received") return { received_quantity: received, held_at: null, held_reason: null };
    return { received_quantity: received };
  }

  function receiveMessage(item: OrderItem, received: number | null, shipped: boolean) {
    const name = item.product_name || item.wholesale_name || "(이름 없음)";
    if (received === null) return;
    if (item.held_reason === "sold_out") {
      setDraftMsg({ text: `${shipped ? "출고" : "입고"} ${received}장 (품절 줄 — 나머지는 안 들어옴): ${name}` });
    } else if (received < item.quantity) {
      setDraftMsg({ text: `${shipped ? "출고" : "입고"} ${received}장 — 미입고 ${item.quantity - received}장은 입고 대기로 남습니다: ${name}` });
    } else if (item.held_reason === "not_received") {
      setDraftMsg({ text: `입고 완료 — 미입고 해제${shipped ? " · 출고" : ""}: ${name}` });
    } else if (shipped) {
      setDraftMsg({ text: `출고: ${name} ${received}장` });
    }
  }

  // [전체입고] — 주문수량 전부 입고. 이미 다 들어온 줄에서 누르면 입고 취소(출고된 줄은 출고부터 취소).
  async function handleReceiveAll(item: OrderItem) {
    if (isFullyReceived(item)) {
      if ((item.shipped_quantity ?? 0) > 0) { setStatusErr("출고된 줄은 출고를 먼저 취소하세요"); return; }
      if ((item.removed_quantity ?? 0) > 0) { setStatusErr("거래처 반품·재고 조정이 있는 줄은 그것부터 취소하세요 (출고·반품 화면)"); return; }
      if (!confirm("입고를 취소할까요? 입고 대기로 돌아갑니다.")) return;
      await saveStatus(item, { received_quantity: null });
      return;
    }
    const ok = await saveStatus(item, receivePatch(item, item.quantity));
    if (ok) await registerSampleIfReceived(item, item.quantity);
  }

  // 입고 대기 [이 날짜 전부 입고]·[이 거래처 전부 입고] — 남은 줄을 주문수량대로.
  async function handleReceiveDate(date: string, rows: OrderItem[], supplier?: string) {
    const what = `${formatDateLabel(date)} 주문${supplier ? ` ${supplier}` : ""}`;
    if (!confirm(`${what} ${rows.length}줄을 전부 입고 처리할까요?`)) return;
    let failed = 0;
    for (const item of rows) {
      const ok = await saveStatus(item, receivePatch(item, item.quantity));
      if (ok) await registerSampleIfReceived(item, item.quantity);
      else failed += 1;
    }
    setDraftMsg(failed
      ? { text: `${rows.length - failed}줄 입고, ${failed}줄 실패`, error: true }
      : { text: `${what} ${rows.length}줄 전부 입고` });
  }

  async function handleReceivedBlur(item: OrderItem) {
    const received = item.received_quantity ?? null;
    const ok = await saveStatus(item, receivePatch(item, received));
    receiveMessage(item, received, false);
    if (ok) await registerSampleIfReceived(item, received);
  }

  // 출고는 DB 함수(po_ship)로 — 출고 기록(날짜·수량·판매/협찬)이 같이 남음. 마이그 249.
  async function shipLine(item: OrderItem, quantity: number) {
    const error = await shipItems([item.id], quantity);
    if (error) { setStatusErr(`출고 실패: ${error}`); return false; }
    patchLocal(item.id, { shipped_quantity: (item.shipped_quantity ?? 0) + quantity, shipped_at: new Date().toISOString() });
    return true;
  }

  // [즉시출고] — 입고 칸을 비워 두면 주문수량 전부 들어온 걸로 보고, 들어온 만큼 바로 출고(보유 0).
  // 이미 다 출고된 줄에서 누르면 그 줄의 출고 전부 취소.
  async function handleShipNow(item: OrderItem) {
    setStatusErr(null);
    if (isShippedOut(item)) {
      if (!confirm("이 줄의 출고를 전부 취소할까요? 보유로 돌아갑니다.")) return;
      const error = await cancelShipment({ itemId: item.id });
      if (error) { setStatusErr(`출고 취소 실패: ${error}`); return; }
      patchLocal(item.id, { shipped_quantity: 0, shipped_at: null });
      return;
    }
    const received = item.received_quantity ?? item.quantity;
    const ok = await saveStatus(item, receivePatch(item, received));
    if (!ok) return;
    const rest = received + (item.returned_quantity ?? 0) - (item.shipped_quantity ?? 0) - (item.removed_quantity ?? 0);
    if (rest > 0 && !(await shipLine(item, rest))) return;
    receiveMessage(item, received, true);
  }

  // 일부 출고된 줄의 [남은 N장 출고] — 보유로 남은 것만 추가 출고.
  async function handleShipRest(item: OrderItem) {
    const rest = stockOf(item);
    if (rest <= 0) return;
    setStatusErr(null);
    if (await shipLine(item, rest)) {
      setDraftMsg({ text: `출고: ${item.product_name || item.wholesale_name || "(이름 없음)"} 남은 ${rest}장` });
    }
  }

  function handleQuantityBlur(item: OrderItem) {
    updateOrderItem(item.id, { quantity: item.quantity ?? 0 });
  }

  // 거래처 칸 후보 = 회계 거래처 목록 (고르면 그 ID 로 저장). 상품 없는 줄에서만 씀.
  const supplierOptions = useMemo(
    () => Array.from(new Set(counterparties.map(c => c.name.trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b, "ko")),
    [counterparties]
  );

  const stockItems = useMemo(() => items.filter(item => stockOf(item) > 0), [items]);
  const stockTotal = stockItems.reduce((sum, item) => sum + stockOf(item), 0);

  // 맨 위 입력 줄에서 고른 상품이 이미 보유 중인지 — 옵션별 장수.
  const draftStock = useMemo(() => {
    const name = draft.product_name.trim();
    if (!draft.product_id && !name) return null;
    const byOption = new Map<string, number>();
    let selected: number | null = draft.variant_id ? 0 : null;
    for (const item of stockItems) {
      const same = draft.product_id ? item.product_id === draft.product_id : (item.product_name ?? "").trim() === name;
      if (!same) continue;
      const key = item.variant_label || "옵션 없음";
      byOption.set(key, (byOption.get(key) ?? 0) + stockOf(item));
      if (draft.variant_id && item.variant_id === draft.variant_id) selected = (selected ?? 0) + stockOf(item);
    }
    if (byOption.size === 0) return null;
    const total = Array.from(byOption.values()).reduce((a, b) => a + b, 0);
    const detail = Array.from(byOption.entries()).map(([k, v]) => `${k} ${v}`).join(", ");
    return { total, detail, selected };
  }, [draft.product_id, draft.product_name, draft.variant_id, stockItems]);

  // 거래처별로 묶기 — 편집 중 매 글자마다 재편성되면 안 되니(입력 중 그룹이
  // 계속 바뀌면 포커스가 튐) supplier_name 은 blur 시에만 로컬 state 갱신.
  const dayItems = useMemo(
    () => items.filter(item => kstDate(item.created_at) === selectedDate),
    [items, selectedDate]
  );
  // 이전 날짜에서 보류해 둔 줄(아직 주문 안 함) — 해제할 때까지 이후 날짜마다 맨 위에 표시.
  const carriedItems = useMemo(
    () => items.filter(item => item.held_at && !item.held_reason
      && kstDate(item.created_at) < selectedDate
      && kstDate(item.held_at) <= selectedDate),
    [items, selectedDate]
  );
  // 입고 대기 — 이전 날짜 주문 중 아직 다 안 들어온 줄. ◀ 로 주문일을 찾아가지 않고 여기서 입고.
  // 주문일별로 묶고, 입고를 한 번이라도 적었거나 [미입고] 표시한 날짜만 처음부터 펼침.
  const waitingByDate = useMemo(() => {
    const map = new Map<string, OrderItem[]>();
    for (const item of items) {
      const date = kstDate(item.created_at);
      if (date >= selectedDate || item.quantity <= 0 || (item.held_at && !item.held_reason)) continue;
      if (item.held_reason === "sold_out") continue; // 거래처 품절 = 끝난 줄
      if ((item.received_quantity ?? 0) >= item.quantity) continue;
      if (!map.has(date)) map.set(date, []);
      map.get(date)!.push(item);
    }
    // 날짜 안에서 거래처(가나다, 미지정은 맨 뒤) → 같은 상품끼리 모아서(상품은 처음 적은 순서) — 영수증과 대조하기 쉽게
    return Array.from(map.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([date, rows]) => [date, groupWaitingRows(rows)] as const);
  }, [items, selectedDate]);
  const waitingCount = waitingByDate.reduce((sum, [, sups]) => sum + sups.reduce((s, [, rows]) => s + rows.length, 0), 0);
  const [waitOpen, setWaitOpen] = useState<Record<string, boolean>>({});
  function isWaitOpen(date: string, rows: OrderItem[]) {
    return waitOpen[date] ?? rows.some(i => i.received_quantity != null || i.held_reason === "not_received");
  }
  const groups = useMemo(() => {
    const map = new Map<string, OrderItem[]>();
    for (const item of dayItems) {
      const key = (item.supplier_name || "").trim() || "미지정";
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(item);
    }
    return Array.from(map.entries());
  }, [dayItems]);

  // ◀ ▶ 는 주문이 있는 날짜끼리만 이동 — 오늘은 비어 있어도 항상 포함.
  const dates = useMemo(
    () => Array.from(new Set([...items.map(item => kstDate(item.created_at)), today])).sort(),
    [items, today]
  );
  const dateIndex = dates.indexOf(selectedDate);
  const prevDate = dateIndex > 0 ? dates[dateIndex - 1] : null;
  const nextDate = dateIndex >= 0 && dateIndex < dates.length - 1 ? dates[dateIndex + 1] : null;

  // 옵션 라벨("연밤 / FREE")을 상품 옵션과 대조해 사입옵션·사이즈 칸으로 나눔.
  // 직접 입력한 옵션은 나눌 수 없어 사입옵션 칸에 그대로 표시.
  function toImageRow(item: OrderItem): OrderImageRow {
    const label = item.variant_label ?? "";
    const variants = products.find(p => p.id === item.product_id)?.variants ?? [];
    const variant = item.variant_id ? variants.find(v => v.id === item.variant_id) : variants.find(v => variantLabel(v) === label);
    return {
      name: item.wholesale_name || item.product_name || "",
      option: variant ? [variant.color, variant.option3].filter(Boolean).join(" / ") : label,
      size: variant?.size ?? "",
      supplier: item.supplier_name ?? "",
      quantity: item.quantity,
      sample: !!item.is_sample_request,
    };
  }

  // 클릭 직후 동기로 복사를 시작해야 브라우저가 사용자 동작으로 인정함 (await 전에 렌더 시작).
  async function handleCopyImage(supplier: string, rows: OrderItem[]) {
    const targets = rows.filter(isOrderable);
    if (targets.length === 0) return;
    const excluded = rows.filter(i => i.held_at).length;
    const store = storeName || companyName;
    const company = companyName.replace(/^\(주\)\s*/, "주식회사 ");
    const image = renderOrderImage(`${store}/주문`, store === companyName ? "" : `(${company})`, targets.map(toImageRow));
    const noOption = targets.filter(i => !i.variant_label).length;
    let status: { supplier: string; text: string; error?: boolean };
    try {
      const result = await copyOrderImage(image, `${sanitizeFilename(`${store}_주문_${supplier}`)}.png`);
      const base = result === "copied" ? `복사됨 ${targets.length}줄 — 카톡에 붙여넣으세요` : `복사가 막혀 파일로 내려받았습니다 (${targets.length}줄)`;
      const notes = [
        noOption > 0 ? `옵션 없는 줄 ${noOption}개` : "",
        excluded > 0 ? `보류·미입고·품절 ${excluded}줄 제외` : "",
      ].filter(Boolean);
      status = { supplier, text: [base, ...notes].join(" · ") };
    } catch (e) {
      status = { supplier, text: `이미지 복사 실패: ${e instanceof Error ? e.message : String(e)}`, error: true };
    }
    setCopyStatus(status);
    if (copyStatusTimer.current) clearTimeout(copyStatusTimer.current);
    copyStatusTimer.current = setTimeout(() => setCopyStatus(null), 4000);
  }

  function renderDraftRow() {
    // 옵션 = 그 상품의 SKU 목록 (값은 SKU id, 글자는 표시용)
    const options = (products.find(p => p.id === draft.product_id)?.variants ?? [])
      .map(v => ({ id: v.id, label: variantLabel(v), soldOut: !!v.sold_out })).filter(o => o.label);
    return (
      <tr className="bg-gray-50 border-b border-gray-300">
        <td className={ws.td + " text-center"}>
          <button type="button" disabled={saving} onClick={submitDraft} title="이 줄 등록 (Enter)"
            className={ws.btn + tone.primary + " w-full"}>
            {saving ? "저장 중" : "등록"}
          </button>
        </td>
        <td className={ws.td}>
          <ProductPickerCombobox
            id="po-draft-name"
            products={products}
            value={draft.product_name}
            onTextChange={handleDraftNameChange}
            onPick={handleDraftPick}
            onKeyDownNav={handleDraftEnter}
            inputClassName={ws.input}
          />
          {draftStock && (
            <div className="px-1 pt-1 text-sm font-semibold text-emerald-800" title={`보유: ${draftStock.detail}`}>
              {draftStock.selected === null
                ? `보유 ${draftStock.total}장 (${draftStock.detail})`
                : draftStock.selected > 0
                  ? `이 옵션 보유 ${draftStock.selected}장`
                  : `이 옵션 보유 없음 (다른 옵션 ${draftStock.total}장)`}
            </div>
          )}
        </td>
        <td className={ws.td}>
          <ProductPickerCombobox
            field="wholesale"
            products={products}
            value={draft.wholesale_name}
            onTextChange={text => setDraft(d => ({ ...d, wholesale_name: text }))}
            onPick={handleDraftPick}
            onKeyDownNav={handleDraftEnter}
            inputClassName={ws.input}
          />
        </td>
        <td className={ws.td}>
          {draft.product_id ? (
            // 상품을 고르면 거래처는 상품의 거래처 (바꾸려면 상품 화면에서) — 마이그 272
            <div className={ws.input + " flex items-center text-gray-700 bg-gray-50"} title="상품의 거래처 — 바꾸려면 상품 화면에서">
              {draft.supplier_name || "-"}
            </div>
          ) : (
            <SuggestInput id="po-draft-supplier" value={draft.supplier_name} placeholder="거래처" options={supplierOptions}
              onChange={text => setDraft(d => ({ ...d, supplier_name: text }))}
              onKeyDownNav={handleDraftEnter}
              className={ws.input} />
          )}
        </td>
        <td className={ws.td}>
          {options.length > 0 ? (
            <select id="po-draft-option" value={draft.variant_id ?? ""}
              onChange={async e => {
                const picked = options.find(o => o.id === e.target.value);
                const product = products.find(p => p.id === draft.product_id);
                if (picked?.soldOut && product && !(await confirmRestock(product, picked.id))) return;
                setDraft(d => ({ ...d, variant_id: picked?.id ?? null, variant_label: picked?.label ?? "" }));
              }}
              onKeyDown={handleDraftSelectEnter}
              className={ws.input}>
              <option value="">선택</option>
              {options.map(o => <option key={o.id} value={o.id}>{o.label}{o.soldOut ? " (품절)" : ""}</option>)}
            </select>
          ) : (
            <input id="po-draft-option" value={draft.variant_label} placeholder="옵션"
              onChange={e => setDraft(d => ({ ...d, variant_label: e.target.value }))}
              onKeyDown={handleDraftEnter}
              className={ws.input} />
          )}
        </td>
        <td className={ws.td}>
          <input id="po-draft-quantity" value={formatComma(draft.quantity)} placeholder="0" inputMode="numeric"
            onFocus={e => e.target.select()}
            onChange={e => setDraft(d => ({ ...d, quantity: Number(parseDigits(e.target.value) || "0") }))}
            onKeyDown={handleDraftEnter}
            className={ws.inputNum} />
        </td>
        <td className={ws.td}>
          <input value={formatComma(draft.unit_price)} placeholder="0" inputMode="numeric"
            onChange={e => setDraft(d => ({ ...d, unit_price: Number(parseDigits(e.target.value) || "0") }))}
            onKeyDown={handleDraftEnter}
            className={ws.inputNum} />
        </td>
        <td className={ws.td + " px-2 " + ws.num}>{formatComma(draft.unit_price * draft.quantity)}</td>
        <td colSpan={5} className={ws.td + " " + ws.sub}>Enter 또는 [등록] → 오늘 날짜로 등록</td>
      </tr>
    );
  }

  // section = 같은 묶음의 줄들 (rows.map(renderRow) 의 세 번째 인자) — 끌어다 놓기 범위
  function renderRow(item: OrderItem, _index?: number, section?: OrderItem[]) {
    const product = products.find(p => p.id === item.product_id);
    const variants = product?.variants ?? [];
    const options = variants.map(v => ({ id: v.id, label: variantLabel(v), soldOut: !!v.sold_out })).filter(o => o.label);
    // SKU 연결이 안 된 옛 줄(옵션 글자만 있음) — 글자를 회색으로 보여주고 SKU 를 고르게 함
    const unlinkedLabel = !item.variant_id && item.variant_label ? item.variant_label : null;
    const subtotal = (item.unit_price || 0) * (item.quantity || 0);
    const createdDate = kstDate(item.created_at);
    const isHold = !!item.held_at && !item.held_reason;
    const isNotReceived = !!item.held_at && item.held_reason === "not_received";
    const isSoldOut = item.held_reason === "sold_out";   // 거래처 품절 = 끝난 줄 (마이그 274)
    // 보류(아직 주문 안 함) 줄은 입고를 적을 일이 없음.
    const canReceive = item.quantity > 0 && !isHold;
    const received = item.received_quantity ?? 0;
    const fully = isFullyReceived(item);
    const stock = stockOf(item);

    return (
      <tr key={item.id}
        onDragOver={e => {
          if (!dragId || !section?.some(i => i.id === dragId)) return; // 다른 묶음으로는 못 옮김
          e.preventDefault();
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          const after = e.clientY > r.top + r.height / 2;
          if (dropAt?.id !== item.id || dropAt.after !== after) setDropAt({ id: item.id, after });
        }}
        onDrop={e => {
          e.preventDefault();
          e.stopPropagation();
          if (dragId && section && dropAt?.id === item.id) handleReorder(section, dragId, item.id, dropAt.after);
          setDragId(null); setDropAt(null);
        }}
        className={ws.tr + (isHold ? " bg-amber-50" : isNotReceived ? " bg-orange-50/60" : isSoldOut ? " bg-red-50/70" : "")
          + (dragId === item.id ? " opacity-40" : "")
          + (dropAt?.id === item.id && dragId !== item.id
            ? (dropAt.after ? " shadow-[inset_0_-2px_0_0_#000]" : " shadow-[inset_0_2px_0_0_#000]") : "")}>
        <td className={ws.td + " whitespace-nowrap"}>
          <div className="flex items-center gap-0.5">
            {section && section.length > 1 ? (
              <span draggable title="끌어서 순서 바꾸기 (같은 거래처 안에서)"
                onDragStart={e => {
                  e.stopPropagation(); // 시트 전체의 끌기 막기(글자 끌기 방지)보다 먼저 처리
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("application/x-po-row", item.id);
                  const tr = e.currentTarget.closest("tr");
                  if (tr) e.dataTransfer.setDragImage(tr, 10, 10);
                  setDragId(item.id);
                }}
                onDragEnd={() => { setDragId(null); setDropAt(null); }}
                className="w-3 text-base text-gray-400 hover:text-black cursor-grab active:cursor-grabbing select-none">⠿</span>
            ) : <span className="w-3" />}
            <button type="button" onClick={() => handleCopy(item)} aria-label="이 줄 복사"
              className={ws.btnIcon + " hover:border-black hover:text-black"}
              title="이 줄 복사 (옵션만 바꿔서 새로 주문)">⧉</button>
            <button type="button" onClick={() => handleDelete(item)} aria-label="이 줄 삭제"
              className={ws.btnIcon + " text-2xl hover:border-red-600 hover:text-red-600"}
              title="이 행 삭제">×</button>
          </div>
        </td>
        <td className={ws.td}>
          <ProductPickerCombobox
            id={`po-${item.id}-name`}
            products={products}
            value={item.product_name ?? ""}
            onTextChange={text => patchLocal(item.id, { product_name: text })}
            onPick={product => handlePick(item, product)}
            onBlurCommit={() => updateOrderItem(item.id, { product_name: item.product_name })}
            inputClassName={ws.input}
          />
          {(item.is_sample_request || createdDate !== selectedDate) && (
            <div className="flex items-center gap-1.5 pt-1">
              {item.is_sample_request && (
                <span className={badge.base + (item.sample_product_id ? badge.done : badge.warn)}
                  title={item.sample_product_id ? "입고되어 샘플 탭에 등록됨" : "스타일링에서 온 샘플요청 — 입고하면 샘플 탭에 자동 등록"}>
                  {item.sample_product_id ? "샘플 등록됨" : "샘플요청"}
                </span>
              )}
              {createdDate !== selectedDate && (
                <span className={ws.sub}>{kstMonthDay(item.created_at)} 주문</span>
              )}
            </div>
          )}
        </td>
        <td className={ws.td}>
          <ProductPickerCombobox
            field="wholesale"
            products={products}
            value={item.wholesale_name ?? ""}
            onTextChange={text => patchLocal(item.id, { wholesale_name: text })}
            onPick={product => handlePick(item, product)}
            onBlurCommit={() => updateOrderItem(item.id, { wholesale_name: item.wholesale_name || null })}
            inputClassName={ws.input}
          />
        </td>
        <td className={ws.td}>
          {item.product_id ? (
            // 상품이 있는 줄 = 상품의 거래처(호수)로 DB 가 정함 — 마이그 272
            <div className={ws.input + " flex items-center truncate text-gray-700 bg-gray-50"} title="상품의 거래처 — 바꾸려면 상품 화면에서">
              {item.supplier_name || "-"}
            </div>
          ) : (
            <SuggestInput value={item.supplier_name ?? ""} placeholder="거래처" options={supplierOptions}
              onCommit={v => {
                const patch = supplierPatch(v);
                if (!patch) { patchLocal(item.id, { supplier_name: item.supplier_name }); return; }
                patchLocal(item.id, { supplier_name: v.trim() || null });
                saveAndSyncSupplier(item, patch);
              }}
              className={ws.input} />
          )}
        </td>
        <td className={ws.td}>
          {options.length > 0 ? (
            <select id={`po-${item.id}-option`} value={item.variant_id ?? (unlinkedLabel ? "__unlinked" : "")}
              title={unlinkedLabel ? `SKU 연결 안 됨 — 옵션을 다시 골라 주세요 (적힌 글자: ${unlinkedLabel})` : undefined}
              onChange={async e => {
                const picked = options.find(o => o.id === e.target.value);
                // 품절 SKU 로 바꾸면 재입고를 물음 (품절 처리된 줄 자체는 묻지 않음)
                if (picked?.soldOut && product && !isSoldOut && !(await confirmRestock(product, picked.id))) return;
                const patch = { variant_id: picked?.id ?? null, variant_label: picked?.label ?? null };
                saveStatus(item, patch);
              }}
              className={ws.input + (unlinkedLabel ? " text-orange-700" : "")}>
              <option value="">선택</option>
              {unlinkedLabel && <option value="__unlinked" disabled>{unlinkedLabel} (연결 안 됨)</option>}
              {options.map(o => <option key={o.id} value={o.id}>{o.label}{o.soldOut ? " (품절)" : ""}</option>)}
            </select>
          ) : (
            <input id={`po-${item.id}-option`} defaultValue={item.variant_label ?? ""} placeholder="옵션"
              onKeyDown={blurOnEnter}
              onBlur={e => { const v = e.target.value; patchLocal(item.id, { variant_label: v }); updateOrderItem(item.id, { variant_label: v || null }); }}
              className={ws.input} />
          )}
        </td>
        <td className={ws.td}>
          <input value={formatComma(item.quantity ?? "")} placeholder="0" inputMode="numeric"
            onFocus={e => e.target.select()}
            onChange={e => patchLocal(item.id, { quantity: Number(parseDigits(e.target.value) || "0") })}
            onKeyDown={blurOnEnter}
            onBlur={() => handleQuantityBlur(item)}
            className={ws.inputNum} />
        </td>
        <td className={ws.td}>
          <input value={formatComma(item.unit_price ?? "")} placeholder="0" inputMode="numeric"
            onChange={e => patchLocal(item.id, { unit_price: Number(parseDigits(e.target.value) || "0") })}
            onKeyDown={blurOnEnter}
            onBlur={() => updateOrderItem(item.id, { unit_price: item.unit_price ?? 0 })}
            className={ws.inputNum} />
        </td>
        <td className={ws.td + " px-2 " + ws.num}>{formatComma(subtotal)}</td>
        <td className={ws.td + " text-center"}>
          {item.payment_method ? (
            <>
              <button type="button" onClick={() => togglePayment(item)}
                title="결제 — 이체(기본) ↔ 대납(사입삼촌 예치금에서 대신 결제, 부가세 없음)"
                className={ws.btn + (item.payment_method === "cash" ? tone.proxy : tone.off) + " w-full px-0"}>
                {item.payment_method === "cash" ? "대납" : "이체"}
              </button>
              {item.payment_method === "cash" && subtotal > 30000 && (
                <div className={badge.base + badge.warn + " mt-1"} title="3만원 넘는 대납은 적격증빙이 없으면 가산세 대상일 수 있습니다">증빙 확인</div>
              )}
            </>
          ) : (
            <span className={ws.empty} title="결제방식 칸 준비 중 (마이그 243 적용 필요)">-</span>
          )}
        </td>
        <td className={ws.td}>
          <div className="flex flex-col items-stretch gap-1">
            {!isSoldOut && (
              <button type="button" onClick={() => toggleHold(item, null)}
                title={isHold ? "누르면 보류 해제" : "아직 주문 안 함 — 해제할 때까지 다음 날짜에도 계속 보입니다"}
                className={ws.btn + (isHold ? tone.hold : tone.off)}>
                {isHold ? "보류중" : "보류"}
              </button>
            )}
            {isSoldOut ? (
              <button type="button" onClick={() => handleReleaseSoldOut(item)}
                title="거래처 품절로 끝난 줄 — 누르면 이 줄 품절 표시 해제"
                className={ws.btn + tone.danger}>품절됨</button>
            ) : !isHold && !isFullyReceived(item) && item.quantity > 0 && (
              <button type="button" onClick={() => { setSoldOutWaiting(true); setSoldOutFor(item); }}
                title="거래처가 품절이라 안 들어옴 — 이 줄을 끝내고 상품·컬러 품절 처리"
                className={ws.btn + tone.off}>품절</button>
            )}
            {item.held_at && !isSoldOut && createdDate < selectedDate && (
              <button type="button" onClick={() => handleMoveToToday(item)}
                title={received > 0 && received < item.quantity
                  ? `안 들어온 ${item.quantity - received}장만 오늘 주문으로 (원래 줄은 ${received}장으로 마감)`
                  : "보류를 풀고 오늘 주문으로 옮깁니다 (이미지 복사에 포함)"}
                className={ws.btn + tone.normal}>오늘로</button>
            )}
          </div>
        </td>
        <td className={ws.td + " border-l border-gray-200"}>
          {canReceive ? (
            <div className="flex items-center gap-1">
              <input value={item.received_quantity == null ? "" : formatComma(item.received_quantity)} placeholder="-"
                inputMode="numeric" aria-label="입고수량"
                title="지금까지 들어온 총수량 — 일부만 왔으면 그 숫자만 적으세요 (남은 수량은 입고 대기로 계속 보임)"
                onFocus={e => e.target.select()}
                onChange={e => { const d = parseDigits(e.target.value); patchLocal(item.id, { received_quantity: d ? Number(d) : null }); }}
                onKeyDown={blurOnEnter}
                onBlur={() => handleReceivedBlur(item)}
                className={ws.inputNum.replace("w-full", "w-11 shrink-0").replace("text-black", item.received_quantity == null ? "text-black" : fully ? "text-emerald-700" : "text-orange-700")} />
              {!(isSoldOut && !fully) && <button type="button" onClick={() => handleReceiveAll(item)}
                title={fully ? "다 들어옴 — 누르면 입고 취소" : "주문수량 전부 입고"}
                className={ws.btn + (fully ? tone.done : tone.normal)}>
                {fully ? "✓ 입고완료" : "전체입고"}
              </button>}
              {!fully && !isSoldOut && (
                <button type="button" onClick={() => toggleHold(item, "not_received")}
                  title={isNotReceived ? "누르면 미입고 표시 해제" : "확인했는데 안 들어옴 — 표시만 (입고 대기에는 원래 계속 보임)"}
                  className={ws.btn + (isNotReceived ? tone.short : tone.off)}>
                  {/* 일부만 들어온 줄은 안 들어온 수량을 버튼 안에 */}
                  {received > 0 ? `미입고 ${item.quantity - received}장` : "미입고"}
                </button>
              )}
            </div>
          ) : (
            <span className={"block px-2 " + ws.empty}>-</span>
          )}
        </td>
        <td className={ws.td}>
          {item.is_sample_request ? (
            <span className={ws.sub} title="샘플은 빌린 물건이라 출고·재고가 아닙니다 — 반납은 샘플 탭">샘플 (출고 없음)</span>
          ) : canReceive ? (
            (item.shipped_quantity ?? 0) > 0 && stock > 0 ? (
              // 일부 출고 — 나간 수량·남은 수량을 보여주고, 버튼은 남은 것만 출고
              <div className="flex flex-col items-start gap-1">
                <span className="text-xs font-semibold tabular-nums" title={item.shipped_at ? `마지막 출고 ${kstMonthDay(item.shipped_at)}` : undefined}>
                  <span className="text-emerald-800">{item.shipped_quantity} 출고</span>
                  <span className="text-gray-500"> · </span>
                  <span className="text-orange-700">{stock} 남음</span>
                </span>
                <button type="button" onClick={() => handleShipRest(item)}
                  title="보유로 남은 수량을 전부 출고"
                  className={ws.btn + tone.normal}>
                  남은 {stock}장 출고
                </button>
              </div>
            ) : (
              <button type="button" onClick={() => handleShipNow(item)}
                title={isShippedOut(item) ? `${item.shipped_at ? kstMonthDay(item.shipped_at) + " " : ""}출고 — 누르면 출고 취소` : "들어온 만큼 바로 출고 (입고 칸이 비었으면 주문수량 전부)"}
                className={ws.btn + (isShippedOut(item) ? tone.done : tone.normal)}>
                {isShippedOut(item) ? "✓ 출고됨" : "즉시출고"}
              </button>
            )
          ) : (
            <span className={"px-2 " + ws.empty}>-</span>
          )}
        </td>
        <td className={ws.td}>
          <input defaultValue={item.memo ?? ""} placeholder="메모" title={item.memo ?? undefined}
            onKeyDown={blurOnEnter}
            onBlur={e => { const v = e.target.value.trim(); if (v !== (item.memo ?? "")) saveStatus(item, { memo: v || null }); }}
            className={ws.input} />
        </td>
      </tr>
    );
  }

  // 칸 글자를 끌면 브라우저가 옆 칸(단가 등)에 옮겨 넣음 — 이 시트에선 끌어다 놓기 자체를 막음.
  return (
    <div className={styles.cardSm} onDragStart={e => e.preventDefault()} onDrop={e => e.preventDefault()}>
      {/* 위쪽 바 — 날짜 / 숫자 요약 / 다른 화면·엑셀 */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-1.5">
          <button type="button" disabled={!prevDate} onClick={() => prevDate && setSelectedDate(prevDate)}
            title="이전 주문 날짜" aria-label="이전 주문 날짜" className={ws.btnBar + tone.normal + " w-10 px-0"}>◀</button>
          <span className="min-w-[130px] text-center text-base font-bold text-black whitespace-nowrap">{formatDateLabel(selectedDate)}</span>
          <button type="button" disabled={!nextDate} onClick={() => nextDate && setSelectedDate(nextDate)}
            title="다음 주문 날짜" aria-label="다음 주문 날짜" className={ws.btnBar + tone.normal + " w-10 px-0"}>▶</button>
          <button type="button" disabled={selectedDate === today} onClick={() => setSelectedDate(today)}
            className={ws.btnBar + tone.off}>오늘</button>
        </div>
        <div className="flex items-center gap-2 text-sm text-gray-700">
          <span>이 날 <b className="text-black tabular-nums">{dayItems.length}</b>줄</span>
          {waitingCount > 0 && <span className={badge.base + badge.short}>입고 대기 {waitingCount}줄</span>}
          {carriedItems.length > 0 && <span className={badge.base + badge.hold}>넘어온 보류 {carriedItems.length}줄</span>}
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Link href="/shipping"
            title="들어온 물건 출고·협찬, 고객 반품·교환은 출고·반품 화면에서"
            className={ws.btnBar + tone.normal}>
            출고·반품 (보유 {stockTotal}장) →
          </Link>
          <button type="button" onClick={() => setZigzagOpen(true)}
            title="지그재그 배송준비중 주문 엑셀을 올리면 상품을 찾아 오늘 주문서로 만듭니다 (못 찾은 건 거래처: 미분류)"
            className={ws.btnBar + tone.normal}>
            지그재그 엑셀
          </button>
          <Link href="/accounting"
            title="입고된 물건값은 회계 탭 출금의 상품매입에 쌓입니다 — 날짜 위 [엑셀]로 그날 대량이체 파일"
            className={ws.btnBar + tone.normal}>
            이체 (회계) →
          </Link>
        </div>
      </div>
      {/* 알림 줄 — 높이를 미리 잡아 둬서 글이 떠도 표가 밀리지 않음 */}
      <div className="min-h-[24px] py-1 text-sm">
        {statusErr && <span role="alert" className="mr-3 font-medium text-red-700">{statusErr}</span>}
        {draftMsg && <span role="status" className={draftMsg.error ? "font-medium text-red-700" : "text-emerald-800"}>{draftMsg.text}</span>}
      </div>
      {loading ? (
        <div className={ws.sub}>불러오는 중…</div>
      ) : (
        // 표 안에서 스크롤 — 머리줄(칸 이름)이 위에 붙어 있도록
        <div className="overflow-auto max-h-[calc(100vh-190px)] border border-gray-300 rounded-lg">
          {/* 칸 폭 고정 — 버튼·글자가 바뀌어도 숫자 칸 위치가 흔들리지 않게. 메모만 남는 폭을 씀 */}
          <table className={ws.table + " min-w-[1300px]"}>
            <colgroup>
              <col className="w-[76px]" />{/* 관리 */}
              <col className="w-[150px]" />{/* 상품명 */}
              <col className="w-[140px]" />{/* 도매상품명 */}
              <col className="w-[88px]" />{/* 거래처 */}
              <col className="w-[100px]" />{/* 옵션 */}
              <col className="w-[48px]" />{/* 수량 */}
              <col className="w-[72px]" />{/* 단가 */}
              <col className="w-[76px]" />{/* 소계 */}
              <col className="w-[52px]" />{/* 결제 */}
              <col className="w-[72px]" />{/* 보류·품절 */}
              <col className="w-[188px]" />{/* 입고 */}
              <col className="w-[108px]" />{/* 출고 */}
              <col />{/* 메모 — 남는 폭 전부 (넓은 화면에선 1/3 이상) */}
            </colgroup>
            <thead>
              <tr>
                <th className={ws.th + " text-center"}>관리</th>
                <th className={ws.th + " text-left"}>상품명</th>
                <th className={ws.th + " text-left"}>도매상품명</th>
                <th className={ws.th + " text-left"}>거래처</th>
                <th className={ws.th + " text-left"}>옵션</th>
                <th className={ws.th + " text-right"}>수량</th>
                <th className={ws.th + " text-right"}>단가</th>
                <th className={ws.th + " text-right"}>소계</th>
                <th className={ws.th + " text-center"}>결제</th>
                <th className={ws.th + " text-left"}>보류·품절</th>
                <th className={ws.th + " text-left border-l border-l-gray-200"}>입고</th>
                <th className={ws.th + " text-left"}>출고</th>
                <th className={ws.th + " text-left"}>메모</th>
              </tr>
            </thead>
            <tbody>
              {renderDraftRow()}
              {waitingByDate.length > 0 && (
                <tr>
                  <td colSpan={13} className={ws.groupRow + " bg-sky-50 border-t border-sky-200"}>
                    <span className={ws.groupTitle}>입고 대기</span>
                    <span className={ws.sub + " ml-2"}>이전 날짜 주문 중 아직 다 안 들어온 것 {waitingCount}줄</span>
                  </td>
                </tr>
              )}
              {waitingByDate.map(([date, sups]) => {
                const rows = sups.flatMap(([, list]) => list);
                const open = isWaitOpen(date, rows);
                return (
                  <Fragment key={`wait-${date}`}>
                    <tr>
                      <td colSpan={13} className="px-2 py-1.5 bg-sky-50/50 border-t border-sky-100">
                        <div className="flex items-center gap-2">
                          <button type="button" onClick={() => setWaitOpen(prev => ({ ...prev, [date]: !open }))}
                            aria-expanded={open}
                            className={ws.btn + tone.off + " min-w-[170px] justify-start"}>
                            {open ? "▼" : "▶"}&nbsp; {formatDateLabel(date)} 주문 <b className="ml-1 tabular-nums">{rows.length}</b>줄
                          </button>
                          <button type="button" onClick={() => handleReceiveDate(date, rows)}
                            title="이 날짜 주문 중 남은 줄을 주문수량대로 전부 입고"
                            className={ws.btn + tone.normal}>이 날짜 전부 입고</button>
                        </div>
                      </td>
                    </tr>
                    {open && sups.map(([supplier, list]) => (
                      <Fragment key={`wait-${date}-${supplier}`}>
                        <tr>
                          <td colSpan={13} className="px-2 py-1 pl-8 bg-white border-t border-sky-100">
                            <div className="flex items-center gap-3">
                              <span className={ws.groupTitle}>{supplier}</span>
                              <span className={ws.sub + " tabular-nums"}>{list.length}줄</span>
                              <button type="button" onClick={() => handleReceiveDate(date, list, supplier)}
                                title="이 날짜 이 거래처 주문 중 남은 줄을 주문수량대로 전부 입고"
                                className={ws.btn + tone.off}>이 거래처 전부 입고</button>
                            </div>
                          </td>
                        </tr>
                        {list.map((item, i) => renderRow(item, i, list))}
                      </Fragment>
                    ))}
                  </Fragment>
                );
              })}
              {carriedItems.length > 0 && (
                <>
                  <tr>
                    <td colSpan={13} className={ws.groupRow + " bg-amber-50 border-t border-amber-200"}>
                      <span className={ws.groupTitle}>보류</span>
                      <span className={ws.sub + " ml-2"}>이전 날짜에서 넘어온, 아직 주문 안 한 줄</span>
                    </td>
                  </tr>
                  {carriedItems.map(renderRow)}
                </>
              )}
              {groups.map(([supplier, rows]) => {
                const copyable = rows.filter(isOrderable).length;
                return (
                  <Fragment key={supplier}>
                    <tr>
                      <td colSpan={13} className={ws.groupRow + " bg-gray-50 border-t border-gray-200"}>
                        <div className="flex items-center gap-3">
                          <span className={ws.groupTitle}>{supplier}</span>
                          <span className={ws.sub + " tabular-nums"}>{rows.length}줄</span>
                          <button type="button" disabled={copyable === 0}
                            onClick={() => handleCopyImage(supplier, rows)}
                            title={copyable === 0 ? "복사할 줄이 없습니다 (수량 없음 또는 보류·미입고·품절)" : "수량이 있는 줄만 이미지로 복사 (단가·메모 제외, 보류·미입고·품절 줄 제외)"}
                            className={ws.btn + tone.normal}>
                            이미지 복사
                          </button>
                          {copyStatus?.supplier === supplier && (
                            <span role="status" className={"text-sm " + (copyStatus.error ? "font-medium text-red-700" : "text-emerald-800")}>{copyStatus.text}</span>
                          )}
                        </div>
                      </td>
                    </tr>
                    {rows.map(renderRow)}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {soldOutFor && (() => {
        const item = soldOutFor;
        const product = products.find(p => p.id === item.product_id);
        const variant = product?.variants.find(v => v.id === item.variant_id);
        const received = item.received_quantity ?? 0;
        const choices: { scope: SoldOutScope; label: string; desc: string; ok: boolean; why?: string }[] = [
          { scope: "line", label: "이 줄만", desc: "이번 주문만 품절 — 상품은 계속 주문 가능", ok: true },
          { scope: "color", label: `이 컬러 품절${variant?.color ? ` (${variant.color})` : ""}`, desc: "같은 컬러 옵션 전부 품절 표시", ok: !!item.variant_id, why: "옵션(SKU)을 먼저 고르세요" },
          { scope: "product", label: "상품 전체 품절", desc: "상품 자체를 품절 — 주문서 검색에서 맨 뒤 (품절)", ok: !!item.product_id, why: "상품이 연결되지 않은 줄" },
        ];
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30" onClick={() => !soldOutBusy && setSoldOutFor(null)}>
            <div className="w-[420px] rounded-lg bg-white p-4 shadow-xl" onClick={e => e.stopPropagation()}>
              <div className="text-base font-bold text-black">거래처 품절</div>
              <div className="mt-1 text-sm text-gray-700">
                {item.product_name || item.wholesale_name || "(이름 없음)"}{item.variant_label ? ` · ${item.variant_label}` : ""} — 주문 {item.quantity}장
                {received > 0 && <span className="text-orange-700"> (들어온 {received}장까지로 끝남)</span>}
              </div>
              <div className="mt-3 flex flex-col gap-2">
                {choices.map(c => {
                  const n = c.ok ? waitingInScope(item, c.scope) : 0;
                  return (
                    <button key={c.scope} type="button" disabled={!c.ok || soldOutBusy} onClick={() => handleSoldOut(item, c.scope)}
                      title={c.ok ? undefined : c.why}
                      className={ws.btn + tone.normal + " h-auto flex-col items-start py-2 text-left"}>
                      <span className="text-sm font-semibold">{c.label}</span>
                      <span className="text-xs text-gray-600 font-normal">
                        {c.ok ? c.desc : c.why}{c.ok && soldOutWaiting && n > 0 ? ` · 다른 입고 대기 ${n}줄도 품절` : ""}
                      </span>
                    </button>
                  );
                })}
              </div>
              <label className="mt-3 flex items-center gap-2 text-sm text-gray-800">
                <input type="checkbox" checked={soldOutWaiting} onChange={e => setSoldOutWaiting(e.target.checked)} />
                같은 범위의 다른 입고 대기 줄도 품절로 끝내기
              </label>
              <div className="mt-3 flex justify-end">
                <button type="button" disabled={soldOutBusy} onClick={() => setSoldOutFor(null)} className={ws.btn + tone.off}>닫기</button>
              </div>
            </div>
          </div>
        );
      })()}
      {zigzagOpen && (
        <ZigzagImportModal tenantId={tenantId} existingOrderNos={zigzagOrderNos}
          onClose={() => setZigzagOpen(false)} onDone={handleZigzagDone} />
      )}
    </div>
  );
}
