// Q&A "열어본 문의" 기록 — 메뉴 빨간 숫자 = 최근 7일 문의 중 아직 안 열어본 것.
// 이 컴퓨터(브라우저)에만 저장. 다른 기기에선 따로 셈.
const KEY = "qna-read-v1";
export const QNA_EVENT = "ut-qna-changed";

export function readSet(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(KEY) ?? "[]") as string[]); } catch { return new Set(); }
}
export function markRead(key: string) {
  const s = readSet();
  if (s.has(key)) return;
  s.add(key);
  // 오래된 기록은 정리 (최근 500개만)
  localStorage.setItem(KEY, JSON.stringify([...s].slice(-500)));
  window.dispatchEvent(new Event(QNA_EVENT));
}
