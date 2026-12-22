"use client";

// 대시보드 위젯 모음 (모듈화). 날씨(Open-Meteo 11일) · 다가오는 일정.
import { useEffect, useState } from "react";
import Link from "next/link";
import { isoDate, loadEvents, loadProjects, visibleProjects, type ScheduleEvent } from "@/lib/routines";

const DOW = ["일", "월", "화", "수", "목", "금", "토"];

// ── 날씨 (Open-Meteo 11일. 상업 런칭 전 KMA 전환) ──
interface DailyWx { date: string; code: number; tmax: number; tmin: number; pop: number | null; }
function wx(c: number): string {
  if (c === 0) return "☀️"; if (c <= 2) return "🌤️"; if (c === 3) return "☁️";
  if (c === 45 || c === 48) return "🌫️"; if (c >= 51 && c <= 57) return "🌦️";
  if (c >= 61 && c <= 67) return "🌧️"; if (c >= 71 && c <= 77) return "🌨️";
  if (c >= 80 && c <= 82) return "🌧️"; if (c >= 85 && c <= 86) return "🌨️";
  if (c >= 95) return "⛈️"; return "·";
}
export function WeatherWidget() {
  const [days, setDays] = useState<DailyWx[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState(false);
  useEffect(() => {
    let c = false;
    (async () => {
      try {
        const url = "https://api.open-meteo.com/v1/forecast?latitude=37.5665&longitude=126.9780&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=11&timezone=Asia%2FSeoul";
        const j = await (await fetch(url, { cache: "no-store" })).json();
        if (c) return;
        const d = j.daily;
        setDays((d?.time ?? []).map((t: string, i: number) => ({ date: t, code: d.weather_code[i], tmax: d.temperature_2m_max[i], tmin: d.temperature_2m_min[i], pop: d.precipitation_probability_max?.[i] ?? null })));
        setLoading(false);
      } catch { if (!c) { setErr(true); setLoading(false); } }
    })();
    return () => { c = true; };
  }, []);
  const today = days[0]?.date;
  return (
    <div className="bg-white border border-gray-200 rounded-2xl overflow-hidden">
      <div className="px-3 py-2 border-b border-gray-100 flex items-center gap-1.5">
        <span className="text-sm font-bold text-black">11일 날씨</span>
        <span className="text-[11px] text-gray-400">서울</span>
        <span className="ml-auto text-[10px] text-gray-300">Open-Meteo</span>
      </div>
      {loading ? <div className="text-xs text-gray-400 px-3 py-8 text-center">불러오는 중…</div>
        : err || days.length === 0 ? <div className="text-xs text-gray-400 px-3 py-8 text-center">날씨 못 불러옴</div>
        : (
          <ul className="divide-y divide-gray-50">
            {days.map((d) => {
              const dt = new Date(d.date + "T00:00:00");
              return (
                <li key={d.date} className={"flex items-center gap-2 px-3 py-1.5 text-xs" + (d.date === today ? " bg-sky-50/50" : "")}>
                  <span className="w-11 text-gray-600 whitespace-nowrap">{`${dt.getMonth() + 1}/${dt.getDate()}`}<span className="text-gray-400">({DOW[dt.getDay()]})</span></span>
                  <span className="w-5 text-center">{wx(d.code)}</span>
                  <span className="w-9 text-right text-blue-500">{d.pop != null ? `${d.pop}%` : ""}</span>
                  <span className="ml-auto whitespace-nowrap"><span className="text-blue-600">{Math.round(d.tmin)}°</span><span className="text-gray-300">/</span><span className="text-rose-600">{Math.round(d.tmax)}°</span></span>
                </li>
              );
            })}
          </ul>
        )}
    </div>
  );
}

// ── 다가오는 일정 (오늘~+14일) ──
export function UpcomingScheduleWidget({ tenantId }: { tenantId: string }) {
  const [events, setEvents] = useState<ScheduleEvent[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let c = false;
    (async () => {
      const today = new Date();
      const to = new Date(today); to.setDate(to.getDate() + 14);
      const [ev, pj] = await Promise.all([loadEvents(tenantId, isoDate(today), isoDate(to)), loadProjects(tenantId)]);
      // 루틴 단계는 "촬영1 기획"처럼 어느 촬영인지 붙임. 삭제된 루틴의 단계는 뺌
      const name = new Map(visibleProjects(pj).map((p) => [p.id, p.name]));
      const shown = ev
        .filter((e) => !e.step_id || (e.project_id && name.has(e.project_id)))
        .map((e) => (e.step_id ? { ...e, title: `${name.get(e.project_id!)} ${e.title}` } : e));
      if (!c) { setEvents(shown); setLoading(false); }
    })();
    return () => { c = true; };
  }, [tenantId]);

  return (
    <div className="bg-white border border-gray-200 rounded-2xl overflow-hidden">
      <div className="px-4 py-2.5 border-b border-gray-100 flex items-center gap-2">
        <span className="text-sm font-bold text-black">다가오는 일정</span>
        <span className="text-xs text-gray-400">2주</span>
        <Link href="/routines" className="ml-auto text-xs text-gray-500 hover:text-black border border-gray-200 rounded px-2 py-0.5">달력</Link>
      </div>
      {loading ? <div className="text-xs text-gray-400 px-4 py-6 text-center">불러오는 중…</div>
        : events.length === 0 ? <div className="text-xs text-gray-400 px-4 py-6 text-center">예정된 일정이 없어요.</div>
        : (
          <ul className="divide-y divide-gray-50">
            {events.map((e) => {
              const dt = new Date(e.event_date + "T00:00:00");
              const isRange = e.event_date !== e.end_date;
              const endDt = isRange ? new Date(e.end_date + "T00:00:00") : null;
              return (
                <li key={e.id} className="flex items-center gap-2 px-4 py-2 text-sm">
                  <span className="w-20 text-gray-500 text-xs whitespace-nowrap">
                    {`${dt.getMonth() + 1}/${dt.getDate()}`}({DOW[dt.getDay()]}){endDt && `~${endDt.getMonth() + 1}/${endDt.getDate()}`}
                  </span>
                  <span className="text-black flex-1">{e.title}</span>
                </li>
              );
            })}
          </ul>
        )}
    </div>
  );
}
