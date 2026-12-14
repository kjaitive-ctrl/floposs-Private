"use client";

// 거래처반품·예치금 탭 — 주문·입고 화면 (12-14: 거래처와 돈이 오가는 일은 주문·입고 쪽으로).
//   물건을 빼서 보내는 건 출고·재고 화면 [거래처반품] (보유에서 빠짐) → 여기 "처리 대기"에 생김
//   → 거래처가 처리해 주면 영수증 금액으로 [처리완료] = 그 거래처 예치금 + / 거절하면 [반려] = 보유로 돌아옴 (마이그 273).
import { useMemo, useState } from "react";
import { ws } from "@/common/workSheet";
import { formatComma, parseDigits } from "@/lib/format";
import { type OrderItem, updateStockMove } from "@/lib/purchaseOrder";
import type { StockMoveRow } from "@/lib/shipping";
import MoveTable, { moveItemName } from "@/components/shipping/MoveTable";

export default function SupplierReturnsPanel({ items, moves, deposits, reload, setMsg }: {
  items: OrderItem[];
  moves: StockMoveRow[];
  deposits: { counterparty_id: string; name: string; balance: number }[];
  reload: () => Promise<void>;
  setMsg: (m: { text: string; error?: boolean } | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [amountDrafts, setAmountDrafts] = useState<Record<string, number | undefined>>({});
  // 최근 30일 기준 — 화면을 연 시각 기준으로 고정
  const [monthAgo] = useState(() => new Date(Date.now() - 30 * 86400000).toISOString());
  const itemById = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);

  const waiting = moves.filter(m => m.kind === "supplier_return" && m.status === "sent");
  const closedRecent = moves.filter(m => m.kind === "supplier_return" && (m.status === "done" || m.status === "rejected")
    && ((m.done_at ?? m.closed_at ?? "") >= monthAgo));
  const depositTotal = deposits.reduce((a, d) => a + d.balance, 0);

  async function run(task: () => Promise<string | null>, ok: string) {
    setBusy(true);
    setMsg(null);
    const error = await task();
    if (!error) await reload();
    setBusy(false);
    setMsg(error ? { text: error, error: true } : { text: ok });
  }

  function moveAction(m: StockMoveRow, action: "done" | "undone" | "rejected" | "cancel") {
    const item = itemById.get(m.item_id);
    const name = `${moveItemName(item)} ${item?.variant_label ?? ""} ${m.quantity}장`;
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

  const smallBtn = "h-8 px-2 text-[13px] rounded border disabled:opacity-30";
  return (
    <div className="space-y-6">
      {/* 거래처별 예치금 — DB 뷰가 계산 */}
      <section className="space-y-2">
        <h2 className="text-sm font-bold text-black">
          거래처 예치금 (맡겨둔 돈) <span className="font-normal text-gray-500">합계 {formatComma(depositTotal)}원 — 거래처 영수증 보고 이체에서 직접 빼세요 (상품매입 칸 에누리)</span>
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

      <MoveTable title={`거래처 반품 처리 대기 ${waiting.length}건`} rows={waiting} itemById={itemById}
        empty="처리 대기 중인 반품이 없습니다 — 출고·재고 화면에서 [거래처반품]으로 보내면 여기에 생깁니다"
        amountCell={m => (
          <input aria-label="처리 금액" inputMode="numeric"
            value={formatComma(amountDrafts[m.id] ?? m.expected_amount ?? 0)}
            onFocus={e => e.target.select()}
            onChange={e => { const v = parseDigits(e.target.value); setAmountDrafts(prev => ({ ...prev, [m.id]: v ? Number(v) : 0 })); }}
            title={`예상액 ${formatComma(m.expected_amount ?? 0)}원 (단가×수량×1.1) — 거래처 영수증 금액으로 고치세요`}
            className={ws.input + " text-right"} />
        )}
        actions={m => (
          <>
            <button type="button" disabled={busy} onClick={() => moveAction(m, "done")}
              title="거래처가 반품을 처리해 줌 — 이 금액이 그 거래처 예치금이 됩니다"
              className="h-8 px-2 text-[13px] font-medium rounded bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-30">처리완료</button>
            <button type="button" disabled={busy} onClick={() => moveAction(m, "rejected")}
              title="거래처가 거절 — 물건이 보유로 돌아옵니다"
              className={smallBtn + " border-red-300 text-red-600 bg-white hover:bg-red-50"}>반려</button>
            <button type="button" disabled={busy} onClick={() => moveAction(m, "cancel")}
              title="잘못 적음 — 기록 취소, 보유로 돌아옵니다"
              className={smallBtn + " border-gray-300 text-gray-600 bg-white hover:bg-gray-50"}>취소</button>
          </>
        )} />

      <MoveTable title={`최근 30일 처리완료·반려 ${closedRecent.length}건`} rows={closedRecent} itemById={itemById} muted
        empty="최근 처리된 반품이 없습니다"
        amountCell={m => m.status === "done"
          ? <span className="block px-2 text-right tabular-nums">{formatComma(m.amount ?? 0)}</span>
          : <span className="block px-2 text-right text-red-600">반려</span>}
        actions={m => m.status === "done" ? (
          <button type="button" disabled={busy} onClick={() => moveAction(m, "undone")}
            className={smallBtn + " border-gray-300 text-gray-600 bg-white hover:bg-gray-50"}>되돌리기</button>
        ) : null} />
      <p className="text-xs text-gray-600">
        불량·오배송을 거래처에 돌려보낼 때: 출고·재고 화면에서 그 상품 줄 [거래처반품] → 여기서 처리.
      </p>
    </div>
  );
}
