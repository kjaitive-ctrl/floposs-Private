// 직원 · 4대보험/소득세 설정 · 고지서 · 외주용역비 (마이그 263)
// 금액 계산은 전부 DB (pay_setting_calc · outsourcing_payments 트리거 · 고지서 전표). 화면은 보여 주고 받은 값을 저장만
import { supabase } from "@/lib/supabase";

// ── 직원 ──────────────────────────────
export interface Employee {
  id: string; name: string; national_id_mask: string | null; phone: string | null;
  hire_date: string | null; leave_date: string | null; is_active: boolean; memo: string | null;
}
const EMP_COLS = "id, name, national_id_mask, phone, hire_date, leave_date, is_active, memo";
export async function loadEmployees(): Promise<{ rows: Employee[]; error: string | null }> {
  const { data, error } = await supabase.from("employees").select(EMP_COLS).order("is_active", { ascending: false }).order("name");
  return { rows: (data ?? []) as Employee[], error: error?.message ?? null };
}
export async function saveEmployee(id: string | null, fields: Omit<Employee, "id" | "national_id_mask">): Promise<{ id: string | null; error: string | null }> {
  if (id) {
    const { error } = await supabase.from("employees").update({ ...fields, updated_at: new Date().toISOString() }).eq("id", id);
    return { id, error: error?.message ?? null };
  }
  const { data, error } = await supabase.from("employees").insert(fields).select("id").single();
  return { id: (data as { id: string } | null)?.id ?? null, error: error?.message ?? null };
}

// 주민번호 — DB 안에서 암호화. 화면엔 가린 값만, 신고 복사 때만 꺼냄
export async function setNationalId(kind: "model" | "employee", id: string, value: string): Promise<string | null> {
  const { error } = await supabase.rpc("set_national_id", { p_kind: kind, p_id: id, p_value: value });
  return error?.message ?? null;
}
export async function getNationalId(kind: "model" | "employee", id: string): Promise<{ value: string | null; error: string | null }> {
  const { data, error } = await supabase.rpc("get_national_id", { p_kind: kind, p_id: id });
  return { value: (data as string | null) ?? null, error: error?.message ?? null };
}

// ── 요율 ──────────────────────────────
export interface InsuranceRate {
  id: string; effective_from: string; np_rate: number; np_base_min: number; np_base_max: number;
  hi_rate: number; ltc_ratio: number; ei_emp_rate: number; ei_er_rate: number; ia_rate: number; memo: string | null;
}
const RATE_NUM = ["np_rate", "np_base_min", "np_base_max", "hi_rate", "ltc_ratio", "ei_emp_rate", "ei_er_rate", "ia_rate"] as const;
export async function loadRates(): Promise<InsuranceRate[]> {
  const { data } = await supabase.from("insurance_rates").select("*").order("effective_from", { ascending: false });
  return ((data ?? []) as InsuranceRate[]).map(r => { const o = { ...r }; for (const k of RATE_NUM) o[k] = Number(r[k]); return o; });
}
export async function saveRate(id: string | null, fields: Omit<InsuranceRate, "id">): Promise<string | null> {
  const { error } = id
    ? await supabase.from("insurance_rates").update(fields).eq("id", id)
    : await supabase.from("insurance_rates").insert(fields);
  return error?.message ?? null;
}

// ── 간이세액표 ──────────────────────────────
export interface TaxTable { id: string; effective_from: string; name: string | null; row_count: number; uploaded_at: string }
export async function loadTaxTables(): Promise<TaxTable[]> {
  const { data } = await supabase.from("income_tax_tables").select("id, effective_from, name, row_count, uploaded_at").order("effective_from", { ascending: false });
  return (data ?? []) as TaxTable[];
}
export interface TaxBracket { from: number; to: number; taxes: number[] }
export async function uploadTaxTable(effectiveFrom: string, name: string, rows: TaxBracket[]): Promise<{ count: number; error: string | null }> {
  const { data, error } = await supabase.rpc("income_tax_table_upload", { p_effective_from: effectiveFrom, p_name: name, p_rows: rows });
  return { count: Number(data ?? 0), error: error?.message ?? null };
}
// 국세청 근로소득 간이세액표 엑셀 → 구간 (월급여 천원 단위 "이상·미만" + 공제대상가족 1~11명 세액)
// 숫자 두 개(이상<미만)로 시작하고 그 뒤 세액 11칸이 오는 줄만 읽음. "-" 는 0
export function parseTaxTableSheet(grid: unknown[][]): TaxBracket[] {
  const num = (v: unknown): number | null => {
    if (typeof v === "number") return v;
    if (typeof v !== "string") return null;
    const s = v.replace(/[,\s원]/g, "");
    if (s === "-" || s === "") return s === "-" ? 0 : null;
    return /^\d+(\.\d+)?$/.test(s) ? Number(s) : null;
  };
  const out: TaxBracket[] = [];
  for (const row of grid) {
    const vals = row.map(num);
    const start = vals.findIndex(v => v !== null && v > 0);
    if (start < 0) continue;
    const from = vals[start], to = vals[start + 1];
    // 월급여 구간은 천원 단위 (가장 낮은 구간이 수백 천원) — 머리줄 "1 2 3 … 11" 같은 건 걸러짐
    if (from === null || to === null || from < 100 || !(to > from) || to - from > 1000) continue;
    const taxes = vals.slice(start + 2, start + 13);
    if (taxes.length < 11 || taxes.some(t => t === null)) continue;
    out.push({ from: Math.round(from * 1000), to: Math.round(to * 1000), taxes: taxes.map(t => Math.round(t ?? 0)) });
  }
  return out;
}

// ── 직원별 설정 (적용 시작 달별) ──────────────────────────────
export interface PaySetting {
  id: string; employee_id: string; effective_from: string;
  pay_taxable: number; pay_nontaxable: number; dependents: number;
  np_on: boolean; hi_on: boolean; ei_on: boolean; ia_on: boolean;
  np_emp: number; np_er: number; hi_emp: number; hi_er: number; ltc_emp: number; ltc_er: number;
  ei_emp: number; ei_er: number; ia_er: number; income_tax: number; local_tax: number; memo: string | null;
}
export const AMOUNT_KEYS = ["np_emp", "np_er", "hi_emp", "hi_er", "ltc_emp", "ltc_er", "ei_emp", "ei_er", "ia_er", "income_tax", "local_tax"] as const;
export type AmountKey = (typeof AMOUNT_KEYS)[number];
const SETTING_NUM = ["pay_taxable", "pay_nontaxable", "dependents", ...AMOUNT_KEYS] as const;
const toSetting = (r: PaySetting): PaySetting => { const o = { ...r }; for (const k of SETTING_NUM) o[k] = Number(r[k] ?? 0); return o; };

export async function loadSettingsForMonth(month: string): Promise<{ rows: PaySetting[]; error: string | null }> {
  const { data, error } = await supabase.rpc("pay_settings_for_month", { p_month: month });
  return { rows: ((data ?? []) as PaySetting[]).map(toSetting), error: error?.message ?? null };
}
// 그 달부터 적용 (같은 달 설정이 있으면 고침, 없으면 새로 — 이전 달은 그대로)
export async function saveSetting(employeeId: string, month: string, fields: Omit<PaySetting, "id" | "employee_id" | "effective_from">): Promise<string | null> {
  const { error } = await supabase.from("employee_pay_settings")
    .upsert({ employee_id: employeeId, effective_from: month, ...fields, updated_at: new Date().toISOString() }, { onConflict: "employee_id,effective_from" });
  return error?.message ?? null;
}
export type CalcResult = Record<AmountKey, number | null> & { note: string | null };
export async function calcSetting(month: string, payTaxable: number, dependents: number, on: { np: boolean; hi: boolean; ei: boolean; ia: boolean }): Promise<{ result: CalcResult | null; error: string | null }> {
  const { data, error } = await supabase.rpc("pay_setting_calc", {
    p_month: month, p_pay_taxable: payTaxable, p_dependents: dependents, p_np: on.np, p_hi: on.hi, p_ei: on.ei, p_ia: on.ia,
  });
  const r = ((data ?? []) as Record<string, unknown>[])[0];
  if (error || !r) return { result: null, error: error?.message ?? "계산 결과가 없어요" };
  const out = { note: (r.note as string | null) ?? null } as CalcResult;
  for (const k of AMOUNT_KEYS) out[k] = r[k] === null ? null : Number(r[k]);
  return { result: out, error: null };
}

// ── 4대보험 고지서 ──────────────────────────────
export type InsKind = "np" | "hi" | "ltc" | "ei" | "ia";
export const INS_KINDS: { key: InsKind; label: string; account: string }[] = [
  { key: "np", label: "국민연금", account: "세금과공과" },
  { key: "hi", label: "건강보험", account: "복리후생비" },
  { key: "ltc", label: "장기요양", account: "복리후생비" },
  { key: "ei", label: "고용보험", account: "복리후생비" },
  { key: "ia", label: "산재보험", account: "복리후생비" },
];
export interface BillLine { kind: InsKind; billed: number | null; emp_sum: number; er_calc: number; er_billed: number | null }
export async function loadBillView(month: string): Promise<{ rows: BillLine[]; error: string | null }> {
  const { data, error } = await supabase.rpc("insurance_bill_view", { p_month: month });
  const rows = ((data ?? []) as BillLine[]).map(r => ({
    kind: r.kind, billed: r.billed === null ? null : Number(r.billed), emp_sum: Number(r.emp_sum), er_calc: Number(r.er_calc),
    er_billed: r.er_billed === null ? null : Number(r.er_billed),
  }));
  return { rows, error: error?.message ?? null };
}
export async function saveBill(month: string, amounts: Record<InsKind, number>): Promise<string | null> {
  const { error } = await supabase.from("insurance_bills")
    .upsert({ month, ...amounts, updated_at: new Date().toISOString() }, { onConflict: "tenant_id,month" });
  return error?.message ?? null;
}
export async function deleteBill(month: string): Promise<string | null> {
  const { error } = await supabase.from("insurance_bills").delete().eq("month", month);
  return error?.message ?? null;
}

// ── 외주용역비 (프리랜서 = 모델) ──────────────────────────────
export interface Freelancer {
  id: string; name: string; phone: string | null; is_active: boolean;
  national_id_mask: string | null; counterparty_id: string | null; income_code: string;
  legal_name: string | null;   // 신고용 실명 (마이그 264)
  height: number | null; weight: number | null; top_size: string | null; bottom_size: string | null;
  shoe_size: number | null; body_type: string | null;
}
export type FreelancerFields = Omit<Freelancer, "id" | "national_id_mask">;
export async function loadFreelancers(tenantId: string): Promise<{ rows: Freelancer[]; error: string | null }> {
  const { data, error } = await supabase.from("models")
    .select("id, name, phone, is_active, national_id_mask, counterparty_id, income_code, legal_name, height, weight, top_size, bottom_size, shoe_size, body_type")
    .eq("tenant_id", tenantId).order("is_active", { ascending: false }).order("name");
  return { rows: (data ?? []) as Freelancer[], error: error?.message ?? null };
}
export async function createFreelancer(tenantId: string, fields: FreelancerFields): Promise<{ id: string | null; error: string | null }> {
  const { data, error } = await supabase.from("models").insert({ ...fields, tenant_id: tenantId }).select("id").single();
  return { id: (data as { id: string } | null)?.id ?? null, error: error?.message ?? null };
}
export async function updateFreelancer(id: string, patch: Partial<FreelancerFields>): Promise<string | null> {
  const { error } = await supabase.from("models").update(patch).eq("id", id);
  return error?.message ?? null;
}
export interface OutsourcingRow {
  // pay_date = 촬영일(발생, 전표 날짜) · paid_on = 송금일 (입출금 칸, 기본 촬영일 — 마이그 286)
  id: string; pay_date: string; paid_on: string | null; model_id: string; name: string; national_id_mask: string | null; income_code: string;
  gross: number; income_tax: number; local_tax: number; net: number; memo: string | null; counterparty: string | null;
  legal_name: string | null;   // 신고 성명 (실명, 없으면 모델명 — 마이그 264)
}
export async function loadOutsourcingMonth(month: string): Promise<{ rows: OutsourcingRow[]; error: string | null }> {
  const { data, error } = await supabase.rpc("outsourcing_month", { p_month: month });
  const rows = ((data ?? []) as OutsourcingRow[]).map(r => ({
    ...r, gross: Number(r.gross), income_tax: Number(r.income_tax), local_tax: Number(r.local_tax), net: Number(r.net),
  }));
  return { rows, error: error?.message ?? null };
}
// 저장하면 DB 가 전표(촬영일) + 입출금 인건비·세금 칸(송금일, 실지급액)을 같이 맞춤 (마이그 263·286)
export async function saveOutsourcing(id: string | null, fields: { model_id: string; pay_date: string; paid_on: string; gross: number; memo: string | null }): Promise<string | null> {
  const { error } = id
    ? await supabase.from("outsourcing_payments").update(fields).eq("id", id)
    : await supabase.from("outsourcing_payments").insert(fields);
  return error?.message ?? null;
}
export async function deleteOutsourcing(id: string): Promise<string | null> {
  const { error } = await supabase.from("outsourcing_payments").delete().eq("id", id);
  return error?.message ?? null;
}

// ── 급여 (마이그 266) ──────────────────────────────
export interface EmployeeInfo {
  id: string; emp_no: string | null; name: string; department: string | null; job_rank_id: string | null; job_rank: string | null; job_title: string | null;
  is_executive: boolean; regular_hours: number; hire_date: string | null; leave_date: string | null; is_active: boolean;
  counterparty_id: string | null; national_id_mask: string | null;
}
const INFO_COLS = "id, emp_no, name, department, job_rank_id, rank:job_ranks(name), job_title, is_executive, regular_hours, hire_date, leave_date, is_active, counterparty_id, national_id_mask";
export async function loadEmployeeInfos(): Promise<EmployeeInfo[]> {
  const { data } = await supabase.from("employees").select(INFO_COLS).order("is_active", { ascending: false }).order("emp_no").order("name");
  return ((data ?? []) as (EmployeeInfo & { rank: { name: string } | { name: string }[] | null })[]).map(({ rank, ...e }) => ({
    ...e, regular_hours: Number(e.regular_hours), job_rank: (Array.isArray(rank) ? rank[0]?.name : rank?.name) ?? null,
  }));
}
export async function updateEmployeeInfo(id: string, patch: Partial<Omit<EmployeeInfo, "id" | "national_id_mask" | "job_rank">>): Promise<string | null> {
  const { error } = await supabase.from("employees").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
  return error?.message ?? null;
}

export interface PayItem {
  id: string; kind: "earning" | "deduction"; code: string | null; name: string; taxable: boolean;
  nontax_limit: number | null; recurring: boolean; sort_order: number; is_active: boolean;
}
export async function loadPayItems(): Promise<PayItem[]> {
  const { data } = await supabase.from("pay_items").select("id, kind, code, name, taxable, nontax_limit, recurring, sort_order, is_active")
    .order("kind").order("sort_order");
  return ((data ?? []) as PayItem[]).map(p => ({ ...p, nontax_limit: p.nontax_limit === null ? null : Number(p.nontax_limit) }));
}
export async function savePayItem(id: string | null, fields: Omit<PayItem, "id" | "code" | "is_active">): Promise<string | null> {
  const { error } = id
    ? await supabase.from("pay_items").update(fields).eq("id", id)
    : await supabase.from("pay_items").insert(fields);
  return error?.message ?? null;
}
export async function deactivatePayItem(id: string): Promise<string | null> {
  const { error } = await supabase.from("pay_items").update({ is_active: false }).eq("id", id);
  return error?.message ?? null;
}

export interface PayrollRun { id: string; month: string; pay_date: string; status: "draft" | "confirmed"; confirmed_at: string | null }
export interface PayrollLine {
  id: string; run_id: string; employee_id: string; earnings: Record<string, number>; deductions: Record<string, number>;
  gross: number; nontaxable: number; taxable: number; deduction_total: number; net: number; memo: string | null;
}
const LINE_NUM = ["gross", "nontaxable", "taxable", "deduction_total", "net"] as const;
export async function loadPayroll(month: string): Promise<{ run: PayrollRun | null; lines: PayrollLine[]; error: string | null }> {
  const { data: run, error } = await supabase.from("payroll_runs").select("id, month, pay_date, status, confirmed_at").eq("month", month).maybeSingle();
  if (error || !run) return { run: null, lines: [], error: error?.message ?? null };
  const { data, error: le } = await supabase.from("payroll_lines")
    .select("id, run_id, employee_id, earnings, deductions, gross, nontaxable, taxable, deduction_total, net, memo").eq("run_id", run.id);
  const lines = ((data ?? []) as PayrollLine[]).map(l => {
    const o = { ...l };
    for (const k of LINE_NUM) o[k] = Number(l[k]);
    return o;
  });
  return { run: run as PayrollRun, lines, error: le?.message ?? null };
}
export async function buildPayroll(month: string): Promise<{ count: number; error: string | null }> {
  const { data, error } = await supabase.rpc("payroll_build", { p_month: month });
  return { count: Number(data ?? 0), error: error?.message ?? null };
}
export async function savePayrollLine(id: string, patch: { earnings: Record<string, number>; deductions: Record<string, number>; memo: string | null }): Promise<string | null> {
  const { error } = await supabase.from("payroll_lines").update(patch).eq("id", id);
  return error?.message ?? null;
}
export async function deletePayrollLine(id: string): Promise<string | null> {
  const { error } = await supabase.from("payroll_lines").delete().eq("id", id);
  return error?.message ?? null;
}
export async function setPayrollRun(id: string, patch: Partial<Pick<PayrollRun, "status" | "pay_date">>): Promise<string | null> {
  const extra = patch.status ? { confirmed_at: patch.status === "confirmed" ? new Date().toISOString() : null } : {};
  const { error } = await supabase.from("payroll_runs").update({ ...patch, ...extra }).eq("id", id);
  return error?.message ?? null;
}

// 퇴직급여 — 1년 지나면 그 1년치를 달마다 (DB). 화면 열 때 빠진 것 채움
export async function runRetirement(): Promise<string | null> {
  const { error } = await supabase.rpc("retirement_run");
  return error?.message ?? null;
}
export interface RetirementStatus {
  employee_id: string; name: string; is_executive: boolean; hire_date: string | null; leave_date: string | null;
  eligible_from: string | null; accrued: number; months: number;
}
export async function loadRetirementStatus(): Promise<RetirementStatus[]> {
  const { data } = await supabase.rpc("retirement_status");
  return ((data ?? []) as RetirementStatus[]).map(r => ({ ...r, accrued: Number(r.accrued) }));
}

// 직급 (직급별 기준보수 — 나중에 입력)
export interface JobRank { id: string; name: string; base_pay: number | null; sort_order: number; is_active: boolean; memo: string | null }
export async function loadJobRanks(): Promise<JobRank[]> {
  const { data } = await supabase.from("job_ranks").select("id, name, base_pay, sort_order, is_active, memo").order("sort_order").order("name");
  return ((data ?? []) as JobRank[]).map(r => ({ ...r, base_pay: r.base_pay === null ? null : Number(r.base_pay) }));
}
export async function saveJobRank(id: string | null, fields: Omit<JobRank, "id" | "is_active">): Promise<string | null> {
  const { error } = id ? await supabase.from("job_ranks").update(fields).eq("id", id) : await supabase.from("job_ranks").insert(fields);
  return error?.message ?? null;
}
export async function deactivateJobRank(id: string): Promise<string | null> {
  const { error } = await supabase.from("job_ranks").update({ is_active: false }).eq("id", id);
  return error?.message ?? null;
}
