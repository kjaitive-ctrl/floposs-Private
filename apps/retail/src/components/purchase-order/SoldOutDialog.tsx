"use client";

// 거래처 품절 창 (마이그 274/277) — 주문 탭·입고 탭 공용.
// 범위: 이 줄만 / 이 컬러 품절 / 상품 전체 품절. 품절 줄 = 끝난 줄(남은 수량은 더 안 기다림, 이미지에서 빠짐).
import { useState } from "react";
import { ws, tone } from "@/common/workSheet";
import { type OrderItem, type OrderProduct, type SoldOutScope, markSoldOut, remainingOf } from "@/lib/purchaseOrder";

export interface SoldOutResult {
  scope: SoldOutScope;
  lineIds: string[];
  skusMarked: number;
  zigzagOrderNos: string[];
}

export default function SoldOutDialog({ item, items, products, onClose, onDone }: {
  item: OrderItem;
  items: OrderItem[];
  products: OrderProduct[];
  onClose: () => void;
  onDone: (res: SoldOutResult) => void;
}) {
  const [includeWaiting, setIncludeWaiting] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const product = products.find(p => p.id === item.product_id);
  const variant = product?.variants.find(v => v.id === item.variant_id);
  const received = item.received_quantity ?? 0;

  // 같은 범위의 다른 기다리는 줄 수 (DB 함수와 같은 조건: 남은 수량 있고, 품절·보류 아님)
  function waitingInScope(scope: SoldOutScope): number {
    const color = variant?.color ?? null;
    const colorSkus = new Set((product?.variants ?? []).filter(v => (v.color ?? null) === color).map(v => v.id));
    return items.filter(i => {
      if (i.id === item.id || remainingOf(i) <= 0) return false;
      if (i.held_reason === "sold_out" || (i.held_at && !i.held_reason)) return false;
      if (scope === "line") return !!item.variant_id && i.variant_id === item.variant_id;
      if (scope === "color") return !!item.variant_id && !!i.variant_id && colorSkus.has(i.variant_id);
      return !!item.product_id && i.product_id === item.product_id;
    }).length;
  }

  async function pick(scope: SoldOutScope) {
    setBusy(true);
    setErr(null);
    const res = await markSoldOut(item.id, scope, includeWaiting);
    setBusy(false);
    if (res.error) { setErr(`품절 처리 실패: ${res.error}`); return; }
    onDone({ scope, lineIds: res.lineIds, skusMarked: res.skusMarked, zigzagOrderNos: res.zigzagOrderNos });
  }

  const choices: { scope: SoldOutScope; label: string; desc: string; ok: boolean; why?: string }[] = [
    { scope: "line", label: "이 줄만", desc: "이번 주문만 품절 — 상품은 계속 주문 가능", ok: true },
    { scope: "color", label: `이 컬러 품절${variant?.color ? ` (${variant.color})` : ""}`, desc: "같은 컬러 옵션 전부 품절 표시", ok: !!item.variant_id, why: "옵션(SKU)을 먼저 고르세요" },
    { scope: "product", label: "상품 전체 품절", desc: "상품 자체를 품절 — 주문서 검색에서 맨 뒤 (품절)", ok: !!item.product_id, why: "상품이 연결되지 않은 줄" },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30" onClick={() => !busy && onClose()}>
      <div className="w-[420px] rounded-lg bg-white p-4 shadow-xl" onClick={e => e.stopPropagation()}>
        <div className="text-base font-bold text-black">거래처 품절</div>
        <div className="mt-1 text-sm text-gray-700">
          {item.product_name || item.wholesale_name || "(이름 없음)"}{item.variant_label ? ` · ${item.variant_label}` : ""} — 주문 {item.quantity}장
          {received > 0 && <span className="text-orange-700"> (들어온 {received}장까지로 끝남)</span>}
        </div>
        <div className="mt-3 flex flex-col gap-2">
          {choices.map(c => {
            const n = c.ok ? waitingInScope(c.scope) : 0;
            return (
              <button key={c.scope} type="button" disabled={!c.ok || busy} onClick={() => pick(c.scope)}
                title={c.ok ? undefined : c.why}
                className={ws.btn + tone.normal + " h-auto flex-col items-start py-2 text-left"}>
                <span className="text-sm font-semibold">{c.label}</span>
                <span className="text-xs text-gray-600 font-normal">
                  {c.ok ? c.desc : c.why}{c.ok && includeWaiting && n > 0 ? ` · 다른 기다리는 줄 ${n}줄도 품절` : ""}
                </span>
              </button>
            );
          })}
        </div>
        <label className="mt-3 flex items-center gap-2 text-sm text-gray-800">
          <input type="checkbox" checked={includeWaiting} onChange={e => setIncludeWaiting(e.target.checked)} />
          같은 범위의 다른 기다리는 줄(입고 전·미송)도 품절로 끝내기
        </label>
        {err && <div role="alert" className="mt-2 text-sm font-medium text-red-700">{err}</div>}
        <div className="mt-3 flex justify-end">
          <button type="button" disabled={busy} onClick={onClose} className={ws.btn + tone.off}>닫기</button>
        </div>
      </div>
    </div>
  );
}

// 품절 결과를 화면 상태에 반영 (줄 표시 + 상품·컬러 품절)
export function applySoldOut(
  res: SoldOutResult, item: OrderItem,
  setItems: (fn: (prev: OrderItem[]) => OrderItem[]) => void,
  setProducts: (fn: (prev: OrderProduct[]) => OrderProduct[]) => void,
): string {
  const now = new Date().toISOString();
  const ids = new Set(res.lineIds);
  setItems(prev => prev.map(i => ids.has(i.id) ? { ...i, held_at: i.held_at ?? now, held_reason: "sold_out" } : i));
  if (res.scope !== "line" && item.product_id) {
    setProducts(prev => prev.map(p => {
      if (p.id !== item.product_id) return p;
      if (res.scope === "product") return { ...p, sold_out: true };
      const color = p.variants.find(v => v.id === item.variant_id)?.color ?? null;
      return { ...p, variants: p.variants.map(v => (v.color ?? null) === color ? { ...v, sold_out: true } : v) };
    }));
  }
  const name = item.product_name || item.wholesale_name || "(이름 없음)";
  const scopeText = res.scope === "product" ? " · 상품 전체 품절" : res.scope === "color" ? ` · 컬러 품절(옵션 ${res.skusMarked}개)` : "";
  const zigzag = res.zigzagOrderNos.length > 0 ? ` · 지그재그 주문 품절취소 필요: ${res.zigzagOrderNos.join(", ")}` : "";
  return `품절: ${name} — ${res.lineIds.length}줄${scopeText}${zigzag}`;
}
