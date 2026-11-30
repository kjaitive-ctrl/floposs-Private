// 한국 시간(Asia/Seoul) 날짜 · 키보드 공용 함수 — 화면마다 따로 만들지 말고 여기 것을 씀.
import type { KeyboardEvent } from "react";

const TZ = "Asia/Seoul";

// 시각 → 한국 날짜 "YYYY-MM-DD"
export function kstDate(value: string | Date): string {
  return new Date(value).toLocaleDateString("sv-SE", { timeZone: TZ });
}

// 오늘 한국 날짜 "YYYY-MM-DD"
export function todayKst(): string {
  return kstDate(new Date());
}

// 시각 → "12. 1." 처럼 짧은 월·일 (표 안 표시용)
export function kstMonthDay(value: string | Date): string {
  return new Date(value).toLocaleDateString("ko-KR", { timeZone: TZ, month: "numeric", day: "numeric" });
}

// 한글 조합이 끝난 진짜 Enter 인지 — 조합 중 Enter(229)는 글자 확정용이라 무시해야 함
export function isEnter(e: KeyboardEvent<HTMLElement>): boolean {
  return e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229;
}
