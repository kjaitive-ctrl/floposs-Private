"use client";

// 외주용역비 탭 (마이그 263) — 3.3% 프리랜서 = 우리 모델 정보(models)
// - 지급할 때마다 한 줄: 날짜 · 사람 · 총액 → 소득세 3% · 지방소득세 0.3% · 실지급액은 DB 가 계산 (1,000원 미만도 뗌 — 2024-07 이후, 마이그 265)
//   전표(지급일): 외주용역비(총액) / 예수금(3.3%) + 미지급금(실지급액, 그 사람 거래처)
//   → 통장 송금 줄은 "미지급금", 다음 달 원천세 납부 줄은 "예수금"
// - [신고용 복사]: 그 달 지급분을 홈택스 간이지급명세서·원천세 신고 칸 순서대로 복사 (주민번호 전체 포함)
// - 사람 정보: 주민번호(DB 암호화) · 돈 받는 거래처(id 연결) · 업종코드(모델 940303)
import { useEffect, useState } from "react";
import { styles } from "@/common/styles";
import { formatComma, parseDigits } from "@/lib/format";
import { monthRange, type Counterparty, loadCounterparties, addCounterparty } from "@/lib/accounting";
import {
  type Freelancer, type OutsourcingRow,
  loadFreelancers, updateFreelancer, setNationalId, getNationalId,
  loadOutsourcingMonth, saveOutsourcing, deleteOutsourcing,
} from "@/lib/payroll";

interface Props { tenantId: string; anchor: Date; onAnchorChange: (d: Date) => void }

const firstOfMonth = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;

type PayRow = { pay_date: string; model_id: string; gross: string; memo: string };
type PersonRow = { national_id: string; counterparty_id: string; income_code: string };

export default function OutsourcingPanel({ tenantId, anchor, onAnchorChange }: Props) {
  const { label, toIso } = monthRange(anchor);
  const month = firstOfMonth(anchor);
  const year = anchor.getFullYear(), mon = anchor.getMonth() + 1;
  const [people, setPeople] = useState<Freelancer[]>([]);
  const [cps, setCps] = useState<Counterparty[]>([]);
  const [rows, setRows] = useState<OutsourcingRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [reload, setReload] = useState(0);
  const [editId, setEditId] = useState<string | "new" | null>(null);
  const [edit, setEdit] = useState<PayRow | null>(null);
  const [personId, setPersonId] = useState<string | null>(null);
  const [person, setPerson] = useState<PersonRow | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    Promise.all([loadFreelancers(tenantId), loadCounterparties(tenantId), loadOutsourcingMonth(month)]).then(([fl, cp, os]) => {
      if (cancelled) return;
      setPeople(fl.rows); setCps(cp); setRows(os.rows);
      setErr(fl.error ?? os.error);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [tenantId, month, reload]);

  const refresh = () => setReload(r => r + 1);
  const shift = (d: number) => onAnchorChange(new Date(year, mon - 1 + d, 1));
  const cpName = (id: string | null) => cps.find(c => c.id === id)?.name ?? null;
  const active = people.filter(p => p.is_active);

  // ── 지급 줄 ──
  function startNew() {
    setEditId("new");
    const today = new Date();
    const d = today.getFullYear() === year && today.getMonth() + 1 === mon ? today.toISOString().slice(0, 10) : toIso;
    setEdit({ pay_date: d, model_id: "", gross: "", memo: "" });
  }
  function startEdit(r: OutsourcingRow) { setEditId(r.id); setEdit({ pay_date: r.pay_date, model_id: r.model_id, gross: String(r.gross), memo: r.memo ?? "" }); }
  const cancelEdit = () => { setEditId(null); setEdit(null); };
  async function saveEdit() {
    if (!edit || !editId || saving) return;
    const gross = Number(parseDigits(edit.gross) || "0");
    if (!edit.pay_date || !edit.model_id || gross <= 0) { setMsg({ text: "지급일·사람·총액을 채워 주세요", error: true }); return; }
    setSaving(true);
    const e = await saveOutsourcing(editId === "new" ? null : editId, { model_id: edit.model_id, pay_date: edit.pay_date, gross, memo: edit.memo.trim() || null });
    setSaving(false);
    if (e) { setMsg({ text: `저장 실패: ${e}`, error: true }); return; }
    const p = people.find(x => x.id === edit.model_id);
    setMsg({ text: `저장했어요 — 전표를 만들었어요${p && !p.counterparty_id ? " (이 사람 거래처가 비어 있어요 — 아래 사람 정보에서 연결하세요)" : ""}` });
    cancelEdit();
    refresh();
  }
  async function remove(r: OutsourcingRow) {
    if (!confirm(`${r.pay_date} ${r.name} ${formatComma(r.gross)}원 지급을 지울까요? 전표도 같이 지워져요.`)) return;
    const e = await deleteOutsourcing(r.id);
    setMsg(e ? { text: `지우기 실패: ${e}`, error: true } : { text: "지웠어요" });
    refresh();
  }

  // ── 신고용 복사 (주민번호 전체를 이때만 꺼냄) ──
  async function copyForFiling() {
    if (rows.length === 0) return;
    const ids = [...new Set(rows.map(r => r.model_id))];
    const full = new Map<string, string>();
    for (const id of ids) {
      const { value, error } = await getNationalId("model", id);
      if (error) { setMsg({ text: `주민번호를 못 꺼냈어요: ${error}`, error: true }); return; }
      full.set(id, value ?? "");
    }
    const ym = `${year}${String(mon).padStart(2, "0")}`;
    const head = ["귀속연월", "지급연월", "지급일", "성명", "주민등록번호", "업종코드", "지급액", "세율", "소득세", "지방소득세", "실지급액"];
    const lines = rows.map(r => [ym, r.pay_date.slice(0, 7).replace("-", ""), r.pay_date, r.name, full.get(r.model_id) ?? "", r.income_code,
      r.gross, "3", r.income_tax, r.local_tax, r.net].join("\t"));
    await navigator.clipboard.writeText([head.join("\t"), ...lines].join("\n"));
    const missing = rows.filter(r => !full.get(r.model_id)).map(r => r.name);
    setMsg(missing.length ? { text: `복사했어요 — 주민번호가 없는 사람: ${[...new Set(missing)].join(", ")}`, error: true } : { text: `${rows.length}줄 복사했어요 — 엑셀·홈택스에 붙여넣기` });
  }

  // ── 사람 정보 ──
  function startPerson(p: Freelancer) { setPersonId(p.id); setPerson({ national_id: "", counterparty_id: p.counterparty_id ?? "", income_code: p.income_code }); }
  async function newCpFromName(p: Freelancer) {
    if (!person) return;
    const c = await addCounterparty(tenantId, p.name);
    if (!c) { setMsg({ text: `"${p.name}" 거래처를 못 만들었어요 — 같은 이름 거래처가 있으면 목록에서 고르세요`, error: true }); return; }
    setCps(prev => [...prev, c].sort((a, b) => a.name.localeCompare(b.name)));
    setPerson({ ...person, counterparty_id: c.id });
  }
  async function savePerson() {
    if (!person || !personId) return;
    let e = await updateFreelancer(personId, { counterparty_id: person.counterparty_id || null, income_code: person.income_code.trim() || "940303" });
    if (!e && person.national_id.trim()) e = await setNationalId("model", personId, person.national_id);
    if (e) { setMsg({ text: `저장 실패: ${e}`, error: true }); return; }
    setMsg({ text: "사람 정보를 저장했어요 — 이 사람 지급 전표도 다시 만들었어요" });
    setPersonId(null); setPerson(null);
    refresh();
  }

  const btn = "h-7 px-2 rounded border border-gray-200 hover:border-gray-400 bg-white text-[12px]";
  const td = "px-2 py-1.5 border-b border-gray-100 align-middle";
  const tdNum = td + " text-right tabular-nums";
  const inp = "w-full h-8 px-1.5 rounded border border-gray-300 focus:border-black outline-none bg-white text-[13px]";
  const sum = (k: "gross" | "income_tax" | "local_tax" | "net") => rows.reduce((t, r) => t + r[k], 0);
  const byPerson = [...rows.reduce((m, r) => {
    const o = m.get(r.model_id) ?? { name: r.name, mask: r.national_id_mask, n: 0, gross: 0, income_tax: 0, local_tax: 0, net: 0 };
    o.n += 1; o.gross += r.gross; o.income_tax += r.income_tax; o.local_tax += r.local_tax; o.net += r.net;
    return m.set(r.model_id, o);
  }, new Map<string, { name: string; mask: string | null; n: number; gross: number; income_tax: number; local_tax: number; net: number }>()).values()];

  function editRow(key: string) {
    if (!edit) return null;
    const set = (p: Partial<PayRow>) => setEdit({ ...edit, ...p });
    return (
      <tr key={key} className="bg-yellow-50/70">
        <td className={td}><input type="date" value={edit.pay_date} onChange={e => set({ pay_date: e.target.value })} className={inp} /></td>
        <td className={td} colSpan={3}>
          <select value={edit.model_id} onChange={e => set({ model_id: e.target.value })} className={inp}>
            <option value="">사람 고르기 (모델)</option>
            {active.map(p => <option key={p.id} value={p.id}>{p.name}{p.national_id_mask ? "" : " (주민번호 없음)"}</option>)}
          </select>
        </td>
        <td className={td}><input autoFocus value={edit.gross ? formatComma(edit.gross) : ""} onChange={e => set({ gross: parseDigits(e.target.value) })} placeholder="총액 (세전)" className={inp + " text-right tabular-nums"} /></td>
        <td className={tdNum + " text-gray-400 text-[12px]"} colSpan={3}>저장하면 3.3% 계산</td>
        <td className={td}></td>
        <td className={td}><input value={edit.memo} onChange={e => set({ memo: e.target.value })} placeholder="메모 (촬영 건 등)" className={inp} /></td>
        <td className={td + " text-right whitespace-nowrap"}>
          <button type="button" onClick={saveEdit} disabled={saving} className="h-7 px-3 rounded bg-black text-white text-[12px] font-medium disabled:opacity-50">{saving ? "저장 중…" : "저장"}</button>
          <button type="button" onClick={cancelEdit} className="ml-1 h-7 px-2 rounded text-[12px] text-gray-500 hover:text-black">취소</button>
        </td>
      </tr>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => shift(-1)} className={btn} aria-label="지난달">‹</button>
        <div className="text-base font-semibold w-28 text-center">{label}</div>
        <button type="button" onClick={() => shift(1)} className={btn} aria-label="다음달">›</button>
        <div className="ml-2 text-[12px] text-gray-500">통장 송금 줄 = <b>미지급금</b> · 원천세 납부 줄 = <b>예수금</b> (다음 달 10일)</div>
        <div className="ml-auto flex gap-2">
          <button type="button" onClick={copyForFiling} disabled={rows.length === 0} className={btn + " disabled:opacity-40"}>신고용 복사</button>
          <button type="button" onClick={startNew} disabled={editId !== null} className={btn + " font-medium disabled:opacity-40"}>+ 지급 추가</button>
        </div>
      </div>

      {err && <div className={styles.msgError}>{err}</div>}
      {msg && <div className={msg.error ? styles.msgError : styles.msgOk}>{msg.text}</div>}

      {/* 그 달 지급 (일별) */}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[1200px] border-collapse text-[13px]">
          <colgroup>
            <col style={{ width: 130 }} /><col style={{ width: 110 }} /><col style={{ width: 130 }} /><col style={{ width: 80 }} />
            <col style={{ width: 120 }} /><col style={{ width: 100 }} /><col style={{ width: 100 }} /><col style={{ width: 110 }} />
            <col style={{ width: 120 }} /><col /><col style={{ width: 120 }} />
          </colgroup>
          <thead>
            <tr className="border-b border-gray-300 bg-gray-50 text-[12px] text-gray-600 whitespace-nowrap">
              <th className="px-2 py-2 text-left">지급일</th>
              <th className="px-2 py-2 text-left">성명</th>
              <th className="px-2 py-2 text-left">주민번호</th>
              <th className="px-2 py-2 text-left">업종코드</th>
              <th className="px-2 py-2 text-right">지급액</th>
              <th className="px-2 py-2 text-right">소득세 3%</th>
              <th className="px-2 py-2 text-right">지방세 0.3%</th>
              <th className="px-2 py-2 text-right">실지급액</th>
              <th className="px-2 py-2 text-left">거래처</th>
              <th className="px-2 py-2 text-left">메모</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {editId === "new" && editRow("new")}
            {loading ? (
              <tr><td colSpan={11} className="px-2 py-6 text-center text-gray-400">불러오는 중…</td></tr>
            ) : rows.length === 0 && editId !== "new" ? (
              <tr><td colSpan={11} className="px-2 py-6 text-center text-gray-400">{label} 지급이 없어요</td></tr>
            ) : rows.map(r => editId === r.id ? editRow(r.id) : (
              <tr key={r.id} className="hover:bg-gray-50/60">
                <td className={td + " tabular-nums"}>{r.pay_date}</td>
                <td className={td + " font-medium"}>{r.name}</td>
                <td className={td + " font-mono text-[12px]"}>{r.national_id_mask ?? <span className="text-red-600 font-sans">없음</span>}</td>
                <td className={td + " tabular-nums"}>{r.income_code}</td>
                <td className={tdNum}>{formatComma(r.gross)}</td>
                <td className={tdNum}>{formatComma(r.income_tax)}</td>
                <td className={tdNum}>{formatComma(r.local_tax)}</td>
                <td className={tdNum + " font-semibold"}>{formatComma(r.net)}</td>
                <td className={td}>{r.counterparty ?? <span className="text-red-600">없음</span>}</td>
                <td className={td + " text-gray-600"}>{r.memo ?? ""}</td>
                <td className={td + " text-right whitespace-nowrap"}>
                  <button type="button" onClick={() => startEdit(r)} disabled={editId !== null} className={btn + " disabled:opacity-40"}>수정</button>
                  <button type="button" onClick={() => remove(r)} disabled={editId !== null} title="지급 지우기 (전표도 같이)"
                    className="ml-1 w-7 h-7 rounded text-gray-400 hover:text-red-600 hover:bg-red-50 text-base leading-none disabled:opacity-40">✕</button>
                </td>
              </tr>
            ))}
          </tbody>
          {rows.length > 0 && (
            <tfoot>
              <tr className="border-t border-gray-300 font-semibold">
                <td className="px-2 py-2" colSpan={4}>합계 {rows.length}건</td>
                <td className="px-2 py-2 text-right tabular-nums">{formatComma(sum("gross"))}</td>
                <td className="px-2 py-2 text-right tabular-nums">{formatComma(sum("income_tax"))}</td>
                <td className="px-2 py-2 text-right tabular-nums">{formatComma(sum("local_tax"))}</td>
                <td className="px-2 py-2 text-right tabular-nums">{formatComma(sum("net"))}</td>
                <td colSpan={3}></td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      {/* 사람별 그 달 합계 */}
      {byPerson.length > 0 && (
        <div className={styles.cardSm + " text-[13px]"}>
          <div className="font-semibold mb-2">{label} 사람별 합계 (원천세 신고)</div>
          <table className="border-collapse">
            <thead><tr className="text-[12px] text-gray-500 border-b border-gray-200">
              <th className="text-left pr-6 py-1 font-normal">성명</th><th className="text-left pr-6 py-1 font-normal">주민번호</th>
              <th className="text-right pr-6 py-1 font-normal">건수</th><th className="text-right pr-6 py-1 font-normal">지급액</th>
              <th className="text-right pr-6 py-1 font-normal">소득세</th><th className="text-right pr-6 py-1 font-normal">지방소득세</th>
              <th className="text-right py-1 font-normal">실지급액</th>
            </tr></thead>
            <tbody>
              {byPerson.map(p => (
                <tr key={p.name + p.mask} className="border-b border-gray-100">
                  <td className="pr-6 py-1">{p.name}</td><td className="pr-6 py-1 font-mono text-[12px]">{p.mask ?? ""}</td>
                  <td className="pr-6 py-1 text-right tabular-nums">{p.n}</td><td className="pr-6 py-1 text-right tabular-nums">{formatComma(p.gross)}</td>
                  <td className="pr-6 py-1 text-right tabular-nums">{formatComma(p.income_tax)}</td><td className="pr-6 py-1 text-right tabular-nums">{formatComma(p.local_tax)}</td>
                  <td className="py-1 text-right tabular-nums">{formatComma(p.net)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* 사람 정보 (모델) */}
      <div className={styles.cardSm + " text-[13px]"}>
        <div className="font-semibold mb-1">사람 정보 (모델 정보와 같은 사람)</div>
        <div className="text-[12px] text-gray-500 mb-2">새 사람은 설정 → 모델 관리에서 추가해요. 주민번호는 암호화해서 저장하고 화면엔 뒷자리를 가려요. 거래처는 통장 송금 줄과 전표에 붙는 그 사람 이름.</div>
        <table className="border-collapse w-full max-w-[900px]">
          <thead><tr className="text-[12px] text-gray-500 border-b border-gray-200">
            <th className="text-left pr-4 py-1 font-normal">이름</th><th className="text-left pr-4 py-1 font-normal">주민번호</th>
            <th className="text-left pr-4 py-1 font-normal">거래처</th><th className="text-left pr-4 py-1 font-normal">업종코드</th><th></th>
          </tr></thead>
          <tbody>
            {people.length === 0 ? <tr><td colSpan={5} className="py-3 text-gray-400">모델이 없어요</td></tr> : people.map(p => personId === p.id && person ? (
              <tr key={p.id} className="bg-yellow-50/70">
                <td className="pr-4 py-1 font-medium">{p.name}</td>
                <td className="pr-4 py-1"><input value={person.national_id} onChange={e => setPerson({ ...person, national_id: e.target.value })} placeholder={p.national_id_mask ?? "주민번호 13자리"} className={inp} /></td>
                <td className="pr-4 py-1">
                  <div className="flex gap-1">
                    <select value={person.counterparty_id} onChange={e => setPerson({ ...person, counterparty_id: e.target.value })} className={inp}>
                      <option value="">없음</option>
                      {cps.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                    <button type="button" onClick={() => newCpFromName(p)} className={btn + " whitespace-nowrap"} title="이 사람 이름으로 거래처를 새로 만들어 연결">+ 새로</button>
                  </div>
                </td>
                <td className="pr-4 py-1"><input value={person.income_code} onChange={e => setPerson({ ...person, income_code: e.target.value.replace(/\D/g, "") })} className={inp + " w-24 tabular-nums"} /></td>
                <td className="py-1 text-right whitespace-nowrap">
                  <button type="button" onClick={savePerson} className="h-7 px-3 rounded bg-black text-white text-[12px] font-medium">저장</button>
                  <button type="button" onClick={() => { setPersonId(null); setPerson(null); }} className="ml-1 h-7 px-2 rounded text-[12px] text-gray-500 hover:text-black">취소</button>
                </td>
              </tr>
            ) : (
              <tr key={p.id} className={"border-b border-gray-100" + (p.is_active ? "" : " text-gray-400")}>
                <td className="pr-4 py-1 font-medium">{p.name}{p.is_active ? "" : " (비활성)"}</td>
                <td className="pr-4 py-1 font-mono text-[12px]">{p.national_id_mask ?? <span className="text-gray-400 font-sans">없음</span>}</td>
                <td className="pr-4 py-1">{cpName(p.counterparty_id) ?? <span className="text-gray-400">없음</span>}</td>
                <td className="pr-4 py-1 tabular-nums">{p.income_code}</td>
                <td className="py-1 text-right"><button type="button" onClick={() => startPerson(p)} disabled={personId !== null} className={btn + " disabled:opacity-40"}>수정</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
