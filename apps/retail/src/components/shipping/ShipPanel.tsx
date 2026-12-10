"use client";

// 출고 탭 (12-10 사장: "오늘 뭘 나갔는지 못 보겠고 수정도 안 된다") — 날짜별.
//   위 = 그날 나간 것 (보유 0 이어도 보임), 아래 = 보유 중이고 그날 안 나간 것.
//   판매 = 칸에 적으면 바로 저장, 그날 합계를 적은 숫자로 맞춤. 협찬·거래처반품·조정 = 버튼 → 창.
//   지난 날짜도 그날 기록으로 적고 고침 (po_ship_day / po_ship_on, 마이그 283). 거래처반품·조정은 오늘만.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ws, tone } from "@/common/workSheet";
import { parseDigits } from "@/lib/format";
import { cancelShipment, moveStock, shipItems, shipOnDate } from "@/lib/purchaseOrder";
import { type ShipmentRow, type StockGroup, type StockMoveRow, loadShipments, matchesSearch } from "@/lib/shipping";
import ShipOutDialog, { type OutKind, type ShipOutForm, OUT_KINDS } from "@/components/shipping/ShipOutDialog";
import { isEnter, kstDate, todayKst } from "@/lib/kst";

function addDays(date: string, n: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const dayStartIso = (date: string) => new Date(`${date}T00:00:00+09:00`).toISOString();
function dateLabel(date: string) {
  return new Date(`${date}T00:00:00+09:00`).toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul", month: "long", day: "numeric", weekday: "short" });
}

export default function ShipPanel({ tenantId, groups, moves, reload, setMsg, search }: {
  tenantId: string;
  groups: StockGroup[];
  moves: StockMoveRow[];
  reload: () => Promise<void>;
  setMsg: (m: { text: string; error?: boolean } | null) => void;
  search: string;
}) {
  const [date, setDate] = useState(todayKst);
  const dateRef = useRef(date);                 // 저장·불러오기가 끝났을 때 아직 그 날짜를 보는지
  const [day, setDay] = useState<{ date: string; list: ShipmentRow[] } | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});   // "날짜|묶음"
  const [savedKey, setSavedKey] = useState<string | null>(null);
  const [showEmpty, setShowEmpty] = useState(false);
  const [shipOut, setShipOut] = useState<{ key: string; kind: OutKind } | null>(null);
  const [busy, setBusy] = useState(false);
  // 저장은 한 번에 하나씩 차례로 — 여러 칸을 연달아 적어도 칸을 잠그지 않음
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const pending = useRef(new Map<string, number>());

  const today = todayKst();
  const isToday = date === today;
  const ready = day?.date === date;

  const loadDay = useCallback(async (d: string) => {
    const r = await loadShipments(tenantId, dayStartIso(d), dayStartIso(addDays(d, 1)));
    if (dateRef.current !== d) return;
    if (r.error) { setMsg({ text: `출고 기록 불러오기 실패: ${r.error}`, error: true }); return; }
    setDay({ date: d, list: r.list });
  }, [tenantId, setMsg]);

  useEffect(() => {
    (async () => { await loadDay(date); })();
  }, [loadDay, date]);

  function goDate(d: string) {
    if (!d || d > todayKst()) return;
    dateRef.current = d;
    setDate(d);
    setShipOut(null);
  }

  // 줄별 그날 판매 장수·협찬 기록·거래처반품·조정
  const { sale, sponsors, movedOut } = useMemo(() => {
    const sale = new Map<string, number>();
    const sponsors = new Map<string, ShipmentRow[]>();
    for (const s of ready ? day.list : []) {
      if (s.cancelled_at) continue;
      if (s.kind === "sponsor") sponsors.set(s.item_id, [...(sponsors.get(s.item_id) ?? []), s]);
      else sale.set(s.item_id, (sale.get(s.item_id) ?? 0) + s.quantity);
    }
    const movedOut = new Map<string, StockMoveRow[]>();
    for (const m of moves) {
      if (m.status === "cancelled" || m.status === "rejected" || kstDate(m.moved_at) !== date) continue;
      movedOut.set(m.item_id, [...(movedOut.get(m.item_id) ?? []), m]);
    }
    return { sale, sponsors, movedOut };
  }, [day, ready, moves, date]);

  const saleOf = (g: StockGroup) => g.items.reduce((a, i) => a + (sale.get(i.id) ?? 0), 0);
  const wentOut = (g: StockGroup) => g.items.some(i => sale.has(i.id) || sponsors.has(i.id) || movedOut.has(i.id));
  const outAll = groups.filter(wentOut);
  const outRows = outAll.filter(g => matchesSearch(g, search));
  const stockRows = groups.filter(g => !wentOut(g) && (showEmpty || g.stock > 0)
    && g.items.some(i => kstDate(i.created_at) <= date) && matchesSearch(g, search));
  const sum = (lists: Iterable<{ quantity: number }[]>) => Array.from(lists).flat().reduce((a, x) => a + x.quantity, 0);
  const saleQty = Array.from(sale.values()).reduce((a, q) => a + q, 0);
  const sponsorQty = sum(sponsors.values());
  const movedQty = sum(movedOut.values());

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = queue.current.then(task);
    queue.current = next.catch(() => undefined);
    return next;
  }

  // ── 판매 칸 ──
  function commitSale(g: StockGroup) {
    const key = `${date}|${g.key}`;
    const raw = drafts[key];
    if (raw === undefined) return;
    // 저장하는 동안 다시 고쳐 적은 값은 지우지 않음
    const dropDraft = () => setDrafts(prev => {
      if (prev[key] !== raw) return prev;
      const n = { ...prev }; delete n[key]; return n;
    });
    const cur = saleOf(g);
    const value = Number(raw || "0");
    if (value === cur && !pending.current.get(key)) { dropDraft(); return; }
    if (value > cur + g.stock) {
      dropDraft();
      setMsg({ text: `${g.name} ${g.option}: 최대 ${cur + g.stock}장 (보유 ${g.stock})`, error: true });
      return;
    }
    const savingDate = date;
    pending.current.set(key, (pending.current.get(key) ?? 0) + 1);
    enqueue(async () => {
      const error = await shipOnDate(g.items.map(i => i.id), value, savingDate);
      if (error) setMsg({ text: `저장 안 됨 — ${g.name} ${g.option}: ${error}`, error: true });
      else {
        await Promise.all([reload(), loadDay(savingDate)]);
        setSavedKey(key);
        setMsg({ text: `저장됨: ${dateLabel(savingDate)} 판매 ${value}장 — ${g.name} ${g.option}` });
      }
      pending.current.set(key, (pending.current.get(key) ?? 1) - 1);
      dropDraft();
    });
  }

  // ── 협찬·거래처반품·조정 ──
  function handleShipOut(g: StockGroup, kind: OutKind, form: ShipOutForm): Promise<string | null> {
    const { itemIds, qty, who, memo } = form;
    const label = `${g.name} ${g.option} ${qty}장`;
    const savingDate = date;
    setBusy(true);
    return enqueue(async () => {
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
          : `거래처반품 보냄(${who}): ${label} — 거래처가 처리해 주면 [거래처반품·조정] 탭에서 [처리완료]`,
      });
      return null;
    });
  }

  function handleCancelSponsor(g: StockGroup, s: ShipmentRow) {
    if (!confirm(`${g.name} ${g.option} — ${s.recipient ?? ""} 협찬 ${s.quantity}장을 취소할까요? 보유로 돌아갑니다.`)) return;
    const savingDate = date;
    setBusy(true);
    enqueue(async () => {
      const error = await cancelShipment({ shipmentId: s.id });
      if (!error) await Promise.all([reload(), loadDay(savingDate)]);
      setBusy(false);
      setMsg(error ? { text: error, error: true } : { text: `협찬 취소: ${g.name} ${g.option} ${s.quantity}장` });
    });
  }

  function renderRow(g: StockGroup) {
    const key = `${date}|${g.key}`;
    const cur = saleOf(g);
    const value = drafts[key] ?? (cur ? String(cur) : "");
    const gSponsors = g.items.flatMap(i => sponsors.get(i.id) ?? []);
    const gMoves = g.items.flatMap(i => movedOut.get(i.id) ?? []);
    return (
      <tr key={g.key} className={ws.tr}>
        <td className={ws.td + " px-2 text-black truncate"} title={g.wholesaleName ? `${g.name} (도매: ${g.wholesaleName})` : g.name}>{g.name}</td>
        <td className={ws.td + " px-2 text-black truncate"} title={g.option}>{g.option || <span className={ws.empty}>-</span>}</td>
        <td className={ws.td + " px-2 text-gray-600 truncate"}>{g.suppliers.join(", ")}</td>
        <td className={ws.td + " px-2 " + ws.num + (g.stock > 0 ? " text-emerald-700" : " text-gray-400")}
          title={`입고 ${g.received + g.returned} · 출고 누적 ${g.shipped}${g.removed > 0 ? ` · 거래처반품·조정 ${g.removed}` : ""}`}>{g.stock}</td>
        <td className={ws.td + " border-l border-gray-200"}>
          <div className="flex items-center gap-1">
            <input aria-label={`${g.name} ${g.option} ${dateLabel(date)} 판매`} inputMode="numeric" value={value} placeholder="-" autoComplete="off"
              disabled={!ready || (g.stock <= 0 && cur === 0)}
              title={`${dateLabel(date)}에 판매로 나간 장수 — 최대 ${cur + g.stock}장. 줄이면 보유로 돌아옴`}
              onFocus={e => e.target.select()}
              onChange={e => { const v = parseDigits(e.target.value); setSavedKey(null); setDrafts(prev => ({ ...prev, [key]: v })); }}
              onKeyDown={e => { if (isEnter(e)) e.currentTarget.blur(); }}
              onBlur={() => commitSale(g)}
              className={ws.inputNum.replace("w-full", "w-14 shrink-0") + " disabled:bg-gray-50"} />
            {savedKey === key && <span className="text-xs font-semibold text-emerald-700 whitespace-nowrap">저장됨</span>}
          </div>
        </td>
        <td className={ws.td + " border-l border-gray-200"}>
          <div className="flex flex-wrap items-center gap-1">
            {gSponsors.map(s => (
              <span key={s.id} title={s.memo ?? undefined}
                className="inline-flex items-center gap-1 max-w-full pl-1.5 rounded border border-violet-200 bg-violet-50 text-xs font-semibold text-violet-800">
                <span className="truncate">협찬 {s.quantity} · {s.recipient ?? "-"}</span>
                <button type="button" disabled={busy} onClick={() => handleCancelSponsor(g, s)} aria-label={`${s.recipient ?? ""} 협찬 취소`}
                  title="이 협찬 취소 — 보유로 돌아옴" className="w-6 h-6 shrink-0 text-sm hover:text-red-700 disabled:opacity-30">×</button>
              </span>
            ))}
            {gMoves.map(m => (
              <span key={m.id} title="취소는 [거래처반품·조정] 탭에서"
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
                  title={pastOnly ? "거래처반품·조정은 오늘 날짜에서만" : g.stock <= 0 ? "보유가 없습니다 — 판매로 적은 장수를 먼저 줄이세요" : k.title}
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
      </div>

      <div className="overflow-auto max-h-[calc(100vh-240px)] border border-gray-300 rounded-lg">
        <table className={ws.table + " min-w-[1060px]"}>
          <colgroup>
            <col /><col className="w-[140px]" /><col className="w-[110px]" /><col className="w-[52px]" />
            <col className="w-[116px]" /><col className="w-[200px]" /><col className="w-[208px]" />
          </colgroup>
          <thead>
            <tr>
              <th className={ws.th + " text-left"}>상품명</th>
              <th className={ws.th + " text-left"}>옵션</th>
              <th className={ws.th + " text-left"}>거래처</th>
              <th className={ws.th + " text-right"} title="지금 보유 장수">보유</th>
              <th className={ws.th + " text-left border-l border-l-gray-200"}>{isToday ? "오늘 판매" : "그날 판매"}</th>
              <th className={ws.th + " text-left border-l border-l-gray-200"}>협찬·기타 나간 것</th>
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
                {outAll.length > 0 ? "검색 결과가 없습니다" : isToday ? "아직 나간 것이 없습니다 — 아래에서 판매 장수를 적으면 여기로 올라옵니다" : "이 날 나간 것이 없습니다"}
              </td></tr>
            ) : outRows.map(renderRow)}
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
