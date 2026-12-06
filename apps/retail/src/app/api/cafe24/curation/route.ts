import { NextRequest, NextResponse } from "next/server";
import { getSupabaseRouteClient } from "@/lib/supabase-server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getValidTokenForTenant, cafe24Api, type ValidToken } from "@/lib/cafe24";

// 카페24 큐레이션 (2026-12-06) — 쇼핑몰 "BASIC" 분류에 상품 넣고 빼기.
// - 어떤 상품이 BASIC 인지는 카페24 분류 자체가 기준(우리 DB에 따로 저장 안 함 → 둘이 어긋날 일 없음)
// - 카페24에서 직접 올린 상품도 대상. 우리 상품과의 1:1 연결은 products.cafe24_product_no (화면에서 연결)
// GET  : 카페24 전체 상품 + BASIC 소속 여부 + 연결된 우리 상품
// POST : { productNo, on } → 분류에 추가/제거

const CATEGORY_NAME = "BASIC";
const DISPLAY_GROUP = 1;

interface C24Product {
  product_no: number;
  product_name: string;
  product_code: string;
  custom_product_code: string | null;
  price: string;
  list_image: string | null;
  small_image: string | null;
  display: "T" | "F";
  selling: "T" | "F";
  created_date: string;
}

async function auth() {
  const supabase = await getSupabaseRouteClient();
  const { data: { user } } = await supabase.auth.getUser();
  return (user?.app_metadata as { tenant_id?: string } | undefined)?.tenant_id ?? null;
}

// 토큰 만료(401)면 한 번 새로 받아서 다시 시도
function makeCaller(tenantId: string, first: ValidToken) {
  let token = first;
  return async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
    try {
      return await cafe24Api<T>(token.mall_id, token.access_token, method, path, body);
    } catch (e) {
      if (!String(e).includes(" 401")) throw e;
      const refreshed = await getValidTokenForTenant(tenantId, true);
      if (!refreshed) throw e;
      token = refreshed;
      return await cafe24Api<T>(token.mall_id, token.access_token, method, path, body);
    }
  };
}
type Caller = ReturnType<typeof makeCaller>;

// BASIC 분류 찾기 — 언타일이 몇 번 쇼핑몰인지 코드에 박지 않고, 분류가 있는 쇼핑몰을 찾음
async function findCategory(call: Caller): Promise<{ shopNo: number; categoryNo: number; name: string } | null> {
  for (const shopNo of [1, 2]) {
    for (let offset = 0; offset < 1000; offset += 100) {
      let cats: { category_no: number; category_name: string }[] = [];
      try {
        const r = await call<{ categories: { category_no: number; category_name: string }[] }>(
          "GET", `categories?shop_no=${shopNo}&limit=100&offset=${offset}`);
        cats = r.categories ?? [];
      } catch { break; } // 없는 쇼핑몰 번호면 다음 쇼핑몰
      const hit = cats.find(c => c.category_name.trim().toUpperCase() === CATEGORY_NAME);
      if (hit) return { shopNo, categoryNo: hit.category_no, name: hit.category_name };
      if (cats.length < 100) break;
    }
  }
  return null;
}

async function categoryMembers(call: Caller, shopNo: number, categoryNo: number): Promise<Set<number>> {
  const path = `categories/${categoryNo}/products?shop_no=${shopNo}&display_group=${DISPLAY_GROUP}`;
  let r: { products?: { product_no: number }[] };
  try { r = await call("GET", `${path}&limit=50000`); }
  catch { r = await call("GET", path); }
  return new Set((r.products ?? []).map(p => p.product_no));
}

async function allProducts(call: Caller, shopNo: number): Promise<C24Product[]> {
  const fields = "product_no,product_name,product_code,custom_product_code,price,list_image,small_image,display,selling,created_date";
  const out: C24Product[] = [];
  for (let offset = 0; offset <= 8000; offset += 100) {
    const r = await call<{ products: C24Product[] }>(
      "GET", `products?shop_no=${shopNo}&limit=100&offset=${offset}&fields=${fields}&embed=`);
    const page = r.products ?? [];
    out.push(...page);
    if (page.length < 100) break;
  }
  return out;
}

export async function GET() {
  const tenantId = await auth();
  if (!tenantId) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  const token = await getValidTokenForTenant(tenantId);
  if (!token) return NextResponse.json({ error: "카페24 미연동 또는 연결 만료. 설정에서 카페24 재연동 해주세요." }, { status: 400 });
  const call = makeCaller(tenantId, token);

  try {
    const cat = await findCategory(call);
    if (!cat) return NextResponse.json({ error: `카페24에 "${CATEGORY_NAME}" 분류가 없습니다. 카페24 상품분류에서 먼저 만들어 주세요.` }, { status: 404 });
    const [products, members] = await Promise.all([
      allProducts(call, cat.shopNo),
      categoryMembers(call, cat.shopNo, cat.categoryNo),
    ]);

    // 우리 상품 연결 (products.cafe24_product_no)
    const { data: linked } = await supabaseAdmin
      .from("products")
      .select("id, consumer_name, wholesale_name, cafe24_product_no, status")
      .eq("tenant_id", tenantId)
      .not("cafe24_product_no", "is", null);
    const links: Record<number, { id: string; name: string; status: string | null }> = {};
    for (const p of linked ?? []) {
      links[p.cafe24_product_no as number] = { id: p.id, name: p.consumer_name || p.wholesale_name || "(이름 없음)", status: p.status ?? null };
    }

    return NextResponse.json({
      shopNo: cat.shopNo,
      category: { no: cat.categoryNo, name: cat.name },
      products: products.map(p => ({
        productNo: p.product_no,
        name: p.product_name,
        code: p.product_code,
        customCode: p.custom_product_code || null,
        price: Number(p.price) || 0,
        image: p.small_image || p.list_image || null,
        display: p.display === "T",
        selling: p.selling === "T",
        createdAt: p.created_date,
        inCategory: members.has(p.product_no),
        linked: links[p.product_no] ?? null,
      })),
    });
  } catch (e) {
    return NextResponse.json({ error: String(e).slice(0, 500) }, { status: 502 });
  }
}

export async function POST(req: NextRequest) {
  const tenantId = await auth();
  if (!tenantId) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  let body: { action?: "basic" | "display"; productNo?: number; on?: boolean; shopNo?: number; categoryNo?: number };
  try { body = await req.json(); } catch { return NextResponse.json({ error: "잘못된 요청" }, { status: 400 }); }
  const { productNo, on, shopNo, categoryNo } = body;

  // 진열 켜기/끄기 — 카페24 상품의 진열 상태만 바꿈 (상품 다시 보내기 불필요)
  if (body.action === "display") {
    if (!Number.isInteger(productNo) || typeof on !== "boolean" || (shopNo !== 1 && shopNo !== 2))
      return NextResponse.json({ error: "productNo, on, shopNo 필요" }, { status: 400 });
    const token = await getValidTokenForTenant(tenantId);
    if (!token) return NextResponse.json({ error: "카페24 미연동 또는 연결 만료" }, { status: 400 });
    const call = makeCaller(tenantId, token);
    try {
      await call("PUT", `products/${productNo}`, { shop_no: shopNo, request: { display: on ? "T" : "F" } });
    } catch (e) {
      return NextResponse.json({ error: String(e).slice(0, 500) }, { status: 502 });
    }
    // 우리 상품과 연결돼 있으면 상품현황 화면의 진열 표시도 맞춰 둠 (마이그 216 미러)
    await supabaseAdmin.from("products").update({ cafe24_display: on })
      .eq("tenant_id", tenantId).eq("cafe24_product_no", productNo);
    return NextResponse.json({ ok: true });
  }
  if (!Number.isInteger(productNo) || typeof on !== "boolean" || !Number.isInteger(shopNo) || !Number.isInteger(categoryNo))
    return NextResponse.json({ error: "productNo, on, shopNo, categoryNo 필요" }, { status: 400 });

  const token = await getValidTokenForTenant(tenantId);
  if (!token) return NextResponse.json({ error: "카페24 미연동 또는 연결 만료" }, { status: 400 });
  const call = makeCaller(tenantId, token);

  // 화면이 보낸 분류 번호가 정말 BASIC 인지 확인 (다른 분류를 건드리지 않게)
  const cat = await findCategory(call).catch(() => null);
  if (!cat || cat.categoryNo !== categoryNo || cat.shopNo !== shopNo)
    return NextResponse.json({ error: "BASIC 분류 확인 실패. 새로고침 후 다시 해주세요." }, { status: 409 });

  try {
    if (on) {
      await call("POST", `categories/${categoryNo}/products`, {
        shop_no: shopNo,
        request: { display_group: DISPLAY_GROUP, product_no: [productNo] },
      });
    } else {
      await call("DELETE", `categories/${categoryNo}/products/${productNo}?shop_no=${shopNo}&display_group=${DISPLAY_GROUP}`);
    }
  } catch (e) {
    const msg = String(e);
    // 이미 들어있음/이미 빠짐은 성공으로 처리
    if (!/already|exist|not found|404|422/i.test(msg)) return NextResponse.json({ error: msg.slice(0, 500) }, { status: 502 });
  }
  return NextResponse.json({ ok: true });
}
