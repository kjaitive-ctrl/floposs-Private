"use client";

// 감가상각 탭 (마이그 259)
// - 위: 세법 기준내용연수 표 (법인세법 시행규칙 별표5) + 계산 기준
// - 자산 등록: ① 차변이 자산(비유동자산)인 전표를 골라서 ② 시스템 이전 자산은 직접 등록 + 이미 상각한 누계
// - 정액법 · 잔존가치 0 · 월할(산 달부터). 즉시상각(산 달에 전액)도 고를 수 있음
// - 매월 말일 "감가상각비 / 감가상각누계액" 전표는 DB 가 자동으로 만듦 (현금과 무관 — 입출금에 안 나옴)
// - 금액 계산은 전부 DB. 화면은 보여 주기만
import { useEffect, useState } from "react";
import { styles } from "@/common/styles";
import { formatComma, parseDigits } from "@/lib/format";
import {
  monthRange, ASSET_TYPES, type AssetType, type DepMethod, type FixedAsset, type AssetCandidate, type FixedAssetInput,
  runDepreciation, loadFixedAssets, loadAssetCandidates, createFixedAsset, updateFixedAsset, deleteFixedAsset,
} from "@/lib/accounting";
import { todayKst } from "@/lib/kst";

interface Props { tenantId: string; anchor: Date; onAnchorChange: (d: Date) => void }

type Draft = {
  id: string | null;                    // 수정이면 자산 id
  mode: "journal" | "direct";
  name: string; model_number: string; serial_number: string;
  asset_type: AssetType; years: string; method: DepMethod;
  acquired_date: string; start_month: string;   // YYYY-MM (비우면 산 달부터)
  cost: string; account_id: string | null; source_journal_line_id: string | null;
  opening_accumulated: string; opening_month: string;   // YYYY-MM (그 달 말일까지 누계)
  memo: string;
};

// 감가상각방법 신고 안 함 → 세법 기본: 건물 정액법, 그 밖의 유형자산 정률법
const defaultMethod = (t: AssetType): DepMethod => (t === "building_masonry" || t === "building_rc" ? "straight" : "declining");
const typeOf = (k: AssetType) => ASSET_TYPES.find(t => t.key === k)!;
const lastDayOfMonth = (ym: string) => { const [y, m] = ym.split("-").map(Number); return `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, "0")}`; };
const prevMonth = () => { const t = todayKst(); const d = new Date(Number(t.slice(0, 4)), Number(t.slice(5, 7)) - 2, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; };

export default function DepreciationPanel({ tenantId, anchor, onAnchorChange }: Props) {
  const { toIso, label } = monthRange(anchor);
  const year = anchor.getFullYear(), month = anchor.getMonth() + 1;
  const [assets, setAssets] = useState<FixedAsset[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [reload, setReload] = useState(0);
  const [picking, setPicking] = useState(false);
  const [candidates, setCandidates] = useState<AssetCandidate[]>([]);
  const [candQ, setCandQ] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);

  // 빠진 달 전표 채우고 → 기준일(그 달 말일) 기준 목록
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const runErr = await runDepreciation();
      const res = await loadFixedAssets(toIso);
      if (cancelled) return;
      setAssets(res.assets);
      setErr(res.error ?? runErr);
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [toIso, reload]);

  function shiftMonth(delta: number) { onAnchorChange(new Date(year, month - 1 + delta, 1)); }

  async function openPicker() {
    setDraft(null);
    setPicking(true);
    const res = await loadAssetCandidates();
    setCandidates(res.rows);
    if (res.error) setMsg({ text: `전표를 못 불러왔어요: ${res.error}`, error: true });
  }
  function pick(c: AssetCandidate) {
    setPicking(false);
    setDraft({
      id: null, mode: "journal", name: c.memo || c.counterparty || c.account_name, model_number: "", serial_number: "", asset_type: "equipment", years: "5", method: defaultMethod("equipment"),
      acquired_date: c.entry_date, start_month: "", cost: String(c.amount), account_id: c.account_id, source_journal_line_id: c.journal_line_id,
      opening_accumulated: "", opening_month: "", memo: "",
    });
  }
  function openDirect() {
    setPicking(false);
    setDraft({
      id: null, mode: "direct", name: "", model_number: "", serial_number: "", asset_type: "equipment", years: "5", method: defaultMethod("equipment"),
      acquired_date: "", start_month: "", cost: "", account_id: null, source_journal_line_id: null,
      opening_accumulated: "", opening_month: prevMonth(), memo: "",
    });
  }
  function openEdit(a: FixedAsset) {
    setPicking(false);
    setDraft({
      id: a.id, mode: a.source_journal_line_id ? "journal" : "direct", name: a.name, asset_type: a.asset_type,
      model_number: a.model_number ?? "", serial_number: a.serial_number ?? "",
      years: String(a.useful_life_years), method: a.method, acquired_date: a.acquired_date, start_month: a.start_month ? a.start_month.slice(0, 7) : "", cost: String(a.cost),
      account_id: null, source_journal_line_id: a.source_journal_line_id,
      opening_accumulated: a.opening_accumulated ? String(a.opening_accumulated) : "",
      opening_month: a.opening_through ? a.opening_through.slice(0, 7) : (a.source_journal_line_id ? "" : prevMonth()),
      memo: a.memo ?? "",
    });
  }

  async function saveDraft() {
    if (!draft || saving) return;
    const cost = Number(parseDigits(draft.cost) || "0");
    const years = Number(draft.years);
    const opening = Number(parseDigits(draft.opening_accumulated) || "0");
    if (!draft.name.trim()) { setMsg({ text: "자산 이름을 적어 주세요", error: true }); return; }
    if (!draft.acquired_date) { setMsg({ text: "취득일을 적어 주세요", error: true }); return; }
    if (cost <= 0) { setMsg({ text: "취득가(부가세 뺀 금액)를 적어 주세요", error: true }); return; }
    if (!(years >= 1 && years <= 60)) { setMsg({ text: "연수는 1~60년", error: true }); return; }
    if (opening > cost) { setMsg({ text: "이미 상각한 누계가 취득가보다 클 수 없어요", error: true }); return; }
    if (opening > 0 && !draft.opening_month) { setMsg({ text: "누계가 몇 월까지인지 골라 주세요", error: true }); return; }
    const input: FixedAssetInput = {
      name: draft.name.trim(), model_number: draft.model_number.trim() || null, serial_number: draft.serial_number.trim() || null,
      asset_type: draft.asset_type, account_id: draft.account_id,
      source_journal_line_id: draft.source_journal_line_id, acquired_date: draft.acquired_date,
      start_month: draft.start_month ? `${draft.start_month}-01` : null, cost,
      useful_life_years: years, method: draft.method,
      opening_accumulated: opening, // 누계 0 이어도 "그 달까지 장부 처리 끝" 이면 날짜를 넣음 (그 다음 달부터 시작)
      opening_through: draft.mode === "direct" && draft.opening_month ? lastDayOfMonth(draft.opening_month) : null,
      memo: draft.memo.trim() || null,
    };
    setSaving(true);
    let e: string | null;
    if (draft.id) {
      const { account_id: _a, source_journal_line_id: _s, ...patch } = input;   // 고른 전표·계정은 그대로
      void _a; void _s;
      e = await updateFixedAsset(draft.id, patch);
    } else {
      e = await createFixedAsset(tenantId, input);
    }
    setSaving(false);
    if (e) { setMsg({ text: `저장 실패: ${e}`, error: true }); return; }
    setMsg({ text: draft.id ? "고쳤어요 — 이 자산 감가상각 전표를 다시 만들었어요" : "등록했어요 — 지난 말일까지 감가상각 전표를 만들었어요" });
    setDraft(null);
    setReload(r => r + 1);
  }

  async function handleDelete(a: FixedAsset) {
    if (!confirm(`"${a.name}" 자산을 지울까요? 이 자산의 감가상각 전표도 모두 지워져요.`)) return;
    const e = await deleteFixedAsset(a.id);
    if (e) { setMsg({ text: `지우기 실패: ${e}`, error: true }); return; }
    setMsg({ text: `"${a.name}" 지웠어요` });
    setReload(r => r + 1);
  }

  const btn = "h-7 px-2 rounded border border-gray-200 hover:border-gray-400 bg-white text-[12px]";
  const q = candQ.trim().toLowerCase();
  const candShown = q ? candidates.filter(c => [c.memo, c.counterparty, c.account_name, c.entry_date, String(c.amount)].some(v => (v ?? "").toLowerCase().includes(q))) : candidates;
  const sum = (k: "cost" | "year_amount" | "accumulated" | "book_value") => assets.reduce((s, a) => s + a[k], 0);

  return (
    <div className="space-y-4">
      {/* 기준표 */}
      <div className={styles.cardSm + " text-[13px]"}>
        <div className="font-semibold mb-2">감가상각 기준 — 세법 (법인세법 시행규칙 별표5 기준내용연수)</div>
        <table className="border-collapse mb-2">
          <thead>
            <tr className="text-gray-500 text-[12px]">
              <th className="text-left pr-6 py-1 font-normal">자산 종류</th>
              <th className="text-left pr-6 py-1 font-normal">예시</th>
              <th className="text-right pr-6 py-1 font-normal">기준</th>
              <th className="text-left pr-6 py-1 font-normal">범위</th>
              <th className="text-left py-1 font-normal">근거</th>
            </tr>
          </thead>
          <tbody>
            {ASSET_TYPES.filter(t => t.key !== "other").map(t => (
              <tr key={t.key}>
                <td className="pr-6 py-0.5">{t.label}</td>
                <td className="pr-6 py-0.5 text-gray-600">{t.example}</td>
                <td className="pr-6 py-0.5 text-right font-semibold tabular-nums">{t.years}년</td>
                <td className="pr-6 py-0.5 text-gray-600">{t.range}</td>
                <td className="py-0.5 text-gray-500">{t.basis}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="text-[12px] text-gray-600 leading-relaxed">
          방법 신고를 안 했으면 세법상 <b>비품·차량 = 정률법</b>(5년 상각률 0.451, 해마다 연초 장부가 × 상각률, 장부가가 취득가 5% 이하가 되는 해에 나머지), <b>건물 = 정액법</b> · 월할(산 달부터) · 그 해 금액은 달마다 나눠서 ·
          다 상각해도 <b>1,000원</b>(비망가액)은 남김 ·
          매월 말일 <b>감가상각비 / 감가상각누계액</b> 전표 자동 (현금 아님 — 입출금에 안 나옴) · 취득가는 <b>부가세 뺀 금액</b>
        </div>
      </div>

      {/* 월 · 등록 버튼 */}
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => shiftMonth(-1)} className={btn} aria-label="지난달">‹</button>
        <div className="text-base font-semibold w-28 text-center">{label}</div>
        <button type="button" onClick={() => shiftMonth(1)} className={btn} aria-label="다음달">›</button>
        <div className="ml-2 text-[12px] text-gray-500">{toIso} 기준 누계·장부가 / {year}년 상각비</div>
        <div className="ml-auto flex gap-2">
          <button type="button" onClick={openPicker} className={btn + " font-medium"}>+ 전표에서 고르기</button>
          <button type="button" onClick={openDirect} className={btn}>+ 이전 자산 직접 등록</button>
        </div>
      </div>

      {err && <div className={styles.msgError}>{err}</div>}
      {msg && <div className={msg.error ? styles.msgError : styles.msgOk}>{msg.text}</div>}

      {/* 전표 고르기 */}
      {picking && (
        <div className={styles.cardSm + " text-[13px]"}>
          <div className="flex items-center gap-2 mb-2">
            <div className="font-semibold">차변이 자산(비유동자산)인 전표</div>
            <input value={candQ} onChange={e => setCandQ(e.target.value)} placeholder="검색 (적요·거래처·계정·날짜·금액)" className={styles.inputSm + " w-64"} />
            <button type="button" onClick={() => setPicking(false)} className={btn + " ml-auto"}>닫기</button>
          </div>
          {candShown.length === 0 ? (
            <div className="text-gray-400 py-3">고를 전표가 없어요 — 입출금에서 그 줄 계정을 <b>비품</b>·<b>차량운반구</b> 같은 자산 계정으로 적으면 여기 나와요. 시스템 이전에 산 건 [이전 자산 직접 등록]으로.</div>
          ) : (
            <table className="w-full border-collapse">
              <thead><tr className="border-b border-gray-200 text-gray-500 text-[12px]">
                <th className="text-left px-2 py-1 font-normal">날짜</th><th className="text-left px-2 py-1 font-normal">전표</th>
                <th className="text-left px-2 py-1 font-normal">계정</th><th className="text-left px-2 py-1 font-normal">거래처</th>
                <th className="text-left px-2 py-1 font-normal">적요</th><th className="text-right px-2 py-1 font-normal">차변 금액</th><th></th>
              </tr></thead>
              <tbody>
                {candShown.map(c => (
                  <tr key={c.journal_line_id} className="border-b border-gray-100 hover:bg-gray-50">
                    <td className="px-2 py-1 tabular-nums">{c.entry_date}</td>
                    <td className="px-2 py-1 text-gray-500">#{c.entry_no}</td>
                    <td className="px-2 py-1">{c.account_name}</td>
                    <td className="px-2 py-1">{c.counterparty ?? ""}</td>
                    <td className="px-2 py-1 text-gray-600">{c.memo ?? ""}</td>
                    <td className="px-2 py-1 text-right tabular-nums">{formatComma(c.amount)}</td>
                    <td className="px-2 py-1 text-right"><button type="button" onClick={() => pick(c)} className={btn}>선택</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {/* 등록·수정 */}
      {draft && (
        <div className={styles.cardSm + " text-[13px]"}>
          <div className="font-semibold mb-2">
            {draft.id ? "자산 고치기" : draft.mode === "journal" ? "전표에서 자산 등록" : "이전 자산 직접 등록"}
            {draft.id && <span className="ml-2 font-normal text-[12px] text-gray-500">저장하면 이 자산의 감가상각 전표를 지우고 다시 만들어요</span>}
          </div>
          <div className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-2 items-center max-w-2xl">
            <span className="text-gray-500">취득일</span>
            <input type="date" value={draft.acquired_date} onChange={e => setDraft({ ...draft, acquired_date: e.target.value })} className={styles.inputSm + " w-44"} />
            <span className="text-gray-500">자산명</span>
            <input value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} placeholder="예: 아이폰18프로" className={styles.inputSm} />
            <span className="text-gray-500">모델번호</span>
            <input value={draft.model_number} onChange={e => setDraft({ ...draft, model_number: e.target.value })} placeholder="예: MG8N4KH/A" className={styles.inputSm + " w-56"} />
            <span className="text-gray-500">일련번호</span>
            <input value={draft.serial_number} onChange={e => setDraft({ ...draft, serial_number: e.target.value })} placeholder="기기 일련번호" className={styles.inputSm + " w-56"} />
            <span className="text-gray-500">자산유형</span>
            <select value={draft.asset_type} onChange={e => { const t = e.target.value as AssetType; setDraft({ ...draft, asset_type: t, years: t === "other" ? draft.years : String(typeOf(t).years), method: draft.method === "immediate" ? "immediate" : defaultMethod(t) }); }} className={styles.inputSm}>
              {ASSET_TYPES.map(t => <option key={t.key} value={t.key}>{t.label}{t.key !== "other" ? ` — ${t.years}년` : ""}</option>)}
            </select>
            <span className="text-gray-500">정률/정액 · 연한</span>
            <div className="flex items-center gap-2">
              <select value={draft.method} onChange={e => setDraft({ ...draft, method: e.target.value as DepMethod })} className={styles.inputSm + " w-36"}>
                {draft.asset_type === "equipment" || draft.asset_type === "other" ? <option value="declining">정률법</option> : null}
                <option value="straight">정액법</option>
                <option value="immediate">즉시상각 (산 달에 전액)</option>
              </select>
              {draft.method !== "immediate" && (<>
                <input value={draft.years} onChange={e => setDraft({ ...draft, years: e.target.value.replace(/\D/g, "") })} className={styles.inputSm + " w-16 text-right"} />
                <span>년</span>
                {draft.asset_type !== "other" && <span className="text-[12px] text-gray-500">(세법 범위 {typeOf(draft.asset_type).range})</span>}
              </>)}
            </div>
            <span className="text-gray-500">상각 시작월</span>
            <div className="flex items-center gap-2">
              <input type="month" value={draft.start_month} onChange={e => setDraft({ ...draft, start_month: e.target.value })} className={styles.inputSm + " w-36"} />
              <span className="text-[12px] text-gray-500">비우면 산 달부터 (세법은 산 달부터 월할)</span>
            </div>
            <span className="text-gray-500">취득가</span>
            <div className="flex items-center gap-2">
              <input value={draft.cost ? formatComma(draft.cost) : ""} onChange={e => setDraft({ ...draft, cost: parseDigits(e.target.value) })} placeholder="부가세 뺀 금액" className={styles.inputSm + " w-40 text-right tabular-nums"} />
              <span className="text-[12px] text-gray-500">부가세 뺀 금액 (공제받은 부가세는 넣지 않음)</span>
            </div>
            {draft.mode === "direct" && (<>
              <span className="text-gray-500">이미 상각한 누계</span>
              <div className="flex items-center gap-2 flex-wrap">
                <input value={draft.opening_accumulated ? formatComma(draft.opening_accumulated) : ""} onChange={e => setDraft({ ...draft, opening_accumulated: parseDigits(e.target.value) })} placeholder="0" className={styles.inputSm + " w-40 text-right tabular-nums"} />
                <span>원,</span>
                <input type="month" value={draft.opening_month} onChange={e => setDraft({ ...draft, opening_month: e.target.value })} className={styles.inputSm + " w-36"} />
                <span>말일까지</span>
                <span className="text-[12px] text-gray-500">그 달까지 장부에 넣은 상각 누계 (안 넣었으면 0). 그 다음 달부터 자동. 정률법은 12월로</span>
              </div>
            </>)}
            <span className="text-gray-500">메모</span>
            <input value={draft.memo} onChange={e => setDraft({ ...draft, memo: e.target.value })} placeholder="(선택)" className={styles.inputSm} />
          </div>
          <div className="flex gap-2 mt-3">
            <button type="button" onClick={saveDraft} disabled={saving} className={styles.btnPrimary}>{saving ? "저장 중…" : "저장"}</button>
            <button type="button" onClick={() => setDraft(null)} className={styles.btnSecondary}>취소</button>
          </div>
        </div>
      )}

      {/* 자산 대장 — 취득일·자산명·모델번호·일련번호·정률/정액·자산유형·상각연한·취득가액·장부가액 */}
      <div className="overflow-x-auto">
      <table className="w-full min-w-[1200px] border-collapse text-[13px]">
        <thead>
          <tr className="border-b border-gray-300 bg-gray-50 text-[12px] text-gray-600 whitespace-nowrap">
            <th className="px-2 py-2 text-left w-24">취득일</th>
            <th className="px-2 py-2 text-left">자산명</th>
            <th className="px-2 py-2 text-left w-32">모델번호</th>
            <th className="px-2 py-2 text-left w-32">일련번호</th>
            <th className="px-2 py-2 text-left w-20">정률/정액</th>
            <th className="px-2 py-2 text-left w-32">자산유형</th>
            <th className="px-2 py-2 text-left w-24">상각연한</th>
            <th className="px-2 py-2 text-right w-28">취득가액</th>
            <th className="px-2 py-2 text-right w-28">{year}년 상각비</th>
            <th className="px-2 py-2 text-right w-28">상각누계</th>
            <th className="px-2 py-2 text-right w-28">장부가액</th>
            <th className="px-2 py-2 w-28"></th>
          </tr>
        </thead>
        <tbody>
          {loading ? (
            <tr><td colSpan={12} className="px-2 py-6 text-center text-gray-400">불러오는 중…</td></tr>
          ) : assets.length === 0 ? (
            <tr><td colSpan={12} className="px-2 py-6 text-center text-gray-400">등록한 자산이 없어요</td></tr>
          ) : assets.map(a => (
            <tr key={a.id} className="border-b border-gray-100 hover:bg-gray-50 align-top">
              <td className="px-2 py-1.5 tabular-nums whitespace-nowrap">{a.acquired_date}</td>
              <td className="px-2 py-1.5">
                <div className="font-medium">{a.name}</div>
                <div className="text-[11px] text-gray-500">{a.source_journal_line_id ? "전표에서" : "직접 등록"}{a.start_month ? ` · ${a.start_month.slice(0, 7)}부터 상각` : ""}{a.memo ? ` · ${a.memo}` : ""}</div>
              </td>
              <td className="px-2 py-1.5 font-mono text-[12px]">{a.model_number ?? ""}</td>
              <td className="px-2 py-1.5 font-mono text-[12px]">{a.serial_number ?? ""}</td>
              <td className="px-2 py-1.5 whitespace-nowrap">{a.method === "declining" ? "정률" : a.method === "straight" ? "정액" : "즉시"}</td>
              <td className="px-2 py-1.5">{typeOf(a.asset_type).label}</td>
              <td className="px-2 py-1.5 whitespace-nowrap">
                {a.method === "immediate" ? "—" : `${a.useful_life_years}년`}
                {a.end_month && <div className="text-[11px] text-gray-500">{a.end_month.slice(0, 7)}까지</div>}
              </td>
              <td className="px-2 py-1.5 text-right tabular-nums">{formatComma(a.cost)}</td>
              <td className="px-2 py-1.5 text-right tabular-nums">{formatComma(a.year_amount)}</td>
              <td className="px-2 py-1.5 text-right tabular-nums">{formatComma(a.accumulated)}</td>
              <td className="px-2 py-1.5 text-right tabular-nums font-semibold">{formatComma(a.book_value)}</td>
              <td className="px-2 py-1.5 text-right whitespace-nowrap space-x-1">
                <button type="button" onClick={() => openEdit(a)} className={btn}>고치기</button>
                <button type="button" onClick={() => handleDelete(a)} className={btn + " hover:text-red-600"}>지우기</button>
              </td>
            </tr>
          ))}
        </tbody>
        {assets.length > 0 && (
          <tfoot>
            <tr className="border-t border-gray-300 font-semibold">
              <td className="px-2 py-2" colSpan={7}>합계 {assets.length}건</td>
              <td className="px-2 py-2 text-right tabular-nums">{formatComma(sum("cost"))}</td>
              <td className="px-2 py-2 text-right tabular-nums">{formatComma(sum("year_amount"))}</td>
              <td className="px-2 py-2 text-right tabular-nums">{formatComma(sum("accumulated"))}</td>
              <td className="px-2 py-2 text-right tabular-nums">{formatComma(sum("book_value"))}</td>
              <td></td>
            </tr>
          </tfoot>
        )}
      </table>
      </div>
    </div>
  );
}
