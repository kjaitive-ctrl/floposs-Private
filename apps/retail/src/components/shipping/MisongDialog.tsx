"use client";

// [미송] 창 (마이그 280) — 안 들어온 수량을 먼저 결제하고 기다림.
//   수량(기본 남은 수량) · 단가(기본 주문 단가) · 결제일(기본 오늘) → po_misong
//   → 결제일 상품매입 칸에 더해짐 (대량이체 엑셀에 포함). 금액은 DB 가 계산해서 돌려줌.
import { useState } from "react";
import { ws, tone } from "@/common/workSheet";
import { formatComma, parseDigits } from "@/lib/format";
import { type OrderItem, misongItem, remainingOf } from "@/lib/purchaseOrder";
import { todayKst } from "@/lib/kst";

export default function MisongDialog({ item, name, onClose, onDone }: {
  item: OrderItem;
  name: string;
  onClose: () => void;
  onDone: (text: string) => void;
}) {
  const rest = remainingOf(item);
  const [qty, setQty] = useState(String(rest));
  const [price, setPrice] = useState(item.unit_price == null ? "" : String(item.unit_price));
  const [payOn, setPayOn] = useState(todayKst());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const isCash = item.payment_method === "cash";
  const isSample = !!item.is_sample_request;

  async function save() {
    const q = Number(qty || "0");
    const p = Number(price || "0");
    if (q <= 0 || q > rest) { setErr(`수량은 1~${rest}장`); return; }
    if (!isCash && !isSample && p <= 0) { setErr("단가를 적어 주세요"); return; }
    if (!payOn) { setErr("결제일을 골라 주세요"); return; }
    setBusy(true);
    setErr(null);
    const res = await misongItem(item.id, q, p, payOn);
    setBusy(false);
    if (res.error) { setErr(res.error); return; }
    const money = isCash || isSample ? "" : ` · ${payOn.slice(5).replace("-", "/")} 상품매입 +${formatComma(res.amount)}원`;
    onDone(`미송: ${name} ${q}장${money}`);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30" onClick={() => !busy && onClose()}>
      <div className="w-[400px] rounded-lg bg-white p-4 shadow-xl" onClick={e => e.stopPropagation()}>
        <div className="text-base font-bold text-black">미송 — 먼저 결제하고 기다림</div>
        <div className="mt-1 text-sm text-gray-700">{name} {item.variant_label ?? ""} · 남은 {rest}장</div>
        <div className="mt-3 grid grid-cols-[70px_1fr] items-center gap-2 text-sm text-gray-800">
          <label htmlFor="misong-qty">수량</label>
          <input id="misong-qty" value={qty} inputMode="numeric" autoFocus onFocus={e => e.target.select()}
            onChange={e => setQty(parseDigits(e.target.value))} className={ws.inputNum.replace("w-full", "w-20")} />
          <label htmlFor="misong-price">단가</label>
          <div className="flex items-center gap-2">
            <input id="misong-price" value={price} inputMode="numeric" onFocus={e => e.target.select()}
              onChange={e => setPrice(parseDigits(e.target.value))} className={ws.inputNum.replace("w-full", "w-28")} />
            <span className="text-xs text-gray-500">부가세 전 (금액 = ×1.1, 10원 버림)</span>
          </div>
          <label htmlFor="misong-pay">결제일</label>
          <input id="misong-pay" type="date" value={payOn} onChange={e => setPayOn(e.target.value)}
            className="h-8 w-40 rounded border border-gray-300 px-2 text-sm text-black" />
        </div>
        <div className="mt-2 text-xs text-gray-600">
          {isCash ? "대납 줄 — 상품매입 칸에는 안 들어갑니다." : isSample ? "샘플요청 줄 — 상품매입 칸에는 안 들어갑니다." :
            "결제일 상품매입 칸에 더해져 대량이체에 포함됩니다. 나중에 들어오면 입고 칸만 적으면 되고, 그 수량은 다시 결제되지 않습니다."}
        </div>
        {err && <div role="alert" className="mt-2 text-sm font-medium text-red-700">{err}</div>}
        <div className="mt-3 flex justify-end gap-2">
          <button type="button" disabled={busy} onClick={onClose} className={ws.btn + tone.off}>닫기</button>
          <button type="button" disabled={busy} onClick={save} className={ws.btn + tone.normal}>{busy ? "저장 중…" : "미송 등록"}</button>
        </div>
      </div>
    </div>
  );
}
