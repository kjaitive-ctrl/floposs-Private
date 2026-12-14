"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { styles } from "@/common/styles";
import { useTenant } from "@/lib/TenantContext";
import { unreadCount, QNA_EVENT } from "@/lib/qnaRead";

const LINKS: { href: string; label: string }[] = [
  { href: "/styling", label: "스타일링" },
  { href: "/samples", label: "샘플" },
  { href: "/products", label: "내 상품" },
  { href: "/product-status", label: "상품현황" },
  { href: "/curation", label: "큐레이션" },
  { href: "/qna", label: "Q&A" },
  { href: "/purchase-order", label: "주문·입고" },
  { href: "/shipping", label: "출고·재고" },
  { href: "/accounting", label: "회계" },
  { href: "/trends", label: "트렌드" },
  // 발주(DEV) = 외부주문포털(안건3). dev 작업/테스트용 — Vercel(prod+preview) 빌드는 NODE_ENV=production 이라 숨김.
  //   C4(전자노트 박제) 완료 후 게이트 해제해 정식 노출.
  // SKU (TEST) — ⚠️ 사장 명시 지시: 리팩토링 중 삭제 금지, 별도 안내 있을 때까지 유지.
  ...(process.env.NODE_ENV !== "production"
    ? [
        { href: "/sku-test", label: "SKU (TEST · COMMIT 안 함)" },
        { href: "/order/browse", label: "발주 (DEV)" },
      ]
    : []),
];

export default function NavBar() {
  const pathname = usePathname();
  const router = useRouter();
  // NavBar 는 TenantContext 의 공유값 사용 — 자체 fetch 없음 (한 페이지 진입 시 me 1번만 호출)
  const { tenant } = useTenant();
  const qnaCount = useQnaCount(!!tenant);

  // 포털 로그인/회원가입(로그인 前)은 NavBar 숨김.
  // 발주 내부 페이지(/order/browse·/me·/complete)는 리테일 셸로 통합 → NavBar 노출 (안건3 C1-B).
  if (pathname === "/order" || pathname === "/order/signup") return null;
  if (pathname === "/login" || pathname === "/signup") return null;
  if (pathname === "/subscription-required") return null;
  if (pathname.startsWith("/s/")) return null;  // 전자노트 공개 보드 (도매용, 로그인 X)

  async function handleLogout() {
    await fetch("/api/order-portal/logout", { method: "POST" });
    router.push("/login");
  }

  return (
    <nav className={styles.nav + " sticky top-0 z-40 bg-white"}>
      <Link href="/dashboard" className={styles.navBrand + " whitespace-nowrap"}>언타일 FLO SYSTEM</Link>
      {LINKS.map(link => {
        const active = pathname === link.href || pathname.startsWith(link.href + "/");
        return (
          <Link key={link.href} href={link.href}
            className={(active ? styles.navLinkActive : styles.navLink) + " relative"}>
            {link.label}
            {link.href === "/qna" && qnaCount > 0 && (
              <span className="absolute top-0.5 right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-red-600 text-white text-[10px] font-bold leading-4 text-center">
                {qnaCount > 99 ? "99+" : qnaCount}
              </span>
            )}
          </Link>
        );
      })}
      <div className="ml-auto flex items-center gap-3 text-xs">
        {tenant && (
          <span className="text-black font-medium">{tenant.company_name}</span>
        )}
        <Link href="/dashboard/settings" className="px-2 py-1 text-gray-600 hover:text-black border border-gray-200 rounded">
          내정보
        </Link>
        <button onClick={handleLogout}
          className="px-2 py-1 text-gray-600 hover:text-black border border-gray-200 rounded">
          로그아웃
        </button>
      </div>
    </nav>
  );
}

// Q&A 빨간 숫자 = 최근 7일 문의 중 안 열어본 것 — DB 알림함(cafe24_qna_inbox)만 셈, 카페24 호출 X.
// 알림함은 서버가 하루 1번(예약작업) + Q&A 탭 열 때 채움. 반복 조회 없음: 화면 처음 뜰 때 + 문의를 열었을 때만 다시 셈
function useQnaCount(enabled: boolean): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const load = () => { unreadCount().then(n => { if (alive) setCount(n); }).catch(() => {}); };
    load();
    window.addEventListener(QNA_EVENT, load);
    return () => { alive = false; window.removeEventListener(QNA_EVENT, load); };
  }, [enabled]);
  return count;
}
