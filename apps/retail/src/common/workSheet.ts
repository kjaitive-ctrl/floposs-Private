// 작업 표(주문서·출고·반품) 전용 모양 — 오래 들여다보고 많이 누르는 화면이라 일반 styles 보다 크게.
// styles.btnSmall / gridInput 은 회계·상품·샘플 등 여러 화면이 같이 쓰니 건드리지 않고 여기서 따로 정함.
//
// 규칙
// - 표 글자 13px, 숫자 14px 굵게 + 자리 맞춤(tabular-nums)  (12-01 15/16px → 반쪽 창에 안 들어가 줄임)
// - 줄 안 버튼·입력칸 높이 32px, 위쪽 바 버튼 36px
// - 입력칸은 전부 테두리 있는 흰 상자
// - 색 하나에 뜻 하나: 초록=완료 · 주황=덜 옴(미입고) · 노랑=보류 · 파랑=대납 · 보라=협찬 · 빨강=삭제·경고
// - 보조 글자는 gray-600 이상 (연회색은 노안에 안 보임)

export const ws = {
  // 표
  table: "w-full table-fixed text-[13px] border-collapse",
  th: "sticky top-0 z-10 bg-gray-50 px-1.5 py-2 text-[13px] font-medium text-gray-700 whitespace-nowrap border-b border-gray-200",
  tr: "border-b border-gray-100 hover:bg-gray-50/70",
  td: "px-1 py-1 align-middle",
  num: "text-right tabular-nums font-medium text-sm text-black",
  sub: "text-xs text-gray-600",
  empty: "text-gray-400",
  // 묶음 머리줄 (거래처 / 입고 대기 / 보류)
  groupRow: "px-2 pt-3 pb-1",
  groupTitle: "text-sm font-semibold text-black",

  // 입력칸
  input: "w-full h-8 px-1.5 text-[13px] text-black bg-white border border-gray-200 hover:border-gray-400 rounded placeholder:text-gray-400 focus:outline-none focus:border-black focus:ring-1 focus:ring-black",
  inputNum: "w-full h-8 px-1.5 text-sm font-medium tabular-nums text-right text-black bg-white border border-gray-200 hover:border-gray-400 rounded placeholder:text-gray-400 focus:outline-none focus:border-black focus:ring-1 focus:ring-black",

  // 버튼 — 줄 안 (32px)
  btn: "inline-flex items-center justify-center h-8 px-2 text-[13px] font-medium rounded border whitespace-nowrap disabled:opacity-30 disabled:cursor-not-allowed",
  // 위쪽 바 (36px)
  btnBar: "inline-flex items-center justify-center h-9 px-3 text-sm font-medium rounded border whitespace-nowrap disabled:opacity-30 disabled:cursor-not-allowed",
  // 정사각 아이콘 버튼 (복사·삭제)
  btnIcon: "inline-flex items-center justify-center w-7 h-7 rounded border border-gray-200 bg-white text-base leading-none text-gray-500",
} as const;

// 버튼 색 — ws.btn / ws.btnBar 뒤에 붙여 씀
export const tone = {
  normal: " border-gray-300 bg-white text-gray-900 hover:border-gray-500 hover:bg-gray-50",
  primary: " border-black bg-black text-white hover:bg-gray-800",
  off: " border-gray-200 bg-white text-gray-600 hover:border-gray-400 hover:text-black",
  done: " border-emerald-600 bg-emerald-50 text-emerald-800 hover:bg-emerald-100",
  short: " border-orange-500 bg-orange-50 text-orange-800 hover:bg-orange-100",
  hold: " border-amber-400 bg-amber-50 text-amber-900 hover:bg-amber-100",
  proxy: " border-blue-500 bg-blue-50 text-blue-800 hover:bg-blue-100",
  sponsor: " border-violet-500 bg-violet-50 text-violet-800 hover:bg-violet-100",
  danger: " border-red-500 bg-white text-red-700 hover:bg-red-50",
} as const;

// 이름표(누를 수 없는 상태 표시)
export const badge = {
  base: "inline-block px-1.5 py-0.5 text-xs font-semibold rounded",
  done: " bg-emerald-50 text-emerald-800",
  short: " bg-orange-50 text-orange-800",
  hold: " bg-amber-100 text-amber-900",
  warn: " bg-red-50 text-red-700",
  info: " bg-gray-100 text-gray-700",
} as const;
