"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/lib/supabase";
import { keyFromR2Url } from "@/lib/r2Client";
import { sanitizeFilename } from "@/lib/format";
// jszip 은 다중 다운로드 시점에만 dynamic import — 초기 번들 크기 영향 X

// MD기능 [IMG] — 상품별 이미지 업로드/관리. (사장 결정 v3)
//   - 96px 카드 + auto-fill 그리드 (30~40장도 한 화면).
//   - 드래그앤드롭 (외부 파일 + 내부 카드 분류 이동) + 섹션별 [+] 백업 버튼.
//   - 사이즈 카드 하단 항상 표시. 호버 시 ✕ 삭제.
//   - Google Drive 식 선택: 카드 클릭 = 선택 토글. 선택 시 상단 액션바 (다운로드 / URL복사).
//   - 업로드 순차·대기줄 (원본 보존) + 진행률 디테일 (5/40, 현재 파일명, %) + 멈추면 자동 재시도, 그래도 실패면 skip.
//   - 순서 = 카드를 끌어서 변경 (sort_order). 카페24 전송·썸네일 GIF 도 이 순서를 따름. 대표(is_main) UI 없음.
//   - 업로드 등 진행 중에는 onBusyChange 로 알려 작업 창이 닫히거나 상품이 바뀌지 않게 함.

type Props = {
  productId: string;
  productName: string;
  onBusyChange: (busy: boolean) => void;
  onSaved: (productId: string) => void;
};

type ImageType = "thumbnail" | "detail" | "etc";

type ImageRow = {
  id: string;
  url: string;
  file_size: number | null;
  mime_type: string | null;
  image_type: ImageType;
  sort_order: number;
  is_main: boolean;
  created_at: string;
  stamp_label: string | null;
};

// 각인 텍스트 "아이보리(ivory)" → { base: "아이보리", annex: "ivory" } 로 역분해 (재각인 시 prefill 용)
function parseStampLabel(label: string | null): { base: string; annex: string } {
  if (!label) return { base: "", annex: "" };
  const m = label.match(/^(.*?)\((.*)\)\s*$/);
  if (m) return { base: m[1].trim(), annex: m[2].trim() };
  return { base: label, annex: "" };
}

type FailEntry = { name: string; reason: string };

type UploadJob = { file: File; type: ImageType };
const UPLOAD_TRIES = 3;
const STALL_MS = 30_000;   // 전송이 이 시간 동안 한 바이트도 안 나가면 끊고 다시 시도 (느린 회선은 안 끊음)
const REQUEST_MS = 20_000; // 서명·DB 기록 응답 대기

// 다시 해도 결과가 같은 실패 (용량 한도, 권한, 형식) — 재시도 안 함
class FatalUploadError extends Error {}

async function withRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (e) {
      if (e instanceof FatalUploadError || attempt >= UPLOAD_TRIES) throw e;
      await new Promise(r => setTimeout(r, attempt * 1000));
    }
  }
}

type StampRow = { id: string; url: string; current: string | null; base: string; annex: string };
const stampText = (r: StampRow) => (r.annex.trim() ? `${r.base}(${r.annex.trim()})` : r.base);

const IMAGE_TYPES: { code: ImageType; label: string }[] = [
  { code: "thumbnail", label: "썸네일" },
  { code: "detail",    label: "상세페이지" },
  { code: "etc",       label: "기타" },
];

function formatBytes(bytes: number | null): string {
  if (!bytes) return "-";
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

// URL → 다운로드 파일명. R2 key 끝부분 (uuid.ext) 만 추출.
function filenameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const last = u.pathname.split("/").filter(Boolean).pop();
    return last || "image.bin";
  } catch {
    return "image.bin";
  }
}

const INTERNAL_MIME = "application/x-floposs-image-id";

type DropTarget = { id: string; after: boolean };

function sectionRows(rows: ImageRow[], type: ImageType): ImageRow[] {
  return rows.filter(r => r.image_type === type).sort((a, b) => a.sort_order - b.sort_order);
}

// 커서에서 가장 가까운 카드와 그 앞/뒤. 카드 사이 틈이나 줄 끝 빈칸에 놓아도 자리가 정해진다.
function findDropTarget(e: React.DragEvent): DropTarget | null {
  let best: DropTarget | null = null;
  let bestDist = Infinity;
  for (const el of e.currentTarget.querySelectorAll<HTMLElement>("[data-image-id]")) {
    const r = el.getBoundingClientRect();
    const dx = Math.max(r.left - e.clientX, 0, e.clientX - r.right);
    const dy = Math.max(r.top - e.clientY, 0, e.clientY - r.bottom);
    const dist = dx * dx + dy * dy;
    if (dist < bestDist) {
      bestDist = dist;
      best = { id: el.dataset.imageId!, after: e.clientX > r.left + r.width / 2 };
    }
  }
  return best;
}

export default function ImagesSection({ productId, productName, onBusyChange, onSaved }: Props) {
  const [loading, setLoading] = useState(true);
  const [rows, setRows] = useState<ImageRow[]>([]);
  const [uploading, setUploading] = useState(false);
  // 진행률 디테일: 현재 N/총 + 현재 파일명 + 그 파일의 % (PUT 단계 추정)
  const [progress, setProgress] = useState<{ done: number; total: number; current: string; pct: number }>({
    done: 0, total: 0, current: "", pct: 0,
  });
  const [fails, setFails] = useState<FailEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [dragOverSection, setDragOverSection] = useState<ImageType | null>(null);
  // 카드를 놓을 자리 (파란 선) + 이동 저장 중
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const [moving, setMoving] = useState(false);
  // Google Drive 식 선택
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  // 다중 다운로드 (ZIP 생성) 진행 상태
  const [downloading, setDownloading] = useState(false);
  const [downloadStatus, setDownloadStatus] = useState<string>("");
  // 다중 삭제 진행 상태
  const [deleting, setDeleting] = useState(false);
  // URL 복사 직후 1.2초 동안 ✓ 피드백 표시 (Google Drive 식)
  const [copiedId, setCopiedId] = useState<string | null>(null);
  // 색상 라벨 각인 — 상품 variant 의 색상 옵션 목록 + 패널 상태
  const [colorOptions, setColorOptions] = useState<string[]>([]);
  // 여러 장 한 번에 — 사진마다 색상·영문. base "" = 각인 안 함
  const [stampRows, setStampRows] = useState<StampRow[] | null>(null);
  const [stamping, setStamping] = useState(false);
  const [stampProgress, setStampProgress] = useState<{ done: number; total: number } | null>(null);
  const [stampError, setStampError] = useState<string | null>(null);

  const fileRef = useRef<HTMLInputElement>(null);
  const pendingTypeRef = useRef<ImageType>("thumbnail");
  // 업로드 대기줄 — 올리는 중에 또 놓은 파일은 여기 뒤에 붙어 차례로 올라감
  const uploadQueueRef = useRef<UploadJob[]>([]);
  const uploadRunningRef = useRef(false);

  const busy = uploading || downloading || deleting || stamping || moving;
  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);

  // 업로드 중 새로고침·탭 닫기 = 남은 사진이 안 올라감 → 브라우저 경고
  useEffect(() => {
    if (!uploading) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [uploading]);

  const fetchImages = useCallback(async () => {
    setLoading(true);
    const { data, error: loadError } = await supabase
      .from("product_images")
      .select("id, url, file_size, mime_type, image_type, sort_order, is_main, created_at, stamp_label")
      .eq("product_id", productId)
      .order("image_type", { ascending: true })
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true });
    if (loadError) setError(`목록 불러오기 실패: ${loadError.message}`);
    else setRows((data ?? []) as ImageRow[]);
    setLoading(false);
  }, [productId]);

  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { fetchImages(); }, [fetchImages]);

  // 색상 각인 드롭다운용 — 상품(소비자) 표시명 기준 distinct 색상 옵션 목록
  useEffect(() => {
    (async () => {
      const { data } = await supabase
        .from("product_variants")
        .select("color, consumer_label_color, sort_order")
        .eq("product_id", productId)
        .eq("is_active", true)
        .order("sort_order", { ascending: true });
      const seen = new Set<string>();
      const labels: string[] = [];
      for (const v of (data ?? []) as { color: string | null; consumer_label_color: string | null }[]) {
        const label = (v.consumer_label_color ?? v.color ?? "").trim();
        if (label && !seen.has(label)) {
          seen.add(label);
          labels.push(label);
        }
      }
      setColorOptions(labels);
    })();
  }, [productId]);

  // PUT 진행률 — XMLHttpRequest 가 progress 이벤트 제공. fetch 는 미지원.
  function putWithProgress(url: string, file: File, onPct: (pct: number) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let timer: ReturnType<typeof setTimeout>;
      const watch = () => {
        clearTimeout(timer);
        timer = setTimeout(() => xhr.abort(), STALL_MS);
      };
      xhr.open("PUT", url);
      xhr.setRequestHeader("Content-Type", file.type);
      xhr.upload.onprogress = (e) => {
        watch();
        if (e.lengthComputable) onPct(Math.round((e.loaded / e.total) * 100));
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) resolve();
        else reject(new Error(`R2 PUT 실패 (${xhr.status})`));
      };
      xhr.onerror = () => reject(new Error("R2 네트워크 에러"));
      xhr.onabort = () => reject(new Error("전송이 멈춤"));
      xhr.onloadend = () => clearTimeout(timer);
      watch();
      xhr.send(file);
    });
  }

  async function signUpload(file: File): Promise<{ upload_url: string; public_url: string }> {
    const signRes = await fetch("/api/r2/sign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ product_id: productId, mime: file.type, file_size: file.size }),
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    if (signRes.ok) return await signRes.json();

    const j = await signRes.json().catch(() => ({}));
    // 한도 초과 (403 with quota) — 사용자에게 명확 안내
    if (signRes.status === 403 && j.quota) {
      const q = j.quota as { usage_bytes?: number; quota_bytes?: number; remaining_bytes?: number };
      const used = formatBytes(q.usage_bytes ?? 0);
      const total = formatBytes(q.quota_bytes ?? 0);
      const remain = formatBytes(q.remaining_bytes ?? 0);
      throw new FatalUploadError(`용량 한도 초과 — 사용 ${used} / 한도 ${total} (남은 ${remain}). 플랜 업그레이드가 필요합니다.`);
    }
    const message = j.error || `sign 실패 (${signRes.status})`;
    throw [400, 403, 404].includes(signRes.status) ? new FatalUploadError(message) : new Error(message);
  }

  async function uploadOne({ file, type }: UploadJob, sortOrder: number, isMain: boolean) {
    // 재시도마다 서명부터 새로 (서명 URL 은 5분이면 만료)
    const publicUrl = await withRetry(async () => {
      setProgress(p => ({ ...p, pct: 0 }));
      const { upload_url, public_url } = await signUpload(file);
      await putWithProgress(upload_url, file, pct => setProgress(p => ({ ...p, pct })));
      return public_url;
    });

    // id 를 미리 정해둠 — 저장은 됐는데 응답만 끊긴 경우 재시도해도 같은 사진이 두 줄 생기지 않음
    const id = crypto.randomUUID();
    await withRetry(async () => {
      const { error: insertError } = await supabase.from("product_images").insert({
        id,
        product_id: productId,
        url: publicUrl,
        file_size: file.size,
        mime_type: file.type,
        image_type: type,
        sort_order: sortOrder,
        is_main: isMain,
      }).abortSignal(AbortSignal.timeout(REQUEST_MS));
      if (insertError && !(insertError.code === "23505" && insertError.message.includes("pkey"))) {
        throw new Error(`DB 저장 실패: ${insertError.message}`);
      }
    });
  }

  // 업로드 — 외부 파일 (input change 또는 drop) → 지정 분류로 저장. 한 장씩 순차 처리.
  // 이미 올리는 중이면 대기줄에만 넣음: 따로 돌리면 먼저 끝난 쪽이 진행률·잠금을 풀어 중간에 멈춘 것처럼 보임.
  async function uploadFiles(files: FileList | File[], targetType: ImageType) {
    // 드래그앤드롭/브라우저 파일선택 순서는 OS/브라우저마다 제각각이라 파일명 자연정렬로 고정
    // (1, 2, 10 처럼 숫자를 문자열이 아닌 숫자로 비교 — "10" 이 "2" 보다 앞으로 밀리는 것 방지).
    const jobs = Array.from(files)
      .filter(f => f.type.startsWith("image/"))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }))
      .map(file => ({ file, type: targetType }));
    if (jobs.length === 0) return;

    uploadQueueRef.current.push(...jobs);
    if (uploadRunningRef.current) {
      setProgress(p => ({ ...p, total: p.total + jobs.length }));
      return;
    }

    uploadRunningRef.current = true;
    setError(null);
    setFails([]);
    setUploading(true);
    setProgress({ done: 0, total: jobs.length, current: "", pct: 0 });

    const nextSort = new Map(IMAGE_TYPES.map(t => [
      t.code,
      Math.max(-1, ...rows.filter(r => r.image_type === t.code).map(r => r.sort_order)) + 1,
    ]));
    let hadAny = rows.length > 0;

    try {
      // 목록을 새로 읽는 사이에 또 들어온 파일까지 비워질 때까지 반복
      while (uploadQueueRef.current.length > 0) {
        let job: UploadJob | undefined;
        while ((job = uploadQueueRef.current.shift())) {
          const { file, type } = job;
          setProgress(p => ({ ...p, current: file.name, pct: 0 }));
          const sortOrder = nextSort.get(type) ?? 0;
          try {
            await uploadOne(job, sortOrder, !hadAny);
            nextSort.set(type, sortOrder + 1);
            hadAny = true;  // 첫 장 이후로는 자동 is_main 안 줌
          } catch (e) {
            // 1개 실패해도 나머지 계속
            const reason = e instanceof Error ? e.message : String(e);
            setFails(prev => [...prev, { name: file.name, reason }]);
          }
          setProgress(p => ({ ...p, done: p.done + 1, current: "" }));
        }
        await fetchImages();
      }
    } finally {
      uploadRunningRef.current = false;
      setUploading(false);
    }
    onSaved(productId);
  }

  async function handleDelete(row: ImageRow) {
    if (!confirm("이 이미지를 삭제할까요?\n(R2 에서도 즉시 제거됩니다.)")) return;
    const { error: dbError } = await supabase.from("product_images").delete().eq("id", row.id);
    if (dbError) {
      alert(`DB 삭제 실패: ${dbError.message}`);
      return;
    }
    const key = keyFromR2Url(row.url);
    if (key) {
      await fetch("/api/r2/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key }),
      }).catch(() => {/* orphan 허용 */});
    }
    setSelectedIds(prev => {
      const next = new Set(prev);
      next.delete(row.id);
      return next;
    });
    await fetchImages();
    onSaved(productId);
  }

  // 카드 이동 — 같은 분류 안 순서 변경 + 다른 분류로 이동을 한 번에 처리.
  // target = 놓을 자리(기준 카드의 앞/뒤). 없으면 그 분류 맨 뒤.
  async function moveImages(ids: string[], targetType: ImageType, target: DropTarget | null) {
    const moved = new Set(ids);
    // 여러 장은 선택한 순서가 아니라 화면에 보이던 순서대로 옮긴다
    const movedRows = IMAGE_TYPES.flatMap(t => sectionRows(rows, t.code)).filter(r => moved.has(r.id));
    if (movedRows.length === 0) return;

    const section = sectionRows(rows, targetType);
    const targetIdx = target ? section.findIndex(r => r.id === target.id) : -1;
    const cut = targetIdx < 0 ? section.length : targetIdx + (target?.after ? 1 : 0);
    const ordered = [
      ...section.slice(0, cut).filter(r => !moved.has(r.id)),
      ...movedRows,
      ...section.slice(cut).filter(r => !moved.has(r.id)),
    ];
    if (ordered.length === section.length && ordered.every((r, i) => r.id === section[i].id)) return;

    const changes = ordered
      .map((r, i) => ({ row: r, sort: i }))
      .filter(c => c.row.sort_order !== c.sort || c.row.image_type !== targetType);
    const sortById = new Map(changes.map(c => [c.row.id, c.sort]));

    setMoving(true);
    setError(null);
    // 화면 먼저 반영 (실패하면 DB 값으로 되돌림)
    setRows(prev => prev.map(r => {
      const sort = sortById.get(r.id);
      return sort === undefined ? r : { ...r, image_type: targetType, sort_order: sort };
    }));
    setSelectedIds(new Set());
    try {
      const results = await Promise.all(changes.map(c =>
        supabase.from("product_images")
          .update({ image_type: targetType, sort_order: c.sort })
          .eq("id", c.row.id)
      ));
      const failed = results.find(r => r.error);
      if (failed?.error) {
        setError(`순서 저장 실패: ${failed.error.message}`);
        await fetchImages();
      }
      onSaved(productId);
    } finally {
      setMoving(false);
    }
  }

  // ── 다운로드 (presigned GET URL 정공법) ──
  // r2.dev public URL 은 fetch CORS quirk 가 있음 → S3 endpoint + attachment 헤더로 우회.
  async function fetchPresignedUrls(targets: ImageRow[]): Promise<string[]> {
    const items = targets.map(r => {
      const key = keyFromR2Url(r.url);
      return key ? { key, filename: filenameFromUrl(r.url) } : null;
    }).filter((x): x is { key: string; filename: string } => x !== null);
    if (items.length === 0) throw new Error("유효한 R2 key 가 없습니다");
    const res = await fetch("/api/r2/sign-get", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items }),
    });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.error || `sign-get 실패 (${res.status})`);
    }
    const { urls } = await res.json() as { urls: string[] };
    return urls;
  }

  async function downloadOne(row: ImageRow) {
    try {
      const [url] = await fetchPresignedUrls([row]);
      // presigned URL 에 attachment 헤더 박혀있어서 a.click() 만으로 다운로드 강제
      const a = document.createElement("a");
      a.href = url;
      a.download = filenameFromUrl(row.url);
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) {
      alert(`다운로드 실패: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function downloadSelected() {
    const targets = rows.filter(r => selectedIds.has(r.id));
    if (targets.length === 0) return;
    if (targets.length === 1) {
      await downloadOne(targets[0]);
      return;
    }
    // 2개+ = ZIP 묶기 (사용자 PC 메모리에서)
    setDownloading(true);
    try {
      setDownloadStatus("다운로드 URL 발급 중...");
      const urls = await fetchPresignedUrls(targets);

      const JSZipMod = (await import("jszip")).default;
      const zip = new JSZipMod();

      for (let i = 0; i < targets.length; i++) {
        setDownloadStatus(`이미지 받는 중... ${i + 1}/${targets.length}`);
        const res = await fetch(urls[i]);
        if (!res.ok) throw new Error(`fetch 실패 (${res.status})`);
        const buf = await res.arrayBuffer();
        zip.file(filenameFromUrl(targets[i].url), buf);
      }

      setDownloadStatus("ZIP 생성 중...");
      const blob = await zip.generateAsync({ type: "blob" });
      const safeName = sanitizeFilename(productName) || "images";
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${safeName}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      alert(`다운로드 실패: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setDownloading(false);
      setDownloadStatus("");
    }
  }

  async function deleteSelected() {
    const targets = rows.filter(r => selectedIds.has(r.id));
    if (targets.length === 0) return;
    if (!confirm(`선택한 ${targets.length}개 이미지를 삭제할까요?\n(R2 에서도 즉시 제거됩니다.)`)) return;
    setDeleting(true);
    try {
      const ids = targets.map(r => r.id);
      const { error: dbError } = await supabase.from("product_images").delete().in("id", ids);
      if (dbError) {
        alert(`DB 삭제 실패: ${dbError.message}`);
        return;
      }
      // R2 삭제는 best-effort (orphan 허용). 한 건씩 호출.
      await Promise.allSettled(targets.map(row => {
        const key = keyFromR2Url(row.url);
        if (!key) return Promise.resolve();
        return fetch("/api/r2/delete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key }),
        });
      }));
      setSelectedIds(new Set());
      await fetchImages();
      onSaved(productId);
    } finally {
      setDeleting(false);
    }
  }

  // ── 색상 라벨 각인 (여러 장 한 번에) ──
  // 화면 순서대로 줄 세움. 이미 각인한 사진 = 그 글자, 처음인 사진 = 색상 옵션 순서대로(1번째 사진=1번째 색 …),
  // 색이 모자라면 "각인 안 함". 사장은 틀린 것만 고치면 됨.
  function openStampPanel() {
    const targets = IMAGE_TYPES.flatMap(t => sectionRows(rows, t.code)).filter(r => selectedIds.has(r.id));
    if (targets.length === 0) return;
    let next = 0;
    setStampRows(targets.map(r => {
      if (r.stamp_label) {
        const { base, annex } = parseStampLabel(r.stamp_label);
        return { id: r.id, url: r.url, current: r.stamp_label, base, annex };
      }
      return { id: r.id, url: r.url, current: null, base: colorOptions[next++] ?? "", annex: "" };
    }));
    setStampError(null);
  }

  function closeStampPanel() {
    setStampRows(null);
    setStampError(null);
  }

  function editStampRow(id: string, patch: Partial<StampRow>) {
    setStampRows(prev => prev && prev.map(r => (r.id === id ? { ...r, ...patch } : r)));
  }

  // 바뀐 것만 한 장씩 차례로. 실패한 사진은 패널에 남기고 이유를 보여줌
  async function submitStamp() {
    if (!stampRows) return;
    const jobs = stampRows.filter(r => r.base && stampText(r) !== r.current);
    if (jobs.length === 0) { closeStampPanel(); return; }
    setStamping(true);
    setStampError(null);
    const failed: { row: StampRow; reason: string }[] = [];
    for (let i = 0; i < jobs.length; i++) {
      setStampProgress({ done: i, total: jobs.length });
      try {
        const res = await fetch("/api/products/stamp-image", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ image_id: jobs[i].id, text: stampText(jobs[i]) }),
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(j.error || `각인 실패 (${res.status})`);
      } catch (e) {
        failed.push({ row: jobs[i], reason: e instanceof Error ? e.message : String(e) });
      }
    }
    setStampProgress(null);
    setStamping(false);
    await fetchImages();
    onSaved(productId);
    if (failed.length === 0) {
      closeStampPanel();
      // 각인 완료 후 선택 해제 — 마우스로 일일이 풀고 다음 이미지 재선택할 필요 없게.
      setSelectedIds(new Set());
      return;
    }
    setStampRows(failed.map(f => f.row));
    setStampError(`${jobs.length}장 중 ${failed.length}장 실패 — ${failed[0].reason}. 남은 사진은 다시 누르면 재시도합니다.`);
  }

  async function copyOneUrl(row: ImageRow) {
    try {
      await navigator.clipboard.writeText(row.url);
      setCopiedId(row.id);
      setTimeout(() => setCopiedId(prev => prev === row.id ? null : prev), 1200);
    } catch {
      alert("클립보드 접근 실패 — 브라우저 권한을 확인하세요.");
    }
  }

  function toggleSelect(id: string) {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function clearSelection() {
    setSelectedIds(new Set());
  }

  // ── 드래그앤드롭 ──
  function onSectionDragOver(e: React.DragEvent, type: ImageType) {
    const types = Array.from(e.dataTransfer.types);
    const isFile = types.includes("Files");
    const isInternal = types.includes(INTERNAL_MIME);
    if (!isFile && !isInternal) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = isFile ? "copy" : "move";
    if (dragOverSection !== type) setDragOverSection(type);
    // 파일 업로드는 항상 맨 뒤에 붙으므로 자리 표시는 카드 이동일 때만
    const next = isInternal ? findDropTarget(e) : null;
    setDropTarget(prev => prev?.id === next?.id && prev?.after === next?.after ? prev : next);
  }
  function clearDragState() {
    setDragOverSection(null);
    setDropTarget(null);
  }
  function onSectionDragLeave(e: React.DragEvent) {
    if (e.currentTarget.contains(e.relatedTarget as Node)) return;
    clearDragState();
  }
  async function onSectionDrop(e: React.DragEvent, targetType: ImageType) {
    e.preventDefault();
    clearDragState();
    if (e.dataTransfer.files.length > 0) {
      await uploadFiles(e.dataTransfer.files, targetType);
      return;
    }
    // 내부 카드 이동 — payload 는 JSON 배열 (단일도 [id], 다중은 [id1, id2, ...])
    const payload = e.dataTransfer.getData(INTERNAL_MIME);
    if (!payload) return;
    let ids: string[] = [];
    try {
      const parsed = JSON.parse(payload);
      ids = Array.isArray(parsed) ? parsed : [];
    } catch {
      // 옛 format (단일 id 문자열) 호환
      ids = [payload];
    }
    if (busy) return;  // 업로드·저장 중에는 순서가 꼬일 수 있어 무시
    await moveImages(ids, targetType, findDropTarget(e));
  }
  function onCardDragStart(e: React.DragEvent, row: ImageRow) {
    // 끄는 카드가 선택된 상태면 → 선택된 모든 카드 함께 이동
    // 선택 안 된 카드면 → 그 카드만 단독 이동 (선택 영향 X)
    const ids = selectedIds.has(row.id) && selectedIds.size > 0
      ? Array.from(selectedIds)
      : [row.id];
    e.dataTransfer.setData(INTERNAL_MIME, JSON.stringify(ids));
    e.dataTransfer.effectAllowed = "move";

    // 다중 이동 시 custom drag image — "{N}개 이동 중" chip
    if (ids.length > 1) {
      const chip = document.createElement("div");
      chip.textContent = `${ids.length}개 이동 중`;
      chip.style.cssText = [
        "position: absolute",
        "top: -9999px",
        "left: -9999px",
        "padding: 6px 12px",
        "background: #3b82f6",
        "color: white",
        "font-size: 12px",
        "font-weight: 600",
        "border-radius: 999px",
        "box-shadow: 0 4px 6px rgba(0,0,0,0.1)",
        "pointer-events: none",
        "white-space: nowrap",
      ].join("; ");
      document.body.appendChild(chip);
      e.dataTransfer.setDragImage(chip, 20, 20);
      // chip 은 다음 tick 에 제거 (브라우저가 drag image snapshot 떠간 직후)
      setTimeout(() => document.body.removeChild(chip), 0);
    }
  }

  function triggerFilePicker(type: ImageType) {
    pendingTypeRef.current = type;
    fileRef.current?.click();
  }
  function onFileInputChange(e: React.ChangeEvent<HTMLInputElement>) {
    if (e.target.files) uploadFiles(e.target.files, pendingTypeRef.current);
    e.target.value = "";  // 같은 파일을 다시 골라도 동작하게 (파일 목록은 위에서 이미 복사됨)
  }

  const totalBytes = rows.reduce((sum, r) => sum + (r.file_size ?? 0), 0);
  const selectedCount = selectedIds.size;
  const hasSelection = selectedCount > 0;

  return (
    <section aria-label="상품 이미지">
        {/* 헤더: 선택 모드 vs 기본 모드. 스크롤해도 선택 작업·진행률이 보이게 고정 */}
        {hasSelection ? (
          <div className="sticky top-0 z-10 px-6 py-3 border-b border-gray-200 flex items-center justify-between bg-blue-50">
            <div className="flex items-center gap-3">
              <button onClick={clearSelection}
                disabled={downloading || deleting}
                title="선택 해제"
                className="w-6 h-6 flex items-center justify-center border border-gray-300 rounded text-gray-700 hover:bg-white disabled:opacity-50">✕</button>
              <span className="text-sm font-bold text-black">{selectedCount}개 선택</span>
              {downloading && <span className="text-[11px] text-gray-600">{downloadStatus}</span>}
              {deleting && <span className="text-[11px] text-gray-600">삭제 중...</span>}
            </div>
            <div className="flex gap-2">
              {(
                <button onClick={openStampPanel}
                  disabled={downloading || deleting || stamping || colorOptions.length === 0}
                  title={colorOptions.length === 0 ? "상품에 색상 옵션이 없습니다" : undefined}
                  className="text-xs px-3 py-1.5 bg-white border border-gray-300 text-gray-700 rounded hover:bg-gray-50 disabled:opacity-50">
                  🏷 색상 각인{selectedCount > 1 ? ` (${selectedCount})` : ""}
                </button>
              )}
              <button onClick={downloadSelected}
                disabled={downloading || deleting}
                className="text-xs px-3 py-1.5 bg-black text-white rounded hover:bg-gray-800 disabled:bg-gray-400">
                ⬇ 다운로드 ({selectedCount})
              </button>
              <button onClick={deleteSelected}
                disabled={downloading || deleting}
                className="text-xs px-3 py-1.5 bg-red-600 text-white rounded hover:bg-red-700 disabled:bg-gray-400">
                🗑 삭제 ({selectedCount})
              </button>
            </div>
          </div>
        ) : (
          <div className="sticky top-0 z-10 px-6 py-3 border-b border-gray-200 flex items-start justify-between bg-white">
            <h4 className="text-sm font-bold text-black">이미지</h4>
            <div className="text-[11px] text-gray-500 text-right min-w-[180px]">
              <div>{rows.length}장 · {formatBytes(totalBytes)}</div>
              {uploading && (
                <div className="mt-1 space-y-0.5">
                  <div className="text-gray-700 font-medium">
                    [{progress.done + (progress.current ? 1 : 0)}/{progress.total}] 업로드 중
                  </div>
                  <div className="text-gray-500 truncate" title={progress.current}>
                    {progress.current}
                  </div>
                  <div className="w-full h-1 bg-gray-200 rounded overflow-hidden">
                    <div className="h-full bg-blue-500 transition-all"
                      style={{ width: `${progress.pct}%` }} />
                  </div>
                </div>
              )}
              {!uploading && fails.length > 0 && (
                <div className="mt-1 text-red-600 max-w-[220px]">
                  실패 {fails.length}건:
                  <ul className="mt-0.5 text-[10px] leading-tight">
                    {fails.slice(0, 3).map((f, i) => (
                      <li key={i} className="truncate" title={`${f.name}: ${f.reason}`}>
                        · {f.name} — {f.reason}
                      </li>
                    ))}
                    {fails.length > 3 && <li>· 외 {fails.length - 3}건</li>}
                  </ul>
                </div>
              )}
              {error && <div className="mt-1 text-red-600 max-w-[220px]">{error}</div>}
            </div>
          </div>
        )}

        {stampRows && (
          <div className="px-6 py-3 border-b border-gray-100 bg-amber-50/50 space-y-1.5">
            <div className="flex items-center gap-3 text-[11px] text-gray-500">
              <span className="w-10 shrink-0" />
              <span className="w-[130px]">색상 옵션</span>
              <span className="w-[110px]">영문 보조 (선택)</span>
              <span>미리보기</span>
            </div>
            {stampRows.map(r => (
              <div key={r.id} className="flex items-center gap-3">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={r.current ? `${r.url}?stamp=${encodeURIComponent(r.current)}` : r.url} alt=""
                  className="w-10 h-10 object-cover rounded border border-gray-200 bg-white shrink-0" />
                <select value={r.base} onChange={e => editStampRow(r.id, { base: e.target.value })} disabled={stamping}
                  aria-label="색상 옵션"
                  className="text-xs border border-gray-300 rounded px-2 py-1.5 bg-white w-[130px]">
                  {colorOptions.map(c => <option key={c} value={c}>{c}</option>)}
                  {r.base && !colorOptions.includes(r.base) && <option value={r.base}>{r.base}</option>}
                  <option value="">각인 안 함</option>
                </select>
                <input value={r.annex} onChange={e => editStampRow(r.id, { annex: e.target.value })} disabled={stamping || !r.base}
                  placeholder="예: ivory" aria-label="영문 보조"
                  className="text-xs border border-gray-300 rounded px-2 py-1.5 w-[110px] disabled:bg-gray-50" />
                <span className="text-xs min-w-0 truncate">
                  {!r.base
                    ? <span className="text-gray-400">각인 안 함</span>
                    : <span className="font-bold text-black">{stampText(r)}</span>}
                  {r.base && stampText(r) === r.current && <span className="ml-1.5 text-gray-400">(그대로)</span>}
                </span>
              </div>
            ))}
            <div className="flex items-center gap-2 pt-1">
              <span className="text-xs text-gray-600 flex-1">
                {stampProgress ? `${stampProgress.done + 1}/${stampProgress.total} 각인 중...` : ""}
              </span>
              <button onClick={closeStampPanel} disabled={stamping}
                className="text-xs px-3 py-1.5 border border-gray-300 rounded text-gray-700 hover:bg-white disabled:opacity-50">
                취소
              </button>
              {(() => {
                const n = stampRows.filter(r => r.base && stampText(r) !== r.current).length;
                return (
                  <button onClick={submitStamp} disabled={stamping || n === 0}
                    className="text-xs px-3 py-1.5 bg-black text-white rounded hover:bg-gray-800 disabled:bg-gray-400">
                    {stamping ? "각인 중..." : `각인 (${n}장)`}
                  </button>
                );
              })()}
            </div>
            {stampError && <div className="text-[11px] text-red-600">{stampError}</div>}
          </div>
        )}

        <input ref={fileRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,image/gif,image/avif"
          multiple
          onChange={onFileInputChange}
          className="hidden" />

        <div className="px-6 py-4 space-y-4">
          {loading ? (
            <p className="text-xs text-gray-400 text-center py-6">불러오는 중...</p>
          ) : (
            IMAGE_TYPES.map(t => {
              const section = sectionRows(rows, t.code);
              const isDragOver = dragOverSection === t.code;
              return (
                <section key={t.code}
                  onDragOver={e => onSectionDragOver(e, t.code)}
                  onDragLeave={onSectionDragLeave}
                  onDrop={e => onSectionDrop(e, t.code)}
                  className={`rounded-lg border-2 border-dashed transition-colors p-3 ${
                    isDragOver
                      ? "border-blue-500 bg-blue-50/50"
                      : "border-gray-200 bg-gray-50/30 hover:border-gray-300"
                  }`}>
                  <div className="flex items-center justify-between mb-2">
                    <h4 className="text-sm font-bold text-black flex items-center gap-2">
                      {t.label}
                      <span className="text-[11px] text-gray-400 font-normal">({section.length}장{section.length > 1 ? " · 끌어서 순서 변경" : ""})</span>
                    </h4>
                    <button onClick={() => triggerFilePicker(t.code)}
                      className="text-[11px] px-2 py-0.5 border border-gray-300 rounded text-gray-700 hover:bg-white">
                      + 추가
                    </button>
                  </div>

                  {section.length === 0 ? (
                    <p className="text-[11px] text-gray-400 text-center py-6 select-none">
                      파일을 끌어다 놓거나 [+ 추가] 버튼으로 업로드
                    </p>
                  ) : (
                    <ul className="grid gap-2"
                      style={{ gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))" }}>
                      {section.map(row => {
                        const isSelected = selectedIds.has(row.id);
                        return (
                          <li key={row.id}
                            data-image-id={row.id}
                            draggable={!busy}
                            onDragEnd={clearDragState}
                            style={dropTarget?.id === row.id
                              ? { boxShadow: `${dropTarget.after ? 5 : -5}px 0 0 0 #2563eb` }
                              : undefined}
                            onDragStart={e => onCardDragStart(e, row)}
                            onClick={() => toggleSelect(row.id)}
                            className={`group relative border rounded-md overflow-hidden cursor-pointer transition-all ${
                              isSelected
                                ? "border-blue-500 ring-2 ring-blue-300 bg-blue-50"
                                : "border-gray-200 bg-white hover:border-gray-400"
                            }`}>
                            <div className="relative aspect-square bg-gray-50">
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img
                                src={row.stamp_label ? `${row.url}?stamp=${encodeURIComponent(row.stamp_label)}` : row.url}
                                alt=""
                                className="w-full h-full object-cover pointer-events-none"
                                loading="lazy" />
                              {/* 🏷 각인됨 표시 좌하단 */}
                              {row.stamp_label && (
                                <div title={`각인: ${row.stamp_label}`}
                                  className="absolute bottom-1 left-1 w-5 h-5 flex items-center justify-center rounded bg-black/70 text-[11px]">
                                  🏷
                                </div>
                              )}
                              {/* 좌상단: 체크박스 (선택 시 항상, 호버 시 표시) */}
                              <div className={`absolute top-1 left-1 w-5 h-5 flex items-center justify-center rounded transition-opacity text-xs ${
                                isSelected
                                  ? "bg-blue-500 text-white opacity-100"
                                  : "bg-white/80 border border-gray-300 text-transparent opacity-0 group-hover:opacity-100"
                              }`}>
                                {isSelected ? "✓" : ""}
                              </div>
                              {/* ✕ 삭제 우상단 (호버 시) */}
                              <button onClick={e => { e.stopPropagation(); handleDelete(row); }}
                                title="삭제"
                                className="absolute top-1 right-1 w-5 h-5 bg-black/70 text-white rounded text-xs leading-none opacity-0 group-hover:opacity-100 transition-opacity hover:bg-red-600">
                                ✕
                              </button>
                              {/* 🔗 URL 복사 우하단 (호버 시) — 체크박스와 멀리 분리해서 오클릭 방지 */}
                              <button onClick={e => { e.stopPropagation(); copyOneUrl(row); }}
                                title="URL 복사"
                                className={`absolute bottom-1 right-1 w-5 h-5 flex items-center justify-center rounded text-[11px] transition-opacity ${
                                  copiedId === row.id
                                    ? "bg-green-500 text-white opacity-100"
                                    : "bg-black/70 text-white opacity-0 group-hover:opacity-100 hover:bg-gray-800"
                                }`}>
                                {copiedId === row.id ? "✓" : "🔗"}
                              </button>
                            </div>
                            <div className="px-1.5 py-0.5 text-[10px] text-gray-500 text-center border-t border-gray-100 bg-white">
                              {formatBytes(row.file_size)}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              );
            })
          )}
        </div>
    </section>
  );
}
