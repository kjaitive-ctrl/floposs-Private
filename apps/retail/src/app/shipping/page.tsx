"use client";

import { styles } from "@/common/styles";
import { useTenant } from "@/lib/TenantContext";
import ShippingBoard from "@/components/shipping/ShippingBoard";

// 출고·반품 — 출고(판매/협찬), 고객 반품·교환, 출고 이력. 마이그 249.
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
