"use client";

import { styles } from "@/common/styles";
import { useTenant } from "@/lib/TenantContext";
import PurchaseBoard from "@/components/purchase-order/PurchaseBoard";

// 주문·입고 — 주문서(주문~입고 한 줄에서, 마이그 231·287) · 거래처반품·예치금(273).
// 출고·재고는 /shipping (12-14 나눔: 거래처와의 일 / 고객에게 내보내는 일).
export default function PurchaseOrderPage() {
  const { tenant } = useTenant();

  return (
    <main className={styles.mainFull}>
      {!tenant?.id ? (
        <div className="text-xs text-gray-400">불러오는 중…</div>
      ) : (
        <PurchaseBoard tenantId={tenant.id} />
      )}
    </main>
  );
}
