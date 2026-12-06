"use client";

// 4대보험·세금 탭 (마이그 263)
// - 직원 목록 + 직원별 설정: 과세 월급여·가족 수 → [자동 계산](DB) → 고지서에 맞게 고쳐서 [저장]
//   저장하면 "이 달부터" 적용, 급여가 바뀌기 전까지 다음 달들도 그대로 (이전 달은 안 바뀜)
// - 고지서: 합쳐서 오는 종류별 고지액 입력 → 회사 부담분 = 고지액 - 직원 본인분 합 (고지서를 따름)
//   저장하면 귀속 달 말일 전표: 예수금(본인분) + 세금과공과/복리후생비(회사분) / 미지급금
// - 요율 · 근로소득 간이세액표(엑셀 올리기)
// - 다음 단계 급여: 매월 말일 급여 / 예수금(이 표의 본인분+소득세+지방세) + 미지급금 — 이 표 금액을 그대로 씀
import { useEffect, useState } from "react";
import * as XLSX from "xlsx";
import { styles } from "@/common/styles";
import { formatComma, parseDigits } from "@/lib/format";
import { monthRange } from "@/lib/accounting";
import {
  type Employee, type PaySetting, type InsuranceRate, type TaxTable, type BillLine, type InsKind, type AmountKey,
  INS_KINDS, AMOUNT_KEYS,
  loadEmployees, saveEmployee, setNationalId, loadSettingsForMonth, saveSetting, calcSetting,
  loadRates, saveRate, loadTaxTables, uploadTaxTable, parseTaxTableSheet, loadBillView, saveBill, deleteBill,
} from "@/lib/payroll";

interface Props { tenantId: string; anchor: Date; onAnchorChange: (d: Date) => void }

const firstOfMonth = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
const n = (s: string) => Number(parseDigits(s) || "0");

// 금액 칸: 본인 / 회사 짝
const PAIRS: { label: string; emp: AmountKey | null; er: AmountKey | null }[] = [
  { label: "국민연금", emp: "np_emp", er: "np_er" },
  { label: "건강보험", emp: "hi_emp", er: "hi_er" },
  { label: "장기요양", emp: "ltc_emp", er: "ltc_er" },
  { label: "고용보험", emp: "ei_emp", er: "ei_er" },
  { label: "산재보험", emp: null, er: "ia_er" },
  { label: "소득세", emp: "income_tax", er: null },
  { label: "지방소득세", emp: "local_tax", er: null },
];
const EMP_KEYS: AmountKey[] = ["np_emp", "hi_emp", "ltc_emp", "ei_emp", "income_tax", "local_tax"];

type EmpRow = {
  name: string; national_id: string; phone: string; hire_date: string; leave_date: string; memo: string; is_active: boolean;
  pay_taxable: string; pay_nontaxable: string; dependents: string;
  np_on: boolean; hi_on: boolean; ei_on: boolean; ia_on: boolean;
  amounts: Record<AmountKey, string>;
};
const emptyAmounts = () => Object.fromEntries(AMOUNT_KEYS.map(k => [k, ""])) as Record<AmountKey, string>;

export default function InsurancePanel({ anchor, onAnchorChange }: Props) {
  const { label } = monthRange(anchor);
  const month = firstOfMonth(anchor);
  const year = anchor.getFullYear(), mon = anchor.getMonth() + 1;
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [settings, setSettings] = useState<PaySetting[]>([]);
  const [rates, setRates] = useState<InsuranceRate[]>([]);
  const [taxTables, setTaxTables] = useState<TaxTable[]>([]);
  const [bill, setBill] = useState<BillLine[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [reload, setReload] = useState(0);
  const [editId, setEditId] = useState<string | "new" | null>(null);
  const [edit, setEdit] = useState<EmpRow | null>(null);
  const [saving, setSaving] = useState(false);
  const [billEdit, setBillEdit] = useState<Record<InsKind, string> | null>(null);
  const [rateEdit, setRateEdit] = useState<{ id: string | null; row: Record<string, string> } | null>(null);
  const [taxFrom, setTaxFrom] = useState("");

  useEffect(() => {
    let cancelled = false;
    Promise.all([loadEmployees(), loadSettingsForMonth(month), loadRates(), loadTaxTables(), loadBillView(month)])
      .then(([emp, set, rt, tt, bv]) => {
        if (cancelled) return;
        setEmployees(emp.rows); setSettings(set.rows); setRates(rt); setTaxTables(tt); setBill(bv.rows);
        setErr(emp.error ?? set.error ?? bv.error);
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [month, reload]);

  const settingOf = (id: string) => settings.find(s => s.employee_id === id) ?? null;
  const shift = (d: number) => onAnchorChange(new Date(year, mon - 1 + d, 1));
  const refresh = () => setReload(r => r + 1);

  // ── 직원 줄 수정 ──
  function startEdit(e: Employee | null) {
    const s = e ? settingOf(e.id) : null;
    setEditId(e ? e.id : "new");
    setEdit({
      name: e?.name ?? "", national_id: "", phone: e?.phone ?? "", hire_date: e?.hire_date ?? "", leave_date: e?.leave_date ?? "",
      memo: e?.memo ?? "", is_active: e?.is_active ?? true,
      pay_taxable: s ? String(s.pay_taxable) : "", pay_nontaxable: s ? String(s.pay_nontaxable) : "", dependents: s ? String(s.dependents) : "1",
      np_on: s?.np_on ?? true, hi_on: s?.hi_on ?? true, ei_on: s?.ei_on ?? true, ia_on: s?.ia_on ?? true,
      amounts: s ? (Object.fromEntries(AMOUNT_KEYS.map(k => [k, String(s[k])])) as Record<AmountKey, string>) : emptyAmounts(),
    });
  }
  const cancelEdit = () => { setEditId(null); setEdit(null); };

  async function autoCalc() {
    if (!edit) return;
    const { result, error } = await calcSetting(month, n(edit.pay_taxable), Number(edit.dependents) || 1,
      { np: edit.np_on, hi: edit.hi_on, ei: edit.ei_on, ia: edit.ia_on });
    if (error || !result) { setMsg({ text: `계산 실패: ${error}`, error: true }); return; }
    const amounts = { ...edit.amounts };
    for (const k of AMOUNT_KEYS) if (result[k] !== null) amounts[k] = String(result[k]);
    setEdit({ ...edit, amounts });
    setMsg(result.note ? { text: result.note, error: true } : { text: "계산했어요 — 고지서와 다르면 칸을 고친 뒤 저장하세요" });
  }

  async function saveEdit() {
    if (!edit || !editId || saving) return;
    if (!edit.name.trim()) { setMsg({ text: "이름을 넣어 주세요", error: true }); return; }
    const d = Number(edit.dependents);
    if (!(d >= 1 && d <= 11)) { setMsg({ text: "공제대상가족 수는 1~11 (본인 포함)", error: true }); return; }
    setSaving(true);
    const r = await saveEmployee(editId === "new" ? null : editId, {
      name: edit.name.trim(), phone: edit.phone.trim() || null, hire_date: edit.hire_date || null, leave_date: edit.leave_date || null,
      memo: edit.memo.trim() || null, is_active: edit.is_active,
    });
    let e = r.error;
    if (!e && r.id && edit.national_id.trim()) e = await setNationalId("employee", r.id, edit.national_id);
    if (!e && r.id && edit.pay_taxable !== "") {
      const amounts = Object.fromEntries(AMOUNT_KEYS.map(k => [k, n(edit.amounts[k])])) as Record<AmountKey, number>;
      e = await saveSetting(r.id, month, {
        pay_taxable: n(edit.pay_taxable), pay_nontaxable: n(edit.pay_nontaxable), dependents: d,
        np_on: edit.np_on, hi_on: edit.hi_on, ei_on: edit.ei_on, ia_on: edit.ia_on, ...amounts, memo: null,
      });
    }
    setSaving(false);
    if (e) { setMsg({ text: `저장 실패: ${e}`, error: true }); return; }
    setMsg({ text: `저장했어요 — ${label}부터 이 설정으로 (급여가 바뀌기 전까지 다음 달도 그대로)` });
    cancelEdit();
    refresh();
  }

  // ── 고지서 ──
  function startBill() {
    setBillEdit(Object.fromEntries(INS_KINDS.map(k => [k.key, String(bill.find(b => b.kind === k.key)?.billed ?? "")])) as Record<InsKind, string>);
  }
  async function saveBillEdit() {
    if (!billEdit) return;
    const amounts = Object.fromEntries(INS_KINDS.map(k => [k.key, n(billEdit[k.key])])) as Record<InsKind, number>;
    const e = await saveBill(month, amounts);
    if (e) { setMsg({ text: `고지서 저장 실패: ${e}`, error: true }); return; }
    setMsg({ text: `${label} 고지서 저장 — 말일 전표를 만들었어요` });
    setBillEdit(null);
    refresh();
  }
  async function removeBill() {
    if (!confirm(`${label} 고지서를 지울까요? 그 전표도 같이 지워져요.`)) return;
    const e = await deleteBill(month);
    setMsg(e ? { text: `지우기 실패: ${e}`, error: true } : { text: "고지서를 지웠어요" });
    refresh();
  }

  // ── 요율 ──
  const RATE_FIELDS: { key: keyof InsuranceRate; label: string; unit: string }[] = [
    { key: "np_rate", label: "국민연금", unit: "%" }, { key: "np_base_min", label: "연금 하한", unit: "원" },
    { key: "np_base_max", label: "연금 상한", unit: "원" }, { key: "hi_rate", label: "건강", unit: "%" },
    { key: "ltc_ratio", label: "장기요양(건강보험료의)", unit: "%" }, { key: "ei_emp_rate", label: "고용 본인", unit: "%" },
    { key: "ei_er_rate", label: "고용 회사", unit: "%" }, { key: "ia_rate", label: "산재", unit: "%" },
  ];
  function startRate(r: InsuranceRate | null) {
    const base = r ?? rates[0];
    const row: Record<string, string> = { effective_from: r ? r.effective_from.slice(0, 7) : month.slice(0, 7), memo: base?.memo ?? "" };
    for (const f of RATE_FIELDS) row[f.key] = base ? String(base[f.key]) : "";
    setRateEdit({ id: r?.id ?? null, row });
  }
  async function saveRateEdit() {
    if (!rateEdit) return;
    const r = rateEdit.row;
    const num = (k: string) => Number(r[k]);
    if (RATE_FIELDS.some(f => !(num(f.key) >= 0) || r[f.key] === "")) { setMsg({ text: "요율 칸을 모두 숫자로 채워 주세요", error: true }); return; }
    const e = await saveRate(rateEdit.id, {
      effective_from: `${r.effective_from}-01`, np_rate: num("np_rate"), np_base_min: num("np_base_min"), np_base_max: num("np_base_max"),
      hi_rate: num("hi_rate"), ltc_ratio: num("ltc_ratio"), ei_emp_rate: num("ei_emp_rate"), ei_er_rate: num("ei_er_rate"), ia_rate: num("ia_rate"),
      memo: r.memo.trim() || null,
    });
    if (e) { setMsg({ text: `요율 저장 실패: ${e}`, error: true }); return; }
    setMsg({ text: "요율을 저장했어요 — 직원 줄 [수정] → [자동 계산]으로 다시 맞추세요" });
    setRateEdit(null);
    refresh();
  }

  // ── 간이세액표 올리기 ──
  async function onTaxFile(file: File | undefined) {
    if (!file) return;
    if (!taxFrom) { setMsg({ text: "적용 시작 달을 먼저 고르세요", error: true }); return; }
    const wb = XLSX.read(await file.arrayBuffer());
    const rows = wb.SheetNames.flatMap(s => parseTaxTableSheet(XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[s], { header: 1, raw: true })));
    if (rows.length < 50) { setMsg({ text: `구간을 ${rows.length}줄밖에 못 읽었어요 — 국세청 근로소득 간이세액표 엑셀이 맞는지 확인해 주세요`, error: true }); return; }
    if (!confirm(`${rows.length}개 구간을 읽었어요 (${formatComma(rows[0].from)}원 ~ ${formatComma(rows[rows.length - 1].to)}원). ${taxFrom}부터 적용할까요?`)) return;
    const { count, error } = await uploadTaxTable(`${taxFrom}-01`, file.name, rows);
    setMsg(error ? { text: `올리기 실패: ${error}`, error: true } : { text: `간이세액표 ${count}구간 저장 — ${taxFrom}부터 [자동 계산]에 쓰여요` });
    refresh();
  }

  const btn = "h-7 px-2 rounded border border-gray-200 hover:border-gray-400 bg-white text-[12px]";
  const td = "px-2 py-1.5 border-b border-gray-100 align-middle";
  const tdNum = td + " text-right tabular-nums";
  const inp = "w-full h-8 px-1.5 rounded border border-gray-300 focus:border-black outline-none bg-white text-[13px]";
  const empSum = (s: PaySetting) => EMP_KEYS.reduce((t, k) => t + s[k], 0);
  const totals = AMOUNT_KEYS.reduce((o, k) => ({ ...o, [k]: settings.reduce((t, s) => t + s[k], 0) }), {} as Record<AmountKey, number>);

  function editRow(key: string) {
    if (!edit) return null;
    const set = (p: Partial<EmpRow>) => setEdit({ ...edit, ...p });
    const setAmt = (k: AmountKey, v: string) => setEdit({ ...edit, amounts: { ...edit.amounts, [k]: parseDigits(v) } });
    const amt = (k: AmountKey | null) => k ? <input value={edit.amounts[k] ? formatComma(edit.amounts[k]) : ""} onChange={e => setAmt(k, e.target.value)} className={inp + " text-right tabular-nums h-7"} /> : <div className="h-7" />;
    const chk = (k: "np_on" | "hi_on" | "ei_on" | "ia_on", l: string) => (
      <label className="flex items-center gap-1 text-[11px] whitespace-nowrap"><input type="checkbox" checked={edit[k]} onChange={e => set({ [k]: e.target.checked } as Partial<EmpRow>)} />{l}</label>
    );
    return (
      <tr key={key} className="bg-yellow-50/70 align-top">
        <td className={td}>
          <input autoFocus value={edit.name} onChange={e => set({ name: e.target.value })} placeholder="이름" className={inp} />
          <input value={edit.national_id} onChange={e => set({ national_id: e.target.value })} placeholder="주민번호 (바꿀 때만)" className={inp + " mt-1 text-[12px]"} />
        </td>
        <td className={td}>
          <input type="date" value={edit.hire_date} onChange={e => set({ hire_date: e.target.value })} title="입사일" className={inp} />
          <input type="date" value={edit.leave_date} onChange={e => set({ leave_date: e.target.value })} title="퇴사일" className={inp + " mt-1"} />
        </td>
        <td className={td}>
          <input value={edit.pay_taxable ? formatComma(edit.pay_taxable) : ""} onChange={e => set({ pay_taxable: parseDigits(e.target.value) })} placeholder="과세 월급여" className={inp + " text-right tabular-nums"} />
          <input value={edit.pay_nontaxable ? formatComma(edit.pay_nontaxable) : ""} onChange={e => set({ pay_nontaxable: parseDigits(e.target.value) })} placeholder="비과세(식대 등)" className={inp + " mt-1 text-right tabular-nums"} />
        </td>
        <td className={td}>
          <div className="flex items-center gap-1"><input value={edit.dependents} onChange={e => set({ dependents: e.target.value.replace(/\D/g, "") })} className={inp + " text-right w-10"} /><span className="text-[11px]">명</span></div>
          <div className="mt-1 grid grid-cols-2 gap-x-1">{chk("np_on", "연금")}{chk("hi_on", "건강")}{chk("ei_on", "고용")}{chk("ia_on", "산재")}</div>
        </td>
        {PAIRS.map(p => (
          <td key={p.label} className={td}><div className="space-y-1">{amt(p.emp)}{amt(p.er)}</div></td>
        ))}
        <td className={tdNum + " text-gray-400 text-[12px]"}>—</td>
        <td className={td + " text-right whitespace-nowrap"}>
          <button type="button" onClick={autoCalc} className={btn + " mb-1"} title="요율·간이세액표로 계산 (DB)">자동 계산</button><br />
          <button type="button" onClick={saveEdit} disabled={saving} className="h-7 px-3 rounded bg-black text-white text-[12px] font-medium disabled:opacity-50">{saving ? "저장 중…" : "저장"}</button>
          <button type="button" onClick={cancelEdit} className="ml-1 h-7 px-2 rounded text-[12px] text-gray-500 hover:text-black">취소</button>
        </td>
      </tr>
    );
  }

  const billTotal = bill.reduce((t, b) => t + (b.billed ?? 0), 0);
  const hasBill = bill.some(b => b.billed !== null);

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => shift(-1)} className={btn} aria-label="지난달">‹</button>
        <div className="text-base font-semibold w-28 text-center">{label}</div>
        <button type="button" onClick={() => shift(1)} className={btn} aria-label="다음달">›</button>
        <div className="ml-2 text-[12px] text-gray-500">설정은 저장한 달부터 · 급여가 바뀌기 전까지 그대로</div>
        <button type="button" onClick={() => startEdit(null)} disabled={editId !== null} className={btn + " ml-auto font-medium disabled:opacity-40"}>+ 직원 추가</button>
      </div>

      {err && <div className={styles.msgError}>{err}</div>}
      {msg && <div className={msg.error ? styles.msgError : styles.msgOk}>{msg.text}</div>}

      {/* 직원별 설정 */}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[1500px] border-collapse text-[13px]">
          <colgroup>
            <col style={{ width: 150 }} /><col style={{ width: 130 }} /><col style={{ width: 130 }} /><col style={{ width: 100 }} />
            {PAIRS.map(p => <col key={p.label} style={{ width: 96 }} />)}
            <col style={{ width: 110 }} /><col style={{ width: 130 }} />
          </colgroup>
          <thead>
            <tr className="border-b border-gray-300 bg-gray-50 text-[12px] text-gray-600 whitespace-nowrap">
              <th className="px-2 py-2 text-left">이름 · 주민번호</th>
              <th className="px-2 py-2 text-left">입사 · 퇴사</th>
              <th className="px-2 py-2 text-right">과세 · 비과세</th>
              <th className="px-2 py-2 text-left">가족 · 가입</th>
              {PAIRS.map(p => (
                <th key={p.label} className="px-2 py-2 text-right">{p.label}<div className="text-[10px] font-normal text-gray-400">{p.emp && p.er ? "본인 / 회사" : p.emp ? "본인" : "회사"}</div></th>
              ))}
              <th className="px-2 py-2 text-right">실지급 예상</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {editId === "new" && editRow("new")}
            {loading ? (
              <tr><td colSpan={13} className="px-2 py-6 text-center text-gray-400">불러오는 중…</td></tr>
            ) : employees.length === 0 && editId !== "new" ? (
              <tr><td colSpan={13} className="px-2 py-6 text-center text-gray-400">직원이 없어요 — [+ 직원 추가]</td></tr>
            ) : employees.map(e => {
              if (editId === e.id) return editRow(e.id);
              const s = settingOf(e.id);
              const v = (k: AmountKey | null) => k && s ? <div className="tabular-nums">{formatComma(s[k])}</div> : <div className="text-gray-300">{k ? "—" : ""}</div>;
              return (
                <tr key={e.id} className={"hover:bg-gray-50/60 align-top" + (e.is_active ? "" : " text-gray-400")}>
                  <td className={td}><div className="font-medium">{e.name}</div><div className="text-[11px] text-gray-500 font-mono">{e.national_id_mask ?? "주민번호 없음"}</div></td>
                  <td className={td + " text-[12px] tabular-nums"}><div>{e.hire_date ?? "—"}</div><div className="text-gray-500">{e.leave_date ? `${e.leave_date} 퇴사` : ""}</div></td>
                  <td className={tdNum}>{s ? <><div>{formatComma(s.pay_taxable)}</div><div className="text-[11px] text-gray-500">{s.pay_nontaxable ? formatComma(s.pay_nontaxable) : ""}</div></> : <span className="text-amber-600 text-[12px]">설정 없음</span>}</td>
                  <td className={td + " text-[12px]"}>{s && <><div>{s.dependents}명</div><div className="text-[11px] text-gray-500">{[s.np_on && "연금", s.hi_on && "건강", s.ei_on && "고용", s.ia_on && "산재"].filter(Boolean).join("·")}</div><div className="text-[10px] text-gray-400">{s.effective_from.slice(0, 7)}부터</div></>}</td>
                  {PAIRS.map(p => <td key={p.label} className={tdNum}><div className="space-y-1">{v(p.emp)}{p.er && v(p.er)}</div></td>)}
                  <td className={tdNum + " font-semibold"}>{s ? formatComma(s.pay_taxable + s.pay_nontaxable - empSum(s)) : ""}</td>
                  <td className={td + " text-right"}>
                    <button type="button" onClick={() => startEdit(e)} disabled={editId !== null} className={btn + " disabled:opacity-40"}>수정</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
          {settings.length > 0 && (
            <tfoot>
              <tr className="border-t border-gray-300 font-semibold align-top">
                <td className="px-2 py-2" colSpan={4}>{label} 합계 {settings.length}명</td>
                {PAIRS.map(p => (
                  <td key={p.label} className="px-2 py-2 text-right tabular-nums"><div className="space-y-1">{p.emp && <div>{formatComma(totals[p.emp])}</div>}{p.er && <div>{formatComma(totals[p.er])}</div>}</div></td>
                ))}
                <td colSpan={2}></td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      {/* 고지서 */}
      <div className={styles.cardSm + " text-[13px]"}>
        <div className="flex items-center gap-2 mb-2">
          <div className="font-semibold">{label} 4대보험 고지서 (합쳐서 온 금액)</div>
          <div className="text-[12px] text-gray-500">회사 부담분 = 고지액 − 직원 본인분 합 (고지서를 따름) · 저장하면 {label} 말일 전표: 예수금(본인분) + 세금과공과(연금)/복리후생비(건강·장기요양·고용·산재) / 미지급금 → 통장 출금 줄은 <b>미지급금</b></div>
          <div className="ml-auto flex gap-1">
            {billEdit ? (<>
              <button type="button" onClick={saveBillEdit} className="h-7 px-3 rounded bg-black text-white text-[12px] font-medium">저장</button>
              <button type="button" onClick={() => setBillEdit(null)} className="h-7 px-2 rounded text-[12px] text-gray-500 hover:text-black">취소</button>
            </>) : (<>
              <button type="button" onClick={startBill} className={btn}>{hasBill ? "수정" : "고지액 넣기"}</button>
              {hasBill && <button type="button" onClick={removeBill} className={btn + " hover:text-red-600"}>지우기</button>}
            </>)}
          </div>
        </div>
        <table className="border-collapse">
          <thead>
            <tr className="text-[12px] text-gray-500 border-b border-gray-200">
              <th className="text-left pr-6 py-1 font-normal">종류</th>
              <th className="text-right pr-6 py-1 font-normal w-36">고지액</th>
              <th className="text-right pr-6 py-1 font-normal">직원 본인분 합</th>
              <th className="text-right pr-6 py-1 font-normal">회사분 (고지서 기준)</th>
              <th className="text-right pr-6 py-1 font-normal">회사분 (요율 계산)</th>
              <th className="text-right pr-6 py-1 font-normal">차이</th>
              <th className="text-left py-1 font-normal">회사분 계정</th>
            </tr>
          </thead>
          <tbody>
            {INS_KINDS.map(k => {
              const b = bill.find(x => x.kind === k.key);
              const diff = b && b.er_billed !== null ? b.er_billed - b.er_calc : null;
              return (
                <tr key={k.key} className="border-b border-gray-100">
                  <td className="pr-6 py-1">{k.label}</td>
                  <td className="pr-6 py-1 text-right tabular-nums">
                    {billEdit ? <input value={billEdit[k.key] ? formatComma(billEdit[k.key]) : ""} onChange={e => setBillEdit({ ...billEdit, [k.key]: parseDigits(e.target.value) })} className={inp + " text-right tabular-nums"} />
                      : b?.billed !== null && b?.billed !== undefined ? formatComma(b.billed) : <span className="text-gray-300">—</span>}
                  </td>
                  <td className="pr-6 py-1 text-right tabular-nums">{b ? formatComma(b.emp_sum) : ""}</td>
                  <td className="pr-6 py-1 text-right tabular-nums font-semibold">{b?.er_billed !== null && b?.er_billed !== undefined ? formatComma(b.er_billed) : ""}</td>
                  <td className="pr-6 py-1 text-right tabular-nums text-gray-500">{b ? formatComma(b.er_calc) : ""}</td>
                  <td className={"pr-6 py-1 text-right tabular-nums " + (diff ? "text-amber-600" : "text-gray-400")}>{diff === null ? "" : diff > 0 ? `+${formatComma(diff)}` : formatComma(diff)}</td>
                  <td className="py-1 text-gray-600">{k.account}</td>
                </tr>
              );
            })}
            {hasBill && (
              <tr className="font-semibold"><td className="pr-6 py-1">합계</td><td className="pr-6 py-1 text-right tabular-nums">{formatComma(billTotal)}</td><td colSpan={5}></td></tr>
            )}
          </tbody>
        </table>
        {bill.some(b => b.billed !== null && b.emp_sum > b.billed) && (
          <div className={styles.msgWarn + " mt-2"}>본인분 합이 고지액보다 큰 종류가 있어요 — 직원 설정을 고지서에 맞게 고쳐 주세요 (전표는 고지액까지만 잡혀요)</div>
        )}
      </div>

      {/* 요율 */}
      <div className={styles.cardSm + " text-[13px]"}>
        <div className="flex items-center gap-2 mb-2">
          <div className="font-semibold">요율</div>
          <div className="text-[12px] text-gray-500">공단 고시가 바뀌면 새 줄을 넣어요 (그 달부터 [자동 계산]에 쓰임) · 산재는 우리 업종 고지 요율</div>
          <button type="button" onClick={() => startRate(null)} disabled={!!rateEdit} className={btn + " ml-auto disabled:opacity-40"}>+ 새 요율</button>
        </div>
        <table className="border-collapse w-full">
          <thead>
            <tr className="text-[12px] text-gray-500 border-b border-gray-200">
              <th className="text-left pr-3 py-1 font-normal">적용 시작</th>
              {RATE_FIELDS.map(f => <th key={f.key} className="text-right pr-3 py-1 font-normal">{f.label}</th>)}
              <th className="text-left pr-3 py-1 font-normal">메모</th><th></th>
            </tr>
          </thead>
          <tbody>
            {[...(rateEdit && !rateEdit.id ? [null] : []), ...rates].map(r => {
              const editing = rateEdit && (r ? rateEdit.id === r.id : !rateEdit.id);
              if (editing && rateEdit) {
                const setR = (k: string, v: string) => setRateEdit({ ...rateEdit, row: { ...rateEdit.row, [k]: v } });
                return (
                  <tr key={r?.id ?? "new"} className="bg-yellow-50/70">
                    <td className="pr-3 py-1"><input type="month" value={rateEdit.row.effective_from} onChange={e => setR("effective_from", e.target.value)} className={inp} /></td>
                    {RATE_FIELDS.map(f => <td key={f.key} className="pr-3 py-1"><input value={rateEdit.row[f.key]} onChange={e => setR(f.key, e.target.value.replace(/[^\d.]/g, ""))} className={inp + " text-right tabular-nums"} /></td>)}
                    <td className="pr-3 py-1"><input value={rateEdit.row.memo} onChange={e => setR("memo", e.target.value)} className={inp} /></td>
                    <td className="py-1 text-right whitespace-nowrap">
                      <button type="button" onClick={saveRateEdit} className="h-7 px-3 rounded bg-black text-white text-[12px] font-medium">저장</button>
                      <button type="button" onClick={() => setRateEdit(null)} className="ml-1 h-7 px-2 rounded text-[12px] text-gray-500 hover:text-black">취소</button>
                    </td>
                  </tr>
                );
              }
              if (!r) return null;
              return (
                <tr key={r.id} className="border-b border-gray-100">
                  <td className="pr-3 py-1 tabular-nums">{r.effective_from.slice(0, 7)}</td>
                  {RATE_FIELDS.map(f => <td key={f.key} className="pr-3 py-1 text-right tabular-nums">{f.unit === "원" ? formatComma(r[f.key] as number) : `${r[f.key]}%`}</td>)}
                  <td className="pr-3 py-1 text-[12px] text-gray-500">{r.memo ?? ""}</td>
                  <td className="py-1 text-right"><button type="button" onClick={() => startRate(r)} disabled={!!rateEdit} className={btn + " disabled:opacity-40"}>수정</button></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* 간이세액표 */}
      <div className={styles.cardSm + " text-[13px]"}>
        <div className="font-semibold mb-1">근로소득 간이세액표 (소득세 100% 기준)</div>
        <div className="text-[12px] text-gray-500 mb-2">국세청이 고시하는 엑셀(조견표)을 그대로 올려요. 적용 시작 달부터 [자동 계산]이 이 표로 소득세를 찾고, 지방소득세 = 소득세 10%. 표 범위 밖(월 1,000만원 이상)이나 자녀세액공제는 칸을 직접 고쳐요.</div>
        <div className="flex items-center gap-2 mb-2">
          <span className="text-[12px] text-gray-600">적용 시작</span>
          <input type="month" value={taxFrom} onChange={e => setTaxFrom(e.target.value)} className={styles.inputSm} />
          <label className={btn + " inline-flex items-center cursor-pointer font-medium"}>
            엑셀 올리기
            <input type="file" accept=".xlsx,.xls" className="hidden" onChange={e => { onTaxFile(e.target.files?.[0]); e.target.value = ""; }} />
          </label>
        </div>
        {taxTables.length === 0 ? <div className="text-gray-400 text-[12px]">아직 올린 표가 없어요</div> : (
          <ul className="text-[12px] text-gray-700 space-y-0.5">
            {taxTables.map(t => <li key={t.id}><b className="tabular-nums">{t.effective_from.slice(0, 7)}부터</b> · {t.name ?? ""} · {t.row_count}구간 · 올린 날 {t.uploaded_at.slice(0, 10)}</li>)}
          </ul>
        )}
      </div>
    </div>
  );
}
