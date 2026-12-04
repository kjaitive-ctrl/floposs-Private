"use client";

// 입출금 매트릭스 — 거래처=세로 행, 날짜=가로 열, 입금/출금 위아래 섹션.
// 셀 하나 = 통장에 찍힌 실제 숫자 그대로(부가세/원천징수 분해 없음).
// DB 트리거가 뒤에서 단순 2줄 전표(현금↔해당계정)를 자동 생성 — 실제
// 분개(후처리)는 전표 화면(다음 라운드)에서. 행은 "+5줄 추가"로 빈 채
// 만들고 그 자리에서 적요/거래처/계정을 채움(Enter 트리거 없음 — 한글
// IME 이슈 회피) + 월 무관 영속(이월). 마이그 225.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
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
  loadCashBalanceAnchor, setCashBalanceAnchor, loadNetCashDelta, checkAccountingReady, monthRange,
  loadPurchaseCalc, loadCounterpartyPlaces, type CounterpartyPlace, loadCashForecasts, setCashForecast,
  type ForecastLine, loadForecastLines, addForecastLine, updateForecastLine,
  type BankAccount, loadBankAccounts, createBankAccount, loadDayCloses, setDayClosed,
} from "@/lib/accounting";
import { todayKst } from "@/lib/kst";

// 관리(삭제 등 행 액션)를 맨 왼쪽에 — 날짜열까지 스크롤 안 해도 바로 지울 수 있게.
// 적요(거래 성격)는 그다음 — 거래처보다 "무엇 때문인지"를 먼저 입력.
// 부가세는 계정 바로 다음 — 이 행에서 나가는 전표가 3줄(공급가/세액)로
// 쪼개질지를 정하는 태그라 계정과 붙어있는 게 자연스러움.
const FROZEN = [
  { key: "action", label: "관리", width: 40 },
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
}

export default function CashMatrix({ tenantId, anchor, onAnchorChange }: Props) {
  const { fromIso, toIso, label, days } = monthRange(anchor);
  // 왼쪽 고정 칸 — 지금 보이는 칸 기준으로 위치 계산
  const [showBankCols, setShowBankCols] = useState(() => typeof window !== "undefined" && localStorage.getItem("cm-show-bank") === "1");
  const COLS = showBankCols ? FROZEN : FROZEN.filter(c => !BANK_COLS.includes(c.key));
  const TOTAL_IDX = COLS.length - 1;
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
  });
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
  const [addingRows, setAddingRows] = useState<"in" | "out" | "purchase" | null>(null);
  const [addRowsErr, setAddRowsErr] = useState<string | null>(null);
  const [openingBalance, setOpeningBalance] = useState<number | null>(null);
  const [anchorForm, setAnchorForm] = useState(false);
  const [anchorDate, setAnchorDate] = useState(() => todayKst());
  const [anchorAmount, setAnchorAmount] = useState("");
  const [tableErr, setTableErr] = useState<string | null>(null);
  const [cpPanelOpen, setCpPanelOpen] = useState(false);
  const [cpOnlyNoAccount, setCpOnlyNoAccount] = useState(false);
  // 상품매입(마이그 251) — 입고로 계산된 금액, 거래처 호수, 묶음 펼침
  const [calc, setCalc] = useState<Map<string, number>>(new Map());
  const [places, setPlaces] = useState<Map<string, CounterpartyPlace>>(new Map());
  // 출금 묶음 펼침 — 상품매입 / 판관비. 마지막 상태를 이 브라우저에 기억
  const [purchaseOpen, setPurchaseOpenState] = useState(() => typeof window !== "undefined" && localStorage.getItem("cm-open-purchase") === "1");
  const [expenseOpen, setExpenseOpenState] = useState(() => typeof window === "undefined" || localStorage.getItem("cm-open-expense") !== "0");
  function setPurchaseOpen(updater: (o: boolean) => boolean) {
    setPurchaseOpenState(o => { const v = updater(o); localStorage.setItem("cm-open-purchase", v ? "1" : "0"); return v; });
  }
  function setExpenseOpen(updater: (o: boolean) => boolean) {
    setExpenseOpenState(o => { const v = updater(o); localStorage.setItem("cm-open-expense", v ? "1" : "0"); return v; });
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
  const [storeName, setStoreName] = useState("");
  const [excelMsg, setExcelMsg] = useState<{ text: string; error?: boolean } | null>(null);

  const itemsRef = useRef<CashLineItem[]>([]);
  useEffect(() => { itemsRef.current = items; }, [items]);
  const anchorRef = useRef(anchor);
  useEffect(() => { anchorRef.current = anchor; }, [anchor]);
  const cellValuesRef = useRef(cellValues);
  useEffect(() => { cellValuesRef.current = cellValues; }, [cellValues]);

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

  const loadAll = useCallback(async () => {
    if (!bankId) return;
    setLoading(true);
    const probe = await checkAccountingReady();
    setTableErr(probe);
    if (probe) { setLoading(false); return; }
    const [accs, cps, list, cells, balAnchor, calcMap, tenantRes, fc, fcLines, closes] = await Promise.all([
      loadAccounts(tenantId),
      loadCounterparties(tenantId),
      loadCashLineItems(tenantId, bankId),
      loadCashEntries(tenantId, fromIso, toIso),
      loadCashBalanceAnchor(bankId),
      loadPurchaseCalc(tenantId, fromIso, toIso),
      supabase.from("tenants").select("store_name, company_name").eq("id", tenantId).maybeSingle(),
      loadCashForecasts(tenantId, fromIso, toIso),
      loadForecastLines(tenantId),
      loadDayCloses(bankId, fromIso, toIso),
    ]);
    setClosedDays(closes);
    setForecasts(Object.fromEntries(Array.from(fc.map, ([k, v]) => [k, String(v)])));
    setForecastErr(fc.error ?? fcLines.error);
    setForecastLines(fcLines.lines);
    setAccounts(accs);
    setCounterparties(cps);
    setItems(list);
    setCalc(calcMap);
    setStoreName(tenantRes.data?.store_name || tenantRes.data?.company_name || "");
    setPlaces(await loadCounterpartyPlaces(cps.map(c => c.retail_supplier_id ?? "").filter(Boolean)));
    const vals: Record<string, string> = {};
    for (const [key, amount] of cells) vals[key] = String(amount);
    setCellValues(vals);
    if (balAnchor) {
      const dayBefore = new Date(fromIso);
      dayBefore.setDate(dayBefore.getDate() - 1);
      const dayBeforeIso = dayBefore.toLocaleDateString("en-CA");
      // 기준잔액 = 그날 마감(그날 입출금까지 반영된) 통장 잔액.
      // 기준일이 이 달 시작 전이면 그 뒤 순증감을 더하고, 이 달 안·이후면 그 사이 순증감을 거꾸로 뺌.
      if (balAnchor.as_of_date > dayBeforeIso) {
        const delta = await loadNetCashDelta(tenantId, bankId, dayBeforeIso, balAnchor.as_of_date);
        setOpeningBalance(balAnchor.amount - delta);
      } else {
        const delta = await loadNetCashDelta(tenantId, bankId, balAnchor.as_of_date, dayBeforeIso);
        setOpeningBalance(balAnchor.amount + delta);
      }
    } else {
      setOpeningBalance(null);
    }
    setLoading(false);
  }, [tenantId, bankId, fromIso, toIso]);
  useEffect(() => { loadAll(); }, [loadAll]);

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
    const err = await setDayClosed(tenantId, bankId, dateForDay(d), closing);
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

  function dateForDay(day: number): string {
    const a = anchorRef.current;
    return `${a.getFullYear()}-${String(a.getMonth() + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  const { saveState, scheduleAutosave } = useRowAutosave({
    saveRow: async (key) => {
      const [itemId, dayStr] = key.split(":");
      if (!itemsRef.current.find(i => i.id === itemId)) return { ok: true };
      const amount = Number(parseSignedDigits(cellValuesRef.current[key] ?? "0") || "0");
      const ok = await setCashEntry(tenantId, itemId, dateForDay(Number(dayStr)), amount);
      return { ok };
    },
  });

  // 음수 허용 — 반제/환입처럼 그날 셀에 마이너스 금액을 넣어야 하는 경우.
  function updateCell(itemId: string, day: number, text: string) {
    const key = `${itemId}:${day}`;
    setCellValues(prev => ({ ...prev, [key]: parseSignedDigits(text) }));
    scheduleAutosave(key);
  }

  // 화면에 보이는 순서(입금 섹션 전체 → 출금 섹션 전체)와 반드시 일치해야 위/아래 화살표가 맞는 행으로 감.
  const navRows = useMemo(() => [
    ...items.filter(i => i.direction === "in"),
    ...(purchaseOpen ? items.filter(i => i.direction === "out" && i.kind === "purchase") : []),
    ...(expenseOpen ? items.filter(i => i.direction === "out" && i.kind !== "purchase") : []),
  ].map(i => ({ _key: i.id })), [items, purchaseOpen, expenseOpen]);
  const rowsRefForNav = useRef(navRows);
  useEffect(() => { rowsRefForNav.current = navRows; }, [navRows]);
  const handleNav = useCellNavigation({ rowsRef: rowsRefForNav, cellIdPrefix: "cmcell" });

  function patchItemLocal(id: string, patch: Partial<CashLineItem>) {
    setItems(prev => prev.map(i => i.id === id ? { ...i, ...patch } : i));
  }

  function saveAccountForItem(item: CashLineItem, accountId: string, accountName: string) {
    const acc = accounts.find(a => a.id === accountId);
    patchItemLocal(item.id, { account_id: accountId, account: acc ? { code: acc.code, name: acc.name, gubun: acc.gubun } : { code: 0, name: accountName, gubun: "판관비" } });
    updateCashLineItem(item.id, { account_id: accountId });
  }

  function saveCounterpartyForItem(item: CashLineItem, cpId: string, cpName: string) {
    if (!cpId) { // 지우고 나간 경우 — 실제로 연결 해제(저장)
      patchItemLocal(item.id, { counterparty_id: null, counterparty: null });
      updateCashLineItem(item.id, { counterparty_id: null });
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
    patchItemLocal(item.id, { counterparty_id: cpId, counterparty: cp ?? { id: cpId, name: cpName, account_holder: null, bank_name: null, account_number: null, memo: null } });

    updateCashLineItem(item.id, { counterparty_id: cpId });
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
    updateCashLineItem(item.id, { [field]: value || null });
  }

  function saveVatType(item: CashLineItem, value: string) {
    const vat_type = (value || null) as VatType | null;
    patchItemLocal(item.id, { vat_type });
    updateCashLineItem(item.id, { vat_type });
  }

  async function handleRemoveItem(item: CashLineItem) {
    if (!confirm(`"${item.memo || item.counterparty?.name || "(이름 없음)"}" 행을 목록에서 지울까요? 이미 입력된 지난 달 숫자는 그대로 남아요.`)) return;
    await deactivateCashLineItem(item.id);
    setItems(prev => prev.filter(i => i.id !== item.id));
  }

  // 10원 미만 버림 — 바꾸면 DB 가 이 거래처 상품매입 계산 금액을 다시 맞춤(손으로 고친 칸은 그대로)
  async function saveRoundDown(cp: Counterparty, on: boolean) {
    setCounterparties(prev => prev.map(c => c.id === cp.id ? { ...c, round_down_10: on } : c));
    const err = await updateCounterparty(cp.id, { round_down_10: on });
    if (err) { setExcelMsg({ text: `10원 버림 저장 실패: ${err}`, error: true }); return; }
    loadAll();
  }

  function saveCounterpartyMaster(cp: Counterparty, field: "name" | "account_holder" | "bank_name" | "account_number" | "phone" | "memo", value: string) {
    const patch = { [field]: value || null };
    setCounterparties(prev => prev.map(c => c.id === cp.id ? { ...c, ...patch } : c));
    // 이미 이 거래처를 물고 있는 행들도 화면에 바로 반영
    setItems(prev => prev.map(i => i.counterparty?.id === cp.id ? { ...i, counterparty: { ...i.counterparty!, ...patch } } : i));
    updateCounterparty(cp.id, patch);
  }

  async function handleRemoveCounterparty(cp: Counterparty) {
    if (!confirm(`"${cp.name}" 거래처를 목록에서 지울까요? 이미 연결된 행의 숫자는 그대로 남아요.`)) return;
    await deactivateCounterparty(cp.id);
    setCounterparties(prev => prev.filter(c => c.id !== cp.id));
  }

  // 빈 행 5개를 한 번에 만들고, 그 자리에서 적요/거래처/계정을 채워 넣는 방식.
  // 상품매입 묶음의 줄 추가는 처음부터 상품매입 줄(재고자산·과세)로 만들고 거래처 칸으로 바로 이동
  async function handleAddRows(target: "in" | "out" | "purchase") {
    setAddingRows(target);
    setAddRowsErr(null);
    const stock = accounts.find(a => a.name === "재고자산");
    const { items: created, error } = target === "purchase"
      ? await addBlankLineItems(tenantId, "out", 3, { kind: "purchase", account_id: stock?.id ?? null, vat_type: "과세", memo: "상품매입", bank_account_id: bankId ?? undefined })
      : await addBlankLineItems(tenantId, target, 5, bankId ? { bank_account_id: bankId } : undefined);
    setAddingRows(null);
    if (error) { setAddRowsErr(error); return; }
    if (created.length === 0) { setAddRowsErr("알 수 없는 이유로 생성되지 않았어요."); return; }
    const account = target === "purchase" && stock ? { code: stock.code, name: stock.name, gubun: stock.gubun } : null;
    setItems(prev => [...prev, ...created.map(c => ({ ...c, account, counterparty: null }))]);
    if (target === "purchase") setPurchaseOpen(() => true);
    setTimeout(() => document.getElementById(`cmcell-${created[0].id}-${target === "purchase" ? "name" : "memo"}`)?.focus(), 50);
  }

  const rowTotal = (itemId: string) => days.reduce((s, d) => s + Number(cellValues[`${itemId}:${d}`] || 0), 0);
  const dayTotal = (day: number, direction: "in" | "out") =>
    items.filter(i => i.direction === direction).reduce((s, i) => s + Number(cellValues[`${i.id}:${day}`] || 0), 0);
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

  const inItems = items.filter(i => i.direction === "in");
  const outItems = items.filter(i => i.direction === "out" && i.kind !== "purchase");
  const purchaseItems = items
    .filter(i => i.direction === "out" && i.kind === "purchase")
    .sort((a, b) => (a.counterparty?.name ?? "").localeCompare(b.counterparty?.name ?? "", "ko"));
  const purchaseDayTotal = (d: number) => purchaseItems.reduce((s, i) => s + Number(cellValues[`${i.id}:${d}`] || 0), 0);
  // 칸 금액이 입고로 계산된 금액과 다른지 (사장이 옮기거나 차감한 칸)
  function purchaseDiff(itemId: string, d: number): number | null {
    const key = `${itemId}:${d}`;
    const expected = calc.get(key) ?? 0;
    const actual = Number(cellValues[key] || 0);
    return expected === actual ? null : expected;
  }
  const purchaseDayHasDiff = (d: number) => purchaseItems.some(i => purchaseDiff(i.id, d) !== null);
  const expenseDayTotal = (d: number) => outItems.reduce((s, i) => s + Number(cellValues[`${i.id}:${d}`] || 0), 0);

  async function saveForecast(lineId: string, d: number) {
    const amount = Number(parseSignedDigits(forecasts[`${lineId}:${d}`] ?? "") || "0");
    const err = await setCashForecast(tenantId, lineId, dateForDay(d), amount);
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

  // 날짜 위 [엑셀] — 그날 상품매입 칸 그대로 국민은행 대량이체 파일. 아무것도 확정·기록하지 않음.
  function handleExcel(d: number) {
    const rows: TransferRow[] = [];
    const skipped: string[] = [];
    for (const item of purchaseItems) {
      const amount = Number(cellValues[`${item.id}:${d}`] || 0);
      if (amount <= 0) continue;
      const cp = item.counterparty;
      const code = cp?.bank_name ? bankCode(cp.bank_name) : null;
      if (!cp || !code || !cp.account_number || !cp.account_holder) {
        skipped.push(`${cp?.name ?? "(거래처 없음)"} ${formatComma(amount)}원`);
        continue;
      }
      rows.push({ code, account: cp.account_number, amount, holder: cp.account_holder, receiverMemo: storeName, senderMemo: cp.name });
    }
    const date = dateForDay(d);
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

  function renderItemRow(item: CashLineItem) {
    return (
      <tr key={item.id} className={styles.tr}>
        <td style={frozenStyle("action")} className="bg-white border-b border-gray-100 text-center">
          <button type="button" onClick={() => handleRemoveItem(item)} title="이 행 삭제" aria-label="이 행 삭제"
            className="inline-flex items-center justify-center w-6 h-6 rounded border border-gray-300 bg-white text-base leading-none text-gray-600 hover:border-red-500 hover:text-red-600 hover:bg-red-50">×</button>
        </td>
        <td style={frozenStyle("memo")} className="bg-white border-b border-gray-100 px-1">
          {item.kind === "purchase" ? (
            // 상품매입 줄 — 적요 대신 도매 호수 (입고로 자동 기입되는 줄)
            <div className="px-2 text-[11px] text-gray-600 truncate"
              title={item.counterparty?.retail_supplier_id ? places.get(item.counterparty.retail_supplier_id)?.label : "호수 연결 없음"}>
              {(item.counterparty?.retail_supplier_id && places.get(item.counterparty.retail_supplier_id)?.label) || "상품매입"}
            </div>
          ) : (
            <input
              id={`cmcell-${item.id}-memo`}
              defaultValue={item.memo ?? ""} placeholder="적요(거래 성격)"
              onBlur={e => saveTextField(item, "memo", e.target.value)}
              onKeyDown={e => handleNav(e, item.id, "memo")}
              className={styles.gridInput} />
          )}
        </td>
        <td style={frozenStyle("name")} className="bg-white border-b border-gray-100 px-1">
          <CounterpartyCombobox
            id={`cmcell-${item.id}-name`}
            tenantId={tenantId} counterparties={counterparties}
            value={item.counterparty?.name ?? ""}
            onTextChange={text => patchItemLocal(item.id, { counterparty: item.counterparty ? { ...item.counterparty, name: text } : { id: "", name: text, account_holder: null, bank_name: null, account_number: null, memo: null } })}
            onPick={(id, name) => saveCounterpartyForItem(item, id, name)}
            onCreated={cp => setCounterparties(prev => [...prev, cp])}
            onKeyDownNav={e => handleNav(e, item.id, "name")}
          />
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
          <AccountCombobox
            id={`cmcell-${item.id}-acct`}
            tenantId={tenantId} accounts={accounts} value={item.account?.name ?? ""}
            defaultGubunForNew={item.direction === "in" ? "매출" : "판관비"}
            onTextChange={text => patchItemLocal(item.id, { account: { code: item.account?.code ?? 0, name: text, gubun: item.account?.gubun ?? "판관비" } })}
            onPick={(id, name) => saveAccountForItem(item, id, name)}
            onCreated={acc => setAccounts(prev => [...prev, acc])}
            onKeyDownNav={e => handleNav(e, item.id, "acct")}
          />
        </td>
        <td style={frozenStyle("vat")} className="bg-white border-b border-gray-100 px-1">
          <select
            id={`cmcell-${item.id}-vat`}
            value={item.vat_type ?? ""}
            onChange={e => saveVatType(item, e.target.value)}
            className={styles.gridInput}
          >
            <option value="">-</option>
            {VAT_TYPES.map(v => <option key={v} value={v}>{v}</option>)}
          </select>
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
          // 상품매입 칸이 입고 금액과 다르면 주황 테두리 + 입고 금액 안내 (덮어쓰지 않음)
          const diff = item.kind === "purchase" ? purchaseDiff(item.id, d) : null;
          const locked = closedDays.has(d);
          return (
            <td key={d} style={{ width: DAY_W, minWidth: DAY_W }} className={"border-b border-l border-gray-100 p-0.5" + (locked ? " bg-gray-100" : "")}>
              <input
                id={`cmcell-${item.id}-${d}`}
                value={formatComma(cellValues[key] ?? "")}
                readOnly={locked}
                onChange={e => { if (!locked) updateCell(item.id, d, e.target.value); }}
                onFocus={e => { editingCellRef.current = null; e.currentTarget.select(); }}
                onKeyDown={e => handleDayKey(e, item.id, d)}
                title={[locked ? "확정된 날 — 고치려면 날짜 위 [확정]을 풀어 주세요" : "", diff !== null ? `입고 금액과 다름 — 입고로 계산된 금액 ${formatComma(diff)}원` : ""].filter(Boolean).join(" · ") || undefined}
                className={styles.gridInput + " text-right" + (locked ? " text-gray-600 cursor-not-allowed" : "") + (saveState[key] === "saving" ? " bg-gray-100" : saveState[key] === "error" ? " ring-1 ring-red-400" : diff !== null ? " ring-1 ring-orange-400 bg-orange-50" : "")}
              />
            </td>
          );
        })}
        <td className="border-b border-gray-100"></td>
      </tr>
    );
  }

  function renderAddRowsButton(direction: "in" | "out" | "purchase") {
    return (
      <tr>
        <td colSpan={COLS.length + days.length + 1} className="px-2 py-1.5 bg-white">
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => handleAddRows(direction)} disabled={addingRows === direction} className={styles.btnSmallGhost}>
              {addingRows === direction ? "추가 중…" : direction === "purchase" ? "+ 상품매입 3줄 추가" : "+ 5줄 추가"}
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
        </div>
      )}
      {cpPanelOpen && (
        <div className={styles.cardSm + " mb-3"}>
          <div className="flex items-center gap-3 mb-1">
            <div className={styles.sectionLabel}>거래처 관리 ({counterparties.length})</div>
            <label className="flex items-center gap-1 text-xs text-gray-700">
              <input type="checkbox" checked={cpOnlyNoAccount} onChange={e => setCpOnlyNoAccount(e.target.checked)} />
              계좌 정보 빠진 곳만 ({counterparties.filter(c => !c.account_number || !c.account_holder || !c.bank_name).length})
            </label>
            <span className="text-xs text-gray-500">이름만으로도 등록됩니다 (도매처가 아니어도). 주문서 거래처 칸에 새 이름을 적으면 여기 자동으로 생겨요.</span>
          </div>
          {counterparties.length === 0 ? (
            <div className="text-xs text-gray-400">아직 거래처가 없어요.</div>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr>
                  <th className={styles.thLeft}>이름</th>
                  <th className={styles.thLeft}>호수 (도매처)</th>
                  <th className={styles.th}>전화</th>
                  <th className={styles.th}>예금주</th>
                  <th className={styles.th}>은행</th>
                  <th className={styles.th}>계좌번호</th>
                  <th className={styles.th} title="상품매입 금액의 10원 미만 버림 (예: 27001 → 27000)">10원 버림</th>
                  <th className={styles.th}></th>
                </tr>
              </thead>
              <tbody>
                {counterparties
                  .filter(cp => !cpOnlyNoAccount || !cp.account_number || !cp.account_holder || !cp.bank_name)
                  .map(cp => {
                  const place = cp.retail_supplier_id ? places.get(cp.retail_supplier_id) : undefined;
                  const badBank = !!cp.bank_name && !bankCode(cp.bank_name);
                  return (
                  <tr key={cp.id} className={styles.tr}>
                    <td className={styles.tdText}>
                      <input defaultValue={cp.name} onBlur={e => saveCounterpartyMaster(cp, "name", e.target.value)} className={styles.gridInput} />
                    </td>
                    <td className={styles.tdText + " text-gray-600 whitespace-nowrap"}>{place?.label || <span className="text-gray-400">-</span>}</td>
                    <td className={styles.tdText}>
                      <input defaultValue={cp.phone ?? ""} placeholder={place?.phone ?? ""} onBlur={e => saveCounterpartyMaster(cp, "phone", e.target.value)} className={styles.gridInput} />
                    </td>
                    <td className={styles.tdText}>
                      <input defaultValue={cp.account_holder ?? ""} onBlur={e => saveCounterpartyMaster(cp, "account_holder", e.target.value)} className={styles.gridInput} />
                    </td>
                    <td className={styles.tdText}>
                      <input defaultValue={cp.bank_name ?? ""} onBlur={e => saveCounterpartyMaster(cp, "bank_name", e.target.value)}
                        title={badBank ? "은행 이름을 알아볼 수 없어 대량이체 엑셀에서 빠집니다 (예: 국민, 신한, 우리, 하나, 농협, 기업)" : undefined}
                        className={styles.gridInput + (badBank ? " ring-1 ring-red-400" : "")} />
                    </td>
                    <td className={styles.tdText}>
                      <input defaultValue={cp.account_number ?? ""} onBlur={e => saveCounterpartyMaster(cp, "account_number", e.target.value)} className={styles.gridInput} />
                    </td>
                    <td className={styles.tdCenter}>
                      <input type="checkbox" checked={!!cp.round_down_10} onChange={e => saveRoundDown(cp, e.target.checked)} />
                    </td>
                    <td className={styles.tdCenter}>
                      <button type="button" onClick={() => handleRemoveCounterparty(cp)} className="text-gray-400 hover:text-red-600">삭제</button>
                    </td>
                  </tr>
                  );
                })}

              </tbody>
            </table>
          )}
        </div>
      )}
      {excelMsg && (
        <div className={(excelMsg.error ? styles.msgWarn : styles.msgOk) + " mb-3 flex items-start gap-2"}>
          <span className="flex-1">{excelMsg.text}</span>
          <button type="button" onClick={() => setExcelMsg(null)} className="text-gray-500 hover:text-black">닫기</button>
        </div>
      )}
      {tableErr && (
        <div className={styles.msgError + " mb-3"}>
          회계 테이블에 접근할 수 없어요 — 마이그레이션(225)이 적용 안 됐을 수 있어요. 원본 에러: {tableErr}
        </div>
      )}
      {!tableErr && openingBalance === null && (
        <div className={styles.msgWarn + " mb-3"}>통장 기준잔액이 아직 설정 안 됐어요 — 위에서 아무 날짜의 실제 통장 잔액을 한 번 입력해주세요. 그래야 기초/기말잔액이 표시돼요.</div>
      )}

      {tableErr ? null : loading ? (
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
                    <div>{d}</div>
                    <div className="flex flex-col items-center gap-0.5 mt-0.5">
                      <button type="button" onClick={() => handleExcel(d)} disabled={purchaseDayTotal(d) <= 0}
                        title={`${d}일 상품매입 칸 그대로 국민은행 대량이체 엑셀 (확정과 상관없음)`}
                        className="w-12 text-[10px] leading-4 rounded border border-emerald-600 text-emerald-700 bg-white hover:bg-emerald-50 disabled:opacity-25 disabled:cursor-not-allowed">
                        엑셀
                      </button>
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
              {/* 정산예정액 — 자유 입력 메모 줄(여러 개). 입금·출금·잔액·전표와 무관 (마이그 252·254). 기본 통장에만 */}
              {isDefaultBank && forecastLines.map((line, idx) => (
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
                      {idx === 0 && <span className="text-[11px] text-gray-600">메모용 · 잔액에 안 들어감</span>}
                      {idx === 0 && forecastErr && <span className="text-[11px] text-red-600" title={forecastErr}>(저장 안 됨 — SQL 254 적용 필요)</span>}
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

              <tr className="bg-gray-50">
                <td style={{ position: "sticky", left: 0, width: frozenLeft(TOTAL_IDX) + COLS[TOTAL_IDX].width, zIndex: 2 }} colSpan={COLS.length}
                  className="bg-gray-50 px-2 py-1 text-sm font-bold text-green-700">입금</td>
                <td colSpan={days.length + 1}></td>
              </tr>
              {inItems.map(renderItemRow)}
              {renderAddRowsButton("in")}
              <tr className="border-t border-gray-200 bg-gray-50">
                <td style={{ position: "sticky", left: 0, width: frozenLeft(TOTAL_IDX), zIndex: 2 }} colSpan={TOTAL_IDX}
                  className="bg-gray-50 px-2 py-1 font-medium text-green-700">입금합계</td>
                <td style={frozenStyle(TOTAL_IDX)} className="bg-gray-50 text-right px-2 font-bold text-green-700">{formatComma(grand("in"))}</td>
                {days.map(d => <td key={d} style={{ width: DAY_W, minWidth: DAY_W }} className="border-l border-gray-200 text-right px-1 text-green-700">{formatComma(dayTotal(d, "in"))}</td>)}
                <td></td>
              </tr>

              <tr className="bg-gray-50 border-t-2 border-gray-300">
                <td style={{ position: "sticky", left: 0, width: frozenLeft(TOTAL_IDX) + COLS[TOTAL_IDX].width, zIndex: 2 }} colSpan={COLS.length}
                  className="bg-gray-50 px-2 py-1 text-sm font-bold text-red-700">출금</td>
                <td colSpan={days.length + 1}></td>
              </tr>
              {/* 상품매입 — 입고로 자동 기입(기본 통장). 평소엔 접어서 날짜별 합계 한 줄만 */}
              {(purchaseItems.length > 0 || isDefaultBank) && (
                <tr className="bg-amber-50/60 border-b border-gray-200">
                  <td style={{ position: "sticky", left: 0, width: frozenLeft(TOTAL_IDX), zIndex: 2 }} colSpan={TOTAL_IDX}
                    className="bg-amber-50 px-2 py-1">
                    <button type="button" onClick={() => setPurchaseOpen(o => !o)} aria-expanded={purchaseOpen}
                      className="text-xs font-bold text-black hover:underline">
                      {purchaseOpen ? "▼" : "▶"} 상품매입 <span className="font-normal text-gray-600">거래처 {purchaseItems.length}곳 · 입고하면 자동으로 쌓임</span>
                    </button>
                  </td>
                  <td style={frozenStyle(TOTAL_IDX)} className="bg-amber-50 text-right px-2 font-bold text-black">
                    {formatComma(days.reduce((s, d) => s + purchaseDayTotal(d), 0))}
                  </td>
                  {days.map(d => (
                    <td key={d} style={{ width: DAY_W, minWidth: DAY_W }}
                      title={purchaseDayHasDiff(d) ? "입고 금액과 다른 칸이 있음 — 펼쳐서 주황 칸 확인" : undefined}
                      className={"border-l border-gray-200 text-right px-1 font-medium " + (purchaseDayHasDiff(d) ? "text-orange-700" : "text-black")}>
                      {purchaseDayTotal(d) ? formatComma(purchaseDayTotal(d)) : ""}{purchaseDayHasDiff(d) ? " •" : ""}
                    </td>
                  ))}
                  <td></td>
                </tr>
              )}
              {purchaseOpen && purchaseItems.map(renderItemRow)}
              {purchaseOpen && renderAddRowsButton("purchase")}
              {/* 판관비 — 상품매입 말고 나머지 출금 줄 */}
              <tr className="bg-gray-50 border-b border-gray-200">
                <td style={{ position: "sticky", left: 0, width: frozenLeft(TOTAL_IDX), zIndex: 2 }} colSpan={TOTAL_IDX}
                  className="bg-gray-100 px-2 py-1">
                  <button type="button" onClick={() => setExpenseOpen(o => !o)} aria-expanded={expenseOpen}
                    className="text-xs font-bold text-black hover:underline">
                    {expenseOpen ? "▼" : "▶"} 판관비 <span className="font-normal text-gray-600">{outItems.length}줄</span>
                  </button>
                </td>
                <td style={frozenStyle(TOTAL_IDX)} className="bg-gray-100 text-right px-2 font-bold text-black">
                  {formatComma(days.reduce((s, d) => s + expenseDayTotal(d), 0))}
                </td>
                {days.map(d => (
                  <td key={d} style={{ width: DAY_W, minWidth: DAY_W }} className="border-l border-gray-200 text-right px-1 font-medium text-black">
                    {expenseDayTotal(d) ? formatComma(expenseDayTotal(d)) : ""}
                  </td>
                ))}
                <td></td>
              </tr>
              {expenseOpen && outItems.map(renderItemRow)}
              {expenseOpen && renderAddRowsButton("out")}
              <tr className="border-t border-gray-200 bg-gray-50">
                <td style={{ position: "sticky", left: 0, width: frozenLeft(TOTAL_IDX), zIndex: 2 }} colSpan={TOTAL_IDX}
                  className="bg-gray-50 px-2 py-1 font-medium text-red-700">출금합계</td>
                <td style={frozenStyle(TOTAL_IDX)} className="bg-gray-50 text-right px-2 font-bold text-red-700">{formatComma(grand("out"))}</td>
                {days.map(d => <td key={d} style={{ width: DAY_W, minWidth: DAY_W }} className="border-l border-gray-200 text-right px-1 text-red-700">{formatComma(dayTotal(d, "out"))}</td>)}
                <td></td>
              </tr>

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
