"use client";

// 감가상각 탭 (마이그 259·260·261) — 자산 대장을 표에서 바로 고침 (엑셀처럼)
// - 위: 세법 기준내용연수 표 (법인세법 시행규칙 별표5) + 계산 기준
// - 등록: [+ 전표에서 고르기] 차변이 자산인 전표 → 바로 한 줄 생김 / [+ 직접 등록] 표 맨 위에 빈 줄
// - 칸을 고치면 바로 저장 → DB 가 그 자산 감가상각 전표를 다시 만듦 → 상각비·누계·장부가 다시 받음
// - 방법 신고 안 함 → 비품 정률법(기본), 건물 정액법. 매월 말일 "감가상각비 / 감가상각누계액" 전표 자동
// - 금액 계산은 전부 DB. 화면은 보여 주기만
import { useEffect, useState, type KeyboardEvent } from "react";
import { styles } from "@/common/styles";
import { formatComma, parseDigits } from "@/lib/format";
import {
  monthRange, ASSET_TYPES, type AssetType, type DepMethod, type FixedAsset, type AssetCandidate, type FixedAssetInput,
  runDepreciation, loadFixedAssets, loadAssetCandidates, createFixedAsset, updateFixedAsset, deleteFixedAsset,
} from "@/lib/accounting";

interface Props { tenantId: string; anchor: Date; onAnchorChange: (d: Date) => void }

const isBuilding = (t: AssetType) => t === "building_masonry" || t === "building_rc";
// 감가상각방법 신고 안 함 → 세법 기본: 건물 정액법, 그 밖의 유형자산 정률법
const defaultMethod = (t: AssetType): DepMethod => (isBuilding(t) ? "straight" : "declining");
const typeOf = (k: AssetType) => ASSET_TYPES.find(t => t.key === k)!;
const blurOnEnter = (e: KeyboardEvent<HTMLInputElement>) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur(); };

// 표 칸 — 평소엔 글자처럼, 누르면 입력칸
const cell = "w-full h-8 px-1.5 rounded border border-transparent hover:border-gray-300 focus:border-black focus:bg-white bg-transparent outline-none text-[13px]";

// 새 줄 (직접 등록) — 취득일·자산명·취득가액이 채워지면 저장 가능
type NewRow = { acquired_date: string; name: string; model_number: string; serial_number: string; method: DepMethod;
  asset_type: AssetType; years: string; start_month: string; cost: string; memo: string };
const blankRow = (): NewRow => ({ acquired_date: "", name: "", model_number: "", serial_number: "", method: "declining",
  asset_type: "equipment", years: "5", start_month: "", cost: "", memo: "" });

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
  const [newRow, setNewRow] = useState<NewRow | null>(null);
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

  // 칸 하나 저장 → DB 가 전표 다시 만듦 → 목록 다시 받음 (실패하면 다시 받아서 원래 값으로)
  async function saveField(a: FixedAsset, patch: Partial<FixedAssetInput>, what: string) {
    const e = await updateFixedAsset(a.id, patch);
    setMsg(e ? { text: `${a.name} ${what} 저장 실패: ${e}`, error: true } : { text: `${a.name} ${what} 저장 — 감가상각 전표 다시 만듦` });
    setReload(r => r + 1);
  }
  function saveText(a: FixedAsset, key: "name" | "model_number" | "serial_number" | "memo", value: string, what: string) {
    const v = value.trim();
    if ((a[key] ?? "") === v) return;
    if (key === "name" && !v) { setMsg({ text: "자산명은 비울 수 없어요", error: true }); setReload(r => r + 1); return; }
    saveField(a, { [key]: v || null }, what);
  }

  async function openPicker() {
    setNewRow(null);
    setPicking(true);
    const res = await loadAssetCandidates();
    setCandidates(res.rows);
    if (res.error) setMsg({ text: `전표를 못 불러왔어요: ${res.error}`, error: true });
  }
  // 전표 고르면 바로 한 줄 등록 (비품·정률 5년 기본) — 나머지는 표에서 고침
  async function pick(c: AssetCandidate) {
    setPicking(false);
    const e = await createFixedAsset(tenantId, {
      name: c.memo || c.counterparty || c.account_name, model_number: null, serial_number: null,
      asset_type: "equipment", account_id: c.account_id, source_journal_line_id: c.journal_line_id,
      acquired_date: c.entry_date, start_month: null, cost: c.amount, useful_life_years: 5, method: "declining",
      opening_accumulated: 0, opening_through: null, memo: null,
    });
    setMsg(e ? { text: `등록 실패: ${e}`, error: true } : { text: "등록했어요 — 자산명·모델번호·일련번호는 표에서 바로 고치세요" });
    setReload(r => r + 1);
  }

  async function saveNewRow() {
    if (!newRow || saving) return;
    const cost = Number(parseDigits(newRow.cost) || "0");
    const years = Number(newRow.years);
    if (!newRow.acquired_date || !newRow.name.trim() || cost <= 0) { setMsg({ text: "취득일·자산명·취득가액을 채워 주세요", error: true }); return; }
    if (newRow.method !== "immediate" && !(years >= 1 && years <= 60)) { setMsg({ text: "상각연한은 1~60년", error: true }); return; }
    setSaving(true);
    const e = await createFixedAsset(tenantId, {
      name: newRow.name.trim(), model_number: newRow.model_number.trim() || null, serial_number: newRow.serial_number.trim() || null,
      asset_type: newRow.asset_type, account_id: null, source_journal_line_id: null,
      acquired_date: newRow.acquired_date, start_month: newRow.start_month ? `${newRow.start_month}-01` : null,
      cost, useful_life_years: years || 5, method: newRow.method, opening_accumulated: 0, opening_through: null,
      memo: newRow.memo.trim() || null,
    });
    setSaving(false);
    if (e) { setMsg({ text: `등록 실패: ${e}`, error: true }); return; }
    setMsg({ text: "등록했어요 — 지난 말일까지 감가상각 전표를 만들었어요" });
    setNewRow(null);
    setReload(r => r + 1);
  }

  async function handleDelete(a: FixedAsset) {
    if (!confirm(`"${a.name}" 자산을 지울까요? 이 자산의 감가상각 전표도 모두 지워져요.`)) return;
    const e = await deleteFixedAsset(a.id);
    setMsg(e ? { text: `지우기 실패: ${e}`, error: true } : { text: `"${a.name}" 지웠어요` });
    setReload(r => r + 1);
  }

  const btn = "h-7 px-2 rounded border border-gray-200 hover:border-gray-400 bg-white text-[12px]";
  const q = candQ.trim().toLowerCase();
  const candShown = q ? candidates.filter(c => [c.memo, c.counterparty, c.account_name, c.entry_date, String(c.amount)].some(v => (v ?? "").toLowerCase().includes(q))) : candidates;
  const sum = (k: "cost" | "year_amount" | "accumulated" | "book_value") => assets.reduce((s, a) => s + a[k], 0);
  const methodOptions = (t: AssetType) => (
    <>
      {!isBuilding(t) && <option value="declining">정률</option>}
      <option value="straight">정액</option>
      <option value="immediate">즉시</option>
    </>
  );
  const td = "px-1 py-1 border-b border-gray-100 align-middle";
  const tdNum = td + " text-right tabular-nums px-2";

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
          방법 신고를 안 했으면 세법상 <b>비품·차량 = 정률법</b>(5년 상각률 0.451, 해마다 연초 장부가 × 상각률, 장부가가 취득가 5% 이하가 되는 해에 나머지), <b>건물 = 정액법</b> · 월할(시작 달부터) · 그 해 금액은 달마다 나눠서 ·
          다 상각해도 <b>1,000원</b>(비망가액)은 남김 ·
          매월 말일 <b>감가상각비 / 감가상각누계액</b> 전표 자동 (현금 아님 — 입출금에 안 나옴) · 취득가액은 <b>부가세 뺀 금액</b>
        </div>
      </div>

      {/* 월 · 등록 버튼 */}
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => shiftMonth(-1)} className={btn} aria-label="지난달">‹</button>
        <div className="text-base font-semibold w-28 text-center">{label}</div>
        <button type="button" onClick={() => shiftMonth(1)} className={btn} aria-label="다음달">›</button>
        <div className="ml-2 text-[12px] text-gray-500">{toIso} 기준 누계·장부가 / {year}년 상각비 · 칸을 눌러 바로 고치면 저장돼요</div>
        <div className="ml-auto flex gap-2">
          <button type="button" onClick={openPicker} className={btn + " font-medium"}>+ 전표에서 고르기</button>
          <button type="button" onClick={() => { setPicking(false); setNewRow(blankRow()); }} className={btn}>+ 직접 등록</button>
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
            <div className="text-gray-400 py-3">고를 전표가 없어요 — 입출금에서 그 줄 계정을 <b>비품</b>·<b>차량운반구</b> 같은 자산 계정으로 적으면 여기 나와요. 전표 없이 산 건 [+ 직접 등록]으로.</div>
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

      {/* 자산 대장 — 칸에서 바로 고침 */}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[1400px] border-collapse text-[13px]">
          <colgroup>
            <col style={{ width: 130 }} /><col /><col style={{ width: 120 }} /><col style={{ width: 120 }} />
            <col style={{ width: 72 }} /><col style={{ width: 170 }} /><col style={{ width: 80 }} /><col style={{ width: 120 }} />
            <col style={{ width: 110 }} /><col style={{ width: 100 }} /><col style={{ width: 100 }} /><col style={{ width: 100 }} />
            <col style={{ width: 140 }} /><col style={{ width: 56 }} />
          </colgroup>
          <thead>
            <tr className="border-b border-gray-300 bg-gray-50 text-[12px] text-gray-600 whitespace-nowrap">
              <th className="px-2 py-2 text-left">취득일</th>
              <th className="px-2 py-2 text-left">자산명</th>
              <th className="px-2 py-2 text-left">모델번호</th>
              <th className="px-2 py-2 text-left">일련번호</th>
              <th className="px-2 py-2 text-left">정률/정액</th>
              <th className="px-2 py-2 text-left">자산유형</th>
              <th className="px-2 py-2 text-left">상각연한</th>
              <th className="px-2 py-2 text-left">상각 시작</th>
              <th className="px-2 py-2 text-right">취득가액</th>
              <th className="px-2 py-2 text-right">{year}년 상각비</th>
              <th className="px-2 py-2 text-right">상각누계</th>
              <th className="px-2 py-2 text-right">장부가액</th>
              <th className="px-2 py-2 text-left">메모</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {/* 직접 등록 — 빈 줄 */}
            {newRow && (
              <tr className="bg-yellow-50/60">
                <td className={td}><input type="date" value={newRow.acquired_date} onChange={e => setNewRow({ ...newRow, acquired_date: e.target.value })} className={cell + " border-gray-300"} /></td>
                <td className={td}><input autoFocus value={newRow.name} onChange={e => setNewRow({ ...newRow, name: e.target.value })} placeholder="예: 아이폰18프로" className={cell + " border-gray-300"} /></td>
                <td className={td}><input value={newRow.model_number} onChange={e => setNewRow({ ...newRow, model_number: e.target.value })} placeholder="모델번호" className={cell + " border-gray-300 font-mono text-[12px]"} /></td>
                <td className={td}><input value={newRow.serial_number} onChange={e => setNewRow({ ...newRow, serial_number: e.target.value })} placeholder="일련번호" className={cell + " border-gray-300 font-mono text-[12px]"} /></td>
                <td className={td}>
                  <select value={newRow.method} onChange={e => setNewRow({ ...newRow, method: e.target.value as DepMethod })} className={cell + " border-gray-300"}>{methodOptions(newRow.asset_type)}</select>
                </td>
                <td className={td}>
                  <select value={newRow.asset_type} onChange={e => { const t = e.target.value as AssetType; setNewRow({ ...newRow, asset_type: t, years: t === "other" ? newRow.years : String(typeOf(t).years), method: newRow.method === "immediate" ? "immediate" : defaultMethod(t) }); }} className={cell + " border-gray-300"}>
                    {ASSET_TYPES.map(t => <option key={t.key} value={t.key}>{t.label}</option>)}
                  </select>
                </td>
                <td className={td}>
                  <div className="flex items-center gap-1"><input value={newRow.years} onChange={e => setNewRow({ ...newRow, years: e.target.value.replace(/\D/g, "") })} className={cell + " border-gray-300 text-right w-12"} disabled={newRow.method === "immediate"} /><span>년</span></div>
                </td>
                <td className={td}><input type="month" value={newRow.start_month} onChange={e => setNewRow({ ...newRow, start_month: e.target.value })} title="비우면 취득한 달부터" className={cell + " border-gray-300"} /></td>
                <td className={td}><input value={newRow.cost ? formatComma(newRow.cost) : ""} onChange={e => setNewRow({ ...newRow, cost: parseDigits(e.target.value) })} placeholder="부가세 뺀 금액" className={cell + " border-gray-300 text-right tabular-nums"} /></td>
                <td className={tdNum + " text-gray-400"} colSpan={3}>저장하면 계산돼요</td>
                <td className={td}><input value={newRow.memo} onChange={e => setNewRow({ ...newRow, memo: e.target.value })} placeholder="메모" className={cell + " border-gray-300"} /></td>
                <td className={td + " whitespace-nowrap"}>
                  <button type="button" onClick={saveNewRow} disabled={saving} className={btn + " font-medium"}>{saving ? "…" : "저장"}</button>
                  <button type="button" onClick={() => setNewRow(null)} className="ml-1 text-gray-400 hover:text-black text-[12px]">취소</button>
                </td>
              </tr>
            )}
            {loading ? (
              <tr><td colSpan={14} className="px-2 py-6 text-center text-gray-400">불러오는 중…</td></tr>
            ) : assets.length === 0 && !newRow ? (
              <tr><td colSpan={14} className="px-2 py-6 text-center text-gray-400">등록한 자산이 없어요</td></tr>
            ) : assets.map(a => {
              // 값이 바뀌면 칸을 새로 그려 DB 값으로 맞춤 (저장 실패 시 원래 값으로 돌아감)
              const k = (f: string, v: unknown) => `${a.id}-${f}-${String(v ?? "")}-${reload}`;
              return (
                <tr key={a.id} className="hover:bg-gray-50/60">
                  <td className={td}>
                    <input key={k("d", a.acquired_date)} type="date" defaultValue={a.acquired_date}
                      onBlur={e => { if (e.target.value && e.target.value !== a.acquired_date) saveField(a, { acquired_date: e.target.value }, "취득일"); }}
                      className={cell + " tabular-nums"} />
                  </td>
                  <td className={td}>
                    <input key={k("n", a.name)} defaultValue={a.name} onBlur={e => saveText(a, "name", e.target.value, "자산명")} onKeyDown={blurOnEnter} className={cell + " font-medium"} />
                  </td>
                  <td className={td}>
                    <input key={k("m", a.model_number)} defaultValue={a.model_number ?? ""} onBlur={e => saveText(a, "model_number", e.target.value, "모델번호")} onKeyDown={blurOnEnter} className={cell + " font-mono text-[12px]"} />
                  </td>
                  <td className={td}>
                    <input key={k("s", a.serial_number)} defaultValue={a.serial_number ?? ""} onBlur={e => saveText(a, "serial_number", e.target.value, "일련번호")} onKeyDown={blurOnEnter} className={cell + " font-mono text-[12px]"} />
                  </td>
                  <td className={td}>
                    <select key={k("me", a.method)} defaultValue={a.method} onChange={e => saveField(a, { method: e.target.value as DepMethod }, "상각방법")} className={cell}>
                      {methodOptions(a.asset_type)}
                    </select>
                  </td>
                  <td className={td}>
                    <select key={k("t", a.asset_type)} defaultValue={a.asset_type}
                      onChange={e => {
                        const t = e.target.value as AssetType;
                        saveField(a, {
                          asset_type: t,
                          ...(t === "other" ? {} : { useful_life_years: typeOf(t).years }),
                          ...(isBuilding(t) && a.method === "declining" ? { method: "straight" as DepMethod } : {}),
                        }, "자산유형");
                      }} className={cell}>
                      {ASSET_TYPES.map(t => <option key={t.key} value={t.key}>{t.label}</option>)}
                    </select>
                  </td>
                  <td className={td}>
                    {a.method === "immediate" ? <span className="px-1.5 text-gray-400">—</span> : (
                      <div className="flex items-center gap-1">
                        <input key={k("y", a.useful_life_years)} defaultValue={a.useful_life_years} inputMode="numeric"
                          onBlur={e => {
                            const y = Number(e.target.value.replace(/\D/g, ""));
                            if (y === a.useful_life_years) return;
                            if (!(y >= 1 && y <= 60)) { setMsg({ text: "상각연한은 1~60년", error: true }); setReload(r => r + 1); return; }
                            saveField(a, { useful_life_years: y }, "상각연한");
                          }} onKeyDown={blurOnEnter} className={cell + " text-right w-10"} />
                        <span>년</span>
                      </div>
                    )}
                    {a.end_month && <div className="px-1.5 text-[11px] text-gray-500">{a.end_month.slice(0, 7)}까지</div>}
                  </td>
                  <td className={td}>
                    <input key={k("sm", a.start_month)} type="month" defaultValue={a.start_month ? a.start_month.slice(0, 7) : ""} title="비우면 취득한 달부터"
                      onBlur={e => {
                        const v = e.target.value ? `${e.target.value}-01` : null;
                        if (v === (a.start_month ? a.start_month.slice(0, 10) : null)) return;
                        saveField(a, { start_month: v }, "상각 시작");
                      }} className={cell} />
                  </td>
                  <td className={td}>
                    <input key={k("c", a.cost)} defaultValue={formatComma(a.cost)} inputMode="numeric"
                      onFocus={e => { e.target.value = String(a.cost); }}
                      onBlur={e => {
                        const c = Number(parseDigits(e.target.value) || "0");
                        if (c === a.cost) { e.target.value = formatComma(a.cost); return; }
                        if (c <= 0) { setMsg({ text: "취득가액은 0보다 커야 해요", error: true }); setReload(r => r + 1); return; }
                        saveField(a, { cost: c }, "취득가액");
                      }} onKeyDown={blurOnEnter} className={cell + " text-right tabular-nums"} />
                  </td>
                  <td className={tdNum}>{formatComma(a.year_amount)}</td>
                  <td className={tdNum}>{formatComma(a.accumulated)}</td>
                  <td className={tdNum + " font-semibold"}>{formatComma(a.book_value)}</td>
                  <td className={td}>
                    <input key={k("memo", a.memo)} defaultValue={a.memo ?? ""} onBlur={e => saveText(a, "memo", e.target.value, "메모")} onKeyDown={blurOnEnter} className={cell + " text-gray-600"} />
                  </td>
                  <td className={td + " text-center"}>
                    <button type="button" onClick={() => handleDelete(a)} title="자산 지우기 (감가상각 전표도 같이 지워짐)"
                      className="w-7 h-7 rounded text-gray-400 hover:text-red-600 hover:bg-red-50 text-base leading-none">✕</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
          {assets.length > 0 && (
            <tfoot>
              <tr className="border-t border-gray-300 font-semibold">
                <td className="px-2 py-2" colSpan={8}>합계 {assets.length}건</td>
                <td className="px-2 py-2 text-right tabular-nums">{formatComma(sum("cost"))}</td>
                <td className="px-2 py-2 text-right tabular-nums">{formatComma(sum("year_amount"))}</td>
                <td className="px-2 py-2 text-right tabular-nums">{formatComma(sum("accumulated"))}</td>
                <td className="px-2 py-2 text-right tabular-nums">{formatComma(sum("book_value"))}</td>
                <td colSpan={2}></td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}
