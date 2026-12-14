"use client";

// 주문(사입 발주) 시트 — 엑셀형 표. 상품명 고르면 도매상품명/거래처/단가/옵션이
// products 에서 자동 채워짐(스냅샷, 라이브 조인 아님) — 수량만 사용자가 입력.
// 거래처별로 묶어서 보여줌 — [이미지 복사]로 그 거래처 발주서를 카톡 등으로 수동 전송하는
// 용도(정식 발주 제출(order_notes)과는 별개, 가벼운 개인 시트). 마이그 231.
// 등록은 샘플 등록처럼 맨 위 입력 줄에서 — Enter 로 저장하면 거래처 묶음으로 들어가고 다시 입력 줄로.
// 줄마다 메모·보류·주문 안 함·품절·미송 — 표에서만 관리하고 이미지에는 나가지 않음. 보류·품절 줄은 이미지에서 뺌 (미송 줄은 주문이라 나감).
// 주문은 일회성(12-08 사장 결정, 마이그 277): 입고·남은 수량 처리(재주문·미송·주문 안 함)는 같은 화면 [입고] 탭, 출고는 출고·재고 화면(/shipping).
// [미송] (12-14) = 주문하면서 거래처가 "미송"이라 하면 여기서 바로 선결제 (입고 탭까지 안 가도 됨, 마이그 280 po_misong).
// 재주문 줄은 입고 탭에서 [재주문]을 누르면 오늘 날짜 새 줄로 들어옴 — 여기선 다른 줄과 똑같이 주문.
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

import SoldOutDialog, { applySoldOut } from "@/components/purchase-order/SoldOutDialog";
import OrderProgress from "@/components/purchase-order/OrderProgress";
import MisongDialog from "@/components/shipping/MisongDialog";
import {
  type OrderItem, type OrderItemPatch, type OrderProduct, variantLabel, stockOf, remainingOf, orderedQtyOf, skipItem, pendingReceiveCount, saveSortOrders, unholdToToday,
  loadOrderProducts, loadOrderItems, addOrderItem, updateOrderItem, updateOrderItemAndRead, deleteOrderItem,
  releaseSoldOut, restockProduct, setProductSupplyPrice,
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

// 이미지로 거래처에 보낼 수 있는 줄 (주문 − 주문 안 함 > 0, 보류·품절 아님). 미송 줄은 주문이 맞으니 나감 (12-14).
function isOrderable(item: OrderItem) {
  return orderedQtyOf(item) > 0 && !!(item.wholesale_name || item.product_name)
    && (!item.held_at || item.held_reason === "misong");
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

export default function OrderSheet({ tenantId, onOpenReceive }: { tenantId: string; onOpenReceive?: () => void }) {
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
  const [unholding, setUnholding] = useState(false);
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
    const ask = item.reorder_of
      ? `재주문 줄 "${item.product_name || "(이름 없음)"}"을 지울까요? 원래 주문의 남은 ${item.quantity}장은 [입고] 탭 "처리 필요"로 돌아갑니다.`
      : `"${item.product_name || "(이름 없음)"}" 행을 지울까요?`;
    if (!confirm(ask)) return;
    setStatusErr(null);
    const error = await deleteOrderItem(item.id);
    if (error) { setStatusErr(`삭제 실패: ${error}`); return; }
    const parentId = item.reorder_of;
    setItems(prev => prev.filter(i => i.id !== item.id).map(i => i.id === parentId
      ? { ...i, reordered_quantity: Math.max(0, (i.reordered_quantity ?? 0) - item.quantity) } : i));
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
    const error = await saveSortOrders(changes);
    if (error) { setStatusErr(`순서 저장 실패: ${error}`); loadAll(); }
  }

  // 넘어온 보류 줄(아직 안 보낸 줄)을 오늘 주문으로 — 주문일을 오늘로 바꾸고 보류를 풂.
  // 오늘 거래처 묶음에 들어가 이미지 복사에 포함됨.
  async function handleUnholdToToday(rows: OrderItem[]) {
    if (unholding || rows.length === 0) return;
    setStatusErr(null);
    setUnholding(true);
    const { at: now, ids, error } = await unholdToToday(rows.map(i => i.id));
    setUnholding(false);
    if (error) { setStatusErr(`오늘로 옮기기 실패: ${error}`); return; }
    if (ids.length < rows.length) {   // 다른 화면에서 이미 풀었거나 지운 줄
      setStatusErr(`${rows.length}줄 중 ${ids.length}줄만 옮겼습니다 — 나머지는 이미 보류가 아닌 줄입니다`);
      loadAll();
    }
    if (ids.length === 0) return;
    const moved = new Set(ids);
    setItems(prev => prev.map(i => moved.has(i.id) ? { ...i, created_at: now, held_at: null, held_reason: null } : i));
    const item = rows[0];
    setDraftMsg({ text: rows.length > 1 ? `오늘 주문으로 옮김: 보류 ${ids.length}줄`
      : `오늘 주문으로 옮김: ${item.product_name || item.wholesale_name || "(이름 없음)"} (${kstMonthDay(item.created_at)}에 보류한 줄)` });
    const movedDate = kstDate(now);
    setToday(movedDate);
    setSelectedDate(movedDate);
  }

  // [주문 안 함] — 고객 취소 등으로 거래처에 안 보냄. 기록은 남고 이미지에서 빠짐 (마이그 277).
  // 이미 주문 안 함이 있는 줄에서 누르면 되돌리기.
  async function handleSkip(item: OrderItem) {
    setStatusErr(null);
    const name = item.product_name || item.wholesale_name || "(이름 없음)";
    const skipped = item.skipped_quantity ?? 0;
    if (skipped > 0) {
      if (!confirm(`${name} — 주문 안 함 ${skipped}장을 되돌릴까요?`)) return;
      const error = await skipItem(item.id, 0);
      if (error) { setStatusErr(`되돌리기 실패: ${error}`); return; }
      patchLocal(item.id, { skipped_quantity: 0 });
      return;
    }
    const rest = remainingOf(item);
    if (rest <= 0) return;
    let qty = rest;
    if (rest > 1) {
      const input = prompt(`${name} — 몇 장을 주문 안 할까요? (남은 ${rest}장)`, String(rest));
      if (input === null) return;
      qty = Number(parseDigits(input) || "0");
      if (qty <= 0 || qty > rest) { setStatusErr(`1~${rest}장 사이로 적어 주세요`); return; }
    }
    const error = await skipItem(item.id, qty);
    if (error) { setStatusErr(`주문 안 함 실패: ${error}`); return; }
    patchLocal(item.id, { skipped_quantity: skipped + qty });
    setDraftMsg({ text: `주문 안 함: ${name} ${qty}장${qty < rest ? ` (나머지 ${rest - qty}장은 주문)` : ""}` });
  }

  // 단가 저장. 상품 공급가와 다르면 상품도 바꿀지 물음 (거래처 인상 = 다음 주문부터 새 가격, 가격 이력 207 에 남음)
  // 회계: 결제 전 입고 건은 DB 가 새 단가로 다시 계산, 결제 끝난 건은 그대로 (마이그 278)
  const priceAtFocus = useRef<number | null>(null);
  async function handlePriceBlur(item: OrderItem) {
    const price = item.unit_price ?? 0;
    const before = priceAtFocus.current;
    priceAtFocus.current = null;
    if (before !== null && before === price) return;
    const error = await updateOrderItem(item.id, { unit_price: price });
    if (error) {
      if (before !== null) patchLocal(item.id, { unit_price: before });
      setStatusErr(`단가 저장 실패: ${error}`);
      return;
    }
    const product = item.product_id ? products.find(p => p.id === item.product_id) : null;
    if (!product || price <= 0 || product.effective_price === price) return;
    const name = product.consumer_name || product.wholesale_name || "이 상품";
    if (!confirm(`${name} 상품 공급가도 ${formatComma(product.effective_price)}원 → ${formatComma(price)}원으로 바꿀까요?\n\n확인 = 상품 공급가도 (다음 주문부터 이 가격, 가격 이력에 남음)\n취소 = 이번 주문만`)) return;
    const perr = await setProductSupplyPrice(product.id, price);
    if (perr) { setStatusErr(`상품 공급가 저장 실패: ${perr}`); return; }
    setProducts(prev => prev.map(p => p.id === product.id ? { ...p, effective_price: price } : p));
    setDraftMsg({ text: `${name} 공급가 ${formatComma(price)}원으로 바꿈 — 다음 주문부터 적용` });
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

  // 결제방식 — 기본 이체, 누르면 현금 ↔ 이체 (마이그 243)
  function togglePayment(item: OrderItem) {
    saveStatus(item, { payment_method: item.payment_method === "cash" ? "transfer" : "cash" });
  }

  // 보류(아직 주문 안 함) — 다시 누르면 해제. 해제할 때까지 다음 날짜에도 "넘어온 보류"로 보임.
  function toggleHold(item: OrderItem) {
    const active = !!item.held_at && !item.held_reason;
    saveStatus(item, active ? { held_at: null, held_reason: null } : { held_at: new Date().toISOString(), held_reason: null });
  }

  // ── 거래처 품절 (마이그 274) — 창은 SoldOutDialog (입고 화면과 공용) ──
  const [soldOutFor, setSoldOutFor] = useState<OrderItem | null>(null);
  // [미송] 창 — 주문서에서 바로 (12-14)
  const [misongFor, setMisongFor] = useState<OrderItem | null>(null);

  async function handleReleaseSoldOut(item: OrderItem) {
    if (!confirm("이 줄의 품절 표시를 풀까요? (상품·컬러 품절은 그대로 — 다시 주문할 때 고르면 해제를 물어봅니다)")) return;
    const error = await releaseSoldOut(item.id);
    if (error) { setStatusErr(`품절 해제 실패: ${error}`); return; }
    patchLocal(item.id, { held_at: null, held_reason: null });
  }

  // 수량 저장 — 입고·재주문·주문 안 함 합보다 작게는 못 줄임 (DB 도 막음, 마이그 282). 실패하면 되돌리고 알려줌.
  const qtyAtFocus = useRef<number | null>(null);
  async function handleQuantityBlur(item: OrderItem) {
    const qty = item.quantity ?? 0;
    const before = qtyAtFocus.current;
    qtyAtFocus.current = null;
    if (before !== null && before === qty) return;
    const used = (item.received_quantity ?? 0) + (item.reordered_quantity ?? 0) + (item.skipped_quantity ?? 0);
    if (qty < used) {
      if (before !== null) patchLocal(item.id, { quantity: before });
      setStatusErr(`수량은 입고·재주문·주문 안 함 합계(${used}장)보다 작을 수 없습니다`);
      return;
    }
    const error = await updateOrderItem(item.id, { quantity: qty });
    if (error) {
      if (before !== null) patchLocal(item.id, { quantity: before });
      setStatusErr(`수량 저장 실패: ${error}`);
    }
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
  // 입고 화면 "처리 필요" 줄 수 (지난 날짜 주문 중 남은 수량을 아직 처리 안 한 줄) — 위쪽 바 안내용
  const pendingCount = useMemo(() => {
    return pendingReceiveCount(items);
  }, [items]);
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
      quantity: orderedQtyOf(item),
      sample: !!item.is_sample_request,
    };
  }

  // 클릭 직후 동기로 복사를 시작해야 브라우저가 사용자 동작으로 인정함 (await 전에 렌더 시작).
  async function handleCopyImage(supplier: string, rows: OrderItem[]) {
    const targets = rows.filter(isOrderable);
    if (targets.length === 0) return;
    const excluded = rows.filter(i => (i.held_at && i.held_reason !== "misong") || (orderedQtyOf(i) === 0 && i.quantity > 0)).length;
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
        excluded > 0 ? `보류·품절·주문 안 함 ${excluded}줄 제외` : "",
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
        <td colSpan={4} className={ws.td + " " + ws.sub}>Enter 또는 [등록] → 오늘 날짜로 등록</td>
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
    const isSoldOut = item.held_reason === "sold_out";   // 거래처 품절 = 끝난 줄 (마이그 274)
    const isMisong = item.held_reason === "misong";       // 미송 (마이그 277)
    const skipped = item.skipped_quantity ?? 0;
    const allSkipped = item.quantity > 0 && orderedQtyOf(item) === 0;
    const rest = remainingOf(item);
    const parent = item.reorder_of ? items.find(i => i.id === item.reorder_of) : null;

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
        className={ws.tr + (isHold ? " bg-amber-50" : isSoldOut ? " bg-red-50/70" : allSkipped ? " bg-gray-100 text-gray-500" : "")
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
          {(item.is_sample_request || createdDate !== selectedDate || item.reorder_of) && (
            <div className="flex items-center gap-1.5 pt-1">
              {item.reorder_of && (
                <span className={ws.sub} title="입고 화면에서 [재주문]한 줄 — 지우면 원래 주문의 남은 수량이 처리 필요로 돌아감 (이미지에는 표시 안 됨)">
                  재주문{parent ? ` (${kstMonthDay(parent.created_at)}분)` : ""}
                </span>
              )}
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
            onFocus={e => { qtyAtFocus.current = item.quantity ?? 0; e.target.select(); }}
            onChange={e => patchLocal(item.id, { quantity: Number(parseDigits(e.target.value) || "0") })}
            onKeyDown={blurOnEnter}
            onBlur={() => handleQuantityBlur(item)}
            className={ws.inputNum} />
        </td>
        <td className={ws.td}>
          <input value={formatComma(item.unit_price ?? "")} placeholder="0" inputMode="numeric"
            onFocus={() => { priceAtFocus.current = item.unit_price ?? 0; }}
            onChange={e => patchLocal(item.id, { unit_price: Number(parseDigits(e.target.value) || "0") })}
            onKeyDown={blurOnEnter}
            onBlur={() => handlePriceBlur(item)}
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
            {!isSoldOut && !isMisong && !(item.received_quantity ?? 0) && (
              <button type="button" onClick={() => toggleHold(item)}
                title={isHold ? "누르면 보류 해제" : "아직 주문 안 함 — 해제할 때까지 다음 날짜에도 계속 보입니다"}
                className={ws.btn + (isHold ? tone.hold : tone.off)}>
                {isHold ? "보류중" : "보류"}
              </button>
            )}
            {isHold && createdDate < selectedDate && (
              <button type="button" disabled={unholding} onClick={() => handleUnholdToToday([item])}
                title="보류를 풀고 오늘 주문으로 옮깁니다 (이미지 복사에 포함)"
                className={ws.btn + tone.normal}>오늘로</button>
            )}
            {/* 미송 (12-14) — 주문하면서 거래처가 미송이라 하면 바로 선결제. 미송 취소는 입고 탭에서 */}
            {isMisong ? (
              <button type="button" onClick={() => onOpenReceive?.()}
                title="미송 — 입금하고 기다리는 중. 들어오면 입고 탭에서 입고, 거래처가 취소하면 입고 탭 [미송 취소]"
                className={ws.btn + tone.sponsor}>미송중</button>
            ) : !isHold && !isSoldOut && rest > 0 && (
              <button type="button" onClick={() => setMisongFor(item)}
                title="거래처가 미송이라 함 — 먼저 결제하고 기다림 (결제일 상품매입 칸에 더해짐)"
                className={ws.btn + tone.off}>미송</button>
            )}
            {!isMisong && (skipped > 0 || (rest > 0 && !isSoldOut)) && (
              <button type="button" onClick={() => handleSkip(item)}
                title={skipped > 0 ? `주문 안 함 ${skipped}장 — 누르면 되돌리기` : "고객 취소 등으로 거래처에 안 보냄 — 기록은 남고 이미지에서 빠짐"}
                className={ws.btn + (skipped > 0 ? tone.short : tone.off)}>
                {skipped > 0 ? `안 함 ${skipped}` : "주문 안 함"}
              </button>
            )}
            {isSoldOut ? (
              <button type="button" onClick={() => handleReleaseSoldOut(item)}
                title="거래처 품절로 끝난 줄 — 누르면 이 줄 품절 표시 해제"
                className={ws.btn + tone.danger}>품절됨</button>
            ) : !isHold && !isMisong && rest > 0 && (
              <button type="button" onClick={() => setSoldOutFor(item)}
                title="거래처가 품절이라 안 들어옴 — 이 줄을 끝내고 상품·컬러 품절 처리"
                className={ws.btn + tone.off}>품절</button>
            )}
          </div>
        </td>
        <td className={ws.td + " border-l border-gray-200"}>
          <OrderProgress item={item} createdDate={createdDate} today={today} rest={rest} isHold={isHold} isMisong={isMisong} onOpenReceive={onOpenReceive} />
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
          {pendingCount > 0 && (
            <button type="button" onClick={() => onOpenReceive?.()} className={badge.base + badge.short}
              title="지난 주문 중 남은 수량을 아직 처리 안 한 줄 — [입고] 탭에서 재주문·미송·주문 안 함">처리 필요 {pendingCount}줄 →</button>
          )}
          {carriedItems.length > 0 && <span className={badge.base + badge.hold}>넘어온 보류 {carriedItems.length}줄</span>}
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Link href="/shipping"
            title="들어온 물건 출고·협찬·고객 반품교환·재고 조정은 출고·재고 화면에서"
            className={ws.btnBar + tone.normal}>
            출고·재고 (보유 {stockTotal}장) →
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
              <col className="w-[88px]" />{/* 보류·주문 안 함·품절 */}
              <col className="w-[200px]" />{/* 진행 (읽기 전용) */}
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
                <th className={ws.th + " text-left"}>보류·미송·품절</th>
                <th className={ws.th + " text-left border-l border-l-gray-200"} title="입고·재주문은 [입고] 탭, 출고는 출고·재고 화면에서">진행</th>
                <th className={ws.th + " text-left"}>메모</th>
              </tr>
            </thead>
            <tbody>
              {renderDraftRow()}
              {carriedItems.length > 0 && (
                <>
                  <tr>
                    <td colSpan={12} className={ws.groupRow + " bg-amber-50 border-t border-amber-200"}>
                      <span className={ws.groupTitle}>보류</span>
                      <span className={ws.sub + " mx-2"}>이전 날짜에서 넘어온, 아직 주문 안 한 줄</span>
                      <button type="button" disabled={unholding} onClick={() => handleUnholdToToday(carriedItems)}
                        title="보류 줄 전부 오늘 주문으로 옮깁니다 (이미지 복사에 포함)"
                        className={ws.btn + tone.normal}>전부 오늘로 ({carriedItems.length}줄)</button>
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
                      <td colSpan={12} className={ws.groupRow + " bg-gray-50 border-t border-gray-200"}>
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
      {soldOutFor && (
        <SoldOutDialog item={soldOutFor} items={items} products={products}
          onClose={() => setSoldOutFor(null)}
          onDone={res => { const item = soldOutFor; setSoldOutFor(null); setDraftMsg({ text: applySoldOut(res, item, setItems, setProducts) }); }} />
      )}
      {misongFor && (
        <MisongDialog item={misongFor} name={misongFor.product_name || misongFor.wholesale_name || "(이름 없음)"}
          onClose={() => setMisongFor(null)}
          onDone={text => { setMisongFor(null); setDraftMsg({ text: `${text} — 들어오면 [입고] 탭 미송 목록에서 입고` }); loadAll(); }} />
      )}
      {zigzagOpen && (
        <ZigzagImportModal tenantId={tenantId} existingOrderNos={zigzagOrderNos}
          onClose={() => setZigzagOpen(false)} onDone={handleZigzagDone} />
      )}
    </div>
  );
}
