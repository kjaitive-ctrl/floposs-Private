import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getValidTokenForTenant } from "@/lib/cafe24";
import { syncQnaInbox } from "@/lib/cafe24Qna";

// 카페24 매일 작업 (Vercel cron, 하루 1번 — vercel.json, 한국시간 아침 9시대)
// ① 연결 유지: refresh token 은 2주 동안 안 쓰면 만료 → 아무도 카페24 기능을 안 써도 매일 한 번 갱신.
// ② 쇼핑몰 새 문의 확인 → cafe24_qna_inbox (메뉴 Q&A 빨간 숫자). 무료 요금제라 예약작업을 늘리지 않고 여기에 붙임.
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const ok = secret
    ? req.headers.get("authorization") === `Bearer ${secret}`
    : /vercel-cron/i.test(req.headers.get("user-agent") ?? "");
  if (!ok) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const { data } = await supabaseAdmin.from("tenant_cafe24_tokens").select("retail_tenant_id");
  const results: { tenant: string; ok: boolean; qna: number | string | null }[] = [];
  for (const row of data ?? []) {
    const t = await getValidTokenForTenant(row.retail_tenant_id, true);
    // 같은 김에 쇼핑몰 새 문의 확인 → 알림함(메뉴 Q&A 빨간 숫자). 실패해도 연결 유지 결과엔 영향 X
    let qna: number | string | null = null;
    if (t) { try { qna = await syncQnaInbox(row.retail_tenant_id, t); } catch (e) { qna = String(e).slice(0, 200); } }
    results.push({ tenant: row.retail_tenant_id, ok: !!t, qna });
  }
  return NextResponse.json({
    refreshed: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length,
    qna: results.map(r => r.qna),
  });
}
