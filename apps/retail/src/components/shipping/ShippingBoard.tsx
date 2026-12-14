"use client";

// 출고·재고 화면 (마이그 249/277) — 고객 쪽. (12-14 화면 나눔: 거래처 쪽 주문·입고·거래처반품은 /purchase-order)
//   출고 (12-10): 날짜별 — 그날 나간 것 + 그날 들어온 것 + 보유 중, 지난 날짜도 수정 — ShipPanel. 여러 날 주문분은 오래된 것부터 나감.
//   반품·교환: 출고된 상품을 검색 → [반품 접수]/[교환 접수] → 수거중 → [수거완료] (보유 +).
//   재고 조정 (마이그 273): 출고 탭 [조정]으로 뺀 기록 — 잘못 적었으면 [취소].
//   출고 이력: 월별 출고 기록, 협찬 받는 사람별 합계, 출고 취소.
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { styles } from "@/common/styles";
import { ws } from "@/common/workSheet";
import { parseDigits } from "@/lib/format";
import { type OrderItem, loadOrderItems, cancelShipment, updateStockMove } from "@/lib/purchaseOrder";
import ShipPanel from "@/components/shipping/ShipPanel";
import MoveTable from "@/components/shipping/MoveTable";
import {
  type ClaimRow, type ShipmentRow, type StockGroup, type StockMoveRow,
  createClaim, groupStock, loadClaims, loadShipments, loadStockMoves,
  matchesSearch, updateClaim,
} from "@/lib/shipping";
import { kstDate, kstMonthDay, todayKst } from "@/lib/kst";

type Tab = "ship" | "claim" | "adjust" | "history";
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
  const [tab, setTab] = useState<Tab>("ship");
  const [items, setItems] = useState<OrderItem[]>([]);
  const [claims, setClaims] = useState<ClaimRow[]>([]);
  const [shipments, setShipments] = useState<ShipmentRow[]>([]);
  const [moves, setMoves] = useState<StockMoveRow[]>([]);
  const [month, setMonth] = useState(thisMonth);
  const [kindFilter, setKindFilter] = useState<"all" | "sale" | "sponsor">("all");
  const [search, setSearch] = useState("");
  const [claimDrafts, setClaimDrafts] = useState<Record<string, ClaimDraft>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);
  // 최근 30일 수거완료 기준 — 화면을 연 시각 기준으로 고정
  const [monthAgo] = useState(() => new Date(Date.now() - 30 * 86400000).toISOString());

  const reload = useCallback(async () => {
    const from = new Date(`${month}-01T00:00:00+09:00`).toISOString();
    const [its, cl, sh, mv] = await Promise.all([
      loadOrderItems(tenantId), loadClaims(tenantId), loadShipments(tenantId, from), loadStockMoves(tenantId),
    ]);
    setItems(its);
    setClaims(cl.list);
    setShipments(sh.list);
    setMoves(mv.list);
    const err = cl.error ?? sh.error ?? mv.error;
    if (err) setMsg({ text: `불러오기 실패: ${err}`, error: true });
    setLoading(false);
  }, [tenantId, month]);

  useEffect(() => {
    let alive = true;
    (async () => { if (alive) await reload(); })();
    return () => { alive = false; };
  }, [reload]);

  // 출고 탭에서 장수만 적고 [출고] 안 누른 줄 수 — 화면을 떠나기 전에 물어봄
  const unshippedRef = useRef(0);
  const okToLeave = () => unshippedRef.current === 0
    || confirm(`장수만 적고 [출고] 안 누른 줄이 ${unshippedRef.current}개 있습니다. 지우고 옮길까요?`);
  useEffect(() => {
    const onLeave = (e: BeforeUnloadEvent) => { if (unshippedRef.current > 0) e.preventDefault(); };
    window.addEventListener("beforeunload", onLeave);
    return () => window.removeEventListener("beforeunload", onLeave);
  }, []);

  const itemById = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);
  const claimedByItem = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of claims) map.set(c.item_id, (map.get(c.item_id) ?? 0) + c.quantity);
    return map;
  }, [claims]);
  const groups = useMemo(() => groupStock(items, claimedByItem), [items, claimedByItem]);

  const stockTotal = groups.reduce((sum, g) => sum + g.stock, 0);
  const claimRows = useMemo(() => {
    const rows = groups.filter(g => g.claimable > 0 && matchesSearch(g, search));
    const lastShip = (g: StockGroup) => g.items.reduce((m, i) => (i.shipped_at && i.shipped_at > m ? i.shipped_at : m), "");
    rows.sort((a, b) => lastShip(b).localeCompare(lastShip(a)));
    return search.trim() ? rows : rows.slice(0, 30);
  }, [groups, search]);
  const collecting = claims.filter(c => c.status === "collecting");
  const collectedRecent = claims.filter(c => c.status === "collected" && (c.collected_at ?? "") >= monthAgo);
  // 재고 조정 (마이그 273) — 거래처반품은 주문·입고 화면 [거래처반품·예치금]
  const adjustsActive = moves.filter(m => m.kind === "adjust" && m.status === "active").slice(0, 50);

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

  function cancelAdjust(m: StockMoveRow) {
    const item = itemById.get(m.item_id);
    const name = `${itemName(item)} ${item?.variant_label ?? ""} ${m.quantity}장`;
    if (!confirm(`${name} 재고 조정을 취소할까요? 보유로 돌아옵니다.`)) return;
    run(() => updateStockMove(m.id, "cancel"), `조정 취소 — 보유로 돌아옴: ${name}`);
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
    { key: "ship", label: `출고 (보유 ${stockTotal}장)` },
    { key: "claim", label: `반품·교환${collecting.length ? ` (수거중 ${collecting.length})` : ""}` },
    { key: "adjust", label: "재고 조정" },
    { key: "history", label: "출고 이력" },
  ];

  return (
    <div className="space-y-4">
      {/* 머리: 탭 + 검색 + 결과 문구 */}
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-bold text-black">출고·재고</h1>
        <div className="flex rounded-lg border border-gray-300 overflow-hidden">
          {tabs.map(t => (
            <button key={t.key} type="button" onClick={() => { if (t.key === tab || !okToLeave()) return; setTab(t.key); setMsg(null); }}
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
        <Link href="/purchase-order" onClick={e => { if (!okToLeave()) e.preventDefault(); }} className="ml-auto text-sm text-gray-600 hover:text-black">← 주문·입고</Link>
      </div>
      {msg && (
        <div role="status" className={msg.error ? styles.msgError : "text-sm text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-3 py-2"}>{msg.text}</div>
      )}

      {loading ? (
        <div className="text-sm text-gray-500">불러오는 중…</div>
      ) : tab === "ship" ? (
        <ShipPanel tenantId={tenantId} groups={groups} moves={moves} reload={reload} setMsg={setMsg} search={search} unshippedRef={unshippedRef} />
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
      ) : tab === "adjust" ? (
        <MoveTable title={`재고 조정 (최근 ${adjustsActive.length}건)`} rows={adjustsActive.filter(m => { const it = itemById.get(m.item_id);
            const q = search.trim().toLowerCase();
            return !q || [it?.product_name, it?.wholesale_name, it?.variant_label, it?.supplier_name].some(v => (v ?? "").toLowerCase().includes(q)); })}
          itemById={itemById} muted
          empty="재고 조정 기록이 없습니다 — 출고 탭에서 [조정]으로 뺍니다"
          amountCell={m => <span className="block px-2 truncate" title={m.reason ?? undefined}>{m.reason ?? ""}</span>}
          amountHeader="사유"
          actions={m => (
            <button type="button" disabled={busy} onClick={() => cancelAdjust(m)}
              className="h-8 px-2 text-[13px] rounded border border-gray-300 text-gray-600 bg-white hover:bg-gray-50 disabled:opacity-30">취소</button>
          )} />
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

