// 급여명세서 그림 — 지급대장 엑셀 "급여명세" 시트 양식
// 제목 / 사번·지급일·성명·부서·직급·직책·근로시간·통상시급 / 지급항목·지급액 | 공제항목·공제액 / 계 / 실지급액 / 인사말·회사·대표
// 근로기준법 임금명세서 필수: 성명·사번·지급일·임금총액·구성항목별 금액·공제항목별 금액
import type { BizInfo } from "@/lib/accounting";
import type { EmployeeInfo, PayItem, PayrollLine } from "@/lib/payroll";
import { formatComma } from "@/lib/format";

const W = 560;
const SCALE = 2;
const FONT = '"Malgun Gothic", "맑은 고딕", "Apple SD Gothic Neo", sans-serif';
const ROW = 26;

export interface PayslipInput {
  info: BizInfo; emp: EmployeeInfo; line: PayrollLine; items: PayItem[];
  year: number; month: number; payDate: string;
}

export function drawPayslip({ info, emp, line, items, year, month, payDate }: PayslipInput): HTMLCanvasElement {
  const earn = items.filter(i => i.kind === "earning" && (line.earnings[i.id] ?? 0) !== 0);
  const ded = items.filter(i => i.kind === "deduction" && (line.deductions[i.id] ?? 0) !== 0);
  const rows = Math.max(earn.length, ded.length, 6);
  const H = 70 + ROW * 5 + 16 + ROW * (rows + 1) + ROW * 2 + 20 + 90;
  const canvas = document.createElement("canvas");
  canvas.width = W * SCALE; canvas.height = H * SCALE;
  const ctx = canvas.getContext("2d")!;
  ctx.scale(SCALE, SCALE);
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, H);
  ctx.textBaseline = "middle";
  const company = info.company_name || info.store_name || "";

  // 제목
  ctx.fillStyle = "#000";
  ctx.font = `bold 13px ${FONT}`;
  ctx.textAlign = "left";
  ctx.fillText(`${String(year).slice(2)}년 ${String(month).padStart(2, "0")}월 귀속`, 20, 26);
  ctx.font = `bold 20px ${FONT}`;
  ctx.textAlign = "center";
  ctx.fillText(`${company} 급여명세서`, W / 2 + 40, 28);

  const L = 20, R = W - 20, mid = W / 2;
  const box = (x: number, y: number, w: number, h: number, fill?: string) => {
    if (fill) { ctx.fillStyle = fill; ctx.fillRect(x, y, w, h); }
    ctx.strokeStyle = "#555"; ctx.lineWidth = 0.8; ctx.strokeRect(x, y, w, h);
  };
  const text = (s: string, x: number, y: number, align: CanvasTextAlign = "left", bold = false) => {
    ctx.fillStyle = "#000"; ctx.font = `${bold ? "bold " : ""}12px ${FONT}`; ctx.textAlign = align; ctx.fillText(s, x, y);
  };

  // 인적 정보 (2칸씩)
  const ordinaryWage = items.filter(i => i.kind === "earning" && i.recurring).reduce((t, i) => t + (line.earnings[i.id] ?? 0), 0);
  const hourly = emp.regular_hours > 0 ? Math.floor(ordinaryWage / emp.regular_hours) : 0;
  const infoRows: [string, string, string, string][] = [
    ["사번", emp.emp_no ?? "", "지급일", payDate.slice(5).replace("-", "월 ") + "일"],
    ["성명", emp.name, "부서", emp.department ?? ""],
    ["직급", emp.job_rank ?? "", "직책", emp.job_title ?? ""],
    ["정규근로시간", `${emp.regular_hours.toFixed(1)}`, "귀속", `${year}년 ${month}월`],
    ["통상시급", hourly ? formatComma(hourly) : "-", "", ""],
  ];
  let y = 56;
  const lw = 90, cw = mid - L - lw;
  for (const [a, b, c, d] of infoRows) {
    box(L, y, lw, ROW, "#f2f2f2"); text(a, L + 8, y + ROW / 2);
    box(L + lw, y, cw, ROW); text(b, L + lw + 8, y + ROW / 2);
    box(mid, y, lw, ROW, c ? "#f2f2f2" : undefined); if (c) text(c, mid + 8, y + ROW / 2);
    box(mid + lw, y, R - mid - lw, ROW); text(d, mid + lw + 8, y + ROW / 2);
    y += ROW;
  }

  // 지급 | 공제
  y += 16;
  const c1 = L, c2 = L + 140, c3 = mid, c4 = mid + 140;
  box(c1, y, c2 - c1, ROW, "#dde6f0"); text("지급항목", (c1 + c2) / 2, y + ROW / 2, "center", true);
  box(c2, y, c3 - c2, ROW, "#dde6f0"); text("지급액", (c2 + c3) / 2, y + ROW / 2, "center", true);
  box(c3, y, c4 - c3, ROW, "#dde6f0"); text("공제항목", (c3 + c4) / 2, y + ROW / 2, "center", true);
  box(c4, y, R - c4, ROW, "#dde6f0"); text("공제액", (c4 + R) / 2, y + ROW / 2, "center", true);
  y += ROW;
  for (let i = 0; i < rows; i++) {
    const e = earn[i], d = ded[i];
    box(c1, y, c2 - c1, ROW); box(c2, y, c3 - c2, ROW); box(c3, y, c4 - c3, ROW); box(c4, y, R - c4, ROW);
    if (e) {
      text(e.name + (!e.taxable ? " (비과세)" : ""), c1 + 8, y + ROW / 2);
      text(formatComma(line.earnings[e.id]), c3 - 8, y + ROW / 2, "right");
    }
    if (d) { text(d.name, c3 + 8, y + ROW / 2); text(formatComma(line.deductions[d.id]), R - 8, y + ROW / 2, "right"); }
    y += ROW;
  }
  box(c1, y, c2 - c1, ROW, "#f2f2f2"); text("급여 계", c1 + 8, y + ROW / 2, "left", true);
  box(c2, y, c3 - c2, ROW); text(formatComma(line.gross), c3 - 8, y + ROW / 2, "right", true);
  box(c3, y, c4 - c3, ROW, "#f2f2f2"); text("공제 계", c3 + 8, y + ROW / 2, "left", true);
  box(c4, y, R - c4, ROW); text(formatComma(line.deduction_total), R - 8, y + ROW / 2, "right", true);
  y += ROW;
  box(c1, y, c4 - c1, ROW, "#fff6d6"); text("실지급액", c1 + 8, y + ROW / 2, "left", true);
  box(c4, y, R - c4, ROW, "#fff6d6"); text(formatComma(line.net), R - 8, y + ROW / 2, "right", true);
  y += ROW + 30;

  text("귀하의 노고에 감사드립니다.", W / 2, y, "center");
  y += 30;
  text(company, R - 10, y, "right", true);
  y += 22;
  text(`대표이사   ${(info.owner_name ?? "").split("").join(" ")}`, R - 10, y, "right");
  return canvas;
}

export function payslipFileName(year: number, month: number, name: string): string {
  return `급여명세서_${year}-${String(month).padStart(2, "0")}_${name}.png`;
}
