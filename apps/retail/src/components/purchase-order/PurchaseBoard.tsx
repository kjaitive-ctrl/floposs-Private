"use client";

// 주문·입고 화면 (12-14 사장: "주문에서 입고받고 출고는 따로" — 정공법으로 나눔)
//   거래처와의 일 = 여기 : [주문서] 작성·이미지 복사·미송 / [입고] 영수증 대조·남은 수량(재주문·미송·주문 안 함·품절) / [거래처반품·예치금]
//   고객에게 내보내는 일 = 출고·재고 화면 (/shipping) : 출고·협찬·고객 반품교환·재고 조정
//   거래처에 줄 돈(회계 상품매입 칸)을 바꾸는 일은 전부 이 화면에서 일어남 (입고·미송·거래처반품 예치금).
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { styles } from "@/common/styles";
import OrderSheet from "@/components/purchase-order/OrderSheet";
import SupplierReturnsPanel from "@/components/purchase-order/SupplierReturnsPanel";
import ReceivingPanel from "@/components/shipping/ReceivingPanel";
import {
  type OrderItem, type OrderProduct, type Prepayment,
  loadOrderItems, loadOrderProducts, loadPrepayments, pendingReceiveCount, remainingOf,
} from "@/lib/purchaseOrder";
import { type StockMoveRow, loadDepositBalances, loadStockMoves } from "@/lib/shipping";

type Tab = "order" | "receive" | "returns";
const TAB_QUERY: Record<Tab, string> = { order: "", receive: "?tab=receive", returns: "?tab=returns" };

export default function PurchaseBoard({ tenantId }: { tenantId: string }) {
  // 주소 ?tab=receive 로 바로 열기 (다른 화면 링크). 매장 정보를 받은 뒤에만 그려지는 화면이라 처음부터 브라우저에서 읽음
  const [tab, setTab] = useState<Tab>(() => {
    if (typeof window === "undefined") return "order";
    const q = new URLSearchParams(window.location.search).get("tab");
    return q === "receive" || q === "returns" ? q : "order";
  });
  const [items, setItems] = useState<OrderItem[]>([]);
  const [products, setProducts] = useState<OrderProduct[]>([]);
  const [prepayments, setPrepayments] = useState<Prepayment[]>([]);
  const [moves, setMoves] = useState<StockMoveRow[]>([]);
  const [deposits, setDeposits] = useState<{ counterparty_id: string; name: string; balance: number }[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [search, setSearch] = useState("");

  const reload = useCallback(async () => {
    const [its, pp, mv, dp] = await Promise.all([
      loadOrderItems(tenantId), loadPrepayments(tenantId), loadStockMoves(tenantId), loadDepositBalances(tenantId),
    ]);
    setItems(its);
    setPrepayments(pp.list);
    setMoves(mv.list);
    setDeposits(dp.list);
    const err = pp.error ?? mv.error ?? dp.error;
    if (err) setMsg({ text: `불러오기 실패: ${err}`, error: true });
    setLoaded(true);
  }, [tenantId]);

  // 탭을 옮길 때마다 새로 (주문서에서 바꾼 것이 입고 탭에 바로 보이게)
  useEffect(() => {
    (async () => { await reload(); })();
  }, [reload, tab]);
  // 상품 목록 — 입고 탭 품절 창(컬러·상품 품절)에서만
  useEffect(() => {
    let alive = true;
    loadOrderProducts(tenantId).then(p => { if (alive) setProducts(p); });
    return () => { alive = false; };
  }, [tenantId]);

  function go(next: Tab) {
    if (next === tab) return;
    setTab(next);
    setMsg(null);
    window.history.replaceState(window.history.state, "", window.location.pathname + TAB_QUERY[next]);
  }

  const pendingCount = pendingReceiveCount(items);
  const misongCount = items.filter(i => i.held_reason === "misong" && remainingOf(i) > 0).length;
  const returnsWaiting = moves.filter(m => m.kind === "supplier_return" && m.status === "sent").length;
  const tabs: { key: Tab; label: string; title: string }[] = [
    { key: "order", label: "주문서", title: "그날 주문 작성 · 거래처별 이미지 복사 · 미송" },
    { key: "receive", label: `입고${pendingCount ? ` (처리 필요 ${pendingCount})` : ""}${misongCount ? ` · 미송 ${misongCount}` : ""}`, title: "영수증 대조 · 남은 수량 재주문·미송·주문 안 함·품절" },
    { key: "returns", label: `거래처반품·예치금${returnsWaiting ? ` (처리 대기 ${returnsWaiting})` : ""}`, title: "불량·오배송 반품 처리 · 거래처에 맡겨둔 돈" },
  ];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-bold text-black">주문·입고</h1>
        <div className="flex rounded-lg border border-gray-300 overflow-hidden">
          {tabs.map(t => (
            <button key={t.key} type="button" onClick={() => go(t.key)} title={t.title}
              className={"px-4 py-2 text-sm whitespace-nowrap border-r border-gray-300 last:border-r-0 tabular-nums "
                + (tab === t.key ? "bg-black text-white font-medium" : "bg-white text-black hover:bg-gray-50")}>
              {t.label}
            </button>
          ))}
        </div>
        {tab !== "order" && (
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="상품명·도매상품명·옵션·거래처 검색"
            className="w-80 h-8 px-2 text-[13px] text-black bg-white border border-gray-400 rounded-lg placeholder:text-gray-500 focus:outline-none focus:ring-2 focus:ring-black" />
        )}
        <Link href="/shipping" className="ml-auto text-sm text-gray-600 hover:text-black" title="출고·협찬·고객 반품교환·재고 조정">출고·재고 →</Link>
      </div>
      {tab !== "order" && msg && (
        <div role="status" className={msg.error ? styles.msgError : "text-sm text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-3 py-2"}>{msg.text}</div>
      )}

      {tab === "order" ? (
        <OrderSheet tenantId={tenantId} onOpenReceive={() => go("receive")} />
      ) : !loaded ? (
        <div className="text-sm text-gray-500">불러오는 중…</div>
      ) : tab === "receive" ? (
        <ReceivingPanel items={items} setItems={setItems} products={products} setProducts={setProducts}
          prepayments={prepayments} reload={reload} setMsg={setMsg} search={search} />
      ) : (
        <SupplierReturnsPanel items={items} moves={moves} deposits={deposits} reload={reload} setMsg={setMsg} />
      )}
    </div>
  );
}
