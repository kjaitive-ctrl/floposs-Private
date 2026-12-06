// Q&A 새 문의 알림 (마이그269 cafe24_qna_inbox) — 브라우저에서 DB 직통.
// 메뉴 빨간 숫자 = 최근 7일 문의 중 read_at 비어 있는 것. 열어본 기록이 DB라 기기 상관없이 같음.
// 알림함은 서버가 채움 (매일 예약작업 + Q&A 탭 열 때) — 화면은 카페24를 부르지 않음.
import { supabase } from "@/lib/supabase";

export const QNA_EVENT = "ut-qna-changed";
const DAYS = 7;

export async function unreadCount(): Promise<number> {
  const { count } = await supabase.from("cafe24_qna_inbox")
    .select("article_no", { count: "exact", head: true })
    .is("read_at", null)
    .gte("created_at", new Date(Date.now() - DAYS * 24 * 60 * 60_000).toISOString());
  return count ?? 0;
}

export async function markRead(boardNo: number, articleNo: number) {
  await supabase.from("cafe24_qna_inbox")
    .update({ read_at: new Date().toISOString() })
    .eq("board_no", boardNo).eq("article_no", articleNo).is("read_at", null);
  window.dispatchEvent(new Event(QNA_EVENT));
}
