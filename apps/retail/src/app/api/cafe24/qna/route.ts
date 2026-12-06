import { NextRequest, NextResponse } from "next/server";
import { getSupabaseRouteClient } from "@/lib/supabase-server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getValidTokenForTenant, cafe24Api, type ValidToken } from "@/lib/cafe24";
import { saveQnaInbox, QNA_DAYS } from "@/lib/cafe24Qna";

// 카페24 Q&A (2026-12-07) — 쇼핑몰 문의 게시판을 플로포스에서 보고 답변.
// 게시판: 6 문의하기(상품 Q&A·배송문의 등), 9 1:1 맞춤상담. 쇼핑몰 1번 (12-07 조회로 확인)
// 카페24 구조: 질문 = reply_depth 0, 답변 = 같은 게시판의 답글(reply_depth 1, parent_article_no = 질문번호)
// GET  : 최근 질문 + 답변 묶음
// POST : { boardNo, articleNo, content } → 답글 등록

const SHOP_NO = 1;
const BOARDS: { no: number; name: string }[] = [
  { no: 6, name: "문의하기" },
  { no: 9, name: "1:1 상담" },
];
const PAGES = 2; // 게시판당 최근 200개
const WRITER = "언타일";

interface Article {
  article_no: number;
  parent_article_no: number | null;
  board_no: number;
  product_no: number | null;
  reply_depth: number;
  created_date: string;
  writer: string | null;
  member_id: string | null;
  title: string;
  content: string;
  secret: "T" | "F";
  deleted: "T" | "F";
  reply_status: string | null;
  order_id: string | null;
  attach_file_urls: { name: string; url: string }[] | null;
}

async function auth() {
  const supabase = await getSupabaseRouteClient();
  const { data: { user } } = await supabase.auth.getUser();
  return (user?.app_metadata as { tenant_id?: string } | undefined)?.tenant_id ?? null;
}

function makeCaller(tenantId: string, first: ValidToken) {
  let token = first;
  return async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
    try {
      return await cafe24Api<T>(token.mall_id, token.access_token, method, path, body);
    } catch (e) {
      if (!String(e).includes(" 401")) throw e;
      const refreshed = await getValidTokenForTenant(tenantId, true);
      if (!refreshed) throw e;
      token = refreshed;
      return await cafe24Api<T>(token.mall_id, token.access_token, method, path, body);
    }
  };
}

export async function GET() {
  const tenantId = await auth();
  if (!tenantId) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  const token = await getValidTokenForTenant(tenantId);
  if (!token) return NextResponse.json({ error: "카페24 연결이 끊겼어요. 설정에서 카페24 재연동 해주세요." }, { status: 400 });
  const call = makeCaller(tenantId, token);

  try {
    const all: (Article & { boardName: string })[] = [];
    for (const b of BOARDS) {
      for (let p = 0; p < PAGES; p++) {
        const r = await call<{ articles: Article[] }>("GET", `boards/${b.no}/articles?shop_no=${SHOP_NO}&limit=100&offset=${p * 100}`);
        const list = r.articles ?? [];
        all.push(...list.map(a => ({ ...a, boardName: b.name })));
        if (list.length < 100) break;
      }
    }
    const live = all.filter(a => a.deleted !== "T");
    const replies = new Map<string, Article[]>();
    for (const a of live) {
      if (a.reply_depth > 0 && a.parent_article_no) {
        const k = `${a.board_no}:${a.parent_article_no}`;
        replies.set(k, [...(replies.get(k) ?? []), a]);
      }
    }
    const questions = live.filter(a => a.reply_depth === 0);

    // 새 문의 알림함 갱신 (탭 열 때 = 최신) + 안 열어본 것 표시용 조회. 실패해도 목록은 보여줌
    const unread = new Set<string>();
    try {
      await saveQnaInbox(tenantId, questions);
      const { data: inbox } = await supabaseAdmin.from("cafe24_qna_inbox")
        .select("board_no, article_no").eq("tenant_id", tenantId).is("read_at", null)
        .gte("created_at", new Date(Date.now() - QNA_DAYS * 24 * 60 * 60_000).toISOString());
      for (const r of inbox ?? []) unread.add(`${r.board_no}:${r.article_no}`);
    } catch { /* 알림함 문제는 목록에 영향 X */ }

    // 상품 정보 (사진·이름) + 우리 상품 연결
    const productNos = [...new Set(questions.map(q => q.product_no).filter((n): n is number => !!n))];
    const products: Record<number, { name: string; image: string | null }> = {};
    for (let i = 0; i < productNos.length; i += 100) {
      const chunk = productNos.slice(i, i + 100);
      const r = await call<{ products: { product_no: number; product_name: string; small_image: string | null; list_image: string | null }[] }>(
        "GET", `products?shop_no=${SHOP_NO}&product_no=${chunk.join(",")}&fields=product_no,product_name,small_image,list_image&limit=100`);
      for (const p of r.products ?? []) products[p.product_no] = { name: p.product_name, image: p.small_image || p.list_image };
    }
    const { data: linked } = productNos.length ? await supabaseAdmin.from("products")
      .select("id, consumer_name, wholesale_name, cafe24_product_no")
      .eq("tenant_id", tenantId).eq("is_active", true).in("cafe24_product_no", productNos) : { data: [] };
    const links: Record<number, string> = {};
    for (const p of linked ?? []) links[p.cafe24_product_no as number] = p.consumer_name || p.wholesale_name || "";

    const items = questions.map(q => {
      const rs = (replies.get(`${q.board_no}:${q.article_no}`) ?? []).sort((a, b) => a.created_date.localeCompare(b.created_date));
      return {
        boardNo: q.board_no,
        boardName: q.boardName,
        articleNo: q.article_no,
        createdAt: q.created_date,
        writer: q.writer || q.member_id || "",
        memberId: q.member_id,
        title: q.title,
        content: q.content,
        secret: q.secret === "T",
        orderId: q.order_id,
        files: q.attach_file_urls ?? [],
        productNo: q.product_no || null,
        product: q.product_no ? products[q.product_no] ?? null : null,
        ourProduct: q.product_no ? links[q.product_no] ?? null : null,
        answered: rs.length > 0 || q.reply_status === "C",
        unread: unread.has(`${q.board_no}:${q.article_no}`),
        replies: rs.map(r => ({ articleNo: r.article_no, createdAt: r.created_date, writer: r.writer, content: r.content })),
      };
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    return NextResponse.json({ items });
  } catch (e) {
    return NextResponse.json({ error: String(e).slice(0, 500) }, { status: 502 });
  }
}

export async function POST(req: NextRequest) {
  const tenantId = await auth();
  if (!tenantId) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  let body: { boardNo?: number; articleNo?: number; title?: string; content?: string };
  try { body = await req.json(); } catch { return NextResponse.json({ error: "잘못된 요청" }, { status: 400 }); }
  const { boardNo, articleNo, content } = body;
  if (!BOARDS.some(b => b.no === boardNo) || !Number.isInteger(articleNo) || !content?.trim())
    return NextResponse.json({ error: "boardNo, articleNo, content 필요" }, { status: 400 });

  const token = await getValidTokenForTenant(tenantId);
  if (!token) return NextResponse.json({ error: "카페24 연결이 끊겼어요. 설정에서 카페24 재연동 해주세요." }, { status: 400 });
  const call = makeCaller(tenantId, token);

  // 줄바꿈 유지 + HTML 무력화
  const html = content.trim()
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/\n/g, "<br>");
  const title = `RE: ${(body.title ?? "").slice(0, 80)}`.trim();

  try {
    // 카페24 답글 = 같은 게시판에 원글 번호를 달아 등록. (body 키는 "requests" 배열 — 12-07 확인)
    // ⚠️ 원글 번호 필드명(reply_article_no)은 첫 실사용에서 확정. 카페24가 모르는 필드를 무시하고
    //    "그냥 새 글"로 올리면 쇼핑몰에 엉뚱한 글이 보이므로 → 등록 직후 답글로 붙었는지 확인, 아니면 즉시 삭제.
    const r = await call<{ articles?: { article_no: number; parent_article_no: number | null; reply_depth?: number }[] }>(
      "POST", `boards/${boardNo}/articles`, {
        shop_no: SHOP_NO,
        requests: [{ writer: WRITER, title, content: html, reply_article_no: articleNo }],
      });
    const created = r.articles?.[0];
    if (created && Number(created.parent_article_no) !== articleNo) {
      await call("DELETE", `boards/${boardNo}/articles/${created.article_no}?shop_no=${SHOP_NO}`).catch(() => {});
      return NextResponse.json({ error: `답글로 붙지 않아 방금 글(${created.article_no}번)은 지웠어요. 개발 확인이 필요해요.` }, { status: 502 });
    }
    return NextResponse.json({ ok: true, articleNo: created?.article_no ?? null });
  } catch (e) {
    return NextResponse.json({ error: String(e).slice(0, 800) }, { status: 502 });
  }
}
