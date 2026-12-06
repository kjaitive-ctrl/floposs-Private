import { NextResponse } from "next/server";
import { getSupabaseRouteClient } from "@/lib/supabase-server";
import { getValidTokenForTenant, cafe24Api } from "@/lib/cafe24";

// 메뉴 Q&A 옆 빨간 숫자용 — 최근 7일 안에 들어온 문의(질문) 목록만 돌려줌.
// "안 열어본 것" 계산은 화면 쪽(열어본 기록)에서. 가벼운 조회만 (게시판당 최근 50개), 메뉴가 5분에 1번만 부름.
const SHOP_NO = 1;
const BOARDS = [6, 9];
const DAYS = 7;

// 카페24 시각에 시간대가 없으면 한국시간
const ms = (s: string) => Date.parse(/([zZ]|[+-]\d{2}:?\d{2})$/.test(s) ? s : s + "+09:00");

export async function GET() {
  const supabase = await getSupabaseRouteClient();
  const { data: { user } } = await supabase.auth.getUser();
  const tenantId = (user?.app_metadata as { tenant_id?: string } | undefined)?.tenant_id;
  if (!tenantId) return NextResponse.json({ keys: [] }, { status: 401 });
  const token = await getValidTokenForTenant(tenantId);
  if (!token) return NextResponse.json({ keys: [], disconnected: true });

  const since = Date.now() - DAYS * 24 * 60 * 60_000;
  const keys: string[] = [];
  try {
    for (const b of BOARDS) {
      const r = await cafe24Api<{ articles: { article_no: number; reply_depth: number; created_date: string; deleted: string }[] }>(
        token.mall_id, token.access_token, "GET", `boards/${b}/articles?shop_no=${SHOP_NO}&limit=50`);
      for (const a of r.articles ?? []) {
        if (a.deleted !== "T" && a.reply_depth === 0 && ms(a.created_date) >= since) keys.push(`${b}:${a.article_no}`);
      }
    }
  } catch {
    return NextResponse.json({ keys: [], error: true });
  }
  return NextResponse.json({ keys });
}
