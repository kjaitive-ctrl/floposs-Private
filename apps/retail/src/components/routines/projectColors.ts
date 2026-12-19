// 일정 프로젝트 색 — 달력(ProjectSchedule)·루틴 패널(RoutinePanel) 공용. DB 에는 키만 저장.
export const PROJECT_COLORS: Record<string, { chip: string; dot: string }> = {
  sky:     { chip: "bg-sky-100 text-sky-800",         dot: "bg-sky-400" },
  amber:   { chip: "bg-amber-100 text-amber-800",     dot: "bg-amber-400" },
  emerald: { chip: "bg-emerald-100 text-emerald-800", dot: "bg-emerald-400" },
  violet:  { chip: "bg-violet-100 text-violet-800",   dot: "bg-violet-400" },
  rose:    { chip: "bg-rose-100 text-rose-800",       dot: "bg-rose-400" },
  lime:    { chip: "bg-lime-100 text-lime-800",       dot: "bg-lime-500" },
  cyan:    { chip: "bg-cyan-100 text-cyan-800",       dot: "bg-cyan-400" },
  fuchsia: { chip: "bg-fuchsia-100 text-fuchsia-800", dot: "bg-fuchsia-400" },
};
export const COLOR_KEYS = Object.keys(PROJECT_COLORS);
export function colorOf(key: string) { return PROJECT_COLORS[key] ?? PROJECT_COLORS.sky; }

// 루틴 새로 시작할 때 색 — 맞물려 가는 촬영끼리 안 겹치게 서로 먼 색부터, 덜 쓰는 색
const ROUTINE_ORDER = ["violet", "amber", "emerald", "rose", "cyan", "lime", "fuchsia", "sky"];
export function pickRoutineColor(used: string[]): string {
  const count = (k: string) => used.filter((u) => u === k).length;
  return [...ROUTINE_ORDER].sort((a, b) => count(a) - count(b))[0]; // 같은 횟수면 위 순서 그대로
}
