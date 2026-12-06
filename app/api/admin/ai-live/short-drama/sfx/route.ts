import { randomUUID, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { requireAutomationAuth } from "@/lib/security/cron-auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { getSupabasePublicConfig } from "@/lib/config/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const BUCKET = "tracer-drama-bgm";
const PREFIX = "sfx";
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const PAGE_SIZE = 100;
const MAX_TRACKS = 1000;
const TYPES: Record<string, string> = {
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4",
};
const CATEGORIES = new Set([
  "電話・スマホ", "生活音", "人・場所", "移動・乗り物", "自然・天候",
  "ドラマ・映画演出", "機械・電子音", "その他",
]);

function authorizedAdminToken(request: Request): boolean {
  const expected = process.env.TRACER_ADMIN_TOKEN;
  const authorization = request.headers.get("authorization") ?? "";
  const supplied = authorization.toLowerCase().startsWith("bearer ") ? authorization.slice(7).trim() : "";
  if (!expected || !supplied) return false;
  const a = Buffer.from(expected), b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}
async function authorize(request: Request) {
  if (authorizedAdminToken(request)) return null;
  return requireAutomationAuth(request);
}
function json(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

export async function GET(request: Request) {
  const authError = await authorize(request);
  if (authError) return authError;
  try {
    const storage = createSupabaseAdminClient().storage.from(BUCKET);
    const requestedCategory = new URL(request.url).searchParams.get("category");
    const objects: Array<{ name: string; created_at?: string | null }> = [];
    for (let offset = 0; offset < MAX_TRACKS; offset += PAGE_SIZE) {
      const { data: page, error } = await storage.list(PREFIX, {
        limit: PAGE_SIZE, offset, sortBy: { column: "name", order: "asc" },
      });
      if (error) throw error;
      objects.push(...(page ?? []));
      if (!page || page.length < PAGE_SIZE) break;
    }
    const sounds = (await Promise.all(objects.filter(item => /\.(mp3|wav|ogg|m4a)$/i.test(item.name)).map(async item => {
      const [categoryKey, ...rest] = item.name.split("--");
      let title = rest.join("--").replace(/\.(mp3|wav|ogg|m4a)$/i, "");
      try { title = decodeURIComponent(title); } catch { /* retain safe object title */ }
      const category = CATEGORIES.has(categoryKey) ? categoryKey : "その他";
      if (requestedCategory && requestedCategory !== "すべて" && category !== requestedCategory) return null;
      const { data, error } = await storage.createSignedUrl(PREFIX + "/" + item.name, 60 * 60);
      if (error) throw error;
      return { name: item.name, title, category, url: data.signedUrl, createdAt: item.created_at ?? null };
    })))).filter(Boolean);
    sounds.sort((a, b) => a!.title.localeCompare(b!.title, "ja"));
    return json({ ok: true, sounds, truncated: objects.length >= MAX_TRACKS });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error("[DRAMA SFX LIBRARY FAILED]", detail);
    return json({ ok: false, error: "sfx_library_unavailable", detail: detail.slice(0, 300) }, 503);
  }
}

export async function POST(request: Request) {
  const authError = await authorize(request);
  if (authError) return authError;
  try {
    const body = await request.json() as { action?: string; fileName?: string; size?: number; contentType?: string; category?: string };
    if (body.action !== "prepare") return json({ ok: false, error: "unsupported_action" }, 400);
    const fileName = String(body.fileName ?? "").normalize("NFKC").trim();
    const size = Number(body.size ?? 0);
    const extension = fileName.split(".").pop()?.toLowerCase() ?? "";
    if (!TYPES[extension] || !Number.isSafeInteger(size) || size < 1 || size > MAX_FILE_BYTES) {
      return json({ ok: false, error: "audio_file_invalid", message: "MP3/WAV/OGG/M4A、1ファイル20MB以下にしてください。", maxBytes: MAX_FILE_BYTES }, 400);
    }
    const contentType = String(body.contentType || TYPES[extension]).toLowerCase();
    if (contentType !== TYPES[extension] && !(extension === "mp3" && contentType === "audio/mp3")) {
      return json({ ok: false, error: "audio_type_mismatch" }, 415);
    }
    const category = CATEGORIES.has(String(body.category)) ? String(body.category) : "その他";
    const title = fileName.replace(/\.[^.]+$/, "").slice(0, 100) || "sound-effect";
    const objectName = PREFIX + "/" + category + "--" + encodeURIComponent(title) + "--" + randomUUID() + "." + extension;
    const supabase = createSupabaseAdminClient();
    const { data, error } = await supabase.storage.from(BUCKET).createSignedUploadUrl(objectName, { upsert: false });
    if (error) throw error;
    const { url } = getSupabasePublicConfig();
    return json({ ok: true, upload: { url: new URL(data.signedUrl, url).toString(), token: data.token, path: data.path }, sound: { name: objectName, title, category } }, 201);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error("[DRAMA SFX UPLOAD PREPARE FAILED]", detail);
    return json({ ok: false, error: "sfx_upload_prepare_failed", detail: detail.slice(0, 300) }, 503);
  }
}

export async function DELETE(request: Request) {
  const authError = await authorize(request);
  if (authError) return authError;
  try {
    const body = await request.json() as { name?: string };
    const name = String(body.name ?? "");
    if (!name.startsWith(PREFIX + "/") || name.includes("..") || !/\.(mp3|wav|ogg|m4a)$/i.test(name)) {
      return json({ ok: false, error: "invalid_sound_path" }, 400);
    }
    const { error } = await createSupabaseAdminClient().storage.from(BUCKET).remove([name]);
    if (error) throw error;
    return json({ ok: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error("[DRAMA SFX DELETE FAILED]", detail);
    return json({ ok: false, error: "sfx_delete_failed", detail: detail.slice(0, 300) }, 503);
  }
}
