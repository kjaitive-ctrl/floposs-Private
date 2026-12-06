// 부가세자료 그림 — 12/3 엑셀 "부가세11" 양식 그대로 (거래처 한 곳당 한 장)
// 제목 / 사업자 정보(빨간 굵은 글씨) / 안내문 / 거래처명·합계액·공급가액·부가세액 표
// 브라우저 canvas 로 그려 PNG 로 — 엑셀 없이 저장·복사(카톡 붙여넣기)
import type { BizInfo, VatStatementRow } from "@/lib/accounting";
import { formatComma } from "@/lib/format";

const W = 500;            // 논리 폭 (px) — 실제는 SCALE 배로 선명하게
const SCALE = 2;
const PAD = 8;
const FONT = '"Malgun Gothic", "맑은 고딕", "Apple SD Gothic Neo", sans-serif';
const RED = "#e00000";

function bizNo(v: string | null): string {
  const d = (v ?? "").replace(/\D/g, "");
  return d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}` : (v ?? "");
}

// 글자 단위 줄바꿈 (한글은 띄어쓰기 없이도 끊어야 함) — 가능하면 띄어쓰기에서 끊음
function wrap(ctx: CanvasRenderingContext2D, text: string, maxW: number): string[] {
  const out: string[] = [];
  let line = "";
  let lastSpace = -1;
  for (const ch of text) {
    const next = line + ch;
    if (ctx.measureText(next).width > maxW && line) {
      if (lastSpace > 0 && ch !== " ") {
        out.push(line.slice(0, lastSpace + 1).trimEnd());
        line = line.slice(lastSpace + 1) + ch;
      } else {
        out.push(line.trimEnd());
        line = ch === " " ? "" : ch;
      }
      lastSpace = -1;
    } else {
      line = next;
    }
    if (ch === " ") lastSpace = line.length - 1;
  }
  if (line) out.push(line);
  return out;
}

export interface VatImageInput { info: BizInfo; row: VatStatementRow; year: number; month: number }

export function drawVatStatement({ info, row, year, month }: VatImageInput): HTMLCanvasElement {
  // 1) 높이를 먼저 재고, 2) 그림
  const measure = document.createElement("canvas").getContext("2d")!;
  const LABEL_W = 150;
  const valueW = W - PAD * 2 - LABEL_W;
  const address = info.biz_address || info.address || "";
  measure.font = `bold 15px ${FONT}`;
  const addrLines = wrap(measure, address, valueW);
  const typeLine = [info.business_type, info.business_category].filter(Boolean).join(" / ");
  const typeLines = wrap(measure, typeLine, valueW);
  measure.font = `15px ${FONT}`;
  const note = "당사 회계규정상 매입대 입금 시 부가세 포함하여 입금드립니다. 아래 금액은 1일부터 말일까지의 입금액(합계액)을 공급가와 부가세로 나누어 표기한 금액입니다.";
  const noteLines = wrap(measure, note, W - PAD * 2);

  const LH = 24;
  const infoRows: { label: string; lines: string[]; bold: boolean }[] = [
    { label: "사업자/대표자 :", lines: [[info.company_name, info.owner_name].filter(Boolean).join(" / ")], bold: true },
    { label: "사업자등록번호 :", lines: [bizNo(info.business_number)], bold: true },
    { label: "사업자등록주소 :", lines: addrLines.length ? addrLines : [""], bold: true },
    { label: "업태/종목", lines: typeLines.length ? typeLines : [""], bold: true },
    { label: "전자메일 :", lines: [info.tax_invoice_email ?? ""], bold: false },
  ];
  const TITLE_H = 34;
  const infoH = infoRows.reduce((s, r) => s + Math.max(1, r.lines.length) * LH + 4, 0);
  const noteH = noteLines.length * 23 + 8;
  const TABLE_ROW = 26;
  const H = PAD + TITLE_H + infoH + noteH + TABLE_ROW * 2 + PAD;

  const canvas = document.createElement("canvas");
  canvas.width = W * SCALE;
  canvas.height = H * SCALE;
  const ctx = canvas.getContext("2d")!;
  ctx.scale(SCALE, SCALE);
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, W, H);
  ctx.textBaseline = "middle";

  // 제목
  let y = PAD + TITLE_H / 2;
  ctx.fillStyle = "#000";
  ctx.font = `bold 20px ${FONT}`;
  const title = `${info.store_name ?? ""} ${String(year).slice(2)}년 ${month}월 부가세내역입니다`.trim();
  ctx.fillText(title, PAD, y);
  const tw = ctx.measureText(title).width;
  ctx.font = `bold 14px ${FONT}`;
  ctx.fillText(" (청구입금거래)", PAD + tw, y + 2);
  y = PAD + TITLE_H;

  // 사업자 정보 — 라벨 검정, 값 빨강
  for (const r of infoRows) {
    const lines = r.lines.length ? r.lines : [""];
    const blockH = lines.length * LH + 4;
    ctx.fillStyle = "#000";
    ctx.font = `15px ${FONT}`;
    ctx.fillText(r.label, PAD, y + blockH / 2);
    ctx.fillStyle = RED;
    ctx.font = `${r.bold ? "bold " : ""}15px ${FONT}`;
    lines.forEach((ln, i) => ctx.fillText(ln, PAD + LABEL_W, y + 2 + LH * i + LH / 2));
    y += blockH;
  }

  // 안내문
  ctx.fillStyle = "#000";
  ctx.font = `15px ${FONT}`;
  y += 4;
  noteLines.forEach((ln, i) => ctx.fillText(ln, PAD, y + 23 * i + 11));
  y += noteH - 4;

  // 표
  const cols = [
    { label: "거래처명", w: 140, align: "left" as const, value: row.counterparty, yellow: false },
    { label: "합계액", w: 110, align: "right" as const, value: formatComma(row.total), yellow: false },
    { label: "공급가액", w: 117, align: "right" as const, value: formatComma(row.supply), yellow: true },
    { label: "부가세액", w: W - PAD * 2 - 140 - 110 - 117, align: "right" as const, value: formatComma(row.vat), yellow: true },
  ];
  let x = PAD;
  ctx.font = `15px ${FONT}`;
  for (const c of cols) {
    if (c.yellow) { ctx.fillStyle = "#ffff00"; ctx.fillRect(x, y, c.w, TABLE_ROW); }
    ctx.fillStyle = "#000";
    ctx.textAlign = "center";
    ctx.fillText(c.label, x + c.w / 2, y + TABLE_ROW / 2);
    ctx.textAlign = c.align;
    ctx.fillText(c.value, c.align === "left" ? x + 4 : x + c.w - 6, y + TABLE_ROW * 1.5);
    x += c.w;
  }
  ctx.textAlign = "left";
  // 칸 선
  ctx.strokeStyle = "#000";
  ctx.lineWidth = 1;
  ctx.strokeRect(PAD + 0.5, y + 0.5, W - PAD * 2 - 1, TABLE_ROW);   // 머리줄 테두리
  ctx.beginPath();
  x = PAD;
  for (const c of cols.slice(0, -1)) { x += c.w; ctx.moveTo(x + 0.5, y); ctx.lineTo(x + 0.5, y + TABLE_ROW); }
  ctx.stroke();

  return canvas;
}

export function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob(b => (b ? resolve(b) : reject(new Error("그림을 만들지 못했어요"))), "image/png"));
}

// 파일 이름: 01_디벨롭.png — 파일 이름에 못 쓰는 글자는 _
export function vatFileName(index: number, name: string): string {
  return `${String(index + 1).padStart(2, "0")}_${name.replace(/[\\/:*?"<>|]/g, "_")}.png`;
}
