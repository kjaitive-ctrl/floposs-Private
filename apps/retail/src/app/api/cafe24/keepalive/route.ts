import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getValidTokenForTenant } from "@/lib/cafe24";

// 카페24 연결 유지 (Vercel cron, 하루 1번 — vercel.json)
// refresh token 은 2주 동안 안 쓰면 만료 → 아무도 카페24 기능을 안 써도 매일 한 번 갱신해서 연결이 안 끊기게.
// 하는 일은 토큰 갱신뿐 (데이터 읽기·쓰기 없음).
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const ok = secret
    ? req.headers.get("authorization") === `Bearer ${secret}`
    : /vercel-cron/i.test(req.headers.get("user-agent") ?? "");
  if (!ok) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const { data } = await supabaseAdmin.from("tenant_cafe24_tokens").select("retail_tenant_id");
  const results: { tenant: string; ok: boolean }[] = [];
  for (const row of data ?? []) {
    const t = await getValidTokenForTenant(row.retail_tenant_id, true);
    results.push({ tenant: row.retail_tenant_id, ok: !!t });
  }
  return NextResponse.json({ refreshed: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length });
}
