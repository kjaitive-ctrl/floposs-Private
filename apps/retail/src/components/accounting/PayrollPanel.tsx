"use client";

// 급여 탭 (마이그 266)
// - 월 급여대장: [급여대장 만들기] → 재직 직원마다 한 줄 (지급 = 지난달 매월 반복 항목, 공제 = 4대보험·세금 탭 설정)
//   줄마다 [수정]→[저장]. 합계·실지급액은 DB 계산. [확정] → 말일 전표: 급여 / 예수금(공제) + 미지급금(실지급, 직원 거래처)
//   다음 달 10일 이체 줄 = 미지급금. 확정한 달은 [확정 취소] 전엔 못 고침
// - 급여명세서: 줄마다 [명세서] (엑셀 "급여명세" 양식 그림 — 복사·저장), 전체 ZIP
// - 퇴직급여: 근속 1년이 넘으면 그 1년치를 달마다 자동 (지급총액 ÷ 12), 1년 안 되면 0, 임원은 안 쌓음
// - 직원 정보(사번·부서·직급·직책·임원·근로시간·거래처) · 급여 항목
import { useEffect, useState } from "react";
import { styles } from "@/common/styles";
import { formatComma, parseDigits, parseSignedDigits } from "@/lib/format";
import { monthRange, type BizInfo, type Counterparty, loadBizInfo, loadCounterparties, addCounterparty } from "@/lib/accounting";
import {
  type EmployeeInfo, type PayItem, type JobRank, loadJobRanks, saveJobRank, deactivateJobRank, type PayrollRun, type PayrollLine, type RetirementStatus, type PaySetting,
  loadEmployeeInfos, updateEmployeeInfo, loadPayItems, savePayItem, deactivatePayItem,
  loadPayroll, buildPayroll, savePayrollLine, deletePayrollLine, setPayrollRun,
  runRetirement, loadRetirementStatus, loadSettingsForMonth, calcSetting,
} from "@/lib/payroll";
import { drawPayslip, payslipFileName } from "@/lib/payslipImage";
import { canvasToBlob } from "@/lib/vatStatementImage";

interface Props { tenantId: string; anchor: Date; onAnchorChange: (d: Date) => void }

const firstOfMonth = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type LineEdit = { earnings: Record<string, string>; deductions: Record<string, string>; memo: string };
type InfoEdit = { emp_no: string; name: string; department: string; job_rank_id: string; job_title: string; is_executive: boolean;
  regular_hours: string; hire_date: string; leave_date: string; counterparty_id: string; is_active: boolean };
type ItemEdit = { id: string | null; kind: "earning" | "deduction"; name: string; taxable: boolean; nontax_limit: string; recurring: boolean; sort_order: string };

export default function PayrollPanel({ tenantId, anchor, onAnchorChange }: Props) {
  const { label } = monthRange(anchor);
  const month = firstOfMonth(anchor);
  const year = anchor.getFullYear(), mon = anchor.getMonth() + 1;
  const [emps, setEmps] = useState<EmployeeInfo[]>([]);
  const [items, setItems] = useState<PayItem[]>([]);
  const [run, setRun] = useState<PayrollRun | null>(null);
  const [lines, setLines] = useState<PayrollLine[]>([]);
  const [settings, setSettings] = useState<PaySetting[]>([]);
  const [retire, setRetire] = useState<RetirementStatus[]>([]);
  const [cps, setCps] = useState<Counterparty[]>([]);
  const [biz, setBiz] = useState<BizInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [reload, setReload] = useState(0);
  const [editId, setEditId] = useState<string | null>(null);
  const [edit, setEdit] = useState<LineEdit | null>(null);
  const [infoId, setInfoId] = useState<string | null>(null);
  const [info, setInfo] = useState<InfoEdit | null>(null);
  const [itemEdit, setItemEdit] = useState<ItemEdit | null>(null);
  const [ranks, setRanks] = useState<JobRank[]>([]);
  const [rankEdit, setRankEdit] = useState<{ id: string | null; name: string; base_pay: string; sort_order: string; memo: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ url: string; canvas: HTMLCanvasElement; name: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const rErr = await runRetirement();
      const [e, it, pr, st, rs, cp, bz, rk] = await Promise.all([
        loadEmployeeInfos(), loadPayItems(), loadPayroll(month), loadSettingsForMonth(month), loadRetirementStatus(),
        loadCounterparties(tenantId), loadBizInfo(tenantId), loadJobRanks(),
      ]);
      if (cancelled) return;
      setEmps(e); setItems(it); setRun(pr.run); setLines(pr.lines); setSettings(st.rows); setRetire(rs); setCps(cp); setBiz(bz.info); setRanks(rk);
      setErr(pr.error ?? st.error ?? rErr);
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [tenantId, month, reload]);

  const refresh = () => setReload(r => r + 1);
  const shift = (d: number) => onAnchorChange(new Date(year, mon - 1 + d, 1));
  const empOf = (id: string) => emps.find(e => e.id === id);
  const earnItems = items.filter(i => i.kind === "earning" && i.is_active);
  const dedItems = items.filter(i => i.kind === "deduction" && i.is_active);
  const confirmed = run?.status === "confirmed";
  const sortedLines = [...lines].sort((a, b) => {
    const ea = empOf(a.employee_id), eb = empOf(b.employee_id);
    return (ea?.emp_no ?? "~").localeCompare(eb?.emp_no ?? "~") || (ea?.name ?? "").localeCompare(eb?.name ?? "");
  });

  // ── 급여대장 ──
  async function build() {
    setBusy(true);
    const { count, error } = await buildPayroll(month);
    setBusy(false);
    setMsg(error ? { text: `만들기 실패: ${error}`, error: true } : { text: count ? `${count}명 줄을 만들었어요 — 격려금 등 이번 달만 있는 건 [수정]으로` : "새로 넣을 직원이 없어요 (이미 다 있음)" });
    refresh();
  }
  async function toggleConfirm() {
    if (!run) return;
    if (!confirmed && lines.length === 0) return;
    const ok = confirmed
      ? confirm(`${label} 급여 확정을 취소할까요? 급여 전표와 이 달 퇴직급여 전표가 지워져요.`)
      : confirm(`${label} 급여를 확정할까요? ${label} 말일 급여 전표를 만들어요 (실지급 합계 ${formatComma(lines.reduce((t, l) => t + l.net, 0))}원).`);
    if (!ok) return;
    const e = await setPayrollRun(run.id, { status: confirmed ? "draft" : "confirmed" });
    setMsg(e ? { text: `실패: ${e}`, error: true } : { text: confirmed ? "확정을 취소했어요" : "확정했어요 — 말일 급여 전표를 만들었어요" });
    refresh();
  }
  async function changePayDate(v: string) {
    if (!run || !v || v === run.pay_date) return;
    const e = await setPayrollRun(run.id, { pay_date: v });
    setMsg(e ? { text: `지급일 저장 실패: ${e}`, error: true } : { text: "지급일을 바꿨어요" });
    refresh();
  }

  function startEdit(l: PayrollLine) {
    const toStr = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));
    setEditId(l.id); setEdit({ earnings: toStr(l.earnings), deductions: toStr(l.deductions), memo: l.memo ?? "" });
  }
  const cancelEdit = () => { setEditId(null); setEdit(null); };
  async function saveEdit() {
    if (!edit || !editId) return;
    const toNum = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== "" && v !== "-" && Number(v) !== 0).map(([k, v]) => [k, Number(v)]));
    const e = await savePayrollLine(editId, { earnings: toNum(edit.earnings), deductions: toNum(edit.deductions), memo: edit.memo.trim() || null });
    if (e) { setMsg({ text: `저장 실패: ${e}`, error: true }); return; }
    setMsg({ text: "저장했어요" });
    cancelEdit(); refresh();
  }
  // 이 줄 과세 급여로 소득세·지방세만 다시 찾기 (간이세액표, DB)
  async function recalcTax(l: PayrollLine) {
    if (!edit) return;
    const s = settings.find(x => x.employee_id === l.employee_id);
    const taxable = earnItems.reduce((t, i) => {
      const v = Number(edit.earnings[i.id] || 0);
      return t + (i.taxable ? v : Math.max(0, v - (i.nontax_limit ?? v)));
    }, 0);
    const { result, error } = await calcSetting(month, taxable, s?.dependents ?? 1, { np: false, hi: false, ei: false, ia: false });
    if (error || !result) { setMsg({ text: `계산 실패: ${error}`, error: true }); return; }
    if (result.income_tax === null) { setMsg({ text: result.note ?? "간이세액표에서 못 찾았어요", error: true }); return; }
    const it = items.find(i => i.code === "income_tax"), lt = items.find(i => i.code === "local_tax");
    const ded = { ...edit.deductions };
    if (it) ded[it.id] = String(result.income_tax);
    if (lt) ded[lt.id] = String(result.local_tax ?? 0);
    setEdit({ ...edit, deductions: ded });
    setMsg({ text: `과세 ${formatComma(taxable)}원 · 가족 ${s?.dependents ?? 1}명 → 소득세 ${formatComma(result.income_tax)} · 지방세 ${formatComma(result.local_tax ?? 0)} (저장해야 반영)` });
  }
  async function removeLine(l: PayrollLine) {
    if (!confirm(`${empOf(l.employee_id)?.name ?? ""} 줄을 이 달 급여대장에서 뺄까요?`)) return;
    const e = await deletePayrollLine(l.id);
    setMsg(e ? { text: `지우기 실패: ${e}`, error: true } : { text: "뺐어요" });
    refresh();
  }

  // ── 명세서 ──
  function slipCanvas(l: PayrollLine) {
    const emp = empOf(l.employee_id);
    if (!emp || !biz || !run) return null;
    return { canvas: drawPayslip({ info: biz, emp, line: l, items, year, month: mon, payDate: run.pay_date }), name: payslipFileName(year, mon, emp.name) };
  }
  function openSlip(l: PayrollLine) {
    const s = slipCanvas(l);
    if (!s) { setMsg({ text: "내정보(회사명·대표자)를 못 불러왔어요", error: true }); return; }
    setPreview({ url: s.canvas.toDataURL("image/png"), canvas: s.canvas, name: s.name });
  }
  async function copySlip() {
    if (!preview) return;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": await canvasToBlob(preview.canvas) })]);
      setMsg({ text: "명세서 그림을 복사했어요 — 카톡에 붙여넣기" });
    } catch { setMsg({ text: "복사가 안 돼요 — [저장]을 쓰세요", error: true }); }
  }
  async function saveAll() {
    const JSZip = (await import("jszip")).default;
    const zip = new JSZip();
    for (const l of sortedLines) {
      const s = slipCanvas(l);
      if (s) zip.file(s.name, await canvasToBlob(s.canvas));
    }
    downloadBlob(await zip.generateAsync({ type: "blob" }), `급여명세서_${year}-${String(mon).padStart(2, "0")}.zip`);
  }

  // ── 직원 정보 ──
  function startInfo(e: EmployeeInfo) {
    setInfoId(e.id);
    setInfo({ emp_no: e.emp_no ?? "", name: e.name, department: e.department ?? "", job_rank_id: e.job_rank_id ?? "", job_title: e.job_title ?? "",
      is_executive: e.is_executive, regular_hours: String(e.regular_hours), hire_date: e.hire_date ?? "", leave_date: e.leave_date ?? "",
      counterparty_id: e.counterparty_id ?? "", is_active: e.is_active });
  }
  async function newCpFromName() {
    if (!info) return;
    const c = await addCounterparty(tenantId, info.name);
    if (!c) { setMsg({ text: `"${info.name}" 거래처를 못 만들었어요 — 같은 이름이 있으면 목록에서 고르세요`, error: true }); return; }
    setCps(prev => [...prev, c].sort((a, b) => a.name.localeCompare(b.name)));
    setInfo({ ...info, counterparty_id: c.id });
  }
  async function saveInfo() {
    if (!info || !infoId) return;
    if (!info.name.trim()) { setMsg({ text: "이름을 넣어 주세요", error: true }); return; }
    const e = await updateEmployeeInfo(infoId, {
      emp_no: info.emp_no.trim() || null, name: info.name.trim(), department: info.department.trim() || null,
      job_rank_id: info.job_rank_id || null, job_title: info.job_title.trim() || null, is_executive: info.is_executive,
      regular_hours: Number(info.regular_hours) || 209, hire_date: info.hire_date || null, leave_date: info.leave_date || null,
      counterparty_id: info.counterparty_id || null, is_active: info.is_active,
    });
    if (e) { setMsg({ text: `저장 실패: ${e}`, error: true }); return; }
    setMsg({ text: "직원 정보를 저장했어요 — 연결된 급여·퇴직급여 전표도 맞췄어요" });
    setInfoId(null); setInfo(null); refresh();
  }

  // ── 직급 ──
  async function saveRank() {
    if (!rankEdit) return;
    if (!rankEdit.name.trim()) { setMsg({ text: "직급 이름을 넣어 주세요", error: true }); return; }
    const e = await saveJobRank(rankEdit.id, { name: rankEdit.name.trim(), base_pay: rankEdit.base_pay ? Number(rankEdit.base_pay) : null, sort_order: Number(rankEdit.sort_order) || 50, memo: rankEdit.memo.trim() || null });
    if (e) { setMsg({ text: `저장 실패: ${e}`, error: true }); return; }
    setRankEdit(null); refresh();
  }
  async function removeRank(r: JobRank) {
    if (!confirm(`"${r.name}" 직급을 목록에서 뺄까요? 이 직급인 직원은 그대로 보여요.`)) return;
    const e = await deactivateJobRank(r.id);
    setMsg(e ? { text: `실패: ${e}`, error: true } : { text: `"${r.name}" 뺐어요` });
    refresh();
  }

  // ── 항목 ──
  async function saveItem() {
    if (!itemEdit) return;
    if (!itemEdit.name.trim()) { setMsg({ text: "항목 이름을 넣어 주세요", error: true }); return; }
    const e = await savePayItem(itemEdit.id, {
      kind: itemEdit.kind, name: itemEdit.name.trim(), taxable: itemEdit.taxable,
      nontax_limit: itemEdit.kind === "earning" && !itemEdit.taxable && itemEdit.nontax_limit ? Number(itemEdit.nontax_limit) : null,
      recurring: itemEdit.recurring, sort_order: Number(itemEdit.sort_order) || 50,
    });
    if (e) { setMsg({ text: `저장 실패: ${e}`, error: true }); return; }
    setItemEdit(null); refresh();
  }
  async function removeItem(i: PayItem) {
    if (!confirm(`"${i.name}" 항목을 목록에서 뺄까요? 이미 쓴 달 금액은 그대로예요.`)) return;
    const e = await deactivatePayItem(i.id);
    setMsg(e ? { text: `실패: ${e}`, error: true } : { text: `"${i.name}" 뺐어요` });
    refresh();
  }

  const btn = "h-7 px-2 rounded border border-gray-200 hover:border-gray-400 bg-white text-[12px]";
  const td = "px-2 py-1.5 border-b border-gray-100 align-middle";
  const tdNum = td + " text-right tabular-nums";
  const inp = "w-full h-8 px-1.5 rounded border border-gray-300 focus:border-black outline-none bg-white text-[13px]";
  const sum = (k: "gross" | "deduction_total" | "net") => lines.reduce((t, l) => t + l[k], 0);
  const colSum = (kind: "earnings" | "deductions", id: string) => lines.reduce((t, l) => t + (l[kind][id] ?? 0), 0);
  const ncols = 2 + earnItems.length + 1 + dedItems.length + 3;

  function lineRow(l: PayrollLine) {
    const emp = empOf(l.employee_id);
    const s = settings.find(x => x.employee_id === l.employee_id);
    const differs = s && s.pay_taxable !== l.taxable;
    if (editId === l.id && edit) {
      const cell = (kind: "earnings" | "deductions", id: string, signed: boolean) => (
        <td key={id} className={td}>
          <input value={edit[kind][id] ? (edit[kind][id] === "-" ? "-" : formatComma(edit[kind][id])) : ""}
            onChange={e => setEdit({ ...edit, [kind]: { ...edit[kind], [id]: signed ? parseSignedDigits(e.target.value) : parseDigits(e.target.value) } })}
            className={inp + " text-right tabular-nums"} />
        </td>
      );
      return (
        <tr key={l.id} className="bg-yellow-50/70">
          <td className={td + " tabular-nums"}>{emp?.emp_no ?? ""}</td>
          <td className={td + " font-medium"}>{emp?.name}<input value={edit.memo} onChange={e => setEdit({ ...edit, memo: e.target.value })} placeholder="메모" className={inp + " mt-1 h-7 text-[12px]"} /></td>
          {earnItems.map(i => cell("earnings", i.id, false))}
          <td className={tdNum + " text-gray-400 text-[12px]"}>저장 시 계산</td>
          {dedItems.map(i => cell("deductions", i.id, true))}
          <td className={tdNum + " text-gray-400 text-[12px]"} colSpan={2}>저장 시 계산</td>
          <td className={td + " text-right whitespace-nowrap"}>
            <button type="button" onClick={() => recalcTax(l)} className={btn + " mb-1"} title="이 줄 과세 급여로 간이세액표에서 소득세·지방세 다시 찾기">소득세 다시</button><br />
            <button type="button" onClick={saveEdit} className="h-7 px-3 rounded bg-black text-white text-[12px] font-medium">저장</button>
            <button type="button" onClick={cancelEdit} className="ml-1 h-7 px-2 rounded text-[12px] text-gray-500 hover:text-black">취소</button>
          </td>
        </tr>
      );
    }
    return (
      <tr key={l.id} className="hover:bg-gray-50/60">
        <td className={td + " tabular-nums"}>{emp?.emp_no ?? ""}</td>
        <td className={td}>
          <div className="font-medium">{emp?.name}{emp?.is_executive && <span className="ml-1 text-[11px] text-gray-500">임원</span>}</div>
          {differs && <div className="text-[11px] text-amber-600" title="4대보험·소득세는 설정 급여 기준이에요">설정 과세 {formatComma(s.pay_taxable)}와 다름</div>}
          {l.memo && <div className="text-[11px] text-gray-500">{l.memo}</div>}
        </td>
        {earnItems.map(i => <td key={i.id} className={tdNum}>{l.earnings[i.id] ? formatComma(l.earnings[i.id]) : ""}</td>)}
        <td className={tdNum + " font-semibold bg-gray-50"}>{formatComma(l.gross)}</td>
        {dedItems.map(i => <td key={i.id} className={tdNum}>{l.deductions[i.id] ? formatComma(l.deductions[i.id]) : ""}</td>)}
        <td className={tdNum + " font-semibold bg-gray-50"}>{formatComma(l.deduction_total)}</td>
        <td className={tdNum + " font-semibold"}>{formatComma(l.net)}</td>
        <td className={td + " text-right whitespace-nowrap"}>
          {!confirmed && <button type="button" onClick={() => startEdit(l)} disabled={editId !== null} className={btn + " disabled:opacity-40"}>수정</button>}
          <button type="button" onClick={() => openSlip(l)} className={btn + " ml-1"}>명세서</button>
          {!confirmed && <button type="button" onClick={() => removeLine(l)} disabled={editId !== null} title="이 달 급여대장에서 빼기"
            className="ml-1 w-7 h-7 rounded text-gray-400 hover:text-red-600 hover:bg-red-50 text-base leading-none disabled:opacity-40">✕</button>}
        </td>
      </tr>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-2 flex-wrap">
        <button type="button" onClick={() => shift(-1)} className={btn} aria-label="지난달">‹</button>
        <div className="text-base font-semibold w-28 text-center">{label}</div>
        <button type="button" onClick={() => shift(1)} className={btn} aria-label="다음달">›</button>
        {run && (<>
          <span className={styles.badge + " ml-2 " + (confirmed ? styles.badgeRegistered : styles.badgeSample)}>{confirmed ? "확정" : "작성 중"}</span>
          <span className="ml-2 text-[12px] text-gray-600">지급일</span>
          <input type="date" key={run.pay_date} defaultValue={run.pay_date} disabled={confirmed} onBlur={e => changePayDate(e.target.value)} className={styles.inputSm + " w-40"} />
        </>)}
        <div className="ml-auto flex gap-2">
          {!confirmed && <button type="button" onClick={build} disabled={busy} className={btn + " font-medium disabled:opacity-40"}>{run ? "+ 빠진 직원 넣기" : "급여대장 만들기"}</button>}
          {run && lines.length > 0 && <button type="button" onClick={saveAll} className={btn}>명세서 전체 저장</button>}
          {run && <button type="button" onClick={toggleConfirm} disabled={editId !== null || (!confirmed && lines.length === 0)}
            className={(confirmed ? btn : "h-7 px-3 rounded bg-black text-white text-[12px] font-medium") + " disabled:opacity-40"}>{confirmed ? "확정 취소" : "확정"}</button>}
        </div>
      </div>
      <div className="text-[12px] text-gray-500">확정하면 {label} 말일 전표: 급여 / 예수금(공제) + 미지급금(실지급) · 지급일 이체 줄 = <b>미지급금</b> · 4대보험 본인분·소득세는 4대보험·세금 탭 설정에서 가져와요</div>

      {err && <div className={styles.msgError}>{err}</div>}
      {msg && <div className={msg.error ? styles.msgError : styles.msgOk}>{msg.text}</div>}

      {/* 급여대장 */}
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-[13px]" style={{ minWidth: 260 + ncols * 95 }}>
          <thead>
            <tr className="border-b border-gray-300 bg-gray-50 text-[12px] text-gray-600 whitespace-nowrap">
              <th className="px-2 py-2 text-left w-20">사번</th>
              <th className="px-2 py-2 text-left w-36">성명</th>
              {earnItems.map(i => <th key={i.id} className="px-2 py-2 text-right w-24">{i.name}{!i.taxable && <div className="text-[10px] font-normal text-gray-400">비과세</div>}</th>)}
              <th className="px-2 py-2 text-right w-28 bg-gray-100">지급총액</th>
              {dedItems.map(i => <th key={i.id} className="px-2 py-2 text-right w-24">{i.name}</th>)}
              <th className="px-2 py-2 text-right w-28 bg-gray-100">공제총액</th>
              <th className="px-2 py-2 text-right w-28">실지급액</th>
              <th className="w-44"></th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={ncols} className="px-2 py-6 text-center text-gray-400">불러오는 중…</td></tr>
            ) : !run ? (
              <tr><td colSpan={ncols} className="px-2 py-6 text-center text-gray-400">{label} 급여대장이 아직 없어요 — [급여대장 만들기]</td></tr>
            ) : lines.length === 0 ? (
              <tr><td colSpan={ncols} className="px-2 py-6 text-center text-gray-400">줄이 없어요 — 재직 중인 직원이 없거나 4대보험·세금 탭에서 직원을 먼저 넣어 주세요</td></tr>
            ) : sortedLines.map(lineRow)}
          </tbody>
          {lines.length > 0 && (
            <tfoot>
              <tr className="border-t border-gray-300 font-semibold">
                <td className="px-2 py-2" colSpan={2}>합계 {lines.length}명</td>
                {earnItems.map(i => <td key={i.id} className="px-2 py-2 text-right tabular-nums">{formatComma(colSum("earnings", i.id))}</td>)}
                <td className="px-2 py-2 text-right tabular-nums bg-gray-50">{formatComma(sum("gross"))}</td>
                {dedItems.map(i => <td key={i.id} className="px-2 py-2 text-right tabular-nums">{formatComma(colSum("deductions", i.id))}</td>)}
                <td className="px-2 py-2 text-right tabular-nums bg-gray-50">{formatComma(sum("deduction_total"))}</td>
                <td className="px-2 py-2 text-right tabular-nums">{formatComma(sum("net"))}</td>
                <td></td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      {/* 퇴직급여 */}
      <div className={styles.cardSm + " text-[13px]"}>
        <div className="font-semibold mb-1">퇴직급여 (자동)</div>
        <div className="text-[12px] text-gray-500 mb-2">근속 1년이 넘으면 입사한 달부터 확정된 급여 달마다 지급총액 ÷ 12를 그 달 말일 전표로(퇴직급여 / 퇴직급여충당부채). 1년 안 되면 0, 임원은 안 쌓음.</div>
        <table className="border-collapse">
          <thead><tr className="text-[12px] text-gray-500 border-b border-gray-200">
            <th className="text-left pr-6 py-1 font-normal">성명</th><th className="text-left pr-6 py-1 font-normal">입사일</th>
            <th className="text-left pr-6 py-1 font-normal">1년 되는 날</th><th className="text-right pr-6 py-1 font-normal">쌓인 달</th>
            <th className="text-right pr-6 py-1 font-normal">쌓인 금액</th><th className="text-left py-1 font-normal">상태</th>
          </tr></thead>
          <tbody>
            {retire.map(r => {
              const today = new Date().toISOString().slice(0, 10);
              const state = r.is_executive ? "임원 — 안 쌓음" : !r.hire_date ? "입사일 없음" : r.eligible_from && r.eligible_from <= today ? "쌓는 중" : `${r.eligible_from}부터`;
              return (
                <tr key={r.employee_id} className="border-b border-gray-100">
                  <td className="pr-6 py-1">{r.name}</td><td className="pr-6 py-1 tabular-nums">{r.hire_date ?? "—"}</td>
                  <td className="pr-6 py-1 tabular-nums">{r.eligible_from ?? "—"}</td><td className="pr-6 py-1 text-right tabular-nums">{r.months}</td>
                  <td className="pr-6 py-1 text-right tabular-nums">{formatComma(r.accrued)}</td><td className="py-1 text-gray-600">{state}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* 직원 정보 */}
      <div className={styles.cardSm + " text-[13px]"}>
        <div className="font-semibold mb-1">직원 정보</div>
        <div className="text-[12px] text-gray-500 mb-2">새 직원·주민번호·4대보험 설정은 4대보험·세금 탭. 여기선 명세서·급여 전표에 쓰는 정보. 거래처 = 급여 받는 사람(미지급금에 붙음).</div>
        <table className="border-collapse w-full">
          <thead><tr className="text-[12px] text-gray-500 border-b border-gray-200">
            {["사번", "성명", "부서", "직급", "직책", "임원", "정규근로", "입사일", "퇴사일", "거래처", ""].map((h, i) => <th key={i} className="text-left pr-3 py-1 font-normal">{h}</th>)}
          </tr></thead>
          <tbody>
            {emps.map(e => infoId === e.id && info ? (
              <tr key={e.id} className="bg-yellow-50/70">
                <td className="pr-3 py-1 w-24"><input value={info.emp_no} onChange={x => setInfo({ ...info, emp_no: x.target.value })} className={inp} /></td>
                <td className="pr-3 py-1"><input value={info.name} onChange={x => setInfo({ ...info, name: x.target.value })} className={inp} /></td>
                <td className="pr-3 py-1"><input value={info.department} onChange={x => setInfo({ ...info, department: x.target.value })} className={inp} /></td>
                <td className="pr-3 py-1"><select value={info.job_rank_id} onChange={x => setInfo({ ...info, job_rank_id: x.target.value })} className={inp}><option value="">없음</option>{ranks.filter(r => r.is_active || r.id === info.job_rank_id).map(r => <option key={r.id} value={r.id}>{r.name}</option>)}</select></td>
                <td className="pr-3 py-1"><input value={info.job_title} onChange={x => setInfo({ ...info, job_title: x.target.value })} className={inp} /></td>
                <td className="pr-3 py-1"><input type="checkbox" checked={info.is_executive} onChange={x => setInfo({ ...info, is_executive: x.target.checked })} /></td>
                <td className="pr-3 py-1 w-20"><input value={info.regular_hours} onChange={x => setInfo({ ...info, regular_hours: x.target.value.replace(/[^\d.]/g, "") })} className={inp + " text-right"} /></td>
                <td className="pr-3 py-1"><input type="date" value={info.hire_date} onChange={x => setInfo({ ...info, hire_date: x.target.value })} className={inp} /></td>
                <td className="pr-3 py-1"><input type="date" value={info.leave_date} onChange={x => setInfo({ ...info, leave_date: x.target.value })} className={inp} /></td>
                <td className="pr-3 py-1">
                  <div className="flex gap-1">
                    <select value={info.counterparty_id} onChange={x => setInfo({ ...info, counterparty_id: x.target.value })} className={inp}>
                      <option value="">없음</option>
                      {cps.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                    <button type="button" onClick={newCpFromName} className={btn + " whitespace-nowrap"} title="이 이름으로 거래처를 새로 만들어 연결">+ 새로</button>
                  </div>
                </td>
                <td className="py-1 text-right whitespace-nowrap">
                  <label className="mr-2 text-[11px]"><input type="checkbox" checked={info.is_active} onChange={x => setInfo({ ...info, is_active: x.target.checked })} /> 재직</label>
                  <button type="button" onClick={saveInfo} className="h-7 px-3 rounded bg-black text-white text-[12px] font-medium">저장</button>
                  <button type="button" onClick={() => { setInfoId(null); setInfo(null); }} className="ml-1 h-7 px-2 rounded text-[12px] text-gray-500 hover:text-black">취소</button>
                </td>
              </tr>
            ) : (
              <tr key={e.id} className={"border-b border-gray-100" + (e.is_active ? "" : " text-gray-400")}>
                <td className="pr-3 py-1 tabular-nums">{e.emp_no ?? ""}</td><td className="pr-3 py-1 font-medium">{e.name}</td>
                <td className="pr-3 py-1">{e.department ?? ""}</td><td className="pr-3 py-1">{e.job_rank ?? ""}</td><td className="pr-3 py-1">{e.job_title ?? ""}</td>
                <td className="pr-3 py-1">{e.is_executive ? "임원" : ""}</td><td className="pr-3 py-1 tabular-nums">{e.regular_hours}</td>
                <td className="pr-3 py-1 tabular-nums">{e.hire_date ?? ""}</td><td className="pr-3 py-1 tabular-nums">{e.leave_date ?? ""}</td>
                <td className="pr-3 py-1">{cps.find(c => c.id === e.counterparty_id)?.name ?? <span className="text-gray-400">없음</span>}</td>
                <td className="py-1 text-right"><button type="button" onClick={() => startInfo(e)} disabled={infoId !== null} className={btn + " disabled:opacity-40"}>수정</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* 직급 */}
      <div className={styles.cardSm + " text-[13px]"}>
        <div className="flex items-center gap-2 mb-2">
          <div className="font-semibold">직급</div>
          <div className="text-[12px] text-gray-500">직원은 직급 id 로 연결 (이름을 바꿔도 그대로) · 직급별 기준보수(월)는 정해지면 넣어요</div>
          <button type="button" disabled={!!rankEdit} onClick={() => setRankEdit({ id: null, name: "", base_pay: "", sort_order: "50", memo: "" })} className={btn + " ml-auto disabled:opacity-40"}>+ 직급</button>
        </div>
        <table className="border-collapse">
          <thead><tr className="text-[12px] text-gray-500 border-b border-gray-200">
            <th className="text-left pr-6 py-1 font-normal">직급</th><th className="text-right pr-6 py-1 font-normal">기준보수 (월)</th>
            <th className="text-right pr-6 py-1 font-normal">순서</th><th className="text-left pr-6 py-1 font-normal">메모</th><th></th>
          </tr></thead>
          <tbody>
            {[...(rankEdit && !rankEdit.id ? [null] : []), ...ranks.filter(r => r.is_active)].map(r => {
              if (rankEdit && (r ? rankEdit.id === r.id : !rankEdit.id)) {
                const re = rankEdit;
                return (
                  <tr key={r?.id ?? "new"} className="bg-yellow-50/70">
                    <td className="pr-6 py-1"><input autoFocus value={re.name} onChange={x => setRankEdit({ ...re, name: x.target.value })} className={inp + " w-32"} /></td>
                    <td className="pr-6 py-1"><input value={re.base_pay ? formatComma(re.base_pay) : ""} onChange={x => setRankEdit({ ...re, base_pay: parseDigits(x.target.value) })} placeholder="나중에" className={inp + " w-32 text-right tabular-nums"} /></td>
                    <td className="pr-6 py-1"><input value={re.sort_order} onChange={x => setRankEdit({ ...re, sort_order: x.target.value.replace(/\D/g, "") })} className={inp + " w-16 text-right"} /></td>
                    <td className="pr-6 py-1"><input value={re.memo} onChange={x => setRankEdit({ ...re, memo: x.target.value })} className={inp + " w-48"} /></td>
                    <td className="py-1 text-right whitespace-nowrap">
                      <button type="button" onClick={saveRank} className="h-7 px-3 rounded bg-black text-white text-[12px] font-medium">저장</button>
                      <button type="button" onClick={() => setRankEdit(null)} className="ml-1 h-7 px-2 rounded text-[12px] text-gray-500 hover:text-black">취소</button>
                    </td>
                  </tr>
                );
              }
              if (!r) return null;
              return (
                <tr key={r.id} className="border-b border-gray-100">
                  <td className="pr-6 py-1">{r.name}</td>
                  <td className="pr-6 py-1 text-right tabular-nums">{r.base_pay !== null ? formatComma(r.base_pay) : <span className="text-gray-400">—</span>}</td>
                  <td className="pr-6 py-1 text-right tabular-nums text-gray-500">{r.sort_order}</td>
                  <td className="pr-6 py-1 text-gray-600">{r.memo ?? ""}</td>
                  <td className="py-1 text-right whitespace-nowrap">
                    <button type="button" disabled={!!rankEdit} onClick={() => setRankEdit({ id: r.id, name: r.name, base_pay: r.base_pay !== null ? String(r.base_pay) : "", sort_order: String(r.sort_order), memo: r.memo ?? "" })} className={btn + " disabled:opacity-40"}>수정</button>
                    <button type="button" onClick={() => removeRank(r)} className="ml-1 w-7 h-7 rounded text-gray-400 hover:text-red-600 hover:bg-red-50 text-base leading-none">✕</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* 급여 항목 */}
      <div className={styles.cardSm + " text-[13px]"}>
        <div className="flex items-center gap-2 mb-2">
          <div className="font-semibold">급여 항목</div>
          <div className="text-[12px] text-gray-500">매월 반복 = 다음 달 급여대장에 그대로 · 비과세는 월 한도까지만 (넘는 건 과세)</div>
          <div className="ml-auto flex gap-1">
            <button type="button" disabled={!!itemEdit} onClick={() => setItemEdit({ id: null, kind: "earning", name: "", taxable: true, nontax_limit: "", recurring: true, sort_order: "50" })} className={btn + " disabled:opacity-40"}>+ 지급 항목</button>
            <button type="button" disabled={!!itemEdit} onClick={() => setItemEdit({ id: null, kind: "deduction", name: "", taxable: true, nontax_limit: "", recurring: false, sort_order: "95" })} className={btn + " disabled:opacity-40"}>+ 공제 항목</button>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-6">
          {(["earning", "deduction"] as const).map(kind => (
            <table key={kind} className="border-collapse w-full self-start">
              <thead><tr className="text-[12px] text-gray-500 border-b border-gray-200">
                <th className="text-left pr-3 py-1 font-normal">{kind === "earning" ? "지급 항목" : "공제 항목"}</th>
                {kind === "earning" && <th className="text-left pr-3 py-1 font-normal">과세</th>}
                <th className="text-left pr-3 py-1 font-normal">매월 반복</th><th className="text-right pr-3 py-1 font-normal">순서</th><th></th>
              </tr></thead>
              <tbody>
                {[...(itemEdit && !itemEdit.id && itemEdit.kind === kind ? [null] : []), ...items.filter(i => i.kind === kind && i.is_active)].map(i => {
                  if (itemEdit && (i ? itemEdit.id === i.id : !itemEdit.id && itemEdit.kind === kind)) {
                    const ie = itemEdit;
                    return (
                      <tr key={i?.id ?? "new"} className="bg-yellow-50/70">
                        <td className="pr-3 py-1"><input autoFocus value={ie.name} onChange={x => setItemEdit({ ...ie, name: x.target.value })} className={inp} /></td>
                        {kind === "earning" && <td className="pr-3 py-1 whitespace-nowrap">
                          <label className="text-[12px]"><input type="checkbox" checked={ie.taxable} onChange={x => setItemEdit({ ...ie, taxable: x.target.checked })} /> 과세</label>
                          {!ie.taxable && <input value={ie.nontax_limit ? formatComma(ie.nontax_limit) : ""} onChange={x => setItemEdit({ ...ie, nontax_limit: parseDigits(x.target.value) })} placeholder="월 한도" className={inp + " w-24 ml-1 inline-block text-right"} />}
                        </td>}
                        <td className="pr-3 py-1"><input type="checkbox" checked={ie.recurring} onChange={x => setItemEdit({ ...ie, recurring: x.target.checked })} /></td>
                        <td className="pr-3 py-1 w-16"><input value={ie.sort_order} onChange={x => setItemEdit({ ...ie, sort_order: x.target.value.replace(/\D/g, "") })} className={inp + " text-right"} /></td>
                        <td className="py-1 text-right whitespace-nowrap">
                          <button type="button" onClick={saveItem} className="h-7 px-3 rounded bg-black text-white text-[12px] font-medium">저장</button>
                          <button type="button" onClick={() => setItemEdit(null)} className="ml-1 h-7 px-2 rounded text-[12px] text-gray-500 hover:text-black">취소</button>
                        </td>
                      </tr>
                    );
                  }
                  if (!i) return null;
                  return (
                    <tr key={i.id} className="border-b border-gray-100">
                      <td className="pr-3 py-1">{i.name}{i.code && <span className="ml-1 text-[10px] text-gray-400" title="프로그램이 쓰는 항목 — 이름만 바꿀 수 있어요">🔒</span>}</td>
                      {kind === "earning" && <td className="pr-3 py-1 text-[12px]">{i.taxable ? "과세" : `비과세${i.nontax_limit ? ` (월 ${formatComma(i.nontax_limit)})` : ""}`}</td>}
                      <td className="pr-3 py-1 text-[12px]">{i.recurring ? "반복" : "그 달만"}</td>
                      <td className="pr-3 py-1 text-right tabular-nums text-gray-500">{i.sort_order}</td>
                      <td className="py-1 text-right whitespace-nowrap">
                        <button type="button" disabled={!!itemEdit} onClick={() => setItemEdit({ id: i.id, kind: i.kind, name: i.name, taxable: i.taxable, nontax_limit: i.nontax_limit ? String(i.nontax_limit) : "", recurring: i.recurring, sort_order: String(i.sort_order) })} className={btn + " disabled:opacity-40"}>수정</button>
                        {!i.code && <button type="button" onClick={() => removeItem(i)} className="ml-1 w-7 h-7 rounded text-gray-400 hover:text-red-600 hover:bg-red-50 text-base leading-none">✕</button>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ))}
        </div>
      </div>

      {/* 명세서 미리보기 */}
      {preview && (
        <div className={styles.modalOverlay} onClick={() => setPreview(null)}>
          <div className="bg-white rounded-xl p-4 max-h-[92vh] overflow-auto" onClick={e => e.stopPropagation()}>
            <div className="flex gap-2 mb-3">
              <button type="button" onClick={copySlip} className={btn + " font-medium"}>복사 (카톡)</button>
              <button type="button" onClick={async () => downloadBlob(await canvasToBlob(preview.canvas), preview.name)} className={btn}>저장</button>
              <button type="button" onClick={() => setPreview(null)} className={btn + " ml-auto"}>닫기</button>
            </div>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={preview.url} alt="급여명세서" style={{ width: 560 }} />
          </div>
        </div>
      )}
    </div>
  );
}
