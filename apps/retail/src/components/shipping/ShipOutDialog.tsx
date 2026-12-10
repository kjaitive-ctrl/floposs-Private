"use client";

// 출고 탭 [협찬]·[거래처반품]·[조정] 창 (12-10) — 판매는 표의 "오늘 판매" 칸, 나머지는 여기서 장수만큼.
//   예: 3장 중 판매 2 는 칸에 적고, 협찬 1 은 이 창에서. 저장은 ShipPanel 이 함.
import { useEffect, useState, type FormEvent } from "react";
import { ws, tone } from "@/common/workSheet";
import { parseDigits } from "@/lib/format";
import { type StockGroup, itemsByCounterparty } from "@/lib/shipping";

export type OutKind = "sponsor" | "supplier_return" | "adjust";
export const OUT_KINDS: { key: OutKind; label: string; title: string }[] = [
  { key: "sponsor", label: "협찬", title: "유튜버 등에게 보냄 — 장수와 받는 사람을 적는 창이 열립니다" },
  { key: "supplier_return", label: "거래처반품", title: "거래처로 돌려보냄 — 재고에서 바로 빠지고, 거래처가 처리해 주면 예치금" },
  { key: "adjust", label: "조정", title: "분실·불량폐기·실사 부족 등으로 재고에서 뺌" },
];
const SUBMIT: Record<OutKind, string> = { sponsor: "협찬 출고", supplier_return: "반품 보냄", adjust: "재고에서 빼기" };

export interface ShipOutForm {
  itemIds: string[];
  qty: number;
  who: string;    // 협찬 = 받는 사람, 조정 = 사유, 거래처반품 = 거래처 이름
  memo: string;
}

export default function ShipOutDialog({ group, kind, busy, dateLabel, onClose, onSubmit }: {
  group: StockGroup;
  kind: OutKind;
  busy: boolean;
  dateLabel?: string;   // 지난 날짜로 기록할 때만
  onClose: () => void;
  onSubmit: (form: ShipOutForm) => Promise<string | null>;   // 오류 문구, 성공이면 null
}) {
  const [qty, setQty] = useState("1");
  const [who, setWho] = useState("");
  const [memo, setMemo] = useState("");
  const [cpKey, setCpKey] = useState("");
  const [err, setErr] = useState<string | null>(null);

  // 거래처반품은 그 거래처에서 산 줄에서만 — 거래처가 여럿이면 고른 거래처 줄만
  const cps = itemsByCounterparty(group).filter(c => c.stock > 0);
  const cp = cps.length === 1 ? cps[0] : cps.find(c => (c.counterpartyId ?? "-") === cpKey);
  const max = kind === "supplier_return" && cp ? cp.stock : group.stock;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (kind === "supplier_return" && !cp) { setErr("반품할 거래처를 골라 주세요"); return; }
    const n = Number(qty || "0");
    if (n <= 0 || n > max) { setErr(max > 0 ? `수량은 1~${max}장` : "보유가 없습니다"); return; }
    if (kind === "sponsor" && !who.trim()) { setErr("받는 사람(유튜버명)을 적어 주세요"); return; }
    if (kind === "adjust" && !who.trim()) { setErr("조정 사유를 적어 주세요 (분실·불량폐기·실사 등)"); return; }
    setErr(null);
    const source = kind === "supplier_return" && cp ? cp.items : group.items;
    const error = await onSubmit({
      itemIds: source.map(i => i.id),
      qty: n,
      who: kind === "supplier_return" ? cp?.name ?? "" : who.trim(),
      memo: memo.trim(),
    });
    if (error) setErr(error);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30" onClick={() => !busy && onClose()}>
      <form role="dialog" aria-modal="true" aria-label={SUBMIT[kind]} onSubmit={submit} onClick={e => e.stopPropagation()}
        className="w-[400px] rounded-lg bg-white p-4 shadow-xl">
        <div className="text-base font-bold text-black">{SUBMIT[kind]}</div>
        <div className="mt-1 text-sm text-gray-700">{group.name} {group.option} · 보유 {group.stock}장</div>
        {dateLabel && <div className="mt-1 text-sm font-semibold text-amber-800">{dateLabel} 출고로 기록됩니다</div>}
        <div className="mt-3 grid grid-cols-[80px_1fr] items-center gap-2 text-sm text-gray-800">
          {kind === "supplier_return" && (
            <>
              <label htmlFor="ship-out-cp">거래처</label>
              {cps.length <= 1 ? <span className="text-black">{cps[0]?.name ?? "-"}</span> : (
                <select id="ship-out-cp" value={cpKey} onChange={e => setCpKey(e.target.value)} className={ws.input}>
                  <option value="">거래처 선택</option>
                  {cps.map(c => <option key={c.counterpartyId ?? "-"} value={c.counterpartyId ?? "-"}>{c.name} (보유 {c.stock})</option>)}
                </select>
              )}
            </>
          )}
          <label htmlFor="ship-out-qty">수량</label>
          <div className="flex items-center gap-2">
            <input id="ship-out-qty" value={qty} inputMode="numeric" autoFocus autoComplete="off" onFocus={e => e.target.select()}
              onChange={e => setQty(parseDigits(e.target.value))} className={ws.inputNum.replace("w-full", "w-20")} />
            <span className="text-xs text-gray-600">최대 {max}장</span>
          </div>
          {kind !== "supplier_return" && (
            <>
              <label htmlFor="ship-out-who">{kind === "sponsor" ? "받는 사람" : "사유"}</label>
              <input id="ship-out-who" value={who} onChange={e => setWho(e.target.value)}
                placeholder={kind === "sponsor" ? "유튜버명" : "분실·불량폐기·실사"} className={ws.input} />
            </>
          )}
          <label htmlFor="ship-out-memo">메모</label>
          <input id="ship-out-memo" value={memo} onChange={e => setMemo(e.target.value)} placeholder="선택" className={ws.input} />
        </div>
        {err && <div role="alert" className="mt-2 text-sm font-medium text-red-700">{err}</div>}
        <div className="mt-3 flex justify-end gap-2">
          <button type="button" disabled={busy} onClick={onClose} className={ws.btn + tone.off}>닫기</button>
          <button type="submit" disabled={busy} className={ws.btn + tone.primary}>{busy ? "저장 중…" : SUBMIT[kind]}</button>
        </div>
      </form>
    </div>
  );
}
