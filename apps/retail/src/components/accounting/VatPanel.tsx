"use client";

// 부가세자료 탭 — 거래처별 그 달 상품매입 합계 → 거래처 한 곳당 그림 한 장 (12/3 엑셀 양식)
// - 숫자는 DB(vat_purchase_statement, 마이그 258): 상품매입 줄·과세·"확정"된 날만, 통장 전부 합침
// - 확정 안 된 날 금액은 그림에 안 들어감 → 위에 경고
// - 월은 ‹ › 로 지난달도 봄 (입출금 탭과 같은 달)
// - 사업자 정보는 매장(tenants)에서 — 업태/종목·사업장 주소는 여기서 적으면 DB 에 저장
import { useEffect, useState } from "react";
import { styles } from "@/common/styles";
import { formatComma } from "@/lib/format";
import {
  monthRange, loadVatPurchaseStatement, loadBizInfo, saveBizInfo,
  type VatStatementRow, type BizInfo,
} from "@/lib/accounting";
import { drawVatStatement, canvasToBlob, vatFileName } from "@/lib/vatStatementImage";

interface Props { tenantId: string; anchor: Date; onAnchorChange: (d: Date) => void }

function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function VatPanel({ tenantId, anchor, onAnchorChange }: Props) {
  const { fromIso, toIso, label } = monthRange(anchor);
  const year = anchor.getFullYear(), month = anchor.getMonth() + 1;
  const [rows, setRows] = useState<VatStatementRow[]>([]);
  const [info, setInfo] = useState<BizInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [preview, setPreview] = useState<{ url: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // 달이 바뀌면 다시 받음 (state 는 받은 뒤에만 바꿈)
  useEffect(() => {
    let cancelled = false;
    Promise.all([loadVatPurchaseStatement(fromIso, toIso), loadBizInfo(tenantId)]).then(([st, bi]) => {
      if (cancelled) return;
      setRows(st.rows);
      setInfo(bi.info);
      setErr(st.error ?? bi.error);
      setMsg(null);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [fromIso, toIso, tenantId]);

  const shown = rows.filter(r => r.total > 0);                         // 그림 대상
  const unconfirmed = rows.filter(r => r.unconfirmed_total !== 0);    // 확정 안 된 날 금액이 있는 거래처
  const sum = (k: "total" | "supply" | "vat") => shown.reduce((s, r) => s + r[k], 0);
  const missing = info ? [
    !info.business_type && "업태", !info.business_category && "종목",
    !(info.biz_address || info.address) && "사업장 주소", !info.business_number && "사업자번호",
  ].filter(Boolean) as string[] : [];

  function shiftMonth(delta: number) { onAnchorChange(new Date(year, month - 1 + delta, 1)); }

  async function saveField(key: "biz_address" | "business_type" | "business_category", value: string) {
    if (!info) return;
    const v = value.trim() || null;
    if ((info[key] ?? null) === v) return;
    const e = await saveBizInfo(tenantId, { [key]: v });
    if (e) { setMsg({ text: `저장 실패: ${e}`, error: true }); return; }
    setInfo({ ...info, [key]: v });
    setMsg({ text: "사업자 정보 저장됨" });
  }

  function canvasOf(r: VatStatementRow) { return drawVatStatement({ info: info!, row: r, year, month }); }

  async function handleView(r: VatStatementRow) {
    if (!info) return;
    setPreview({ url: canvasOf(r).toDataURL("image/png"), name: r.counterparty });
  }
  async function handleCopy(r: VatStatementRow) {
    if (!info) return;
    try {
      const blob = await canvasToBlob(canvasOf(r));
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      setMsg({ text: `${r.counterparty} 그림 복사됨 — 카톡 창에 붙여넣기(Ctrl+V)` });
    } catch (e) {
      setMsg({ text: `복사 실패 (브라우저가 막음) — [저장]으로 받아 주세요: ${(e as Error).message}`, error: true });
    }
  }
  async function handleSave(r: VatStatementRow) {
    if (!info) return;
    const i = shown.indexOf(r);
    downloadBlob(await canvasToBlob(canvasOf(r)), vatFileName(i, r.counterparty));
  }
  async function handleSaveAll() {
    if (!info || shown.length === 0 || busy) return;
    setBusy(true);
    try {
      const JSZip = (await import("jszip")).default;
      const zip = new JSZip();
      for (let i = 0; i < shown.length; i++) zip.file(vatFileName(i, shown[i].counterparty), await canvasToBlob(canvasOf(shown[i])));
      downloadBlob(await zip.generateAsync({ type: "blob" }), `부가세${month}월_거래처별.zip`);
      setMsg({ text: `${shown.length}곳 그림을 한 파일(ZIP)로 저장했어요` });
    } catch (e) {
      setMsg({ text: `전체 저장 실패: ${(e as Error).message}`, error: true });
    } finally { setBusy(false); }
  }

  const btn = "h-7 px-2 rounded border border-gray-200 hover:border-gray-400 bg-white text-[12px]";

  return (
    <div className="space-y-4">
      {/* 월 */}
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => shiftMonth(-1)} className={btn} aria-label="지난달">‹</button>
        <div className="text-base font-semibold w-28 text-center">{label}</div>
        <button type="button" onClick={() => shiftMonth(1)} className={btn} aria-label="다음달">›</button>
        <div className="ml-3 text-[12px] text-gray-500">상품매입 줄 · 과세 · <b>확정된 날만</b> · 통장 전부 합침 · 공급가 = 합계 ÷ 1.1 (반올림)</div>
      </div>

      {/* 사업자 정보 — 그림 위쪽에 들어감 */}
      {info && (
        <div className={styles.cardSm + " text-[13px]"}>
          <div className="font-semibold mb-2">그림에 들어가는 사업자 정보 {missing.length > 0 && <span className="ml-2 text-red-600 font-normal">빠진 것: {missing.join(", ")}</span>}</div>
          <div className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1.5 items-center max-w-3xl">
            <span className="text-gray-500">사업자/대표자</span><span>{info.company_name} / {info.owner_name}</span>
            <span className="text-gray-500">사업자번호</span><span>{info.business_number || <span className="text-red-600">없음 (매장 설정에서)</span>}</span>
            <span className="text-gray-500">사업장 주소</span>
            <input defaultValue={info.biz_address ?? ""} placeholder={info.address ? `비우면 매장 주소: ${info.address}` : "사업자등록증 주소"}
              onBlur={e => saveField("biz_address", e.target.value)} className={styles.inputSm} />
            <span className="text-gray-500">업태 / 종목</span>
            <div className="flex gap-2">
              <input defaultValue={info.business_type ?? ""} placeholder="업태 (예: 도매 및 소매업)" onBlur={e => saveField("business_type", e.target.value)} className={styles.inputSm} />
              <input defaultValue={info.business_category ?? ""} placeholder="종목 (예: 여자용 겉옷 소매업)" onBlur={e => saveField("business_category", e.target.value)} className={styles.inputSm} />
            </div>
            <span className="text-gray-500">전자메일</span><span>{info.tax_invoice_email || <span className="text-red-600">없음 (매장 설정의 세금계산서 메일)</span>}</span>
          </div>
        </div>
      )}

      {err && <div className={styles.msgError}>불러오기 실패: {err}</div>}
      {unconfirmed.length > 0 && (
        <div className={styles.msgWarn}>
          확정 안 된 날 금액이 있어 그림에서 빠졌어요 — 입출금 탭에서 그날을 [확정]하면 들어갑니다:{" "}
          {unconfirmed.map(r => `${r.counterparty} ${formatComma(r.unconfirmed_total)}원(${r.unconfirmed_days}일)`).join(", ")}
        </div>
      )}
      {msg && <div className={msg.error ? styles.msgError : styles.msgOk}>{msg.text}</div>}

      {/* 거래처 표 */}
      <div className="flex items-center gap-2">
        <div className="text-[13px] text-gray-600">{shown.length}곳</div>
        <button type="button" onClick={handleSaveAll} disabled={busy || shown.length === 0 || !info}
          className={btn + " ml-auto font-medium disabled:opacity-40"}>{busy ? "만드는 중…" : "전체 저장 (ZIP)"}</button>
      </div>
      <table className="w-full max-w-4xl border-collapse text-[13px]">
        <thead>
          <tr className="border-b border-gray-300 bg-gray-50">
            <th className="px-2 py-2 text-left w-10">#</th>
            <th className="px-2 py-2 text-left">거래처명</th>
            <th className="px-2 py-2 text-right w-28">합계액</th>
            <th className="px-2 py-2 text-right w-28">공급가액</th>
            <th className="px-2 py-2 text-right w-24">부가세액</th>
            <th className="px-2 py-2 w-44"></th>
          </tr>
        </thead>
        <tbody>
          {loading ? (
            <tr><td colSpan={6} className="px-2 py-6 text-center text-gray-400">불러오는 중…</td></tr>
          ) : shown.length === 0 ? (
            <tr><td colSpan={6} className="px-2 py-6 text-center text-gray-400">{label} 확정된 상품매입이 없어요</td></tr>
          ) : shown.map((r, i) => (
            <tr key={r.counterparty_id ?? r.counterparty} className="border-b border-gray-100 hover:bg-gray-50">
              <td className="px-2 py-1.5 text-gray-400 tabular-nums">{i + 1}</td>
              <td className="px-2 py-1.5">{r.counterparty}</td>
              <td className="px-2 py-1.5 text-right tabular-nums">{formatComma(r.total)}</td>
              <td className="px-2 py-1.5 text-right tabular-nums">{formatComma(r.supply)}</td>
              <td className="px-2 py-1.5 text-right tabular-nums">{formatComma(r.vat)}</td>
              <td className="px-2 py-1.5 text-right whitespace-nowrap space-x-1">
                <button type="button" onClick={() => handleView(r)} className={btn}>보기</button>
                <button type="button" onClick={() => handleCopy(r)} className={btn}>복사</button>
                <button type="button" onClick={() => handleSave(r)} className={btn}>저장</button>
              </td>
            </tr>
          ))}
        </tbody>
        {shown.length > 0 && (
          <tfoot>
            <tr className="border-t border-gray-300 font-semibold">
              <td></td><td className="px-2 py-2">합계</td>
              <td className="px-2 py-2 text-right tabular-nums">{formatComma(sum("total"))}</td>
              <td className="px-2 py-2 text-right tabular-nums">{formatComma(sum("supply"))}</td>
              <td className="px-2 py-2 text-right tabular-nums">{formatComma(sum("vat"))}</td>
              <td></td>
            </tr>
          </tfoot>
        )}
      </table>

      {/* 그림 미리보기 */}
      {preview && (
        <div className={styles.modalOverlay} onClick={() => setPreview(null)}>
          <div className="bg-white rounded-lg p-4 shadow-xl max-w-[560px]" onClick={e => e.stopPropagation()}>
            <div className="flex items-center mb-2">
              <div className="font-semibold text-[14px]">{preview.name}</div>
              <button type="button" onClick={() => setPreview(null)} className={btn + " ml-auto"}>닫기</button>
            </div>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={preview.url} alt={`${preview.name} 부가세내역`} className="w-[500px] border border-gray-200" />
          </div>
        </div>
      )}
    </div>
  );
}
