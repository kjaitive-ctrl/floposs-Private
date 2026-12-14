"use client";

import { styles } from "@/common/styles";
import { useTenant } from "@/lib/TenantContext";
import ShippingBoard from "@/components/shipping/ShippingBoard";

// 출고·재고 — 출고(판매/협찬, 그날 들어온 것), 고객 반품·교환, 재고 조정, 출고 이력. 입고는 /purchase-order. 마이그 249/277.
export default function ShippingPage() {
  const { tenant } = useTenant();

  return (
    <main className={styles.mainWide}>
      {!tenant?.id ? (
        <div className="text-xs text-gray-400">불러오는 중…</div>
      ) : (
        <ShippingBoard tenantId={tenant.id} />
      )}
    </main>
  );
}
