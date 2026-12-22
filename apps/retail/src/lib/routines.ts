// 업무루틴 + 일정 데이터 레이어 (browser-direct). 마이그 208.
// 2주(14일) 사이클: anchor=2024-01-01(월)=cycle day 1. day1~7=1주차 월~일, day8~14=2주차 월~일. 계속 순환.
// [[project_retail_work_routines]] [[feedback_retail_browser_supabase_direct]]
import { supabase } from "@/lib/supabase";

export const DOW = ["월", "화", "수", "목", "금", "토", "일"];
const ANCHOR = Date.UTC(2024, 0, 1); // 월요일 = cycle day 1

export function isoDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
// 그 날짜의 2주 사이클 day (1~14)
export function cycleDayOf(d: Date): number {
  const u = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const days = Math.floor((u - ANCHOR) / 86400000);
  return (((days % 14) + 14) % 14) + 1;
}

export interface Routine {
  id: string;
  assignee: string | null;
  title: string;
  cycle_days: number[];
  sort_order: number;
  is_active: boolean;
}
export interface ScheduleEvent {
  id: string;
  assignee: string | null;
  event_date: string;
  end_date: string; // 단발 일정 = event_date 와 동일값. 기간 일정 = event_date~end_date
  title: string;
  memo: string | null;
  is_done: boolean; // 마이그 217
  project_id: string | null; // 마이그 234. null = 미분류
  step_id?: string | null; // 마이그 288. 루틴 단계를 달력에 넣은 일정
  created_at: string;
}
// 일정 프로젝트(행) — 마이그 234. 삭제 = is_active=false(소프트, 일정 보존)
export interface ScheduleProject {
  id: string;
  name: string;
  color: string; // PROJECT_COLORS 키
  sort_order: number;
  start_date: string | null;
  end_date: string | null;
  memo: string | null;
  is_active: boolean;
  template_id?: string | null; // 마이그 288. 루틴 틀로 만든 프로젝트(촬영1 …)
  parent_id?: string | null;   // 마이그 289. 소속 프로젝트(언타일 ㄴ 촬영1). 289 적용 전엔 칸 자체가 없음(undefined)
}

// 소속 프로젝트가 삭제(보관)된 프로젝트는 같이 숨김 — 소속을 복원하면 다시 보임
export function visibleProjects(active: ScheduleProject[]): ScheduleProject[] {
  const ids = new Set(active.map((p) => p.id));
  return active.filter((p) => !p.parent_id || ids.has(p.parent_id));
}

// ── 루틴 ──────────────────────────────

export async function addRoutine(tenantId: string, title: string, assignee: string | null, cycleDays: number[]): Promise<string | null> {
  const { data, error } = await supabase
    .from("work_routines")
    .insert({ tenant_id: tenantId, title: title.trim(), assignee: assignee || null, cycle_days: cycleDays })
    .select("id")
    .single();
  if (error) { console.error("addRoutine:", error); return null; }
  return data.id;
}

// ── 일정 ──────────────────────────────
// fromIso~toIso 범위와 "겹치는" 일정(기간 일정이 범위 밖에서 시작/끝나도 포함)
export async function loadEvents(tenantId: string, fromIso: string, toIso: string): Promise<ScheduleEvent[]> {
  const { data } = await supabase
    .from("schedule_events")
    .select("*") // 288 적용 전에도 달력이 떠야 해서 칸 지정 안 함
    .eq("tenant_id", tenantId)
    .lte("event_date", toIso)
    .gte("end_date", fromIso)
    .order("event_date");
  return (data ?? []) as ScheduleEvent[];
}
export async function addEvent(tenantId: string, dateIso: string, title: string, assignee: string | null, memo: string | null, endDateIso?: string, projectId?: string | null): Promise<string | null> {
  const { data, error } = await supabase
    .from("schedule_events")
    .insert({ tenant_id: tenantId, event_date: dateIso, end_date: endDateIso && endDateIso >= dateIso ? endDateIso : dateIso, title: title.trim(), assignee: assignee || null, memo: memo || null, project_id: projectId ?? null })
    .select("id")
    .single();
  if (error) { console.error("addEvent:", error); return null; }
  return data.id;
}
// 날짜마다 하루짜리 일정 1건씩 등록(날짜별로 따로 완료 체크). insert 한 번이라 전부 성공 or 전부 실패
export async function addDailyEvents(tenantId: string, dates: string[], title: string, assignee: string | null, memo: string | null, projectId: string | null, isDone = false): Promise<boolean> {
  const { error } = await supabase
    .from("schedule_events")
    .insert(dates.map((d) => ({ tenant_id: tenantId, event_date: d, end_date: d, title: title.trim(), assignee: assignee || null, memo: memo || null, project_id: projectId, is_done: isDone })));
  if (error) { console.error("addDailyEvents:", error); return false; }
  return true;
}
export async function deleteEvent(id: string): Promise<void> {
  await supabase.from("schedule_events").delete().eq("id", id);
}
export async function toggleEventDone(id: string, isDone: boolean): Promise<void> {
  await supabase.from("schedule_events").update({ is_done: isDone }).eq("id", id);
}
export async function updateEvent(
  id: string,
  patch: Partial<Pick<ScheduleEvent, "title" | "assignee" | "event_date" | "end_date" | "project_id">>
): Promise<void> {
  await supabase.from("schedule_events").update(patch).eq("id", id);
}

// ── 휴무일 (마이그 235) ─────────────────
export async function loadOffDays(tenantId: string, fromIso: string, toIso: string): Promise<string[]> {
  const { data } = await supabase
    .from("schedule_off_days")
    .select("off_date")
    .eq("tenant_id", tenantId)
    .gte("off_date", fromIso)
    .lte("off_date", toIso);
  return (data ?? []).map((r) => r.off_date as string);
}
export async function setOffDay(tenantId: string, dateIso: string, isOff: boolean): Promise<boolean> {
  const { error } = isOff
    ? await supabase.from("schedule_off_days").upsert({ tenant_id: tenantId, off_date: dateIso })
    : await supabase.from("schedule_off_days").delete().eq("tenant_id", tenantId).eq("off_date", dateIso);
  if (error) { console.error("setOffDay:", error); return false; }
  return true;
}

// ── 일정 프로젝트 ──────────────────────
// active=true → 사용 중, false → 삭제(보관)된 프로젝트
export async function loadProjects(tenantId: string, active = true): Promise<ScheduleProject[]> {
  const { data } = await supabase
    .from("schedule_projects")
    .select("*")
    .eq("tenant_id", tenantId)
    .eq("is_active", active)
    .order("sort_order")
    .order("created_at");
  return (data ?? []) as ScheduleProject[];
}
export async function addProject(tenantId: string, name: string, color: string, sortOrder: number): Promise<string | null> {
  const { data, error } = await supabase
    .from("schedule_projects")
    .insert({ tenant_id: tenantId, name: name.trim(), color, sort_order: sortOrder })
    .select("id")
    .single();
  if (error) { console.error("addProject:", error); return null; }
  return data.id;
}
export async function updateProject(
  id: string,
  patch: Partial<Pick<ScheduleProject, "name" | "color" | "sort_order" | "start_date" | "end_date" | "memo" | "is_active" | "parent_id">>
): Promise<string | null> {
  const { error } = await supabase.from("schedule_projects").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
  return error?.message ?? null;
}
