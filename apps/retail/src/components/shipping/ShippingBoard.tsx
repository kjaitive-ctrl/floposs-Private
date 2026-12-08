"use client";

// 입고·출고 화면 (마이그 249/277).
//   입고 (12-08): 날짜별 주문 ↔ 영수증 대조, 남은 수량 재주문·미송·주문 안 함·품절 — ReceivingPanel.
//   출고는 주문일과 상관없이 상품 기준. 오늘 판매 칸 = 오늘 나간 장수 (po_ship_today, 고치면 오늘 것만 바뀜).
//   출고: 보유가 있는 상품·옵션 → 장수 적고 [출고] (판매 / 협찬 + 받는 사람). 여러 날 주문분은 오래된 것부터 나감.
//   반품·교환: 출고된 상품을 검색 → [반품 접수]/[교환 접수] → 수거중 → [수거완료] (보유 +).
//   출고 이력: 월별 출고 기록, 협찬 받는 사람별 합계, 출고 취소.
//   거래처반품·조정 (마이그 273): 출고 탭에서 [거래처반품]/[조정] 으로 빼고, 여기서
//     거래처반품 처리 대기 → [처리완료](영수증 보고 금액 확정 = 그 거래처 예치금 +) / [반려](보유로 돌아옴).
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { styles } from "@/common/styles";
import { ws } from "@/common/workSheet";
import { formatComma, parseDigits } from "@/lib/format";
import { type OrderItem, type OrderProduct, type Prepayment, loadPrepayments, loadOrderItems, loadOrderProducts, remainingOf, shipItems, shipToday, cancelShipment, moveStock, updateStockMove } from "@/lib/purchaseOrder";
import ReceivingPanel from "@/components/shipping/ReceivingPanel";
import {
  type ClaimRow, type ShipmentRow, type StockGroup, type StockMoveRow,
  createClaim, groupStock, itemsByCounterparty, loadClaims, loadDepositBalances, loadShipments, loadStockMoves,
  matchesSearch, updateClaim,
} from "@/lib/shipping";
import { isEnter, kstDate, kstMonthDay, todayKst } from "@/lib/kst";

type Tab = "receive" | "ship" | "claim" | "supplier" | "history";
type OutKind = "sale" | "sponsor" | "supplier_return" | "adjust";
const KIND_LABEL: Record<OutKind, string> = { sale: "판매", sponsor: "협찬", supplier_return: "거래처반품", adjust: "조정" };
const KIND_ON: Record<OutKind, string> = {
  sale: "bg-black text-white", sponsor: "bg-violet-600 text-white", supplier_return: "bg-red-600 text-white", adjust: "bg-gray-600 text-white",
};

interface ShipDraft { qty?: number; kind?: OutKind; recipient?: string; reason?: string; cpKey?: string; memo?: string }
interface ClaimDraft { qty?: number; memo?: string }

const TH = ws.th;
const CELL_INPUT = ws.input;

function thisMonth() {
  return todayKst().slice(0, 7);
}
function itemName(item: OrderItem | undefined) {
  return item ? (item.product_name || item.wholesale_name || "(이름 없음)") : "(지워진 줄)";
}

export default function ShippingBoard({ tenantId }: { tenantId: string }) {
  const [tab, setTab] = useState<Tab>("receive");
  const [products, setProducts] = useState<OrderProduct[]>([]);
  // 오늘 판매 출고 (줄별 합계) — 오늘 판매 칸 표시용
  const [todayShipments, setTodayShipments] = useState<ShipmentRow[]>([]);
  const [prepayments, setPrepayments] = useState<Prepayment[]>([]);
  const [todayDrafts, setTodayDrafts] = useState<Record<string, string>>({});
  const [items, setItems] = useState<OrderItem[]>([]);
  const [claims, setClaims] = useState<ClaimRow[]>([]);
  const [shipments, setShipments] = useState<ShipmentRow[]>([]);
  const [moves, setMoves] = useState<StockMoveRow[]>([]);
  const [deposits, setDeposits] = useState<{ counterparty_id: string; name: string; balance: number }[]>([]);
  const [amountDrafts, setAmountDrafts] = useState<Record<string, number | undefined>>({});
  const [month, setMonth] = useState(thisMonth);
  const [kindFilter, setKindFilter] = useState<"all" | "sale" | "sponsor">("all");
  const [search, setSearch] = useState("");
  const [showEmpty, setShowEmpty] = useState(false);
  const [shipDrafts, setShipDrafts] = useState<Record<string, ShipDraft>>({});
  const [claimDrafts, setClaimDrafts] = useState<Record<string, ClaimDraft>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);
  // 최근 30일 수거완료 기준 — 화면을 연 시각 기준으로 고정
  const [monthAgo] = useState(() => new Date(Date.now() - 30 * 86400000).toISOString());

  const reload = useCallback(async () => {
    const from = new Date(`${month}-01T00:00:00+09:00`).toISOString();
    const dayStart = new Date(`${todayKst()}T00:00:00+09:00`).toISOString();
    const [its, cl, sh, mv, dp, td, pp] = await Promise.all([
      loadOrderItems(tenantId), loadClaims(tenantId), loadShipments(tenantId, from), loadStockMoves(tenantId), loadDepositBalances(tenantId),
      loadShipments(tenantId, dayStart), loadPrepayments(tenantId),
    ]);
    setPrepayments(pp.list);
    setTodayShipments(td.list);
    setItems(its);
    setClaims(cl.list);
    setShipments(sh.list);
    setMoves(mv.list);
    setDeposits(dp.list);
    const err = cl.error ?? sh.error ?? mv.error ?? dp.error ?? pp.error;
    if (err) setMsg({ text: `불러오기 실패: ${err}`, error: true });
    setLoading(false);
  }, [tenantId, month]);

  useEffect(() => {
    let alive = true;
    (async () => { if (alive) await reload(); })();
    return () => { alive = false; };
  }, [reload]);

  // 상품 목록 — 입고 탭 품절 창(컬러·상품 품절)에서만 씀
  useEffect(() => {
    let alive = true;
    loadOrderProducts(tenantId).then(p => { if (alive) setProducts(p); });
    return () => { alive = false; };
  }, [tenantId]);

  const itemById = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);
  // 줄별 오늘 판매 출고 장수 (취소 제외)
  const todayShipped = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of todayShipments) {
      if (s.cancelled_at || s.kind !== "sale") continue;
      map.set(s.item_id, (map.get(s.item_id) ?? 0) + s.quantity);
    }
    return map;
  }, [todayShipments]);
  const todayOf = (g: StockGroup) => g.items.reduce((a, i) => a + (todayShipped.get(i.id) ?? 0), 0);
  const pendingCount = useMemo(() => {
    const t = todayKst();
    return items.filter(i => kstDate(i.created_at) < t && !i.held_at && remainingOf(i) > 0).length;
  }, [items]);
  const claimedByItem = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of claims) map.set(c.item_id, (map.get(c.item_id) ?? 0) + c.quantity);
    return map;
  }, [claims]);
  const groups = useMemo(() => groupStock(items, claimedByItem), [items, claimedByItem]);

  const shipRows = groups.filter(g => (showEmpty || g.stock > 0 || g.items.some(i => todayShipped.has(i.id))) && matchesSearch(g, search));
  const stockTotal = groups.reduce((sum, g) => sum + g.stock, 0);
  const claimRows = useMemo(() => {
    const rows = groups.filter(g => g.claimable > 0 && matchesSearch(g, search));
    const lastShip = (g: StockGroup) => g.items.reduce((m, i) => (i.shipped_at && i.shipped_at > m ? i.shipped_at : m), "");
    rows.sort((a, b) => lastShip(b).localeCompare(lastShip(a)));
    return search.trim() ? rows : rows.slice(0, 30);
  }, [groups, search]);
  const collecting = claims.filter(c => c.status === "collecting");
  const collectedRecent = claims.filter(c => c.status === "collected" && (c.collected_at ?? "") >= monthAgo);
  // 거래처반품·조정 (마이그 273)
  const returnsWaiting = moves.filter(m => m.kind === "supplier_return" && m.status === "sent");
  const returnsClosedRecent = moves.filter(m => m.kind === "supplier_return" && (m.status === "done" || m.status === "rejected")
    && ((m.done_at ?? m.closed_at ?? "") >= monthAgo));
  const adjustsActive = moves.filter(m => m.kind === "adjust" && m.status === "active").slice(0, 50);
  const depositTotal = deposits.reduce((a, d) => a + d.balance, 0);

  const monthShipments = shipments.filter(s => kstDate(s.shipped_at).slice(0, 7) === month);
  const historyRows = monthShipments.filter(s => kindFilter === "all" || s.kind === kindFilter);
  const live = monthShipments.filter(s => !s.cancelled_at);
  const saleQty = live.filter(s => s.kind === "sale").reduce((a, s) => a + s.quantity, 0);
  const sponsorQty = live.filter(s => s.kind === "sponsor").reduce((a, s) => a + s.quantity, 0);
  const sponsorTotals = new Map<string, number>();
  for (const s of live) if (s.kind === "sponsor") sponsorTotals.set(s.recipient ?? "-", (sponsorTotals.get(s.recipient ?? "-") ?? 0) + s.quantity);
  const sponsorByRecipient = Array.from(sponsorTotals.entries()).sort((a, b) => b[1] - a[1]);

  async function run(task: () => Promise<string | null>, ok: string) {
    setBusy(true);
    setMsg(null);
    const error = await task();
    if (error) { setBusy(false); setMsg({ text: error, error: true }); return false; }
    await reload();
    setBusy(false);
    setMsg({ text: ok });
    return true;
  }

  async function handleShip(g: StockGroup) {
    const d = shipDrafts[g.key] ?? {};
    const kind = d.kind ?? "sponsor";
    // 거래처반품은 그 거래처에서 산 줄에서만 — 거래처가 여럿이면 고른 거래처 줄만
    const cps = itemsByCounterparty(g).filter(c => c.stock > 0);
    const cp = kind === "supplier_return" ? (cps.length === 1 ? cps[0] : cps.find(c => (c.counterpartyId ?? "-") === d.cpKey)) : null;
    if (kind === "supplier_return" && !cp) { setMsg({ text: "반품할 거래처를 골라 주세요", error: true }); return; }
    const max = cp ? cp.stock : g.stock;
    const qty = d.qty ?? max;
    if (qty <= 0 || qty > max) { setMsg({ text: `수량은 1~${max}장`, error: true }); return; }
    if (kind === "sponsor" && !d.recipient?.trim()) { setMsg({ text: "협찬은 받는 사람(유튜버명)을 적어 주세요", error: true }); return; }
    if (kind === "adjust" && !d.reason?.trim()) { setMsg({ text: "조정 사유를 적어 주세요 (분실·불량폐기·실사 등)", error: true }); return; }
    const label = `${g.name} ${g.option} ${qty}장`;
    const done = kind === "supplier_return"
      ? await run(() => moveStock(cp!.items.map(i => i.id), qty, "supplier_return", undefined, d.memo),
          `거래처반품 보냄(${cp!.name}): ${label} — 거래처가 처리해 주면 [거래처반품·조정] 탭에서 [처리완료]`)
      : kind === "adjust"
        ? await run(() => moveStock(g.items.map(i => i.id), qty, "adjust", d.reason, d.memo), `재고 조정(${d.reason}): ${label} 뺌`)
        : await run(() => shipItems(g.items.map(i => i.id), qty, kind, d.recipient, d.memo),
            `${kind === "sponsor" ? `협찬 출고(${d.recipient})` : "출고"}: ${label}`);
    if (done) setShipDrafts(prev => { const next = { ...prev }; delete next[g.key]; return next; });
  }

  // 오늘 판매 칸 — 적은 숫자로 오늘 판매 출고 합계를 맞춤 (여러 날 주문분은 오래된 줄부터)
  async function handleShipToday(g: StockGroup) {
    const raw = todayDrafts[g.key];
    if (raw === undefined) return;
    setTodayDrafts(prev => { const n = { ...prev }; delete n[g.key]; return n; });
    const cur = todayOf(g);
    const value = Number(parseDigits(raw) || "0");
    if (value === cur) return;
    if (value > cur + g.stock) { setMsg({ text: `오늘 판매는 최대 ${cur + g.stock}장 (보유 ${g.stock})`, error: true }); return; }
    await run(() => shipToday(g.items.map(i => i.id), value), `오늘 판매 ${value}장: ${g.name} ${g.option}`);
  }

  function moveAction(m: StockMoveRow, action: "done" | "undone" | "rejected" | "cancel") {
    const item = itemById.get(m.item_id);
    const name = `${itemName(item)} ${item?.variant_label ?? ""} ${m.quantity}장`;
    if (action === "done") {
      const amount = amountDrafts[m.id] ?? m.expected_amount ?? 0;
      if (amount <= 0) { setMsg({ text: "거래처가 처리해 준 금액을 적어 주세요", error: true }); return; }
      run(() => updateStockMove(m.id, "done", amount),
        `처리완료: ${name} — ${item?.supplier_name ?? "거래처"} 예치금 +${formatComma(amount)}원`);
      return;
    }
    const ask = action === "undone" ? `${name} 처리완료를 되돌릴까요? 예치금에서 빠지고 처리 대기로 돌아갑니다.`
      : action === "rejected" ? `${name} 거래처가 반품을 거절했나요? 물건이 보유로 돌아옵니다.`
      : `${name} 기록을 취소할까요? 보유로 돌아옵니다.`;
    if (!confirm(ask)) return;
    const ok = action === "undone" ? `처리완료 되돌림: ${name}` : action === "rejected" ? `반려 — 보유로 돌아옴: ${name}` : `취소 — 보유로 돌아옴: ${name}`;
    run(() => updateStockMove(m.id, action), ok);
  }

  async function handleClaim(g: StockGroup, type: "return" | "exchange") {
    const d = claimDrafts[g.key] ?? {};
    const qty = d.qty ?? 1;
    if (qty <= 0 || qty > g.claimable) { setMsg({ text: `수량은 1~${g.claimable}장`, error: true }); return; }
    const done = await run(
      () => createClaim(g.items.map(i => i.id), type, qty, d.memo),
      `${type === "return" ? "반품" : "교환"} 접수: ${g.name} ${g.option} ${qty}장 — 수거되면 [수거완료]`);
    if (done) setClaimDrafts(prev => { const next = { ...prev }; delete next[g.key]; return next; });
  }

  function claimAction(c: ClaimRow, action: "collect" | "uncollect" | "cancel") {
    const name = `${itemName(itemById.get(c.item_id))} ${itemById.get(c.item_id)?.variant_label ?? ""}`;
    if (action === "cancel" && !confirm(`${name} 접수를 취소할까요?`)) return;
    if (action === "uncollect" && !confirm(`${name} 수거완료를 되돌릴까요? 보유에서 빠집니다.`)) return;
    const ok = action === "collect"
      ? `수거완료: ${name} ${c.quantity}장 — 보유로 돌아옴${c.claim_type === "exchange" ? " (교환품은 출고 탭에서 보내세요)" : ""}`
      : action === "uncollect" ? `수거완료 되돌림: ${name}` : `접수 취소: ${name}`;
    run(() => updateClaim(c.id, action), ok);
  }

  function handleCancelShipment(s: ShipmentRow) {
    const item = itemById.get(s.item_id);
    if (!confirm(`${kstMonthDay(s.shipped_at)} ${itemName(item)} ${s.quantity}장 출고를 취소할까요? 보유로 돌아갑니다.`)) return;
    run(() => cancelShipment({ shipmentId: s.id }), `출고 취소: ${itemName(item)} ${s.quantity}장`);
  }

  const tabs: { key: Tab; label: string }[] = [
    { key: "receive", label: `입고${pendingCount ? ` (처리 필요 ${pendingCount})` : ""}` },
    { key: "ship", label: `출고 (보유 ${stockTotal}장)` },
    { key: "claim", label: `반품·교환${collecting.length ? ` (수거중 ${collecting.length})` : ""}` },
    { key: "supplier", label: `거래처반품·조정${returnsWaiting.length ? ` (처리 대기 ${returnsWaiting.length})` : ""}` },
    { key: "history", label: "출고 이력" },
  ];

  return (
    <div className="space-y-4">
      {/* 머리: 탭 + 검색 + 결과 문구 */}
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-bold text-black">입고·출고</h1>
        <div className="flex rounded-lg border border-gray-300 overflow-hidden">
          {tabs.map(t => (
            <button key={t.key} type="button" onClick={() => { setTab(t.key); setMsg(null); }}
              className={"px-4 py-2 text-sm whitespace-nowrap border-r border-gray-300 last:border-r-0 "
                + (tab === t.key ? "bg-black text-white font-medium" : "bg-white text-black hover:bg-gray-50")}>
              {t.label}
            </button>
          ))}
        </div>
        {(tab !== "history") && (
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="상품명·도매상품명·옵션·거래처 검색"
            className="w-80 h-8 px-2 text-[13px] text-black bg-white border border-gray-400 rounded-lg placeholder:text-gray-500 focus:outline-none focus:ring-2 focus:ring-black" />
        )}
        <Link href="/purchase-order" className="ml-auto text-sm text-gray-600 hover:text-black">← 주문서</Link>
      </div>
      {msg && (
        <div role="status" className={msg.error ? styles.msgError : "text-sm text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-3 py-2"}>{msg.text}</div>
      )}

      {loading ? (
        <div className="text-sm text-gray-500">불러오는 중…</div>
      ) : tab === "receive" ? (
        <ReceivingPanel items={items} setItems={setItems} products={products} setProducts={setProducts}
          todayShipped={todayShipped} prepayments={prepayments} reload={reload} setMsg={setMsg} search={search} />
      ) : tab === "ship" ? (
        <section className="space-y-2">
          <div className="flex items-center gap-3 text-sm text-gray-700">
            <span><b>오늘 판매</b> 칸 = 오늘 나간 장수 (내일은 빈칸에서 다시). 같은 상품·옵션은 한 줄로, 여러 날 주문분은 오래된 것부터 나갑니다. 협찬·거래처반품·조정은 오른쪽에서.</span>
            <label className="ml-auto flex items-center gap-1 text-black">
              <input type="checkbox" checked={showEmpty} onChange={e => setShowEmpty(e.target.checked)} /> 보유 0 도 보기
            </label>
          </div>
          <div className="overflow-x-auto border border-gray-200 rounded-lg">
            <table className="w-full min-w-[1600px] table-fixed text-[13px] border-collapse">
              <colgroup>
                <col /><col className="w-[150px]" /><col className="w-[140px]" />
                <col className="w-[56px]" /><col className="w-[72px]" /><col className="w-[64px]" /><col className="w-[96px]" />
                <col className="w-[84px]" /><col className="w-[220px]" /><col className="w-[160px]" /><col className="w-[170px]" /><col className="w-[84px]" />
              </colgroup>
              <thead className="bg-gray-50">
                <tr>
                  <th className={TH + " text-left"}>상품명</th>
                  <th className={TH + " text-left"}>옵션</th>
                  <th className={TH + " text-left"}>거래처</th>
                  <th className={TH + " text-right"}>입고</th>
                  <th className={TH + " text-right"}>출고</th>
                  <th className={TH + " text-right"}>보유</th>
                  <th className={TH + " text-left border-l border-gray-200"} title="오늘 나간 판매 장수 — 고치면 오늘 출고만 바뀜">오늘 판매</th>
                  <th className={TH + " text-left border-l border-gray-200"}>기타 장수</th>
                  <th className={TH + " text-left"}>구분</th>
                  <th className={TH + " text-left"}>받는 사람·사유·거래처</th>
                  <th className={TH + " text-left"}>메모</th>
                  <th className={TH} />
                </tr>
              </thead>
              <tbody>
                {shipRows.length === 0 && (
                  <tr><td colSpan={12} className="px-3 py-6 text-center text-gray-500">{search ? "검색 결과가 없습니다" : "보유 중인 물건이 없습니다"}</td></tr>
                )}
                {shipRows.map(g => {
                  const d = shipDrafts[g.key] ?? {};
                  const kind = d.kind ?? "sponsor";
                  const today = todayOf(g);
                  const todayValue = todayDrafts[g.key] ?? (today ? String(today) : "");
                  const setD = (patch: ShipDraft) => setShipDrafts(prev => ({ ...prev, [g.key]: { ...prev[g.key], ...patch } }));
                  return (
                    <tr key={g.key} className="border-t border-gray-100 hover:bg-gray-50/60">
                      <td className="px-2 py-1.5 text-black truncate" title={g.wholesaleName ? `도매: ${g.wholesaleName}` : undefined}>{g.name}</td>
                      <td className="px-2 py-1.5 text-black truncate">{g.option || <span className="text-gray-500">-</span>}</td>
                      <td className="px-2 py-1.5 text-gray-600 truncate">{g.suppliers.join(", ")}</td>
                      <td className="px-2 py-1.5 text-right text-gray-600 tabular-nums">{g.received + g.returned}</td>
                      <td className="px-2 py-1.5 text-right text-gray-600 tabular-nums"
                        title={g.removed > 0 ? `출고 ${g.shipped} · 거래처반품·조정 ${g.removed}` : undefined}>
                        {g.shipped}{g.removed > 0 && <span className="text-red-600"> −{g.removed}</span>}
                      </td>
                      <td className={"px-2 py-1.5 text-right font-bold tabular-nums " + (g.stock > 0 ? "text-emerald-700" : "text-gray-300")}>{g.stock}</td>
                      <td className="px-2 py-1 border-l border-gray-200">
                        <input aria-label={`${g.name} 오늘 판매`} inputMode="numeric" value={todayValue} placeholder="-"
                          disabled={busy || (g.stock <= 0 && today === 0)}
                          title={`오늘 판매 출고 장수 — 최대 ${today + g.stock}장. 줄이면 오늘 출고만 취소`}
                          onFocus={e => e.target.select()}
                          onChange={e => setTodayDrafts(prev => ({ ...prev, [g.key]: parseDigits(e.target.value) }))}
                          onKeyDown={e => { if (isEnter(e)) e.currentTarget.blur(); }}
                          onBlur={() => handleShipToday(g)}
                          className={CELL_INPUT + " text-right font-semibold disabled:bg-gray-50"} />
                      </td>
                      <td className="px-2 py-1 border-l border-gray-200">
                        <input aria-label={`${g.name} 출고 장수`} disabled={g.stock <= 0}
                          value={d.qty == null ? "" : String(d.qty)} placeholder={g.stock > 0 ? String(g.stock) : "-"}
                          onFocus={e => e.target.select()}
                          onChange={e => { const v = parseDigits(e.target.value); setD({ qty: v ? Number(v) : undefined }); }}
                          onKeyDown={e => { if (isEnter(e)) handleShip(g); }}
                          className={CELL_INPUT + " text-right disabled:bg-gray-50"} />
                      </td>
                      <td className="px-2 py-1">
                        <div className="flex rounded border border-gray-300 overflow-hidden w-fit">
                          {(["sponsor", "supplier_return", "adjust"] as const).map(k => (
                            <button key={k} type="button" disabled={g.stock <= 0} onClick={() => setD({ kind: k })}
                              title={k === "supplier_return" ? "거래처로 돌려보냄 — 재고에서 바로 빠지고, 거래처가 처리해 주면 예치금"
                                : k === "adjust" ? "분실·불량폐기·실사 부족 등으로 재고에서 뺌" : undefined}
                              className={"px-2 h-8 text-[13px] border-r border-gray-300 last:border-r-0 disabled:opacity-40 "
                                + (kind === k ? KIND_ON[k] : "bg-white text-black")}>
                              {KIND_LABEL[k]}
                            </button>
                          ))}
                        </div>
                      </td>
                      <td className="px-2 py-1">
                        {kind === "sponsor" && (
                          <input aria-label={`${g.name} 협찬 받는 사람`} value={d.recipient ?? ""} placeholder="유튜버명"
                            onChange={e => setD({ recipient: e.target.value })} className={CELL_INPUT} />
                        )}
                        {kind === "adjust" && (
                          <input aria-label={`${g.name} 조정 사유`} value={d.reason ?? ""} placeholder="사유 (분실·불량폐기·실사)"
                            onChange={e => setD({ reason: e.target.value })} className={CELL_INPUT} />
                        )}
                        {kind === "supplier_return" && (() => {
                          const cps = itemsByCounterparty(g).filter(c => c.stock > 0);
                          if (cps.length <= 1) return <span className="block px-1 truncate text-gray-700">{cps[0]?.name ?? "-"}</span>;
                          return (
                            <select aria-label={`${g.name} 반품할 거래처`} value={d.cpKey ?? ""}
                              onChange={e => setD({ cpKey: e.target.value })} className={CELL_INPUT}>
                              <option value="">거래처 선택</option>
                              {cps.map(c => <option key={c.counterpartyId ?? "-"} value={c.counterpartyId ?? "-"}>{c.name} (보유 {c.stock})</option>)}
                            </select>
                          );
                        })()}
                      </td>
                      <td className="px-2 py-1">
                        <input aria-label={`${g.name} 출고 메모`} disabled={g.stock <= 0} value={d.memo ?? ""} placeholder="메모 (선택)"
                          onChange={e => setD({ memo: e.target.value })} className={CELL_INPUT + " disabled:bg-gray-50"} />
                      </td>
                      <td className="px-2 py-1 text-right">
                        <button type="button" disabled={busy || g.stock <= 0} onClick={() => handleShip(g)}
                          className={KIND_ON[kind]
                            + " h-8 px-2 text-[13px] font-medium rounded hover:opacity-90 disabled:opacity-30 disabled:cursor-not-allowed"}>
                          {kind === "supplier_return" ? "반품 보냄" : kind === "adjust" ? "빼기" : "출고"}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ) : tab === "claim" ? (
        <div className="space-y-6">
          <section className="space-y-2">
            <h2 className="text-sm font-bold text-black">접수 — 출고된 상품에서 찾기 {!search.trim() && <span className="font-normal text-gray-500">(최근 출고 30개, 위에서 검색)</span>}</h2>
            <div className="overflow-x-auto border border-gray-200 rounded-lg">
              <table className="w-full min-w-[1200px] table-fixed text-[13px] border-collapse">
                <colgroup>
                  <col /><col className="w-[150px]" /><col className="w-[140px]" /><col className="w-[56px]" /><col className="w-[72px]" />
                  <col className="w-[84px]" /><col className="w-[220px]" /><col className="w-[180px]" />
                </colgroup>
                <thead className="bg-gray-50">
                  <tr>
                    <th className={TH + " text-left"}>상품명</th>
                    <th className={TH + " text-left"}>옵션</th>
                    <th className={TH + " text-left"}>거래처</th>
                    <th className={TH + " text-right"}>출고</th>
                    <th className={TH + " text-right"}>접수 가능</th>
                    <th className={TH + " text-left border-l border-gray-200"}>수량</th>
                    <th className={TH + " text-left"}>메모 (고객명 등)</th>
                    <th className={TH} />
                  </tr>
                </thead>
                <tbody>
                  {claimRows.length === 0 && (
                    <tr><td colSpan={8} className="px-3 py-6 text-center text-gray-500">{search ? "검색 결과가 없습니다" : "출고된 상품이 없습니다"}</td></tr>
                  )}
                  {claimRows.map(g => {
                    const d = claimDrafts[g.key] ?? {};
                    const setD = (patch: ClaimDraft) => setClaimDrafts(prev => ({ ...prev, [g.key]: { ...prev[g.key], ...patch } }));
                    return (
                      <tr key={g.key} className="border-t border-gray-100 hover:bg-gray-50/60">
                        <td className="px-2 py-1.5 text-black truncate">{g.name}</td>
                        <td className="px-2 py-1.5 text-black truncate">{g.option || <span className="text-gray-500">-</span>}</td>
                        <td className="px-2 py-1.5 text-gray-600 truncate">{g.suppliers.join(", ")}</td>
                        <td className="px-2 py-1.5 text-right text-gray-600 tabular-nums">{g.shipped}</td>
                        <td className="px-2 py-1.5 text-right text-black font-medium tabular-nums">{g.claimable}</td>
                        <td className="px-2 py-1 border-l border-gray-200">
                          <input aria-label={`${g.name} 반품·교환 수량`} value={d.qty == null ? "" : String(d.qty)} placeholder="1"
                            onFocus={e => e.target.select()}
                            onChange={e => { const v = parseDigits(e.target.value); setD({ qty: v ? Number(v) : undefined }); }}
                            className={CELL_INPUT + " text-right"} />
                        </td>
                        <td className="px-2 py-1">
                          <input aria-label={`${g.name} 반품·교환 메모`} value={d.memo ?? ""} placeholder="메모 (선택)"
                            onChange={e => setD({ memo: e.target.value })} className={CELL_INPUT} />
                        </td>
                        <td className="px-2 py-1">
                          <div className="flex justify-end gap-1">
                            <button type="button" disabled={busy} onClick={() => handleClaim(g, "return")}
                              className="h-8 px-2 text-[13px] font-medium rounded border border-red-600 text-red-600 bg-white hover:bg-red-50 disabled:opacity-30">반품 접수</button>
                            <button type="button" disabled={busy} onClick={() => handleClaim(g, "exchange")}
                              className="h-8 px-2 text-[13px] font-medium rounded border border-blue-600 text-blue-600 bg-white hover:bg-blue-50 disabled:opacity-30">교환 접수</button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <ClaimTable title={`수거중 ${collecting.length}건`} rows={collecting} itemById={itemById}
            empty="수거중인 건이 없습니다"
            actions={c => (
              <>
                <button type="button" disabled={busy} onClick={() => claimAction(c, "collect")}
                  className="h-8 px-2 text-[13px] font-medium rounded bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-30">수거완료</button>
                <button type="button" disabled={busy} onClick={() => claimAction(c, "cancel")}
                  className="h-8 px-2 text-[13px] rounded border border-gray-300 text-gray-600 bg-white hover:bg-gray-50 disabled:opacity-30">접수 취소</button>
              </>
            )} />

          <ClaimTable title={`최근 30일 수거완료 ${collectedRecent.length}건`} rows={collectedRecent} itemById={itemById} muted
            empty="최근 수거완료가 없습니다"
            actions={c => (
              <button type="button" disabled={busy} onClick={() => claimAction(c, "uncollect")}
                className="h-8 px-2 text-[13px] rounded border border-gray-300 text-gray-600 bg-white hover:bg-gray-50 disabled:opacity-30">되돌리기</button>
            )} />
        </div>
      ) : tab === "supplier" ? (
        <div className="space-y-6">
          {/* 거래처별 예치금 — DB 뷰가 계산. 이체에서 쓰는 건 다음 단계(회계 연결) */}
          <section className="space-y-2">
            <h2 className="text-sm font-bold text-black">
              거래처 예치금 (맡겨둔 돈) <span className="font-normal text-gray-500">합계 {formatComma(depositTotal)}원 — 거래처 영수증 보고 이체에서 직접 빼세요</span>
            </h2>
            <div className="flex flex-wrap gap-1.5">
              {deposits.length === 0
                ? <span className="text-sm text-gray-500">예치금이 있는 거래처가 없습니다</span>
                : deposits.map(d => (
                  <span key={d.counterparty_id} className="px-2.5 py-1 text-sm rounded-full bg-amber-50 text-amber-800 border border-amber-200 tabular-nums">
                    {d.name} {formatComma(d.balance)}원
                  </span>
                ))}
            </div>
          </section>

          <MoveTable title={`거래처 반품 처리 대기 ${returnsWaiting.length}건`} rows={returnsWaiting} itemById={itemById}
            empty="처리 대기 중인 반품이 없습니다 — 출고 탭에서 [거래처반품]으로 보내면 여기에 생깁니다"
            amountCell={m => (
              <input aria-label="처리 금액" inputMode="numeric"
                value={formatComma(amountDrafts[m.id] ?? m.expected_amount ?? 0)}
                onFocus={e => e.target.select()}
                onChange={e => { const v = parseDigits(e.target.value); setAmountDrafts(prev => ({ ...prev, [m.id]: v ? Number(v) : 0 })); }}
                title={`예상액 ${formatComma(m.expected_amount ?? 0)}원 (단가×수량×1.1) — 거래처 영수증 금액으로 고치세요`}
                className={CELL_INPUT + " text-right"} />
            )}
            actions={m => (
              <>
                <button type="button" disabled={busy} onClick={() => moveAction(m, "done")}
                  title="거래처가 반품을 처리해 줌 — 이 금액이 그 거래처 예치금이 됩니다"
                  className="h-8 px-2 text-[13px] font-medium rounded bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-30">처리완료</button>
                <button type="button" disabled={busy} onClick={() => moveAction(m, "rejected")}
                  title="거래처가 거절 — 물건이 보유로 돌아옵니다"
                  className="h-8 px-2 text-[13px] rounded border border-red-300 text-red-600 bg-white hover:bg-red-50 disabled:opacity-30">반려</button>
                <button type="button" disabled={busy} onClick={() => moveAction(m, "cancel")}
                  title="잘못 적음 — 기록 취소, 보유로 돌아옵니다"
                  className="h-8 px-2 text-[13px] rounded border border-gray-300 text-gray-600 bg-white hover:bg-gray-50 disabled:opacity-30">취소</button>
              </>
            )} />

          <MoveTable title={`최근 30일 처리완료·반려 ${returnsClosedRecent.length}건`} rows={returnsClosedRecent} itemById={itemById} muted
            empty="최근 처리된 반품이 없습니다"
            amountCell={m => m.status === "done"
              ? <span className="block px-2 text-right tabular-nums">{formatComma(m.amount ?? 0)}</span>
              : <span className="block px-2 text-right text-red-600">반려</span>}
            actions={m => m.status === "done" ? (
              <button type="button" disabled={busy} onClick={() => moveAction(m, "undone")}
                className="h-8 px-2 text-[13px] rounded border border-gray-300 text-gray-600 bg-white hover:bg-gray-50 disabled:opacity-30">되돌리기</button>
            ) : null} />

          <MoveTable title={`재고 조정 (최근 ${adjustsActive.length}건)`} rows={adjustsActive} itemById={itemById} muted
            empty="재고 조정 기록이 없습니다 — 출고 탭에서 [조정]으로 뺍니다"
            amountCell={m => <span className="block px-2 truncate" title={m.reason ?? undefined}>{m.reason ?? ""}</span>}
            amountHeader="사유"
            actions={m => (
              <button type="button" disabled={busy} onClick={() => moveAction(m, "cancel")}
                className="h-8 px-2 text-[13px] rounded border border-gray-300 text-gray-600 bg-white hover:bg-gray-50 disabled:opacity-30">취소</button>
            )} />
        </div>
      ) : (
        <section className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <input type="month" aria-label="출고 월" value={month} onChange={e => { if (e.target.value) { setLoading(true); setMonth(e.target.value); } }}
              className="h-9 px-2 text-sm text-black bg-white border border-gray-400 rounded-lg" />
            <div className="flex rounded border border-gray-300 overflow-hidden">
              {([["all", "전체"], ["sale", "판매"], ["sponsor", "협찬"]] as const).map(([k, label]) => (
                <button key={k} type="button" onClick={() => setKindFilter(k)}
                  className={"px-2 h-8 text-[13px] border-r border-gray-300 last:border-r-0 " + (kindFilter === k ? "bg-black text-white" : "bg-white text-black")}>
                  {label}
                </button>
              ))}
            </div>
            <span className="text-sm text-black">
              판매 <b className="tabular-nums">{saleQty}</b>장 · 협찬 <b className="tabular-nums text-violet-700">{sponsorQty}</b>장
            </span>
            {sponsorByRecipient.length > 0 && (
              <span className="flex flex-wrap gap-1">
                {sponsorByRecipient.map(([name, qty]) => (
                  <span key={name} className="px-2.5 py-1 text-sm rounded-full bg-violet-50 text-violet-700 border border-violet-200">{name} {qty}장</span>
                ))}
              </span>
            )}
          </div>
          <div className="overflow-x-auto border border-gray-200 rounded-lg">
            <table className="w-full min-w-[1200px] table-fixed text-[13px] border-collapse">
              <colgroup>
                <col className="w-[72px]" /><col /><col className="w-[150px]" /><col className="w-[140px]" /><col className="w-[56px]" />
                <col className="w-[64px]" /><col className="w-[150px]" /><col className="w-[220px]" /><col className="w-[84px]" />
              </colgroup>
              <thead className="bg-gray-50">
                <tr>
                  <th className={TH + " text-left"}>출고일</th>
                  <th className={TH + " text-left"}>상품명</th>
                  <th className={TH + " text-left"}>옵션</th>
                  <th className={TH + " text-left"}>거래처</th>
                  <th className={TH + " text-right"}>수량</th>
                  <th className={TH + " text-left"}>구분</th>
                  <th className={TH + " text-left"}>받는 사람</th>
                  <th className={TH + " text-left"}>메모</th>
                  <th className={TH} />
                </tr>
              </thead>
              <tbody>
                {historyRows.length === 0 && (
                  <tr><td colSpan={9} className="px-3 py-6 text-center text-gray-500">이 달 출고 기록이 없습니다</td></tr>
                )}
                {historyRows.map(s => {
                  const item = itemById.get(s.item_id);
                  const cancelled = !!s.cancelled_at;
                  return (
                    <tr key={s.id} className={"border-t border-gray-100 " + (cancelled ? "text-gray-500 line-through" : "text-black")}>
                      <td className="px-2 py-1.5 tabular-nums">{kstMonthDay(s.shipped_at)}</td>
                      <td className="px-2 py-1.5 truncate">{itemName(item)}</td>
                      <td className="px-2 py-1.5 truncate">{item?.variant_label || "-"}</td>
                      <td className="px-2 py-1.5 truncate text-gray-600">{item?.supplier_name ?? ""}</td>
                      <td className="px-2 py-1.5 text-right tabular-nums">{s.quantity}</td>
                      <td className="px-2 py-1.5">
                        {s.kind === "sponsor"
                          ? <span className="px-1.5 py-0.5 rounded bg-violet-50 text-violet-700">협찬</span>
                          : <span className="text-gray-600">판매</span>}
                      </td>
                      <td className="px-2 py-1.5 truncate">{s.recipient ?? ""}</td>
                      <td className="px-2 py-1.5 truncate text-gray-600" title={s.memo ?? undefined}>{s.memo ?? ""}</td>
                      <td className="px-2 py-1 text-right no-underline">
                        {cancelled
                          ? <span className="text-gray-500 no-underline">취소됨</span>
                          : <button type="button" disabled={busy} onClick={() => handleCancelShipment(s)}
                              className="h-8 px-2 text-[13px] rounded border border-gray-300 text-gray-600 bg-white hover:bg-gray-50 disabled:opacity-30">출고 취소</button>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}

function ClaimTable({ title, rows, itemById, actions, empty, muted }: {
  title: string; rows: ClaimRow[]; itemById: Map<string, OrderItem>;
  actions: (c: ClaimRow) => React.ReactNode; empty: string; muted?: boolean;
}) {
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-bold text-black">{title}</h2>
      <div className="overflow-x-auto border border-gray-200 rounded-lg">
        <table className="w-full min-w-[1000px] table-fixed text-[13px] border-collapse">
          <colgroup>
            <col className="w-[72px]" /><col /><col className="w-[150px]" /><col className="w-[64px]" /><col className="w-[56px]" />
            <col className="w-[240px]" /><col className="w-[180px]" />
          </colgroup>
          <thead className="bg-gray-50">
            <tr>
              <th className={TH + " text-left"}>{muted ? "수거일" : "접수일"}</th>
              <th className={TH + " text-left"}>상품명</th>
              <th className={TH + " text-left"}>옵션</th>
              <th className={TH + " text-left"}>구분</th>
              <th className={TH + " text-right"}>수량</th>
              <th className={TH + " text-left"}>메모</th>
              <th className={TH} />
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr><td colSpan={7} className="px-3 py-4 text-center text-gray-500">{empty}</td></tr>
            )}
            {rows.map(c => {
              const item = itemById.get(c.item_id);
              return (
                <Fragment key={c.id}>
                  <tr className={"border-t border-gray-100 " + (muted ? "text-gray-600" : "text-black")}>
                    <td className="px-2 py-1.5 tabular-nums">{kstMonthDay(muted ? (c.collected_at ?? c.requested_at) : c.requested_at)}</td>
                    <td className="px-2 py-1.5 truncate">{itemName(item)}</td>
                    <td className="px-2 py-1.5 truncate">{item?.variant_label || "-"}</td>
                    <td className="px-2 py-1.5">
                      {c.claim_type === "return"
                        ? <span className="px-1.5 py-0.5 rounded bg-red-50 text-red-600">반품</span>
                        : <span className="px-1.5 py-0.5 rounded bg-blue-50 text-blue-600">교환</span>}
                    </td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{c.quantity}</td>
                    <td className="px-2 py-1.5 truncate" title={c.memo ?? undefined}>{c.memo ?? ""}</td>
                    <td className="px-2 py-1"><div className="flex justify-end gap-1">{actions(c)}</div></td>
                  </tr>
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// 거래처반품·조정 기록 표 (마이그 273) — 칸 폭 고정
function MoveTable({ title, rows, itemById, amountCell, amountHeader, actions, empty, muted }: {
  title: string; rows: StockMoveRow[]; itemById: Map<string, OrderItem>;
  amountCell: (m: StockMoveRow) => React.ReactNode; amountHeader?: string;
  actions: (m: StockMoveRow) => React.ReactNode; empty: string; muted?: boolean;
}) {
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-bold text-black">{title}</h2>
      <div className="overflow-x-auto border border-gray-200 rounded-lg">
        <table className="w-full min-w-[1100px] table-fixed text-[13px] border-collapse">
          <colgroup>
            <col className="w-[72px]" /><col className="w-[120px]" /><col /><col className="w-[150px]" /><col className="w-[56px]" />
            <col className="w-[96px]" /><col className="w-[110px]" /><col className="w-[180px]" /><col className="w-[220px]" />
          </colgroup>
          <thead className="bg-gray-50">
            <tr>
              <th className={TH + " text-left"}>보낸 날</th>
              <th className={TH + " text-left"}>거래처</th>
              <th className={TH + " text-left"}>상품명</th>
              <th className={TH + " text-left"}>옵션</th>
              <th className={TH + " text-right"}>수량</th>
              <th className={TH + " text-right"}>예상액</th>
              <th className={TH + " text-right"}>{amountHeader ?? "처리 금액"}</th>
              <th className={TH + " text-left"}>메모</th>
              <th className={TH} />
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr><td colSpan={9} className="px-3 py-4 text-center text-gray-500">{empty}</td></tr>
            )}
            {rows.map(m => {
              const item = itemById.get(m.item_id);
              return (
                <tr key={m.id} className={"border-t border-gray-100 " + (muted ? "text-gray-600" : "text-black")}>
                  <td className="px-2 py-1.5 tabular-nums">{kstMonthDay(m.moved_at)}</td>
                  <td className="px-2 py-1.5 truncate">{item?.supplier_name ?? ""}</td>
                  <td className="px-2 py-1.5 truncate">{itemName(item)}</td>
                  <td className="px-2 py-1.5 truncate">{item?.variant_label || "-"}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{m.quantity}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums text-gray-500">{m.expected_amount != null ? formatComma(m.expected_amount) : "-"}</td>
                  <td className="px-2 py-1">{amountCell(m)}</td>
                  <td className="px-2 py-1.5 truncate" title={m.memo ?? undefined}>{m.memo ?? ""}</td>
                  <td className="px-2 py-1"><div className="flex justify-end gap-1">{actions(m)}</div></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
