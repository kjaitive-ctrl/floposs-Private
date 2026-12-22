// 촬영 루틴 — 루틴 틀 + 프로젝트 단계. 마이그 288.
// 단계를 달력에 넣은 것 = schedule_events(step_id) 한 건. 이름·완료는 DB 트리거가 양쪽을 맞춤.
// [[project_retail_work_routines]] [[feedback_retail_browser_supabase_direct]]
import { supabase } from "@/lib/supabase";

export interface RoutineTemplate { id: string; name: string; steps: string[] }
export interface StepEvent { id: string; event_date: string; end_date: string }
export interface RoutineStep {
  id: string;
  project_id: string;
  title: string;
  sort_order: number;
  is_done: boolean;
  event: StepEvent | null; // null = 아직 달력에 없음
}

// 결과 = 에러 글 또는 null
type Err = string | null;

// 288 적용 전(표 없음)이면 null → 루틴 패널 숨김, 달력은 예전 그대로
export async function loadRoutines(tenantId: string): Promise<{ templates: RoutineTemplate[]; steps: RoutineStep[] } | null> {
  const [t, s] = await Promise.all([
    supabase.from("schedule_templates").select("id, name, steps").eq("tenant_id", tenantId).eq("is_active", true).order("created_at"),
    supabase.from("schedule_project_steps")
      .select("id, project_id, title, sort_order, is_done, schedule_projects!inner(is_active), schedule_events(id, event_date, end_date)")
      .eq("tenant_id", tenantId)
      .eq("schedule_projects.is_active", true)
      .order("sort_order").order("created_at"),
  ]);
  if (t.error || s.error) { console.error("loadRoutines:", t.error ?? s.error); return null; }
  type Raw = Omit<RoutineStep, "event"> & { schedule_events: StepEvent | StepEvent[] | null };
  const steps = ((s.data ?? []) as unknown as Raw[]).map(({ schedule_events: ev, ...r }) => ({
    id: r.id, project_id: r.project_id, title: r.title, sort_order: r.sort_order, is_done: r.is_done,
    event: (Array.isArray(ev) ? ev[0] : ev) ?? null,
  }));
  return { templates: (t.data ?? []) as RoutineTemplate[], steps };
}

// parentId = 소속 프로젝트(마이그 289). null 이면 289 전 RPC 와 같은 인자로 부름
export async function startRoutine(templateId: string, color: string, parentId: string | null): Promise<Err> {
  const { error } = await supabase.rpc("schedule_start_routine",
    parentId ? { p_template: templateId, p_color: color, p_parent: parentId } : { p_template: templateId, p_color: color });
  return error?.message ?? null;
}

// ── 틀 ──
export async function saveTemplate(tenantId: string, id: string | null, name: string, steps: string[]): Promise<Err> {
  const { error } = id
    ? await supabase.from("schedule_templates").update({ name, steps }).eq("id", id)
    : await supabase.from("schedule_templates").insert({ tenant_id: tenantId, name, steps });
  return error?.message ?? null;
}
export async function removeTemplate(id: string): Promise<Err> {
  const { error } = await supabase.from("schedule_templates").update({ is_active: false }).eq("id", id);
  return error?.message ?? null;
}

// ── 단계 ──
export async function addStep(tenantId: string, projectId: string, title: string, sortOrder: number): Promise<Err> {
  const { error } = await supabase.from("schedule_project_steps")
    .insert({ tenant_id: tenantId, project_id: projectId, title, sort_order: sortOrder });
  return error?.message ?? null;
}
export async function updateStep(id: string, patch: Partial<Pick<RoutineStep, "title" | "is_done" | "sort_order">>): Promise<Err> {
  const { error } = await supabase.from("schedule_project_steps").update(patch).eq("id", id);
  return error?.message ?? null;
}
export async function deleteStep(id: string): Promise<Err> {
  const { error } = await supabase.from("schedule_project_steps").delete().eq("id", id);
  return error?.message ?? null;
}

// 달력에 넣기 / 날짜 옮기기 (이미 있으면 길이는 그대로 — endIso 를 맞춰서 넘김)
export async function placeStep(tenantId: string, step: RoutineStep, startIso: string, endIso: string): Promise<Err> {
  const { error } = step.event
    ? await supabase.from("schedule_events").update({ event_date: startIso, end_date: endIso }).eq("id", step.event.id)
    : await supabase.from("schedule_events").insert({
        tenant_id: tenantId, step_id: step.id, project_id: step.project_id, title: step.title, event_date: startIso, end_date: endIso,
      });
  return error?.message ?? null;
}
export async function unplaceStep(eventId: string): Promise<Err> {
  const { error } = await supabase.from("schedule_events").delete().eq("id", eventId);
  return error?.message ?? null;
}
