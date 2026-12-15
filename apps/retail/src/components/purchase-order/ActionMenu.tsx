"use client";

// 줄 안 작은 "처리 ▾" 버튼 — 누르면 할 일 목록. 표가 스크롤 상자 안이라 잘리지 않게 body 에 띄움.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface MenuAction { label: string; hint?: string; tone?: string; onClick: () => void }

export default function ActionMenu({ label, title, className, disabled, actions }: {
  label: string; title?: string; className: string; disabled?: boolean; actions: MenuAction[];
}) {
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!pos) return;
    menu.current?.querySelector("button")?.focus({ preventScroll: true });
    const close = () => setPos(null);
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!menu.current?.contains(t) && !btn.current?.contains(t)) close();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { close(); btn.current?.focus(); } };
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [pos]);

  function toggle() {
    if (pos) { setPos(null); return; }
    const r = btn.current!.getBoundingClientRect();
    const height = actions.length * 32 + 10;
    const below = r.bottom + 2 + height <= window.innerHeight;
    setPos({ left: Math.min(r.left, window.innerWidth - 250), top: below ? r.bottom + 2 : Math.max(4, r.top - height - 2) });
  }

  return (
    <>
      <button ref={btn} type="button" disabled={disabled} onClick={toggle} title={title} aria-haspopup="menu" aria-expanded={!!pos} className={className}>
        {label} ▾
      </button>
      {pos && createPortal(
        <div ref={menu} role="menu" style={{ position: "fixed", left: pos.left, top: pos.top }}
          className="z-50 min-w-[150px] p-1 bg-white border border-gray-400 rounded shadow-lg">
          {actions.map(a => (
            <button key={a.label} type="button" role="menuitem" title={a.hint}
              onClick={() => { setPos(null); a.onClick(); }}
              className={"block w-full h-8 px-2 text-left text-[13px] whitespace-nowrap rounded hover:bg-gray-100 focus:outline-none focus:bg-gray-100 " + (a.tone ?? "text-black")}>
              {a.label}
            </button>
          ))}
        </div>, document.body)}
    </>
  );
}
