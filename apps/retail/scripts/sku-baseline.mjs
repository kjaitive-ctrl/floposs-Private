// SKU 정합 작업(2026-12) 전후 대조용 스냅샷 — 읽기 전용.
// 사용: node scripts/sku-baseline.mjs <출력.json>   /   node scripts/sku-baseline.mjs <새.json> <기준.json>  (비교)
import { createClient } from "@supabase/supabase-js";
import fs from "fs";
const env = Object.fromEntries(fs.readFileSync(".env.local", "utf8").split(/\r?\n/).filter(l => l.includes("=")).map(l => { const i = l.indexOf("="); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^"|"$/g, "")]; }));
const sb = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
async function all(table, sel, f) { let out = [], from = 0; for (;;) { let q = sb.from(table).select(sel).range(from, from + 999); if (f) q = f(q); const { data, error } = await q; if (error) throw new Error(table + ": " + error.message); out.push(...data); if (data.length < 1000) break; from += 1000; } return out; }

const items = await all("purchase_order_items", "id,tenant_id,product_id,variant_label,received_quantity,shipped_quantity,returned_quantity,removed_quantity,is_sample_request,counterparty_id,unit_price,quantity", q => q.order("id"));
const stockOf = i => i.is_sample_request ? 0 : Math.max(0, (i.received_quantity ?? 0) + (i.returned_quantity ?? 0) - (i.shipped_quantity ?? 0) - (i.removed_quantity ?? 0));
const itemStock = Object.fromEntries(items.map(i => [i.id, { stock: stockOf(i), cp: i.counterparty_id, price: i.unit_price, qty: i.quantity, recv: i.received_quantity ?? 0 }]));
const skuStock = {};
for (const i of items) { const k = `${i.product_id ?? "-"}|${(i.variant_label ?? "").trim()}`; skuStock[k] = (skuStock[k] ?? 0) + stockOf(i); }
// 상품매입 칸 (마이그 278 부터 DB 가 입고 건으로 씀 — purchase_cash_calc 는 279 에서 지움)
const pLines = await all("cash_line_items", "id", q => q.eq("kind", "purchase"));
const pIds = new Set(pLines.map(l => l.id));
const calc = (await all("cash_entries", "line_item_id,txn_date,amount", q => q.order("txn_date").order("line_item_id"))).filter(e => pIds.has(e.line_item_id));
const purchase = Object.fromEntries(calc.map(c => [`${c.txn_date}|${c.line_item_id}`, Number(c.amount)]));
const ss = await all("supplier_sales", "retail_supplier_id,counterparty_id,sold_total");
const ps = await all("product_sales", "product_id,sold_total");
const snap = {
  at: new Date().toISOString(),
  totals: { items: items.length, stock: Object.values(itemStock).reduce((a, x) => a + x.stock, 0), purchase: Object.values(purchase).reduce((a, b) => a + b, 0), sold: ps.reduce((a, r) => a + r.sold_total, 0) },
  itemStock, skuStock, purchase,
  supplierSales: Object.fromEntries(ss.map(r => [`${r.retail_supplier_id ?? "-"}|${r.counterparty_id ?? "-"}`, r.sold_total])),
  productSales: Object.fromEntries(ps.map(r => [r.product_id, r.sold_total])),
};
const [out, base] = process.argv.slice(2);
fs.writeFileSync(out, JSON.stringify(snap, null, 1));
console.log("저장:", out, snap.totals);
if (base) {
  const b = JSON.parse(fs.readFileSync(base, "utf8"));
  let diffs = 0;
  for (const sec of ["itemStock", "purchase", "supplierSales", "productSales"]) {
    const keys = new Set([...Object.keys(b[sec]), ...Object.keys(snap[sec])]);
    for (const k of keys) { const x = JSON.stringify(b[sec][k]), y = JSON.stringify(snap[sec][k]); if (x !== y) { diffs++; if (diffs <= 30) console.log(`다름 [${sec}] ${k}: ${x} → ${y}`); } }
  }
  console.log(diffs ? `차이 ${diffs}건` : "기준과 전부 같음", "| 기준 합계", b.totals);
}
