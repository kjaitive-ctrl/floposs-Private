"use client";

// 주문서 — 주문부터 입고까지 한 줄에서 (12-15 사장: 입고 탭 없앰, "확정" 단계 없음. 마이그 287)
//   왼쪽 = 주문할 때 정하는 것: 상품·수량·단가·결제(이체/대납)·구분(일반/미송)·보류
//   오른쪽(푸른 칸) = 물건 온 다음: 입고 수량 → 남음 → 처리 ▾ (재주문·미송·주문 안 함·품절)
//   - [새 주문서] = 오늘 날짜 주문서. 며칠 쉬었어도 대기(재주문)·보류 줄이 그때 넘어옴.
//   - 화면 = 지금 주문서 + 바로 전 주문서 + 아직 처리할 줄이 남은 더 지난 주문서. ◀ 로 지난 주문서만 볼 수도 있음.
//   - 거래처별 [이미지 복사]하면 "보냄" 시각이 남고, 그 뒤에 줄이 바뀌면 "보낸 뒤 바뀜"이 뜸.
//   - 미송 = 주문서 날짜로 선결제 (날짜 미루기는 회계에서). 수량·단가를 고치면 선결제도 같이 바뀜.
// 상품명을 고르면 도매상품명/거래처/단가/옵션이 products 에서 채워짐 (스냅샷, 라이브 조인 아님). 마이그 231.
// 이미지에는 메모·단가가 안 나가고, 보류·품절·주문 안 함 줄은 빠짐 (미송 줄은 주문이라 나감).
// 출고·재고는 다른 화면 (/shipping).
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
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
import MisongDialog from "@/components/shipping/MisongDialog";
import ActionMenu, { type MenuAction } from "@/components/purchase-order/ActionMenu";
import {
  type OrderItem, type OrderItemPatch, type OrderProduct, type Prepayment, variantLabel, stockOf, remainingOf, orderedQtyOf, receivableOf, skipItem, saveSortOrders,
  loadOrderProducts, loadOrderItems, loadPrepayments, addOrderItem, updateOrderItem, updateOrderItemAndRead, deleteOrderItem,
  releaseSoldOut, restockProduct, setProductSupplyPrice, reorderItems, receiveSample, cancelMisong,
} from "@/lib/purchaseOrder";
import {
  type OrderSheetRow, type SheetSend, loadSheets, createSheet, deleteSheet, takeWaiting, toSentLines, markSent, clearSent,
  changedSinceSent, misongOrder, misongResize, cleanError, isHeld, isWaitingMisong, needsAction,
} from "@/lib/orderSheets";
import { isEnter, kstMonthDay, todayKst } from "@/lib/kst";

// 줄 높이 32px — 한 화면에 줄이 많이 보이게 (12-15 사장). 다른 작업 표는 ws 그대로
const cell = {
  td: "px-1 py-0.5 align-middle",
  input: ws.input.replace("h-8", "h-7"),
  inputNum: ws.inputNum.replace("h-8", "h-7"),
  chip: "inline-flex items-center justify-center h-6 px-1.5 text-xs font-medium rounded border whitespace-nowrap disabled:opacity-30 disabled:cursor-not-allowed",
  chipSm: "inline-flex items-center justify-center h-[22px] px-1.5 text-xs font-medium rounded border whitespace-nowrap disabled:opacity-30 disabled:cursor-not-allowed",   // 거래처 머리줄
  in: " bg-sky-50/60",   // 입고 쪽 칸 바탕
};
const COLS = 15;

const md = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
function sentAtLabel(at: string) {
  const time = new Date(at).toLocaleTimeString("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hour12: false });
  return `${kstMonthDay(at).replace(/\. /g, "/").replace(/\.$/, "")} ${time}`;
}
// 더 할 일이 없는 줄 (전부 입고·재주문·주문 안 함, 품절, 또는 보류)
const isDone = (i: OrderItem) => remainingOf(i) === 0 || i.held_reason === "sold_out" || isHeld(i);

const EMPTY_DRAFT = {
  product_id: null as string | null,
  variant_id: null as string | null,   // SKU (마이그 269)
  product_name: "",
  wholesale_name: "",
  supplier_name: "",
  variant_label: "",
  unit_price: 0,
  quantity: 1,
  payment_method: "transfer" as "transfer" | "cash",
  misong: false,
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
  // 주문서 (마이그 287). picked = ◀▶ 로 고른 지난 주문서, null = 지금 화면
  const [sheets, setSheets] = useState<OrderSheetRow[]>([]);
  const [sends, setSends] = useState<SheetSend[]>([]);
  const [prepayments, setPrepayments] = useState<Prepayment[]>([]);
  const [picked, setPicked] = useState<string | null>(null);
  const [showDone, setShowDone] = useState<Record<string, boolean>>({});
  // 화면을 열 때 이미 끝나 있던 줄 — 더 지난 주문서에서 접어 둠 (지금 막 끝낸 줄은 눈앞에서 사라지지 않게)
  const [doneAtLoad, setDoneAtLoad] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [recvDraft, setRecvDraft] = useState<Record<string, string>>({});
  const today = todayKst();
  const latest = sheets.length > 0 ? sheets[sheets.length - 1].order_date : null;
  const [storeName, setStoreName] = useState("");
  const [companyName, setCompanyName] = useState("");
  // 거래처별 복사 결과 문구 (잠시 표시)
  const [copyStatus, setCopyStatus] = useState<{ key: string; text: string; error?: boolean } | null>(null);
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

  // 줄별 살아있는 선결제의 결제일
  const prepayByItem = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const p of prepayments) {
      if (p.quantity - p.cancelled_quantity - p.refunded_quantity <= 0) continue;
      const cur = m.get(p.item_id) ?? [];
      if (!cur.includes(p.pay_on)) m.set(p.item_id, [...cur, p.pay_on]);
    }
    return m;
  }, [prepayments]);

  // 줄·주문서·보냄·선결제 (DB 함수가 여러 줄을 바꾼 뒤에도 이것만 다시)
  const refresh = useCallback(async (first = false) => {
    const [its, sh, pp] = await Promise.all([loadOrderItems(tenantId), loadSheets(tenantId), loadPrepayments(tenantId)]);
    const rows = its.filter(hasContent);
    setItems(rows);
    setSheets(sh.sheets);
    setSends(sh.sends);
    setPrepayments(pp.list);
    if (first) setDoneAtLoad(new Set(rows.filter(isDone).map(i => i.id)));
    const err = sh.error ?? pp.error;
    if (err) setStatusErr(`불러오기 실패: ${err}`);
  }, [tenantId]);

  const loadAll = useCallback(async () => {
    const [prods, , tenantRes, cps] = await Promise.all([
      loadOrderProducts(tenantId),
      refresh(true),
      supabase.from("tenants").select("store_name, company_name").eq("id", tenantId).maybeSingle(),
      loadCounterparties(tenantId),
    ]);
    setProducts(prods);
    setCounterparties(cps.map(c => ({ id: c.id, name: c.name })));
    setStoreName(tenantRes.data?.store_name ?? "");
    setCompanyName(tenantRes.data?.company_name ?? "");
    setLoading(false);
  }, [tenantId, refresh]);
  useEffect(() => { (async () => { await loadAll(); })(); }, [loadAll]);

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
    setPicked(null);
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
      payment_method: d.payment_method,
      misong: d.misong,
    }));
    setDraftMsg(null);
    focusCell(product.variants.some(v => variantLabel(v)) ? "po-draft-option" : "po-draft-quantity");
  }

  // 고른 상품의 이름을 고치면 등록 안 된 상품으로 보고 자동으로 채운 값을 비움.
  function handleDraftNameChange(text: string) {
    setDraft(d => d.product_id
      ? { ...EMPTY_DRAFT, product_name: text, quantity: d.quantity, payment_method: d.payment_method, misong: d.misong }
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
    if (!latest) { setDraftMsg({ text: "주문서가 없습니다 — [새 주문서]를 먼저 누르세요", error: true }); return; }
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
        payment_method: draft.payment_method,
        sheet_date: latest,
      });
      if (error || !item) { setDraftMsg({ text: `등록 실패: ${error ?? "저장된 줄을 받지 못했습니다"}`, error: true }); return; }
      setItems(prev => [...prev, item]);
      if (item.counterparty_id && item.supplier_name && !counterparties.some(c => c.id === item.counterparty_id)) {
        setCounterparties(prev => [...prev, { id: item.counterparty_id!, name: item.supplier_name! }]);
      }
      setPicked(null);
      setDraft(EMPTY_DRAFT);
      let text = `등록됨: ${name || wholesaleName} → ${md(latest)} 주문서 · ${item.supplier_name?.trim() || "거래처 미지정"}`;
      let failed = false;
      if (draft.misong) {
        const res = await misongOrder(item.id);
        failed = !!res.error;
        text += res.error ? ` — 미송은 안 걸렸습니다: ${cleanError(res.error)}` : misongText(res);
        await refresh();
      }
      setDraftMsg({ text, error: failed });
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
    if (savingDraft.current || !latest) return;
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
        sheet_date: latest,
      });
      if (error || !copy) { setStatusErr(`복사 실패: ${error ?? "저장된 줄을 받지 못했습니다"}`); return; }
      setItems(prev => [...prev, copy]);
      setPicked(null);
      setDraftMsg({ text: `복사됨: ${item.product_name || item.wholesale_name || "(이름 없음)"} — 옵션을 골라 주세요` });
      focusCell(`po-${copy.id}-option`);
    } finally {
      savingDraft.current = false;
    }
  }

  async function handleDelete(item: OrderItem) {
    const ask = item.reorder_of
      ? `재주문 줄 "${item.product_name || "(이름 없음)"}"을 지울까요? 원래 주문서의 남은 ${item.quantity}장이 "처리 필요"로 돌아갑니다.`
      : `"${item.product_name || "(이름 없음)"}" 행을 지울까요?`;
    if (!confirm(ask)) return;
    setStatusErr(null);
    const error = await deleteOrderItem(item.id);
    if (error) { setStatusErr(`삭제 실패: ${cleanError(error)}`); return; }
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
    // 미송 줄은 선결제도 같이 바뀜 (마이그 287)
    const error = isWaitingMisong(item) ? await misongResize(item.id, item.quantity, price) : await updateOrderItem(item.id, { unit_price: price });
    if (error) {
      if (before !== null) patchLocal(item.id, { unit_price: before });
      setStatusErr(`단가 저장 실패: ${cleanError(error)}`);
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

  // 보류 — 이번엔 안 보냄. 다음 [새 주문서]로 보류인 채 넘어감. 다시 누르면 해제.
  function toggleHold(item: OrderItem) {
    saveStatus(item, isHeld(item) ? { held_at: null, held_reason: null } : { held_at: new Date().toISOString(), held_reason: null });
  }

  // ── 거래처 품절 (마이그 274) — 창은 SoldOutDialog ──
  const [soldOutFor, setSoldOutFor] = useState<OrderItem | null>(null);
  // [미송] 창 (수량·단가·결제일) — 들어온 다음 남은 수량을 미송으로 할 때
  const [misongFor, setMisongFor] = useState<OrderItem | null>(null);

  async function handleReleaseSoldOut(item: OrderItem) {
    if (!confirm("이 줄의 품절 표시를 풀까요? (상품·컬러 품절은 그대로 — 다시 주문할 때 고르면 해제를 물어봅니다)")) return;
    const error = await releaseSoldOut(item.id);
    if (error) { setStatusErr(`품절 해제 실패: ${error}`); return; }
    patchLocal(item.id, { held_at: null, held_reason: null });
  }

  const nameOf = (item: OrderItem) => item.product_name || item.wholesale_name || "(이름 없음)";

  // DB 함수 하나 부르고 다시 읽기 — task 는 성공 문구, 실패면 { error }
  async function run(task: () => Promise<string | { error: string }>) {
    setBusy(true);
    setStatusErr(null);
    setDraftMsg(null);
    const r = await task();
    await refresh();
    setBusy(false);
    if (typeof r === "string") setDraftMsg({ text: r });
    else setStatusErr(cleanError(r.error));
  }

  // ── 주문서 만들기·지우기 ──
  function handleNewSheet() {
    run(async () => {
      const r = await createSheet();
      if (r.error) return { error: r.error };
      setPicked(null);
      const carried = [r.waiting ? `재주문 등 대기 ${r.waiting}줄` : "", r.held ? `보류 ${r.held}줄` : ""].filter(Boolean).join(", ");
      return `${md(r.date)} 주문서를 만들었습니다${carried ? ` — ${carried} 넘어옴` : ""}`;
    });
  }
  function handleDeleteSheet(date: string) {
    if (!confirm(`${md(date)} 주문서를 지울까요? 넘어왔던 보류·재주문 줄은 원래 자리로 돌아갑니다.`)) return;
    run(async () => {
      const error = await deleteSheet(date);
      return error ? { error } : `${md(date)} 주문서를 지웠습니다`;
    });
  }

  // ── 구분: 일반 ↔ 미송 ──
  function misongText(r: { payOn: string; amount: number; inCell: boolean }) {
    return r.inCell ? ` · 미송 선결제 ${formatComma(r.amount)}원 (결제일 ${md(r.payOn)}${latest && r.payOn !== latest ? " — 주문서 날짜는 마감됨" : ""})` : " · 미송";
  }
  function setMisong(item: OrderItem) {
    run(async () => {
      const r = await misongOrder(item.id);
      return r.error ? { error: r.error } : `${nameOf(item)}${misongText(r)}`;
    });
  }
  function unsetMisong(item: OrderItem) {
    const pay = prepayByItem.get(item.id);
    if (!confirm(`${nameOf(item)} 미송을 취소할까요?${pay ? `\n\n선결제 (결제일 ${pay.map(md).join(", ")})\n- 아직 결제 전이면 상품매입 칸에서 빠집니다\n- 이미 결제(마감)한 날이면 안 들어온 만큼 거래처 예치금으로 남습니다` : ""}`)) return;
    run(async () => {
      const r = await cancelMisong(item.id);
      return r.error ? { error: r.error } : `미송 취소: ${nameOf(item)}${r.deposit ? ` · 예치금 +${formatComma(r.deposit)}원` : ""}`;
    });
  }

  // ── 입고 ──
  async function saveReceived(item: OrderItem, value: number | null): Promise<string | null> {
    const max = receivableOf(item);
    if (value !== null && value > max) return `${nameOf(item)}: 입고는 최대 ${max}장입니다`;
    const minNeeded = (item.shipped_quantity ?? 0) + (item.removed_quantity ?? 0) - (item.returned_quantity ?? 0);
    if ((value ?? 0) < minNeeded) return `${nameOf(item)}: 이미 출고·반품된 ${minNeeded}장보다 적게 줄일 수 없습니다 — 출고부터 취소하세요`;
    const prev = item.received_quantity ?? null;
    if (value === prev) return null;
    patchLocal(item.id, { received_quantity: value });
    const error = await updateOrderItem(item.id, { received_quantity: value });
    if (error) { patchLocal(item.id, { received_quantity: prev }); return `입고 저장 실패: ${cleanError(error)}`; }
    if (item.is_sample_request && !item.sample_product_id && (value ?? 0) > 0) {
      const r = await receiveSample(item.id);
      if ("error" in r) return `샘플 탭 등록 실패: ${r.error}`;
      patchLocal(item.id, { sample_product_id: r.productId, product_id: item.product_id ?? r.productId });
    }
    return null;
  }

  async function commitReceived(item: OrderItem) {
    const raw = recvDraft[item.id];
    if (raw === undefined) return;
    const value = raw === "" ? null : Number(raw);
    const error = await saveReceived(item, value);
    // 저장하는 동안 다시 고쳐 적은 값은 지우지 않음
    setRecvDraft(prev => { if (prev[item.id] !== raw) return prev; const n = { ...prev }; delete n[item.id]; return n; });
    if (error) { setStatusErr(error); return; }
    if (value === (item.received_quantity ?? null)) return;
    setStatusErr(null);
    const rest = Math.max(0, receivableOf(item) - (value ?? 0));
    setDraftMsg({ text: `입고 ${value ?? 0}장: ${nameOf(item)}${rest > 0 ? ` — 남은 ${rest}장은 [처리]에서` : ""}` });
    if (item.held_reason === "misong" || prepayByItem.has(item.id)) refresh();   // 다 들어오면 DB 가 미송 표시를 풂
  }

  // Enter = 저장하고 다음 입고 칸으로 (영수증 보며 위에서 아래로)
  function handleReceiveEnter(e: KeyboardEvent<HTMLInputElement>) {
    if (!isEnter(e)) return;
    const all = Array.from(document.querySelectorAll<HTMLInputElement>("input[data-recv]:not(:disabled)"));
    const next = all[all.indexOf(e.currentTarget) + 1];
    if (next) next.focus(); else e.currentTarget.blur();
  }

  function receiveAll(rows: OrderItem[], label: string) {
    const targets = rows.filter(i => needsAction(i) || isWaitingMisong(i));
    if (targets.length === 0 || !confirm(`${label} 남은 ${targets.length}줄을 전부 입고할까요?`)) return;
    run(async () => {
      const errors: string[] = [];
      for (const item of targets) { const e = await saveReceived(item, receivableOf(item)); if (e) errors.push(e); }
      return errors.length ? { error: `${targets.length - errors.length}줄 입고, ${errors.length}줄 실패 — ${errors[0]}` } : `${label} ${targets.length}줄 전부 입고`;
    });
  }

  // ── 재주문 — 더 새 주문서가 있으면 거기로, 없으면 다음 주문서 대기 (DB 가 정함) ──
  function reorder(rows: OrderItem[], label: string) {
    const targets = rows.filter(needsAction);   // 미송 줄은 [미송 취소] 먼저
    if (targets.length === 0) return;
    const qty = targets.reduce((a, i) => a + remainingOf(i), 0);
    if (targets.length > 1 && !confirm(`${label} 남은 ${targets.length}줄 ${qty}장을 재주문할까요? (미송 줄은 빼고)`)) return;
    run(async () => {
      const r = await reorderItems(targets.map(i => i.id));
      if (r.error) return { error: r.error };
      return `재주문: ${label} ${qty}장 → ${latest && targets[0].sheet_date !== latest ? `${md(latest)} 주문서` : "다음 주문서 대기 ([새 주문서]를 누르면 들어감)"}`;
    });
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
    const error = isWaitingMisong(item) ? await misongResize(item.id, qty, item.unit_price ?? 0) : await updateOrderItem(item.id, { quantity: qty });
    if (error) {
      if (before !== null) patchLocal(item.id, { quantity: before });
      setStatusErr(`수량 저장 실패: ${cleanError(error)}`);
    }
  }

  // 거래처 칸 후보 = 회계 거래처 목록 (고르면 그 ID 로 저장). 상품 없는 줄에서만 씀.
  const supplierOptions = useMemo(
    () => Array.from(new Set(counterparties.map(c => c.name.trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b, "ko")),
    [counterparties]
  );

  const stockItems = useMemo(() => items.filter(item => stockOf(item) > 0), [items]);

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

  const bySheet = useMemo(() => {
    const m = new Map<string, OrderItem[]>();
    for (const i of items) if (i.sheet_date) m.set(i.sheet_date, [...(m.get(i.sheet_date) ?? []), i]);
    return m;
  }, [items]);
  const waitingItems = items.filter(i => !i.sheet_date);   // 다음 주문서 대기

  const dates = sheets.map(s => s.order_date);
  const viewDate = picked ?? latest;
  const viewIndex = viewDate ? dates.indexOf(viewDate) : -1;
  const prevDate = viewIndex > 0 ? dates[viewIndex - 1] : null;
  const nextDate = viewIndex >= 0 && viewIndex < dates.length - 1 ? dates[viewIndex + 1] : null;
  const previous = dates.length > 1 ? dates[dates.length - 2] : null;
  // 지난 주문서 중 아직 손이 가야 하는 것 (최근 것부터)
  const openPast = dates.filter(d => d !== latest).reverse()
    .map(date => ({ date, todo: (bySheet.get(date) ?? []).filter(needsAction).length, misong: (bySheet.get(date) ?? []).filter(isWaitingMisong).length }))
    .filter(x => x.todo > 0 || x.misong > 0);
  const misongTotal = items.filter(isWaitingMisong).length;
  const shownDates = picked ? [picked]
    : dates.filter(d => d === latest || d === previous || openPast.some(x => x.date === d)).reverse();

  const q = search.trim().toLowerCase();
  const matches = (i: OrderItem) => !q || [i.product_name, i.wholesale_name, i.variant_label, i.supplier_name, i.memo]
    .some(v => (v ?? "").toLowerCase().includes(q));

  // 거래처별 묶음 (가나다, 미지정은 맨 뒤). 거래처 이름은 blur 때만 로컬에 반영되므로 입력 중에 묶음이 바뀌지 않음
  function groupRows(rows: OrderItem[]): { key: string; name: string; cp: string | null; rows: OrderItem[] }[] {
    const map = new Map<string, { key: string; name: string; cp: string | null; rows: OrderItem[] }>();
    for (const item of rows) {
      const name = (item.supplier_name || "").trim() || "미지정";
      const cp = item.counterparty_id ?? null;
      const key = cp ?? `name:${name}`;
      if (!map.has(key)) map.set(key, { key, name, cp, rows: [] });
      map.get(key)!.rows.push(item);
    }
    return Array.from(map.values())
      .sort((a, b) => (a.cp ? 0 : 1) - (b.cp ? 0 : 1) || a.name.localeCompare(b.name, "ko"));
  }

  function goToSheet(date: string) {
    setPicked(null);
    setTimeout(() => document.getElementById(`po-sheet-${date}`)?.scrollIntoView({ block: "center" }), 50);
  }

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

  async function recordSent(date: string, cp: string | null, rows: OrderItem[]): Promise<string | null> {
    const { send, error } = await markSent(tenantId, date, cp, toSentLines(rows.filter(isOrderable)));
    if (send) setSends(prev => [...prev, send]);
    return error;
  }

  // 클릭 직후 동기로 복사를 시작해야 브라우저가 사용자 동작으로 인정함 (await 전에 렌더 시작).
  async function handleCopyImage(date: string, key: string, supplier: string, cp: string | null, rows: OrderItem[]) {
    const targets = rows.filter(isOrderable);
    if (targets.length === 0) return;
    const excluded = rows.filter(i => (i.held_at && i.held_reason !== "misong") || (orderedQtyOf(i) === 0 && i.quantity > 0)).length;
    const store = storeName || companyName;
    const company = companyName.replace(/^\(주\)\s*/, "주식회사 ");
    const image = renderOrderImage(`${store}/주문`, store === companyName ? "" : `(${company})`, targets.map(toImageRow));
    const noOption = targets.filter(i => !i.variant_label).length;
    let status: { key: string; text: string; error?: boolean };
    try {
      const result = await copyOrderImage(image, `${sanitizeFilename(`${store}_주문_${supplier}`)}.png`);
      const sentError = await recordSent(date, cp, rows);
      const base = result === "copied" ? `복사됨 ${targets.length}줄 — 카톡에 붙여넣으세요` : `복사가 막혀 파일로 내려받았습니다 (${targets.length}줄)`;
      const notes = [
        noOption > 0 ? `옵션 없는 줄 ${noOption}개` : "",
        excluded > 0 ? `보류·품절·주문 안 함 ${excluded}줄 제외` : "",
        sentError ? `보냄 기록 실패: ${sentError}` : "",
      ].filter(Boolean);
      status = { key, text: [base, ...notes].join(" · "), error: !!sentError };
    } catch (e) {
      status = { key, text: `이미지 복사 실패: ${e instanceof Error ? e.message : String(e)}`, error: true };
    }
    setCopyStatus(status);
    if (copyStatusTimer.current) clearTimeout(copyStatusTimer.current);
    copyStatusTimer.current = setTimeout(() => setCopyStatus(null), 4000);
  }

  // 전화로 주문했을 때 직접 찍기 / 잘못 찍은 것 풀기
  async function handleMarkSent(date: string, cp: string | null, rows: OrderItem[]) {
    const error = await recordSent(date, cp, rows);
    if (error) setStatusErr(`보냄 기록 실패: ${error}`);
  }
  async function handleClearSent(date: string, cp: string | null, supplier: string) {
    if (!confirm(`${supplier} 보냄 표시를 풀까요?`)) return;
    const ids = sends.filter(s => s.order_date === date && s.counterparty_id === cp).map(s => s.id);
    const error = await clearSent(ids);
    if (error) { setStatusErr(`보냄 표시 풀기 실패: ${error}`); return; }
    setSends(prev => prev.filter(s => !ids.includes(s.id)));
  }

  function renderDraftRow() {
    // 옵션 = 그 상품의 SKU 목록 (값은 SKU id, 글자는 표시용)
    const options = (products.find(p => p.id === draft.product_id)?.variants ?? [])
      .map(v => ({ id: v.id, label: variantLabel(v), soldOut: !!v.sold_out })).filter(o => o.label);
    return (
      <tr className="bg-gray-50 border-b border-gray-300">
        <td className={cell.td + " text-center"}>
          <button type="button" disabled={saving} onClick={submitDraft} title="이 줄 등록 (Enter)"
            className={ws.btn + tone.primary + " w-full"}>
            {saving ? "저장 중" : "등록"}
          </button>
        </td>
        <td className={cell.td}>
          <ProductPickerCombobox
            id="po-draft-name"
            products={products}
            value={draft.product_name}
            onTextChange={handleDraftNameChange}
            onPick={handleDraftPick}
            onKeyDownNav={handleDraftEnter}
            inputClassName={cell.input}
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
        <td className={cell.td}>
          <ProductPickerCombobox
            field="wholesale"
            products={products}
            value={draft.wholesale_name}
            onTextChange={text => setDraft(d => ({ ...d, wholesale_name: text }))}
            onPick={handleDraftPick}
            onKeyDownNav={handleDraftEnter}
            inputClassName={cell.input}
          />
        </td>
        <td className={cell.td}>
          {draft.product_id ? (
            // 상품을 고르면 거래처는 상품의 거래처 (바꾸려면 상품 화면에서) — 마이그 272
            <div className={cell.input + " flex items-center text-gray-700 bg-gray-50"} title="상품의 거래처 — 바꾸려면 상품 화면에서">
              {draft.supplier_name || "-"}
            </div>
          ) : (
            <SuggestInput id="po-draft-supplier" value={draft.supplier_name} placeholder="거래처" options={supplierOptions}
              onChange={text => setDraft(d => ({ ...d, supplier_name: text }))}
              onKeyDownNav={handleDraftEnter}
              className={cell.input} />
          )}
        </td>
        <td className={cell.td}>
          {options.length > 0 ? (
            <select id="po-draft-option" value={draft.variant_id ?? ""}
              onChange={async e => {
                const picked = options.find(o => o.id === e.target.value);
                const product = products.find(p => p.id === draft.product_id);
                if (picked?.soldOut && product && !(await confirmRestock(product, picked.id))) return;
                setDraft(d => ({ ...d, variant_id: picked?.id ?? null, variant_label: picked?.label ?? "" }));
              }}
              onKeyDown={handleDraftSelectEnter}
              className={cell.input}>
              <option value="">선택</option>
              {options.map(o => <option key={o.id} value={o.id}>{o.label}{o.soldOut ? " (품절)" : ""}</option>)}
            </select>
          ) : (
            <input id="po-draft-option" value={draft.variant_label} placeholder="옵션"
              onChange={e => setDraft(d => ({ ...d, variant_label: e.target.value }))}
              onKeyDown={handleDraftEnter}
              className={cell.input} />
          )}
        </td>
        <td className={cell.td}>
          <input id="po-draft-quantity" value={formatComma(draft.quantity)} placeholder="0" inputMode="numeric"
            onFocus={e => e.target.select()}
            onChange={e => setDraft(d => ({ ...d, quantity: Number(parseDigits(e.target.value) || "0") }))}
            onKeyDown={handleDraftEnter}
            className={cell.inputNum} />
        </td>
        <td className={cell.td}>
          <input value={formatComma(draft.unit_price)} placeholder="0" inputMode="numeric"
            onChange={e => setDraft(d => ({ ...d, unit_price: Number(parseDigits(e.target.value) || "0") }))}
            onKeyDown={handleDraftEnter}
            className={cell.inputNum} />
        </td>
        <td className={cell.td + " px-2 " + ws.num}>{formatComma(draft.unit_price * draft.quantity)}</td>
        <td className={cell.td + " text-center"}>
          <button type="button" onClick={() => setDraft(d => ({ ...d, payment_method: d.payment_method === "cash" ? "transfer" : "cash" }))}
            title="결제 — 이체(기본) ↔ 대납(사입삼촌이 대신 결제)" className={cell.chip + (draft.payment_method === "cash" ? tone.proxy : tone.off)}>
            {draft.payment_method === "cash" ? "대납" : "이체"}
          </button>
        </td>
        <td className={cell.td + " text-center"}>
          <button type="button" onClick={() => setDraft(d => ({ ...d, misong: !d.misong }))}
            title="구분 — 일반(기본) ↔ 미송(먼저 결제하고 기다림)" className={cell.chip + (draft.misong ? tone.sponsor : tone.off)}>
            {draft.misong ? "미송" : "일반"}
          </button>
        </td>
        <td colSpan={5} className={cell.td + " " + ws.sub}>Enter 또는 [등록] → {latest ? `${md(latest)} 주문서에 추가` : "[새 주문서]를 먼저 누르세요"}</td>
      </tr>
    );
  }

  // section = 같은 거래처 묶음의 줄들 — 끌어다 놓기 범위.
  // arrived = 이 주문서 물건이 들어오기 시작함 (남은 수량을 주황으로 — 손이 가야 함)
  function renderRow(item: OrderItem, section: OrderItem[], arrived: boolean) {
    const product = products.find(p => p.id === item.product_id);
    const variants = product?.variants ?? [];
    const options = variants.map(v => ({ id: v.id, label: variantLabel(v), soldOut: !!v.sold_out })).filter(o => o.label);
    // SKU 연결이 안 된 옛 줄(옵션 글자만 있음) — 글자를 회색으로 보여주고 SKU 를 고르게 함
    const unlinkedLabel = !item.variant_id && item.variant_label ? item.variant_label : null;
    const subtotal = (item.unit_price || 0) * (item.quantity || 0);
    const onLatest = item.sheet_date === latest;
    const hold = isHeld(item);
    const isSoldOut = item.held_reason === "sold_out";   // 거래처 품절 = 끝난 줄 (마이그 274)
    const isMisong = isWaitingMisong(item);              // 미송 = 먼저 결제하고 기다림 (마이그 280)
    const skipped = item.skipped_quantity ?? 0;
    const reordered = item.reordered_quantity ?? 0;
    const received = item.received_quantity ?? 0;
    const allSkipped = item.quantity > 0 && orderedQtyOf(item) === 0;
    const rest = remainingOf(item);
    const cash = item.payment_method === "cash";
    const payOn = prepayByItem.get(item.id);

    const reorderTo = latest && item.sheet_date !== latest ? `${md(latest)} 주문서` : "다음 주문서";
    const actions: MenuAction[] = isMisong ? [
      { label: "미송 취소", hint: "거래처가 미송을 취소함 — 결제 전이면 칸에서 빠지고, 결제했으면 예치금으로. 그 뒤 재주문·주문 안 함", onClick: () => unsetMisong(item) },
    ] : [
      { label: `재주문 → ${reorderTo}`, hint: "남은 수량을 새 줄로 다시 주문", onClick: () => reorder([item], nameOf(item)) },
      { label: "미송 (먼저 결제)", hint: "수량·단가·결제일을 정하고 기다림", tone: "text-violet-800", onClick: () => setMisongFor(item) },
      { label: "주문 안 함", hint: "고객 취소 등으로 더 기다리지 않음 — 기록만 남음", onClick: () => handleSkip(item) },
      { label: "품절", hint: "거래처 품절 — 이 줄을 끝내고 상품·컬러 품절 처리", tone: "text-red-700", onClick: () => setSoldOutFor(item) },
    ];

    return (
      <tr key={item.id}
        onDragOver={e => {
          if (!dragId || !section.some(i => i.id === dragId)) return; // 다른 묶음으로는 못 옮김
          e.preventDefault();
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          const after = e.clientY > r.top + r.height / 2;
          if (dropAt?.id !== item.id || dropAt.after !== after) setDropAt({ id: item.id, after });
        }}
        onDrop={e => {
          e.preventDefault();
          e.stopPropagation();
          if (dragId && dropAt?.id === item.id) handleReorder(section, dragId, item.id, dropAt.after);
          setDragId(null); setDropAt(null);
        }}
        className={ws.tr + (hold ? " bg-amber-50" : isSoldOut ? " bg-red-50/70" : allSkipped ? " bg-gray-100 text-gray-500" : "")
          + (dragId === item.id ? " opacity-40" : "")
          + (dropAt?.id === item.id && dragId !== item.id
            ? (dropAt.after ? " shadow-[inset_0_-2px_0_0_#000]" : " shadow-[inset_0_2px_0_0_#000]") : "")}>
        <td className={cell.td + " whitespace-nowrap"}>
          <div className="flex items-center gap-0.5">
            {section.length > 1 ? (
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
                className="w-3 text-base leading-none text-gray-400 hover:text-black cursor-grab active:cursor-grabbing select-none">⠿</span>
            ) : <span className="w-3" />}
            <button type="button" onClick={() => handleCopy(item)} aria-label="이 줄 복사"
              className={ws.btnIcon.replace("w-7 h-7", "w-6 h-6") + " hover:border-black hover:text-black"}
              title="이 줄 복사 (옵션만 바꿔서 새로 주문)">⧉</button>
            <button type="button" onClick={() => handleDelete(item)} aria-label="이 줄 삭제"
              className={ws.btnIcon.replace("w-7 h-7", "w-6 h-6") + " text-xl hover:border-red-600 hover:text-red-600"}
              title="이 행 삭제">×</button>
          </div>
        </td>
        <td className={cell.td}>
          <ProductPickerCombobox
            id={`po-${item.id}-name`}
            products={products}
            value={item.product_name ?? ""}
            onTextChange={text => patchLocal(item.id, { product_name: text })}
            onPick={product => handlePick(item, product)}
            onBlurCommit={() => updateOrderItem(item.id, { product_name: item.product_name })}
            inputClassName={cell.input}
          />
        </td>
        <td className={cell.td}>
          <ProductPickerCombobox
            field="wholesale"
            products={products}
            value={item.wholesale_name ?? ""}
            onTextChange={text => patchLocal(item.id, { wholesale_name: text })}
            onPick={product => handlePick(item, product)}
            onBlurCommit={() => updateOrderItem(item.id, { wholesale_name: item.wholesale_name || null })}
            inputClassName={cell.input}
          />
        </td>
        <td className={cell.td}>
          {item.product_id ? (
            // 상품이 있는 줄 = 상품의 거래처(호수)로 DB 가 정함 — 마이그 272
            <div className="px-1.5 truncate text-gray-600" title={`${item.supplier_name || "-"} — 상품의 거래처, 바꾸려면 상품 화면에서`}>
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
              className={cell.input} />
          )}
        </td>
        <td className={cell.td}>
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
              className={cell.input + (unlinkedLabel ? " text-orange-700" : "")}>
              <option value="">선택</option>
              {unlinkedLabel && <option value="__unlinked" disabled>{unlinkedLabel} (연결 안 됨)</option>}
              {options.map(o => <option key={o.id} value={o.id}>{o.label}{o.soldOut ? " (품절)" : ""}</option>)}
            </select>
          ) : (
            <input id={`po-${item.id}-option`} defaultValue={item.variant_label ?? ""} placeholder="옵션"
              onKeyDown={blurOnEnter}
              onBlur={e => { const v = e.target.value; patchLocal(item.id, { variant_label: v }); updateOrderItem(item.id, { variant_label: v || null }); }}
              className={cell.input} />
          )}
        </td>
        <td className={cell.td}>
          <input value={formatComma(item.quantity ?? "")} placeholder="0" inputMode="numeric" aria-label={`${nameOf(item)} 주문 수량`}
            onFocus={e => { qtyAtFocus.current = item.quantity ?? 0; e.target.select(); }}
            onChange={e => patchLocal(item.id, { quantity: Number(parseDigits(e.target.value) || "0") })}
            onKeyDown={blurOnEnter}
            onBlur={() => handleQuantityBlur(item)}
            className={cell.inputNum} />
        </td>
        <td className={cell.td}>
          <input value={formatComma(item.unit_price ?? "")} placeholder="0" inputMode="numeric" aria-label={`${nameOf(item)} 단가`}
            onFocus={() => { priceAtFocus.current = item.unit_price ?? 0; }}
            onChange={e => patchLocal(item.id, { unit_price: Number(parseDigits(e.target.value) || "0") })}
            onKeyDown={blurOnEnter}
            onBlur={() => handlePriceBlur(item)}
            className={cell.inputNum} />
        </td>
        <td className={cell.td + " px-2 " + ws.num}>{formatComma(subtotal)}</td>
        <td className={cell.td + " text-center"}>
          <button type="button" onClick={() => togglePayment(item)}
            title="결제 — 이체(기본) ↔ 대납(사입삼촌 예치금에서 대신 결제, 부가세 없음)"
            className={cell.chip + (cash ? tone.proxy : tone.off)}>{cash ? "대납" : "이체"}</button>
        </td>
        <td className={cell.td + " text-center"}>
          {isMisong ? (
            <button type="button" disabled={busy} onClick={() => unsetMisong(item)}
              title={`미송 — 먼저 결제하고 기다림${payOn ? ` (결제일 ${payOn.map(md).join(", ")})` : ""}. 누르면 미송 취소`}
              className={cell.chip + tone.sponsor}>미송</button>
          ) : onLatest && received === 0 && rest > 0 && !hold && !isSoldOut ? (
            <button type="button" disabled={busy} onClick={() => setMisong(item)}
              title="거래처가 미송이라 하면 누르세요 — 주문서 날짜로 선결제 (날짜 미루기는 회계에서)"
              className={cell.chip + tone.off}>일반</button>
          ) : <span className={ws.sub}>{payOn ? "미송" : "일반"}</span>}
        </td>
        <td className={cell.td + " text-center"}>
          {(hold || (onLatest && received === 0 && rest > 0 && !item.held_at)) && (
            <input type="checkbox" checked={hold} onChange={() => toggleHold(item)} aria-label={`${nameOf(item)} 보류`}
              title={hold ? "풀면 이 주문서에서 주문합니다" : "이번엔 안 보냄 — 다음 [새 주문서]로 넘어감"}
              className="w-4 h-4 align-middle accent-amber-600" />
          )}
        </td>
        <td className={cell.td + cell.in + " border-l-2 border-l-sky-200"}>
          {!hold && (received > 0 || (!isSoldOut && receivableOf(item) > 0)) && (
            <input data-recv value={recvDraft[item.id] ?? (item.received_quantity == null ? "" : String(item.received_quantity))}
              placeholder="-" inputMode="numeric" aria-label={`${nameOf(item)} 입고 수량`}
              title="들어온 수량 (이 줄 전체) — Enter 를 누르면 다음 줄 입고 칸으로"
              onFocus={e => e.target.select()}
              onChange={e => setRecvDraft(prev => ({ ...prev, [item.id]: parseDigits(e.target.value) }))}
              onKeyDown={handleReceiveEnter}
              onBlur={() => commitReceived(item)}
              disabled={busy}
              className={cell.inputNum} />
          )}
        </td>
        <td className={cell.td + cell.in + " px-1.5 text-right tabular-nums text-sm font-medium"
          + (rest === 0 ? " text-emerald-700" : isMisong ? " text-violet-800" : arrived && !item.held_at ? " text-orange-700" : " text-gray-500")}>
          {rest === 0 ? (received > 0 ? "✓" : "") : rest}
        </td>
        <td className={cell.td + cell.in + " whitespace-nowrap"}>
          <div className="flex items-center gap-1">
            {hold && skipped === 0 ? (
              <button type="button" disabled={busy} onClick={() => handleSkip(item)} title="결국 안 시킴 — 기록만 남고 더 안 넘어감"
                className={cell.chip + tone.danger}>주문 안 함</button>
            ) : isSoldOut ? (
              <button type="button" onClick={() => handleReleaseSoldOut(item)} title="거래처 품절로 끝난 줄 — 누르면 품절 표시 해제"
                className={cell.chip + tone.danger}>품절</button>
            ) : rest > 0 && !hold ? (
              <ActionMenu label={isMisong ? `미송 ${payOn ? md(payOn[0]) : ""}` : "처리"} disabled={busy} actions={actions}
                title={isMisong ? "먼저 결제하고 기다리는 중 (날짜 = 결제일). 들어오면 입고 칸에" : "안 들어온 수량을 어떻게 할지"}
                className={cell.chip + (isMisong ? tone.sponsor : arrived ? tone.short : tone.off)} />
            ) : null}
            {reordered > 0 && <span className={ws.sub}>재주문 {reordered}</span>}
            {skipped > 0 && (
              <button type="button" onClick={() => handleSkip(item)} title="누르면 되돌리기"
                className="text-xs text-gray-600 underline underline-offset-2 hover:text-black">안 함 {skipped}</button>
            )}
          </div>
        </td>
        <td className={cell.td}>
          <div className="flex items-center gap-1">
            {item.is_sample_request && (
              <span className={badge.base + " shrink-0" + (item.sample_product_id ? badge.done : badge.warn)}
                title={item.sample_product_id ? "입고되어 샘플 탭에 등록됨" : "스타일링에서 온 샘플요청 — 입고하면 샘플 탭에 자동 등록"}>
                {item.sample_product_id ? "샘플 등록됨" : "샘플요청"}
              </span>
            )}
            {cash && subtotal > 30000 && (
              <span className={badge.base + " shrink-0" + badge.warn} title="3만원 넘는 대납은 적격증빙이 없으면 가산세 대상일 수 있습니다">증빙 확인</span>
            )}
            <input key={item.memo ?? ""} defaultValue={item.memo ?? ""} placeholder="메모" title={item.memo ?? undefined}
              onKeyDown={blurOnEnter}
              onBlur={e => { const v = e.target.value.trim(); if (v !== (item.memo ?? "")) saveStatus(item, { memo: v || null }); }}
              className={cell.input} />
          </div>
        </td>
      </tr>
    );
  }

  // 거래처 머리줄 — 보냄 상태 · 이미지 복사 · (물건이 오면) 전부 입고·남은 것 재주문
  function renderSupplierHeader(date: string, g: { key: string; name: string; cp: string | null; rows: OrderItem[] }, arrived: boolean) {
    const sheet = sheets.find(s => s.order_date === date);
    const copyable = g.rows.filter(isOrderable);
    const send = sends.filter(s => s.order_date === date && s.counterparty_id === g.cp).at(-1);
    const changed = send && date === latest ? changedSinceSent(send, g.rows, isOrderable) : 0;
    const open = g.rows.filter(i => needsAction(i) || isWaitingMisong(i)).length;
    const todo = g.rows.filter(needsAction).length;
    const statusKey = `${date}|${g.key}`;
    const label = `${md(date)} ${g.name}`;
    return (
      <tr>
        <td colSpan={COLS} className="px-2 py-0.5 bg-gray-50 border-t border-gray-200">
          <div className="flex items-center gap-2">
            <span className={ws.groupTitle}>{g.name}</span>
            <span className={ws.sub + " tabular-nums"}>{g.rows.length}줄 · {copyable.reduce((a, i) => a + orderedQtyOf(i), 0)}장</span>
            {send ? (
              <button type="button" onClick={() => handleClearSent(date, g.cp, g.name)} title="누르면 보냄 표시 풀기"
                className={cell.chipSm + tone.done}>보냄 {sentAtLabel(send.sent_at)}</button>
            ) : date === latest && sheet?.sends_tracked && copyable.length > 0 && (
              <span className={ws.sub}>아직 안 보냄</span>
            )}
            {changed > 0 && <span className={badge.base + badge.short} title="보낸 다음 추가·삭제·수량·옵션이 바뀐 줄 — 이미지를 다시 보내세요">보낸 뒤 바뀜 {changed}줄</span>}
            <button type="button" disabled={copyable.length === 0}
              onClick={() => handleCopyImage(date, statusKey, g.name, g.cp, g.rows)}
              title={copyable.length === 0 ? "복사할 줄이 없습니다 (수량 없음 또는 보류·품절)" : "거래처에 보낼 이미지 (단가·메모 제외, 보류·품절 줄 제외) — 복사하면 보냄 시각이 남음"}
              className={cell.chipSm + tone.normal}>이미지 복사</button>
            {date === latest && sheet?.sends_tracked && copyable.length > 0 && (!send || changed > 0) && (
              <button type="button" onClick={() => handleMarkSent(date, g.cp, g.rows)} title="전화 등으로 주문했을 때 직접 표시"
                className={cell.chipSm + tone.off}>보냄 표시</button>
            )}
            {copyStatus?.key === statusKey && (
              <span role="status" className={"text-xs " + (copyStatus.error ? "font-medium text-red-700" : "text-emerald-800")}>{copyStatus.text}</span>
            )}
            {arrived && open > 0 && (
              <span className="ml-auto flex items-center gap-1">
                <button type="button" disabled={busy} onClick={() => receiveAll(g.rows, label)} title="영수증에 다 있을 때 — 남은 줄 전부 입고"
                  className={cell.chipSm + tone.normal}>전부 입고</button>
                {todo > 0 && (
                  <button type="button" disabled={busy} onClick={() => reorder(g.rows, label)} title="안 들어온 것 그대로 다시 주문 (미송 줄은 빼고)"
                    className={cell.chipSm + tone.off}>남은 것 재주문</button>
                )}
              </span>
            )}
          </div>
        </td>
      </tr>
    );
  }

  function renderSheet(date: string) {
    const all = bySheet.get(date) ?? [];
    const isLatest = date === latest;
    const arrived = !isLatest || date < today || all.some(i => (i.received_quantity ?? 0) > 0);
    const showAll = showDone[date] ?? (isLatest || date === previous || date === picked);
    const visible = all.filter(i => matches(i) && (showAll || !!q || !(doneAtLoad.has(i.id) && isDone(i))));
    const hidden = all.length - visible.length;
    const todo = all.filter(needsAction).length;
    const misong = all.filter(isWaitingMisong).length;
    const sheet = sheets.find(s => s.order_date === date);
    // 잘못 만든 주문서 — 새로 적은 줄도 보낸 거래처도 없을 때만 지울 수 있음 (DB 도 검사)
    const removable = isLatest && date === today && !!sheet && all.every(i => i.created_at < sheet.created_at) && !sends.some(s => s.order_date === date);
    return (
      <Fragment key={date}>
        <tr id={`po-sheet-${date}`}>
          <td colSpan={COLS} className={"px-2 py-1.5 border-y " + (isLatest ? "bg-sky-100 border-sky-200" : "bg-gray-200 border-gray-300")}>
            <div className="flex items-center gap-3">
              <b className="text-sm text-black">{formatDateLabel(date)} 주문서</b>
              <span className="text-xs text-gray-700 tabular-nums">{all.length}줄</span>
              {arrived && todo > 0 && <span className={badge.base + badge.short}>처리 필요 {todo}줄</span>}
              {misong > 0 && <span className={badge.base + " bg-violet-50 text-violet-800"}>미송 대기 {misong}줄</span>}
              {arrived && all.length > 0 && todo === 0 && misong === 0 && <span className="text-xs text-emerald-800">다 처리됨</span>}
              {!q && (hidden > 0 || showDone[date]) && (
                <button type="button" onClick={() => setShowDone(prev => ({ ...prev, [date]: !showAll }))}
                  className="text-xs text-gray-700 underline underline-offset-2 hover:text-black">
                  {showAll ? "끝난 줄 접기" : `끝난 줄 ${hidden}개 보기`}
                </button>
              )}
              {removable && (
                <button type="button" disabled={busy} onClick={() => handleDeleteSheet(date)}
                  className="ml-auto text-xs text-gray-700 underline underline-offset-2 hover:text-red-700">잘못 만든 주문서 지우기</button>
              )}
            </div>
          </td>
        </tr>
        {visible.length === 0 && (
          <tr><td colSpan={COLS} className="px-3 py-3 text-center text-gray-500">{q ? "검색 결과가 없습니다" : "아직 적은 줄이 없습니다 — 위 입력 줄에서 상품을 등록하세요"}</td></tr>
        )}
        {groupRows(visible).map(g => {
          // 보냄·전부 입고는 안 보이는 줄까지 거래처 전체 기준
          const whole = { ...g, rows: all.filter(i => (i.counterparty_id ?? `name:${(i.supplier_name || "").trim() || "미지정"}`) === g.key) };
          return (
            <Fragment key={g.key}>
              {renderSupplierHeader(date, whole, arrived)}
              {g.rows.map(item => renderRow(item, g.rows, arrived))}
            </Fragment>
          );
        })}
      </Fragment>
    );
  }

  // 칸 글자를 끌면 브라우저가 옆 칸(단가 등)에 옮겨 넣음 — 이 시트에선 끌어다 놓기 자체를 막음.
  return (
    <div className={styles.cardSm} onDragStart={e => e.preventDefault()} onDrop={e => e.preventDefault()}>
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-1.5">
          <button type="button" disabled={!prevDate} onClick={() => setPicked(prevDate)}
            title="이전 주문서" aria-label="이전 주문서" className={ws.btnBar + tone.normal + " w-10 px-0"}>◀</button>
          <span className="min-w-[130px] text-center text-base font-bold text-black whitespace-nowrap">{viewDate ? formatDateLabel(viewDate) : "주문서 없음"}</span>
          <button type="button" disabled={!nextDate} onClick={() => setPicked(nextDate === latest ? null : nextDate)}
            title="다음 주문서" aria-label="다음 주문서" className={ws.btnBar + tone.normal + " w-10 px-0"}>▶</button>
          {picked && <button type="button" onClick={() => setPicked(null)} className={ws.btnBar + tone.off}>지금 주문서</button>}
        </div>
        <button type="button" disabled={busy || loading || latest === today} onClick={handleNewSheet}
          title={latest === today ? "오늘 주문서가 이미 있습니다" : "오늘 날짜 주문서를 만듭니다 — 재주문·보류 줄이 넘어옵니다"}
          className={ws.btnBar + tone.primary}>+ 새 주문서{latest === today ? "" : ` (${md(today)})`}</button>
        <div className="flex flex-wrap items-center gap-1.5 text-sm">
          {openPast.filter(x => x.todo > 0).map(x => (
            <button key={x.date} type="button" onClick={() => goToSheet(x.date)} title="누르면 그 주문서로"
              className={badge.base + badge.short + " hover:underline"}>처리 필요 {md(x.date)} · {x.todo}줄</button>
          ))}
          {misongTotal > 0 && <span className={badge.base + " bg-violet-50 text-violet-800"}>미송 대기 {misongTotal}줄</span>}
        </div>
        <div className="ml-auto flex items-center gap-2">
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="상품·도매명·옵션·거래처·메모 검색" aria-label="주문서 검색"
            className="w-60 h-9 px-2 text-[13px] text-black bg-white border border-gray-300 rounded placeholder:text-gray-500 focus:outline-none focus:ring-1 focus:ring-black" />
          <button type="button" disabled={!latest} onClick={() => setZigzagOpen(true)}
            title="지그재그 배송준비중 주문 엑셀을 올리면 상품을 찾아 지금 주문서에 넣습니다 (못 찾은 건 거래처: 미분류)"
            className={ws.btnBar + tone.normal}>
            지그재그 엑셀
          </button>
        </div>
      </div>
      {/* 알림 줄 — 높이를 미리 잡아 둬서 글이 떠도 표가 밀리지 않음 */}
      <div className="min-h-[28px] py-1 text-sm">
        {statusErr && <span role="alert" className="mr-3 font-medium text-red-700">{statusErr}</span>}
        {draftMsg && <span role="status" className={draftMsg.error ? "font-medium text-red-700" : "text-emerald-800"}>{draftMsg.text}</span>}
      </div>
      {loading ? (
        <div className={ws.sub}>불러오는 중…</div>
      ) : (
        // 표 안에서 스크롤 — 머리줄(칸 이름)이 위에 붙어 있도록
        <div className="overflow-auto max-h-[calc(100vh-190px)] border border-gray-300 rounded-lg">
          {/* 칸 폭 고정 — 버튼·글자가 바뀌어도 숫자 칸 위치가 흔들리지 않게. 상품명·메모만 남는 폭을 씀 */}
          <table className={ws.table + " min-w-[1190px]"}>
            <colgroup>
              <col className="w-[74px]" />{/* 관리 */}
              <col />{/* 상품명 — 메모와 남는 폭을 반씩 */}
              <col className="w-[124px]" />{/* 도매상품명 */}
              <col className="w-[78px]" />{/* 거래처 */}
              <col className="w-[118px]" />{/* 옵션 */}
              <col className="w-[46px]" />{/* 수량 */}
              <col className="w-[70px]" />{/* 단가 */}
              <col className="w-[76px]" />{/* 소계 */}
              <col className="w-[46px]" />{/* 결제 */}
              <col className="w-[46px]" />{/* 구분 */}
              <col className="w-[38px]" />{/* 보류 */}
              <col className="w-[50px]" />{/* 입고 */}
              <col className="w-[38px]" />{/* 남음 */}
              <col className="w-[130px]" />{/* 처리 */}
              <col />{/* 메모 */}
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
                <th className={ws.th + " text-center"} title="미송 = 먼저 결제하고 기다림">구분</th>
                <th className={ws.th + " text-center"} title="이번엔 안 보냄 — 다음 주문서로 넘어감">보류</th>
                <th className={ws.th.replace("bg-gray-50", "bg-sky-100") + " text-right border-l-2 border-l-sky-200"}>입고</th>
                <th className={ws.th.replace("bg-gray-50", "bg-sky-100") + " text-right"}>남음</th>
                <th className={ws.th.replace("bg-gray-50", "bg-sky-100") + " text-left"} title="안 들어온 수량 — 재주문·미송·주문 안 함·품절">처리</th>
                <th className={ws.th + " text-left"}>메모</th>
              </tr>
            </thead>
            <tbody>
              {renderDraftRow()}
              {!picked && waitingItems.length > 0 && (
                <>
                  <tr>
                    <td colSpan={COLS} className="px-2 pt-2 pb-1 bg-amber-50 border-t border-amber-200">
                      <span className={ws.groupTitle}>다음 주문서 대기 {waitingItems.length}줄</span>
                      <span className={ws.sub + " ml-2"}>[새 주문서]를 누르면 자동으로 들어갑니다</span>
                    </td>
                  </tr>
                  {waitingItems.map(i => (
                    <tr key={i.id} className={ws.tr + " bg-amber-50/60"}>
                      <td className={cell.td + " text-center"}>
                        <button type="button" onClick={() => handleDelete(i)} aria-label="대기 줄 지우기" title="지우기 — 재주문이면 원래 주문서의 남은 수량으로 돌아감"
                          className={ws.btnIcon.replace("w-7 h-7", "w-6 h-6") + " text-xl hover:border-red-600 hover:text-red-600"}>×</button>
                      </td>
                      <td className={cell.td + " px-2 truncate text-black"} title={nameOf(i)}>{nameOf(i)}</td>
                      <td className={cell.td + " px-2 truncate text-gray-600"}>{i.wholesale_name}</td>
                      <td className={cell.td + " px-2 truncate text-gray-600"}>{i.supplier_name}</td>
                      <td className={cell.td + " px-2 truncate text-black"}>{i.variant_label || "-"}</td>
                      <td className={cell.td + " px-2 " + ws.num}>{i.quantity}</td>
                      <td className={cell.td + " px-2 " + ws.num}>{formatComma(i.unit_price ?? 0)}</td>
                      <td colSpan={7} className={cell.td + " px-2"}>
                        {latest && (
                          <button type="button" disabled={busy} onClick={() => run(async () => {
                            const error = await takeWaiting([i.id]);
                            return error ? { error } : `${nameOf(i)} → ${md(latest)} 주문서에 넣음`;
                          })} className={cell.chip + tone.normal}>지금 주문서({md(latest)})에 넣기</button>
                        )}
                      </td>
                      <td className={cell.td + " px-2 truncate text-gray-700"}>{i.memo}</td>
                    </tr>
                  ))}
                </>
              )}
              {shownDates.map(renderSheet)}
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
        <MisongDialog item={misongFor} name={nameOf(misongFor)}
          onClose={() => setMisongFor(null)}
          onDone={text => { setMisongFor(null); setDraftMsg({ text }); refresh(); }} />
      )}
      {zigzagOpen && latest && (
        <ZigzagImportModal tenantId={tenantId} sheetDate={latest} existingOrderNos={zigzagOrderNos}
          onClose={() => setZigzagOpen(false)} onDone={handleZigzagDone} />
      )}
    </div>
  );
}
