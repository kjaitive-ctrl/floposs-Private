"use client";

// 쇼핑몰 큐레이션 (2026-12-06) — 카페24 "BASIC" 분류에 상품 넣고 빼기 + 우리 상품과 1:1 연결.
// - 목록 = 카페24 상품 전체 (플로포스에서 안 올린 상품 포함). /api/cafe24/curation
// - BASIC 체크 = 카페24 분류에 바로 반영 (기준은 카페24 분류 자체, 우리 DB에 따로 저장 안 함)
// - 우리 상품 연결 = products.cafe24_product_no (한 카페24 상품 ↔ 우리 상품 하나)

import { useCallback, useEffect, useMemo, useState } from "react";
import { supabase } from "@/lib/supabase";
import { styles } from "@/common/styles";
import { useTenant } from "@/lib/TenantContext";

interface Row {
  productNo: number;
  name: string;
  code: string;
  customCode: string | null;
  price: number;
  image: string | null;
  display: boolean;
  selling: boolean;
  createdAt: string;
  inCategory: boolean;
  linked: { id: string; name: string; status: string | null } | null;
}
interface Data { shopNo: number; category: { no: number; name: string }; products: Row[] }
interface OurProduct { id: string; consumer_name: string | null; wholesale_name: string | null; cafe24_product_no: number | null; status: string | null }

type Filter = "all" | "basic" | "unlinked";

export default function CurationPage() {
  const { tenant } = useTenant();
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [onlySelling, setOnlySelling] = useState(true);
  const [busy, setBusy] = useState<number | null>(null);
  const [linkFor, setLinkFor] = useState<Row | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/cafe24/curation");
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "불러오기 실패");
      setData(json as Data);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const rows = useMemo(() => {
    if (!data) return [];
    const k = q.trim().toLowerCase();
    return data.products
      .filter(r => !onlySelling || r.selling)
      .filter(r => filter === "all" || (filter === "basic" ? r.inCategory : !r.linked))
      .filter(r => !k || r.name.toLowerCase().includes(k) || String(r.productNo) === k || (r.linked?.name ?? "").toLowerCase().includes(k))
      .sort((a, b) => b.productNo - a.productNo);
  }, [data, q, filter, onlySelling]);

  const counts = useMemo(() => {
    const all = data?.products ?? [];
    const p = all.filter(r => r.selling); // 개수는 판매중 기준 (판매중지 = 시즌종료 등)
    return {
      total: p.length, basic: p.filter(r => r.inCategory).length, linked: p.filter(r => r.linked).length,
      basicStopped: all.filter(r => r.inCategory && !r.selling).length, // BASIC에 남아 있는 판매중지 상품
    };
  }, [data]);

  function patch(productNo: number, change: Partial<Row>) {
    setData(d => d && { ...d, products: d.products.map(r => r.productNo === productNo ? { ...r, ...change } : r) });
  }

  async function toggleBasic(r: Row) {
    if (!data) return;
    const on = !r.inCategory;
    setBusy(r.productNo);
    patch(r.productNo, { inCategory: on });
    try {
      const res = await fetch("/api/cafe24/curation", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ productNo: r.productNo, on, shopNo: data.shopNo, categoryNo: data.category.no }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) throw new Error(json.error ?? "반영 실패");
    } catch (e) {
      patch(r.productNo, { inCategory: !on });
      alert(`카페24 반영 실패: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  }

  async function toggleDisplay(r: Row) {
    if (!data) return;
    const on = !r.display;
    if (!on && !confirm(`"${r.name}"\n쇼핑몰에서 숨길까요?`)) return;
    setBusy(r.productNo);
    patch(r.productNo, { display: on });
    try {
      const res = await fetch("/api/cafe24/curation", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "display", productNo: r.productNo, on, shopNo: data.shopNo }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) throw new Error(json.error ?? "반영 실패");
    } catch (e) {
      patch(r.productNo, { display: !on });
      alert(`카페24 진열 반영 실패: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  }

  async function unlink(r: Row) {
    if (!tenant?.id || !r.linked) return;
    if (!confirm(`"${r.linked.name}" 연결을 해제할까요?`)) return;
    const { error: e } = await supabase.from("products").update({ cafe24_product_no: null })
      .eq("tenant_id", tenant.id).eq("id", r.linked.id);
    if (e) { alert(`해제 실패: ${e.message}`); return; }
    patch(r.productNo, { linked: null });
  }

  return (
    <main className={styles.mainWide}>
      <div className="flex items-center justify-between mb-4">
        <h1 className={styles.headerTitle}>쇼핑몰 큐레이션</h1>
        <span className="text-xs text-gray-500">
          {data ? <>판매중 {counts.total}개 · {data.category.name} {counts.basic}개 · 우리 상품 연결 {counts.linked}/{counts.total}
            {counts.basicStopped > 0 && <span className="text-amber-700"> · {data.category.name}에 판매중지 {counts.basicStopped}개 남음</span>}</> : null}
        </span>
      </div>

      <div className={styles.filterBar}>
        <input className={styles.filterInput + " w-64"} placeholder="상품명·카페24번호 검색" value={q} onChange={e => setQ(e.target.value)} />
        {([["all", "전체"], ["basic", "BASIC만"], ["unlinked", "미연결만"]] as [Filter, string][]).map(([k, label]) => (
          <button key={k} type="button" onClick={() => setFilter(k)}
            className={filter === k ? styles.btnSmall + " bg-black text-white hover:bg-black" : styles.btnSmallGhost}>{label}</button>
        ))}
        <label className="flex items-center gap-1 text-xs text-black">
          <input type="checkbox" checked={onlySelling} onChange={e => setOnlySelling(e.target.checked)} /> 판매중만
        </label>
        <button type="button" className={styles.btnSmallGhost} onClick={load} disabled={loading}>{loading ? "불러오는 중…" : "새로고침"}</button>
        <span className={styles.filterCount}>{rows.length}개 표시</span>
      </div>

      {error && <div className={styles.msgError + " mb-3"}>{error}</div>}

      {loading && !data ? (
        <p className="text-sm text-gray-500 py-10 text-center">카페24 상품 불러오는 중… (상품이 많으면 몇 초 걸려요)</p>
      ) : data && (
        <div className="border border-gray-200 rounded-lg overflow-x-auto">
          <table className="w-full text-sm table-fixed">
            <colgroup>
              <col className="w-14" /><col className="w-20" /><col /><col className="w-24" /><col className="w-20" /><col className="w-16" />
              <col className="w-24" /><col className="w-20" /><col className="w-72" />
            </colgroup>
            <thead>
              <tr>
                <th className={styles.th}>사진</th>
                <th className={styles.th}>카페24번호</th>
                <th className={styles.thLeft}>상품명</th>
                <th className={styles.th}>판매가</th>
                <th className={styles.th}>진열</th>
                <th className={styles.th}>판매</th>
                <th className={styles.th}>등록일</th>
                <th className={styles.th}>{data.category.name}</th>
                <th className={styles.thLeft}>우리 상품 연결</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.productNo} className={styles.tr}>
                  <td className="px-2 py-1">
                    {r.image ? <img src={r.image} alt="" className="w-10 h-12 object-cover bg-gray-100" loading="lazy" /> : <div className="w-10 h-12 bg-gray-100" />}
                  </td>
                  <td className={styles.tdCenter + " tabular-nums"}>{r.productNo}</td>
                  <td className={styles.tdText + " truncate"} title={r.name}>{r.name}</td>
                  <td className={styles.tdRight + " tabular-nums"}>{r.price.toLocaleString("ko-KR")}</td>
                  <td className={styles.tdCenter}>
                    <button type="button" disabled={busy === r.productNo} onClick={() => toggleDisplay(r)}
                      title={r.display ? "누르면 쇼핑몰에서 숨김" : "누르면 쇼핑몰에 진열"}
                      className={(r.display ? styles.btnSmall + " bg-black text-white hover:bg-gray-800" : styles.btnSmallGhost) + " w-14"}>
                      {r.display ? "진열" : "숨김"}
                    </button>
                  </td>
                  <td className={styles.tdCenter}>
                    <span className={r.selling ? "text-black" : "text-gray-400"}>{r.selling ? "판매중" : "중지"}</span>
                  </td>
                  <td className={styles.tdCenter + " tabular-nums"}>{r.createdAt?.slice(0, 10)}</td>
                  <td className={styles.tdCenter}>
                    <input type="checkbox" className="w-4 h-4 cursor-pointer" checked={r.inCategory}
                      disabled={busy === r.productNo} onChange={() => toggleBasic(r)} />
                  </td>
                  <td className={styles.tdText}>
                    {r.linked ? (
                      <div className="flex items-center gap-2 min-w-0">
                        {r.linked.status !== "registered" && r.linked.status !== "inactive" && <span className="shrink-0 px-1.5 py-0.5 text-[10px] rounded border border-amber-400 text-amber-700" title="내 상품 목록에는 안 보여요 (샘플 단계)">샘플</span>}
                        <span className="truncate" title={r.linked.name}>{r.linked.name}</span>
                        <button type="button" className={styles.btnSmallGhost + " shrink-0"} onClick={() => unlink(r)}>해제</button>
                      </div>
                    ) : (
                      <button type="button" className={styles.btnSmall} onClick={() => setLinkFor(r)}>연결</button>
                    )}
                  </td>
                </tr>
              ))}
              {rows.length === 0 && (
                <tr><td colSpan={9} className="py-10 text-center text-xs text-gray-500">조건에 맞는 상품이 없어요</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {linkFor && tenant?.id && (
        <LinkModal row={linkFor} tenantId={tenant.id} onClose={() => setLinkFor(null)}
          onLinked={(p, movedFrom) => {
            if (movedFrom != null) patch(movedFrom, { linked: null });
            patch(linkFor.productNo, { linked: p });
            setLinkFor(null);
          }} />
      )}
    </main>
  );
}

// 우리 상품 고르기 — 카페24 상품명으로 먼저 검색해 둠. 이름만 보고 자동 연결하지 않음(사람이 확인)
function LinkModal({ row, tenantId, onClose, onLinked }: {
  row: Row; tenantId: string; onClose: () => void;
  onLinked: (p: { id: string; name: string; status: string | null }, movedFrom: number | null) => void;
}) {
  const [q, setQ] = useState(row.name.replace(/\[[^\]]*\]|\([^)]*\)/g, " ").trim().split(/\s+/).slice(0, 2).join(" "));
  const [list, setList] = useState<OurProduct[]>([]);
  const [searching, setSearching] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const k = q.replace(/[,()%*]/g, " ").trim();
    if (!k) { setList([]); return; }
    let cancelled = false;
    setSearching(true);
    const t = setTimeout(async () => {
      const { data } = await supabase.from("products")
        .select("id, consumer_name, wholesale_name, cafe24_product_no, status")
        .eq("tenant_id", tenantId).eq("is_active", true)
        .or(`consumer_name.ilike.%${k}%,wholesale_name.ilike.%${k}%`)
        .order("registered_at", { ascending: false })
        .limit(30);
      // 내 상품(registered) 먼저 — 같은 이름의 샘플과 헷갈리지 않게
      const rank = (s: string | null) => (s === "registered" ? 0 : s === "inactive" ? 1 : 2);
      if (!cancelled) { setList(((data ?? []) as OurProduct[]).sort((a, b) => rank(a.status) - rank(b.status))); setSearching(false); }
    }, 250);
    return () => { cancelled = true; clearTimeout(t); };
  }, [q, tenantId]);

  async function pick(p: OurProduct) {
    const name = p.consumer_name || p.wholesale_name || "(이름 없음)";
    if (p.cafe24_product_no && p.cafe24_product_no !== row.productNo &&
      !confirm(`"${name}"은 이미 카페24 ${p.cafe24_product_no}번과 연결돼 있어요. ${row.productNo}번으로 옮길까요?`)) return;
    setSaving(true);
    // 1:1 유지: 이 카페24 번호를 갖고 있던 다른 우리 상품이 있으면 먼저 비움
    const { error: e1 } = await supabase.from("products").update({ cafe24_product_no: null })
      .eq("tenant_id", tenantId).eq("cafe24_product_no", row.productNo).neq("id", p.id);
    const { error: e2 } = e1 ? { error: e1 } : await supabase.from("products").update({ cafe24_product_no: row.productNo })
      .eq("tenant_id", tenantId).eq("id", p.id);
    setSaving(false);
    if (e2) { alert(`연결 실패: ${e2.message}`); return; }
    onLinked({ id: p.id, name, status: p.status }, p.cafe24_product_no && p.cafe24_product_no !== row.productNo ? p.cafe24_product_no : null);
  }

  return (
    <div className={styles.modalOverlay} onClick={onClose}>
      <div className={styles.modalContent + " max-w-xl"} onClick={e => e.stopPropagation()}>
        <div className={styles.modalHeader}>
          <p className="text-xs text-gray-500">카페24 {row.productNo}번</p>
          <p className="text-sm font-semibold text-black truncate">{row.name}</p>
        </div>
        <div className={styles.modalBody}>
          <input className={styles.inputMd} autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="우리 상품명 검색" />
          <div className="divide-y divide-gray-100 border border-gray-200 rounded">
            {searching && <p className="px-3 py-3 text-xs text-gray-500">검색 중…</p>}
            {!searching && list.length === 0 && <p className="px-3 py-3 text-xs text-gray-500">검색 결과 없음</p>}
            {!searching && list.map(p => (
              <button key={p.id} type="button" disabled={saving} onClick={() => pick(p)}
                className="w-full flex items-center justify-between gap-3 px-3 py-2 text-left hover:bg-gray-50">
                <span className="flex items-center gap-2 min-w-0">
                  <span className={"shrink-0 px-1.5 py-0.5 text-[10px] rounded border " + (p.status === "registered" ? "border-black text-black" : "border-gray-300 text-gray-400")}>
                    {p.status === "registered" ? "내 상품" : p.status === "inactive" ? "비활성" : "샘플"}
                  </span>
                  <span className="text-xs text-black truncate">{p.consumer_name || p.wholesale_name || "(이름 없음)"}</span>
                  {p.wholesale_name && p.consumer_name && <span className="text-[11px] text-gray-400 truncate">{p.wholesale_name}</span>}
                </span>
                <span className="text-[11px] text-gray-400 shrink-0">
                  {p.cafe24_product_no ? (p.cafe24_product_no === row.productNo ? "현재 연결" : `카페24 ${p.cafe24_product_no}번과 연결됨`) : "미연결"}
                </span>
              </button>
            ))}
          </div>
        </div>
        <div className={styles.modalFooter}>
          <button type="button" className={styles.btnSecondary + " ml-auto"} onClick={onClose}>닫기</button>
        </div>
      </div>
    </div>
  );
}
