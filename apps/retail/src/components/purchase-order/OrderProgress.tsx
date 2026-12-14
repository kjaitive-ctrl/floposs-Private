"use client";

// 주문 탭 진행 칸 (읽기 전용) — 입고·재주문·미송·출고·보유 + 처리 필요(→ 입고 탭). (12-08 정리: OrderSheet 에서 떼어냄)
import { ws } from "@/common/workSheet";
import { type OrderItem, stockOf } from "@/lib/purchaseOrder";

// 진행 칸 (읽기 전용) — 입고·재주문은 같은 화면 [입고] 탭, 출고는 출고·재고 화면. 여기선 결과만.
export default function OrderProgress({ item, createdDate, today, rest, isHold, isMisong, onOpenReceive }: {
  item: OrderItem; createdDate: string; today: string; rest: number; isHold: boolean; isMisong: boolean;
  onOpenReceive?: () => void;
}) {
  if (isHold) return <span className={"block px-2 " + ws.empty}>-</span>;
  const received = item.received_quantity ?? 0;
  const reordered = item.reordered_quantity ?? 0;
  const shipped = item.shipped_quantity ?? 0;
  const stock = stockOf(item);
  const parts: { text: string; cls: string; title?: string }[] = [];
  if (received > 0) parts.push({ text: `입고 ${received}`, cls: rest === 0 ? "text-emerald-800" : "text-black" });
  if (reordered > 0) parts.push({ text: `재주문 ${reordered}`, cls: "text-gray-700", title: "남은 수량을 다른 날 새 줄로 다시 주문함" });
  if (isMisong && rest > 0) parts.push({ text: `미송 ${rest}`, cls: "text-violet-700", title: "입금하고 기다리는 중 — [입고] 탭 미송 목록" });
  if (shipped > 0) parts.push({ text: `출고 ${shipped}`, cls: "text-gray-700" });
  if (stock > 0 && !item.is_sample_request) parts.push({ text: `보유 ${stock}`, cls: "text-emerald-700" });
  const pending = createdDate < today && rest > 0 && !item.held_at;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-1 text-xs font-semibold tabular-nums">
      {parts.map(p => <span key={p.text} className={p.cls} title={p.title}>{p.text}</span>)}
      {pending && (
        <button type="button" onClick={() => onOpenReceive?.()} title="[입고] 탭에서 남은 수량을 재주문·미송·주문 안 함·품절 중 처리하세요"
          className="text-orange-700 underline underline-offset-2">처리 필요 {rest}</button>
      )}
      {parts.length === 0 && !pending && <span className={ws.empty}>-</span>}
    </div>
  );
}
