import { supabaseAdmin } from "@/lib/supabase-admin";
import { cafe24Api, type ValidToken } from "@/lib/cafe24";

// 쇼핑몰 Q&A 새 문의 알림함 (마이그269 cafe24_qna_inbox) — 서버 전용
// 채우는 곳: ① 매일 예약작업(keepalive) ② Q&A 탭을 열 때(/api/cafe24/qna GET)
// 메뉴 빨간 숫자 = 최근 7일 문의 중 read_at 비어 있는 것 (NavBar 가 DB만 봄, 카페24 호출 X)

export const QNA_SHOP_NO = 1;
export const QNA_DAYS = 7;

// 카페24 시각에 시간대가 없으면 한국시간
export const cafe24Ms = (s: string) => Date.parse(/([zZ]|[+-]\d{2}:?\d{2})$/.test(s) ? s : s + "+09:00");

export interface QnaQuestion { board_no: number; article_no: number; created_date: string }

// 최근 7일 질문을 알림함에 넣음. 이미 있는 줄은 건드리지 않음(열어본 기록 유지)
export async function saveQnaInbox(tenantId: string, questions: QnaQuestion[]) {
  const since = Date.now() - QNA_DAYS * 24 * 60 * 60_000;
  const rows = questions
    .filter(q => cafe24Ms(q.created_date) >= since)
    .map(q => ({
      tenant_id: tenantId, board_no: q.board_no, article_no: q.article_no,
      created_at: new Date(cafe24Ms(q.created_date)).toISOString(),
    }));
  if (rows.length) {
    const { error } = await supabaseAdmin.from("cafe24_qna_inbox")
      .upsert(rows, { onConflict: "tenant_id,board_no,article_no", ignoreDuplicates: true });
    if (error) throw new Error(error.message);
  }
  return rows.length;
}

// 예약작업용 — 게시판마다 최근 50개만 가볍게 읽어서 저장
export async function syncQnaInbox(tenantId: string, token: ValidToken, boards: number[] = [6, 9]) {
  const qs: QnaQuestion[] = [];
  for (const b of boards) {
    const r = await cafe24Api<{ articles: { article_no: number; reply_depth: number; created_date: string; deleted: string }[] }>(
      token.mall_id, token.access_token, "GET", `boards/${b}/articles?shop_no=${QNA_SHOP_NO}&limit=50`);
    for (const a of r.articles ?? []) {
      if (a.deleted !== "T" && a.reply_depth === 0) qs.push({ board_no: b, article_no: a.article_no, created_date: a.created_date });
    }
  }
  return saveQnaInbox(tenantId, qs);
}
