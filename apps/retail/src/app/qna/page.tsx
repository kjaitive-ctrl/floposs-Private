"use client";

// 쇼핑몰 Q&A (2026-12-07) — 카페24 문의 게시판(6 문의하기, 9 1:1 상담)을 보고 답변.
// 데이터는 카페24에서 바로 읽고 씀 (우리 DB 저장 X). /api/cafe24/qna

import { useCallback, useEffect, useMemo, useState } from "react";
import { styles } from "@/common/styles";
import { markRead, readSet } from "@/lib/qnaRead";

// 메뉴 빨간 숫자와 같은 기준: 최근 7일 문의 (시간대 없으면 한국시간)
const isRecent = (s: string) =>
  Date.parse(/([zZ]|[+-]\d{2}:?\d{2})$/.test(s) ? s : s + "+09:00") >= Date.now() - 7 * 24 * 60 * 60_000;

interface Reply { articleNo: number; createdAt: string; writer: string | null; content: string }
interface Item {
  boardNo: number; boardName: string; articleNo: number; createdAt: string;
  writer: string; memberId: string | null; title: string; content: string; secret: boolean;
  orderId: string | null; files: { name: string; url: string }[];
  productNo: number | null; product: { name: string; image: string | null } | null; ourProduct: string | null;
  answered: boolean; replies: Reply[];
}
type Filter = "open" | "all";

// 카페24 본문(HTML) → 글자만 (화면에 HTML 그대로 넣지 않음)
function toText(html: string): string {
  if (typeof window === "undefined") return html;
  // DOMParser = 스크립트·이미지 로딩 없이 해석 (고객 글에 섞인 코드가 실행되지 않게)
  const doc = new DOMParser().parseFromString(html.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n"), "text/html");
  return (doc.body.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
}
const fmt = (s: string) => s?.slice(0, 16).replace("T", " ");

export default function QnaPage() {
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<Item | null>(null);
  const [read, setRead] = useState<Set<string>>(new Set());
  useEffect(() => { setRead(readSet()); }, []);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const res = await fetch("/api/cafe24/qna");
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "불러오기 실패");
      setItems(json.items as Item[]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const rows = useMemo(() => {
    const k = q.trim().toLowerCase();
    return (items ?? [])
      .filter(i => filter === "all" || !i.answered)
      .filter(i => !k || [i.title, i.writer, i.product?.name ?? "", toText(i.content)].some(s => s.toLowerCase().includes(k)));
  }, [items, filter, q]);
  const openCount = (items ?? []).filter(i => !i.answered).length;

  return (
    <main className={styles.mainWide}>
      <div className="flex items-center justify-between mb-4">
        <h1 className={styles.headerTitle}>쇼핑몰 Q&A</h1>
        <span className="text-xs text-gray-500">{items ? <>미답변 <b className="text-black">{openCount}</b>건 · 최근 문의 {items.length}건</> : null}</span>
      </div>

      <div className={styles.filterBar}>
        <input className={styles.filterInput + " w-64"} placeholder="제목·내용·작성자·상품 검색" value={q} onChange={e => setQ(e.target.value)} />
        {([["all", "전체"], ["open", `미답변 ${openCount}`]] as [Filter, string][]).map(([k, label]) => (
          <button key={k} type="button" onClick={() => setFilter(k)}
            className={filter === k ? styles.btnSmall + " bg-black text-white hover:bg-black" : styles.btnSmallGhost}>{label}</button>
        ))}
        <button type="button" className={styles.btnSmallGhost} onClick={load} disabled={loading}>{loading ? "불러오는 중…" : "새로고침"}</button>
        <span className={styles.filterCount}>{rows.length}건 표시</span>
      </div>

      {error && <div className={styles.msgError + " mb-3"}>{error}</div>}

      {loading && !items ? (
        <p className="text-sm text-gray-500 py-10 text-center">카페24 문의 불러오는 중…</p>
      ) : items && (
        <div className="border border-gray-200 rounded-lg overflow-x-auto">
          <table className="w-full text-sm table-fixed">
            <colgroup>
              <col className="w-20" /><col className="w-32" /><col className="w-14" /><col className="w-56" />
              <col className="w-28" /><col /><col className="w-20" />
            </colgroup>
            <thead>
              <tr>
                <th className={styles.th}>상태</th>
                <th className={styles.th}>작성일</th>
                <th className={styles.th}>사진</th>
                <th className={styles.thLeft}>상품</th>
                <th className={styles.thLeft}>작성자</th>
                <th className={styles.thLeft}>제목 · 내용</th>
                <th className={styles.th}>게시판</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(i => (
                <tr key={`${i.boardNo}:${i.articleNo}`} className={styles.tr + " cursor-pointer"}
                  onClick={() => { const k = `${i.boardNo}:${i.articleNo}`; markRead(k); setRead(s => new Set(s).add(k)); setOpen(i); }}>
                  <td className={styles.tdCenter + " relative"}>
                    {!read.has(`${i.boardNo}:${i.articleNo}`) && isRecent(i.createdAt) && (
                      <span className="absolute left-1.5 top-1/2 -translate-y-1/2 w-2 h-2 rounded-full bg-red-600" title="아직 안 열어본 새 문의" />
                    )}
                    {i.answered
                      ? <span className="text-gray-400">답변완료</span>
                      : <span className="px-1.5 py-0.5 rounded bg-black text-white text-[11px]">미답변</span>}
                  </td>
                  <td className={styles.tdCenter + " tabular-nums"}>{fmt(i.createdAt)}</td>
                  <td className="px-2 py-1">
                    {i.product?.image ? <img src={i.product.image} alt="" className="w-10 h-12 object-cover bg-gray-100" loading="lazy" /> : <div className="w-10 h-12" />}
                  </td>
                  <td className={styles.tdText + " truncate"} title={i.product?.name ?? ""}>
                    {i.product ? i.product.name : <span className="text-gray-400">상품 없음 (일반 문의)</span>}
                  </td>
                  <td className={styles.tdText + " truncate"}>{i.writer}</td>
                  <td className={styles.tdText}>
                    <div className="truncate font-medium">{i.secret && <span className="text-gray-400 mr-1">🔒</span>}{i.title}</div>
                    <div className="truncate text-gray-500">{toText(i.content)}</div>
                  </td>
                  <td className={styles.tdCenter + " text-gray-500"}>{i.boardName}</td>
                </tr>
              ))}
              {rows.length === 0 && (
                <tr><td colSpan={7} className="py-10 text-center text-xs text-gray-500">{filter === "open" ? "미답변 문의가 없어요" : "문의가 없어요"}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {open && <AnswerModal item={open} onClose={() => setOpen(null)} onDone={() => { setOpen(null); load(); }} />}
    </main>
  );
}

function AnswerModal({ item, onClose, onDone }: { item: Item; onClose: () => void; onDone: () => void }) {
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit() {
    if (!text.trim()) return;
    if (!confirm("이 답변을 쇼핑몰에 올릴까요?")) return;
    setSaving(true); setErr(null);
    try {
      const res = await fetch("/api/cafe24/qna", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ boardNo: item.boardNo, articleNo: item.articleNo, title: item.title, content: text }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) throw new Error(json.error ?? "답변 등록 실패");
      onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally { setSaving(false); }
  }

  return (
    <div className={styles.modalOverlay} onClick={onClose}>
      <div className={styles.modalContent} onClick={e => e.stopPropagation()}>
        <div className={styles.modalHeader}>
          <p className="text-xs text-gray-500">{item.boardName} · {fmt(item.createdAt)} · {item.writer}{item.secret ? " · 🔒 비밀글" : ""}{item.orderId ? ` · 주문 ${item.orderId}` : ""}</p>
          <p className="text-base font-semibold text-black mt-1">{item.title}</p>
          {item.product && (
            <div className="flex items-center gap-2 mt-2">
              {item.product.image && <img src={item.product.image} alt="" className="w-8 h-10 object-cover" />}
              <span className="text-xs text-black">{item.product.name}</span>
              {item.ourProduct && <span className="text-[11px] text-gray-400">· 우리 상품: {item.ourProduct}</span>}
            </div>
          )}
        </div>
        <div className={styles.modalBody}>
          <div className="text-sm text-black whitespace-pre-wrap bg-gray-50 rounded p-3">{toText(item.content)}</div>
          {item.files.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {item.files.map(f => <a key={f.url} href={f.url} target="_blank" rel="noreferrer" className={styles.btnSmallGhost}>첨부: {f.name}</a>)}
            </div>
          )}
          {item.replies.map(r => (
            <div key={r.articleNo} className="border-l-2 border-black pl-3">
              <p className="text-[11px] text-gray-500">답변 · {fmt(r.createdAt)} · {r.writer}</p>
              <p className="text-sm text-black whitespace-pre-wrap">{toText(r.content)}</p>
            </div>
          ))}
          <div>
            <label className={styles.modalLabel}>{item.answered ? "추가 답변" : "답변"}</label>
            <textarea className={styles.modalInput + " h-36"} value={text} onChange={e => setText(e.target.value)} placeholder="고객에게 보일 답변을 적어주세요" />
          </div>
          {err && <div className={styles.msgError}>{err}</div>}
        </div>
        <div className={styles.modalFooter}>
          <button type="button" className={styles.btnPrimary} disabled={saving || !text.trim()} onClick={submit}>{saving ? "올리는 중…" : "답변 올리기"}</button>
          <button type="button" className={styles.btnSecondary + " ml-auto"} onClick={onClose}>닫기</button>
        </div>
      </div>
    </div>
  );
}
