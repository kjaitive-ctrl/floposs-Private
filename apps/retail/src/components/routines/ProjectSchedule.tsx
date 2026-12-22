"use client";

// 일정 — 월 달력(월~일 주 단위 줄바꿈) × 프로젝트 행. 마이그 208/213/217/234/235.
// 각 주 블록 = [날짜 헤더] + [프로젝트별 행]. 행 안에서는 기간 일정이 이어진 막대(band)로,
// 같은 날 여러 일정은 레인(lane)으로 쌓임(구글캘린더 월간뷰 방식, 주 경계에서 줄바꿈).
// 프로젝트 추가/수정/순서/삭제는 우측 패널(좁은 화면은 상단) 프로젝트 바에서 인라인으로(장기과제 패널과 같은 감각).
// 프로젝트 삭제 = is_active=false(소프트) — 그 프로젝트 일정은 숨겨질 뿐 보존, 복원 가능.
// project_id 없는 일정 = (미분류) 행.
// 등록/수정 = 상단 고정 등록줄(모달 없음). 칸 클릭 → 등록줄에 프로젝트·날짜 채움,
// 막대 클릭 → 등록줄이 수정 모드. 마우스 드래그: 빈 칸 끌기=기간 선택, 막대 끌기=이동(다른
// 프로젝트 행에 놓으면 프로젝트도 이동), 막대 양 끝 손잡이=시작/종료일 조절. 놓는 즉시 저장.
// 터치는 드래그 없이 탭만(스크롤 충돌) — 등록줄 ‹ › 로 하루씩 이동.
// 기간으로 신규 등록 = 하루짜리 일정 N건(날짜별 완료 체크). 옛 기간 막대는 수정 모드 [날짜별로 나누기].
// 휴무일 = 날짜 헤더 체크박스로 그 날만 지정 → 헤더+칸 전체 음영(OFF_BG).
// 루틴(촬영1·촬영2, 마이그 288) = 단계가 있는 프로젝트. 패널(RoutinePanel)의 단계를 끌거나 눌러서 날짜에 넣음.
// 루틴 프로젝트는 일반 프로젝트에 소속될 수 있음(마이그 289) → 달력에서 소속 프로젝트 바로 아래 "ㄴ 촬영1" 줄.
// 소속 프로젝트를 삭제하면 소속 루틴도 같이 숨김(visibleProjects), 복원하면 다시 보임.
// 루틴 줄은 일정이 있는 주에만 나옴 — 맞물린 촬영끼리 줄·색으로 구분하면서 달력이 안 길어지게. 단계 일정은 다른 줄로 못 옮김.
// 지난 주는 기본 접힘(지난 달을 볼 때는 전부 펼침). 칸 맨 아래 빈 줄 = 꽉 찬 칸에서도 클릭/끌기 시작 가능.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { styles } from "@/common/styles";
import {
  isoDate, loadEvents, addDailyEvents, deleteEvent, toggleEventDone, updateEvent,
  loadOffDays, setOffDay,
  loadProjects, addProject, updateProject, visibleProjects,
  type ScheduleEvent, type ScheduleProject,
} from "@/lib/routines";
import {
  loadRoutines, startRoutine, updateStep, placeStep, unplaceStep,
  type RoutineStep, type RoutineTemplate,
} from "@/lib/scheduleRoutines";
import RoutinePanel from "@/components/routines/RoutinePanel";
import { COLOR_KEYS, colorOf, pickRoutineColor } from "@/components/routines/projectColors";
import { loadHolidays, shortHolidayName, type HolidayMap } from "@/lib/holidays";

const CAL_DOW = ["월", "화", "수", "목", "금", "토", "일"];
const SAT = 5;
const SUN = 6;
const OFF_BG = "bg-gray-300";
const UNASSIGNED_CHIP = "bg-gray-200 text-gray-700";
const DONE_CHIP = "bg-gray-100 text-gray-400";
const UNASSIGNED = "__unassigned__";
const DRAG_THRESHOLD_PX = 4;
const LONG_RANGE_DAYS = 31; // 넘으면 등록 전 확인(날짜 잘못 골라 수백 건 생기는 것 방지)

function fmtMD(iso: string): string {
  const [, mo, da] = iso.split("-");
  return `${Number(mo)}/${Number(da)}`;
}
function isoToUtc(iso: string): number {
  const [yy, mm, dd] = iso.split("-").map(Number);
  return Date.UTC(yy, mm - 1, dd);
}
function dayDiff(fromIso: string, toIso: string): number {
  return Math.round((isoToUtc(toIso) - isoToUtc(fromIso)) / 86400000);
}
function addDays(iso: string, n: number): string {
  const d = new Date(isoToUtc(iso) + n * 86400000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}
function daysInRange(startIso: string, endIso: string): string[] {
  return Array.from({ length: dayDiff(startIso, endIso) + 1 }, (_, i) => addDays(startIso, i));
}

type DaySlot = { d: number; iso: string; inMonth: boolean };
type Seg = { e: ScheduleEvent; isStart: boolean; isEnd: boolean };
type WeekCol = { iso: string; lanes: (Seg | null)[] };

// 한 주(7일)의 일정에 레인(0,1,2..)을 배정. 같은 일정은 그 주 안에서 항상 같은 레인 →
// 이어진 막대로 보임(주 경계에서는 새로 배정 — 자연스러운 줄바꿈).
function layoutWeek(week: DaySlot[], events: ScheduleEvent[]): { maxLanes: number; cols: WeekCol[] } {
  const firstIso = week[0].iso;
  const lastIso = week[week.length - 1].iso;
  const clipped = events
    .filter((e) => e.event_date <= lastIso && e.end_date >= firstIso)
    .map((e) => ({
      e,
      cs: e.event_date > firstIso ? e.event_date : firstIso,
      ce: e.end_date < lastIso ? e.end_date : lastIso,
    }))
    // 같은 날 시작 = 등록순(위→아래)
    .sort((a, b) => a.cs.localeCompare(b.cs) || Date.parse(a.e.created_at) - Date.parse(b.e.created_at) || a.e.id.localeCompare(b.e.id));

  const laneEnds: string[] = [];
  const placed: { e: ScheduleEvent; cs: string; ce: string; lane: number }[] = [];
  for (const item of clipped) {
    let lane = laneEnds.findIndex((end) => end < item.cs);
    if (lane === -1) { lane = laneEnds.length; laneEnds.push(item.ce); }
    else laneEnds[lane] = item.ce;
    placed.push({ ...item, lane });
  }
  const maxLanes = laneEnds.length;

  const cols = week.map((slot) => {
    const lanes: (Seg | null)[] = Array(maxLanes).fill(null);
    for (const p of placed) {
      if (slot.iso >= p.cs && slot.iso <= p.ce) {
        lanes[p.lane] = { e: p.e, isStart: slot.iso === p.cs, isEnd: slot.iso === p.ce };
      }
    }
    return { iso: slot.iso, lanes };
  });
  return { maxLanes, cols };
}

// 등록줄 상태. id=null → 신규 등록 모드, id 있음 → 수정 모드
type Form = {
  id: string | null;
  projectId: string; // UNASSIGNED = 미분류
  title: string;
  start: string;
  end: string;
  isDone: boolean;
};

// 드래그 상태. select=빈 칸 끌어 기간 선택, move=막대 이동, resize-*=막대 끝 조절, place=패널의 루틴 단계를 날짜로
type Drag = {
  kind: "select" | "move" | "resize-start" | "resize-end" | "place";
  ev: ScheduleEvent | null;
  step?: RoutineStep; // place 만
  overPanel?: boolean; // 단계 막대를 루틴 패널 위로 끌고 있음 = 놓으면 날짜 빼기
  anchorRow: string;
  anchorIso: string;
  curRow: string;
  curIso: string;
  x0: number;
  y0: number;
  moved: boolean;
  mouse: boolean; // 터치/펜은 드래그 X (탭만)
};

const GRID_COLS = { gridTemplateColumns: "7.5rem repeat(7, minmax(5.5rem, 1fr))" };

export default function ProjectSchedule({ tenantId, side }: { tenantId: string; side?: ReactNode }) {
  const today = new Date();
  const todayIso = isoDate(today);
  const [y, setY] = useState(today.getFullYear());
  const [m, setM] = useState(today.getMonth()); // 0~11
  const [events, setEvents] = useState<ScheduleEvent[]>([]);
  const [projects, setProjects] = useState<ScheduleProject[]>([]);
  const [archived, setArchived] = useState<ScheduleProject[]>([]);
  const [showArchived, setShowArchived] = useState(false);
  const [newProject, setNewProject] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [form, setForm] = useState<Form>({
    id: null, projectId: UNASSIGNED, title: "", start: todayIso, end: todayIso, isDone: false,
  });
  const [drag, setDrag] = useState<Drag | null>(null);
  const [routines, setRoutines] = useState<{ templates: RoutineTemplate[]; steps: RoutineStep[] } | null>(null); // null = 288 적용 전
  const [placing, setPlacing] = useState<RoutineStep | null>(null); // 단계를 누름 → 다음에 누르는 날짜로 들어감
  const [routineErr, setRoutineErr] = useState<string | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  // 확인 팝업 — 브라우저 confirm 은 화면이 어두워져서 자체 팝업(배경 그대로). Enter=확인, Esc=취소
  const [ask, setAsk] = useState<{ message: string; resolve: (ok: boolean) => void } | null>(null);
  function askConfirm(message: string) {
    return new Promise<boolean>((resolve) => setAsk({ message, resolve }));
  }
  function answer(ok: boolean) {
    ask?.resolve(ok);
    setAsk(null);
  }
  useEffect(() => {
    if (!ask) return;
    function onKey(ke: KeyboardEvent) {
      if (ke.key !== "Enter" && ke.key !== "Escape" && ke.key !== "Delete") return;
      ke.preventDefault();
      ke.stopPropagation(); // 등록줄 Enter·선택 일정 Delete/Esc 로 넘어가지 않게
      if (ke.key === "Enter") answer(true);
      if (ke.key === "Escape") answer(false);
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [ask]); // eslint-disable-line react-hooks/exhaustive-deps

  // 달력 칸: 그 달 1일이 속한 주의 월요일 ~ 말일이 속한 주의 일요일 (앞뒤 달 날짜 포함)
  const first = new Date(y, m, 1);
  const last = new Date(y, m + 1, 0);
  const gridStart = new Date(y, m, 1 - (first.getDay() + 6) % 7);
  const gridEnd = new Date(y, m, last.getDate() + (6 - (last.getDay() + 6) % 7));
  const gridStartIso = isoDate(gridStart);
  const gridEndIso = isoDate(gridEnd);

  const weeks: DaySlot[][] = [];
  for (let d = new Date(gridStart); d <= gridEnd; d.setDate(d.getDate() + 1)) {
    if (d.getDay() === 1) weeks.push([]);
    weeks[weeks.length - 1].push({ d: d.getDate(), iso: isoDate(d), inMonth: d.getMonth() === m });
  }

  const [showPastWeeks, setShowPastWeeks] = useState(false);
  const pastWeekCount = weeks.filter((w) => w[w.length - 1].iso < todayIso).length;
  const allPast = pastWeekCount === weeks.length;
  const visibleWeeks = showPastWeeks || allPast ? weeks : weeks.slice(pastWeekCount);

  const reloadEvents = useCallback(async () => {
    setEvents(await loadEvents(tenantId, gridStartIso, gridEndIso));
  }, [tenantId, gridStartIso, gridEndIso]);
  const reloadProjects = useCallback(async () => {
    const [act, arc] = await Promise.all([loadProjects(tenantId, true), loadProjects(tenantId, false)]);
    setProjects(act);
    setArchived(arc);
    return act;
  }, [tenantId]);
  useEffect(() => { reloadEvents(); }, [reloadEvents]);
  const reloadRoutines = useCallback(async () => { setRoutines(await loadRoutines(tenantId)); }, [tenantId]);
  useEffect(() => { reloadRoutines(); }, [reloadRoutines]);
  const reloadAll = useCallback(async () => {
    await Promise.all([reloadEvents(), reloadProjects(), reloadRoutines()]);
  }, [reloadEvents, reloadProjects, reloadRoutines]);
  // 공휴일(대체공휴일 포함) — 날짜 헤더 빨간색+이름 표시용. 달력 범위가 연말/연초에 걸치면 두 해 모두
  const [holidays, setHolidays] = useState<HolidayMap>({});
  const gridStartYear = gridStart.getFullYear();
  const gridEndYear = gridEnd.getFullYear();
  useEffect(() => {
    loadHolidays([gridStartYear, gridEndYear]).then(setHolidays);
  }, [gridStartYear, gridEndYear]);
  // 휴무일 — 날짜별 지정. 저장 실패 시 되돌리고 알림(체크된 것처럼 보였다가 사라지지 않게)
  const [offDays, setOffDays] = useState<Set<string>>(new Set());
  useEffect(() => {
    loadOffDays(tenantId, gridStartIso, gridEndIso).then((ds) => setOffDays(new Set(ds)));
  }, [tenantId, gridStartIso, gridEndIso]);
  function applyOffDay(iso: string, isOff: boolean) {
    setOffDays((prev) => {
      const next = new Set(prev);
      if (isOff) next.add(iso); else next.delete(iso);
      return next;
    });
  }
  async function toggleOffDay(iso: string, isOff: boolean) {
    applyOffDay(iso, isOff); // optimistic
    if (!(await setOffDay(tenantId, iso, isOff))) {
      applyOffDay(iso, !isOff);
      alert("휴무일 저장에 실패했습니다.");
    }
  }
  useEffect(() => {
    // 첫 로드 시 등록줄 프로젝트 기본값 = 첫 프로젝트
    reloadProjects().then((act) => {
      const first = act.find((p) => !p.template_id) ?? act[0];
      if (first) setForm((f) => (f.id === null && f.projectId === UNASSIGNED ? { ...f, projectId: first.id } : f));
    });
  }, [reloadProjects]);

  const shownProjects = visibleProjects(projects);
  const plainProjects = shownProjects.filter((p) => !p.template_id);
  const routineProjects = shownProjects.filter((p) => p.template_id);
  const activeIds = new Set(shownProjects.map((p) => p.id));
  const parentEnabled = projects.some((p) => p.parent_id !== undefined); // 289 적용 후에만 칸이 있음
  const childrenOf = (id: string) => routineProjects.filter((r) => r.parent_id === id);
  const formProjectValid = form.projectId === UNASSIGNED || activeIds.has(form.projectId);

  function prevMonth() { if (m === 0) { setY(y - 1); setM(11); } else setM(m - 1); }
  function nextMonth() { if (m === 11) { setY(y + 1); setM(0); } else setM(m + 1); }
  function goToday() { setY(today.getFullYear()); setM(today.getMonth()); }

  // ── 드래그 미리보기: 끄는 중인 일정은 예상 위치로 그림 ──
  function dragResult(dr: Drag): ScheduleEvent | null {
    if (!dr.ev || !dr.moved) return null;
    const e = dr.ev;
    if (dr.kind === "move") {
      const delta = dayDiff(dr.anchorIso, dr.curIso);
      return {
        ...e,
        event_date: addDays(e.event_date, delta),
        end_date: addDays(e.end_date, delta),
        project_id: e.step_id ? e.project_id : dr.curRow === UNASSIGNED ? null : dr.curRow,
      };
    }
    if (dr.kind === "resize-end") return { ...e, end_date: dr.curIso < e.event_date ? e.event_date : dr.curIso };
    if (dr.kind === "resize-start") return { ...e, event_date: dr.curIso > e.end_date ? e.end_date : dr.curIso };
    return null;
  }
  const preview = drag ? dragResult(drag) : null;
  const shown = preview ? events.map((e) => (e.id === preview.id ? preview : e)) : events;
  const selRange = drag && drag.kind === "select"
    ? { row: drag.anchorRow, from: drag.anchorIso < drag.curIso ? drag.anchorIso : drag.curIso, to: drag.anchorIso < drag.curIso ? drag.curIso : drag.anchorIso }
    : null;

  // ── 행 구성: (미분류: 이 화면 범위에 미분류 일정 있을 때만, 맨 위) + 활성 프로젝트 전부 ──
  // 삭제(보관)된 프로젝트의 일정은 숨김(데이터는 보존).
  const unassignedEvents = shown.filter((e) => !e.project_id);
  const rows: { key: string; label: string; dot: string; chip?: string; child?: boolean; events: ScheduleEvent[] }[] = [
    ...(unassignedEvents.length > 0 || drag?.kind === "move"
      ? [{ key: UNASSIGNED, label: "(미분류)", dot: "bg-gray-300", events: unassignedEvents }]
      : []),
    // 일반 프로젝트 → 바로 아래 소속 루틴 → 맨 끝에 소속 없는 루틴
    ...[
      ...plainProjects.flatMap((p) => [p, ...childrenOf(p.id)]),
      ...routineProjects.filter((r) => !r.parent_id || !plainProjects.some((p) => p.id === r.parent_id)),
    ].map((p) => ({
      key: p.id, label: p.name, dot: colorOf(p.color).dot,
      chip: p.template_id ? colorOf(p.color).chip : undefined, // 있으면 루틴 줄
      child: !!p.parent_id,
      events: shown.filter((e) => e.project_id === p.id),
    })),
  ];
  const projectColor = new Map(projects.map((p) => [p.id, p.color]));
  function chipClass(e: ScheduleEvent): string {
    if (e.is_done) return DONE_CHIP;
    if (e.project_id && activeIds.has(e.project_id)) return colorOf(projectColor.get(e.project_id)!).chip;
    return UNASSIGNED_CHIP;
  }

  // ── 등록줄 ──
  const formSaved = form.id ? events.find((x) => x.id === form.id) ?? null : null;
  function fillNew(rowKey: string, start: string, end: string) {
    setForm((f) => ({
      id: null, projectId: rowKey, start, end, isDone: false,
      // 수정 모드였다면 내용 비움, 신규 입력 중이었다면 쓰던 제목 유지
      title: f.id ? "" : f.title,
    }));
    setTimeout(() => titleRef.current?.focus(), 0);
  }
  function loadEdit(e: ScheduleEvent) {
    setForm({
      id: e.id,
      projectId: e.project_id && activeIds.has(e.project_id) ? e.project_id : UNASSIGNED,
      title: e.title, start: e.event_date, end: e.end_date, isDone: e.is_done,
    });
    (document.activeElement as HTMLElement | null)?.blur(); // 입력칸에 커서가 남으면 Delete 가 글자 지우기로 감
  }
  function resetForm() {
    setForm((f) => ({ ...f, id: null, title: "", isDone: false }));
  }
  async function submitForm(f: Form = form) {
    if (!f.title.trim()) return;
    const projectId = f.projectId === UNASSIGNED ? null : f.projectId;
    const end = f.end >= f.start ? f.end : f.start;
    if (f.id === null) {
      const dates = daysInRange(f.start, end);
      if (dates.length > LONG_RANGE_DAYS && !(await askConfirm(`${dates.length}일치 일정이 하루씩 등록됩니다. 계속할까요?`))) return;
      setForm({ ...f, title: "" }); // 프로젝트·날짜 유지 → 연속 입력
      await addDailyEvents(tenantId, dates, f.title, null, null, projectId);
    } else {
      const patch = { title: f.title.trim(), event_date: f.start, end_date: end, project_id: projectId };
      setEvents((prev) => prev.map((x) => (x.id === f.id ? { ...x, ...patch } : x))); // optimistic
      resetForm();
      await updateEvent(f.id, patch);
      if (formSaved?.step_id) reloadRoutines();
    }
    reloadEvents();
  }
  // ‹ › 하루씩 이동. 수정 모드면 즉시 저장(드래그와 같은 감각)
  async function nudge(n: number) {
    const f = { ...form, start: addDays(form.start, n), end: addDays(form.end, n) };
    setForm(f);
    if (f.id && f.title.trim()) {
      const projectId = f.projectId === UNASSIGNED ? null : f.projectId;
      const patch = { title: f.title.trim(), event_date: f.start, end_date: f.end, project_id: projectId };
      setEvents((prev) => prev.map((x) => (x.id === f.id ? { ...x, ...patch } : x))); // optimistic
      await updateEvent(f.id, patch);
      if (formSaved?.step_id) reloadRoutines();
    }
  }
  async function toggleFormDone() {
    if (!form.id) return;
    const id = form.id;
    const isDone = !form.isDone;
    setForm({ ...form, isDone });
    setEvents((prev) => prev.map((x) => (x.id === id ? { ...x, is_done: isDone } : x))); // optimistic
    await toggleEventDone(id, isDone);
    if (formSaved?.step_id) reloadRoutines();
  }
  async function removeFormEvent() {
    const isStep = !!formSaved?.step_id;
    if (!form.id || !(await askConfirm(isStep ? `'${form.title}' 단계를 달력에서 뺄까요?\n단계는 루틴에 그대로 남습니다.` : `'${form.title}' 일정을 삭제할까요?`))) return;
    const id = form.id;
    resetForm();
    setEvents((prev) => prev.filter((x) => x.id !== id)); // optimistic
    await deleteEvent(id);
    if (isStep) reloadRoutines();
  }
  // 선택한 일정: Delete=삭제, Esc=선택 해제. 입력칸에 커서가 있으면 글자 편집이 우선
  useEffect(() => {
    if (!form.id) return;
    function onKey(ke: KeyboardEvent) {
      if ((ke.target as HTMLElement).closest("input, textarea, select")) return;
      if (ke.key === "Delete") removeFormEvent();
      if (ke.key === "Escape") resetForm();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [form.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // 옛 기간 막대 → 하루짜리 N건. 새 건 등록 성공 후에만 원본 삭제(실패해도 일정 유실 없음)
  async function splitFormEvent() {
    if (!formSaved) return;
    const e = formSaved;
    const dates = daysInRange(e.event_date, e.end_date);
    if (!(await askConfirm(`'${e.title}' 일정을 ${dates.length}일로 나눌까요?`))) return;
    resetForm();
    if (await addDailyEvents(tenantId, dates, e.title, e.assignee, e.memo, e.project_id, e.is_done)) await deleteEvent(e.id);
    reloadEvents();
  }

  // ── 드래그(포인터) ──
  function beginDrag(ev: React.PointerEvent, kind: Drag["kind"], rowKey: string, iso: string, target: ScheduleEvent | null, step?: RoutineStep) {
    if (ev.button !== 0) return;
    ev.stopPropagation();
    if (ev.pointerType === "mouse") ev.preventDefault(); // 텍스트 선택 방지
    const dr: Drag = {
      kind, ev: target, step, anchorRow: rowKey, anchorIso: iso, curRow: rowKey, curIso: iso,
      x0: ev.clientX, y0: ev.clientY, moved: false, mouse: ev.pointerType === "mouse",
    };
    dragRef.current = dr;
    setDrag(dr);
  }

  useEffect(() => {
    if (!drag) return;
    function onMove(pe: PointerEvent) {
      const dr = dragRef.current;
      if (!dr) return;
      const far = Math.abs(pe.clientX - dr.x0) + Math.abs(pe.clientY - dr.y0) > DRAG_THRESHOLD_PX;
      if (!dr.mouse) {
        if (far) { dragRef.current = null; setDrag(null); } // 터치 = 스크롤로 간주, 취소
        return;
      }
      const under = document.elementFromPoint(pe.clientX, pe.clientY) as HTMLElement | null;
      const cell = under?.closest<HTMLElement>("[data-iso]");
      const next: Drag = { ...dr, moved: dr.moved || far };
      if (cell) {
        next.curIso = cell.dataset.iso!;
        // 이동만 다른 행으로 넘어감. 기간 선택/끝 조절은 시작 행 고정
        if (dr.kind === "move") next.curRow = cell.dataset.row ?? dr.curRow; // 날짜 머리칸 = 줄 그대로
      } else if (dr.kind === "place") next.curIso = ""; // 달력 밖에 놓으면 아무 일도 없음
      next.overPanel = dr.kind === "move" && !!dr.ev?.step_id && !!under?.closest("[data-routine-panel]");
      if (next.curIso !== dr.curIso || next.curRow !== dr.curRow || next.moved !== dr.moved || next.overPanel !== !!dr.overPanel) {
        dragRef.current = next;
        setDrag(next);
      }
    }
    async function onUp() {
      const dr = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (!dr) return;
      if (dr.kind === "place") {
        if (!dr.moved) setPlacing((p) => (p?.id === dr.step!.id ? null : dr.step!)); // 누르기 = 날짜 고르기
        else if (dr.curIso) putStep(dr.step!, dr.curIso);
        return;
      }
      if (placing && !dr.moved) { putStep(placing, dr.curIso); return; }
      if (dr.kind === "select") {
        const [s, e] = dr.anchorIso < dr.curIso ? [dr.anchorIso, dr.curIso] : [dr.curIso, dr.anchorIso];
        fillNew(dr.anchorRow, s, dr.moved ? e : s);
        return;
      }
      if (!dr.ev) return;
      if (!dr.moved) { loadEdit(dr.ev); return; } // 클릭 = 수정 모드
      if (dr.overPanel) { takeOut(dr.ev); return; }
      const r = dragResult(dr);
      if (!r) return;
      const patch = { event_date: r.event_date, end_date: r.end_date, project_id: r.project_id };
      setEvents((prev) => prev.map((x) => (x.id === r.id ? { ...x, ...patch } : x))); // optimistic
      // 등록줄에 같은 일정이 수정 중이면 날짜/프로젝트 동기화
      setForm((f) => (f.id === r.id
        ? { ...f, start: r.event_date, end: r.end_date, projectId: r.project_id ?? UNASSIGNED }
        : f));
      await updateEvent(r.id, patch);
      if (r.step_id) reloadRoutines();
    }
    function onCancel() { dragRef.current = null; setDrag(null); }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
  }, [drag !== null]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── 루틴 단계 ──
  async function putStep(s: RoutineStep, iso: string) {
    setPlacing(null);
    const len = s.event ? dayDiff(s.event.event_date, s.event.end_date) : 0; // 며칠짜리였으면 길이 유지
    setRoutineErr(await placeStep(tenantId, s, iso, addDays(iso, len)));
    if (form.id && form.id === s.event?.id) resetForm();
    await Promise.all([reloadEvents(), reloadRoutines()]);
  }
  async function takeOut(e: ScheduleEvent) {
    setEvents((prev) => prev.filter((x) => x.id !== e.id)); // optimistic
    if (form.id === e.id) resetForm();
    setRoutineErr(await unplaceStep(e.id));
    await Promise.all([reloadEvents(), reloadRoutines()]);
  }
  async function toggleStep(s: RoutineStep) {
    const isDone = !s.is_done;
    setRoutines((r) => r && { ...r, steps: r.steps.map((x) => (x.id === s.id ? { ...x, is_done: isDone } : x)) }); // optimistic
    if (form.id && form.id === s.event?.id) setForm((f) => ({ ...f, isDone }));
    setRoutineErr(await updateStep(s.id, { is_done: isDone }));
    await Promise.all([reloadEvents(), reloadRoutines()]);
  }
  async function startFrom(t: RoutineTemplate, parentId: string | null) {
    const open = routineProjects.filter((p) => routines?.steps.some((s) => s.project_id === p.id && !s.is_done));
    setRoutineErr(await startRoutine(t.id, pickRoutineColor(open.map((p) => p.color)), parentEnabled ? parentId : null));
    await reloadAll();
  }
  async function setParent(p: ScheduleProject, parentId: string | null) {
    setProjects((prev) => prev.map((x) => (x.id === p.id ? { ...x, parent_id: parentId } : x))); // optimistic
    const err = await updateProject(p.id, { parent_id: parentId });
    if (err) { setRoutineErr(err); reloadProjects(); }
  }
  useEffect(() => {
    if (!placing) return;
    function onKey(ke: KeyboardEvent) { if (ke.key === "Escape") setPlacing(null); }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [placing]);

  // ── 프로젝트 인라인 관리 ──
  async function createProject() {
    const name = newProject.trim();
    if (!name) return;
    setNewProject("");
    const color = COLOR_KEYS[plainProjects.length % COLOR_KEYS.length];
    const maxOrder = projects.reduce((mx, p) => Math.max(mx, p.sort_order), 0);
    await addProject(tenantId, name, color, maxOrder + 1);
    reloadProjects();
  }
  function startRename(p: ScheduleProject) { setRenamingId(p.id); setRenameText(p.name); }
  async function saveRename() {
    if (!renamingId) return;
    const id = renamingId;
    const name = renameText.trim();
    setRenamingId(null);
    if (!name) return;
    setProjects((prev) => prev.map((p) => (p.id === id ? { ...p, name } : p))); // optimistic
    await updateProject(id, { name });
  }
  async function cycleColor(p: ScheduleProject) {
    const next = COLOR_KEYS[(COLOR_KEYS.indexOf(p.color) + 1) % COLOR_KEYS.length];
    setProjects((prev) => prev.map((x) => (x.id === p.id ? { ...x, color: next } : x))); // optimistic
    await updateProject(p.id, { color: next });
  }
  // 순서 이동: 이웃과 자리 바꾼 뒤 index 로 sort_order 재정렬(어긋난 것만 업데이트)
  async function move(idx: number, dir: -1 | 1) {
    const to = idx + dir;
    if (to < 0 || to >= plainProjects.length) return;
    const next = [...plainProjects];
    [next[idx], next[to]] = [next[to], next[idx]];
    const changed = next
      .map((p, i) => ({ p, i: i + 1 }))
      .filter(({ p, i }) => p.sort_order !== i);
    const order = new Map(next.map((p, i) => [p.id, i + 1]));
    setProjects((prev) => prev.map((p) => (order.has(p.id) ? { ...p, sort_order: order.get(p.id)! } : p))); // optimistic
    await Promise.all(changed.map(({ p, i }) => updateProject(p.id, { sort_order: i })));
  }
  async function removeProject(p: ScheduleProject) {
    const kids = childrenOf(p.id).map((k) => k.name);
    const kidLine = kids.length > 0 ? `\n소속된 ${kids.join(", ")}도 같이 숨겨지고, 복원하면 같이 돌아옵니다.` : "";
    if (!(await askConfirm(`'${p.name}' 프로젝트를 삭제할까요?\n등록된 일정은 지워지지 않고 '삭제된 프로젝트'에서 복원할 수 있습니다.${kidLine}`))) return;
    setProjects((prev) => prev.filter((x) => x.id !== p.id)); // optimistic
    if (form.projectId === p.id) setForm((f) => ({ ...f, projectId: UNASSIGNED }));
    await updateProject(p.id, { is_active: false });
    reloadProjects();
    reloadRoutines();
  }
  async function restoreProject(p: ScheduleProject) {
    const maxOrder = projects.reduce((mx, x) => Math.max(mx, x.sort_order), 0);
    setArchived((prev) => prev.filter((x) => x.id !== p.id)); // optimistic
    await updateProject(p.id, { is_active: true, sort_order: maxOrder + 1 });
    reloadProjects();
    reloadRoutines();
  }

  const editing = form.id !== null;
  const smallInput = `${styles.inputMd} px-2 py-1.5 text-sm`;

  const projectBar = (
    <div className="p-3 pb-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs font-semibold text-gray-500 uppercase tracking-wider mr-1">프로젝트</span>
        {plainProjects.map((p, i) => renamingId === p.id ? (
          <input key={p.id} value={renameText} onChange={(e) => setRenameText(e.target.value)} autoFocus
            onKeyDown={(e) => { if (e.key === "Enter") saveRename(); if (e.key === "Escape") setRenamingId(null); }}
            onBlur={saveRename}
            className={`${styles.inputMd} w-32 px-2 py-1 text-xs`} />
        ) : (
          <span key={p.id} className="group flex items-center gap-1 pl-1.5 pr-2 py-1 bg-gray-50 border border-gray-200 rounded-full text-xs">
            <button onClick={() => cycleColor(p)} title="색 바꾸기"
              className={`w-3 h-3 rounded-full shrink-0 ${colorOf(p.color).dot}`} />
            <button onClick={() => startRename(p)} title="이름 수정" className="text-black">{p.name}</button>
            <span className="hidden group-hover:flex items-center gap-1 ml-0.5">
              <button onClick={() => move(i, -1)} disabled={i === 0} title="앞으로"
                className="text-gray-300 hover:text-black disabled:invisible">‹</button>
              <button onClick={() => move(i, 1)} disabled={i === plainProjects.length - 1} title="뒤로"
                className="text-gray-300 hover:text-black disabled:invisible">›</button>
              <button onClick={() => removeProject(p)} title="삭제" className="text-gray-300 hover:text-rose-500">✕</button>
            </span>
          </span>
        ))}
        <span className="flex items-center gap-1">
          <input value={newProject} onChange={(e) => setNewProject(e.target.value)} placeholder="+ 프로젝트 추가"
            onKeyDown={(e) => { if (e.key === "Enter") createProject(); }}
            className={`${styles.inputMd} w-36 px-2 py-1 text-xs`} />
          {newProject.trim() && <button onClick={createProject} className={`${styles.btnSmall} shrink-0`}>추가</button>}
        </span>
        {archived.length > 0 && (
          <button onClick={() => setShowArchived(!showArchived)} className="ml-auto text-xs text-gray-400 hover:text-black">
            삭제된 프로젝트 ({archived.length}) {showArchived ? "▴" : "▾"}
          </button>
        )}
      </div>
      {showArchived && archived.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 mt-2 pt-2 border-t border-gray-100">
          {archived.map((p) => (
            <span key={p.id} className="flex items-center gap-1 pl-1.5 pr-2 py-1 bg-gray-50 border border-dashed border-gray-300 rounded-full text-xs text-gray-400">
              <span className={`w-3 h-3 rounded-full shrink-0 opacity-40 ${colorOf(p.color).dot}`} />
              {p.name}
              <button onClick={() => restoreProject(p)} className="ml-1 text-gray-400 hover:text-black">복원</button>
            </span>
          ))}
        </div>
      )}
    </div>
  );

  const routinePanel = routines && (
    <RoutinePanel tenantId={tenantId} todayIso={todayIso} templates={routines.templates} projects={routineProjects} steps={routines.steps}
      parents={parentEnabled ? plainProjects : null} onSetParent={setParent}
      placingId={placing?.id ?? null} dropActive={!!drag?.overPanel}
      onStart={startFrom} onStepPointerDown={(ev, s) => beginDrag(ev, "place", "", "", null, s)} onToggleDone={toggleStep}
      onRename={async (p, name) => {
        setProjects((prev) => prev.map((x) => (x.id === p.id ? { ...x, name } : x))); // optimistic
        await updateProject(p.id, { name });
      }}
      onCycleColor={cycleColor} onRemove={removeProject} askConfirm={askConfirm} onChanged={reloadAll} onError={setRoutineErr} />
  );
  const projectNameOf = (id: string) => projects.find((p) => p.id === id)?.name ?? "";
  const dropIso = drag?.kind === "place" && drag.moved ? drag.curIso : "";

  return (
    <div className="flex gap-4 items-start">
      <div className="flex-1 min-w-0 max-w-6xl mx-auto space-y-3">
        {ask && (
          <div className="fixed left-1/2 top-24 -translate-x-1/2 z-50 w-max max-w-[90vw] bg-white border border-gray-300 rounded-xl shadow-lg p-4">
            <div className="text-sm text-black whitespace-pre-line">{ask.message}</div>
            <div className="flex justify-end gap-1.5 mt-3">
              <button onClick={() => answer(false)} className={styles.btnSmallGhost}>취소</button>
              <button onClick={() => answer(true)} className={`${styles.btnPrimary} py-1.5`}>확인</button>
            </div>
          </div>
        )}
        {/* 등록줄 — 스크롤해도 상단 고정 */}
        <div className="sticky top-12 z-20 bg-white border border-gray-200 rounded-xl shadow-sm">
          {/* 좁은 화면(우측 패널 숨김)에서만 여기에 프로젝트 바 */}
          <div className="xl:hidden">{projectBar}</div>

          {placing && (
            <div className="flex items-center gap-2 px-3 py-2 bg-sky-50 text-sm text-black xl:rounded-t-xl">
              <span className="flex-1"><b>{projectNameOf(placing.project_id)} {placing.title}</b> 넣을 날짜를 달력에서 누르세요</span>
              <button onClick={() => setPlacing(null)} className={styles.btnSmallGhost}>취소</button>
            </div>
          )}
          {routineErr && (
            <div className={`${styles.msgError} m-2 flex items-center gap-2`}>
              <span className="flex-1">{routineErr}</span>
              <button onClick={() => setRoutineErr(null)} aria-label="닫기">✕</button>
            </div>
          )}

          {/* 등록줄 (신규/수정 겸용) */}
          <div className={"flex flex-wrap items-center gap-1.5 px-3 py-2 border-t xl:border-t-0 rounded-b-xl xl:rounded-xl " +
            (editing ? "bg-amber-50 border-amber-200" : "bg-gray-50 border-gray-100")}>
            {editing && <span className="text-xs font-bold text-amber-700 shrink-0">수정중 ▸</span>}
            <select value={formProjectValid ? form.projectId : UNASSIGNED}
              disabled={!!formSaved?.step_id}
              onChange={(e) => setForm({ ...form, projectId: e.target.value })}
              className={`${smallInput} w-auto max-w-[9rem]`}>
              {shownProjects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              <option value={UNASSIGNED}>(미분류)</option>
            </select>
            <input ref={titleRef} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })}
              placeholder="일정 제목 (Enter)"
              onKeyDown={(e) => { if (e.key === "Enter") submitForm(); if (e.key === "Escape" && editing) resetForm(); }}
              className={`${smallInput} flex-1 min-w-[10rem] w-auto`} />
            <div className="flex items-center gap-0.5">
              <button onClick={() => nudge(-1)} title="하루 앞으로" className="px-1.5 text-gray-400 hover:text-black text-lg leading-none">‹</button>
              <input type="date" value={form.start}
                onChange={(e) => setForm({ ...form, start: e.target.value, end: form.end < e.target.value ? e.target.value : form.end })}
                className={`${smallInput} w-[8.5rem]`} />
              <span className="text-xs text-gray-400">~</span>
              <input type="date" value={form.end} min={form.start}
                onChange={(e) => setForm({ ...form, end: e.target.value })}
                className={`${smallInput} w-[8.5rem]`} />
              <button onClick={() => nudge(1)} title="하루 뒤로" className="px-1.5 text-gray-400 hover:text-black text-lg leading-none">›</button>
            </div>
            <button onClick={() => submitForm()} disabled={!form.title.trim()} className={`${styles.btnPrimary} py-1.5`}>
              {editing ? "저장" : "추가"}
            </button>
            {editing && (
              <>
                <button onClick={toggleFormDone}
                  className={"text-xs " + (form.isDone ? "text-emerald-600 hover:text-emerald-700" : "text-gray-400 hover:text-emerald-600")}>
                  {form.isDone ? "✓ 완료됨" : "완료"}
                </button>
                {formSaved && !formSaved.step_id && formSaved.event_date !== formSaved.end_date && (
                  <button onClick={splitFormEvent} className="text-xs text-gray-400 hover:text-black">날짜별로 나누기</button>
                )}
                <button onClick={removeFormEvent} className="text-xs text-gray-400 hover:text-rose-500">{formSaved?.step_id ? "달력에서 빼기" : "삭제"}</button>
                <button onClick={resetForm} className="text-xs text-gray-400 hover:text-black">취소</button>
              </>
            )}
          </div>
        </div>

        {/* 좁은 화면: 루틴 패널은 달력 위 */}
        <div className="xl:hidden">{routinePanel}</div>

        {/* 달력 — 주 블록 × 프로젝트 행 */}
        <div className="bg-white border border-gray-200 rounded-xl p-4">
          <div className="flex items-center justify-center gap-2 mb-3 relative">
            <button onClick={prevMonth} className="text-gray-400 hover:text-black text-2xl px-3 py-1 leading-none">‹</button>
            <span className="text-lg font-bold text-black">{y}년 {m + 1}월</span>
            <button onClick={nextMonth} className="text-gray-400 hover:text-black text-2xl px-3 py-1 leading-none">›</button>
            <button onClick={goToday} className={`${styles.btnSmallGhost} absolute right-0`}>오늘</button>
          </div>

          <div className={"overflow-x-auto " + (drag?.moved ? "select-none" : "")}
            style={drag?.moved ? { cursor: drag.kind === "move" ? "grabbing" : drag.kind === "select" ? "cell" : "ew-resize" } : undefined}>
            <div className="min-w-[46rem] space-y-3">
              {pastWeekCount > 0 && !allPast && (
                <button onClick={() => setShowPastWeeks(!showPastWeeks)}
                  className="w-full py-1.5 text-xs text-gray-500 hover:text-black bg-gray-50 border border-gray-100 rounded-lg">
                  지난 주 {pastWeekCount}개 {showPastWeeks ? "접기 ▴" : "펼치기 ▾"}
                </button>
              )}
              {visibleWeeks.map((week) => (
                <div key={week[0].iso} className="border border-gray-100 rounded-lg overflow-hidden">
                  {/* 주 날짜 헤더 */}
                  <div className="grid bg-gray-50 border-b border-gray-100" style={GRID_COLS}>
                    <div className="sticky left-0 bg-gray-50 z-10" />
                    {week.map((slot, ci) => {
                      const isToday = slot.iso === todayIso;
                      const holiday = holidays[slot.iso];
                      const isOff = offDays.has(slot.iso);
                      const dowColor = isOff ? "text-gray-700" : ci === SUN || holiday ? "text-rose-400" : ci === SAT ? "text-blue-400" : "text-gray-400";
                      return (
                        <div key={slot.iso} data-iso={slot.iso} title={holiday ? holiday.join(", ") : undefined}
                          onClick={(ev) => { if (placing && !(ev.target as HTMLElement).closest("input")) putStep(placing, slot.iso); }}
                          className={"flex items-center gap-1 px-1.5 py-1 text-xs min-w-0 " + (dropIso === slot.iso ? "bg-sky-200 " : isOff ? `${OFF_BG} ` : "") + (slot.inMonth ? "" : "opacity-40")}>
                          <span className={dowColor}>{CAL_DOW[ci]}</span>
                          <span className={"w-5 h-5 shrink-0 flex items-center justify-center rounded-full " +
                            (isToday ? "bg-black text-white font-bold" : holiday ? "text-rose-500" : "text-gray-700")}>
                            {slot.d}
                          </span>
                          {holiday && <span className="text-[10px] text-rose-500 truncate">{shortHolidayName(holiday)}</span>}
                          <input type="checkbox" checked={isOff} title="휴무일"
                            onChange={(e) => toggleOffDay(slot.iso, e.target.checked)}
                            className="ml-auto w-3.5 h-3.5 shrink-0 cursor-pointer accent-gray-700" />
                        </div>
                      );
                    })}
                  </div>

                  {/* 프로젝트 행 */}
                  {rows.length === 0 ? (
                    <div className="text-xs text-gray-300 py-3 text-center">위에서 프로젝트를 추가하세요</div>
                  ) : rows.map((row) => {
                    const { cols, maxLanes } = layoutWeek(week, row.events);
                    if (row.chip && maxLanes === 0) return null; // 루틴 줄은 일정 있는 주에만
                    return (
                      <div key={row.key} className="grid border-b border-gray-50 last:border-b-0" style={GRID_COLS}>
                        <div className={"sticky left-0 bg-white z-10 flex items-start gap-1 py-1.5 pr-2 text-xs border-r border-gray-100 " + (row.child ? "pl-3" : "pl-2")}>
                          {row.child && <span className="mt-0.5 text-gray-400 shrink-0">ㄴ</span>}
                          {row.chip ? (
                            <span className={`px-1.5 py-0.5 rounded font-bold truncate ${row.chip}`} title={row.label}>{row.label}</span>
                          ) : (
                            <>
                              <span className={`mt-[3px] w-2 h-2 rounded-full shrink-0 ${row.dot}`} />
                              <span className="text-gray-700 truncate" title={row.label}>{row.label}</span>
                            </>
                          )}
                        </div>
                        {cols.map((col, ci) => {
                          const inMonth = week[ci].inMonth;
                          const isToday = col.iso === todayIso;
                          const inSel = selRange && selRange.row === row.key && col.iso >= selRange.from && col.iso <= selRange.to;
                          const isFormTarget = !editing && form.projectId === row.key && col.iso >= form.start && col.iso <= form.end;
                          return (
                            <div key={col.iso} data-iso={col.iso} data-row={row.key}
                              onPointerDown={(ev) => beginDrag(ev, "select", row.key, col.iso, null)}
                              className={"group/cell min-h-[30px] pt-1 flex flex-col gap-[2px] cursor-pointer border-r border-gray-50 last:border-r-0 " +
                                (inSel || dropIso === col.iso ? "bg-sky-100/70 " : isFormTarget ? "bg-sky-50 " : offDays.has(col.iso) ? `${OFF_BG} ` : isToday ? "bg-amber-50/50 " : "hover:bg-gray-50 ") +
                                (inMonth ? "" : "opacity-50")}>
                              {col.lanes.map((seg, li) => {
                                if (!seg) return <div key={li} className="h-[18px]" />;
                                const e = seg.e;
                                const round = (seg.isStart ? "rounded-l ml-1 " : "") + (seg.isEnd ? "rounded-r mr-1" : "");
                                const showLabel = seg.isStart || ci === 0;
                                const isDragging = drag?.moved && drag.ev?.id === e.id;
                                const isEditing = form.id === e.id;
                                const tip = (e.step_id ? `${row.label} · ` : "") + e.title +
                                  (e.event_date !== e.end_date ? ` (${fmtMD(e.event_date)}~${fmtMD(e.end_date)})` : "");
                                return (
                                  <div key={li} title={tip}
                                    onPointerDown={(ev) => beginDrag(ev, "move", row.key, col.iso, e)}
                                    className={`group/bar relative h-[18px] leading-[18px] text-[11px] px-1 truncate cursor-grab ${chipClass(e)} ${round} ` +
                                      (e.is_done ? "line-through " : "") +
                                      (isDragging ? "opacity-70 shadow " : "hover:brightness-95 ") +
                                      (isEditing ? "ring-2 ring-amber-400 " : "")}>
                                    {showLabel ? e.title : " "}
                                    {seg.isStart && (
                                      <span onPointerDown={(ev) => beginDrag(ev, "resize-start", row.key, col.iso, e)}
                                        className="absolute left-0 top-0 h-full w-1.5 cursor-ew-resize opacity-0 group-hover/bar:opacity-100 bg-black/20 rounded-l" />
                                    )}
                                    {seg.isEnd && (
                                      <span onPointerDown={(ev) => beginDrag(ev, "resize-end", row.key, col.iso, e)}
                                        className="absolute right-0 top-0 h-full w-1.5 cursor-ew-resize opacity-0 group-hover/bar:opacity-100 bg-black/20 rounded-r" />
                                    )}
                                  </div>
                                );
                              })}
                              {/* 등록용 빈 줄 — 막대가 꽉 차도 여기서 클릭/끌기 */}
                              <div className="flex-1 min-h-[18px] flex items-center justify-center text-xs leading-none text-transparent group-hover/cell:text-gray-500">+</div>
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
          <div className="mt-2 text-[11px] text-gray-400">
            날짜 옆 체크=휴무일 · 칸 클릭=날짜 지정 · 칸 끌기=기간 지정(하루씩 따로 등록) · 일정 클릭=선택·수정(Delete=삭제, Esc=해제) ·일정 끌기=이동(다른 프로젝트 행으로도) · 일정 양 끝 끌기=기간 조절
          </div>
        </div>
      </div>
      <aside className="hidden xl:block w-[32rem] shrink-0 sticky top-16 max-h-[calc(100vh-5rem)] overflow-y-auto space-y-3">
        {routinePanel}
        <div className="bg-white border border-gray-200 rounded-xl">{projectBar}</div>
        {side}
      </aside>
    </div>
  );
}
