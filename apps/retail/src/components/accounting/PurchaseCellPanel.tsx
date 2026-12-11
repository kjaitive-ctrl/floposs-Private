"use client";

// 상품매입 칸(거래처 × 결제일)을 누르면 뜨는 입고 건 목록 — 마이그 278.
// 칸 숫자는 DB 가 입고 건으로 계산해 씀. 여기서 하는 일 = 고른 건 미루기(결제일 바꾸기)·결제 전 건 단가 고치기.
// 금액 = 영수증(거래처 × 입고일) 단위 ×1.1·10원 버림. 나눠 미루면 마지막 결제일이 남은 금액 (DB 규칙).
// 에누리·추가(마이그 284) = 업체가 나중에 알려 준 차액 등. 부가세 포함 금액으로 칸에 바로 반영, 입고 단가는 그대로.
// 미송 선결제(마이그 280)도 결제일 칸에 들어감 — 아래 따로 보여주고 결제일만 옮길 수 있음.
import { useCallback, useEffect, useState } from "react";
import { styles } from "@/common/styles";
import { formatComma, parseDigits } from "@/lib/format";
import { kstMonthDay } from "@/lib/kst";
import {
  loadPurchaseReceipts, purchaseCellAmount, postponePurchase, setReceiptPrice, type PurchaseReceiptRow,
  loadCellPrepayments, setPrepayPayOn, type PrepayRow,
  loadCellAdjustments, addPurchaseAdjustment, cancelPurchaseAdjustment, type PurchaseAdjustRow,
} from "@/lib/accounting";

interface Props {
  cpId: string;
  cpName: string;
  payOn: string;          // "YYYY-MM-DD"
  cellAmount: number;     // 지금 칸 숫자
  closed: boolean;        // 확정된 날 = 결제 끝 → 읽기만
  onClose: () => void;
  onChanged: () => void;  // 칸 다시 받기
}

const keyOf = (r: { item_id: string; received_on: string }) => `${r.item_id}|${r.received_on}`;

function nextDay(iso: string): string {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export default function PurchaseCellPanel({ cpId, cpName, payOn, cellAmount, closed, onClose, onChanged }: Props) {
  const [rows, setRows] = useState<PurchaseReceiptRow[]>([]);
  const [dbAmount, setDbAmount] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [toDate, setToDate] = useState(() => nextDay(payOn));
  const [busy, setBusy] = useState(false);
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [prepays, setPrepays] = useState<PrepayRow[]>([]);
  const [prepayTo, setPrepayTo] = useState<Record<string, string>>({});

  const [adjusts, setAdjusts] = useState<PurchaseAdjustRow[]>([]);
  const [goods, setGoods] = useState<number | null>(null);   // 에누리·추가 전 금액 (DB 계산)
  const [adjSign, setAdjSign] = useState<-1 | 1>(-1);
  const [adjAmount, setAdjAmount] = useState("");
  const [adjMemo, setAdjMemo] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    const [res, amt, pre, adj] = await Promise.all([
      loadPurchaseReceipts(cpId, payOn), purchaseCellAmount(cpId, payOn), loadCellPrepayments(cpId, payOn), loadCellAdjustments(cpId, payOn),
    ]);
    setRows(res.rows);
    setPrepays(pre.rows);
    setAdjusts(adj.rows);
    setGoods(adj.goods);
    setErr(res.error ?? pre.error ?? adj.error);
    setDbAmount(amt);
    setPicked(new Set(res.rows.map(keyOf)));
    setPrices(Object.fromEntries(res.rows.map(r => [keyOf(r), String(r.unit_price)])));
    setLoading(false);
  }, [cpId, payOn]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const pickedRows = rows.filter(r => picked.has(keyOf(r)));
  const minTo = pickedRows.reduce((m, r) => (r.received_on > m ? r.received_on : m), "");

  async function handlePostpone() {
    if (pickedRows.length === 0 || !toDate || toDate === payOn) return;
    setBusy(true);
    const e = await postponePurchase(cpId, payOn, pickedRows, toDate);
    setBusy(false);
    if (e) { setErr(e); return; }
    onChanged();
    await load();
  }

  async function movePrepay(r: PrepayRow) {
    const to = prepayTo[r.id] ?? nextDay(payOn);
    if (!to || to === payOn) return;
    setBusy(true);
    const e = await setPrepayPayOn(r.id, to);
    setBusy(false);
    if (e) { setErr(e); return; }
    onChanged();
    await load();
  }

  async function addAdjust() {
    const amount = Number(adjAmount || "0");
    if (busy) return;
    if (amount <= 0) { setErr("에누리·추가 금액을 적어 주세요"); return; }
    if (!adjMemo.trim()) { setErr("에누리·추가 사유를 적어 주세요 (예: 12/9 단가 차액)"); return; }
    setBusy(true);
    const e = await addPurchaseAdjustment(cpId, payOn, adjSign * amount, adjMemo.trim());
    setBusy(false);
    if (e) { setErr(e); return; }
    setAdjAmount("");
    setAdjMemo("");
    onChanged();
    await load();
  }

  async function removeAdjust(a: PurchaseAdjustRow) {
    if (!confirm(`${a.amount < 0 ? "에누리" : "추가"} ${formatComma(String(Math.abs(a.amount)))}원 (${a.memo})을 취소할까요?`)) return;
    setBusy(true);
    const e = await cancelPurchaseAdjustment(a.id);
    setBusy(false);
    if (e) { setErr(e); return; }
    onChanged();
    await load();
  }

  async function savePrice(r: PurchaseReceiptRow) {
    const k = keyOf(r);
    const price = Number(parseDigits(prices[k] ?? "") || "0");
    if (price === r.unit_price) return;
    setBusy(true);
    const e = await setReceiptPrice(r.item_id, r.received_on, price);
    setBusy(false);
    if (e) { setErr(e); setPrices(p => ({ ...p, [k]: String(r.unit_price) })); return; }
    onChanged();
    await load();
  }

  const allPicked = rows.length > 0 && picked.size === rows.length;
  const rawSum = rows.reduce((s, r) => s + r.quantity * r.unit_price, 0);

  return (
    <div className={styles.modalOverlay} onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={styles.modalContent}>
        <div className={styles.modalHeader}>
          <div className="flex items-baseline gap-3">
            <h2 className="text-base font-bold text-black">{cpName}</h2>
            <span className="text-sm text-black">{kstMonthDay(payOn + "T12:00:00+09:00")} 상품매입</span>
            <span className="ml-auto text-base font-bold text-black">{formatComma(String(cellAmount))}</span>
          </div>
          <p className="mt-1 text-xs text-gray-600">
            {closed ? "확정된 날(결제 끝)이라 읽기만 됩니다. 옮기려면 날짜 위 [확정]을 풀어 주세요."
              : "칸 금액은 입고 건으로 자동 계산돼요. 결제를 다른 날로 하려면 건을 골라 [미루기]."}
          </p>
        </div>

        <div className={styles.modalBody}>
          {err && <div className={styles.msgError}>{err}</div>}
          {!loading && dbAmount !== null && dbAmount !== cellAmount && (
            <div className={styles.msgWarn}>
              입고 건 합계 {formatComma(String(dbAmount))}원과 칸 금액이 달라요 — 278 이전에 손으로 옮긴 기록이거나 확정 뒤 바뀐 입고예요.
            </div>
          )}
          {loading ? <p className="text-xs text-gray-600">불러오는 중…</p>
            : rows.length === 0 ? <p className="text-xs text-gray-600">{prepays.length > 0 ? "이 날 결제할 입고 건은 없어요 (아래 미송 선결제만)." : "이 날 결제할 입고 건이 없어요."}</p>
            : (
              <table className="w-full text-xs text-black table-fixed">
                <colgroup>
                  <col style={{ width: 28 }} /><col /><col style={{ width: 70 }} /><col style={{ width: 52 }} />
                  <col style={{ width: 90 }} /><col style={{ width: 90 }} />
                </colgroup>
                <thead>
                  <tr className="border-b border-gray-200 text-gray-600">
                    <th className="py-1">
                      <input type="checkbox" checked={allPicked} disabled={closed}
                        onChange={() => setPicked(allPicked ? new Set() : new Set(rows.map(keyOf)))} />
                    </th>
                    <th className="text-left py-1">상품 · 옵션</th>
                    <th className="text-center py-1">입고일</th>
                    <th className="text-right py-1">수량</th>
                    <th className="text-right py-1">단가</th>
                    <th className="text-right py-1 pr-1">금액(부가세 전)</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(r => {
                    const k = keyOf(r);
                    return (
                      <tr key={k} className="border-b border-gray-100">
                        <td className="text-center py-1">
                          <input type="checkbox" checked={picked.has(k)} disabled={closed}
                            onChange={() => setPicked(prev => { const n = new Set(prev); if (n.has(k)) n.delete(k); else n.add(k); return n; })} />
                        </td>
                        <td className="py-1 truncate" title={`주문 ${kstMonthDay(r.ordered_on)}`}>
                          {r.product_name ?? "(상품 없음)"}{r.variant_label ? <span className="text-gray-600"> · {r.variant_label}</span> : null}
                        </td>
                        <td className="text-center py-1">{kstMonthDay(r.received_on + "T12:00:00+09:00")}</td>
                        <td className="text-right py-1">{r.quantity}</td>
                        <td className="text-right py-1">
                          {closed ? formatComma(String(r.unit_price)) : (
                            <input value={formatComma(prices[k] ?? "")} inputMode="numeric" disabled={busy}
                              onChange={e => setPrices(p => ({ ...p, [k]: parseDigits(e.target.value) }))}
                              onBlur={() => savePrice(r)}
                              onKeyDown={e => { if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur(); }}
                              className="w-full text-right border border-gray-300 rounded px-1 py-0.5" />
                          )}
                        </td>
                        <td className="text-right py-1 pr-1">{formatComma(String(r.quantity * r.unit_price))}</td>
                      </tr>
                    );
                  })}
                  <tr>
                    <td colSpan={5} className="text-right py-1 text-gray-600">합계 (부가세·끝전은 거래처 영수증 단위로 계산)</td>
                    <td className="text-right py-1 pr-1 font-medium">{formatComma(String(rawSum))}</td>
                  </tr>
                </tbody>
              </table>
            )}
          {!loading && prepays.length > 0 && (
            <div className="mt-3">
              <div className="text-xs font-semibold text-violet-800">미송 선결제 — 물건보다 돈 먼저 (입고되면 그 수량은 다시 안 잡힘)</div>
              <table className="w-full text-xs text-black table-fixed mt-1">
                <colgroup><col /><col style={{ width: 52 }} /><col style={{ width: 80 }} /><col style={{ width: 90 }} /><col style={{ width: 170 }} /></colgroup>
                <tbody>
                  {prepays.map(r => (
                    <tr key={r.id} className="border-b border-gray-100">
                      <td className="py-1 truncate">{r.product_name ?? "(상품 없음)"}{r.variant_label ? <span className="text-gray-600"> · {r.variant_label}</span> : null}</td>
                      <td className="text-right py-1">{r.quantity}</td>
                      <td className="text-right py-1">{formatComma(String(r.unit_price))}</td>
                      <td className="text-right py-1 pr-1">{formatComma(String(r.quantity * r.unit_price))}</td>
                      <td className="py-1 text-right">
                        {!closed && (
                          <span className="inline-flex items-center gap-1">
                            <input type="date" value={prepayTo[r.id] ?? nextDay(payOn)} onChange={e => setPrepayTo(p => ({ ...p, [r.id]: e.target.value }))}
                              className={styles.inputSm} />
                            <button type="button" className={styles.btnSecondary} disabled={busy} onClick={() => movePrepay(r)}>옮기기</button>
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {!loading && (adjusts.length > 0 || !closed) && (
            <div className="mt-3">
              <div className="text-xs font-semibold text-black">에누리 · 추가 <span className="font-normal text-gray-600">— 부가세 포함, 실제 덜/더 보내는 돈. 입고 단가는 안 바뀜</span></div>
              <table className="w-full text-xs text-black table-fixed mt-1">
                <colgroup><col style={{ width: 92 }} /><col /><col style={{ width: 100 }} /><col style={{ width: 64 }} /></colgroup>
                <tbody>
                  {adjusts.map(a => (
                    <tr key={a.id} className="border-b border-gray-100">
                      <td className="py-1">{a.amount < 0 ? "에누리 −" : "추가 +"}</td>
                      <td className="py-1 truncate" title={a.memo}>{a.memo}</td>
                      <td className={"text-right py-1 pr-1 font-medium " + (a.amount < 0 ? "text-red-700" : "text-black")}>{a.amount < 0 ? "−" : "+"}{formatComma(String(Math.abs(a.amount)))}</td>
                      <td className="text-right py-1">
                        {!closed && <button type="button" className="px-1.5 text-gray-600 hover:text-red-700" disabled={busy} onClick={() => removeAdjust(a)}>취소</button>}
                      </td>
                    </tr>
                  ))}
                  {!closed && (
                    <tr>
                      <td className="py-1 pr-1">
                        <select aria-label="에누리 또는 추가" value={adjSign} onChange={e => setAdjSign(e.target.value === "1" ? 1 : -1)}
                          className="w-full border border-gray-300 rounded px-1 py-0.5 bg-white text-black">
                          <option value={-1}>에누리 −</option>
                          <option value={1}>추가 +</option>
                        </select>
                      </td>
                      <td className="py-1 pr-1">
                        <input aria-label="에누리·추가 사유" value={adjMemo} onChange={e => setAdjMemo(e.target.value)} placeholder="사유 (예: 12/9 단가 차액)"
                          className="w-full border border-gray-300 rounded px-1 py-0.5 bg-white text-black" />
                      </td>
                      <td className="py-1 pr-1">
                        <input aria-label="에누리·추가 금액" value={formatComma(adjAmount)} inputMode="numeric" placeholder="금액"
                          onChange={e => setAdjAmount(parseDigits(e.target.value))}
                          className="w-full text-right border border-gray-300 rounded px-1 py-0.5 bg-white text-black" />
                      </td>
                      <td className="py-1 text-right">
                        <button type="button" className={styles.btnSecondary} disabled={busy || !adjAmount} onClick={addAdjust}>넣기</button>
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
              {goods !== null && goods + adjusts.reduce((s, a) => s + a.amount, 0) < 0 && (
                <div className={styles.msgWarn}>에누리가 이 날 입고 금액보다 커서 다 반영되지 않았어요 — 에누리를 [취소]하고 결제할 날에 다시 넣어 주세요.</div>
              )}
              {adjusts.length > 0 && goods !== null && dbAmount !== null && (
                <p className="mt-1 text-right text-xs text-black">입고 {formatComma(String(goods))} → 에누리·추가 뒤 <b>{formatComma(String(dbAmount))}</b></p>
              )}
            </div>
          )}
        </div>

        <div className={styles.modalFooter + " items-center"}>
          {!closed && rows.length > 0 && (
            <>
              <span className="text-xs text-black">고른 {pickedRows.length}건 결제일</span>
              <input type="date" value={toDate} min={minTo || undefined} onChange={e => setToDate(e.target.value)}
                className={styles.inputSm} />
              <button type="button" className={styles.btnPrimary} disabled={busy || pickedRows.length === 0 || !toDate || toDate === payOn}
                onClick={handlePostpone}>
                {busy ? "옮기는 중…" : "미루기"}
              </button>
            </>
          )}
          <button type="button" className={styles.btnSecondary + " ml-auto"} onClick={onClose}>닫기</button>
        </div>
      </div>
    </div>
  );
}
