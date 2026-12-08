"use client";

// 회계 입출금 표 위 [거래처 관리] — 이름·전화·예금주·은행·계좌·10원 버림. 저장은 CashMatrix 가 (줄 표시도 같이 바꿔야 해서).
// (12-08 정리: CashMatrix.tsx 에서 떼어냄, 동작 같음)
import { useState } from "react";
import { styles } from "@/common/styles";
import { bankCode } from "@/lib/kbTransfer";
import { type Counterparty, type CounterpartyPlace } from "@/lib/accounting";

export type CounterpartyMasterField = "name" | "account_holder" | "bank_name" | "account_number" | "phone" | "memo";

export default function CounterpartyManagerPanel({ counterparties, places, saveCounterpartyMaster, saveRoundDown, handleRemoveCounterparty }: {
  counterparties: Counterparty[];
  places: Map<string, CounterpartyPlace>;
  saveCounterpartyMaster: (cp: Counterparty, field: CounterpartyMasterField, value: string) => void;
  saveRoundDown: (cp: Counterparty, on: boolean) => void;
  handleRemoveCounterparty: (cp: Counterparty) => void;
}) {
  const [cpOnlyNoAccount, setCpOnlyNoAccount] = useState(false);
  return (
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
  );
}
