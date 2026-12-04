// Supabase 는 한 번에 최대 1000행만 돌려줌 — 넘으면 말없이 잘려서 합계·목록이 틀어짐.
// 목록을 "전부" 받아야 하는 곳은 이 함수로 1000행씩 끝까지 나눠 받음.
// make() 는 매번 새 쿼리를 만들어야 하고(같은 쿼리 객체 재사용 불가), 순서가 매번 같아야 함 → 마지막에 .order("id") 를 붙여 둘 것.
// (잔액처럼 "합계"만 필요한 곳은 행을 받지 말고 DB 함수로 계산 — cash_month_summary 등)

const PAGE = 1000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RangeQuery = { range: (from: number, to: number) => PromiseLike<{ data: any[] | null; error: { message: string } | null }> };

export async function fetchAllRows<T>(make: () => RangeQuery): Promise<{ rows: T[]; error: string | null }> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await make().range(from, from + PAGE - 1);
    if (error) return { rows, error: error.message };
    rows.push(...((data ?? []) as T[]));
    if (!data || data.length < PAGE) return { rows, error: null };
  }
}
