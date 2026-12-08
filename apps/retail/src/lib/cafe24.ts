// 카페24 OAuth + Admin API — ⚠️ 서버 전용 (client_secret 비밀). api/cafe24/* 에서만 import.
// 절차: authorize redirect → callback(code) → token 교환 → 박제 → API 호출(Bearer).
// [[project_cafe24_export_design]] [[feedback_presigned_url_exception]]

import { createClient } from "@supabase/supabase-js";

// supabase-admin 직접 생성 (순환 import 방지 — supabase-admin.ts 가 이 파일 import 안 하므로 OK)
const _admin = () => createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { autoRefreshToken: false, persistSession: false } }
);

const CLIENT_ID = process.env.CAFE24_CLIENT_ID ?? "";
const CLIENT_SECRET = process.env.CAFE24_CLIENT_SECRET ?? "";
const REDIRECT_URI = process.env.CAFE24_REDIRECT_URI ?? "";
// 필요한 최소 권한 (상품 + 상품분류 읽기/쓰기)
// 게시판(community) = 상품 Q&A·1:1 문의 처리용 (2026-12-07 추가, 추가 후 설정에서 카페24 재연동 필요)
const SCOPES = "mall.read_product,mall.write_product,mall.read_category,mall.write_category,mall.read_community,mall.write_community";
// X-Cafe24-Api-Version (YYYY-MM-DD). 테스트 시 개발자센터 최신 버전으로 확정.
const API_VERSION = process.env.CAFE24_API_VERSION || "2026-03-01";

const baseUrl = (mallId: string) => `https://${mallId}.cafe24api.com`;
const basicAuth = () => "Basic " + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64");

export function buildAuthorizeUrl(mallId: string, state: string): string {
  const p = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    state,
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
  });
  return `${baseUrl(mallId)}/api/v2/oauth/authorize?${p.toString()}`;
}

export interface Cafe24Token {
  access_token: string;
  refresh_token: string;
  expires_at: string;                 // ISO (access, ~2h)
  refresh_token_expires_at?: string;  // ISO (~2주)
  scopes?: string[];
  mall_id?: string;
}

// res.json() 이 HTML(WAF/점검페이지/리다이렉트 등)을 만나면 "Unexpected token '<'" 라는
// 정체불명 SyntaxError만 남기고 실제 원인(상태코드/응답 앞부분)이 사라짐 — text로 받아 직접 파싱해 진단 가능하게.
async function parseJsonOrThrow<T>(res: Response, context: string): Promise<T> {
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${context} ${res.status}: JSON 아닌 응답 — ${text.slice(0, 300)}`);
  }
}

async function tokenRequest(mallId: string, body: Record<string, string>): Promise<Cafe24Token> {
  const res = await fetch(`${baseUrl(mallId)}/api/v2/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: basicAuth() },
    body: new URLSearchParams(body).toString(),
  });
  if (!res.ok) throw new Error(`cafe24 token ${res.status}: ${await res.text()}`);
  return parseJsonOrThrow<Cafe24Token>(res, "cafe24 token");
}

// 인증코드 → 토큰
export function exchangeCodeForToken(mallId: string, code: string): Promise<Cafe24Token> {
  return tokenRequest(mallId, { grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI });
}
// refresh → 새 access token
export function refreshAccessToken(mallId: string, refreshToken: string): Promise<Cafe24Token> {
  return tokenRequest(mallId, { grant_type: "refresh_token", refresh_token: refreshToken });
}

// 유효한 access token 반환. null = 미연동 or refresh 실패.
export interface ValidToken { mall_id: string; access_token: string; }

// 시각 → ms. 숫자(Unix 초/ms) 또는 문자열.
// ⚠️ 카페24 토큰 응답 시각("2026-12-07T05:30:15.000")은 시간대 표시 없는 **한국시간**.
//    그냥 Date.parse 하면 서버(UTC)가 9시간 늦게 읽어 만료된 토큰을 계속 씀 → "연동이 자꾸 풀림" 원인 (2026-12-07 수정)
function parseCafe24TimeMs(raw: unknown): number {
  if (!raw) return 0;
  if (typeof raw === "number") return raw > 1e12 ? raw : raw * 1000;
  const s = String(raw).trim();
  const hasZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(s);
  const ts = Date.parse(hasZone ? s : s + "+09:00");
  if (!isNaN(ts)) return ts;
  const n = Number(s);
  return isNaN(n) ? 0 : (n > 1e12 ? n : n * 1000);
}

// 토큰 응답 → DB에 저장할 만료 시각(정확한 ISO). 응답의 시간대 해석에 기대지 않도록
// "발급시각→만료시각 간격"을 지금 시각에 더해 계산 (issued_at 없으면 한국시간 해석값 사용)
export function tokenExpiryIso(t: Cafe24Token & { issued_at?: string }): { expires_at: string; refresh_expires_at: string | null } {
  const now = Date.now();
  const issued = parseCafe24TimeMs(t.issued_at);
  const acc = parseCafe24TimeMs(t.expires_at);
  const ref = parseCafe24TimeMs(t.refresh_token_expires_at);
  const accMs = issued && acc ? now + (acc - issued) : acc || now + 2 * 60 * 60_000;
  const refMs = issued && ref ? now + (ref - issued) : ref || 0;
  return { expires_at: new Date(accMs).toISOString(), refresh_expires_at: refMs ? new Date(refMs).toISOString() : null };
}

const ACCESS_SAFE_MS = 100 * 60_000; // access token 2시간 → 마지막 갱신 100분 지나면 무조건 갱신 (저장된 만료시각이 틀려도 안전)
const LOCK_MS = 30_000;              // 갱신 중 표시 (동시에 여러 요청이 갱신하면 refresh token이 꼬여 연동이 끊김)

export async function getValidTokenForTenant(tenantId: string, forceRefresh = false): Promise<ValidToken | null> {
  const db = _admin();
  const read = async () => (await db
    .from("tenant_cafe24_tokens")
    .select("mall_id, access_token, refresh_token, expires_at, updated_at")
    .eq("retail_tenant_id", tenantId)
    .single()).data;
  const data = await read();
  if (!data) return null;

  const now = Date.now();
  const updatedMs = data.updated_at ? Date.parse(data.updated_at) : 0;
  const needsRefresh = forceRefresh
    || Date.parse(data.expires_at) < now + 10 * 60_000
    || updatedMs < now - ACCESS_SAFE_MS;
  if (!needsRefresh) return { mall_id: data.mall_id, access_token: data.access_token };

  // 갱신 자리 잡기: 아직 아무도 안 바꿨고(refresh_token 같음) 30초 안에 갱신한 적 없을 때만 내가 갱신
  const lockIso = new Date(now).toISOString();
  const { data: claimed } = await db.from("tenant_cafe24_tokens")
    .update({ updated_at: lockIso })
    .eq("retail_tenant_id", tenantId)
    .eq("refresh_token", data.refresh_token)
    .or(`updated_at.is.null,updated_at.lt.${new Date(now - LOCK_MS).toISOString()}`)
    .select("retail_tenant_id");

  if (!claimed?.length) {
    // 다른 요청이 막 갱신 중/갱신 완료 → 잠깐 기다렸다 새 토큰 사용
    for (let i = 0; i < 10; i++) {
      await new Promise(r => setTimeout(r, 500));
      const again = await read();
      if (again && again.refresh_token !== data.refresh_token) return { mall_id: again.mall_id, access_token: again.access_token };
    }
    const last = await read();
    return last ? { mall_id: last.mall_id, access_token: last.access_token } : null;
  }

  let t: Cafe24Token;
  try {
    t = await refreshAccessToken(data.mall_id, data.refresh_token);
  } catch (e) {
    // 갱신 실패 → 카페24 오류 그대로 기록(설정 화면에 표시). 자리는 풀어 둠 → 다음 요청이 다시 시도
    const msg = e instanceof Error ? e.message : String(e);
    console.error("cafe24 refresh failed:", msg);
    await db.from("tenant_cafe24_tokens").update({ updated_at: data.updated_at }).eq("retail_tenant_id", tenantId).eq("updated_at", lockIso);
    await recordTokenError(tenantId, `갱신 실패: ${msg}`, true);
    return null;
  }

  // ⚠️ 카페24는 갱신하는 순간 옛 refresh token 을 폐기함 → 새 토큰 저장이 실패하면 DB엔 죽은 키만 남아 연동이 끊김.
  //    저장 결과를 확인하고 몇 번 다시 시도 (2026-12-08)
  const exp = tokenExpiryIso(t);
  const row = {
    access_token: t.access_token,
    expires_at: exp.expires_at,
    ...(exp.refresh_expires_at ? { refresh_expires_at: exp.refresh_expires_at } : {}),
    ...(t.refresh_token ? { refresh_token: t.refresh_token } : {}),
    updated_at: new Date().toISOString(),
  };
  let saveErr = "";
  for (let i = 0; i < 4; i++) {
    const { data: saved, error } = await db.from("tenant_cafe24_tokens").update(row)
      .eq("retail_tenant_id", tenantId).select("retail_tenant_id");
    if (!error && saved?.length) { saveErr = ""; break; }
    saveErr = error ? error.message : "저장된 줄 없음";
    await new Promise(r => setTimeout(r, 500 * (i + 1)));
  }
  if (saveErr) {
    console.error("cafe24 token save failed:", saveErr);
    await recordTokenError(tenantId, `새 토큰 저장 실패(곧 끊길 수 있음): ${saveErr}`, false);
  } else {
    await clearTokenFailure(tenantId);
  }
  return { mall_id: data.mall_id, access_token: t.access_token };
}

// 오류 기록 (마이그275 칸). 칸이 없거나 실패해도 토큰 처리엔 영향 없게 따로 저장하고 오류는 무시.
async function recordTokenError(tenantId: string, message: string, broken: boolean) {
  const now = new Date().toISOString();
  try {
    await _admin().from("tenant_cafe24_tokens").update({
      last_error: message.slice(0, 1000),
      last_error_at: now,
      ...(broken ? { refresh_failed_at: now } : {}),
    }).eq("retail_tenant_id", tenantId);
  } catch { /* 기록 실패는 무시 */ }
}

async function clearTokenFailure(tenantId: string) {
  try {
    await _admin().from("tenant_cafe24_tokens").update({ refresh_failed_at: null })
      .eq("retail_tenant_id", tenantId).not("refresh_failed_at", "is", null);
  } catch { /* 무시 */ }
}

// 재연동(콜백) 성공 시 끊김 표시 지우기
export const clearCafe24Failure = clearTokenFailure;

// Admin API 호출 (Bearer + 버전 헤더). path 예: "products", "categories"
export async function cafe24Api<T = unknown>(
  mallId: string, accessToken: string, method: string, path: string, body?: unknown
): Promise<T> {
  const res = await fetch(`${baseUrl(mallId)}/api/v2/admin/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "X-Cafe24-Api-Version": API_VERSION,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`cafe24 api ${method} ${path} ${res.status}: ${await res.text()}`);
  return parseJsonOrThrow<T>(res, `cafe24 api ${method} ${path}`);
}

// 이미지 Buffer → 순수 base64(접두어 없음) → POST /products/{product_no}/images 로 업로드
// cafe24가 CDN 업로드 + 상품 매핑을 한 번에 처리하는 공식 API
// 이미지를 cafe24 CDN에 업로드하고 CDN URL을 반환
// POST /products/{product_no}/images — CDN 업로드 + 대표이미지 자동 리사이징
export async function cafe24UploadImageToProduct(
  mallId: string, accessToken: string, productNo: number,
  imageBuffer: Buffer, imageName = "image.jpg",
): Promise<{ cdnUrl: string; raw: Record<string, string> }> {
  const base64 = imageBuffer.toString("base64");
  const data = await cafe24Api<{ image?: Record<string, string> }>(
    mallId, accessToken, "POST", `products/${productNo}/images`, {
      request: {
        image_upload_type: "A",
        image: base64,
        image_name: imageName,
        detail_image: base64,
      },
    },
  );
  const img = data.image ?? {};
  const cdnUrl = img.detail_image ?? img.big_image ?? img.image_url ?? img.url
    ?? Object.values(img).find((v): v is string => typeof v === "string" && v.startsWith("http"))
    ?? "";
  return { cdnUrl, raw: img };
}
