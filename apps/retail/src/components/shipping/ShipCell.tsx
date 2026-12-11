"use client";

// 출고 칸 (12-11 사장: "1 쓰고 출고!, 적은 것 모두 출고") — 출고 탭·입고 탭이 같이 씀.
//   칸 = 이번에 내보낼 장수. 적기만 해서는 저장 안 되고 [출고] 를 눌러야 나감. 또 나가면 또 적고 또 누름.
//   Enter = 다음 줄 출고 칸으로 (여러 줄 적고 [모두 출고]).
import { ws, tone } from "@/common/workSheet";
import { parseDigits } from "@/lib/format";
import { isEnter } from "@/lib/kst";
import type { SaleOut } from "@/lib/shipping";

export function ShipCell({ label, value, stock, busy, disabled, onChange, onShip }: {
  label: string;
  value: string;
  stock: number;
  busy: boolean;
  disabled?: boolean;
  onChange: (v: string) => void;
  onShip: () => void;
}) {
  const qty = Number(value || "0");
  const over = qty > stock;
  return (
    <div className="flex items-center gap-1">
      <input data-ship-input aria-label={`${label} 이번 출고`} inputMode="numeric" value={value} placeholder="-" autoComplete="off"
        disabled={disabled || (stock <= 0 && !value)}
        title={over ? `보유 ${stock}장보다 많습니다` : `이번에 내보낼 장수 (보유 ${stock}) — [출고]를 눌러야 나갑니다`}
        onFocus={e => e.target.select()}
        onChange={e => onChange(parseDigits(e.target.value))}
        onKeyDown={e => {
          if (!isEnter(e)) return;
          e.preventDefault();
          const all = Array.from(document.querySelectorAll<HTMLInputElement>("input[data-ship-input]:not(:disabled)"));
          all[all.indexOf(e.currentTarget) + 1]?.focus();
        }}
        className={ws.inputNum.replace("w-full", "w-12 shrink-0") + " disabled:bg-gray-50" + (over ? " !border-red-500 !text-red-700" : "")} />
      <button type="button" disabled={busy || disabled || qty <= 0} onClick={onShip} aria-label={`${label} 출고`}
        className={ws.btn + (qty > 0 ? tone.primary : tone.off)}>출고</button>
    </div>
  );
}

// 나간 판매 한 건씩 — × 로 취소
export function SaleChips({ sales, busy, onCancel }: { sales: SaleOut[]; busy: boolean; onCancel: (s: SaleOut) => void }) {
  return sales.map(s => (
    <span key={s.ids[0]} title={`${s.time} 출고`}
      className="inline-flex items-center pl-1.5 rounded border border-emerald-200 bg-emerald-50 text-xs font-semibold text-emerald-800 whitespace-nowrap">
      판매 {s.quantity}
      <button type="button" disabled={busy} onClick={() => onCancel(s)} aria-label={`판매 ${s.quantity}장 취소`}
        title="이 출고 취소 — 보유로 돌아옴" className="w-6 h-6 shrink-0 text-sm hover:text-red-700 disabled:opacity-30">×</button>
    </span>
  ));
}
