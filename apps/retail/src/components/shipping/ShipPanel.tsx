"use client";

// 출고 탭 (12-10 사장: "오늘 뭘 나갔는지 못 보겠고 수정도 안 된다") — 날짜별.
//   위 = 그날 나간 것 (보유 0 이어도 보임), 가운데 = 그날 들어온 것 (12-14), 아래 = 보유 중이고 그날 안 나간 것.
//   판매 (12-11) = 이번에 내보낼 장수를 적고 [출고], 여러 줄은 [모두 출고] (전부 되거나 전부 안 됨, 마이그 284).
//     적기만 해서는 저장 안 됨. 나간 건은 하나씩 보이고 × 로 취소. 협찬·거래처반품·조정 = 버튼 → 창.
//   지난 날짜도 그날 기록으로 적고 취소 (마이그 283). 거래처반품·조정은 오늘만.
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ws, tone } from "@/common/workSheet";
import { cancelShipment, cancelShipments, moveStock, shipItems, shipMany } from "@/lib/purchaseOrder";
import { type SaleOut, type ShipmentRow, type StockGroup, type StockMoveRow, loadDayReceived, loadShipments, matchesSearch, saleOuts } from "@/lib/shipping";
import ShipOutDialog, { type OutKind, type ShipOutForm, OUT_KINDS } from "@/components/shipping/ShipOutDialog";
import { ShipCell, SaleChips } from "@/components/shipping/ShipCell";
import { kstDate, todayKst } from "@/lib/kst";

function addDays(date: string, n: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const dayStartIso = (date: string) => new Date(`${date}T00:00:00+09:00`).toISOString();
function dateLabel(date: string) {
  return new Date(`${date}T00:00:00+09:00`).toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul", month: "long", day: "numeric", weekday: "short" });
}

export default function ShipPanel({ tenantId, groups, moves, reload, setMsg, search, unshippedRef }: {
  tenantId: string;
  groups: StockGroup[];
  moves: StockMoveRow[];
  reload: () => Promise<void>;
  setMsg: (m: { text: string; error?: boolean } | null) => void;
  search: string;
  unshippedRef: RefObject<number>;   // 적어 두고 안 내보낸 줄 수 — 탭을 옮길 때 부모가 물어봄
}) {
  const [date, setDate] = useState(todayKst);
  const dateRef = useRef(date);                 // 저장·불러오기가 끝났을 때 아직 그 날짜를 보는지
  const [day, setDay] = useState<{ date: string; list: ShipmentRow[]; received: Map<string, number> } | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});   // 묶음 → 이번에 내보낼 장수
  const [showEmpty, setShowEmpty] = useState(false);
  const [shipOut, setShipOut] = useState<{ key: string; kind: OutKind } | null>(null);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);   // [출고] 연타로 두 번 나가지 않게

  const today = todayKst();
  const isToday = date === today;
  const ready = day?.date === date;

  const loadDay = useCallback(async (d: string) => {
    const [r, rc] = await Promise.all([
      loadShipments(tenantId, dayStartIso(d), dayStartIso(addDays(d, 1))),
      loadDayReceived(tenantId, d),
    ]);
    if (dateRef.current !== d) return;
    if (r.error) { setMsg({ text: `출고 기록 불러오기 실패: ${r.error}`, error: true }); return; }
    if (rc.error) setMsg({ text: `입고 기록 불러오기 실패: ${rc.error}`, error: true });
    setDay({ date: d, list: r.list, received: rc.byItem });
  }, [tenantId, setMsg]);

  useEffect(() => {
    (async () => { await loadDay(date); })();
  }, [loadDay, date]);

  function goDate(d: string) {
    if (!d || d === date || d > todayKst()) return;
    if (drafted.length > 0 && !confirm(`적어 둔 ${drafted.length}줄은 아직 출고 안 됐습니다. 지우고 날짜를 옮길까요?`)) return;
    setDrafts({});
    dateRef.current = d;
    setDate(d);
    setShipOut(null);
  }

  // 줄별 그날 판매 장수·협찬 기록·거래처반품·조정
  const { sale, sponsors, movedOut } = useMemo(() => {
    const sale = new Map<string, ShipmentRow[]>();
    const sponsors = new Map<string, ShipmentRow[]>();
    for (const s of ready ? day.list : []) {
      if (s.cancelled_at) continue;
      if (s.kind === "sponsor") sponsors.set(s.item_id, [...(sponsors.get(s.item_id) ?? []), s]);
      else sale.set(s.item_id, [...(sale.get(s.item_id) ?? []), s]);
    }
    const movedOut = new Map<string, StockMoveRow[]>();
    for (const m of moves) {
      if (m.status === "cancelled" || m.status === "rejected" || kstDate(m.moved_at) !== date) continue;
      movedOut.set(m.item_id, [...(movedOut.get(m.item_id) ?? []), m]);
    }
    return { sale, sponsors, movedOut };
  }, [day, ready, moves, date]);

  const wentOut = (g: StockGroup) => g.items.some(i => sale.has(i.id) || sponsors.has(i.id) || movedOut.has(i.id));
  const outAll = groups.filter(wentOut);
  const outRows = outAll.filter(g => matchesSearch(g, search));
  // 그날 들어온 것 (12-14 화면 나눔: 입고는 주문·입고 화면에서 받고, 여기선 들어온 걸 보고 바로 내보냄)
  const receivedQty = (g: StockGroup) => ready ? g.items.reduce((a, i) => a + (day.received.get(i.id) ?? 0), 0) : 0;
  const inAll = groups.filter(g => !wentOut(g) && receivedQty(g) > 0);
  const inRows = inAll.filter(g => matchesSearch(g, search));
  const inQty = inAll.reduce((a, g) => a + receivedQty(g), 0);
  const stockRows = groups.filter(g => !wentOut(g) && receivedQty(g) === 0 && (showEmpty || g.stock > 0)
    && g.items.some(i => kstDate(i.created_at) <= date) && matchesSearch(g, search));
  const sum = (lists: Iterable<{ quantity: number }[]>) => Array.from(lists).flat().reduce((a, x) => a + x.quantity, 0);
  const saleQty = sum(sale.values());
  const sponsorQty = sum(sponsors.values());
  const movedQty = sum(movedOut.values());

  // 적어 둔 줄 (이번에 내보낼 것)
  const drafted = groups.filter(g => Number(drafts[g.key] || "0") > 0);
  const draftQty = drafted.reduce((a, g) => a + Number(drafts[g.key]), 0);
  useEffect(() => {
    unshippedRef.current = drafted.length;
    return () => { unshippedRef.current = 0; };
  }, [unshippedRef, drafted.length]);

  // ── 판매 ──
  async function handleShip(list: StockGroup[]) {
    if (saving.current || list.length === 0) return;
    const over = list.find(g => Number(drafts[g.key]) > g.stock);
    if (over) { setMsg({ text: `${over.name} ${over.option}: 보유 ${over.stock}장보다 많습니다 — 아무것도 출고하지 않았습니다`, error: true }); return; }
    const shown = new Set([...outRows, ...inRows, ...stockRows].map(g => g.key));
    const hidden = list.filter(g => !shown.has(g.key));
    if (hidden.length > 0 && !confirm(`지금 안 보이는 줄도 같이 나갑니다:\n${hidden.map(g => `${g.name} ${g.option} ${drafts[g.key]}장`).join("\n")}\n\n출고할까요?`)) return;
    const sent = list.map(g => ({ key: g.key, raw: drafts[g.key], itemIds: g.items.map(i => i.id), quantity: Number(drafts[g.key]), label: `${g.name} ${g.option}`.trim() }));
    const qty = sent.reduce((a, r) => a + r.quantity, 0);
    const savingDate = date;
    saving.current = true;
    setBusy(true);
    const error = await shipMany(sent, savingDate);
    if (!error) {
      // 저장하는 동안 다시 고쳐 적은 값은 지우지 않음
      setDrafts(prev => {
        const n = { ...prev };
        for (const r of sent) if (n[r.key] === r.raw) delete n[r.key];
        return n;
      });
      await Promise.all([reload(), loadDay(savingDate)]);
    }
    saving.current = false;
    setBusy(false);
    setMsg(error ? { text: `출고 안 됨: ${error}`, error: true }
      : { text: `출고: ${isToday ? "" : `${dateLabel(savingDate)} `}${sent.length === 1 ? sent[0].label : `${sent.length}줄`} ${qty}장` });
  }

  async function handleCancelSale(g: StockGroup, s: SaleOut) {
    if (!confirm(`${g.name} ${g.option} 판매 ${s.quantity}장 출고를 취소할까요? 보유로 돌아갑니다.`)) return;
    const savingDate = date;
    setBusy(true);
    const error = await cancelShipments(s.ids);
    if (!error) await Promise.all([reload(), loadDay(savingDate)]);
    setBusy(false);
    setMsg(error ? { text: error, error: true } : { text: `출고 취소: ${g.name} ${g.option} ${s.quantity}장` });
  }

  // ── 협찬·거래처반품·조정 ──
  async function handleShipOut(g: StockGroup, kind: OutKind, form: ShipOutForm): Promise<string | null> {
    const { itemIds, qty, who, memo } = form;
    const label = `${g.name} ${g.option} ${qty}장`;
    const savingDate = date;
    setBusy(true);
    const error = kind === "sponsor"
      ? await shipItems(itemIds, qty, "sponsor", who, memo || undefined, savingDate)
      : await moveStock(itemIds, qty, kind, kind === "adjust" ? who : undefined, memo || undefined);
    if (error) { setBusy(false); return error; }
    await Promise.all([reload(), loadDay(savingDate)]);
    setBusy(false);
    setShipOut(null);
    setMsg({
      text: kind === "sponsor" ? `협찬 출고(${who}) ${dateLabel(savingDate)}: ${label}`
        : kind === "adjust" ? `재고 조정(${who}): ${label} 뺌`
        : `거래처반품 보냄(${who}): ${label} — 거래처가 처리해 주면 주문·입고 화면 [거래처반품·예치금] 탭에서 [처리완료]`,
    });
    return null;
  }

  async function handleCancelSponsor(g: StockGroup, s: ShipmentRow) {
    if (!confirm(`${g.name} ${g.option} — ${s.recipient ?? ""} 협찬 ${s.quantity}장을 취소할까요? 보유로 돌아갑니다.`)) return;
    const savingDate = date;
    setBusy(true);
    const error = await cancelShipment({ shipmentId: s.id });
    if (!error) await Promise.all([reload(), loadDay(savingDate)]);
    setBusy(false);
    setMsg(error ? { text: error, error: true } : { text: `협찬 취소: ${g.name} ${g.option} ${s.quantity}장` });
  }

  function renderRow(g: StockGroup) {
    const gSales = saleOuts(g.items.flatMap(i => sale.get(i.id) ?? []));
    const gSponsors = g.items.flatMap(i => sponsors.get(i.id) ?? []);
    const gMoves = g.items.flatMap(i => movedOut.get(i.id) ?? []);
    const gIn = receivedQty(g);
    return (
      <tr key={g.key} className={ws.tr}>
        <td className={ws.td + " px-2 text-black truncate"} title={g.wholesaleName ? `${g.name} (도매: ${g.wholesaleName})` : g.name}>
          {gIn > 0 && <span className="mr-1 px-1 rounded bg-sky-50 text-xs font-semibold text-sky-700" title={`${isToday ? "오늘" : "그날"} 입고 ${gIn}장`}>입고 {gIn}</span>}
          {g.name}
        </td>
        <td className={ws.td + " px-2 text-black truncate"} title={g.option}>{g.option || <span className={ws.empty}>-</span>}</td>
        <td className={ws.td + " px-2 text-gray-600 truncate"}>{g.suppliers.join(", ")}</td>
        <td className={ws.td + " px-2 " + ws.num + (g.stock > 0 ? " text-emerald-700" : " text-gray-400")}
          title={`입고 ${g.received + g.returned} · 출고 누적 ${g.shipped}${g.removed > 0 ? ` · 거래처반품·조정 ${g.removed}` : ""}`}>{g.stock}</td>
        <td className={ws.td + " border-l border-gray-200"}>
          <ShipCell label={`${g.name} ${g.option}`.trim()} value={drafts[g.key] ?? ""} stock={g.stock} busy={busy} disabled={!ready}
            onChange={v => setDrafts(prev => ({ ...prev, [g.key]: v }))} onShip={() => handleShip([g])} />
        </td>
        <td className={ws.td + " border-l border-gray-200"}>
          <div className="flex flex-wrap items-center gap-1">
            <SaleChips sales={gSales} busy={busy} onCancel={s => handleCancelSale(g, s)} />
            {gSponsors.map(s => (
              <span key={s.id} title={s.memo ?? undefined}
                className="inline-flex items-center gap-1 max-w-full pl-1.5 rounded border border-violet-200 bg-violet-50 text-xs font-semibold text-violet-800">
                <span className="truncate">협찬 {s.quantity} · {s.recipient ?? "-"}</span>
                <button type="button" disabled={busy} onClick={() => handleCancelSponsor(g, s)} aria-label={`${s.recipient ?? ""} 협찬 취소`}
                  title="이 협찬 취소 — 보유로 돌아옴" className="w-6 h-6 shrink-0 text-sm hover:text-red-700 disabled:opacity-30">×</button>
              </span>
            ))}
            {gMoves.map(m => (
              <span key={m.id} title={m.kind === "supplier_return" ? "취소는 주문·입고 화면 [거래처반품·예치금] 탭에서" : "취소는 [재고 조정] 탭에서"}
                className="px-1.5 py-1 rounded bg-gray-100 text-xs font-semibold text-gray-700">
                {m.kind === "supplier_return" ? "거래처반품" : "조정"} {m.quantity}
              </span>
            ))}
          </div>
        </td>
        <td className={ws.td}>
          <div className="flex items-center gap-1">
            {OUT_KINDS.map(k => {
              const pastOnly = !isToday && k.key !== "sponsor";
              return (
                <button key={k.key} type="button" disabled={!ready || g.stock <= 0 || pastOnly} onClick={() => setShipOut({ key: g.key, kind: k.key })}
                  title={pastOnly ? "거래처반품·조정은 오늘 날짜에서만" : g.stock <= 0 ? "보유가 없습니다" : k.title}
                  className={ws.btn + (k.key === "sponsor" ? tone.sponsor : tone.off)}>{k.label}</button>
              );
            })}
          </div>
        </td>
      </tr>
    );
  }

  const COLS = 7;
  const shipOutGroup = shipOut ? groups.find(g => g.key === shipOut.key) : undefined;

  return (
    <section className="space-y-2">
      <div className={"flex flex-wrap items-center gap-2 rounded-lg border px-2 py-1.5 " + (isToday ? "border-gray-200 bg-white" : "border-amber-300 bg-amber-50")}>
        <button type="button" onClick={() => goDate(addDays(date, -1))} aria-label="전날" className={ws.btnBar + tone.normal}>◀</button>
        <b className="min-w-[130px] text-center text-base text-black">{dateLabel(date)}</b>
        <button type="button" disabled={isToday} onClick={() => goDate(addDays(date, 1))} aria-label="다음날" className={ws.btnBar + tone.normal}>▶</button>
        <input type="date" aria-label="출고 날짜" value={date} max={today} onChange={e => goDate(e.target.value)}
          className="h-9 px-2 text-sm text-black bg-white border border-gray-300 rounded" />
        {isToday ? <span className="text-sm font-semibold text-black">오늘</span> : (
          <>
            <button type="button" onClick={() => goDate(today)} className={ws.btnBar + tone.primary}>오늘로</button>
            <span className="text-sm font-semibold text-amber-900">지난 날짜 — 여기서 적으면 이 날짜 출고로 기록됩니다</span>
          </>
        )}
        <label className="ml-auto flex items-center gap-1 text-sm text-black">
          <input type="checkbox" checked={showEmpty} onChange={e => setShowEmpty(e.target.checked)} /> 보유 0 도 보기
        </label>
        <button type="button" disabled={busy || !ready || drafted.length === 0} onClick={() => handleShip(drafted)}
          title="장수를 적은 줄 전부 출고 — 한 줄이라도 보유보다 많으면 전부 멈춤"
          className={ws.btnBar + tone.primary + " min-w-[170px] tabular-nums"}>
          {drafted.length > 0 ? `모두 출고 ${drafted.length}줄 ${draftQty}장` : "모두 출고"}
        </button>
      </div>

      <div className="overflow-auto max-h-[calc(100vh-240px)] border border-gray-300 rounded-lg">
        <table className={ws.table + " min-w-[1060px]"}>
          <colgroup>
            <col /><col className="w-[130px]" /><col className="w-[100px]" /><col className="w-[52px]" />
            <col className="w-[112px]" /><col className="w-[240px]" /><col className="w-[208px]" />
          </colgroup>
          <thead>
            <tr>
              <th className={ws.th + " text-left"}>상품명</th>
              <th className={ws.th + " text-left"}>옵션</th>
              <th className={ws.th + " text-left"}>거래처</th>
              <th className={ws.th + " text-right"} title="지금 보유 장수">보유</th>
              <th className={ws.th + " text-left border-l border-l-gray-200"}>이번 출고</th>
              <th className={ws.th + " text-left border-l border-l-gray-200"}>{isToday ? "오늘" : "그날"} 나간 것</th>
              <th className={ws.th + " text-left"}>다른 출고</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td colSpan={COLS} className="px-2 py-2 bg-emerald-50 border-b border-emerald-200 text-sm text-black">
                <b>{isToday ? "오늘" : dateLabel(date)} 나간 것</b>
                {ready && (
                  <span className="ml-2 tabular-nums">
                    {outAll.length}종 {saleQty + sponsorQty + movedQty}장 — 판매 <b>{saleQty}</b>
                    {sponsorQty > 0 && <> · 협찬 <b className="text-violet-700">{sponsorQty}</b></>}
                    {movedQty > 0 && <> · 거래처반품·조정 <b>{movedQty}</b></>}
                  </span>
                )}
              </td>
            </tr>
            {!ready ? (
              <tr><td colSpan={COLS} className="px-3 py-4 text-center text-gray-500">불러오는 중…</td></tr>
            ) : outRows.length === 0 ? (
              <tr><td colSpan={COLS} className="px-3 py-4 text-center text-gray-500">
                {outAll.length > 0 ? "검색 결과가 없습니다" : isToday ? "아직 나간 것이 없습니다 — 아래에서 장수를 적고 [출고]를 누르면 여기로 올라옵니다" : "이 날 나간 것이 없습니다"}
              </td></tr>
            ) : outRows.map(renderRow)}
            {ready && inAll.length > 0 && (
              <>
                <tr>
                  <td colSpan={COLS} className="px-2 py-2 bg-sky-50 border-y border-sky-200 text-sm text-black">
                    <b>{isToday ? "오늘" : dateLabel(date)} 들어온 것</b>
                    <span className="ml-2 text-gray-600 tabular-nums">{inAll.length}종 {inQty}장 — 아직 안 나감 (입고는 주문·입고 화면에서)</span>
                  </td>
                </tr>
                {inRows.length === 0
                  ? <tr><td colSpan={COLS} className="px-3 py-4 text-center text-gray-500">검색 결과가 없습니다</td></tr>
                  : inRows.map(renderRow)}
              </>
            )}
            <tr>
              <td colSpan={COLS} className="px-2 py-2 bg-gray-50 border-y border-gray-200 text-sm text-black">
                <b>보유 중</b> <span className="text-gray-600">{stockRows.length}종 — {isToday ? "오늘" : "이 날"} 안 나간 것</span>
              </td>
            </tr>
            {ready && (stockRows.length === 0 ? (
              <tr><td colSpan={COLS} className="px-3 py-4 text-center text-gray-500">{search ? "검색 결과가 없습니다" : "보유 중인 물건이 없습니다"}</td></tr>
            ) : stockRows.map(renderRow))}
          </tbody>
        </table>
      </div>

      {shipOut && shipOutGroup && (
        <ShipOutDialog key={`${shipOut.key}-${shipOut.kind}`} group={shipOutGroup} kind={shipOut.kind} busy={busy}
          dateLabel={isToday ? undefined : dateLabel(date)}
          onClose={() => setShipOut(null)} onSubmit={form => handleShipOut(shipOutGroup, shipOut.kind, form)} />
      )}
    </section>
  );
}
