"use client";

// 감가상각 탭 (마이그 259·260·261·262) — 자산 대장
// - 위: 세법 기준내용연수 표 (법인세법 시행규칙 별표5) + 계산 기준
// - 줄마다 [수정] → 그 줄 칸이 입력칸으로 바뀌고 [저장]. 저장하면 DB 가 그 자산 감가상각 전표를 다시 만듦
// - 등록: [+ 전표에서 고르기] 차변이 감가상각 대상 계정인 전표 → 바로 한 줄 / [+ 직접 등록] 표 맨 위에 빈 줄
// - 연결은 전부 고유 ID: 자산 계정(account_id) · 감가상각비/누계액(system_key) · 고른 전표 줄(source_journal_line_id)
// - 방법 신고 안 함 → 비품 정률법(기본), 건물 정액법. 매월 말일 "감가상각비 / 감가상각누계액" 전표 자동
// - 금액 계산은 전부 DB. 화면은 보여 주기만
import { useEffect, useState } from "react";
import { styles } from "@/common/styles";
import { formatComma, parseDigits } from "@/lib/format";
import {
  monthRange, ASSET_TYPES, type AssetType, type DepMethod, type FixedAsset, type AssetCandidate, type FixedAssetInput,
  type Account, loadAccounts,
  runDepreciation, loadFixedAssets, loadAssetCandidates, createFixedAsset, updateFixedAsset, deleteFixedAsset,
} from "@/lib/accounting";

interface Props { tenantId: string; anchor: Date; onAnchorChange: (d: Date) => void }

const isBuilding = (t: AssetType) => t === "building_masonry" || t === "building_rc";
// 감가상각방법 신고 안 함 → 세법 기본: 건물 정액법, 그 밖의 유형자산 정률법
const defaultMethod = (t: AssetType): DepMethod => (isBuilding(t) ? "straight" : "declining");
const typeOf = (k: AssetType) => ASSET_TYPES.find(t => t.key === k)!;
const methodName = (m: DepMethod) => (m === "declining" ? "정률" : m === "straight" ? "정액" : "즉시");

// 편집 줄 (새로 등록 / 수정 같이 씀)
type Row = {
  acquired_date: string; name: string; model_number: string; serial_number: string; account_id: string;
  method: DepMethod; asset_type: AssetType; years: string; start_month: string; cost: string; memo: string;
};
const rowOf = (a: FixedAsset, accountId: string): Row => ({
  acquired_date: a.acquired_date, name: a.name, model_number: a.model_number ?? "", serial_number: a.serial_number ?? "",
  account_id: accountId, method: a.method, asset_type: a.asset_type, years: String(a.useful_life_years),
  start_month: a.start_month ? a.start_month.slice(0, 7) : "", cost: String(a.cost), memo: a.memo ?? "",
});

export default function DepreciationPanel({ tenantId, anchor, onAnchorChange }: Props) {
  const { toIso, label } = monthRange(anchor);
  const year = anchor.getFullYear(), month = anchor.getMonth() + 1;
  const [assets, setAssets] = useState<FixedAsset[]>([]);
  const [assetAccounts, setAssetAccounts] = useState<Account[]>([]);   // 감가상각 대상 계정 (비품 등)
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [reload, setReload] = useState(0);
  const [picking, setPicking] = useState(false);
  const [candidates, setCandidates] = useState<AssetCandidate[]>([]);
  const [candQ, setCandQ] = useState("");
  const [editId, setEditId] = useState<string | "new" | null>(null);   // 수정 중인 줄 ("new" = 직접 등록 빈 줄)
  const [edit, setEdit] = useState<Row | null>(null);
  const [saving, setSaving] = useState(false);

  // 빠진 달 전표 채우고 → 기준일(그 달 말일) 기준 목록 + 자산 계정
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const runErr = await runDepreciation();
      const [res, accs] = await Promise.all([loadFixedAssets(toIso), loadAccounts(tenantId)]);
      if (cancelled) return;
      setAssets(res.assets);
      setAssetAccounts(accs.filter(a => a.depreciable));
      setErr(res.error ?? runErr);
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [toIso, reload, tenantId]);

  function shiftMonth(delta: number) { onAnchorChange(new Date(year, month - 1 + delta, 1)); }
  const accountIdOf = (a: FixedAsset) => a.account_id ?? "";

  function startNew() {
    setPicking(false);
    setEditId("new");
    setEdit({ acquired_date: "", name: "", model_number: "", serial_number: "", account_id: assetAccounts[0]?.id ?? "",
      method: "declining", asset_type: "equipment", years: "5", start_month: "", cost: "", memo: "" });
  }
  function startEdit(a: FixedAsset) { setPicking(false); setEditId(a.id); setEdit(rowOf(a, accountIdOf(a))); }
  function cancelEdit() { setEditId(null); setEdit(null); }

  async function saveEdit() {
    if (!edit || !editId || saving) return;
    const cost = Number(parseDigits(edit.cost) || "0");
    const years = Number(edit.years);
    if (!edit.acquired_date || !edit.name.trim() || cost <= 0) { setMsg({ text: "취득일·자산명·취득가액을 채워 주세요", error: true }); return; }
    if (!edit.account_id) { setMsg({ text: "계정을 골라 주세요 (설정 탭에서 \"감가상각 대상\" 켠 계정)", error: true }); return; }
    if (edit.method !== "immediate" && !(years >= 1 && years <= 60)) { setMsg({ text: "상각연한은 1~60년", error: true }); return; }
    const fields = {
      name: edit.name.trim(), model_number: edit.model_number.trim() || null, serial_number: edit.serial_number.trim() || null,
      account_id: edit.account_id, asset_type: edit.asset_type, acquired_date: edit.acquired_date,
      start_month: edit.start_month ? `${edit.start_month}-01` : null, cost, useful_life_years: years || 5,
      method: edit.method, memo: edit.memo.trim() || null,
    };
    setSaving(true);
    const e = editId === "new"
      ? await createFixedAsset(tenantId, { ...fields, source_journal_line_id: null, opening_accumulated: 0, opening_through: null } as FixedAssetInput)
      : await updateFixedAsset(editId, fields);
    setSaving(false);
    if (e) { setMsg({ text: `저장 실패: ${e}`, error: true }); return; }
    setMsg({ text: editId === "new" ? "등록했어요 — 지난 말일까지 감가상각 전표를 만들었어요" : "저장했어요 — 이 자산 감가상각 전표를 다시 만들었어요" });
    cancelEdit();
    setReload(r => r + 1);
  }

  async function openPicker() {
    cancelEdit();
    setPicking(true);
    const res = await loadAssetCandidates();
    setCandidates(res.rows);
    if (res.error) setMsg({ text: `전표를 못 불러왔어요: ${res.error}`, error: true });
  }
  // 전표 고르면 바로 한 줄 등록 (그 전표의 계정 · 비품 정률 5년 기본) — 나머지는 [수정]으로
  async function pick(c: AssetCandidate) {
    setPicking(false);
    const e = await createFixedAsset(tenantId, {
      name: c.memo || c.counterparty || c.account_name, model_number: null, serial_number: null,
      asset_type: "equipment", account_id: c.account_id, source_journal_line_id: c.journal_line_id,
      acquired_date: c.entry_date, start_month: null, cost: c.amount, useful_life_years: 5, method: "declining",
      opening_accumulated: 0, opening_through: null, memo: null,
    });
    setMsg(e ? { text: `등록 실패: ${e}`, error: true } : { text: "등록했어요 — 모델번호·일련번호 등은 그 줄 [수정]으로 채우세요" });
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
  const td = "px-2 py-1.5 border-b border-gray-100 align-middle";
  const tdNum = td + " text-right tabular-nums";
  const inp = "w-full h-8 px-1.5 rounded border border-gray-300 focus:border-black outline-none bg-white text-[13px]";

  // 편집 줄 (새로 등록 · 수정 같은 모양)
  function editRow(key: string, a: FixedAsset | null) {
    if (!edit) return null;
    const set = (p: Partial<Row>) => setEdit({ ...edit, ...p });
    return (
      <tr key={key} className="bg-yellow-50/70">
        <td className={td}><input type="date" value={edit.acquired_date} onChange={e => set({ acquired_date: e.target.value })} className={inp} /></td>
        <td className={td}><input autoFocus value={edit.name} onChange={e => set({ name: e.target.value })} placeholder="예: 아이폰18프로" className={inp} /></td>
        <td className={td}><input value={edit.model_number} onChange={e => set({ model_number: e.target.value })} placeholder="모델번호" className={inp + " font-mono text-[12px]"} /></td>
        <td className={td}><input value={edit.serial_number} onChange={e => set({ serial_number: e.target.value })} placeholder="일련번호" className={inp + " font-mono text-[12px]"} /></td>
        <td className={td}>
          <select value={edit.account_id} onChange={e => set({ account_id: e.target.value })} className={inp}>
            <option value="">계정 고르기</option>
            {assetAccounts.map(ac => <option key={ac.id} value={ac.id}>{ac.code} {ac.name}</option>)}
          </select>
        </td>
        <td className={td}>
          <select value={edit.method} onChange={e => set({ method: e.target.value as DepMethod })} className={inp}>
            {!isBuilding(edit.asset_type) && <option value="declining">정률</option>}
            <option value="straight">정액</option>
            <option value="immediate">즉시</option>
          </select>
        </td>
        <td className={td}>
          <select value={edit.asset_type} onChange={e => { const t = e.target.value as AssetType; set({ asset_type: t, years: t === "other" ? edit.years : String(typeOf(t).years), method: edit.method === "immediate" ? "immediate" : defaultMethod(t) }); }} className={inp}>
            {ASSET_TYPES.map(t => <option key={t.key} value={t.key}>{t.label}</option>)}
          </select>
        </td>
        <td className={td}>
          <div className="flex items-center gap-1">
            <input value={edit.years} onChange={e => set({ years: e.target.value.replace(/\D/g, "") })} disabled={edit.method === "immediate"} className={inp + " text-right w-12"} />
            <span>년</span>
          </div>
        </td>
        <td className={td}><input type="month" value={edit.start_month} onChange={e => set({ start_month: e.target.value })} title="비우면 취득한 달부터" className={inp} /></td>
        <td className={td}><input value={edit.cost ? formatComma(edit.cost) : ""} onChange={e => set({ cost: parseDigits(e.target.value) })} placeholder="부가세 뺀 금액" className={inp + " text-right tabular-nums"} /></td>
        <td className={tdNum + " text-gray-400 text-[12px]"} colSpan={3}>{a ? "저장하면 다시 계산돼요" : "저장하면 계산돼요"}</td>
        <td className={td}><input value={edit.memo} onChange={e => set({ memo: e.target.value })} placeholder="메모" className={inp} /></td>
        <td className={td + " text-right whitespace-nowrap"}>
          <button type="button" onClick={saveEdit} disabled={saving} className="h-7 px-3 rounded bg-black text-white text-[12px] font-medium disabled:opacity-50">{saving ? "저장 중…" : "저장"}</button>
          <button type="button" onClick={cancelEdit} className="ml-1 h-7 px-2 rounded text-[12px] text-gray-500 hover:text-black">취소</button>
        </td>
      </tr>
    );
  }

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
        <div className="ml-2 text-[12px] text-gray-500">{toIso} 기준 누계·장부가 / {year}년 상각비</div>
        <div className="ml-auto flex gap-2">
          <button type="button" onClick={openPicker} className={btn + " font-medium"}>+ 전표에서 고르기</button>
          <button type="button" onClick={startNew} className={btn}>+ 직접 등록</button>
        </div>
      </div>

      {err && <div className={styles.msgError}>{err}</div>}
      {msg && <div className={msg.error ? styles.msgError : styles.msgOk}>{msg.text}</div>}
      {!loading && assetAccounts.length === 0 && (
        <div className={styles.msgWarn}>감가상각 대상 계정이 없어요 — 설정 탭에서 비품·차량운반구 같은 계정의 &quot;감가상각 대상&quot;을 켜 주세요.</div>
      )}

      {/* 전표 고르기 */}
      {picking && (
        <div className={styles.cardSm + " text-[13px]"}>
          <div className="flex items-center gap-2 mb-2">
            <div className="font-semibold">감가상각 대상 계정(비품 등)이 차변인 전표</div>
            <input value={candQ} onChange={e => setCandQ(e.target.value)} placeholder="검색 (적요·거래처·계정·날짜·금액)" className={styles.inputSm + " w-64"} />
            <button type="button" onClick={() => setPicking(false)} className={btn + " ml-auto"}>닫기</button>
          </div>
          {candShown.length === 0 ? (
            <div className="text-gray-400 py-3">고를 전표가 없어요 — 입출금에서 그 줄 계정을 <b>비품</b>·<b>차량운반구</b> 같은 감가상각 대상 계정으로 적으면 여기 나와요. 전표 없이 산 건 [+ 직접 등록]으로.</div>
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

      {/* 자산 대장 */}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[1500px] border-collapse text-[13px]">
          <colgroup>
            <col style={{ width: 130 }} /><col /><col style={{ width: 120 }} /><col style={{ width: 120 }} />
            <col style={{ width: 110 }} /><col style={{ width: 72 }} /><col style={{ width: 160 }} /><col style={{ width: 84 }} />
            <col style={{ width: 120 }} /><col style={{ width: 110 }} /><col style={{ width: 100 }} /><col style={{ width: 100 }} />
            <col style={{ width: 100 }} /><col style={{ width: 130 }} /><col style={{ width: 120 }} />
          </colgroup>
          <thead>
            <tr className="border-b border-gray-300 bg-gray-50 text-[12px] text-gray-600 whitespace-nowrap">
              <th className="px-2 py-2 text-left">취득일</th>
              <th className="px-2 py-2 text-left">자산명</th>
              <th className="px-2 py-2 text-left">모델번호</th>
              <th className="px-2 py-2 text-left">일련번호</th>
              <th className="px-2 py-2 text-left">계정</th>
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
            {editId === "new" && editRow("new", null)}
            {loading ? (
              <tr><td colSpan={15} className="px-2 py-6 text-center text-gray-400">불러오는 중…</td></tr>
            ) : assets.length === 0 && editId !== "new" ? (
              <tr><td colSpan={15} className="px-2 py-6 text-center text-gray-400">등록한 자산이 없어요</td></tr>
            ) : assets.map(a => editId === a.id ? editRow(a.id, a) : (
              <tr key={a.id} className="hover:bg-gray-50/60">
                <td className={td + " tabular-nums"}>{a.acquired_date}</td>
                <td className={td}>
                  <div className="font-medium">{a.name}</div>
                  <div className="text-[11px] text-gray-500">{a.source_journal_line_id ? "전표에서" : "직접 등록"}</div>
                </td>
                <td className={td + " font-mono text-[12px]"}>{a.model_number ?? ""}</td>
                <td className={td + " font-mono text-[12px]"}>{a.serial_number ?? ""}</td>
                <td className={td}>{a.account_name ?? <span className="text-red-600">없음</span>}</td>
                <td className={td}>{methodName(a.method)}</td>
                <td className={td}>{typeOf(a.asset_type).label}</td>
                <td className={td}>
                  {a.method === "immediate" ? "—" : `${a.useful_life_years}년`}
                  {a.end_month && <div className="text-[11px] text-gray-500">{a.end_month.slice(0, 7)}까지</div>}
                </td>
                <td className={td + " tabular-nums"}>{(a.start_month ?? a.acquired_date).slice(0, 7)}</td>
                <td className={tdNum}>{formatComma(a.cost)}</td>
                <td className={tdNum}>{formatComma(a.year_amount)}</td>
                <td className={tdNum}>{formatComma(a.accumulated)}</td>
                <td className={tdNum + " font-semibold"}>{formatComma(a.book_value)}</td>
                <td className={td + " text-gray-600"}>{a.memo ?? ""}</td>
                <td className={td + " text-right whitespace-nowrap"}>
                  <button type="button" onClick={() => startEdit(a)} disabled={editId !== null} className={btn + " disabled:opacity-40"}>수정</button>
                  <button type="button" onClick={() => handleDelete(a)} disabled={editId !== null} title="자산 지우기 (감가상각 전표도 같이 지워짐)"
                    className="ml-1 w-7 h-7 rounded text-gray-400 hover:text-red-600 hover:bg-red-50 text-base leading-none disabled:opacity-40">✕</button>
                </td>
              </tr>
            ))}
          </tbody>
          {assets.length > 0 && (
            <tfoot>
              <tr className="border-t border-gray-300 font-semibold">
                <td className="px-2 py-2" colSpan={9}>합계 {assets.length}건</td>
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
