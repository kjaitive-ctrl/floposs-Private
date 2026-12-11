"use client";

// 입고 탭 (12-08 사장 결정, 마이그 277) — 주문은 일회성, 입고는 "어제 주문서 ↔ 영수증 대조" 하나.
//   - 날짜별(최근 날짜 먼저) → 거래처별(가나다) → 같은 상품끼리. 영수증 보며 입고 칸에 들어온 수량.
//   - 남은 수량은 자동으로 어디 가지 않음 — 줄마다 직접 처리:
//       [재주문] 오늘 주문서에 새 줄로 ([재주문(보류)] = 보류로 — 다음 주문 날 주문서 맨 위에 뜸) / [미송] 입금하고 기다림 / [주문 안 함] 기록만 남기고 끝 / [품절]
//     처리 안 하면 그 날짜 묶음이 계속 남아 있음 (= 처리 필요).
//   - 출고 칸 (12-11) = 이번에 내보낼 장수 → [출고] / 여러 줄 [모두 출고] (마이그 284). 오늘 나간 건은 × 로 취소, 지난 날은 출고 탭에서.
//   - 미송 (280): 창에서 수량·단가·결제일 → 선결제 기록 + 결제일 상품매입 칸. 들어오면 입고 칸(다시 결제 안 됨),
//     거래처가 취소하면 [미송 취소] → 결제 전이면 칸에서 빠짐 / 결제 끝났으면 거래처 예치금. 그 뒤 [재주문]/[주문 안 함].
import { type RefObject, Fragment, useEffect, useMemo, useRef, useState } from "react";
import { ws, tone, badge } from "@/common/workSheet";
import { formatComma, parseDigits } from "@/lib/format";
import {
  type OrderItem, type OrderProduct, stockOf, remainingOf, orderedQtyOf, receivableOf,
  type Prepayment, updateOrderItem, reorderItems, holdItems, skipItem, shipMany, cancelShipments, receiveSample, cancelMisong,
} from "@/lib/purchaseOrder";
import { ShipCell, SaleChips } from "@/components/shipping/ShipCell";
import { type SaleOut, type ShipmentRow, saleOuts } from "@/lib/shipping";
import MisongDialog from "@/components/shipping/MisongDialog";
import SoldOutDialog, { applySoldOut } from "@/components/purchase-order/SoldOutDialog";
import { isEnter, kstDate, kstMonthDay, todayKst } from "@/lib/kst";

type SetItems = (fn: (prev: OrderItem[]) => OrderItem[]) => void;
type SetProducts = (fn: (prev: OrderProduct[]) => OrderProduct[]) => void;

function formatDateLabel(date: string) {
  return new Date(`${date}T00:00:00+09:00`).toLocaleDateString("ko-KR", {
    timeZone: "Asia/Seoul", month: "long", day: "numeric", weekday: "short",
  });
}

function itemName(item: OrderItem) {
  return item.product_name || item.wholesale_name || "(이름 없음)";
}

// 거래처별 묶음 — 거래처 가나다(미지정 맨 뒤), 거래처 안은 같은 상품끼리(상품은 처음 적은 순서, 상품 안은 적은 순서)
export function groupBySupplier(rows: OrderItem[]): [string, OrderItem[]][] {
  const bySupplier = new Map<string, OrderItem[]>();
  for (const item of rows) {
    const key = (item.supplier_name || "").trim() || "미지정";
    if (!bySupplier.has(key)) bySupplier.set(key, []);
    bySupplier.get(key)!.push(item);
  }
  const productKey = (i: OrderItem) => i.product_id ?? `name:${(i.wholesale_name || i.product_name || "").trim()}`;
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

// 입고 대조 대상 줄: 보낸 주문(보류 아님, 주문 안 함으로 0 이 된 줄 아님, 샘플요청 포함)
function isSentLine(item: OrderItem) {
  if (item.quantity <= 0) return false;
  if (item.held_at && !item.held_reason) return false; // 보류 = 아직 안 보냄
  return orderedQtyOf(item) > 0 || (item.received_quantity ?? 0) > 0;
}
// 아직 손이 가야 하는 줄 (미송·품절은 따로)
function isOpen(item: OrderItem) {
  return remainingOf(item) > 0 && !item.held_reason;
}

export default function ReceivingPanel({ items, setItems, products, setProducts, todayShipped, prepayments, reload, setMsg, search, unshippedRef }: {
  items: OrderItem[];
  setItems: SetItems;
  products: OrderProduct[];
  setProducts: SetProducts;
  todayShipped: Map<string, ShipmentRow[]>;   // 줄별 오늘 판매 출고 기록
  prepayments: Prepayment[];           // 미송 선결제 기록 (마이그 280)
  reload: () => Promise<void>;
  setMsg: (m: { text: string; error?: boolean } | null) => void;
  search: string;
  unshippedRef: RefObject<number>;     // 적어 두고 안 내보낸 줄 수 — 탭을 옮길 때 부모가 물어봄
}) {
  const today = todayKst();
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [recvDraft, setRecvDraft] = useState<Record<string, string>>({});
  const [shipDraft, setShipDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const shipping = useRef(false);   // [출고] 연타로 두 번 나가지 않게
  const [soldOutFor, setSoldOutFor] = useState<OrderItem | null>(null);
  const [misongFor, setMisongFor] = useState<OrderItem | null>(null);

  // 줄별 살아있는 선결제 (취소·예치금 전환분 뺀 수량)
  const prepayByItem = useMemo(() => {
    const m = new Map<string, { qty: number; payOn: string[] }>();
    for (const p of prepayments) {
      const live = p.quantity - p.cancelled_quantity - p.refunded_quantity;
      if (live <= 0) continue;
      const cur = m.get(p.item_id) ?? { qty: 0, payOn: [] };
      cur.qty += live;
      if (!cur.payOn.includes(p.pay_on)) cur.payOn.push(p.pay_on);
      m.set(p.item_id, cur);
    }
    return m;
  }, [prepayments]);

  const q = search.trim().toLowerCase();
  const matches = (i: OrderItem) => !q || [i.product_name, i.wholesale_name, i.variant_label, i.supplier_name]
    .some(v => (v ?? "").toLowerCase().includes(q));

  // 날짜 묶음: 남은 줄이 하나라도 있는 날짜만 (그 날짜의 보낸 줄은 다 보여줌 — 영수증 대조용, 끝난 줄은 흐리게)
  const dateGroups = useMemo(() => {
    const byDate = new Map<string, OrderItem[]>();
    for (const item of items) {
      if (!isSentLine(item)) continue;
      const d = kstDate(item.created_at);
      if (!byDate.has(d)) byDate.set(d, []);
      byDate.get(d)!.push(item);
    }
    return Array.from(byDate.entries())
      .filter(([, rows]) => rows.some(isOpen))
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([date, rows]) => ({ date, rows, open: rows.filter(isOpen).length, sups: groupBySupplier(rows.filter(matches)) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, q]);

  const misongRows = useMemo(
    () => groupBySupplier(items.filter(i => i.held_reason === "misong" && remainingOf(i) > 0 && matches(i))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, q]
  );
  const misongCount = misongRows.reduce((a, [, r]) => a + r.length, 0);

  // 오늘 주문은 입고할 일이 드물어 접어 둠. 지난 날짜는 펼침.
  const isOpenDate = (date: string) => open[date] ?? date < today;

  function patchLocal(id: string, patch: Partial<OrderItem>) {
    setItems(prev => prev.map(i => i.id === id ? { ...i, ...patch } : i));
  }

  async function run(task: () => Promise<string | null>, ok: string, refresh = true) {
    setBusy(true);
    setMsg(null);
    const error = await task();
    if (!error && refresh) await reload();
    setBusy(false);
    setMsg(error ? { text: error, error: true } : { text: ok });
    return !error;
  }

  // ── 입고 ──
  async function saveReceived(item: OrderItem, value: number | null) {
    const max = receivableOf(item);
    if (value !== null && value > max) {
      setMsg({ text: `${itemName(item)}: 입고는 최대 ${max}장 (주문 ${item.quantity}${item.reordered_quantity ? ` − 재주문 ${item.reordered_quantity}` : ""}${item.skipped_quantity ? ` − 주문 안 함 ${item.skipped_quantity}` : ""})`, error: true });
      return false;
    }
    const minNeeded = (item.shipped_quantity ?? 0) + (item.removed_quantity ?? 0) - (item.returned_quantity ?? 0);
    if ((value ?? 0) < minNeeded) {
      setMsg({ text: `${itemName(item)}: 이미 출고·반품된 ${minNeeded}장보다 적게 줄일 수 없습니다 — 출고부터 취소하세요`, error: true });
      return false;
    }
    if (value === (item.received_quantity ?? null)) return true;
    const prev = item.received_quantity ?? null;
    patchLocal(item.id, { received_quantity: value });
    const error = await updateOrderItem(item.id, { received_quantity: value });
    if (error) { patchLocal(item.id, { received_quantity: prev }); setMsg({ text: `입고 저장 실패: ${error}`, error: true }); return false; }
    if (item.is_sample_request && !item.sample_product_id && (value ?? 0) > 0) {
      const r = await receiveSample(item.id);
      if ("error" in r) setMsg({ text: `샘플 탭 등록 실패: ${r.error}`, error: true });
      else patchLocal(item.id, { sample_product_id: r.productId, product_id: item.product_id ?? r.productId });
    }
    return true;
  }

  async function commitReceived(item: OrderItem) {
    const raw = recvDraft[item.id];
    if (raw === undefined) return;
    setRecvDraft(prev => { const n = { ...prev }; delete n[item.id]; return n; });
    const d = parseDigits(raw);
    const value = d === "" ? null : Number(d);
    if (await saveReceived(item, value)) {
      const rest = Math.max(0, receivableOf(item) - (value ?? 0));
      setMsg({ text: `입고 ${value ?? 0}장: ${itemName(item)}${rest > 0 ? ` — 남은 ${rest}장은 재주문·미송·주문 안 함 중 골라 주세요` : ""}` });
    }
  }

  async function receiveAll(rows: OrderItem[], label: string) {
    const targets = rows.filter(i => isOpen(i) || (i.held_reason === "misong" && remainingOf(i) > 0));
    if (targets.length === 0) return;
    if (!confirm(`${label} 남은 ${targets.length}줄을 전부 입고할까요?`)) return;
    setBusy(true);
    let failed = 0;
    for (const item of targets) if (!(await saveReceived(item, receivableOf(item)))) failed += 1;
    setBusy(false);
    setMsg(failed ? { text: `${targets.length - failed}줄 입고, ${failed}줄 실패`, error: true } : { text: `${label} ${targets.length}줄 전부 입고` });
  }

  // ── 남은 수량 처리 ──
  // hold = 오늘 안 보내고 보류로 (금요일에 미리 → 일요일 주문서 "보류" 묶음에서 [오늘로])
  function reorder(rows: OrderItem[], label: string, hold = false) {
    // 미송 줄은 선결제가 걸려 있어 [미송 취소] 먼저 (마이그 282 가 막음) — 묶음 재주문에서 뺌
    const targets = rows.filter(i => remainingOf(i) > 0 && !i.held_reason);
    if (targets.length === 0) return;
    const qty = targets.reduce((a, i) => a + remainingOf(i), 0);
    if (targets.length > 1 && !confirm(`${label} 남은 ${targets.length}줄 ${qty}장을 ${hold ? "보류로 재주문할까요? 다음 주문 날 주문서 맨 위에 뜹니다" : "오늘 주문으로 재주문할까요?"}`)) return;
    run(async () => {
      const r = await reorderItems(targets.map(i => i.id));
      if (r.error || !hold || r.newIds.length === 0) return r.error;
      const holdError = await holdItems(r.newIds);
      if (!holdError) return null;
      await reload();
      return `재주문은 됐는데 보류를 못 걸었습니다 — 오늘 주문서에서 [보류]를 눌러 주세요 (${holdError})`;
    }, hold
      ? `재주문(보류): ${label} ${qty}장 → 다음 주문 날 주문서 맨 위 "보류"에 뜸 ([오늘로] 누르면 그날 주문)`
      : `재주문: ${label} ${qty}장 → 오늘 주문서 (이미지 복사로 보내세요)`);
  }

  // [미송] → 창(수량·단가·결제일) → 선결제 기록 + 결제일 상품매입 칸. [미송 취소] → 결제 전이면 칸에서 빠짐, 결제 끝났으면 예치금.
  function toggleMisong(item: OrderItem) {
    if (item.held_reason !== "misong") { setMisongFor(item); return; }
    const pp = prepayByItem.get(item.id);
    const detail = pp ? `

선결제 ${pp.qty}장 (결제일 ${pp.payOn.map(d => d.slice(5).replace("-", "/")).join(", ")})
- 결제 전(마감 안 한 날)이면 상품매입 칸에서 빠집니다
- 이미 결제한 날이면 안 들어온 만큼 거래처 예치금으로 남습니다` : "";
    if (!confirm(`${itemName(item)} 미송을 취소할까요? 처리 필요로 돌아갑니다.${detail}`)) return;
    let text = "";
    run(async () => {
      const res = await cancelMisong(item.id);
      if (res.error) return res.error;
      text = `미송 취소: ${itemName(item)}` + (res.cancelled ? ` · 선결제 ${res.cancelled}장 취소` : "") + (res.deposit ? ` · 예치금 +${formatComma(res.deposit)}원` : "");
      return null;
    }, "").then(ok => { if (ok) setMsg({ text }); });
  }

  function skip(item: OrderItem) {
    const rest = remainingOf(item);
    if (rest <= 0) return;
    let qty = rest;
    if (rest > 1) {
      const input = prompt(`${itemName(item)} — 몇 장을 주문 안 할까요? (남은 ${rest}장)`, String(rest));
      if (input === null) return;
      qty = Number(parseDigits(input) || "0");
      if (qty <= 0 || qty > rest) { setMsg({ text: `1~${rest}장 사이로 적어 주세요`, error: true }); return; }
    }
    run(async () => {
      const error = await skipItem(item.id, qty);
      if (!error) patchLocal(item.id, { skipped_quantity: (item.skipped_quantity ?? 0) + qty });
      return error;
    }, `주문 안 함: ${itemName(item)} ${qty}장`, false);
  }

  // ── 출고 ── 적은 장수를 [출고] 눌러야 나감
  const drafted = items.filter(i => Number(shipDraft[i.id] || "0") > 0);
  const draftQty = drafted.reduce((a, i) => a + Number(shipDraft[i.id]), 0);
  useEffect(() => {
    unshippedRef.current = drafted.length;
    return () => { unshippedRef.current = 0; };
  }, [unshippedRef, drafted.length]);

  async function handleShip(list: OrderItem[]) {
    if (shipping.current || list.length === 0) return;
    const name = (i: OrderItem) => `${itemName(i)} ${i.variant_label ?? ""}`.trim();
    const over = list.find(i => Number(shipDraft[i.id]) > stockOf(i));
    if (over) { setMsg({ text: `${name(over)}: 보유 ${stockOf(over)}장보다 많습니다 — 아무것도 출고하지 않았습니다`, error: true }); return; }
    // 접힌 날짜·검색에 가려진 줄
    const shown = new Set([
      ...dateGroups.filter(g => isOpenDate(g.date)).flatMap(g => g.sups), ...misongRows,
    ].flatMap(([, rows]) => rows.map(i => i.id)));
    const hidden = list.filter(i => !shown.has(i.id));
    if (hidden.length > 0 && !confirm(`지금 안 보이는 줄도 같이 나갑니다:\n${hidden.map(i => `${name(i)} ${shipDraft[i.id]}장`).join("\n")}\n\n출고할까요?`)) return;
    const sent = list.map(i => ({ itemIds: [i.id], quantity: Number(shipDraft[i.id]), label: name(i) }));
    const qty = sent.reduce((a, r) => a + r.quantity, 0);
    shipping.current = true;
    const ok = await run(() => shipMany(sent, todayKst()), `출고: ${sent.length === 1 ? sent[0].label : `${sent.length}줄`} ${qty}장`);
    shipping.current = false;
    if (ok) setShipDraft(prev => { const n = { ...prev }; for (const i of list) delete n[i.id]; return n; });
  }

  function handleCancelSale(item: OrderItem, s: SaleOut) {
    if (!confirm(`${itemName(item)} ${item.variant_label ?? ""} 오늘 판매 ${s.quantity}장 출고를 취소할까요? 보유로 돌아갑니다.`)) return;
    run(() => cancelShipments(s.ids), `출고 취소: ${itemName(item)} ${s.quantity}장`);
  }

  function renderRow(item: OrderItem, showDate: boolean) {
    const rest = remainingOf(item);
    const received = item.received_quantity ?? 0;
    const done = rest === 0;
    const isMisong = item.held_reason === "misong";
    const isSoldOut = item.held_reason === "sold_out";
    const prepay = prepayByItem.get(item.id);
    const sales = saleOuts(todayShipped.get(item.id) ?? []);
    const stock = stockOf(item);
    const recvValue = recvDraft[item.id] ?? (item.received_quantity == null ? "" : String(item.received_quantity));
    const notes = [
      item.reordered_quantity ? `재주문 ${item.reordered_quantity}` : "",
      item.skipped_quantity ? `주문 안 함 ${item.skipped_quantity}` : "",
      isSoldOut ? "품절" : "",
      prepay ? `선결제 ${prepay.qty}장 · ${prepay.payOn.map(d => d.slice(5).replace("-", "/")).join(", ")} 결제` : "",
    ].filter(Boolean).join(" · ");
    return (
      <tr key={item.id} className={ws.tr + (done ? " text-gray-500" : "")}>
        <td className={ws.td + " px-2"}>
          <div className={"truncate " + (done ? "text-gray-500" : "text-black")} title={item.wholesale_name ? `도매: ${item.wholesale_name}` : undefined}>{itemName(item)}</div>
          {(showDate || item.is_sample_request || item.reorder_of) && (
            <div className="flex gap-1.5">
              {showDate && <span className={ws.sub}>{kstMonthDay(item.created_at)} 주문</span>}
              {item.reorder_of && <span className={ws.sub}>재주문</span>}
              {item.is_sample_request && <span className={badge.base + badge.warn}>샘플요청</span>}
            </div>
          )}
        </td>
        <td className={ws.td + " px-2 truncate"}>{item.variant_label || <span className={ws.empty}>-</span>}</td>
        <td className={ws.td + " px-2 text-center"}>
          {item.payment_method === "cash" ? <span className={badge.base + " bg-blue-50 text-blue-800"}>대납</span> : <span className={ws.sub}>이체</span>}
        </td>
        <td className={ws.td + " px-2 " + ws.num}>{orderedQtyOf(item)}</td>
        <td className={ws.td + " border-l border-gray-200"}>
          <div className="flex items-center gap-1">
            <input value={recvValue} placeholder="-" inputMode="numeric" aria-label={`${itemName(item)} 입고수량`}
              title="이 줄(이 날 주문)에 들어온 수량 — 영수증 보고 적으세요"
              onFocus={e => e.target.select()}
              onChange={e => setRecvDraft(prev => ({ ...prev, [item.id]: parseDigits(e.target.value) }))}
              onKeyDown={e => { if (isEnter(e)) e.currentTarget.blur(); }}
              onBlur={() => commitReceived(item)}
              disabled={busy}
              className={ws.inputNum.replace("w-full", "w-12 shrink-0").replace("text-black",
                item.received_quantity == null ? "text-black" : done ? "text-emerald-700" : "text-orange-700")} />
            {!done && !isSoldOut && (
              <button type="button" disabled={busy} onClick={() => saveReceived(item, receivableOf(item)).then(ok => ok && setMsg({ text: `입고 ${receivableOf(item)}장: ${itemName(item)}` }))}
                title="남은 수량까지 전부 입고" className={ws.btn + tone.normal}>전부</button>
            )}
            {done && received > 0 && <span className={badge.base + badge.done}>완료</span>}
          </div>
        </td>
        <td className={ws.td + " px-2 " + ws.num + (rest > 0 ? " text-orange-700" : " text-gray-400")}>{rest > 0 ? rest : "-"}</td>
        <td className={ws.td}>
          {rest > 0 && !isSoldOut ? (
            <div className="flex flex-wrap gap-1">
              {isMisong ? (
                // 미송 중엔 선결제가 걸려 있어 재주문·주문 안 함·품절 대신 [미송 취소] 먼저 (마이그 282)
                <button type="button" disabled={busy} onClick={() => toggleMisong(item)}
                  title="거래처가 미송을 취소함 — 결제 전이면 칸에서 빠지고, 결제 끝났으면 예치금으로. 그 뒤 재주문·주문 안 함·품절"
                  className={ws.btn + tone.sponsor}>미송 취소</button>
              ) : (
                <>
                  <button type="button" disabled={busy} onClick={() => reorder([item], itemName(item))}
                    title="남은 수량을 오늘 주문서에 새 줄로 (오늘 밤 이미지 복사에 포함)" className={ws.btn + tone.normal}>재주문</button>
                  <button type="button" disabled={busy} onClick={() => reorder([item], itemName(item), true)}
                    title="오늘은 안 보내고 보류로 — 다음 주문 날 주문서 맨 위 보류 묶음에 뜸" className={ws.btn + tone.off}>재주문(보류)</button>
                  <button type="button" disabled={busy} onClick={() => toggleMisong(item)}
                    title="먼저 결제하고 기다림 — 결제일 상품매입 칸에 더해짐" className={ws.btn + tone.off}>미송</button>
                  <button type="button" disabled={busy} onClick={() => skip(item)}
                    title="고객 취소 등으로 더 기다리지 않음 — 기록만 남음" className={ws.btn + tone.off}>주문 안 함</button>
                  <button type="button" disabled={busy} onClick={() => setSoldOutFor(item)}
                    title="거래처 품절 — 이 줄 끝내고 상품·컬러 품절 처리" className={ws.btn + tone.off}>품절</button>
                </>
              )}
            </div>
          ) : (
            <span className={ws.sub}>{notes || ""}</span>
          )}
          {rest > 0 && !isSoldOut && notes && <div className={ws.sub + " pt-0.5"}>{notes}</div>}
        </td>
        <td className={ws.td + " border-l border-gray-200"}>
          {item.is_sample_request ? (
            <span className={ws.sub} title="샘플은 빌린 물건이라 출고·재고가 아닙니다">샘플</span>
          ) : (
            <div className="flex flex-wrap items-center gap-1">
              <ShipCell label={`${itemName(item)} ${item.variant_label ?? ""}`.trim()} value={shipDraft[item.id] ?? ""} stock={stock} busy={busy} disabled={busy}
                onChange={v => setShipDraft(prev => ({ ...prev, [item.id]: v }))} onShip={() => handleShip([item])} />
              <span className={ws.sub + " tabular-nums whitespace-nowrap"}>
                {stock > 0 ? `보유 ${stock}` : sales.length === 0 && (item.shipped_quantity ?? 0) > 0 ? `누적 ${item.shipped_quantity}` : ""}
              </span>
              <SaleChips sales={sales} busy={busy} onCancel={s => handleCancelSale(item, s)} />
            </div>
          )}
        </td>
        <td className={ws.td + " px-2"}>
          <div className={ws.sub + " truncate"} title={item.memo ?? undefined}>{item.memo ?? ""}</div>
        </td>
      </tr>
    );
  }

  function supplierHeader(key: string, supplier: string, rows: OrderItem[], label: string) {
    const openRows = rows.filter(i => remainingOf(i) > 0 && i.held_reason !== "sold_out");
    const restQty = openRows.reduce((a, i) => a + remainingOf(i), 0);
    return (
      <tr key={key}>
        <td colSpan={9} className="px-2 pt-2 pb-1 bg-white border-t border-gray-200">
          <div className="flex items-center gap-2">
            <span className={ws.groupTitle}>{supplier}</span>
            <span className={ws.sub + " tabular-nums"}>{rows.length}줄{restQty > 0 ? ` · 남은 ${restQty}장` : " · 끝"}</span>
            {openRows.length > 0 && (
              <>
                <button type="button" disabled={busy} onClick={() => receiveAll(rows, `${label} ${supplier}`)}
                  title="영수증에 다 있을 때 — 남은 줄 전부 입고" className={ws.btn + tone.normal}>전부 입고</button>
                {openRows.some(i => !i.held_reason) && (
                  <>
                    <button type="button" disabled={busy} onClick={() => reorder(rows, `${label} ${supplier}`)}
                      title="안 들어온 것 그대로 다시 주문 — 오늘 주문서에 새 줄로 (미송 줄은 빼고)" className={ws.btn + tone.off}>남은 것 전부 재주문</button>
                    <button type="button" disabled={busy} onClick={() => reorder(rows, `${label} ${supplier}`, true)}
                      title="오늘은 안 보내고 보류로 — 다음 주문 날 주문서 맨 위 보류 묶음에 뜸 (미송 줄은 빼고)" className={ws.btn + tone.off}>전부 재주문(보류)</button>
                  </>
                )}
              </>
            )}
          </div>
        </td>
      </tr>
    );
  }

  const header = (
    <thead>
      <tr>
        <th className={ws.th + " text-left"}>상품명</th>
        <th className={ws.th + " text-left"}>옵션</th>
        <th className={ws.th + " text-center"}>결제</th>
        <th className={ws.th + " text-right"}>주문</th>
        <th className={ws.th + " text-left border-l border-l-gray-200"}>입고</th>
        <th className={ws.th + " text-right"}>남음</th>
        <th className={ws.th + " text-left"}>남은 수량 처리</th>
        <th className={ws.th + " text-left border-l border-l-gray-200"}>출고</th>
        <th className={ws.th + " text-left"}>메모</th>
      </tr>
    </thead>
  );
  const cols = (
    <colgroup>
      <col /><col className="w-[130px]" /><col className="w-[52px]" /><col className="w-[48px]" />
      <col className="w-[120px]" /><col className="w-[48px]" /><col className="w-[345px]" /><col className="w-[180px]" /><col className="w-[130px]" />
    </colgroup>
  );

  return (
    <div className="space-y-5">
      <section className="space-y-2">
        <div className="flex items-center gap-3 text-sm text-gray-700">
          <span className="flex-1">영수증 보고 <b>입고</b> 칸에 들어온 수량 → 남은 수량은 <b>재주문 · 미송 · 주문 안 함 · 품절</b> 중 골라 주세요. 고르기 전까지 이 목록에 남습니다.</span>
          <button type="button" disabled={busy || drafted.length === 0} onClick={() => handleShip(drafted)}
            title="출고 칸에 장수를 적은 줄 전부 출고 — 한 줄이라도 보유보다 많으면 전부 멈춤"
            className={ws.btnBar + tone.primary + " min-w-[170px] tabular-nums"}>
            {drafted.length > 0 ? `모두 출고 ${drafted.length}줄 ${draftQty}장` : "모두 출고"}
          </button>
        </div>
        <div className="overflow-auto max-h-[calc(100vh-230px)] border border-gray-300 rounded-lg">
          <table className={ws.table + " min-w-[1170px]"}>
            {cols}
            {header}
            <tbody>
              {dateGroups.length === 0 && (
                <tr><td colSpan={9} className="px-3 py-6 text-center text-gray-500">입고할 주문이 없습니다 — 남은 수량까지 전부 처리됨</td></tr>
              )}
              {dateGroups.map(g => {
                const opened = isOpenDate(g.date);
                const label = g.date === today ? "오늘" : formatDateLabel(g.date);
                const old = g.date < today && g.date < (dateGroups.find(x => x.date < today)?.date ?? "");
                return (
                  <Fragment key={g.date}>
                    <tr>
                      <td colSpan={9} className={"px-2 py-1.5 border-t " + (old ? "bg-orange-50 border-orange-200" : "bg-sky-50 border-sky-200")}>
                        <div className="flex items-center gap-2">
                          <button type="button" onClick={() => setOpen(prev => ({ ...prev, [g.date]: !opened }))} aria-expanded={opened}
                            className={ws.btn + tone.off + " min-w-[190px] justify-start"}>
                            {opened ? "▼" : "▶"}&nbsp; {label} 주문 <b className="ml-1 tabular-nums">{g.rows.length}</b>줄
                          </button>
                          <span className={ws.sub}>남은 줄 {g.open}</span>
                          {old && <span className={badge.base + badge.short}>처리 필요</span>}
                        </div>
                      </td>
                    </tr>
                    {opened && g.sups.map(([supplier, rows]) => (
                      <Fragment key={`${g.date}-${supplier}`}>
                        {supplierHeader(`${g.date}-${supplier}-h`, supplier, rows, label)}
                        {rows.map(item => renderRow(item, false))}
                      </Fragment>
                    ))}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-bold text-black">
          미송 {misongCount}줄 <span className="font-normal text-gray-500">— 입금하고 기다리는 중. 들어오면 입고 칸, 거래처가 취소하면 재주문·주문 안 함</span>
        </h2>
        {misongCount > 0 && (
          <div className="overflow-auto border border-gray-300 rounded-lg">
            <table className={ws.table + " min-w-[1170px]"}>
              {cols}
              {header}
              <tbody>
                {misongRows.map(([supplier, rows]) => (
                  <Fragment key={`m-${supplier}`}>
                    {supplierHeader(`m-${supplier}-h`, supplier, rows, "미송")}
                    {rows.map(item => renderRow(item, true))}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {misongFor && (
        <MisongDialog item={misongFor} name={itemName(misongFor)} onClose={() => setMisongFor(null)}
          onDone={text => { setMisongFor(null); run(async () => null, "").then(() => setMsg({ text })); }} />
      )}

      {soldOutFor && (
        <SoldOutDialog item={soldOutFor} items={items} products={products}
          onClose={() => setSoldOutFor(null)}
          onDone={res => { const item = soldOutFor; setSoldOutFor(null); setMsg({ text: applySoldOut(res, item, setItems, setProducts) }); }} />
      )}
    </div>
  );
}
