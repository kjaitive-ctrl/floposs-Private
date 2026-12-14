"use client";

// 거래처반품·재고조정 기록 표 (마이그 273) — 칸 폭 고정.
// 거래처반품 처리(예치금)는 주문·입고 화면, 재고 조정은 출고·재고 화면에서 같이 씀 (12-14 화면 나눔)
import type { ReactNode } from "react";
import { ws } from "@/common/workSheet";
import { formatComma } from "@/lib/format";
import { kstMonthDay } from "@/lib/kst";
import type { OrderItem } from "@/lib/purchaseOrder";
import type { StockMoveRow } from "@/lib/shipping";

const TH = ws.th;

export function moveItemName(item: OrderItem | undefined) {
  return item ? (item.product_name || item.wholesale_name || "(이름 없음)") : "(지워진 줄)";
}

export default function MoveTable({ title, rows, itemById, amountCell, amountHeader, actions, empty, muted }: {
  title: string; rows: StockMoveRow[]; itemById: Map<string, OrderItem>;
  amountCell: (m: StockMoveRow) => ReactNode; amountHeader?: string;
  actions: (m: StockMoveRow) => ReactNode; empty: string; muted?: boolean;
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
                  <td className="px-2 py-1.5 truncate">{moveItemName(item)}</td>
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
