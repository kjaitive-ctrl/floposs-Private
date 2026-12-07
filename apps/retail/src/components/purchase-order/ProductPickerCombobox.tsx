"use client";

// 상품명 입력 — 타이핑 후 매칭(계정과목/거래처 콤보박스와 같은 결). 등록된
// 상품과 매칭되면 그 상품 pick(도매상품명/단가/거래처/옵션 자동채움), 안
// 맞으면 그냥 자유텍스트로 남음(새 상품을 여기서 만들진 않음).
// 드롭다운은 document.body 로 포탈 — [[feedback_soft_delete_persistent_rows]]
// 와 별개로, 표가 overflow-x-auto 안에 있을 때 잘리는 문제 방지(AccountCombobox 참고).
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { styles } from "@/common/styles";
import { type OrderProduct } from "@/lib/purchaseOrder";
import { isEnter } from "@/lib/kst";

interface Props {
  id?: string;
  products: OrderProduct[];
  value: string;
  onTextChange: (text: string) => void;
  onPick: (product: OrderProduct) => void;
  onBlurCommit?: () => void;  // 매칭 안 되는 자유텍스트도 blur 시 저장하고 싶을 때
  onKeyDownNav?: (e: KeyboardEvent<HTMLInputElement>) => void;
  // 큰 글씨 작업 표(주문서)에서 입력칸 모양을 바꿀 때. 주면 목록 글자도 크게.
  inputClassName?: string;
  // 어느 이름으로 찾고 보여줄지 — 상품명(기본) / 도매상품명. 고르면 둘 다 같은 상품 정보를 채움.
  field?: "consumer" | "wholesale";
}

export default function ProductPickerCombobox({ id, products, value, onTextChange, onPick, onBlurCommit, onKeyDownNav, inputClassName, field = "consumer" }: Props) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [rect, setRect] = useState<{ top: number; left: number; width: number } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // 전체 품절 상품은 글자를 적어 찾을 때만 맨 뒤에 "(품절)"로 보임 — 고르면 주문서가 품절 해제(재입고)를 물음 (마이그 274).
  const term = value.trim().toLowerCase();
  const match = (p: OrderProduct) =>
    (p.consumer_name ?? "").toLowerCase().includes(term) || (p.wholesale_name ?? "").toLowerCase().includes(term);
  const orderable = products.filter(p => !p.sold_out);
  const hits = term
    ? [...orderable.filter(match), ...products.filter(p => p.sold_out && match(p))]
    : orderable;

  function openDropdown() {
    const el = inputRef.current;
    if (el) {
      const r = el.getBoundingClientRect();
      setRect({ top: r.bottom + 2, left: r.left, width: Math.max(r.width, 224) });
    }
    setOpen(true);
  }

  useEffect(() => {
    if (!open) return;
    function close() { setOpen(false); }
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  function commit(hit?: OrderProduct) {
    setOpen(false);
    if (hit) onPick(hit);
  }

  function handleKey(e: KeyboardEvent<HTMLInputElement>) {
    if (open && hits.length > 0) {
      if (e.key === "ArrowDown") { e.preventDefault(); setActive(a => Math.min(a + 1, hits.length - 1)); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setActive(a => Math.max(a - 1, 0)); return; }
    }
    if (isEnter(e)) {
      if (open && hits.length > 0) { e.preventDefault(); commit(hits[active]); return; }
    }
    if (e.key === "Escape") { setOpen(false); return; }
    onKeyDownNav?.(e);
  }

  return (
    <div className="relative w-full">
      <input
        ref={inputRef}
        id={id}
        value={value}
        placeholder={field === "wholesale" ? "도매상품명" : "상품명"}
        onChange={e => { onTextChange(e.target.value); setActive(0); openDropdown(); }}
        onFocus={openDropdown}
        onBlur={() => setTimeout(() => { setOpen(false); onBlurCommit?.(); }, 150)}
        onKeyDown={handleKey}
        className={inputClassName ?? styles.gridInput}
      />
      {open && rect && hits.length > 0 && createPortal(
        <div
          style={{ position: "fixed", top: rect.top, left: rect.left, width: rect.width }}
          className={"z-50 bg-white border border-gray-300 rounded-lg shadow-lg max-h-72 overflow-auto " + (inputClassName ? "text-[13px]" : "text-xs")}
        >
          {hits.map((p, i) => (
            <button key={p.id} type="button" onMouseDown={e => { e.preventDefault(); commit(p); }}
              className={`w-full text-left px-3 ${inputClassName ? "py-2" : "py-1.5"} border-b border-gray-100 ${i === active ? "bg-gray-100" : "hover:bg-gray-50"}`}>
              <span className="font-medium text-black">
                {field === "wholesale" ? (p.wholesale_name || p.consumer_name) : (p.consumer_name || p.wholesale_name)}
              </span>
              {field === "wholesale" && p.consumer_name && p.wholesale_name && (
                <span className="text-gray-500 ml-1">· {p.consumer_name}</span>
              )}
              {p.wholesale_supplier && <span className="text-gray-500 ml-1">({p.wholesale_supplier})</span>}
              {p.sold_out && <span className="ml-1 text-red-600 font-medium">(품절)</span>}
            </button>
          ))}
        </div>,
        document.body
      )}
    </div>
  );
}
