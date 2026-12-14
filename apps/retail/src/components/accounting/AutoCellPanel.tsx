"use client";

// 자동 칸(외주용역비 지급 등)을 누르면 뜨는 창 — 마이그 286 입출금 통로.
// 칸 숫자 = 그 거래처 · 그 송금일 통로 합계 (DB 가 씀). 여기서 하는 일:
//   - 어느 기록이 이 칸에 들어왔는지 보기 (외주 = 촬영일·총액·3.3%·실지급)
//   - 송금일 옮기기 (나중에 보냄) — 발생(촬영일) 전표는 그대로, 입출금 칸만 옮겨감
//   - 칸과 통로 합계가 다르면 [다시 맞추기] (확정된 날이라 못 썼던 칸 — 확정 풀고)
//   - 고치기·지우기는 원래 탭(외주용역비)에서
import { useCallback, useEffect, useState } from "react";
import { styles } from "@/common/styles";
import { formatComma } from "@/lib/format";
import { kstMonthDay } from "@/lib/kst";
import { type AutoKind, type PostingRow, loadCellPostings, movePosting, resyncPostingCell } from "@/lib/accounting";

const KIND_LABEL: Record<AutoKind, { title: string; tab: string }> = {
  outsourcing: { title: "외주용역비 지급", tab: "외주용역비" },
};

function nextDay(iso: string): string {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
const md = (iso: string) => kstMonthDay(iso + "T12:00:00+09:00");

export default function AutoCellPanel({ kind, cpId, cpName, payOn, cellAmount, closed, onClose, onChanged, onOpenSource }: {
  kind: AutoKind;
  cpId: string;
  cpName: string;
  payOn: string;
  cellAmount: number;
  closed: boolean;
  onClose: () => void;
  onChanged: () => void;
  onOpenSource?: () => void;   // 원래 탭으로
}) {
  const [rows, setRows] = useState<PostingRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [moveTo, setMoveTo] = useState<Record<string, string>>({});
  const label = KIND_LABEL[kind];

  const load = useCallback(async () => {
    setLoading(true);
    const r = await loadCellPostings(kind, cpId, payOn);
    setRows(r.rows);
    setErr(r.error);
    setLoading(false);
  }, [kind, cpId, payOn]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const total = rows.reduce((s, r) => s + r.amount, 0);

  async function move(r: PostingRow) {
    const to = moveTo[r.id] ?? nextDay(payOn);
    if (!to || to === payOn || busy) return;
    setBusy(true);
    const e = await movePosting(kind, r.source_id, to);
    setBusy(false);
    if (e) { setErr(e); return; }
    onChanged();
    await load();
  }

  async function resync() {
    if (busy) return;
    setBusy(true);
    const e = await resyncPostingCell(kind, cpId, payOn);
    setBusy(false);
    if (e) { setErr(e); return; }
    onChanged();
    await load();
  }

  return (
    <div className={styles.modalOverlay} onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={styles.modalContent}>
        <div className={styles.modalHeader}>
          <div className="flex items-baseline gap-3">
            <h2 className="text-base font-bold text-black">{cpName}</h2>
            <span className="text-sm text-black">{md(payOn)} {label.title}</span>
            <span className="ml-auto text-base font-bold text-black">{formatComma(String(cellAmount))}</span>
          </div>
          <p className="mt-1 text-xs text-gray-600">
            {closed ? "확정된 날(송금 끝)이라 읽기만 됩니다. 옮기려면 날짜 위 [확정]을 풀어 주세요."
              : `${label.tab} 탭에 적은 지급이 송금일 칸으로 자동으로 들어와요. 금액·사람은 ${label.tab} 탭에서 고치고, 여기선 송금일만 옮겨요.`}
          </p>
        </div>

        <div className={styles.modalBody}>
          {err && <div className={styles.msgError}>{err}</div>}
          {!loading && total !== cellAmount && (
            <div className={styles.msgWarn + " flex items-center gap-2"}>
              <span className="flex-1">
                기록 합계 {formatComma(String(total))}원과 칸 금액 {formatComma(String(cellAmount))}원이 달라요
                {closed ? " — 확정된 날이라 칸을 못 바꿨어요. 날짜 위 [확정]을 풀고 [다시 맞추기]를 눌러 주세요." : "."}
              </span>
              {!closed && <button type="button" className={styles.btnSecondary} disabled={busy} onClick={resync}>다시 맞추기</button>}
            </div>
          )}
          {loading ? <p className="text-xs text-gray-600">불러오는 중…</p>
            : rows.length === 0 ? <p className="text-xs text-gray-600">이 날 보낼 기록이 없어요.</p>
            : (
              <table className="w-full text-xs text-black table-fixed">
                <colgroup>
                  <col style={{ width: 64 }} /><col /><col style={{ width: 84 }} /><col style={{ width: 72 }} /><col style={{ width: 84 }} />
                  <col style={{ width: 180 }} />
                </colgroup>
                <thead>
                  <tr className="border-b border-gray-200 text-gray-600">
                    <th className="text-left py-1">촬영일</th>
                    <th className="text-left py-1">내용</th>
                    <th className="text-right py-1">총액</th>
                    <th className="text-right py-1">3.3%</th>
                    <th className="text-right py-1">실지급</th>
                    <th className="text-right py-1 pr-1">송금일 옮기기</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(r => (
                    <tr key={r.id} className="border-b border-gray-100">
                      <td className="py-1 tabular-nums">{r.source_date ? md(r.source_date) : "-"}</td>
                      <td className="py-1 truncate" title={r.memo ?? undefined}>{r.memo ?? r.person ?? ""}</td>
                      <td className="text-right py-1 tabular-nums">{r.gross != null ? formatComma(String(r.gross)) : ""}</td>
                      <td className="text-right py-1 tabular-nums">{r.tax != null ? formatComma(String(r.tax)) : ""}</td>
                      <td className="text-right py-1 tabular-nums font-medium">{formatComma(String(r.amount))}</td>
                      <td className="py-1 text-right">
                        {!closed && (
                          <span className="inline-flex items-center gap-1">
                            <input type="date" aria-label="새 송금일" value={moveTo[r.id] ?? nextDay(payOn)}
                              onChange={e => setMoveTo(p => ({ ...p, [r.id]: e.target.value }))} className={styles.inputSm} />
                            <button type="button" className={styles.btnSecondary} disabled={busy} onClick={() => move(r)}>옮기기</button>
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                  <tr>
                    <td colSpan={4} className="text-right py-1 text-gray-600">합계</td>
                    <td className="text-right py-1 font-medium tabular-nums">{formatComma(String(total))}</td>
                    <td />
                  </tr>
                </tbody>
              </table>
            )}
        </div>

        <div className={styles.modalFooter + " items-center"}>
          {onOpenSource && (
            <button type="button" className={styles.btnSecondary} onClick={onOpenSource}>{label.tab} 탭에서 고치기 →</button>
          )}
          <button type="button" className={styles.btnSecondary + " ml-auto"} onClick={onClose}>닫기</button>
        </div>
      </div>
    </div>
  );
}
