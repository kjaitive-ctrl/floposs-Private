"use client";

// 입출금 매트릭스 — 거래처=세로 행, 날짜=가로 열, 입금/출금 위아래 섹션.
// 셀 하나 = 통장에 찍힌 실제 숫자 그대로(부가세/원천징수 분해 없음).
// DB 트리거가 뒤에서 단순 2줄 전표(현금↔해당계정)를 자동 생성 — 실제
// 분개(후처리)는 전표 화면(다음 라운드)에서. 행은 "+5줄 추가"로 빈 채
// 만들고 그 자리에서 적요/거래처/계정을 채움(Enter 트리거 없음 — 한글
// IME 이슈 회피) + 월 무관 영속(이월). 마이그 225.
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { styles } from "@/common/styles";
import { supabase } from "@/lib/supabase";
import { bankCode, downloadTransferFile, type TransferRow } from "@/lib/kbTransfer";
import { formatComma, parseDigits, parseSignedDigits } from "@/lib/format";
import { useRowAutosave } from "@/lib/useRowAutosave";
import { useCellNavigation } from "@/lib/useCellNavigation";
import AccountCombobox from "@/components/accounting/AccountCombobox";
import CounterpartyCombobox from "@/components/accounting/CounterpartyCombobox";
import {
  type Account, type Counterparty, type CashLineItem, type VatType, VAT_TYPES,
  loadAccounts, loadCounterparties, loadCashLineItems, loadCashEntries, setCashEntry,
  addBlankLineItems, updateCashLineItem, deactivateCashLineItem, updateCounterparty, deactivateCounterparty,
  setCashBalanceAnchor, monthRange, loadCashSummary, type DaySum, loadTransferRows,
  loadPurchaseSyncFrom, setPurchaseSyncFrom,
  loadCounterpartyPlaces, type CounterpartyPlace, loadCashForecasts, setCashForecast,
  type ForecastLine, loadForecastLines, addForecastLine, updateForecastLine,
  type CashGroup, type CashGroupKey, loadCashGroups, moveCashLines,
  type BankAccount, loadBankAccounts, createBankAccount, loadDayCloses, setDayClosed,
  postponePurchaseDay,
} from "@/lib/accounting";
import { todayKst } from "@/lib/kst";
import PurchaseCellPanel from "@/components/accounting/PurchaseCellPanel";
import AutoCellPanel from "@/components/accounting/AutoCellPanel";
import CounterpartyManagerPanel from "@/components/accounting/CounterpartyManagerPanel";

// 관리(삭제 등 행 액션)를 맨 왼쪽에 — 날짜열까지 스크롤 안 해도 바로 지울 수 있게.
// 적요(거래 성격)는 그다음 — 거래처보다 "무엇 때문인지"를 먼저 입력.
// 부가세는 계정 바로 다음 — 이 행에서 나가는 전표가 3줄(공급가/세액)로
// 쪼개질지를 정하는 태그라 계정과 붙어있는 게 자연스러움.
const FROZEN = [
  { key: "action", label: "관리", width: 56 },
  { key: "memo", label: "적요", width: 130 },
  { key: "name", label: "거래처", width: 120 },
  { key: "holder", label: "예금주", width: 80 },
  { key: "bank", label: "은행", width: 80 },
  { key: "account", label: "계좌번호", width: 110 },
  { key: "acct", label: "계정", width: 110 },
  { key: "vat", label: "부가세", width: 64 },
  { key: "mgmt", label: "관리항목", width: 90 },
  { key: "total", label: "소계", width: 90 },
] as const;
const DAY_W = 68;
type ColKey = (typeof FROZEN)[number]["key"];
// 예금주·은행·계좌번호는 평소 접어 둠 — 거래처 칸 머리의 [+] 로 펼침 (거래처 관리에도 있음)
const BANK_COLS: ColKey[] = ["holder", "bank", "account"];

interface Props {
  tenantId: string;
  anchor: Date;
  onAnchorChange: (updater: (a: Date) => Date) => void;
  onOpenOutsourcing?: () => void;   // 외주 자동 칸 창 → 외주용역비 탭으로
}

// 자동 줄 (마이그 285·286) = 다른 화면에서 들어오는 줄. 거래처가 붙으면 입출금에서 지우기·계정·거래처·부가세 못 바꿈.
//   purchase = 주문·입고(입고 건·미송·에누리) → 상품매입 묶음 / outsourcing = 외주용역비 탭 지급 → 인건비·세금 묶음
const isAutoLine = (item: CashLineItem) => !!item.kind && !!item.counterparty_id;

export default function CashMatrix({ tenantId, anchor, onAnchorChange, onOpenOutsourcing }: Props) {
  const { fromIso, toIso, label, days } = monthRange(anchor);
  // 왼쪽 고정 칸 — 지금 보이는 칸 기준으로 위치 계산
  const [showBankCols, setShowBankCols] = useState(() => typeof window !== "undefined" && localStorage.getItem("cm-show-bank") === "1");
  const COLS = showBankCols ? FROZEN : FROZEN.filter(c => !BANK_COLS.includes(c.key));
  const TOTAL_IDX = COLS.length - 1;
  // 그 달 d일의 요일 (0=일 … 6=토). 날짜 문자열로 계산해 시간대 영향 없음
  const weekdayOf = (d: number) => new Date(Date.UTC(Number(fromIso.slice(0, 4)), Number(fromIso.slice(5, 7)) - 1, d)).getUTCDay();
  const todayDay = todayKst().slice(0, 7) === fromIso.slice(0, 7) ? Number(todayKst().slice(-2)) : null;
  const frozenLeft = (i: number) => COLS.slice(0, i).reduce((s, c) => s + c.width, 0);
  const FROZEN_W = frozenLeft(COLS.length);
  function frozenStyle(key: ColKey | number): CSSProperties {
    const i = typeof key === "number" ? key : COLS.findIndex(c => c.key === key);
    return { position: "sticky", left: frozenLeft(i), width: COLS[i].width, minWidth: COLS[i].width, zIndex: 2 };
  }
  function toggleBankCols() {
    setShowBankCols(v => { localStorage.setItem("cm-show-bank", v ? "0" : "1"); return !v; });
  }
  // 표 상자 — 화면 높이에 맞춰 그 안에서 스크롤 (가로 스크롤바가 늘 화면 아래에 보이게)
  const scrollBoxRef = useRef<HTMLDivElement>(null);
  // 상자 바닥 = 화면 아래 끝 (위쪽 메뉴 높이가 바뀌어도 맞게 재서 정함) + 위쪽 가로 스크롤바(아래와 같이 움직임)
  const topBarRef = useRef<HTMLDivElement>(null);
  const [boxMaxH, setBoxMaxH] = useState<number | null>(null);
  const [tableW, setTableW] = useState(0);
  const syncingScroll = useRef(false);
  function syncScroll(from: "top" | "box") {
    if (syncingScroll.current) { syncingScroll.current = false; return; }
    const top = topBarRef.current, box = scrollBoxRef.current;
    if (!top || !box) return;
    syncingScroll.current = true;
    if (from === "top") box.scrollLeft = top.scrollLeft; else top.scrollLeft = box.scrollLeft;
  }
  // 엑셀처럼: 칸에 들어가면 전체 선택, 방향키 = 칸 이동. F2 = 칸 안에서 글자 사이 이동(편집)
  const editingCellRef = useRef<string | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [counterparties, setCounterparties] = useState<Counterparty[]>([]);
  const [items, setItems] = useState<CashLineItem[]>([]);
  const [cellValues, setCellValues] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [addingRows, setAddingRows] = useState<string | null>(null);   // 줄 추가 중인 묶음 id
  const [addRowsErr, setAddRowsErr] = useState<string | null>(null);
  const [openingBalance, setOpeningBalance] = useState<number | null>(null);
  const [anchorForm, setAnchorForm] = useState(false);
  const [anchorDate, setAnchorDate] = useState(() => todayKst());
  const [anchorAmount, setAnchorAmount] = useState("");
  // 불러오기 실패 — 0원·빈 표로 조용히 넘어가지 않고 표 위에 알림
  const [tableErr, setTableErr] = useState<string | null>(null);
  // 잔액·입출금 날짜별 합계 = DB 계산 (마이그 256 cash_month_summary·cash_opening_balance)
  const [summary, setSummary] = useState<Map<number, DaySum>>(new Map());
  const [summaryErr, setSummaryErr] = useState<string | null>(null);
  // 입고 자동 기입 시작일 (마이그 256 accounting_settings)
  const [syncFrom, setSyncFrom] = useState<string>("");
  const [cpPanelOpen, setCpPanelOpen] = useState(false);
  // 상품매입 — 칸 클릭 → 입고 건 목록(마이그 278), 거래처 호수
  const [purchaseCell, setPurchaseCell] = useState<{ item: CashLineItem; day: number } | null>(null);
  // 외주 등 자동 칸 → 통로 목록 (마이그 286)
  const [autoCell, setAutoCell] = useState<{ item: CashLineItem; day: number } | null>(null);
  // 날짜 위 [미루기] — 그날 상품매입 통째로 (마이그 285)
  const [postponeDay, setPostponeDay] = useState<{ day: number; to: string } | null>(null);
  const [postponing, setPostponing] = useState(false);
  const [places, setPlaces] = useState<Map<string, CounterpartyPlace>>(new Map());
  // 출금 묶음 펼침 — 상품매입 / 판관비. 마지막 상태를 이 브라우저에 기억
  // 묶음 (마이그 255) — 입금: 매출/정산금·기타입금, 출금: 상품매입·판관비 (+ 맨 위 정산예정액).
  // 펼침 상태는 묶음마다 이 브라우저에 기억. 처음엔 상품매입·정산예정액만 접힘.
  const [groups, setGroups] = useState<CashGroup[]>([]);
  const [groupOpen, setGroupOpenState] = useState<Record<string, boolean>>(() => {
    if (typeof window === "undefined") return {};
    try { return JSON.parse(localStorage.getItem("cm-open-groups") || "{}"); } catch { return {}; }
  });
  function isGroupOpen(key: string, systemKey?: string | null) {
    return groupOpen[key] ?? !(systemKey === "purchase" || key === "forecast");
  }
  function toggleGroup(key: string, systemKey?: string | null, force?: boolean) {
    setGroupOpenState(prev => {
      const next = { ...prev, [key]: force ?? !(prev[key] ?? !(systemKey === "purchase" || key === "forecast")) };
      localStorage.setItem("cm-open-groups", JSON.stringify(next));
      return next;
    });
  }
  // 정산예정액 줄 (마이그 252) — 메모용, 잔액·합계에 안 들어감
  const [forecasts, setForecasts] = useState<Record<string, string>>({});   // 키 "줄id:일"
  const [forecastLines, setForecastLines] = useState<ForecastLine[]>([]);
  const [forecastErr, setForecastErr] = useState<string | null>(null);
  // 통장 탭 (마이그 253) — 통장마다 줄·기준잔액·확정이 따로. 처음엔 기본 통장
  const [banks, setBanks] = useState<BankAccount[]>([]);
  const [bankId, setBankId] = useState<string | null>(null);
  const [bankErr, setBankErr] = useState<string | null>(null);
  const [bankForm, setBankForm] = useState<{ name: string; bank: string; number: string } | null>(null);
  const [closedDays, setClosedDays] = useState<Set<number>>(new Set());
  const bank = banks.find(b => b.id === bankId) ?? null;
  const isDefaultBank = !!bank?.is_default;
  // 표 상자 높이·위쪽 스크롤바 폭 재기
  useEffect(() => {
    const box = scrollBoxRef.current;
    if (!box) return;
    let raf = 0;
    const measure = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const top = box.getBoundingClientRect().top + window.scrollY;
        setBoxMaxH(Math.max(320, window.innerHeight - top - 12));
        setTableW(box.scrollWidth);
      });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    if (box.firstElementChild) ro.observe(box.firstElementChild);
    window.addEventListener("resize", measure);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); window.removeEventListener("resize", measure); };
    // 표가 새로 그려질 때만 다시 담 (매 렌더마다 X) — 크기 변화는 ResizeObserver 가 잡음
  }, [loading, bankId]);
  const [storeName, setStoreName] = useState("");
  const [excelMsg, setExcelMsg] = useState<{ text: string; error?: boolean } | null>(null);
  // 줄 끌어다 놓기 — 같은 묶음 안 순서 / 다른 묶음 머리줄에 놓으면 그 묶음으로 (상품매입 줄·묶음은 제외)
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<{ id: string; after: boolean } | { groupId: string } | null>(null);

  const itemsRef = useRef<CashLineItem[]>([]);
  useEffect(() => { itemsRef.current = items; }, [items]);
  // 칸 자동저장은 "줄id|YYYY-MM-DD" 로 — 저장 전에 달을 넘겨도 친 날짜에 그대로 저장됨 (점검 12-04 ①)
  const pendingRef = useRef(new Map<string, string>());
  const saveKey = (itemId: string, d: number) => `${itemId}|${fromIso.slice(0, 8)}${String(d).padStart(2, "0")}`;

  const loadBanks = useCallback(async (pick?: string) => {
    const { banks: list, error } = await loadBankAccounts(tenantId);
    setBankErr(error);
    setBanks(list);
    setBankId(prev => {
      const want = pick ?? prev;
      if (want && list.some(b => b.id === want)) return want;
      return list.find(b => b.is_default)?.id ?? list[0]?.id ?? null;
    });
    if (error || list.length === 0) setLoading(false);
  }, [tenantId]);
  useEffect(() => { loadBanks(); }, [loadBanks]);

  // DB 가 계산한 잔액·날짜별 합계만 다시 받음 (칸 저장 뒤마다)
  const refreshSummary = useCallback(async () => {
    if (!bankId) return;
    const s = await loadCashSummary(bankId, fromIso, toIso);
    setSummary(s.byDay);
    setOpeningBalance(s.opening);
    setSummaryErr(s.error);
  }, [bankId, fromIso, toIso]);

  const loadAll = useCallback(async () => {
    if (!bankId) return;
    setLoading(true);
    const [accs, cps, cells, tenantRes, fc, fcLines, grp, closes, sum, sync] = await Promise.all([
      // 보통예금·부가세예수금 등도 줄에서 고를 수 있음 (계정대체 = 보통예금, 부가세 납부 = 부가세예수금)
      loadAccounts(tenantId, { includeSystem: true }),
      loadCounterparties(tenantId),
      loadCashEntries(bankId, fromIso, toIso),
      supabase.from("tenants").select("store_name, company_name").eq("id", tenantId).maybeSingle(),
      loadCashForecasts(tenantId, fromIso, toIso),
      loadForecastLines(tenantId),
      loadCashGroups(tenantId),
      loadDayCloses(bankId, fromIso, toIso),
      loadCashSummary(bankId, fromIso, toIso),
      loadPurchaseSyncFrom(tenantId),
    ]);
    // 줄 = 쓰는 줄 + 지운 줄 중 이 달 숫자가 있는 줄 (잔액은 DB 가 지운 줄 숫자까지 세므로 화면도 같이 보여야 맞음)
    const lineIdsWithEntries = Array.from(cells.map.keys(), k => k.split(":")[0]);
    const lines = await loadCashLineItems(tenantId, bankId, lineIdsWithEntries);
    const err = [lines.error, cells.error, closes.error, grp.error].filter(Boolean)[0] ?? null;
    setTableErr(err);
    setSummary(sum.byDay);
    setOpeningBalance(sum.opening);
    setSummaryErr(sum.error);
    setSyncFrom(sync.date);
    setClosedDays(closes.days);
    setForecasts(Object.fromEntries(Array.from(fc.map, ([k, v]) => [k, String(v)])));
    setForecastErr(fc.error ?? fcLines.error);
    setForecastLines(fcLines.lines);
    setGroups(grp.groups);
    setAccounts(accs);
    setCounterparties(cps);
    setItems(lines.items);
    setStoreName(tenantRes.data?.store_name || tenantRes.data?.company_name || "");
    setPlaces(await loadCounterpartyPlaces(cps.map(c => c.retail_supplier_id ?? "").filter(Boolean)));
    const vals: Record<string, string> = {};
    for (const [key, amount] of cells.map) vals[key] = String(amount);
    setCellValues(vals);
    setLoading(false);
  }, [tenantId, bankId, fromIso, toIso]);
  useEffect(() => { loadAll(); }, [loadAll]);

  // 칸 숫자·합계만 다시 (상품매입 미루기·단가 수정 뒤 — DB 가 칸을 바꿈). 새 거래처 줄이 생겼으면 전체 다시
  const refreshCells = useCallback(async () => {
    if (!bankId) return;
    const cells = await loadCashEntries(bankId, fromIso, toIso);
    if (cells.error) { setTableErr(cells.error); return; }
    const known = new Set(items.map(i => i.id));
    if (Array.from(cells.map.keys()).some(k => !known.has(k.split(":")[0]))) { loadAll(); return; }
    const vals: Record<string, string> = {};
    for (const [k, amount] of cells.map) vals[k] = String(amount);
    setCellValues(prev => {
      // 다른 칸에서 아직 저장 중인 값은 그대로
      const next = { ...vals };
      for (const key of pendingRef.current.keys()) { const [id, date] = key.split("|"); const ck = `${id}:${Number(date.slice(-2))}`; if (prev[ck] !== undefined) next[ck] = prev[ck]; }
      return next;
    });
    refreshSummary();
  }, [bankId, fromIso, toIso, items, loadAll, refreshSummary]);

  // 날짜 칸 키보드 — 엑셀처럼. ←→ 옆 날짜, ↑↓/Enter 위아래 줄(기존 handleNav). F2 를 누른 칸에선 ←→ 가 글자 사이 이동
  function handleDayKey(e: KeyboardEvent<HTMLInputElement>, itemId: string, d: number) {
    const key = `${itemId}:${d}`;
    if (e.key === "F2") {
      e.preventDefault();
      editingCellRef.current = key;
      const el = e.currentTarget; const n = el.value.length; el.setSelectionRange(n, n);
      return;
    }
    if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && editingCellRef.current !== key) {
      const next = e.key === "ArrowLeft" ? d - 1 : d + 1;
      const el = document.getElementById(`cmcell-${itemId}-${next}`);
      if (el) { e.preventDefault(); (el as HTMLInputElement).focus(); el.scrollIntoView({ block: "nearest", inline: "nearest" }); }
      return;
    }
    handleNav(e, itemId, String(d));
  }

  // [오늘] — 이번 달로 가서 오늘 칸이 보이게
  const wantTodayRef = useRef(true);   // 처음 열 때도 오늘로
  function goToday() {
    wantTodayRef.current = true;
    const now = new Date();
    if (anchor.getFullYear() !== now.getFullYear() || anchor.getMonth() !== now.getMonth()) onAnchorChange(() => now);
    else scrollToToday();
  }
  function scrollToToday() {
    const box = scrollBoxRef.current;
    const today = todayKst();
    if (!box || today.slice(0, 7) !== fromIso.slice(0, 7)) return;
    const th = document.getElementById(`cmday-${Number(today.slice(-2))}`);
    if (!th) return;
    box.scrollLeft = Math.max(0, th.offsetLeft - FROZEN_W - DAY_W * 2);
    wantTodayRef.current = false;
  }
  useEffect(() => {
    if (!loading && wantTodayRef.current) scrollToToday();
  });

  async function handleAddBank() {

    if (!bankForm?.name.trim()) return;
    const err = await createBankAccount(bankForm.name, bankForm.bank, bankForm.number);
    if (err) { setBankErr(err); return; }
    setBankForm(null);
    loadBanks();
  }

  // [확정] 토글 — 확정한 날은 그 통장 칸 전부 잠김 (DB 가 막음), 다시 누르면 풀림
  const closingBusy = useRef(false);   // 빠른 두 번 클릭 막기
  async function toggleDayClose(d: number) {
    if (!bankId || closingBusy.current) return;
    closingBusy.current = true;
    const closing = !closedDays.has(d);
    const err = await setDayClosed(tenantId, bankId, isoOf(d), closing);
    closingBusy.current = false;
    if (err) { setExcelMsg({ text: `확정 ${closing ? "" : "해제 "}실패: ${err}`, error: true }); return; }
    setClosedDays(prev => { const next = new Set(prev); if (closing) next.add(d); else next.delete(d); return next; });
  }

  async function handleSaveAnchor() {
    if (!bankId) return;
    const amount = Number(parseDigits(anchorAmount) || "0");
    const err = await setCashBalanceAnchor(tenantId, bankId, anchorDate, amount);
    if (err) { setExcelMsg({ text: `기준잔액 저장 실패: ${err}`, error: true }); return; }
    setAnchorForm(false);
    setAnchorAmount("");
    loadAll();
  }

  // 지금 보는 달의 d일 "YYYY-MM-DD"
  function isoOf(day: number): string {
    return `${fromIso.slice(0, 8)}${String(day).padStart(2, "0")}`;
  }

  // 칸 저장 — 키 "줄id|날짜". 값은 pendingRef 에서 (달을 넘겨 화면 값이 바뀌어도 친 값 그대로)
  const summaryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { saveState, scheduleAutosave } = useRowAutosave({
    saveRow: async (key) => {
      const [itemId, date] = key.split("|");
      const text = pendingRef.current.get(key);
      if (text === undefined) return { ok: true };
      const amount = Number(parseSignedDigits(text) || "0");
      const err = await setCashEntry(tenantId, itemId, date, amount);
      if (err) {
        setExcelMsg({ text: `${date} 칸 저장 실패: ${err}`, error: true });
        return { ok: false };
      }
      if (pendingRef.current.get(key) === text) pendingRef.current.delete(key);
      // 잔액·날짜별 합계는 DB 에서 다시 (여러 칸 연달아 쳐도 한 번만)
      if (summaryTimer.current) clearTimeout(summaryTimer.current);
      summaryTimer.current = setTimeout(() => { refreshSummary(); }, 400);
      return { ok: true };
    },
  });

  // 음수 허용 — 반제/환입처럼 그날 셀에 마이너스 금액을 넣어야 하는 경우.
  function updateCell(itemId: string, day: number, text: string) {
    const digits = parseSignedDigits(text);
    setCellValues(prev => ({ ...prev, [`${itemId}:${day}`]: digits }));
    const key = saveKey(itemId, day);
    pendingRef.current.set(key, digits);
    scheduleAutosave(key);
  }

  // 묶음 목록 — DB(255) 묶음, 없으면(적용 전) 같은 이름의 임시 묶음으로 화면만 나눔
  const groupList: CashGroup[] = useMemo(() => groups.length > 0 ? groups : ([
    { id: "sys:sales", direction: "in", name: "매출/정산금", system_key: "sales", sort_order: 1 },
    { id: "sys:other_in", direction: "in", name: "기타입금", system_key: "other_in", sort_order: 2 },
    { id: "sys:purchase", direction: "out", name: "상품매입", system_key: "purchase", sort_order: 1 },
    { id: "sys:labor", direction: "out", name: "인건비·세금", system_key: "labor", sort_order: 2 },
    { id: "sys:expense", direction: "out", name: "판관비", system_key: "expense", sort_order: 3 },
  ] as CashGroup[]), [groups]);
  // 줄이 속한 묶음 — group_id 가 우선, 없으면 255·286 의 기본 규칙과 같게
  const groupIdOf = useCallback((item: CashLineItem): string => {
    if (item.group_id && groupList.some(g => g.id === item.group_id)) return item.group_id;
    const key: CashGroupKey = item.kind === "purchase" ? "purchase"
      : item.kind ? "labor"
      : item.direction === "out" ? "expense"
      : (item.memo || item.counterparty_id || item.account_id) ? "sales" : "other_in";
    return groupList.find(g => g.system_key === key)?.id ?? groupList.find(g => g.direction === item.direction)!.id;
  }, [groupList]);
  const itemsOfGroup = useCallback((g: CashGroup) => {
    const rows = items.filter(i => i.direction === g.direction && groupIdOf(i) === g.id);
    return g.system_key === "purchase" || g.system_key === "labor"
      ? rows.sort((a, b) => (a.counterparty?.name ?? "").localeCompare(b.counterparty?.name ?? "", "ko"))
      : rows;
  }, [items, groupIdOf]);

  // 화면에 보이는 순서(입금 묶음들 → 출금 묶음들, 펼친 것만)와 반드시 일치해야 위/아래 화살표가 맞는 행으로 감.
  // 줄 순서도 화면과 같은 itemsOfGroup (상품매입 = 거래처 이름순) — 만든 순서로 돌면 Enter 가 뒤죽박죽 감
  const navRows = useMemo(() => (["in", "out"] as const).flatMap(dir =>
    groupList.filter(g => g.direction === dir && (groupOpen[g.id] ?? g.system_key !== "purchase"))
      .flatMap(g => itemsOfGroup(g))
  ).map(i => ({ _key: i.id })), [groupList, groupOpen, itemsOfGroup]);
  const rowsRefForNav = useRef(navRows);
  useEffect(() => { rowsRefForNav.current = navRows; }, [navRows]);
  const handleNav = useCellNavigation({ rowsRef: rowsRefForNav, cellIdPrefix: "cmcell" });

  function patchItemLocal(id: string, patch: Partial<CashLineItem>) {
    setItems(prev => prev.map(i => i.id === id ? { ...i, ...patch } : i));
  }

  // 줄 저장 — 실패하면 화면을 원래대로 되돌리고 알림 (화면과 DB 가 어긋나지 않게, 점검 12-04 ②)
  async function saveLine(item: CashLineItem, patch: Parameters<typeof updateCashLineItem>[1], localPatch: Partial<CashLineItem>) {
    const before: Partial<CashLineItem> = Object.fromEntries(Object.keys(localPatch).map(k => [k, item[k as keyof CashLineItem]]));
    patchItemLocal(item.id, localPatch);
    const err = await updateCashLineItem(item.id, patch);
    if (err) {
      patchItemLocal(item.id, before);
      setExcelMsg({ text: `줄 저장 실패 (원래대로 되돌림): ${err}`, error: true });
    }
  }

  function saveAccountForItem(item: CashLineItem, accountId: string, accountName: string) {
    const acc = accounts.find(a => a.id === accountId);
    saveLine(item, { account_id: accountId },
      { account_id: accountId, account: acc ? { code: acc.code, name: acc.name, gubun: acc.gubun } : { code: 0, name: accountName, gubun: "판관비" } });
  }

  function saveCounterpartyForItem(item: CashLineItem, cpId: string, cpName: string) {
    if (!cpId) { // 지우고 나간 경우 — 실제로 연결 해제(저장)
      saveLine(item, { counterparty_id: null }, { counterparty_id: null, counterparty: null });
      return;
    }
    // 상품매입은 거래처마다 한 줄 — 이미 그 거래처 줄이 있으면 그 줄에 적도록 안내 (DB 도 막음)
    if (item.kind === "purchase") {
      const dup = items.find(i => i.id !== item.id && i.kind === "purchase" && i.counterparty_id === cpId);
      if (dup) {
        setAddRowsErr(`"${cpName}" 상품매입 줄이 이미 있어요 — 그 줄에 적어 주세요`);
        patchItemLocal(item.id, { counterparty: item.counterparty_id ? item.counterparty : null });
        return;
      }
    }
    const cp = counterparties.find(c => c.id === cpId);
    saveLine(item, { counterparty_id: cpId },
      { counterparty_id: cpId, counterparty: cp ?? { id: cpId, name: cpName, account_holder: null, bank_name: null, account_number: null, memo: null } });
  }

  // 예금주·은행·계좌는 거래처(DB) 한 곳에 저장 — 같은 거래처를 쓰는 모든 줄·거래처 관리·엑셀이 같은 값을 씀
  async function saveCounterpartyField(item: CashLineItem, field: "account_holder" | "bank_name" | "account_number", value: string) {
    const cpId = item.counterparty_id;
    if (!cpId) return;
    const v = value.trim() || null;
    if ((item.counterparty?.[field] ?? null) === v) return;
    setItems(prev => prev.map(i => i.counterparty_id === cpId && i.counterparty ? { ...i, counterparty: { ...i.counterparty, [field]: v } } : i));
    setCounterparties(prev => prev.map(c => c.id === cpId ? { ...c, [field]: v } : c));
    const err = await updateCounterparty(cpId, { [field]: v });
    if (err) setExcelMsg({ text: `거래처 저장 실패: ${err}`, error: true });
  }

  function saveTextField(item: CashLineItem, field: "management_tag" | "memo", value: string) {
    const v = value.trim() || null;
    if ((item[field] ?? null) === v) return;
    saveLine(item, { [field]: v } as Parameters<typeof updateCashLineItem>[1], { [field]: v });
  }

  function saveVatType(item: CashLineItem, value: string) {
    const vat_type = (value || null) as VatType | null;
    saveLine(item, { vat_type }, { vat_type });
  }

  async function handleRemoveItem(item: CashLineItem) {
    const hasNumbers = days.some(d => Number(cellValues[`${item.id}:${d}`] || 0) !== 0);
    if (!confirm(`"${item.memo || item.counterparty?.name || "(이름 없음)"}" 행을 목록에서 지울까요?`
      + (hasNumbers ? "\n\n이 달에 숫자가 있어서, 지워도 이 달엔 '지운 줄'로 계속 보여요 (통장에서 실제로 움직인 돈이라 잔액에 들어감). 숫자를 먼저 비우면 완전히 빠져요." : "\n이미 입력된 지난 달 숫자는 그대로 남아요."))) return;
    const err = await deactivateCashLineItem(item.id);
    if (err) { setExcelMsg({ text: `줄 지우기 실패: ${err}`, error: true }); return; }
    if (hasNumbers) patchItemLocal(item.id, { is_active: false });
    else setItems(prev => prev.filter(i => i.id !== item.id));
  }

  // 10원 미만 버림 — 바꾸면 DB 가 이 거래처 상품매입 계산 금액을 다시 맞춤(손으로 고친 칸은 그대로)
  async function saveRoundDown(cp: Counterparty, on: boolean) {
    setCounterparties(prev => prev.map(c => c.id === cp.id ? { ...c, round_down_10: on } : c));
    const err = await updateCounterparty(cp.id, { round_down_10: on });
    if (err) { setExcelMsg({ text: `10원 버림 저장 실패: ${err}`, error: true }); return; }
    loadAll();
  }

  // 거래처 정보는 DB 한 곳 — 이름을 바꾸면 DB 가 연결된 주문 줄 거래처 이름도 같이 바꿈(256). 실패하면 되돌림
  async function saveCounterpartyMaster(cp: Counterparty, field: "name" | "account_holder" | "bank_name" | "account_number" | "phone" | "memo", value: string) {
    const v = value.trim() || null;
    if (field === "name" && !v) return;
    if ((cp[field] ?? null) === v) return;
    const patch = { [field]: v };
    const undo = { [field]: cp[field] ?? null };
    setCounterparties(prev => prev.map(c => c.id === cp.id ? { ...c, ...patch } : c));
    // 이미 이 거래처를 물고 있는 행들도 화면에 바로 반영
    setItems(prev => prev.map(i => i.counterparty?.id === cp.id ? { ...i, counterparty: { ...i.counterparty!, ...patch } } : i));
    const err = await updateCounterparty(cp.id, patch);
    if (err) {
      setCounterparties(prev => prev.map(c => c.id === cp.id ? { ...c, ...undo } : c));
      setItems(prev => prev.map(i => i.counterparty?.id === cp.id ? { ...i, counterparty: { ...i.counterparty!, ...undo } } : i));
      setExcelMsg({ text: `거래처 저장 실패 (원래대로 되돌림): ${err.includes("duplicate") ? "같은 이름의 거래처가 이미 있어요" : err}`, error: true });
    }
  }

  async function handleRemoveCounterparty(cp: Counterparty) {
    if (!confirm(`"${cp.name}" 거래처를 목록에서 지울까요? 이미 연결된 행의 숫자는 그대로 남아요.`)) return;
    const err = await deactivateCounterparty(cp.id);
    if (err) { setExcelMsg({ text: `거래처 지우기 실패: ${err}`, error: true }); return; }
    setCounterparties(prev => prev.filter(c => c.id !== cp.id));
  }

  // 빈 행 5개를 한 번에 만들고, 그 자리에서 적요/거래처/계정을 채워 넣는 방식 (직접 입력 묶음만).
  // 자동 묶음(상품매입·인건비·세금)은 줄을 여기서 만들지 않음 — 입고·외주 지급이 생기면 DB 가 거래처 줄을 만듦 (285·286)
  async function handleAddRows(g: CashGroup) {
    setAddingRows(g.id);
    setAddRowsErr(null);
    const base = { bank_account_id: bankId ?? undefined, ...(g.id.startsWith("sys:") ? {} : { group_id: g.id }) };
    const { items: created, error } = await addBlankLineItems(tenantId, g.direction, 5, base);
    setAddingRows(null);
    if (error) { setAddRowsErr(error); return; }
    if (created.length === 0) { setAddRowsErr("알 수 없는 이유로 생성되지 않았어요."); return; }
    // 255 적용 전 임시 묶음이면 화면에서라도 그 묶음에 보이게
    setItems(prev => [...prev, ...created.map(c => ({ ...c, account: null, counterparty: null, group_id: c.group_id ?? (g.id.startsWith("sys:") ? null : g.id) }))]);
    toggleGroup(g.id, g.system_key, true);
    setTimeout(() => document.getElementById(`cmcell-${created[0].id}-memo`)?.focus(), 50);
  }

  const rowTotal = (itemId: string) => days.reduce((s, d) => s + Number(cellValues[`${itemId}:${d}`] || 0), 0);
  // 입금·출금 날짜별 합계와 잔액은 DB 계산값 (summary) — 저장 직후 0.4초 뒤 다시 받음
  const dayTotal = (day: number, direction: "in" | "out") => summary.get(day)?.[direction] ?? 0;
  const grand = (direction: "in" | "out") => days.reduce((s, d) => s + dayTotal(d, direction), 0);

  // 기초/기말잔액 — 통장 기준잔액 + 그날까지 순증감 누적. 기준잔액 미설정 시 표시 안 함.
  const dailyClosing: Record<number, number> = {};
  if (openingBalance !== null) {
    let running = openingBalance;
    for (const d of days) {
      running += dayTotal(d, "in") - dayTotal(d, "out");
      dailyClosing[d] = running;
    }
  }
  function dailyOpeningFor(d: number): number | null {
    if (openingBalance === null) return null;
    return d === 1 ? openingBalance : dailyClosing[d - 1];
  }
  const monthEndClosing = openingBalance === null ? null : dailyClosing[days[days.length - 1]];

  // 출금 줄은 묶음별로 (itemsOfGroup)
  const purchaseItems = items
    .filter(i => i.direction === "out" && i.kind === "purchase")
    .sort((a, b) => (a.counterparty?.name ?? "").localeCompare(b.counterparty?.name ?? "", "ko"));
  const purchaseDayTotal = (d: number) => purchaseItems.reduce((s, i) => s + Number(cellValues[`${i.id}:${d}`] || 0), 0);
  const groupDayTotal = (rows: CashLineItem[], d: number) => rows.reduce((s, i) => s + Number(cellValues[`${i.id}:${d}`] || 0), 0);
  const forecastDayTotal = (d: number) => forecastLines.reduce((s, l) => s + Number(forecasts[`${l.id}:${d}`] || 0), 0);

  async function saveForecast(lineId: string, d: number) {
    const amount = Number(parseSignedDigits(forecasts[`${lineId}:${d}`] ?? "") || "0");
    const err = await setCashForecast(tenantId, lineId, isoOf(d), amount);
    if (err) setForecastErr(err);
  }
  async function handleAddForecastLine() {
    const { line, error } = await addForecastLine(tenantId, "정산예정액");
    if (error || !line) { setForecastErr(error ?? "줄 추가 실패"); return; }
    setForecastLines(prev => [...prev, line]);
    setTimeout(() => document.getElementById(`fc-title-${line.id}`)?.focus(), 50);
  }
  async function handleRenameForecastLine(line: ForecastLine, title: string) {
    const t = title.trim() || "정산예정액";
    if (t === line.title) return;
    setForecastLines(prev => prev.map(l => l.id === line.id ? { ...l, title: t } : l));
    const err = await updateForecastLine(line.id, { title: t });
    if (err) setForecastErr(err);
  }
  async function handleRemoveForecastLine(line: ForecastLine) {
    if (!confirm(`"${line.title}" 줄을 뺄까요? (적어 둔 숫자는 지워지지 않고 목록에서만 빠져요)`)) return;
    const err = await updateForecastLine(line.id, { is_active: false });
    if (err) { setForecastErr(err); return; }
    setForecastLines(prev => prev.filter(l => l.id !== line.id));
  }

  // 날짜 위 [엑셀] — DB 에 저장된 그날 상품매입 칸으로 국민은행 대량이체 파일 (화면 값 아님). 아무것도 확정·기록하지 않음.
  // 아직 저장 안 됐거나 저장 실패한 칸이 그날에 있으면 막음 (점검 12-04 ⑥)
  async function handleExcel(d: number) {
    if (!bankId) return;
    const date = isoOf(d);
    const unsaved = Array.from(pendingRef.current.keys()).filter(k => k.endsWith(`|${date}`));
    const failed = Object.entries(saveState).filter(([k, st]) => k.endsWith(`|${date}`) && st === "error");
    if (unsaved.length > 0 || failed.length > 0) {
      setExcelMsg({ text: `${d}일에 아직 저장 안 된 칸(${unsaved.length})·저장 실패 칸(${failed.length})이 있어요 — 저장된 뒤 다시 눌러 주세요`, error: true });
      return;
    }
    const src = await loadTransferRows(bankId, date);
    if (src.error) { setExcelMsg({ text: `엑셀 만들기 실패: ${src.error}`, error: true }); return; }
    const rows: TransferRow[] = [];
    const skipped: string[] = [];
    for (const r of src.rows) {
      const code = r.bank_name ? bankCode(r.bank_name) : null;
      if (!code || !r.account_number || !r.account_holder) {
        skipped.push(`${r.counterparty ?? "(거래처 없음)"} ${formatComma(r.amount)}원`);
        continue;
      }
      rows.push({ code, account: r.account_number, amount: r.amount, holder: r.account_holder, receiverMemo: storeName, senderMemo: r.counterparty ?? "" });
    }
    if (rows.length > 0) downloadTransferFile(rows, date);
    const total = rows.reduce((s, r) => s + r.amount, 0);
    setExcelMsg(rows.length === 0 && skipped.length === 0
      ? { text: `${d}일 상품매입이 없습니다`, error: true }
      : {
          text: `${d}일 대량이체 ${rows.length}건 ${formatComma(total)}원`
            + (skipped.length ? ` · 계좌 정보가 없어 빠짐: ${skipped.join(", ")} (거래처 관리에서 채워 주세요)` : ""),
          error: skipped.length > 0,
        });
  }

  // 날짜 위 [미루기] — 그날 상품매입 거래처 전부를 다른 날로 (마이그 285). 기본 = 오늘(지난 날이면) / 다음 날
  function openPostponeDay(d: number) {
    const from = isoOf(d);
    const today = todayKst();
    const next = new Date(from + "T00:00:00Z");
    next.setUTCDate(next.getUTCDate() + 1);
    setPostponeDay({ day: d, to: from < today ? today : next.toISOString().slice(0, 10) });
  }
  async function handlePostponeDay() {
    if (!postponeDay || postponing) return;
    const from = isoOf(postponeDay.day);
    if (postponeDay.to <= from) { setExcelMsg({ text: "뒤 날짜로만 미룰 수 있어요", error: true }); return; }
    setPostponing(true);
    const r = await postponePurchaseDay(from, postponeDay.to);
    setPostponing(false);
    if (r.error) { setExcelMsg({ text: `미루기 실패: ${r.error}`, error: true }); return; }
    setPostponeDay(null);
    const md = (iso: string) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;
    setExcelMsg({
      text: `${md(from)} 상품매입 ${r.moved.length}곳 → ${md(postponeDay.to)}`
        + (r.skipped.length ? ` · 확정된 날이라 못 옮김: ${r.skipped.join(", ")}` : ""),
      error: r.skipped.length > 0,
    });
    // 받는 날이 다른 달이면 숫자는 그 달에서 보임
    refreshCells();
  }

  // 줄 옮기기 — toId 앞/뒤로 (toId 없으면 그 묶음 맨 뒤). 다른 묶음이면 group_id 도 바꿈. 바뀐 줄만 저장, 실패하면 다시 불러옴
  async function moveLine(fromId: string, toGroupId: string, toId: string | null, after: boolean) {
    const moving = items.find(i => i.id === fromId);
    const target = groupList.find(g => g.id === toGroupId);
    // 자동 줄·자동 묶음(상품매입·인건비·세금)은 옮기지 않음
    if (!moving || !target || target.system_key === "purchase" || target.system_key === "labor" || moving.kind) return;
    if (target.direction !== moving.direction || target.id.startsWith("sys:")) return;
    if (toId === fromId) return;
    const groupRows = itemsOfGroup(target).filter(i => i.id !== fromId);
    const at = toId ? groupRows.findIndex(i => i.id === toId) + (after ? 1 : 0) : groupRows.length;
    if (toId && at < 0) return;
    const ordered = [...groupRows.slice(0, at), moving, ...groupRows.slice(at)];
    // 그 묶음 줄들이 원래 갖던 순서값(+ 옮기는 줄 값)을 새 순서대로 다시 나눠 줌 — 다른 묶음 줄은 안 건드림
    const values = [...groupRows.map(i => i.sort_order ?? 0), moving.sort_order ?? 0].sort((a, b) => a - b);
    for (let i = 1; i < values.length; i++) if (values[i] <= values[i - 1]) values[i] = values[i - 1] + 1;
    const changes: { id: string; sort_order: number; group_id?: string }[] = [];
    ordered.forEach((it, i) => {
      const moveGroup = it.id === fromId && groupIdOf(it) !== toGroupId;
      if (it.sort_order !== values[i] || moveGroup) changes.push({ id: it.id, sort_order: values[i], ...(moveGroup ? { group_id: toGroupId } : {}) });
    });
    if (changes.length === 0) return;
    const byId = new Map(changes.map(c => [c.id, c]));
    setItems(prev => prev
      .map(i => byId.has(i.id) ? { ...i, sort_order: byId.get(i.id)!.sort_order, ...(byId.get(i.id)!.group_id ? { group_id: byId.get(i.id)!.group_id } : {}) } : i)
      .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)));
    toggleGroup(toGroupId, target.system_key, true);
    const err = await moveCashLines(changes);
    if (err) { setExcelMsg({ text: `줄 옮기기 실패 (다시 불러옴): ${err}`, error: true }); loadAll(); }
  }

  function renderItemRow(item: CashLineItem) {
    // 지운 줄인데 이 달에 숫자가 있는 줄 — 잔액에 들어가니 보이게 두되 회색·읽기 전용
    const removed = item.is_active === false;
    const auto = isAutoLine(item);
    const draggable = !removed && !item.kind;
    const dragging = dragId ? items.find(i => i.id === dragId) : null;
    const dropHere = dropAt && "id" in dropAt && dropAt.id === item.id && dragId !== item.id;
    return (
      <tr key={item.id}
        onDragOver={e => {
          if (!dragging || !draggable || dragging.direction !== item.direction) return;
          e.preventDefault();
          const r = e.currentTarget.getBoundingClientRect();
          const after = e.clientY > r.top + r.height / 2;
          if (!(dropAt && "id" in dropAt && dropAt.id === item.id && dropAt.after === after)) setDropAt({ id: item.id, after });
        }}
        onDrop={e => {
          e.preventDefault();
          if (dragId && dropAt && "id" in dropAt && dropAt.id === item.id) moveLine(dragId, groupIdOf(item), item.id, dropAt.after);
          setDragId(null); setDropAt(null);
        }}
        className={styles.tr + (removed ? " opacity-60" : "") + (dragId === item.id ? " opacity-40" : "")
          + (dropHere ? (("after" in dropAt! && dropAt.after) ? " shadow-[inset_0_-2px_0_0_#000]" : " shadow-[inset_0_2px_0_0_#000]") : "")}>
        <td style={frozenStyle("action")} className="bg-white border-b border-gray-100 text-center whitespace-nowrap">
          {draggable && (
            <span draggable title="끌어서 순서 바꾸기 · 다른 묶음 머리줄에 놓으면 그 묶음으로"
              onDragStart={e => {
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", item.id);
                const tr = e.currentTarget.closest("tr");
                if (tr) e.dataTransfer.setDragImage(tr, 10, 10);
                setDragId(item.id);
              }}
              onDragEnd={() => { setDragId(null); setDropAt(null); }}
              className="inline-block w-4 mr-0.5 text-base leading-none text-gray-400 hover:text-black cursor-grab active:cursor-grabbing select-none align-middle">⠿</span>
          )}
          {removed ? (
            <span className="text-[10px] text-gray-500" title="지운 줄 — 이 달 숫자가 있어서 보임. 숫자를 비우면 다음부터 안 보여요">지운 줄</span>
          ) : auto ? (
            <span className="inline-block px-1 rounded bg-gray-100 text-[10px] font-semibold text-gray-700"
              title={item.kind === "purchase" ? "자동 줄 — 주문·입고에서 들어옴. 여기서 지우거나 계정·거래처를 바꿀 수 없어요"
                : "자동 줄 — 외주용역비 탭 지급에서 들어옴. 여기서 지우거나 계정·거래처를 바꿀 수 없어요"}>자동</span>
          ) : (
            <button type="button" onClick={() => handleRemoveItem(item)} title="이 행 삭제" aria-label="이 행 삭제"
              className="inline-flex items-center justify-center w-6 h-6 rounded border border-gray-300 bg-white text-base leading-none text-gray-600 hover:border-red-500 hover:text-red-600 hover:bg-red-50">×</button>
          )}
        </td>
        <td style={frozenStyle("memo")} className="bg-white border-b border-gray-100 px-1">
          {item.kind === "purchase" ? (
            // 상품매입 줄 — 적요 대신 도매 호수 (입고로 자동 기입되는 줄)
            <div className="px-2 text-[11px] text-gray-600 truncate"
              title={item.counterparty?.retail_supplier_id ? places.get(item.counterparty.retail_supplier_id)?.label : "호수 연결 없음"}>
              {(item.counterparty?.retail_supplier_id && places.get(item.counterparty.retail_supplier_id)?.label) || "상품매입"}
            </div>
          ) : auto ? (
            <div className="px-2 text-[11px] text-gray-600 truncate" title={item.memo ?? undefined}>{item.memo ?? ""}</div>
          ) : (
            <input
              id={`cmcell-${item.id}-memo`}
              defaultValue={item.memo ?? ""} placeholder="적요(거래 성격)"
              onBlur={e => saveTextField(item, "memo", e.target.value)}
              onKeyDown={e => handleNav(e, item.id, "memo")}
              className={styles.gridInput} />
          )}
        </td>
        <td style={frozenStyle("name")} className="bg-white border-b border-gray-100 px-1 relative">
          {/* 계좌 정보(은행·계좌번호·예금주)가 빠진 거래처 — 이름 뒤 빨간 * (대량이체 엑셀에서 빠짐)
              엑셀에 들어가는 상품매입 줄만. 판관비(통신비·법카·세금 등 자동이체)는 계좌가 필요 없음 */}
          {item.kind === "purchase" && item.counterparty_id && item.counterparty && (!item.counterparty.account_number || !item.counterparty.account_holder || !item.counterparty.bank_name || !bankCode(item.counterparty.bank_name)) && (
            <span className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-sm font-bold text-red-600"
              title="계좌 정보가 빠졌어요 (은행·계좌번호·예금주) — 대량이체 엑셀에서 빠집니다. [+]로 펼쳐 채우거나 거래처 관리에서">*</span>
          )}
          {auto ? (
            // 자동 줄 거래처는 원래 화면이 정함 (상품 거래처 / 모델 거래처)
            <div id={`cmcell-${item.id}-name`} tabIndex={-1} className="px-2 truncate text-black" title={item.counterparty?.name ?? undefined}>
              {item.counterparty?.name ?? ""}
            </div>
          ) : (
            <CounterpartyCombobox
              id={`cmcell-${item.id}-name`}
              tenantId={tenantId} counterparties={counterparties}
              value={item.counterparty?.name ?? ""}
              onTextChange={text => patchItemLocal(item.id, { counterparty: item.counterparty ? { ...item.counterparty, name: text } : { id: "", name: text, account_holder: null, bank_name: null, account_number: null, memo: null } })}
              onPick={(id, name) => saveCounterpartyForItem(item, id, name)}
              onCreated={cp => setCounterparties(prev => [...prev, cp])}
              onKeyDownNav={e => handleNav(e, item.id, "name")}
            />
          )}
        </td>
        {showBankCols && <td style={frozenStyle("holder")} className="bg-white border-b border-gray-100 px-1">
          <input id={`cmcell-${item.id}-holder`} defaultValue={item.counterparty?.account_holder ?? ""} placeholder="예금주" disabled={!item.counterparty_id}
            onBlur={e => saveCounterpartyField(item, "account_holder", e.target.value)}
            onKeyDown={e => handleNav(e, item.id, "holder")}
            className={styles.gridInput} />
        </td>}
        {showBankCols && <td style={frozenStyle("bank")} className="bg-white border-b border-gray-100 px-1">
          <input id={`cmcell-${item.id}-bank`} defaultValue={item.counterparty?.bank_name ?? ""} placeholder="은행" disabled={!item.counterparty_id}
            onBlur={e => saveCounterpartyField(item, "bank_name", e.target.value)}
            onKeyDown={e => handleNav(e, item.id, "bank")}
            className={styles.gridInput} />
        </td>}
        {showBankCols && <td style={frozenStyle("account")} className="bg-white border-b border-gray-100 px-1">
          <input id={`cmcell-${item.id}-account`} defaultValue={item.counterparty?.account_number ?? ""} placeholder="계좌번호" disabled={!item.counterparty_id}
            onBlur={e => saveCounterpartyField(item, "account_number", e.target.value)}
            onKeyDown={e => handleNav(e, item.id, "account")}
            className={styles.gridInput} />
        </td>}
        <td style={frozenStyle("acct")} className="bg-white border-b border-gray-100 px-1">
          {auto ? (
            <div className="px-2 truncate text-gray-700" title="자동 줄 계정 — 바꿀 수 없어요">{item.account?.name ?? ""}</div>
          ) : <AccountCombobox
            id={`cmcell-${item.id}-acct`}
            tenantId={tenantId} accounts={accounts} value={item.account?.name ?? ""}
            defaultGubunForNew={item.direction === "in" ? "매출" : "판관비"}
            onTextChange={text => patchItemLocal(item.id, { account: { code: item.account?.code ?? 0, name: text, gubun: item.account?.gubun ?? "판관비" } })}
            onPick={(id, name) => saveAccountForItem(item, id, name)}
            onCreated={acc => setAccounts(prev => [...prev, acc])}
            onCreateFailed={name => {
              // 원래 계정으로 되돌리고 이유를 알림
              const prev = accounts.find(a => a.id === item.account_id);
              patchItemLocal(item.id, { account: prev ? { code: prev.code, name: prev.name, gubun: prev.gubun } : null });
              setExcelMsg({ error: true, text: `"${name}" 계정을 만들지 못했어요 — 같은 이름이 이미 있을 수 있어요 (설정 탭에서 확인)` });
            }}
            onKeyDownNav={e => handleNav(e, item.id, "acct")}
          />}
        </td>
        <td style={frozenStyle("vat")} className="bg-white border-b border-gray-100 px-1">
          {auto ? (
            <div className="px-2 text-gray-700">{item.vat_type ?? "-"}</div>
          ) : <select
            id={`cmcell-${item.id}-vat`}
            value={item.vat_type ?? ""}
            onChange={e => saveVatType(item, e.target.value)}
            className={styles.gridInput}
          >
            <option value="">-</option>
            {VAT_TYPES.map(v => <option key={v} value={v}>{v}</option>)}
          </select>}
        </td>
        <td style={frozenStyle("mgmt")} className="bg-white border-b border-gray-100 px-1">
          <input id={`cmcell-${item.id}-mgmt`} defaultValue={item.management_tag ?? ""} placeholder="관리항목"
            onBlur={e => saveTextField(item, "management_tag", e.target.value)}
            onKeyDown={e => handleNav(e, item.id, "mgmt")}
            className={styles.gridInput} />
        </td>
        <td style={frozenStyle(TOTAL_IDX)} className="bg-white border-b border-gray-100 text-right px-2 text-black font-medium">
          {formatComma(rowTotal(item.id))}
        </td>
        {days.map(d => {
          const key = `${item.id}:${d}`;
          const locked = closedDays.has(d);
          // 상품매입 칸은 DB 가 입고 건으로 씀 (마이그 278) — 직접 입력 X, 눌러서 입고 건 목록
          if (item.kind === "purchase") {
            const openPanel = () => { if (item.counterparty_id) setPurchaseCell({ item, day: d }); };
            return (
              <td key={d} style={{ width: DAY_W, minWidth: DAY_W }} className={"border-b border-l border-gray-100 p-0.5" + (locked ? " bg-gray-100" : "")}>
                <input
                  id={`cmcell-${item.id}-${d}`}
                  value={formatComma(cellValues[key] ?? "")}
                  readOnly
                  onClick={openPanel}
                  onFocus={() => { editingCellRef.current = null; }}
                  onKeyDown={e => {
                    if ((e.key === "Enter" && !e.nativeEvent.isComposing) || e.key === " ") { e.preventDefault(); openPanel(); return; }
                    handleDayKey(e, item.id, d);
                  }}
                  title="눌러서 입고 건 보기 · 미루기 · 단가 수정"
                  className={styles.gridInput + " text-right cursor-pointer hover:bg-amber-50" + (locked ? " text-gray-600" : "")}
                />
              </td>
            );
          }
          // 외주 등 자동 칸은 DB 가 통로 합계로 씀 (마이그 286) — 직접 입력 X, 눌러서 기록 목록·송금일 옮기기
          if (item.kind) {
            const openPanel = () => { if (item.counterparty_id) setAutoCell({ item, day: d }); };
            return (
              <td key={d} style={{ width: DAY_W, minWidth: DAY_W }} className={"border-b border-l border-gray-100 p-0.5" + (locked ? " bg-gray-100" : "")}>
                <input
                  id={`cmcell-${item.id}-${d}`}
                  value={formatComma(cellValues[key] ?? "")}
                  readOnly
                  onClick={openPanel}
                  onFocus={() => { editingCellRef.current = null; }}
                  onKeyDown={e => {
                    if ((e.key === "Enter" && !e.nativeEvent.isComposing) || e.key === " ") { e.preventDefault(); openPanel(); return; }
                    handleDayKey(e, item.id, d);
                  }}
                  title="눌러서 들어온 기록 보기 · 송금일 옮기기"
                  className={styles.gridInput + " text-right cursor-pointer hover:bg-amber-50" + (locked ? " text-gray-600" : "")}
                />
              </td>
            );
          }
          return (
            <td key={d} style={{ width: DAY_W, minWidth: DAY_W }} className={"border-b border-l border-gray-100 p-0.5" + (locked ? " bg-gray-100" : "")}>
              <input
                id={`cmcell-${item.id}-${d}`}
                value={formatComma(cellValues[key] ?? "")}
                readOnly={locked}
                onChange={e => { if (!locked) updateCell(item.id, d, e.target.value); }}
                onFocus={e => { editingCellRef.current = null; e.currentTarget.select(); }}
                onKeyDown={e => handleDayKey(e, item.id, d)}
                title={locked ? "확정된 날 — 고치려면 날짜 위 [확정]을 풀어 주세요" : undefined}
                className={styles.gridInput + " text-right" + (locked ? " text-gray-600 cursor-not-allowed" : "") + (saveState[saveKey(item.id, d)] === "saving" ? " bg-gray-100" : saveState[saveKey(item.id, d)] === "error" ? " ring-1 ring-red-400" : "")}
              />
            </td>
          );
        })}
        <td className="border-b border-gray-100"></td>
      </tr>
    );
  }

  // 입금 / 출금 — 제목 줄에 합계(따로 "합계" 줄 없음), 그 아래 묶음들(접으면 날짜별 합계 한 줄)
  function renderSection(dir: "in" | "out") {
    const color = dir === "in" ? "text-green-700" : "text-red-700";
    return (
      <>
        <tr className={"bg-gray-50 border-t-2 border-gray-300"}>
          <td style={{ position: "sticky", left: 0, width: frozenLeft(TOTAL_IDX), zIndex: 2 }} colSpan={TOTAL_IDX}
            className={"bg-gray-50 px-2 py-1 text-sm font-bold " + color}>{dir === "in" ? "입금" : "출금"}</td>
          <td style={frozenStyle(TOTAL_IDX)} className={"bg-gray-50 text-right px-2 font-bold " + color}>{formatComma(grand(dir))}</td>
          {days.map(d => (
            <td key={d} style={{ width: DAY_W, minWidth: DAY_W }} className={"border-l border-gray-200 text-right px-1 font-bold " + color}>
              {dayTotal(d, dir) ? formatComma(dayTotal(d, dir)) : ""}
            </td>
          ))}
          <td></td>
        </tr>
        {groupList.filter(g => g.direction === dir).map(g => {
          const rows = itemsOfGroup(g);
          const purchase = g.system_key === "purchase";
          const labor = g.system_key === "labor";
          const autoGroup = purchase || labor;   // 자동 묶음 — 줄이 다른 화면에서 들어옴, 여기서 줄 추가 X
          if (autoGroup && rows.length === 0 && !isDefaultBank) return null;   // 자동 줄은 기본 통장에만
          const open = isGroupOpen(g.id, g.system_key);
          const headBg = autoGroup ? "bg-amber-50" : "bg-gray-100";
          return (
            <Fragment key={g.id}>
              <tr
                // 다른 묶음 줄을 머리줄에 놓으면 이 묶음 맨 뒤로 (같은 입금/출금 안에서만, 상품매입 제외)
                onDragOver={e => {
                  const dragging = dragId ? items.find(i => i.id === dragId) : null;
                  if (!dragging || autoGroup || g.direction !== dragging.direction || g.id.startsWith("sys:")) return;
                  e.preventDefault();
                  if (!(dropAt && "groupId" in dropAt && dropAt.groupId === g.id)) setDropAt({ groupId: g.id });
                }}
                onDrop={e => {
                  e.preventDefault();
                  if (dragId && dropAt && "groupId" in dropAt && dropAt.groupId === g.id) moveLine(dragId, g.id, null, true);
                  setDragId(null); setDropAt(null);
                }}
                className={headBg + " border-b border-gray-200"
                  + (dropAt && "groupId" in dropAt && dropAt.groupId === g.id ? " outline outline-2 -outline-offset-2 outline-black" : "")}>
                <td style={{ position: "sticky", left: 0, width: frozenLeft(TOTAL_IDX), zIndex: 2 }} colSpan={TOTAL_IDX} className={headBg + " px-2 py-1"}>
                  <button type="button" onClick={() => toggleGroup(g.id, g.system_key)} aria-expanded={open}
                    className="text-xs font-bold text-black hover:underline">
                    {open ? "▼" : "▶"} {g.name}{" "}
                    {autoGroup && <span className="ml-1 px-1 rounded bg-white border border-amber-300 text-[10px] font-semibold text-amber-900">자동</span>}{" "}
                    <span className="font-normal text-gray-600">
                      {purchase ? `거래처 ${rows.length}곳 · 주문·입고에서 들어옴 (입고·미송·에누리)`
                        : labor ? `${rows.length}줄 · 외주용역비 탭 지급이 송금일 칸으로 들어옴`
                        : `${rows.length}줄 · 직접 입력`}
                    </span>
                  </button>
                </td>
                <td style={frozenStyle(TOTAL_IDX)} className={headBg + " text-right px-2 font-bold text-black"}>
                  {formatComma(days.reduce((s, d) => s + groupDayTotal(rows, d), 0))}
                </td>
                {days.map(d => {
                  const t = groupDayTotal(rows, d);
                  return (
                    <td key={d} style={{ width: DAY_W, minWidth: DAY_W }}
                      className="border-l border-gray-200 text-right px-1 font-medium text-black">
                      {t ? formatComma(t) : ""}
                    </td>
                  );
                })}
                <td></td>
              </tr>
              {open && rows.map(renderItemRow)}
              {open && !autoGroup && renderAddRowsButton(g)}
            </Fragment>
          );
        })}
      </>
    );
  }

  function renderAddRowsButton(g: CashGroup) {
    return (
      <tr>
        <td colSpan={COLS.length + days.length + 1} className="px-2 py-1.5 bg-white">
          {/* 옆으로 넘겨도 버튼이 왼쪽에 붙어 보이게 (sticky) */}
          <div className="sticky left-2 z-[1] inline-flex items-center gap-2">
            <button type="button" onClick={() => handleAddRows(g)} disabled={addingRows === g.id} className={styles.btnSmallGhost}>
              {addingRows === g.id ? "추가 중…" : `+ ${g.name} 5줄 추가`}
            </button>
            {addRowsErr && <span className="text-xs text-red-600">{addRowsErr}</span>}
          </div>
        </td>
      </tr>
    );
  }

  return (
    <div>
      {/* 한 줄 바 — 왼쪽: 통장 선택 · 가운데: ‹ 년월 › [오늘] · 오른쪽: 거래처 관리 · 잔액 설정(거의 처음 한 번) */}
      <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 mb-3 pb-2 border-b border-gray-200">
        <div className="flex items-center gap-1.5 min-w-0">
          <select value={bankId ?? ""} onChange={e => setBankId(e.target.value)} disabled={banks.length === 0}
            title="통장마다 표가 따로 (줄·기준잔액·확정)"
            className={styles.inputSm + " max-w-[260px] font-medium"}>
            {banks.map(b => (
              <option key={b.id} value={b.id}>
                {b.name}{b.account_number ? ` ${b.account_number}` : ""}{b.is_default ? " (기본)" : ""}
              </option>
            ))}
          </select>
          {!bankForm && (
            <button type="button" onClick={() => setBankForm({ name: "", bank: "", number: "" })}
              disabled={!!bankErr} className={styles.btnSmallGhost + " whitespace-nowrap disabled:opacity-30"}>+ 통장</button>
          )}
          {bankErr && <span className="text-xs text-red-600" title={bankErr}>통장 못 불러옴</span>}
        </div>
        <div className="flex items-center gap-2"
          title="방향키로 칸 이동 · 칸에 들어가면 숫자 전체 선택(그대로 치면 덮어씀) · F2 = 칸 안에서 고치기">
          <button type="button" className={styles.btnSmallGhost} onClick={() => onAnchorChange(a => new Date(a.getFullYear(), a.getMonth() - 1, 1))} aria-label="이전 달">‹</button>
          <div className="text-base font-bold text-black w-28 text-center">{label}</div>
          <button type="button" className={styles.btnSmallGhost} onClick={() => onAnchorChange(a => new Date(a.getFullYear(), a.getMonth() + 1, 1))} aria-label="다음 달">›</button>
          <button type="button" className={styles.btnSmall} onClick={goToday} title="이번 달로 가서 오늘 날짜 칸을 보여줌">오늘</button>
        </div>
        <div className="flex items-center justify-end gap-2">
          <button type="button" onClick={() => setCpPanelOpen(o => !o)} className="text-xs text-gray-500 hover:text-black underline underline-offset-2">거래처 관리</button>
          <span className="text-xs text-gray-300">·</span>
          <button type="button" onClick={() => setAnchorForm(o => !o)} className="text-xs text-gray-400 hover:text-gray-700 underline underline-offset-2">잔액 설정</button>
        </div>
      </div>
      {bankForm && (
        <div className={styles.cardSm + " mb-3 flex items-center gap-1.5"}>
          <span className="text-xs text-gray-600">통장 추가</span>
          <input autoFocus placeholder="통장 이름 (예: 신한 추가)" value={bankForm.name} onChange={e => setBankForm({ ...bankForm, name: e.target.value })} className={styles.inputSm + " w-40"} />
          <input placeholder="은행" value={bankForm.bank} onChange={e => setBankForm({ ...bankForm, bank: e.target.value })} className={styles.inputSm + " w-24"} />
          <input placeholder="계좌번호" value={bankForm.number} onChange={e => setBankForm({ ...bankForm, number: e.target.value })} className={styles.inputSm + " w-40"} />
          <button type="button" onClick={handleAddBank} className={styles.btnSmall}>추가</button>
          <button type="button" onClick={() => setBankForm(null)} className={styles.btnSmallGhost}>취소</button>
        </div>
      )}
      {anchorForm && (
        <div className={styles.cardSm + " mb-3 flex items-center gap-2"}>
          <span className="text-xs text-gray-500">이 날짜의</span>
          <input type="date" value={anchorDate} onChange={e => setAnchorDate(e.target.value)} className={styles.inputSm} />
          <span className="text-xs text-gray-500">실제 통장 잔액</span>
          <input value={formatComma(anchorAmount)} onChange={e => setAnchorAmount(parseDigits(e.target.value))} className={styles.inputSm + " text-right w-32"} placeholder="금액" />
          <button type="button" onClick={handleSaveAnchor} className={styles.btnPrimary}>저장</button>
          <span className="text-xs text-gray-400">이후 모든 달의 기초/기말잔액이 이 기준으로 재계산돼요</span>
          <span className="mx-2 h-5 border-l border-gray-200" />
          <span className="text-xs text-gray-600" title="이 날 이후 입고만 회계 상품매입에 자동으로 들어갑니다. 1/1 베타 종료 때 2027-01-01 로">입고 자동 기입 시작일</span>
          <input type="date" value={syncFrom} onChange={e => setSyncFrom(e.target.value)}
            onBlur={async e => {
              if (!e.target.value) return;
              const err = await setPurchaseSyncFrom(tenantId, e.target.value);
              setExcelMsg(err ? { text: `시작일 저장 실패: ${err}`, error: true } : { text: `입고 자동 기입 시작일: ${e.target.value} (그 전 입고는 회계에 안 들어감)` });
            }}
            className={styles.inputSm} />
        </div>
      )}
      {cpPanelOpen && (
        <CounterpartyManagerPanel counterparties={counterparties} places={places}
          saveCounterpartyMaster={saveCounterpartyMaster} saveRoundDown={saveRoundDown} handleRemoveCounterparty={handleRemoveCounterparty} />
      )}
      {purchaseCell && purchaseCell.item.counterparty_id && (
        <PurchaseCellPanel
          cpId={purchaseCell.item.counterparty_id}
          cpName={purchaseCell.item.counterparty?.name ?? "거래처"}
          payOn={isoOf(purchaseCell.day)}
          cellAmount={Number(cellValues[`${purchaseCell.item.id}:${purchaseCell.day}`] || 0)}
          closed={closedDays.has(purchaseCell.day)}
          onClose={() => setPurchaseCell(null)}
          onChanged={refreshCells}
        />
      )}
      {autoCell && autoCell.item.counterparty_id && autoCell.item.kind && autoCell.item.kind !== "purchase" && (
        <AutoCellPanel
          kind={autoCell.item.kind}
          cpId={autoCell.item.counterparty_id}
          cpName={autoCell.item.counterparty?.name ?? "거래처"}
          payOn={isoOf(autoCell.day)}
          cellAmount={Number(cellValues[`${autoCell.item.id}:${autoCell.day}`] || 0)}
          closed={closedDays.has(autoCell.day)}
          onClose={() => setAutoCell(null)}
          onChanged={refreshCells}
          onOpenSource={onOpenOutsourcing ? () => { setAutoCell(null); onOpenOutsourcing(); } : undefined}
        />
      )}
      {postponeDay && (
        <div className={styles.cardSm + " mb-3 flex flex-wrap items-center gap-2 border-amber-300 bg-amber-50"}>
          <span className="text-sm text-black">
            <b>{label.replace(/^\d+년 /, "")} {postponeDay.day}일</b> 상품매입 거래처 전부 (
            {formatComma(purchaseDayTotal(postponeDay.day))}원) →
          </span>
          <input type="date" value={postponeDay.to} min={isoOf(postponeDay.day)}
            onChange={e => setPostponeDay({ ...postponeDay, to: e.target.value })} className={styles.inputSm} />
          <button type="button" onClick={handlePostponeDay} disabled={postponing} className={styles.btnPrimary}>
            {postponing ? "옮기는 중…" : "전부 미루기"}
          </button>
          <button type="button" onClick={() => setPostponeDay(null)} className={styles.btnSmallGhost}>취소</button>
          <span className="text-xs text-gray-600">받는 날 칸에 거래처마다 더해져요 (부가세·끝전은 영수증별 그대로). 확정된 날은 못 옮겨요.</span>
        </div>
      )}
      {excelMsg && (
        <div className={(excelMsg.error ? styles.msgWarn : styles.msgOk) + " mb-3 flex items-start gap-2"}>
          <span className="flex-1">{excelMsg.text}</span>
          <button type="button" onClick={() => setExcelMsg(null)} className="text-gray-500 hover:text-black">닫기</button>
        </div>
      )}
      {(tableErr || summaryErr) && (
        <div className={styles.msgError + " mb-3"}>
          불러오기 실패 — 표의 숫자·잔액이 틀릴 수 있어요. 새로고침해 보세요. ({tableErr ?? summaryErr})
        </div>
      )}
      {!tableErr && !summaryErr && openingBalance === null && (
        <div className={styles.msgWarn + " mb-3"}>통장 기준잔액이 아직 설정 안 됐어요 — 위에서 아무 날짜의 실제 통장 잔액을 한 번 입력해주세요. 그래야 기초/기말잔액이 표시돼요.</div>
      )}

      {loading ? (
        <div className="text-xs text-gray-400">불러오는 중…</div>
      ) : (
        <>
        <div ref={topBarRef} onScroll={() => syncScroll("top")} aria-hidden
          className="overflow-x-auto overflow-y-hidden h-4 mb-0.5" title="옆으로 넘기기 (아래 스크롤바와 같이 움직임)">
          <div style={{ width: tableW, height: 1 }} />
        </div>
        <div ref={scrollBoxRef} onScroll={() => syncScroll("box")} className="overflow-auto border border-gray-200 rounded-lg"
          style={{ maxHeight: boxMaxH ?? "calc(100vh - 150px)", scrollPaddingLeft: FROZEN_W + 4, scrollPaddingTop: 70 }}>

          <table className="text-xs border-collapse">
            <thead>
              <tr className="bg-gray-50">
                {COLS.map((c, i) => (
                  <th key={c.key} style={{ ...frozenStyle(i), top: 0, zIndex: 4 }} className={(i === 0 ? styles.thLeft : styles.th) + " bg-gray-50"}>
                    {c.label}
                    {c.key === "name" && (
                      <button type="button" onClick={toggleBankCols}
                        title={showBankCols ? "예금주·은행·계좌번호 접기" : "예금주·은행·계좌번호 펼치기"}
                        className="ml-1 px-1 leading-4 rounded border border-gray-400 text-gray-700 bg-white hover:bg-gray-100">
                        {showBankCols ? "−" : "+"}
                      </button>
                    )}
                  </th>
                ))}
                {days.map(d => (
                  <th key={d} id={`cmday-${d}`} style={{ width: DAY_W, minWidth: DAY_W, position: "sticky", top: 0, zIndex: 3 }}
                    className={styles.th + " border-l border-gray-200 " + (d === todayDay ? "bg-amber-100" : "bg-gray-50")}>
                    {/* 요일은 날짜에서 바로 계산 — 어느 해·달이든 자동 (월~금 검정, 토·일 빨강) */}
                    <div className={weekdayOf(d) === 0 || weekdayOf(d) === 6 ? "text-red-600" : "text-black"}>
                      {d} <span className="font-normal">{"일월화수목금토"[weekdayOf(d)]}</span>
                    </div>
                    <div className="flex flex-col items-center gap-0.5 mt-0.5">
                      <button type="button" onClick={() => handleExcel(d)} disabled={purchaseDayTotal(d) <= 0}
                        title={`${d}일 상품매입 칸 그대로 국민은행 대량이체 엑셀 (확정과 상관없음)`}
                        className="w-12 text-[10px] leading-4 rounded border border-emerald-600 text-emerald-700 bg-white hover:bg-emerald-50 disabled:opacity-25 disabled:cursor-not-allowed">
                        엑셀
                      </button>
                      {purchaseDayTotal(d) > 0 && !closedDays.has(d) && (
                        <button type="button" onClick={() => openPostponeDay(d)}
                          title={`${d}일 상품매입을 거래처 전부 다른 날로 (그날 칸에 더해짐)`}
                          className="w-12 text-[10px] leading-4 rounded border border-amber-600 text-amber-800 bg-white hover:bg-amber-50">
                          미루기
                        </button>
                      )}
                      <button type="button" onClick={() => toggleDayClose(d)}
                        title={closedDays.has(d) ? "확정됨 — 누르면 풀림 (풀어야 칸을 고칠 수 있음)" : "통장과 맞췄으면 확정 — 그날 칸 전부 잠김"}
                        className={"w-12 text-[10px] leading-4 rounded border " + (closedDays.has(d)
                          ? "border-gray-700 bg-gray-700 text-white hover:bg-gray-600"
                          : "border-gray-400 bg-white text-gray-700 hover:bg-gray-50")}>
                        {closedDays.has(d) ? "✓확정" : "확정"}
                      </button>
                    </div>
                  </th>
                ))}
                <th className={styles.th + " w-6"}></th>
              </tr>
            </thead>
            <tbody>
              {/* 정산예정액 — 자유 입력 메모 줄(여러 개). 입금·출금·잔액·전표와 무관 (마이그 252·254). 기본 통장에만.
                  접으면 날짜별 합계 한 줄 */}
              {isDefaultBank && forecastLines.length > 0 && (
                <tr className="bg-sky-50 border-b border-sky-100">
                  <td style={{ position: "sticky", left: 0, width: frozenLeft(TOTAL_IDX), zIndex: 2 }} colSpan={TOTAL_IDX} className="bg-sky-50 px-2 py-1">
                    <button type="button" onClick={() => toggleGroup("forecast")} aria-expanded={isGroupOpen("forecast")}
                      className="text-xs font-bold text-sky-900 hover:underline">
                      {isGroupOpen("forecast") ? "▼" : "▶"} 정산예정액 <span className="font-normal text-gray-600">{forecastLines.length}줄 · 메모용, 잔액에 안 들어감</span>
                    </button>
                    {forecastErr && <span className="ml-2 text-[11px] text-red-600" title={forecastErr}>(저장 안 됨)</span>}
                  </td>
                  <td style={frozenStyle(TOTAL_IDX)} className="bg-sky-50 text-right px-2 font-bold text-sky-900">
                    {formatComma(days.reduce((s, d) => s + forecastDayTotal(d), 0))}
                  </td>
                  {days.map(d => (
                    <td key={d} style={{ width: DAY_W, minWidth: DAY_W }} className="border-l border-gray-200 text-right px-1 font-medium text-sky-900">
                      {forecastDayTotal(d) ? formatComma(forecastDayTotal(d)) : ""}
                    </td>
                  ))}
                  <td></td>
                </tr>
              )}
              {isDefaultBank && isGroupOpen("forecast") && forecastLines.map((line, idx) => (
                <tr key={line.id} className={"bg-sky-50" + (idx === forecastLines.length - 1 ? " border-b-2 border-gray-300" : " border-b border-sky-100")}>
                  <td style={{ position: "sticky", left: 0, width: frozenLeft(TOTAL_IDX), zIndex: 2 }} colSpan={TOTAL_IDX}
                    className="bg-sky-50 px-2 py-0.5">
                    <div className="flex items-center gap-1.5">
                      <button type="button" onClick={() => handleRemoveForecastLine(line)} title="이 줄 빼기" aria-label="이 줄 빼기"
                        className="inline-flex items-center justify-center w-6 h-6 rounded border border-gray-300 bg-white text-base leading-none text-gray-600 hover:border-red-500 hover:text-red-600 hover:bg-red-50">×</button>
                      <input id={`fc-title-${line.id}`} defaultValue={line.title}
                        onFocus={e => e.currentTarget.select()}
                        onBlur={e => handleRenameForecastLine(line, e.target.value)}
                        onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
                        className="w-48 px-1.5 py-0.5 text-xs font-medium text-sky-900 bg-white border border-sky-200 rounded focus:outline-none focus:ring-1 focus:ring-sky-500" />
                      {idx === forecastLines.length - 1 && (
                        <button type="button" onClick={handleAddForecastLine} title="정산예정 줄 추가"
                          className="px-1.5 leading-5 text-xs rounded border border-sky-400 text-sky-800 bg-white hover:bg-sky-100">+ 줄</button>
                      )}
                      {/* 안내·오류는 정산예정액 묶음 머리줄에 */}
                    </div>
                  </td>
                  <td style={frozenStyle(TOTAL_IDX)} className="bg-sky-50 text-right px-2 font-bold text-sky-900">
                    {formatComma(days.reduce((s, d) => s + Number(forecasts[`${line.id}:${d}`] || 0), 0))}
                  </td>
                  {days.map(d => {
                    const k = `${line.id}:${d}`;
                    return (
                      <td key={d} style={{ width: DAY_W, minWidth: DAY_W }} className="border-l border-gray-200 p-0.5">
                        <input value={formatComma(forecasts[k] ?? "")}
                          onFocus={e => e.currentTarget.select()}
                          onChange={e => setForecasts(prev => ({ ...prev, [k]: parseSignedDigits(e.target.value) }))}
                          onBlur={() => saveForecast(line.id, d)}
                          onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
                          className={styles.gridInput + " text-right"} />
                      </td>
                    );
                  })}
                  <td></td>
                </tr>
              ))}
              {isDefaultBank && forecastLines.length === 0 && (
                <tr className="bg-sky-50 border-b-2 border-gray-300">
                  <td style={{ position: "sticky", left: 0, width: frozenLeft(TOTAL_IDX), zIndex: 2 }} colSpan={TOTAL_IDX} className="bg-sky-50 px-2 py-1">
                    <button type="button" onClick={handleAddForecastLine} disabled={!!forecastErr}
                      className="px-1.5 leading-5 text-xs rounded border border-sky-400 text-sky-800 bg-white hover:bg-sky-100 disabled:opacity-40">+ 정산예정 줄</button>
                    {forecastErr && <span className="ml-2 text-[11px] text-red-600" title={forecastErr}>SQL 254 적용 필요</span>}
                  </td>
                  <td colSpan={days.length + 2}></td>
                </tr>
              )}

              <tr className="bg-gray-50 border-b-2 border-gray-300">

                <td style={{ position: "sticky", left: 0, width: frozenLeft(TOTAL_IDX), zIndex: 2 }} colSpan={TOTAL_IDX}
                  className="bg-gray-50 px-2 py-1 font-medium text-gray-600">기초잔액</td>
                <td style={frozenStyle(TOTAL_IDX)} className="bg-gray-50 text-right px-2 font-bold text-black">
                  {openingBalance !== null ? formatComma(openingBalance) : "-"}
                </td>
                {days.map(d => (
                  <td key={d} style={{ width: DAY_W, minWidth: DAY_W }} className="border-l border-gray-200 text-right px-1 text-gray-500">
                    {dailyOpeningFor(d) !== null ? formatComma(dailyOpeningFor(d) as number) : ""}
                  </td>
                ))}
                <td></td>
              </tr>

              {renderSection("in")}
              {renderSection("out")}


              <tr className="bg-gray-50 border-t-2 border-gray-300">
                <td style={{ position: "sticky", left: 0, width: frozenLeft(TOTAL_IDX), zIndex: 2 }} colSpan={TOTAL_IDX}
                  className="bg-gray-50 px-2 py-1 font-bold text-black">순증감</td>
                <td style={frozenStyle(TOTAL_IDX)} className={"bg-gray-50 text-right px-2 font-bold " + (grand("in") - grand("out") >= 0 ? "text-black" : "text-red-600")}>
                  {formatComma(grand("in") - grand("out"))}
                </td>
                {days.map(d => {
                  const v = dayTotal(d, "in") - dayTotal(d, "out");
                  return <td key={d} style={{ width: DAY_W, minWidth: DAY_W }} className={"border-l border-gray-200 text-right px-1 " + (v >= 0 ? "text-black" : "text-red-600")}>{formatComma(v)}</td>;
                })}
                <td></td>
              </tr>

              <tr className="bg-gray-50 border-t-2 border-gray-300">
                <td style={{ position: "sticky", left: 0, width: frozenLeft(TOTAL_IDX), zIndex: 2 }} colSpan={TOTAL_IDX}
                  className="bg-gray-50 px-2 py-1 font-medium text-gray-600">기말잔액</td>
                <td style={frozenStyle(TOTAL_IDX)} className="bg-gray-50 text-right px-2 font-bold text-black">
                  {monthEndClosing !== null ? formatComma(monthEndClosing) : "-"}
                </td>
                {days.map(d => (
                  <td key={d} style={{ width: DAY_W, minWidth: DAY_W }} className="border-l border-gray-200 text-right px-1 text-gray-500">
                    {dailyClosing[d] !== undefined ? formatComma(dailyClosing[d]) : ""}
                  </td>
                ))}
                <td></td>
              </tr>
            </tbody>
          </table>
        </div>
        </>
      )}
    </div>
  );
}
