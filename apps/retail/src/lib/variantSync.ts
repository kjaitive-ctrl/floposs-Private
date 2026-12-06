// 옵션(SKU) 목록을 "색상/사이즈/옵션3 글자 목록"에 맞추되 SKU(product_variants.id)는 최대한 유지.
// 주문·재고·출고가 SKU id 로 연결되므로 글자를 고쳤다고 SKU 를 새로 만들면 안 됨 (2026-12 SKU 정합 0단계).
//   - 이름 바꾸기: 한 축에서 빠진 값 수 = 새로 생긴 값 수면 순서대로 짝지어 "이름 바꾸기"로 봄
//     (예: 색상 "블랙, 화이트" → "검정, 화이트" = 블랙 SKU 들의 색상만 검정으로)
//   - 지웠던 옵션을 다시 적으면 새로 만들지 않고 예전 SKU 를 다시 켬
//   - 목록에서 빠진 옵션은 끔(is_active=false) — 지우지 않음 [[feedback_soft_delete_persistent_rows]]
import { supabase } from "@/lib/supabase";

type Axis = "color" | "size" | "option3";
const AXES: Axis[] = ["color", "size", "option3"];
const LABEL: Record<Axis, "consumer_label_color" | "consumer_label_size" | "consumer_label_option3"> = {
  color: "consumer_label_color", size: "consumer_label_size", option3: "consumer_label_option3",
};

interface DbVariant {
  id: string;
  color: string | null;
  size: string | null;
  option3: string | null;
  is_active: boolean | null;
  sort_order: number | null;
  consumer_label_color: string | null;
  consumer_label_size: string | null;
  consumer_label_option3: string | null;
}

export interface SyncedVariant {
  id: string;
  color: string | null;
  size: string | null;
  option3: string | null;
  sort_order: number;
}

type Vals = Record<Axis, string>;
const keyOf = (v: Vals) => `${v.color}|${v.size}|${v.option3}`;
const valsOf = (v: Pick<DbVariant, Axis>): Vals => ({ color: v.color ?? "", size: v.size ?? "", option3: v.option3 ?? "" });

function cartesian(lists: Record<Axis, string[]>): Vals[] {
  const a = lists.color.length ? lists.color : [""];
  const b = lists.size.length ? lists.size : [""];
  const c = lists.option3.length ? lists.option3 : [""];
  const out: Vals[] = [];
  for (const color of a) for (const size of b) for (const option3 of c) out.push({ color, size, option3 });
  // 세 축이 다 비면 옵션 없음
  return out.length === 1 && !a[0] && !b[0] && !c[0] ? [] : out;
}

export async function syncProductVariants(
  productId: string,
  rawLists: Record<Axis, string[]>,
): Promise<{ variants: SyncedVariant[] | null; changed: boolean; error: string | null }> {
  const lists: Record<Axis, string[]> = {
    color: Array.from(new Set(rawLists.color)), size: Array.from(new Set(rawLists.size)), option3: Array.from(new Set(rawLists.option3)),
  };
  const { data, error } = await supabase.from("product_variants")
    .select("id, color, size, option3, is_active, sort_order, consumer_label_color, consumer_label_size, consumer_label_option3")
    .eq("product_id", productId);
  if (error) return { variants: null, changed: false, error: error.message };
  const all = (data ?? []) as DbVariant[];
  const active = all.filter(v => v.is_active !== false).sort((x, y) => (x.sort_order ?? 0) - (y.sort_order ?? 0));
  const inactive = all.filter(v => v.is_active === false);

  // 1) 축마다 이름 바꾸기 짝 찾기
  const rename: Record<Axis, Map<string, string>> = { color: new Map(), size: new Map(), option3: new Map() };
  for (const axis of AXES) {
    const oldVals = Array.from(new Set(active.map(v => v[axis] ?? "").filter(Boolean)));
    const newVals = lists[axis];
    const removed = oldVals.filter(x => !newVals.includes(x));
    const added = newVals.filter(x => !oldVals.includes(x));
    if (removed.length > 0 && removed.length === added.length) removed.forEach((x, i) => rename[axis].set(x, added[i]));
  }

  const target = new Set(cartesian(lists).map(keyOf));
  const covered = new Set<string>();
  const inactiveByKey = new Map(inactive.map(v => [keyOf(valsOf(v)), v]));
  const toDeactivate: string[] = [];
  const toRename: { v: DbVariant; next: Vals }[] = [];
  const toReactivate: string[] = [];

  // 2) 지금 켜진 SKU — 이름 바꾼 뒤의 값이 목록에 있으면 유지(필요하면 이름 수정), 없으면 끔
  for (const v of active) {
    const cur = valsOf(v);
    const next: Vals = {
      color: rename.color.get(cur.color) ?? cur.color,
      size: rename.size.get(cur.size) ?? cur.size,
      option3: rename.option3.get(cur.option3) ?? cur.option3,
    };
    const k = keyOf(next);
    if (!target.has(k) || covered.has(k)) { toDeactivate.push(v.id); continue; }
    if (k !== keyOf(cur)) {
      // 바꿀 이름으로 꺼진 SKU 가 이미 있으면(UNIQUE 충돌) 그 SKU 를 다시 켜고 이 SKU 는 끔
      const old = inactiveByKey.get(k);
      if (old) { toReactivate.push(old.id); inactiveByKey.delete(k); toDeactivate.push(v.id); covered.add(k); continue; }
      toRename.push({ v, next });
    }
    covered.add(k);
  }

  // 3) 목록에 있는데 켜진 SKU 가 없는 조합 — 꺼진 SKU 가 있으면 다시 켜고, 없으면 새로 만듦
  const toInsert: Vals[] = [];
  for (const combo of cartesian(lists)) {
    const k = keyOf(combo);
    if (covered.has(k)) continue;
    const old = inactiveByKey.get(k);
    if (old) { toReactivate.push(old.id); inactiveByKey.delete(k); } else toInsert.push(combo);
    covered.add(k);
  }

  const changed = toDeactivate.length + toRename.length + toReactivate.length + toInsert.length > 0;
  if (!changed) return { variants: active.map(toSynced), changed, error: null };

  // 순서: 끄기 → 이름 바꾸기 → 다시 켜기 → 새로 만들기 (UNIQUE 충돌 피함)
  if (toDeactivate.length > 0) {
    const r = await supabase.from("product_variants").update({ is_active: false }).in("id", toDeactivate);
    if (r.error) return { variants: null, changed, error: `옵션 끄기 실패: ${r.error.message}` };
  }
  for (const { v, next } of toRename) {
    const patch: Record<string, string | null> = {};
    for (const axis of AXES) {
      const before = v[axis] ?? "";
      if (before === next[axis]) continue;
      patch[axis] = next[axis] || null;
      // 판매용 이름이 원래 이름 그대로였을 때만 같이 바꿈 (따로 정한 판매명은 유지)
      const label = v[LABEL[axis]];
      if (label == null || label === before) patch[LABEL[axis]] = next[axis] || null;
    }
    const r = await supabase.from("product_variants").update(patch).eq("id", v.id);
    if (r.error) return { variants: null, changed, error: `옵션 이름 바꾸기 실패: ${r.error.message}` };
  }
  if (toReactivate.length > 0) {
    const r = await supabase.from("product_variants").update({ is_active: true }).in("id", toReactivate);
    if (r.error) return { variants: null, changed, error: `옵션 다시 켜기 실패: ${r.error.message}` };
  }
  if (toInsert.length > 0) {
    const maxSort = Math.max(0, ...all.map(v => v.sort_order ?? 0));
    const r = await supabase.from("product_variants").insert(toInsert.map((c, i) => ({
      product_id: productId,
      color: c.color || null,
      size: c.size || null,
      option3: c.option3 || null,
      sort_order: maxSort + i + 1,
    })));
    if (r.error) return { variants: null, changed, error: `옵션 추가 실패: ${r.error.message}` };
  }

  // 새로 만든·다시 켠 SKU 바코드 채우기 (샘플 상태면 RPC 가 아무것도 안 함). 마이그 203.
  if (toInsert.length > 0 || toReactivate.length > 0) {
    await supabase.rpc("sync_variant_barcodes", { p_product_id: productId });
  }

  const { data: after, error: afterErr } = await supabase.from("product_variants")
    .select("id, color, size, option3, is_active, sort_order, consumer_label_color, consumer_label_size, consumer_label_option3")
    .eq("product_id", productId);
  if (afterErr) return { variants: null, changed, error: afterErr.message };
  return {
    variants: ((after ?? []) as DbVariant[]).filter(v => v.is_active !== false).sort((x, y) => (x.sort_order ?? 0) - (y.sort_order ?? 0)).map(toSynced),
    changed, error: null,
  };
}

function toSynced(v: DbVariant): SyncedVariant {
  return { id: v.id, color: v.color, size: v.size, option3: v.option3, sort_order: v.sort_order ?? 0 };
}
