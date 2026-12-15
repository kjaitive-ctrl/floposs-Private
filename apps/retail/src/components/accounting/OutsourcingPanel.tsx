"use client";

// 외주용역비 탭 (마이그 263) — 3.3% 프리랜서 = 우리 모델 정보(models)
// - 지급할 때마다 한 줄: 날짜 · 사람 · 총액 → 소득세 3% · 지방소득세 0.3% · 실지급액은 DB 가 계산 (1,000원 미만도 뗌 — 2024-07 이후, 마이그 265)
//   전표(지급일): 외주용역비(총액) / 예수금(3.3%) + 미지급금(실지급액, 그 사람 거래처)
//   → 통장 송금 줄은 "미지급금", 다음 달 원천세 납부 줄은 "예수금"
// - [신고용 복사]: 그 달 지급분을 홈택스 간이지급명세서·원천세 신고 칸 순서대로 복사 (주민번호 전체 포함)
// - 모델: 여기서 추가·수정 (= 촬영 모델 목록, 내정보 모델 관리 대신). 모델명·실명(신고용)·주민번호(DB 암호화)·거래처(id)·업종코드(940303)·스펙
import { useEffect, useState } from "react";
import { styles } from "@/common/styles";
import { formatComma, parseDigits } from "@/lib/format";
import { monthRange, type Counterparty, loadCounterparties, addCounterparty } from "@/lib/accounting";
import {
  type Freelancer, type OutsourcingRow,
  loadFreelancers, updateFreelancer, createFreelancer, setNationalId, getNationalId,
  loadOutsourcingMonth, saveOutsourcing, deleteOutsourcing,
} from "@/lib/payroll";

interface Props { tenantId: string; anchor: Date; onAnchorChange: (d: Date) => void }

const firstOfMonth = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;

// pay_date = 촬영일(발생) · paid_on = 송금일 (입출금 칸). 송금일은 기본 촬영일, 나중에 보내면 바꿈 (마이그 286)
type PayRow = { pay_date: string; paid_on: string; model_id: string; gross: string; memo: string };
type PersonRow = { name: string; legal_name: string; national_id: string; counterparty_id: string; income_code: string;
  height: string; weight: string; top_size: string; bottom_size: string; shoe_size: string; body_type: string; phone: string; is_active: boolean };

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
    setEdit({ pay_date: d, paid_on: d, model_id: "", gross: "", memo: "" });
  }
  function startEdit(r: OutsourcingRow) { setEditId(r.id); setEdit({ pay_date: r.pay_date, paid_on: r.paid_on ?? r.pay_date, model_id: r.model_id, gross: String(r.gross), memo: r.memo ?? "" }); }
  const cancelEdit = () => { setEditId(null); setEdit(null); };
  async function saveEdit() {
    if (!edit || !editId || saving) return;
    const gross = Number(parseDigits(edit.gross) || "0");
    if (!edit.pay_date || !edit.model_id || gross <= 0) { setMsg({ text: "촬영일·사람·총액을 채워 주세요", error: true }); return; }
    const who = people.find(x => x.id === edit.model_id);
    if (who && !who.counterparty_id) {
      setMsg({ text: `${who.name}: 돈 받을 거래처가 없어요 — 아래 모델 목록에서 거래처를 먼저 연결해 주세요 (입출금에 자동으로 들어가야 해서)`, error: true });
      return;
    }
    const paid = edit.paid_on || edit.pay_date;
    setSaving(true);
    const e = await saveOutsourcing(editId === "new" ? null : editId, { model_id: edit.model_id, pay_date: edit.pay_date, paid_on: paid, gross, memo: edit.memo.trim() || null });
    setSaving(false);
    if (e) { setMsg({ text: `저장 실패: ${e}`, error: true }); return; }
    const md = (iso: string) => iso.slice(5).replace("-", "/");
    setMsg({ text: `저장했어요 — 전표(촬영일 ${md(edit.pay_date)}) + 입출금 인건비·세금 ${md(paid)} 칸에 실지급액` });
    cancelEdit();
    refresh();
  }
  async function remove(r: OutsourcingRow) {
    if (!confirm(`${r.pay_date} ${r.name} ${formatComma(r.gross)}원 지급을 지울까요? 전표·입출금 칸도 같이 빠져요.`)) return;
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
    const lines = rows.map(r => [ym, r.pay_date.slice(0, 7).replace("-", ""), r.pay_date, r.legal_name ?? r.name, full.get(r.model_id) ?? "", r.income_code,
      r.gross, "3", r.income_tax, r.local_tax, r.net].join("\t"));
    await navigator.clipboard.writeText([head.join("\t"), ...lines].join("\n"));
    const missing = rows.filter(r => !full.get(r.model_id)).map(r => r.legal_name ?? r.name);
    setMsg(missing.length ? { text: `복사했어요 — 주민번호가 없는 사람: ${[...new Set(missing)].join(", ")}`, error: true } : { text: `${rows.length}줄 복사했어요 — 엑셀·홈택스에 붙여넣기` });
  }

  // ── 모델 (프리랜서) — 추가·수정 ──
  const blankPerson = (): PersonRow => ({ name: "", legal_name: "", national_id: "", counterparty_id: "", income_code: "940303",
    height: "", weight: "", top_size: "", bottom_size: "", shoe_size: "", body_type: "", phone: "", is_active: true });
  function startPerson(p: Freelancer | null) {
    setPersonId(p ? p.id : "new");
    setPerson(p ? {
      name: p.name, legal_name: p.legal_name ?? "", national_id: "", counterparty_id: p.counterparty_id ?? "", income_code: p.income_code,
      height: p.height?.toString() ?? "", weight: p.weight?.toString() ?? "", top_size: p.top_size ?? "", bottom_size: p.bottom_size ?? "",
      shoe_size: p.shoe_size?.toString() ?? "", body_type: p.body_type ?? "", phone: p.phone ?? "", is_active: p.is_active,
    } : blankPerson());
  }
  async function newCpFromName() {
    if (!person) return;
    const nm = (person.legal_name || person.name).trim();
    if (!nm) { setMsg({ text: "모델명이나 실명을 먼저 넣어 주세요", error: true }); return; }
    const c = await addCounterparty(tenantId, nm);
    if (!c) { setMsg({ text: `"${nm}" 거래처를 못 만들었어요 — 같은 이름 거래처가 있으면 목록에서 고르세요`, error: true }); return; }
    setCps(prev => [...prev, c].sort((a, b) => a.name.localeCompare(b.name)));
    setPerson({ ...person, counterparty_id: c.id });
  }
  async function savePerson() {
    if (!person || !personId) return;
    if (!person.name.trim()) { setMsg({ text: "모델명을 넣어 주세요", error: true }); return; }
    const n = (v: string) => (v.trim() ? Number(v) : null);
    const fields = {
      name: person.name.trim(), legal_name: person.legal_name.trim() || null, counterparty_id: person.counterparty_id || null,
      income_code: person.income_code.trim() || "940303", height: n(person.height), weight: n(person.weight),
      top_size: person.top_size.trim() || null, bottom_size: person.bottom_size.trim() || null, shoe_size: n(person.shoe_size),
      body_type: person.body_type.trim() || null, phone: person.phone.trim() || null, is_active: person.is_active,
    };
    let id: string | null = personId === "new" ? null : personId;
    let e: string | null;
    if (id) e = await updateFreelancer(id, fields);
    else { const r = await createFreelancer(tenantId, fields); e = r.error; id = r.id; }
    if (!e && id && person.national_id.trim()) e = await setNationalId("model", id, person.national_id);
    if (e) { setMsg({ text: `저장 실패: ${e}`, error: true }); return; }
    setMsg({ text: personId === "new" ? `"${fields.name}" 모델을 추가했어요 (촬영 모델 목록에도 나와요)` : "저장했어요 — 이 사람 지급 전표도 다시 맞췄어요" });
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
        <td className={td}>
          {/* 송금일이 촬영일과 같았으면 같이 따라감 */}
          <input type="date" aria-label="촬영일" value={edit.pay_date} className={inp}
            onChange={e => set({ pay_date: e.target.value, paid_on: edit.paid_on === edit.pay_date ? e.target.value : edit.paid_on })} />
        </td>
        <td className={td} colSpan={3}>
          <select value={edit.model_id} onChange={e => set({ model_id: e.target.value })} className={inp}>
            <option value="">사람 고르기 (모델)</option>
            {active.map(p => <option key={p.id} value={p.id}>{p.name}{p.legal_name && p.legal_name !== p.name ? ` (${p.legal_name})` : ""}{p.national_id_mask ? "" : " · 주민번호 없음"}</option>)}
          </select>
        </td>
        <td className={td}><input autoFocus value={edit.gross ? formatComma(edit.gross) : ""} onChange={e => set({ gross: parseDigits(e.target.value) })} placeholder="총액 (세전)" className={inp + " text-right tabular-nums"} /></td>
        <td className={tdNum + " text-gray-400 text-[12px]"} colSpan={3}>저장하면 3.3% 계산</td>
        <td className={td} title="송금일 — 입출금 칸 날짜. 촬영 날 보내면 그대로, 나중에 보내면 바꾸세요">
          <input type="date" aria-label="송금일" value={edit.paid_on} onChange={e => set({ paid_on: e.target.value })} className={inp} />
        </td>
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
        <div className="ml-2 text-[12px] text-gray-500">촬영일 = 발생 전표 · 송금일 = 입출금 <b>인건비·세금</b> 칸에 자동(미지급금) · 원천세 납부 = 예수금</div>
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
              <th className="px-2 py-2 text-left">촬영일 (발생)</th>
              <th className="px-2 py-2 text-left">성명</th>
              <th className="px-2 py-2 text-left">주민번호</th>
              <th className="px-2 py-2 text-left">업종코드</th>
              <th className="px-2 py-2 text-right">지급액</th>
              <th className="px-2 py-2 text-right">소득세 3%</th>
              <th className="px-2 py-2 text-right">지방세 0.3%</th>
              <th className="px-2 py-2 text-right">실지급액</th>
              <th className="px-2 py-2 text-left">거래처 · 송금일</th>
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
                <td className={td + " font-medium"}>{r.legal_name ?? r.name}{r.legal_name && r.legal_name !== r.name && <span className="ml-1 text-[11px] text-gray-500 font-normal">{r.name}</span>}</td>
                <td className={td + " font-mono text-[12px]"}>{r.national_id_mask ?? <span className="text-red-600 font-sans">없음</span>}</td>
                <td className={td + " tabular-nums"}>{r.income_code}</td>
                <td className={tdNum}>{formatComma(r.gross)}</td>
                <td className={tdNum}>{formatComma(r.income_tax)}</td>
                <td className={tdNum}>{formatComma(r.local_tax)}</td>
                <td className={tdNum + " font-semibold"}>{formatComma(r.net)}</td>
                <td className={td}>
                  <div className="truncate">{r.counterparty ?? <span className="text-red-600">없음</span>}</div>
                  {r.paid_on && (
                    <div className={"text-[11px] tabular-nums " + (r.paid_on !== r.pay_date ? "text-amber-800 font-semibold" : "text-gray-500")}>
                      송금 {r.paid_on.slice(5).replace("-", "/")}
                    </div>
                  )}
                </td>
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

      {/* 모델 (프리랜서) — 추가·수정은 여기서 */}
      <div className={styles.cardSm + " text-[13px]"}>
        <div className="flex items-center gap-2 mb-1">
          <div className="font-semibold">모델</div>
          <button type="button" onClick={() => startPerson(null)} disabled={personId !== null} className={btn + " ml-auto font-medium disabled:opacity-40"}>+ 모델 추가</button>
        </div>
        <div className="text-[12px] text-gray-500 mb-2">여기서 추가하면 촬영 모델 목록에도 나와요. 실명 = 원천세 신고 성명 (비우면 모델명). 주민번호는 암호화해서 저장하고 뒷자리를 가려요. 거래처 = 송금 줄·전표에 붙는 사람. 활성 끄면 촬영·지급 목록에서 숨김.</div>
        <div className="overflow-x-auto">
        <table className="border-collapse w-full min-w-[1300px]">
          <thead><tr className="text-[12px] text-gray-500 border-b border-gray-200 whitespace-nowrap">
            {["모델명", "실명", "주민번호", "거래처", "업종코드", "키", "몸무게", "상의", "하의", "신발", "체형", "전화", "활성", ""].map((h, i) => (
              <th key={i} className="text-left pr-2 py-1 font-normal">{h}</th>
            ))}
          </tr></thead>
          <tbody>
            {[...(personId === "new" ? [null] : []), ...people].map(p => {
              if (person && (p ? personId === p.id : personId === "new")) {
                const set = (q: Partial<PersonRow>) => setPerson({ ...person, ...q });
                const box = (k: keyof PersonRow, w: string, ph = "", digits = false) => (
                  <td className="pr-2 py-1"><input value={person[k] as string} placeholder={ph}
                    onChange={e => set({ [k]: digits ? e.target.value.replace(/\D/g, "") : e.target.value } as Partial<PersonRow>)} className={inp + " " + w} /></td>
                );
                return (
                  <tr key={p?.id ?? "new"} className="bg-yellow-50/70">
                    {box("name", "w-24", "모델명")}
                    {box("legal_name", "w-24", "실명")}
                    {box("national_id", "w-36", p?.national_id_mask ?? "주민번호 13자리")}
                    <td className="pr-2 py-1">
                      <div className="flex gap-1">
                        <select value={person.counterparty_id} onChange={e => set({ counterparty_id: e.target.value })} className={inp + " w-32"}>
                          <option value="">없음</option>
                          {cps.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                        </select>
                        <button type="button" onClick={newCpFromName} className={btn + " whitespace-nowrap"} title="실명(없으면 모델명)으로 거래처를 새로 만들어 연결">+ 새로</button>
                      </div>
                    </td>
                    {box("income_code", "w-20 tabular-nums", "", true)}
                    {box("height", "w-14 text-right", "cm", true)}
                    {box("weight", "w-14 text-right", "kg", true)}
                    {box("top_size", "w-14")}
                    {box("bottom_size", "w-14")}
                    {box("shoe_size", "w-16 text-right", "mm", true)}
                    {box("body_type", "w-20")}
                    {box("phone", "w-32", "010-")}
                    <td className="pr-2 py-1"><input type="checkbox" checked={person.is_active} onChange={e => set({ is_active: e.target.checked })} /></td>
                    <td className="py-1 text-right whitespace-nowrap">
                      <button type="button" onClick={savePerson} className="h-7 px-3 rounded bg-black text-white text-[12px] font-medium">저장</button>
                      <button type="button" onClick={() => { setPersonId(null); setPerson(null); }} className="ml-1 h-7 px-2 rounded text-[12px] text-gray-500 hover:text-black">취소</button>
                    </td>
                  </tr>
                );
              }
              if (!p) return null;
              const c = "pr-2 py-1";
              return (
                <tr key={p.id} className={"border-b border-gray-100" + (p.is_active ? "" : " text-gray-400")}>
                  <td className={c + " font-medium"}>{p.name}</td>
                  <td className={c}>{p.legal_name ?? <span className="text-gray-400">—</span>}</td>
                  <td className={c + " font-mono text-[12px]"}>{p.national_id_mask ?? <span className="text-gray-400 font-sans">없음</span>}</td>
                  <td className={c}>{cpName(p.counterparty_id) ?? <span className="text-gray-400">없음</span>}</td>
                  <td className={c + " tabular-nums"}>{p.income_code}</td>
                  <td className={c + " tabular-nums"}>{p.height ?? ""}</td>
                  <td className={c + " tabular-nums"}>{p.weight ?? ""}</td>
                  <td className={c}>{p.top_size ?? ""}</td>
                  <td className={c}>{p.bottom_size ?? ""}</td>
                  <td className={c + " tabular-nums"}>{p.shoe_size ?? ""}</td>
                  <td className={c}>{p.body_type ?? ""}</td>
                  <td className={c + " tabular-nums"}>{p.phone ?? ""}</td>
                  <td className={c}>{p.is_active ? "" : "숨김"}</td>
                  <td className="py-1 text-right"><button type="button" onClick={() => startPerson(p)} disabled={personId !== null} className={btn + " disabled:opacity-40"}>수정</button></td>
                </tr>
              );
            })}
            {people.length === 0 && personId !== "new" && <tr><td colSpan={14} className="py-3 text-gray-400">모델이 없어요 — [+ 모델 추가]</td></tr>}
          </tbody>
        </table>
        </div>
      </div>
    </div>
  );
}
