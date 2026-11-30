"use client";

// 주문(사입 발주) 시트 — 엑셀형 표. 상품명 고르면 도매상품명/거래처/단가/옵션이
// products 에서 자동 채워짐(스냅샷, 라이브 조인 아님) — 수량만 사용자가 입력.
// 거래처별로 묶어서 보여줌 — [이미지 복사]로 그 거래처 발주서를 카톡 등으로 수동 전송하는
// 용도(정식 발주 제출(order_notes)과는 별개, 가벼운 개인 시트). 마이그 231.
// 등록은 샘플 등록처럼 맨 위 입력 줄에서 — Enter 로 저장하면 거래처 묶음으로 들어가고 다시 입력 줄로.
// 줄마다 반품·교환·수거완료·메모·보류(마이그 237) — 표에서만 관리하고 이미지에는 나가지 않음.
// 보류·반품·교환 줄은 거래처에 다시 주문되면 안 되므로 이미지에서 줄째 뺌.
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { styles } from "@/common/styles";
import { formatComma, parseDigits, sanitizeFilename } from "@/lib/format";
import { supabase } from "@/lib/supabase";
import { copyOrderImage, renderOrderImage, type OrderImageRow } from "@/lib/orderImage";
import ProductPickerCombobox from "@/components/purchase-order/ProductPickerCombobox";
import ZigzagImportModal from "@/components/purchase-order/ZigzagImportModal";
import BulkTransferModal from "@/components/purchase-order/BulkTransferModal";
import { rememberZigzagNo } from "@/lib/zigzagImport";
import {
  type OrderClaimType, type OrderItem, type OrderItemPatch, type OrderProduct, variantLabel, stockOf,
  loadOrderProducts, loadOrderItems, addOrderItem, updateOrderItem, deleteOrderItem, moveOrderItemToToday,
} from "@/lib/purchaseOrder";

const EMPTY_DRAFT = {
  product_id: null as string | null,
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

// 등록 시각을 한국 날짜(YYYY-MM-DD)로 — 날짜별 보기의 기준.
function kstDate(value: string | Date) {
  return new Date(value).toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
}

// 이미지로 거래처에 보낼 수 있는 줄.
function isOrderable(item: OrderItem) {
  return item.quantity > 0 && !!(item.wholesale_name || item.product_name) && !item.held_at && !item.claim_type;
}

// 주문수량만큼 다 들어온 줄 — [전체입고] 버튼이 "입고완료"로 바뀜.
function isFullyReceived(item: OrderItem) {
  return item.quantity > 0 && (item.received_quantity ?? 0) >= item.quantity;
}

// 들어온 걸 다 내보낸 줄 — [즉시출고] 버튼이 "출고됨"으로 바뀜.
function isShippedOut(item: OrderItem) {
  return (item.shipped_quantity ?? 0) > 0 && stockOf(item) === 0;
}

function formatShortDate(value: string) {
  return new Date(value).toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric" });
}

function formatDateLabel(date: string) {
  return new Date(`${date}T00:00:00+09:00`).toLocaleDateString("ko-KR", {
    timeZone: "Asia/Seoul", month: "long", day: "numeric", weekday: "short",
  });
}

function focusCell(id: string) {
  setTimeout(() => document.getElementById(id)?.focus(), 50);
}

export default function OrderSheet({ tenantId }: { tenantId: string }) {
  const [products, setProducts] = useState<OrderProduct[]>([]);
  const [items, setItems] = useState<OrderItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  // 표가 길면 아래쪽은 화면 밖이라 등록 결과는 표 위 날짜 줄에 표시.
  const [draftMsg, setDraftMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [statusErr, setStatusErr] = useState<string | null>(null);
  const savingDraft = useRef(false);
  const [saving, setSaving] = useState(false);
  const [today, setToday] = useState(() => kstDate(new Date()));
  const [selectedDate, setSelectedDate] = useState(today);
  const [storeName, setStoreName] = useState("");
  const [companyName, setCompanyName] = useState("");
  // 거래처별 복사 결과 문구 (잠시 표시)
  const [copyStatus, setCopyStatus] = useState<{ supplier: string; text: string; error?: boolean } | null>(null);
  const copyStatusTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 보유재고 목록 펼침 + 줄마다 출고할 장수 (비우면 전부)
  const [stockOpen, setStockOpen] = useState(false);
  const [shipQty, setShipQty] = useState<Record<string, number>>({});
  // 줄 순서 바꾸기 (손잡이 ⠿ 끌어다 놓기) — 같은 묶음(거래처 / 넘어온 보류·미입고) 안에서만
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<{ id: string; after: boolean } | null>(null);
  // 지그재그 주문 엑셀 가져오기 (마이그 246)
  const [zigzagOpen, setZigzagOpen] = useState(false);
  // 국민은행 대량이체 엑셀 (뼈대)
  const [transferOpen, setTransferOpen] = useState(false);
  const zigzagOrderNos = useMemo(
    () => new Set(items.flatMap(item => item.zigzag_order_nos ?? [])),
    [items]
  );

  const loadAll = useCallback(async () => {
    setLoading(true);
    const [prods, its, tenantRes] = await Promise.all([
      loadOrderProducts(tenantId),
      loadOrderItems(tenantId),
      supabase.from("tenants").select("store_name, company_name").eq("id", tenantId).maybeSingle(),
    ]);
    setProducts(prods);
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

  function handlePick(item: OrderItem, product: OrderProduct) {
    const patch: OrderItemPatch = {
      product_id: product.id,
      product_name: product.consumer_name || product.wholesale_name || "",
      wholesale_name: product.wholesale_name || "",
      supplier_name: product.wholesale_supplier || "",
      unit_price: product.effective_price || 0,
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
    patchLocal(item.id, patch);
    updateOrderItem(item.id, patch);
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

  function handleDraftPick(product: OrderProduct) {
    setDraft({
      ...EMPTY_DRAFT,
      product_id: product.id,
      product_name: product.consumer_name || product.wholesale_name || "",
      wholesale_name: product.wholesale_name || "",
      supplier_name: (product.wholesale_supplier || "").trim(),
      unit_price: product.effective_price || 0,
      quantity: draft.quantity,
    });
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
    savingDraft.current = true;
    setSaving(true);
    setDraftMsg(null);
    try {
      const { item, error } = await addOrderItem(tenantId, {
        product_id: draft.product_id,
        product_name: name || null,
        wholesale_name: wholesaleName || null,
        supplier_name: draft.supplier_name.trim() || null,
        variant_label: draft.variant_label || null,
        unit_price: draft.unit_price,
        quantity: draft.quantity,
      });
      if (error || !item) { setDraftMsg({ text: `등록 실패: ${error ?? "저장된 줄을 받지 못했습니다"}`, error: true }); return; }
      setItems(prev => [...prev, item]);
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
    if (e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) return;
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
  async function handleMoveToToday(item: OrderItem) {
    setStatusErr(null);
    const { created_at, error } = await moveOrderItemToToday(item.id);
    if (error || !created_at) { setStatusErr(`오늘로 옮기기 실패: ${error ?? "알 수 없는 오류"}`); return; }
    patchLocal(item.id, { created_at, held_at: null, held_reason: null });
    const movedDate = kstDate(created_at);
    setToday(movedDate);
    setSelectedDate(movedDate);
    setDraftMsg({ text: `오늘 주문으로 옮김: ${item.product_name || item.wholesale_name || "(이름 없음)"} (${formatShortDate(item.created_at)} 주문분)` });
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

  // 같은 버튼을 다시 누르면 해제. 수량은 1부터 — 여러 개인 줄은 칸에서 고침.
  function handleClaim(item: OrderItem, type: OrderClaimType) {
    if (item.claim_type !== type) {
      saveStatus(item, { claim_type: type, claim_quantity: item.claim_quantity ?? 1 });
      return;
    }
    if (item.claim_collected_at && !confirm("수거완료 기록도 함께 지워집니다. 해제할까요?")) return;
    saveStatus(item, { claim_type: null, claim_quantity: null, claim_collected_at: null });
  }

  // 보류(아직 주문 안 함)·미입고(주문했는데 안 들어옴) — 같은 버튼을 다시 누르면 해제.
  // 둘 다 held_at 을 써서 다음 날짜부터 맨 위에 계속 보임.
  function toggleHold(item: OrderItem, reason: "not_received" | null) {
    const active = !!item.held_at && (item.held_reason ?? null) === reason;
    saveStatus(item, active
      ? { held_at: null, held_reason: null }
      : { held_at: item.held_at ?? new Date().toISOString(), held_reason: reason });
  }

  // 입고수량에 맞춰 미입고를 자동으로 — 주문보다 적게 들어오면 미입고(다음 날짜로 넘어감),
  // 다 들어오면 해제. 입고를 비우면 손대지 않음.
  function receivePatch(item: OrderItem, received: number | null): OrderItemPatch {
    if (received === null) return { received_quantity: null };
    if (received < item.quantity) {
      return { received_quantity: received, held_at: item.held_at ?? new Date().toISOString(), held_reason: "not_received" };
    }
    if (item.held_reason === "not_received") return { received_quantity: received, held_at: null, held_reason: null };
    return { received_quantity: received };
  }

  function receiveMessage(item: OrderItem, received: number | null, shipped: boolean) {
    const name = item.product_name || item.wholesale_name || "(이름 없음)";
    if (received === null) return;
    if (received < item.quantity) {
      setDraftMsg({ text: `${shipped ? "출고" : "입고"} ${received}장 — 미입고 ${item.quantity - received}장은 다음 날짜로 넘어갑니다: ${name}` });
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
      if (!confirm("입고를 취소할까요? 입고 대기로 돌아갑니다.")) return;
      await saveStatus(item, { received_quantity: null });
      return;
    }
    const ok = await saveStatus(item, receivePatch(item, item.quantity));
    if (ok) await registerSampleIfReceived(item, item.quantity);
  }

  // 입고 대기 날짜 묶음의 [이 날짜 전부 입고] — 그날 주문 중 남은 줄을 주문수량대로.
  async function handleReceiveDate(date: string, rows: OrderItem[]) {
    if (!confirm(`${formatDateLabel(date)} 주문 ${rows.length}줄을 전부 입고 처리할까요?`)) return;
    let failed = 0;
    for (const item of rows) {
      const ok = await saveStatus(item, receivePatch(item, item.quantity));
      if (ok) await registerSampleIfReceived(item, item.quantity);
      else failed += 1;
    }
    setDraftMsg(failed
      ? { text: `${rows.length - failed}줄 입고, ${failed}줄 실패`, error: true }
      : { text: `${formatDateLabel(date)} 주문 ${rows.length}줄 전부 입고` });
  }

  async function handleReceivedBlur(item: OrderItem) {
    const received = item.received_quantity ?? null;
    const ok = await saveStatus(item, receivePatch(item, received));
    receiveMessage(item, received, false);
    if (ok) await registerSampleIfReceived(item, received);
  }

  // [즉시출고] — 입고 칸을 비워 두면 주문수량 전부 들어온 걸로 보고, 들어온 만큼 바로 출고(보유 0).
  // 이미 다 출고된 줄에서 누르면 출고 취소.
  async function handleShipNow(item: OrderItem) {
    if (isShippedOut(item)) {
      if (!confirm("출고를 취소할까요? 보유재고로 돌아갑니다.")) return;
      saveStatus(item, { shipped_quantity: 0, shipped_at: null });
      return;
    }
    const received = item.received_quantity ?? item.quantity;
    const collected = item.claim_type && item.claim_collected_at ? (item.claim_quantity ?? 0) : 0;
    const ok = await saveStatus(item, {
      ...receivePatch(item, received),
      shipped_quantity: received + collected,
      shipped_at: new Date().toISOString(),
    });
    receiveMessage(item, received, true);
    // 즉시출고도 입고로 봄 — 샘플요청 줄이면 샘플 탭 등록
    if (ok) await registerSampleIfReceived({ ...item, received_quantity: received }, received);
  }

  // 일부 출고된 줄의 [남은 N장 출고] — 보유로 남은 것만 추가 출고.
  async function handleShipRest(item: OrderItem) {
    const rest = stockOf(item);
    if (rest <= 0) return;
    const ok = await saveStatus(item, { shipped_quantity: (item.shipped_quantity ?? 0) + rest, shipped_at: new Date().toISOString() });
    if (ok) setDraftMsg({ text: `출고: ${item.product_name || item.wholesale_name || "(이름 없음)"} 남은 ${rest}장` });
  }

  // 보유재고 목록의 [전부 출고] — 남은 것 모두.
  async function handleShipAll() {
    const targets = items.filter(item => stockOf(item) > 0);
    if (targets.length === 0 || !confirm(`보유재고 ${targets.length}줄을 전부 출고할까요?`)) return;
    const now = new Date().toISOString();
    for (const item of targets) {
      await saveStatus(item, { shipped_quantity: (item.shipped_quantity ?? 0) + stockOf(item), shipped_at: now });
    }
    setDraftMsg({ text: `보유재고 ${targets.length}줄 전부 출고` });
  }

  function handleClaimQuantityBlur(item: OrderItem) {
    const quantity = Math.min(Math.max(item.claim_quantity ?? 1, 1), Math.max(item.quantity, 1));
    saveStatus(item, { claim_quantity: quantity });
  }

  // 주문 수량을 줄이면 반품·교환 수량이 넘치지 않게 같이 맞춤.
  function handleQuantityBlur(item: OrderItem) {
    const quantity = item.quantity ?? 0;
    const maxClaim = Math.max(quantity, 1);
    if (item.claim_quantity && item.claim_quantity > maxClaim) {
      saveStatus(item, { quantity, claim_quantity: maxClaim });
    } else {
      updateOrderItem(item.id, { quantity });
    }
  }

  // 보유재고에서 출고 — 장수를 적으면 그만큼만(부분 출고), 비우면 남은 것 전부.
  async function handleShip(item: OrderItem) {
    const stock = stockOf(item);
    if (stock <= 0) return;
    const n = Math.min(Math.max(shipQty[item.id] ?? stock, 1), stock);
    setShipQty(prev => { const next = { ...prev }; delete next[item.id]; return next; });
    await saveStatus(item, { shipped_quantity: (item.shipped_quantity ?? 0) + n, shipped_at: new Date().toISOString() });
    setDraftMsg({ text: `출고: ${item.product_name || item.wholesale_name || "(이름 없음)"} ${n}장${stock - n > 0 ? ` (남은 ${stock - n}장)` : ""}` });
  }

  const stockItems = useMemo(() => items.filter(item => stockOf(item) > 0), [items]);
  const stockTotal = stockItems.reduce((sum, item) => sum + stockOf(item), 0);

  // 맨 위 입력 줄에서 고른 상품이 이미 보유 중인지 — 옵션별 장수.
  const draftStock = useMemo(() => {
    const name = draft.product_name.trim();
    if (!draft.product_id && !name) return null;
    const byOption = new Map<string, number>();
    for (const item of stockItems) {
      const same = draft.product_id ? item.product_id === draft.product_id : (item.product_name ?? "").trim() === name;
      if (!same) continue;
      const key = item.variant_label || "옵션 없음";
      byOption.set(key, (byOption.get(key) ?? 0) + stockOf(item));
    }
    if (byOption.size === 0) return null;
    const total = Array.from(byOption.values()).reduce((a, b) => a + b, 0);
    const detail = Array.from(byOption.entries()).map(([k, v]) => `${k} ${v}`).join(", ");
    const selected = draft.variant_label ? byOption.get(draft.variant_label) ?? 0 : null;
    return { total, detail, selected };
  }, [draft.product_id, draft.product_name, draft.variant_label, stockItems]);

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
      if ((item.received_quantity ?? 0) >= item.quantity) continue;
      if (!map.has(date)) map.set(date, []);
      map.get(date)!.push(item);
    }
    return Array.from(map.entries()).sort((a, b) => b[0].localeCompare(a[0]));
  }, [items, selectedDate]);
  const waitingCount = waitingByDate.reduce((sum, [, rows]) => sum + rows.length, 0);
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
    const variant = products.find(p => p.id === item.product_id)?.variants.find(v => variantLabel(v) === label);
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
    const excluded = rows.filter(i => i.held_at || i.claim_type).length;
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
        excluded > 0 ? `보류·미입고·반품·교환 ${excluded}줄 제외` : "",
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
    const options = Array.from(new Set(
      (products.find(p => p.id === draft.product_id)?.variants ?? []).map(variantLabel).filter(Boolean)
    ));
    return (
      <tr className="bg-amber-50">
        <td className="px-1 py-1 text-center">
          <button type="button" disabled={saving} onClick={submitDraft} title="이 줄 등록 (Enter)"
            className={styles.btnSmall + " whitespace-nowrap bg-white disabled:opacity-30 disabled:cursor-not-allowed"}>
            {saving ? "저장 중" : "등록"}
          </button>
        </td>
        <td className="px-1 py-1 min-w-[140px]">
          <ProductPickerCombobox
            id="po-draft-name"
            products={products}
            value={draft.product_name}
            onTextChange={handleDraftNameChange}
            onPick={handleDraftPick}
            onKeyDownNav={handleDraftEnter}
          />
          {draftStock && (
            <div className="px-1 pt-0.5 text-[11px] font-medium text-emerald-700" title={`보유: ${draftStock.detail}`}>
              {draftStock.selected === null
                ? `보유 ${draftStock.total}장 (${draftStock.detail})`
                : draftStock.selected > 0
                  ? `이 옵션 보유 ${draftStock.selected}장`
                  : `이 옵션 보유 없음 (다른 옵션 ${draftStock.total}장)`}
            </div>
          )}
        </td>
        <td className="px-1 py-1 min-w-[140px]">
          <input value={draft.wholesale_name} placeholder="도매상품명"
            onChange={e => setDraft(d => ({ ...d, wholesale_name: e.target.value }))}
            onKeyDown={handleDraftEnter}
            className={styles.gridInput} />
        </td>
        <td className="px-1 py-1 min-w-[100px]">
          <input value={draft.supplier_name} placeholder="거래처"
            onChange={e => setDraft(d => ({ ...d, supplier_name: e.target.value }))}
            onKeyDown={handleDraftEnter}
            className={styles.gridInput} />
        </td>
        <td className="px-1 py-1 min-w-[100px]">
          {options.length > 0 ? (
            <select id="po-draft-option" value={draft.variant_label}
              onChange={e => setDraft(d => ({ ...d, variant_label: e.target.value }))}
              onKeyDown={handleDraftSelectEnter}
              className={styles.gridInput}>
              <option value="">선택</option>
              {options.map(o => <option key={o} value={o}>{o}</option>)}
            </select>
          ) : (
            <input id="po-draft-option" value={draft.variant_label} placeholder="옵션"
              onChange={e => setDraft(d => ({ ...d, variant_label: e.target.value }))}
              onKeyDown={handleDraftEnter}
              className={styles.gridInput} />
          )}
        </td>
        <td className="px-1 py-1 w-24 min-w-[72px]">
          <input id="po-draft-quantity" value={formatComma(draft.quantity)} placeholder="0"
            onFocus={e => e.target.select()}
            onChange={e => setDraft(d => ({ ...d, quantity: Number(parseDigits(e.target.value) || "0") }))}
            onKeyDown={handleDraftEnter}
            className={styles.gridInput + " text-right"} />
        </td>
        <td className="px-1 py-1 w-24">
          <input value={formatComma(draft.unit_price)} placeholder="0"
            onChange={e => setDraft(d => ({ ...d, unit_price: Number(parseDigits(e.target.value) || "0") }))}
            onKeyDown={handleDraftEnter}
            className={styles.gridInput + " text-right"} />
        </td>
        <td className="px-2 py-1 w-24 text-right text-black font-medium">{formatComma(draft.unit_price * draft.quantity)}</td>
        <td colSpan={7} />
      </tr>
    );
  }

  // section = 같은 묶음의 줄들 (rows.map(renderRow) 의 세 번째 인자) — 끌어다 놓기 범위
  function renderRow(item: OrderItem, _index?: number, section?: OrderItem[]) {
    const product = products.find(p => p.id === item.product_id);
    const variants = product?.variants ?? [];
    const options = Array.from(new Set(variants.map(variantLabel).filter(Boolean)));
    const subtotal = (item.unit_price || 0) * (item.quantity || 0);
    const createdDate = kstDate(item.created_at);
    const isHold = !!item.held_at && !item.held_reason;
    const isNotReceived = !!item.held_at && item.held_reason === "not_received";
    // 보류(아직 주문 안 함) 줄은 입고를 적을 일이 없음.
    const canReceive = item.quantity > 0 && !isHold;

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
        className={styles.tr + (item.held_at ? " bg-orange-50" : "")
          + (dragId === item.id ? " opacity-40" : "")
          + (dropAt?.id === item.id && dragId !== item.id
            ? (dropAt.after ? " shadow-[inset_0_-2px_0_0_#000]" : " shadow-[inset_0_2px_0_0_#000]") : "")}>
        <td className="px-1 py-1 text-center whitespace-nowrap">
          {section && section.length > 1 && (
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
              className="text-gray-300 hover:text-black mr-1 cursor-grab active:cursor-grabbing select-none">⠿</span>
          )}
          <button type="button" onClick={() => handleCopy(item)} aria-label="이 줄 복사"
            className="inline-flex items-center justify-center w-8 h-8 mr-1 rounded border border-gray-300 bg-white text-lg leading-none text-gray-600 hover:border-black hover:text-black"
            title="이 줄 복사 (옵션만 바꿔서 새로 주문)">⧉</button>
          <button type="button" onClick={() => handleDelete(item)} aria-label="이 줄 삭제"
            className="inline-flex items-center justify-center w-8 h-8 rounded border border-gray-300 bg-white text-xl leading-none text-gray-600 hover:border-red-600 hover:text-red-600"
            title="이 행 삭제">×</button>
        </td>
        <td className="px-1 py-1 min-w-[140px]">
          <ProductPickerCombobox
            id={`po-${item.id}-name`}
            products={products}
            value={item.product_name ?? ""}
            onTextChange={text => patchLocal(item.id, { product_name: text })}
            onPick={product => handlePick(item, product)}
            onBlurCommit={() => updateOrderItem(item.id, { product_name: item.product_name })}
          />
          {item.is_sample_request && (
            <span className={"inline-block mt-0.5 px-1.5 py-px text-[10px] font-medium rounded "
              + (item.sample_product_id ? "bg-emerald-50 text-emerald-700" : "bg-red-50 text-red-600")}
              title={item.sample_product_id ? "입고되어 샘플 탭에 등록됨" : "스타일링에서 온 샘플요청 — 입고하면 샘플 탭에 자동 등록"}>
              {item.sample_product_id ? "샘플 등록됨" : "샘플요청"}
            </span>
          )}
        </td>
        <td className="px-1 py-1 min-w-[140px]">
          <input defaultValue={item.wholesale_name ?? ""} placeholder="도매상품명"
            onBlur={e => { const v = e.target.value; patchLocal(item.id, { wholesale_name: v }); updateOrderItem(item.id, { wholesale_name: v || null }); }}
            className={styles.gridInput} />
        </td>
        <td className="px-1 py-1 min-w-[100px]">
          <input defaultValue={item.supplier_name ?? ""} placeholder="거래처"
            onBlur={e => { const v = e.target.value; patchLocal(item.id, { supplier_name: v }); updateOrderItem(item.id, { supplier_name: v || null }); }}
            className={styles.gridInput} />
        </td>
        <td className="px-1 py-1 min-w-[100px]">
          {options.length > 0 ? (
            <select id={`po-${item.id}-option`} value={item.variant_label ?? ""}
              onChange={e => { const v = e.target.value; patchLocal(item.id, { variant_label: v }); updateOrderItem(item.id, { variant_label: v || null }); }}
              className={styles.gridInput}>
              <option value="">선택</option>
              {options.map(o => <option key={o} value={o}>{o}</option>)}
            </select>
          ) : (
            <input id={`po-${item.id}-option`} defaultValue={item.variant_label ?? ""} placeholder="옵션"
              onBlur={e => { const v = e.target.value; patchLocal(item.id, { variant_label: v }); updateOrderItem(item.id, { variant_label: v || null }); }}
              className={styles.gridInput} />
          )}
        </td>
        <td className="px-1 py-1 w-24 min-w-[72px]">
          <input value={formatComma(item.quantity ?? "")} placeholder="0"
            onFocus={e => e.target.select()}
            onChange={e => patchLocal(item.id, { quantity: Number(parseDigits(e.target.value) || "0") })}
            onBlur={() => handleQuantityBlur(item)}
            className={styles.gridInput + " text-right"} />
        </td>
        <td className="px-1 py-1 w-24">
          <input value={formatComma(item.unit_price ?? "")} placeholder="0"
            onChange={e => patchLocal(item.id, { unit_price: Number(parseDigits(e.target.value) || "0") })}
            onBlur={() => updateOrderItem(item.id, { unit_price: item.unit_price ?? 0 })}
            className={styles.gridInput + " text-right"} />
        </td>
        <td className="px-2 py-1 w-24 text-right text-black font-medium">{formatComma(subtotal)}</td>
        <td className="px-1 py-1 text-center whitespace-nowrap">
          {item.payment_method ? (
            <>
              <button type="button" onClick={() => togglePayment(item)}
                title="결제 — 이체(기본) ↔ 대납(사입삼촌 예치금에서 대신 결제, 부가세 없음)"
                className={item.payment_method === "cash" ? styles.btnSmallOrange : styles.btnSmallGhost}>
                {item.payment_method === "cash" ? "대납" : "이체"}
              </button>
              {item.payment_method === "cash" && subtotal > 30000 && (
                <div className="text-[10px] text-red-600" title="3만원 넘는 대납은 적격증빙이 없으면 가산세 대상일 수 있습니다">증빙 확인</div>
              )}
            </>
          ) : (
            <span className="text-gray-300" title="결제방식 칸 준비 중 (마이그 243 적용 필요)">-</span>
          )}
        </td>
        <td className="px-1 py-1 whitespace-nowrap">
          <div className="flex items-center gap-1">
            <button type="button" onClick={() => toggleHold(item, null)}
              title={isHold ? "누르면 보류 해제" : "아직 주문 안 함 — 해제할 때까지 다음 날짜에도 계속 보입니다"}
              className={isHold ? styles.btnSmallOrange : styles.btnSmallGhost}>
              보류
            </button>
            {createdDate !== selectedDate && (
              <span className="text-gray-500">{formatShortDate(item.created_at)} 주문</span>
            )}
            {item.held_at && createdDate < selectedDate && (
              <button type="button" onClick={() => handleMoveToToday(item)}
                title="보류를 풀고 오늘 주문으로 옮깁니다 (이미지 복사에 포함)"
                className={styles.btnSmall + " whitespace-nowrap bg-white"}>오늘 주문으로</button>
            )}
          </div>
        </td>
        <td className="px-1 py-1 border-l border-gray-200 whitespace-nowrap">
          {canReceive ? (
            <div className="flex items-center gap-1">
              <input value={item.received_quantity == null ? "" : formatComma(item.received_quantity)} placeholder="-"
                aria-label="입고수량"
                title="지금까지 들어온 총수량 — 일부만 왔으면 그 숫자만 적으세요 (남은 수량은 입고 대기로 계속 보임)"
                onFocus={e => e.target.select()}
                onChange={e => { const d = parseDigits(e.target.value); patchLocal(item.id, { received_quantity: d ? Number(d) : null }); }}
                onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) e.currentTarget.blur(); }}
                onBlur={() => handleReceivedBlur(item)}
                className={"w-12 h-7 shrink-0 px-1.5 text-xs text-right bg-white border border-gray-400 rounded placeholder:text-gray-400 focus:outline-none focus:ring-1 focus:ring-black "
                  + (item.received_quantity == null ? "text-black"
                    : item.received_quantity >= item.quantity ? "text-emerald-700 font-medium" : "text-orange-600 font-medium")} />
              <button type="button" onClick={() => handleReceiveAll(item)}
                title={isFullyReceived(item) ? "다 들어옴 — 누르면 입고 취소" : "주문수량 전부 입고"}
                className={(isFullyReceived(item) ? styles.btnSmallGreen : styles.btnSmall + " bg-white") + " whitespace-nowrap"}>
                {isFullyReceived(item) ? "입고완료" : "전체입고"}
              </button>
              <button type="button" onClick={() => toggleHold(item, "not_received")}
                title={isNotReceived ? "누르면 미입고 표시 해제" : "확인했는데 안 들어옴 — 표시만 (입고 대기에는 원래 계속 보임)"}
                className={(isNotReceived ? styles.btnSmallOrange : styles.btnSmallGhost) + " whitespace-nowrap"}>
                미입고
              </button>
              {/* 일부만 들어온 줄만 — 하나도 안 온 줄은 [미입고] 버튼으로 충분 */}
              {(item.received_quantity ?? 0) > 0 && !isFullyReceived(item) && (
                <span className="text-orange-600 font-medium whitespace-nowrap" title="주문수량 중 아직 안 들어온 수량">
                  {item.quantity - (item.received_quantity ?? 0)}장 덜 옴
                </span>
              )}
            </div>
          ) : (
            <span className="block text-gray-300 px-2">-</span>
          )}
        </td>
        <td className="px-1 py-1 whitespace-nowrap">
          {canReceive ? (
            (item.shipped_quantity ?? 0) > 0 && stockOf(item) > 0 ? (
              // 일부 출고 — 나간 수량·남은 수량을 보여주고, 버튼은 남은 것만 출고
              <div className="flex items-center gap-1">
                <span className="text-xs whitespace-nowrap" title={item.shipped_at ? `마지막 출고 ${formatShortDate(item.shipped_at)}` : undefined}>
                  <span className="text-emerald-700 font-medium">{item.shipped_quantity} 출고</span>
                  <span className="text-gray-400"> · </span>
                  <span className="text-orange-600 font-medium">{stockOf(item)} 대기</span>
                </span>
                <button type="button" onClick={() => handleShipRest(item)}
                  title="보유로 남은 수량을 전부 출고"
                  className={styles.btnSmall + " bg-white whitespace-nowrap"}>
                  남은 {stockOf(item)}장 출고
                </button>
              </div>
            ) : (
              <button type="button" onClick={() => handleShipNow(item)}
                title={isShippedOut(item) ? `${item.shipped_at ? formatShortDate(item.shipped_at) + " " : ""}출고 — 누르면 출고 취소` : "들어온 만큼 바로 출고 (입고 칸이 비었으면 주문수량 전부)"}
                className={(isShippedOut(item) ? styles.btnSmallGreen : styles.btnSmall + " bg-white") + " whitespace-nowrap"}>
                {isShippedOut(item) ? "출고됨" : "즉시출고"}
              </button>
            )
          ) : (
            <span className="text-gray-300">-</span>
          )}
        </td>
        <td className="px-1 py-1 min-w-[160px]">
          <input defaultValue={item.memo ?? ""} placeholder="메모" title={item.memo ?? undefined}
            onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) e.currentTarget.blur(); }}
            onBlur={e => { const v = e.target.value.trim(); if (v !== (item.memo ?? "")) saveStatus(item, { memo: v || null }); }}
            className={styles.gridInput} />
        </td>
        <td className="px-2 py-1 border-l border-gray-200 whitespace-nowrap">
          <div className="flex items-center gap-1">
            <button type="button" disabled={item.quantity <= 0} onClick={() => handleClaim(item, "return")}
              title={item.quantity <= 0 ? "수량이 있는 줄만 표시할 수 있습니다" : "고객 반품 (출고·재고 화면이 생기면 그쪽으로 옮김)"}
              className={(item.claim_type === "return" ? styles.btnSmallRed : styles.btnSmallGhost) + " disabled:opacity-30 disabled:cursor-not-allowed"}>반품</button>
            <button type="button" disabled={item.quantity <= 0} onClick={() => handleClaim(item, "exchange")}
              title={item.quantity <= 0 ? "수량이 있는 줄만 표시할 수 있습니다" : "고객 교환 (출고·재고 화면이 생기면 그쪽으로 옮김)"}
              className={(item.claim_type === "exchange" ? styles.btnSmallBlue : styles.btnSmallGhost) + " disabled:opacity-30 disabled:cursor-not-allowed"}>교환</button>
            {item.claim_type && item.quantity > 1 && (
              <span className="flex items-center gap-0.5 ml-1 text-gray-500">
                <input value={formatComma(item.claim_quantity ?? "")} aria-label="반품·교환 수량"
                  onFocus={e => e.target.select()}
                  onChange={e => patchLocal(item.id, { claim_quantity: Number(parseDigits(e.target.value) || "0") })}
                  onBlur={() => handleClaimQuantityBlur(item)}
                  className="w-8 px-1 py-0.5 text-xs text-right text-black border border-gray-300 rounded" />
                /{item.quantity}
              </span>
            )}
          </div>
        </td>
        <td className="px-2 py-1 whitespace-nowrap">
          {item.claim_type ? (
            <button type="button"
              onClick={() => saveStatus(item, { claim_collected_at: item.claim_collected_at ? null : new Date().toISOString() })}
              title={item.claim_collected_at ? "누르면 수거 전으로 되돌림" : "고객에게서 수거했으면 누르세요"}
              className={item.claim_collected_at ? styles.btnSmallGreen : styles.btnSmall + " bg-white"}>
              {item.claim_collected_at ? `수거완료 ${formatShortDate(item.claim_collected_at)}` : "수거완료"}
            </button>
          ) : (
            <span className="text-gray-300">-</span>
          )}
        </td>
      </tr>
    );
  }

  // 칸 글자를 끌면 브라우저가 옆 칸(단가 등)에 옮겨 넣음 — 이 시트에선 끌어다 놓기 자체를 막음.
  return (
    <div className={styles.cardSm} onDragStart={e => e.preventDefault()} onDrop={e => e.preventDefault()}>
      <div className="flex items-center gap-2 mb-2">
        <button type="button" disabled={!prevDate} onClick={() => prevDate && setSelectedDate(prevDate)}
          title="이전 주문 날짜" className={styles.btnSmall + " bg-white disabled:opacity-30 disabled:cursor-not-allowed"}>◀</button>
        <span className="text-sm font-bold text-black whitespace-nowrap">{formatDateLabel(selectedDate)}</span>
        <button type="button" disabled={!nextDate} onClick={() => nextDate && setSelectedDate(nextDate)}
          title="다음 주문 날짜" className={styles.btnSmall + " bg-white disabled:opacity-30 disabled:cursor-not-allowed"}>▶</button>
        {selectedDate !== today && (
          <button type="button" onClick={() => setSelectedDate(today)} className={styles.btnSmallGhost}>오늘</button>
        )}
        <span className="text-xs text-gray-500">
          {dayItems.length}행{waitingCount > 0 && ` · 입고 대기 ${waitingCount}줄`}{carriedItems.length > 0 && ` · 넘어온 보류 ${carriedItems.length}줄`}
        </span>
        <button type="button" disabled={stockItems.length === 0} onClick={() => setStockOpen(o => !o)}
          title={stockItems.length === 0 ? "보유재고 없음 (입고 또는 반품·교환 수거완료된 줄이 보유로 잡힘)" : "입고됐거나 반품·교환으로 돌아와서 아직 출고 안 한 물건"}
          className={(stockOpen ? styles.btnSmallGreen : styles.btnSmall + " bg-white") + " whitespace-nowrap disabled:opacity-30 disabled:cursor-not-allowed"}>
          보유재고 {stockTotal}장 {stockOpen ? "▲" : "▼"}
        </button>
        <button type="button" onClick={() => setZigzagOpen(true)}
          title="지그재그 배송준비중 주문 엑셀을 올리면 상품을 찾아 오늘 주문서로 만듭니다 (못 찾은 건 거래처: 미분류)"
          className={styles.btnSmall + " bg-white whitespace-nowrap"}>
          지그재그 엑셀
        </button>
        <button type="button" onClick={() => setTransferOpen(true)}
          title="입고·즉시출고된 이체 주문을 거래처별로 합쳐 국민은행 대량이체 엑셀을 만듭니다"
          className={styles.btnSmall + " bg-white whitespace-nowrap"}>
          대량이체 엑셀
        </button>
        {statusErr && <span role="alert" className="text-xs text-red-600">{statusErr}</span>}
        {draftMsg && <span role="status" className={"text-xs " + (draftMsg.error ? "text-red-600" : "text-emerald-700")}>{draftMsg.text}</span>}
      </div>
      {stockOpen && stockItems.length > 0 && (
        <div className="overflow-x-auto border border-emerald-200 rounded-lg mb-3">
          <table className="w-full text-xs border-collapse">
            <thead>
              <tr className="bg-emerald-50">
                <th className={styles.thLeft}>주문일</th>
                <th className={styles.thLeft}>상품명</th>
                <th className={styles.thLeft}>도매상품명</th>
                <th className={styles.thLeft}>거래처</th>
                <th className={styles.thLeft}>옵션</th>
                <th className={styles.thLeft}>들어온 이유</th>
                <th className={styles.th}>보유</th>
                <th className={styles.thLeft}>
                  <div className="flex items-center gap-2">
                    출고
                    <button type="button" onClick={handleShipAll} className={styles.btnSmall + " bg-white font-normal"}>전부 출고</button>
                  </div>
                </th>
              </tr>
            </thead>
            <tbody>
              {stockItems.map(item => {
                const stock = stockOf(item);
                const reasons = [
                  item.received_quantity ? `입고 ${item.received_quantity}` : "",
                  item.claim_type && item.claim_collected_at ? `${item.claim_type === "return" ? "반품" : "교환"} 수거 ${item.claim_quantity ?? 0}` : "",
                  item.shipped_quantity ? `출고 ${item.shipped_quantity}` : "",
                ].filter(Boolean).join(" · ");
                return (
                  <tr key={item.id} className={styles.tr}>
                    <td className="px-2 py-1 text-gray-500 whitespace-nowrap">{formatShortDate(item.created_at)}</td>
                    <td className="px-2 py-1 text-black">{item.product_name}</td>
                    <td className="px-2 py-1 text-gray-600">{item.wholesale_name}</td>
                    <td className="px-2 py-1 text-gray-600">{item.supplier_name}</td>
                    <td className="px-2 py-1 text-black">{item.variant_label}</td>
                    <td className="px-2 py-1 text-gray-500 whitespace-nowrap">{reasons}</td>
                    <td className="px-2 py-1 text-right font-bold text-emerald-700 whitespace-nowrap">{stock}장</td>
                    <td className="px-2 py-1 whitespace-nowrap">
                      <div className="flex items-center gap-1">
                        <input value={shipQty[item.id] == null ? "" : formatComma(shipQty[item.id])} placeholder={String(stock)}
                          aria-label="출고 장수"
                          onFocus={e => e.target.select()}
                          onChange={e => { const d = parseDigits(e.target.value); setShipQty(prev => { const next = { ...prev }; if (d) next[item.id] = Number(d); else delete next[item.id]; return next; }); }}
                          onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) handleShip(item); }}
                          className="w-12 px-1 py-0.5 text-xs text-right text-black border border-gray-300 rounded" />
                        <span className="text-gray-500">장</span>
                        <button type="button" onClick={() => handleShip(item)}
                          title="적은 장수만큼 출고 (비우면 전부)"
                          className={styles.btnSmall + " bg-white"}>출고</button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {loading ? (
        <div className="text-xs text-gray-400">불러오는 중…</div>
      ) : (
        <div className="overflow-x-auto border border-gray-200 rounded-lg mb-3">
          <table className="w-full text-xs border-collapse">
            <thead>
              <tr className="bg-gray-50">
                <th className={styles.th + " w-8"}>관리</th>
                <th className={styles.thLeft}>상품명</th>
                <th className={styles.thLeft}>도매상품명</th>
                <th className={styles.thLeft}>거래처</th>
                <th className={styles.th}>옵션</th>
                <th className={styles.th}>수량</th>
                <th className={styles.th}>단가</th>
                <th className={styles.th}>소계</th>
                <th className={styles.th}>결제</th>
                <th className={styles.thLeft}>보류</th>
                <th className={styles.thLeft + " border-l border-gray-200"}>입고</th>
                <th className={styles.thLeft}>출고</th>
                <th className={styles.thLeft}>메모</th>
                <th className={styles.thLeft + " border-l border-gray-200"}>반품·교환</th>
                <th className={styles.thLeft}>수거</th>
              </tr>
            </thead>
            <tbody>
              {renderDraftRow()}
              {waitingByDate.length > 0 && (
                <tr>
                  <td colSpan={15} className="px-2 pt-3 pb-1 bg-sky-50">
                    <span className="text-sm font-bold text-black">입고 대기: 이전 날짜 주문 중 아직 다 안 들어온 것 {waitingCount}줄</span>
                  </td>
                </tr>
              )}
              {waitingByDate.map(([date, rows]) => {
                const open = isWaitOpen(date, rows);
                return (
                  <Fragment key={`wait-${date}`}>
                    <tr>
                      <td colSpan={15} className="px-2 py-1 bg-sky-50/50 border-t border-sky-100">
                        <div className="flex items-center gap-2">
                          <button type="button" onClick={() => setWaitOpen(prev => ({ ...prev, [date]: !open }))}
                            className="text-xs font-medium text-black hover:underline">
                            {open ? "▼" : "▶"} {formatDateLabel(date)} 주문 {rows.length}줄
                          </button>
                          <button type="button" onClick={() => handleReceiveDate(date, rows)}
                            title="이 날짜 주문 중 남은 줄을 주문수량대로 전부 입고"
                            className={styles.btnSmall + " bg-white whitespace-nowrap"}>이 날짜 전부 입고</button>
                        </div>
                      </td>
                    </tr>
                    {open && rows.map((item, i) => renderRow(item, i, rows))}
                  </Fragment>
                );
              })}
              {carriedItems.length > 0 && (
                <>
                  <tr>
                    <td colSpan={15} className="px-2 pt-3 pb-1 bg-orange-50">
                      <span className="text-sm font-bold text-black">보류: 이전 날짜에서 넘어온 (아직 주문 안 한) 줄</span>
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
                      <td colSpan={15} className="px-2 pt-3 pb-1 bg-gray-50">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-bold text-black">거래처: {supplier}</span>
                          <button type="button" disabled={copyable === 0}
                            onClick={() => handleCopyImage(supplier, rows)}
                            title={copyable === 0 ? "복사할 줄이 없습니다 (수량 없음 또는 보류·미입고·반품·교환)" : "수량이 있는 줄만 이미지로 복사 (단가·메모 제외, 보류·미입고·반품·교환 줄 제외)"}
                            className={styles.btnSmall + " whitespace-nowrap bg-white disabled:opacity-30 disabled:cursor-not-allowed"}>
                            이미지 복사
                          </button>
                          {copyStatus?.supplier === supplier && (
                            <span role="status" className={"text-xs " + (copyStatus.error ? "text-red-600" : "text-emerald-700")}>{copyStatus.text}</span>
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
      <div className="text-xs text-gray-400">맨 위 줄에 입력하고 Enter 또는 [등록]을 누르면 오늘 날짜로 등록됩니다.</div>
      {transferOpen && (
        <BulkTransferModal tenantId={tenantId} items={items} initialDate={selectedDate} orderDate={kstDate}
          senderName={storeName || companyName} onClose={() => setTransferOpen(false)} />
      )}
      {zigzagOpen && (
        <ZigzagImportModal tenantId={tenantId} existingOrderNos={zigzagOrderNos}
          onClose={() => setZigzagOpen(false)} onDone={handleZigzagDone} />
      )}
    </div>
  );
}
