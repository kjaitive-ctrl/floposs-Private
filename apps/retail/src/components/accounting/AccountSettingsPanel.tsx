"use client";

// 설정 탭 — 계정과목(9분류) 관리. 표준 계정과목 시딩(이름 중복 시 건너뜀,
// 몇 번 눌러도 안전) + 이름/구분 인라인 수정 + 비활성화 + 직접 추가.
// 시스템계정(보통예금/부가세대급금/부가세예수금/재고자산)도 보이되 잠금 — 전표에 자동으로 잡히는 계정.
// 보통예금 아래에는 통장(국민 기본 등)이 세부로 붙음 (마이그 253·257). 마이그 230.
// 차감 대상(마이그 270): 고르면 원래 계정 바로 아래 "└ (−)"로 붙고, 전표에선 원래 계정 쪽에 마이너스로 적힘.
import { Fragment, useCallback, useEffect, useState } from "react";
import { styles } from "@/common/styles";
import {
  type Account, type Gubun, GUBUN_LIST, type BankAccount,
  loadAccounts, addAccount, updateAccount, deactivateAccount, seedStandardAccounts, loadBankAccounts,
} from "@/lib/accounting";

// 시스템 계정 설명 — 통장 내역을 전표로 옮길 때 자동으로 잡히는 쪽
const SYSTEM_NOTE: Record<string, string> = {
  cash: "통장 입출금의 한쪽은 항상 이 계정 (자동). 줄에서는 반대쪽 계정만 고름",
  vat_input: "과세 출금의 부가세 (자동)",
  vat_output: "과세 입금의 부가세 (자동)",
  inventory: "상품매입 줄의 계정 (자동)",
  depreciation_expense: "매월 말일 감가상각 전표의 비용 (자동, 감가상각 탭)",
  accumulated_depreciation: "매월 말일 감가상각 전표의 누계 (자동, 감가상각 탭)",
  withholding: "4대보험 본인분·소득세·지방세·3.3% 떼어 둔 돈 (자동). 세금 납부 출금 줄은 이 계정으로",
  accrued_payable: "줄 돈 — 4대보험 고지액·외주 실지급액 (자동). 4대보험·외주 송금 출금 줄은 이 계정으로",
  taxes_dues: "4대보험 회사분 중 국민연금 (자동)",
  welfare: "4대보험 회사분 중 건강·장기요양·고용·산재 (자동)",
  outsourcing_expense: "3.3% 프리랜서 지급 총액 (자동, 외주용역비 탭)",
  salaries: "급여 — 급여 탭 확정 시 말일 전표 (자동)",
  retirement_expense: "퇴직급여 — 근속 1년 지나면 달마다 (자동, 급여 탭)",
  retirement_liability: "퇴직급여충당부채 — 퇴직급여 쌓인 것 (자동)",
};

const GUBUN_ORDER: Gubun[] = ["유동자산", "비유동자산", "유동부채", "비유동부채", "자본", "매출", "매출원가", "판관비", "영업외손익"];

export default function AccountSettingsPanel({ tenantId }: { tenantId: string }) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [banks, setBanks] = useState<BankAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [seeding, setSeeding] = useState(false);
  const [seedMsg, setSeedMsg] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [newGubun, setNewGubun] = useState<Gubun>("판관비");
  const [addErr, setAddErr] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    const [accs, bk] = await Promise.all([loadAccounts(tenantId, { includeSystem: true }), loadBankAccounts(tenantId)]);
    setAccounts(accs);
    setBanks(bk.banks);
    setLoading(false);
  }, [tenantId]);
  useEffect(() => { loadAll(); }, [loadAll]);

  async function handleSeed() {
    setSeeding(true);
    setSeedMsg(null);
    const { added, error } = await seedStandardAccounts(tenantId);
    setSeeding(false);
    if (error) { setSeedMsg(error); return; }
    setSeedMsg(added > 0 ? `${added}개 계정을 새로 추가했어요.` : "추가할 계정이 없어요 — 이미 다 있어요.");
    loadAll();
  }

  async function handleAdd() {
    setAddErr(null);
    const trimmed = newName.trim();
    if (!trimmed) return;
    if (accounts.some(a => a.name === trimmed)) { setAddErr(`"${trimmed}" 계정이 이미 있어요 — 위 목록에서 확인하세요.`); return; }
    const created = await addAccount(tenantId, trimmed, newGubun);
    if (!created) { setAddErr("추가하지 못했어요 — 이미 있는 이름일 수 있어요."); return; }
    setNewName("");
    loadAll();
  }

  async function handleRename(acc: Account, name: string) {
    const trimmed = name.trim();
    if (!trimmed || trimmed === acc.name) return;
    const { error } = await updateAccount(acc.id, { name: trimmed });
    if (error) { alert(error); return; }
    setAccounts(prev => prev.map(a => a.id === acc.id ? { ...a, name: trimmed } : a));
  }

  async function handleRegubun(acc: Account, gubun: Gubun) {
    const { error } = await updateAccount(acc.id, { gubun });
    if (error) { alert(error); return; }
    if (accounts.some(a => a.contra_of === acc.id)) { loadAll(); return; }   // 차감계정 분류도 DB 가 같이 바꿈
    setAccounts(prev => prev.map(a => a.id === acc.id ? { ...a, gubun } : a));
  }

  // 감가상각 대상 자산 계정 켜고 끄기 — 감가상각 탭 [전표에서 고르기]·자산 계정 목록이 이 표시를 씀 (마이그 262)
  async function handleDepreciable(acc: Account, on: boolean) {
    const { error } = await updateAccount(acc.id, { depreciable: on });
    if (error) { alert(error); return; }
    setAccounts(prev => prev.map(a => a.id === acc.id ? { ...a, depreciable: on } : a));
  }

  // 차감 대상 고르기 — 분류는 DB 가 원래 계정에 맞춤, 그 계정 전표 줄도 DB 가 다시 맞춤 (마이그 270)
  async function handleContra(acc: Account, contraOf: string) {
    const { error } = await updateAccount(acc.id, { contra_of: contraOf || null });
    if (error) { alert(error); return; }
    loadAll();
  }

  async function handleDeactivate(acc: Account) {
    if (acc.system_key) return;   // 자동으로 잡히는 계정은 지울 수 없음
    if (accounts.some(a => a.contra_of === acc.id)) { alert(`"${acc.name}"을(를) 차감하는 계정이 있어요 — 그 계정의 차감 대상을 먼저 비우세요.`); return; }
    if (!confirm(`"${acc.name}" 계정을 목록에서 지울까요? 이미 쓰인 전표는 그대로 남아요.`)) return;
    await deactivateAccount(acc.id);
    setAccounts(prev => prev.filter(a => a.id !== acc.id));
  }

  // 분류별 목록 — 차감계정은 원래 계정 바로 아래
  const byCode = (a: Account, b: Account) => a.code - b.code;
  const grouped = GUBUN_ORDER.map(g => {
    const inGubun = accounts.filter(a => a.gubun === g);
    const ids = new Set(inGubun.map(a => a.id));
    const list: Account[] = [];
    for (const parent of inGubun.filter(a => !a.contra_of || !ids.has(a.contra_of)).sort(byCode)) {
      list.push(parent);
      list.push(...inGubun.filter(a => a.contra_of === parent.id).sort(byCode));
    }
    return { gubun: g, list };
  });
  const nameOf = (id: string | null | undefined) => accounts.find(a => a.id === id)?.name ?? "";

  // 차감 대상 칸 — 고를 수 있는 계정: 자기·차감계정·영업외손익(수익·비용 섞임) 제외.
  // 이미 누가 이 계정을 차감하고 있으면 이 계정은 차감계정이 될 수 없음.
  function contraCell(acc: Account) {
    const hasChildren = accounts.some(a => a.contra_of === acc.id);
    if (hasChildren) return <span className="text-[11px] text-gray-400">차감계정 있음</span>;
    return (
      <select value={acc.contra_of ?? ""} onChange={e => handleContra(acc, e.target.value)}
        title="이 계정이 어느 계정을 빼는지 — 전표에서 그 계정 쪽에 마이너스로 적혀요"
        className={styles.gridInput + (acc.contra_of ? " text-red-700" : " text-gray-400")}>
        <option value="">-</option>
        {GUBUN_ORDER.filter(g => g !== "영업외손익").map(g => {
          const opts = accounts.filter(a => a.gubun === g && a.id !== acc.id && !a.contra_of).sort(byCode);
          return opts.length === 0 ? null : (
            <optgroup key={g} label={g}>
              {opts.map(a => <option key={a.id} value={a.id}>{a.name} 차감</option>)}
            </optgroup>
          );
        })}
      </select>
    );
  }

  return (
    <div className={styles.cardSm}>
      <div className="flex items-center gap-3 mb-3">
        <div className={styles.sectionLabel + " mb-0"}>계정과목 ({accounts.length}개)</div>
        <button type="button" onClick={handleSeed} disabled={seeding} className={styles.btnSmallGhost}>
          {seeding ? "불러오는 중…" : "+ 표준 계정과목 불러오기"}
        </button>
        {seedMsg && <span className="text-xs text-gray-500">{seedMsg}</span>}
      </div>

      {loading ? (
        <div className="text-xs text-gray-400">불러오는 중…</div>
      ) : (
        <table className="w-full text-xs mb-4">
          <thead>
            <tr>
              <th className={styles.th}>코드</th>
              <th className={styles.thLeft}>이름</th>
              <th className={styles.th}>구분</th>
              <th className={styles.th + " w-[150px]"} title="이 계정이 빼는 원래 계정 (예: 운반비 차감 → 운반비)">차감 대상</th>
              <th className={styles.th}></th>
            </tr>
          </thead>
          <tbody>
            {accounts.length === 0 ? (
              <tr><td colSpan={5} className="text-center text-gray-400 py-6 text-xs">아직 계정과목이 없어요 — 위에서 표준 계정과목을 불러오거나 아래에서 직접 추가하세요.</td></tr>
            ) : (
              grouped.map(({ gubun, list }) => list.length === 0 ? null : (
                <Fragment key={gubun}>
                  <tr>
                    <td colSpan={5} className="px-2 pt-3 pb-1 text-xs font-semibold text-gray-400">{gubun}</td>
                  </tr>
                  {list.map(acc => acc.system_key ? (
                    // 자동으로 잡히는 계정 — 잠금. 보통예금 아래엔 통장 목록
                    <Fragment key={acc.id}>
                      <tr className={styles.tr + " bg-gray-50"}>
                        <td className={styles.tdCenter + " text-gray-400"}>{acc.code}</td>
                        <td className={styles.tdText}>
                          {acc.contra_of && <span className="pl-2 text-red-700">└ (−)</span>}
                          <span className="px-2 font-medium text-black">{acc.name}</span>
                          <span className="ml-2 text-[11px] text-gray-500">{SYSTEM_NOTE[acc.system_key] ?? "자동"}</span>
                        </td>
                        <td className={styles.tdCenter + " text-gray-600"}>{acc.gubun}</td>
                        <td className={styles.tdCenter}>
                          {/* 자동 계정 중 차감 연결을 바꿀 수 있는 건 감가상각누계액뿐 (어느 자산을 빼는지) */}
                          {acc.system_key === "accumulated_depreciation" ? contraCell(acc)
                            : <span className="text-[11px] text-gray-400">{acc.contra_of ? `${nameOf(acc.contra_of)} 차감` : "-"}</span>}
                        </td>
                        <td className={styles.tdCenter}><span className="text-[11px] text-gray-400" title="전표에 자동으로 잡히는 계정이라 이름·구분·삭제 잠금">🔒 자동</span></td>
                      </tr>
                      {acc.system_key === "cash" && banks.map(b => (
                        <tr key={b.id} className="border-b border-gray-50">
                          <td></td>
                          <td className="px-2 py-1 text-[11px] text-gray-600" colSpan={4}>
                            └ 통장: {b.name}{b.account_number ? ` ${b.account_number}` : ""}{b.is_default ? " (기본)" : ""}
                          </td>
                        </tr>
                      ))}
                    </Fragment>
                  ) : (
                    <tr key={acc.id} className={styles.tr}>
                      <td className={styles.tdCenter + " text-gray-400"}>{acc.code}</td>
                      <td className={styles.tdText}>
                        <div className="flex items-center gap-2">
                          {acc.contra_of && <span className="pl-2 whitespace-nowrap text-red-700" title={`${nameOf(acc.contra_of)}에서 빼는 계정`}>└ (−)</span>}
                          <input defaultValue={acc.name} onBlur={e => handleRename(acc, e.target.value)} className={styles.gridInput} />
                          {acc.gubun === "비유동자산" && !acc.contra_of && (
                            <label className="flex items-center gap-1 whitespace-nowrap text-[11px] text-gray-600" title="켜면 감가상각 탭에서 이 계정의 자산을 등록할 수 있어요">
                              <input type="checkbox" checked={!!acc.depreciable} onChange={e => handleDepreciable(acc, e.target.checked)} />
                              감가상각 대상
                            </label>
                          )}
                        </div>
                      </td>
                      <td className={styles.tdCenter}>
                        {/* 차감계정의 분류는 원래 계정을 따라감 (DB) */}
                        <select value={acc.gubun} onChange={e => handleRegubun(acc, e.target.value as Gubun)} disabled={!!acc.contra_of}
                          title={acc.contra_of ? "차감계정은 원래 계정의 분류를 따라가요" : undefined}
                          className={styles.gridInput + (acc.contra_of ? " text-gray-400" : "")}>
                          {GUBUN_LIST.map(g => <option key={g} value={g}>{g}</option>)}
                        </select>
                      </td>
                      <td className={styles.tdCenter}>{contraCell(acc)}</td>
                      <td className={styles.tdCenter}>
                        <button type="button" onClick={() => handleDeactivate(acc)} className="text-gray-400 hover:text-red-600">삭제</button>
                      </td>
                    </tr>
                  ))}
                </Fragment>
              ))
            )}
          </tbody>
        </table>
      )}

      <div className="flex items-center gap-2">
        <input value={newName} onChange={e => setNewName(e.target.value)} placeholder="새 계정 이름" className={styles.inputSm} />
        <select value={newGubun} onChange={e => setNewGubun(e.target.value as Gubun)} className={styles.inputSm}>
          {GUBUN_LIST.map(g => <option key={g} value={g}>{g}</option>)}
        </select>
        <button type="button" onClick={handleAdd} className={styles.btnSmallGhost}>+ 추가</button>
        {addErr && <span className="text-xs text-red-600">{addErr}</span>}
      </div>
    </div>
  );
}
