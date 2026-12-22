"use client";

// 루틴 패널 — 촬영1·촬영2 … 진행도 + 단계 칸. 마이그 288.
// 단계 칸을 달력으로 끌면 그 날짜로(끌기 처리는 ProjectSchedule), 칸을 누르면 "날짜 고르기" → 달력 날짜 누르기(휴대폰).
// 달력 막대를 이 패널로 끌어오면 날짜만 빠짐(data-routine-panel).
// 틀 고치기는 앞으로 만들 루틴에만 적용 — 진행 중인 건 [단계 편집]에서 따로.
// 소속(마이그 289): 시작 버튼 옆에서 고르고(마지막 선택 기억), 카드는 소속 프로젝트별로 묶어 보임. 바꾸기는 [단계 편집].
import { useState, type PointerEvent as RPointerEvent, type ReactNode } from "react";
import { styles } from "@/common/styles";
import { colorOf } from "@/components/routines/projectColors";
import type { ScheduleProject } from "@/lib/routines";
import {
  saveTemplate, removeTemplate, addStep, updateStep, deleteStep,
  type RoutineStep, type RoutineTemplate,
} from "@/lib/scheduleRoutines";

interface Props {
  tenantId: string;
  todayIso: string;
  templates: RoutineTemplate[];
  projects: ScheduleProject[]; // 루틴으로 만든 것만
  parents: ScheduleProject[] | null; // 소속으로 고를 수 있는 일반 프로젝트. null = 289 적용 전(소속 기능 숨김)
  onSetParent: (p: ScheduleProject, parentId: string | null) => void;
  steps: RoutineStep[];
  placingId: string | null;
  dropActive: boolean; // 달력 막대를 패널 위로 끌고 있음
  onStart: (t: RoutineTemplate, parentId: string | null) => Promise<void>;
  onStepPointerDown: (ev: RPointerEvent, s: RoutineStep) => void;
  onToggleDone: (s: RoutineStep) => void;
  onRename: (p: ScheduleProject, name: string) => void;
  onCycleColor: (p: ScheduleProject) => void;
  onRemove: (p: ScheduleProject) => void;
  askConfirm: (message: string) => Promise<boolean>;
  onChanged: () => Promise<void>;
  onError: (message: string) => void;
}

const md = (iso: string) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;
const PARENT_KEY = "schedule.routineParent"; // 마지막에 고른 소속 ("" = 소속 없음)
const splitSteps = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

export default function RoutinePanel(props: Props) {
  const { tenantId, todayIso, templates, projects, steps, placingId, dropActive, askConfirm, onChanged, onError } = props;
  const [starting, setStarting] = useState(false);
  const [showTemplates, setShowTemplates] = useState(false);
  const [tpl, setTpl] = useState<{ id: string | null; name: string; steps: string } | null>(null);
  const [showDone, setShowDone] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; text: string } | null>(null);
  const [newStep, setNewStep] = useState("");
  const [savedParent, setSavedParent] = useState<string | null>(() =>
    typeof window === "undefined" ? null : window.localStorage.getItem(PARENT_KEY));
  const parents = props.parents;
  // 고른 적 없으면 첫 프로젝트, 고른 프로젝트가 지워졌으면 소속 없음
  const startParent = !parents ? null
    : savedParent === null ? parents[0]?.id ?? null
    : parents.some((x) => x.id === savedParent) ? savedParent : null;
  function chooseParent(id: string) {
    setSavedParent(id);
    window.localStorage.setItem(PARENT_KEY, id);
  }
  const parentSelect = (value: string | null, onChange: (id: string) => void, label: string) => parents && (
    <select value={value ?? ""} onChange={(e) => onChange(e.target.value)} aria-label={label}
      className={`${styles.inputMd} px-1.5 py-1 text-xs w-auto max-w-[8rem]`}>
      {parents.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
      <option value="">(소속 없음)</option>
    </select>
  );

  const stepsOf = (id: string) => steps.filter((s) => s.project_id === id);
  const isFinished = (p: ScheduleProject) => { const ss = stepsOf(p.id); return ss.length > 0 && ss.every((s) => s.is_done); };
  const running = projects.filter((p) => !isFinished(p));
  const finished = projects.filter(isFinished);
  const input = `${styles.inputMd} px-2 py-1 text-xs`;
  const link = "text-xs text-gray-500 hover:text-black";

  async function run(job: Promise<string | null>) {
    const e = await job;
    if (e) onError(e);
    await onChanged();
    return !e;
  }
  async function start(t: RoutineTemplate) {
    if (starting) return;
    setStarting(true);
    await props.onStart(t, startParent);
    setStarting(false);
  }
  async function submitTemplate() {
    if (!tpl) return;
    const list = splitSteps(tpl.steps);
    if (!tpl.name.trim() || list.length === 0) { onError("루틴 이름과 단계를 넣어 주세요"); return; }
    if (await run(saveTemplate(tenantId, tpl.id, tpl.name.trim(), list))) setTpl(null);
  }
  async function dropTemplate(t: RoutineTemplate) {
    if (await askConfirm(`'${t.name}' 루틴 틀을 지울까요?\n이미 만든 ${t.name}들은 그대로 남습니다.`)) await run(removeTemplate(t.id));
  }
  // 이웃과 자리 바꾸고 순서 번호 다시 매김(어긋난 것만)
  async function moveStep(ss: RoutineStep[], i: number, dir: -1 | 1) {
    const to = i + dir;
    if (to < 0 || to >= ss.length) return;
    const next = [...ss];
    [next[i], next[to]] = [next[to], next[i]];
    const errs = await Promise.all(next.map((s, k) => (s.sort_order === k + 1 ? null : updateStep(s.id, { sort_order: k + 1 }))));
    await run(Promise.resolve(errs.find(Boolean) ?? null));
  }
  async function dropStep(s: RoutineStep) {
    if (await askConfirm(`'${s.title}' 단계를 지울까요?${s.event ? "\n달력에 넣은 일정도 같이 지워집니다." : ""}`)) await run(deleteStep(s.id));
  }
  async function submitStep(projectId: string, ss: RoutineStep[]) {
    const title = newStep.trim();
    if (!title) return;
    setNewStep("");
    await run(addStep(tenantId, projectId, title, ss.reduce((m, s) => Math.max(m, s.sort_order), 0) + 1));
  }

  function card(p: ScheduleProject) {
    const ss = stepsOf(p.id);
    const done = ss.filter((s) => s.is_done).length;
    const next = ss.find((s) => !s.is_done);
    const color = colorOf(p.color);
    const editing = editingId === p.id;
    return (
      <div key={p.id} className="border border-gray-200 rounded-lg p-2">
        <div className="flex items-center gap-2 text-xs">
          <button onClick={() => props.onCycleColor(p)} title="색 바꾸기" className={`w-3 h-3 rounded-full shrink-0 ${color.dot}`} />
          {renaming?.id === p.id ? (
            <input value={renaming.text} autoFocus aria-label="이름"
              onChange={(e) => setRenaming({ id: p.id, text: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
                if (e.key === "Escape") setRenaming(null);
              }}
              onBlur={() => { if (renaming.text.trim() && renaming.text.trim() !== p.name) props.onRename(p, renaming.text.trim()); setRenaming(null); }}
              className={`${input} w-32`} />
          ) : (
            <button onClick={() => setRenaming({ id: p.id, text: p.name })} title="이름 수정"
              className="text-sm font-bold text-black truncate max-w-[9rem]">{p.name}</button>
          )}
          <span className="flex gap-[2px] flex-1 max-w-[7rem]">
            {ss.map((s) => <span key={s.id} className={`h-2 flex-1 rounded-sm ${s.is_done ? color.dot : "bg-gray-200"}`} />)}
          </span>
          <span className="tabular-nums text-gray-700 shrink-0">{done}/{ss.length}</span>
          <span className="truncate text-gray-600">
            {next ? `다음 ${next.title}${next.event ? ` ${md(next.event.event_date)}` : ""}` : ss.length > 0 ? "완료" : ""}
          </span>
          <button onClick={() => { setEditingId(editing ? null : p.id); setNewStep(""); }} className={`${link} ml-auto shrink-0`}>
            {editing ? "편집 끝" : "단계 편집"}
          </button>
          <button onClick={() => props.onRemove(p)} title="삭제" className="text-gray-400 hover:text-rose-500 shrink-0">✕</button>
        </div>

        {editing ? (
          <div className="mt-2 space-y-1">
            {parents && (
              <div className="flex items-center gap-1.5 text-xs text-gray-500 pb-1">
                소속 {parentSelect(p.parent_id ?? null, (id) => props.onSetParent(p, id || null), "소속 프로젝트")}
              </div>
            )}
            {ss.map((s, i) => (
              <div key={s.id} className="flex items-center gap-1">
                <input defaultValue={s.title} aria-label="단계 이름"
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur(); }}
                  onBlur={(e) => {
                    const t = e.target.value.trim();
                    if (!t) e.target.value = s.title;
                    else if (t !== s.title) run(updateStep(s.id, { title: t }));
                  }}
                  className={`${input} flex-1`} />
                <button onClick={() => moveStep(ss, i, -1)} disabled={i === 0} title="앞으로" className="px-1.5 text-gray-500 hover:text-black disabled:invisible">↑</button>
                <button onClick={() => moveStep(ss, i, 1)} disabled={i === ss.length - 1} title="뒤로" className="px-1.5 text-gray-500 hover:text-black disabled:invisible">↓</button>
                <button onClick={() => dropStep(s)} title="단계 삭제" className="px-1.5 text-gray-400 hover:text-rose-500">✕</button>
              </div>
            ))}
            <div className="flex items-center gap-1">
              <input value={newStep} onChange={(e) => setNewStep(e.target.value)} placeholder="+ 단계 추가 (Enter)"
                onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) submitStep(p.id, ss); }}
                className={`${input} flex-1`} />
              <button onClick={() => submitStep(p.id, ss)} disabled={!newStep.trim()} className={styles.btnSmall}>추가</button>
            </div>
          </div>
        ) : (
          <div className="mt-2 grid grid-cols-4 gap-1">
            {ss.map((s) => {
              const late = !s.is_done && !!s.event && s.event.end_date < todayIso;
              const range = s.event ? md(s.event.event_date) + (s.event.end_date !== s.event.event_date ? `~${md(s.event.end_date)}` : "") : "미정";
              return (
                <div key={s.id} onPointerDown={(ev) => props.onStepPointerDown(ev, s)}
                  title="달력으로 끌거나, 누른 뒤 달력 날짜를 누르세요"
                  className={"flex items-start gap-1.5 px-1.5 py-1 rounded border text-xs cursor-grab select-none min-w-0 " +
                    (placingId === s.id ? "ring-2 ring-sky-400 " : "") +
                    (s.is_done ? "bg-gray-50 border-gray-200 text-gray-500" : s.event ? `${color.chip} border-transparent` : "bg-white border-dashed border-gray-400 text-black")}>
                  <input type="checkbox" checked={s.is_done} aria-label={`${s.title} 완료`}
                    onPointerDown={(e) => e.stopPropagation()} onChange={() => props.onToggleDone(s)}
                    className="mt-0.5 w-3.5 h-3.5 shrink-0 cursor-pointer accent-gray-700" />
                  <span className="min-w-0">
                    <span className={"block truncate font-medium " + (s.is_done ? "line-through" : "")}>{s.title}</span>
                    <span className={"block truncate text-[11px] tabular-nums " + (late ? "text-red-600 font-bold" : s.event ? "" : "text-gray-500")}>{range}</span>
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // 소속 프로젝트별로 묶기 (소속 기능 전이면 그냥 나열)
  function grouped(list: ScheduleProject[]): ReactNode {
    if (!parents) return list.map(card);
    const groups = [
      ...parents.map((x) => ({ key: x.id, name: x.name, dot: colorOf(x.color).dot, items: list.filter((r) => r.parent_id === x.id) })),
      { key: "", name: "소속 없음", dot: "bg-gray-300", items: list.filter((r) => !r.parent_id || !parents.some((x) => x.id === r.parent_id)) },
    ].filter((g) => g.items.length > 0);
    return groups.map((g) => (
      <div key={g.key} className="space-y-1.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-gray-600">
          <span className={`w-2 h-2 rounded-full ${g.dot}`} />{g.name}
        </div>
        <div className="pl-3 border-l-2 border-gray-100 space-y-1.5">{g.items.map(card)}</div>
      </div>
    ));
  }

  return (
    <div data-routine-panel className={"bg-white border rounded-xl p-3 space-y-2 " + (dropActive ? "border-sky-400 bg-sky-50" : "border-gray-200")}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs font-semibold text-gray-500 mr-1">루틴</span>
        {parents && templates.length > 0 && parentSelect(startParent, chooseParent, "새 루틴 소속")}
        {templates.map((t) => (
          <button key={t.id} onClick={() => start(t)} disabled={starting} title={t.steps.join(" - ")} className={styles.btnSmall}>+ {t.name} 시작</button>
        ))}
        <button onClick={() => { setShowTemplates(!showTemplates); setTpl(null); }} className={`${link} ml-auto`}>
          루틴 틀 {showTemplates ? "접기" : "고치기"}
        </button>
      </div>

      {dropActive && <div className="text-xs text-sky-700">여기에 놓으면 달력에서 빠집니다 (단계는 남아요)</div>}

      {showTemplates && (
        <div className="border border-gray-200 rounded-lg p-2 space-y-1.5 text-xs">
          {templates.map((t) => tpl?.id === t.id ? null : (
            <div key={t.id} className="flex items-center gap-2">
              <span className="font-bold text-black shrink-0">{t.name}</span>
              <span className="text-gray-600 flex-1 min-w-0 truncate" title={t.steps.join(" - ")}>{t.steps.join(" - ")}</span>
              <button onClick={() => setTpl({ id: t.id, name: t.name, steps: t.steps.join(", ") })} className={link}>수정</button>
              <button onClick={() => dropTemplate(t)} title="틀 삭제" className="text-gray-400 hover:text-rose-500">✕</button>
            </div>
          ))}
          {tpl ? (
            <div className="space-y-1">
              <div className="flex gap-1">
                <input value={tpl.name} onChange={(e) => setTpl({ ...tpl, name: e.target.value })} placeholder="이름 (촬영)" className={`${input} w-24`} />
                <input value={tpl.steps} onChange={(e) => setTpl({ ...tpl, steps: e.target.value })} placeholder="단계를 쉼표로 (기획, 샘플, 코디)"
                  className={`${input} flex-1 min-w-0`} />
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-gray-500 flex-1">앞으로 만드는 루틴부터 적용돼요</span>
                <button onClick={() => setTpl(null)} className={styles.btnSmallGhost}>취소</button>
                <button onClick={submitTemplate} className={styles.btnSmall}>저장</button>
              </div>
            </div>
          ) : (
            <button onClick={() => setTpl({ id: null, name: "", steps: "" })} className={link}>+ 새 루틴 틀</button>
          )}
        </div>
      )}

      {grouped(running)}
      {running.length === 0 && templates.length > 0 && (
        <div className="text-xs text-gray-500 py-2 text-center">진행 중인 루틴이 없어요. 위 버튼으로 시작하세요.</div>
      )}
      {finished.length > 0 && (
        <button onClick={() => setShowDone(!showDone)} className={link}>완료된 루틴 ({finished.length}) {showDone ? "▴" : "▾"}</button>
      )}
      {showDone && grouped(finished)}
    </div>
  );
}
