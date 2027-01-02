import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { requireAutomationAuth } from "@/lib/security/cron-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const TTS_URL = "https://api.x.ai/v1/tts";
const MAX_TEXT_CHARS = 60000;
const MAX_AUDIO_BYTES = 12 * 1024 * 1024;
const VOICES = new Set(["eve", "ara", "rex", "sal", "leo", "carina", "zagan", "helix", "orion", "luna"]);

function json(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
function authorizedAdminToken(request: Request): boolean {
  const expected = process.env.TRACER_ADMIN_TOKEN?.trim();
  const authorization = request.headers.get("authorization") ?? "";
  const supplied = authorization.slice(0, 7).toLowerCase() === "bearer " ? authorization.slice(7).trim() : "";
  if (!expected || !supplied) return false;
  const a = Buffer.from(expected), b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}
async function authorize(request: Request) {
  if (authorizedAdminToken(request)) return null;
  return requireAutomationAuth(request);
}
export async function GET(request: Request) {
  const authError = await authorize(request);
  if (authError) {
    return json({ ok: false, error: "studio_auth_failed", message: "管理トークンを確認してください。TRACER_ADMIN_TOKEN が本番環境に設定されているかも確認してください。" }, 401);
  }
  return json({
    ok: true,
    authenticated: true,
    providerConfigured: Boolean(process.env.XAI_API_KEY?.trim()),
    message: process.env.XAI_API_KEY?.trim()
      ? "認証成功。Grok TTS APIキーも設定されています。"
      : "認証成功。ただし XAI_API_KEY がサーバーに未設定です。音声生成はまだできません。",
  });
}

export async function POST(request: Request) {
  const authError = await authorize(request);
  if (authError) return authError;
  const apiKey = process.env.XAI_API_KEY;
  if (!apiKey) return json({ ok: false, error: "grok_tts_not_configured", message: "XAI_API_KEY is not configured on the server. No provider request was sent." }, 503);

  let input: Record<string, unknown>;
  try {
    const value: unknown = await request.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) return json({ ok: false, error: "invalid_json_object" }, 400);
    input = value as Record<string, unknown>;
  } catch { return json({ ok: false, error: "invalid_json" }, 400); }

  const text = typeof input.text === "string" ? input.text.trim() : "";
  const voiceId = typeof input.voiceId === "string" ? input.voiceId.trim().toLowerCase() : "";
  const language = typeof input.language === "string" ? input.language.trim() : "ja";
  if (!text || text.length > MAX_TEXT_CHARS) return json({ ok: false, error: "text_must_be_1_to_60000_characters" }, 400);
  if (!VOICES.has(voiceId)) return json({ ok: false, error: "unsupported_voice" }, 400);
  if (language !== "ja") return json({ ok: false, error: "unsupported_language" }, 400);

  try {
    const upstream = await fetch(TTS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text, voice_id: voiceId, language }),
      cache: "no-store",
      signal: AbortSignal.timeout(55_000),
    });
    if (!upstream.ok) {
      return json({ ok: false, error: "grok_tts_provider_failed", status: upstream.status, message: "Grok TTS request failed. No automatic retry was attempted." }, 502);
    }
    const contentType = (upstream.headers.get("content-type") || "").toLowerCase();
    if (!contentType.includes("audio/")) return json({ ok: false, error: "unexpected_audio_response" }, 502);
    const declared = Number(upstream.headers.get("content-length") || 0);
    if (declared > MAX_AUDIO_BYTES) {
      await upstream.body?.cancel();
      return json({ ok: false, error: "audio_size_out_of_range" }, 502);
    }
    if (!upstream.body) return json({ ok: false, error: "empty_audio_response" }, 502);
    const reader = upstream.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        total += next.value.byteLength;
        if (total > MAX_AUDIO_BYTES) throw new Error("audio_size_out_of_range");
        chunks.push(next.value);
      }
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      if (error instanceof Error && error.message === "audio_size_out_of_range") return json({ ok: false, error: "audio_size_out_of_range" }, 502);
      throw error;
    } finally { reader.releaseLock(); }
    if (!total) return json({ ok: false, error: "empty_audio_response" }, 502);
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new NextResponse(bytes, {
      status: 200,
      headers: {
        "Content-Type": contentType.includes("wav") ? "audio/wav" : "audio/mpeg",
        "Content-Length": String(bytes.byteLength),
        "Content-Disposition": 'inline; filename="tracer-grok-tts.mp3"',
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-AI-Voice": voiceId,
      },
    });
  } catch {
    return json({ ok: false, error: "grok_tts_unavailable", message: "The Grok TTS request failed or timed out. No automatic retry was attempted." }, 502);
  }
}
