"use client";

// 글자 입력 + 아래로 후보 목록 (거래처 이름 등). 목록에 없는 이름도 그대로 적을 수 있음.
// 저장은 칸을 벗어날 때(onCommit) 한 번만 — 글자마다 저장하면 거래처 묶음이 바뀌며 포커스가 튐.
// 드롭다운은 표 스크롤에 잘리지 않게 document.body 로 띄움 (ProductPickerCombobox 와 같은 방식).
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { isEnter } from "@/lib/kst";

interface Props {
  id?: string;
  value: string;
  options: string[];
  placeholder?: string;
  className: string;
  onChange?: (text: string) => void;   // 입력 줄처럼 글자마다 받아야 할 때
  onCommit?: (text: string) => void;   // 칸을 벗어나거나 후보를 골랐을 때
  onKeyDownNav?: (e: KeyboardEvent<HTMLInputElement>) => void;
}

export default function SuggestInput({ id, value, options, placeholder, className, onChange, onCommit, onKeyDownNav }: Props) {
  const [text, setText] = useState(value);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [rect, setRect] = useState<{ top: number; left: number; width: number } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // 밖에서 값이 바뀌면(등록 후 비우기 등) 따라감 — 렌더 중 비교 방식(effect 없이)
  const [lastValue, setLastValue] = useState(value);
  if (value !== lastValue) { setLastValue(value); setText(value); }

  const term = text.trim().toLowerCase();
  const hits = options.filter(o => o.toLowerCase().includes(term) && o !== text.trim()).slice(0, 30);

  function openDropdown() {
    const el = inputRef.current;
    if (el) {
      const r = el.getBoundingClientRect();
      setRect({ top: r.bottom + 2, left: r.left, width: Math.max(r.width, 180) });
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

  function change(v: string) {
    setText(v);
    onChange?.(v);
  }

  function pick(v: string) {
    setOpen(false);
    change(v);
    onCommit?.(v);
  }

  function handleKey(e: KeyboardEvent<HTMLInputElement>) {
    if (open && hits.length > 0) {
      if (e.key === "ArrowDown") { e.preventDefault(); setActive(a => Math.min(a + 1, hits.length - 1)); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setActive(a => Math.max(a - 1, 0)); return; }
      if (isEnter(e) && term) { e.preventDefault(); pick(hits[active]); return; }
    }
    if (e.key === "Escape") { setOpen(false); return; }
    onKeyDownNav?.(e);
  }

  return (
    <div className="relative w-full">
      <input
        ref={inputRef}
        id={id}
        value={text}
        placeholder={placeholder}
        onChange={e => { change(e.target.value); setActive(0); openDropdown(); }}
        onFocus={openDropdown}
        onBlur={() => setTimeout(() => {
          setOpen(false);
          if (text !== value) onCommit?.(text);
        }, 150)}
        onKeyDown={handleKey}
        className={className}
      />
      {open && rect && hits.length > 0 && createPortal(
        <div
          style={{ position: "fixed", top: rect.top, left: rect.left, width: rect.width }}
          className="z-50 bg-white border border-gray-300 rounded-lg shadow-lg max-h-64 overflow-auto text-[13px]"
        >
          {hits.map((o, i) => (
            <button key={o} type="button" onMouseDown={e => { e.preventDefault(); pick(o); }}
              className={`w-full text-left px-3 py-1.5 border-b border-gray-100 text-black ${i === active ? "bg-gray-100" : "hover:bg-gray-50"}`}>
              {o}
            </button>
          ))}
        </div>,
        document.body
      )}
    </div>
  );
}
