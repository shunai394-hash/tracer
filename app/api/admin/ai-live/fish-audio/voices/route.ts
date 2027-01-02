import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { requireAutomationAuth } from "@/lib/security/cron-auth";
import { listLicensedJapaneseVoices } from "@/lib/ai-live/fish-audio-public-voices";
import { getConsentedCustomJapaneseVoices } from "@/lib/ai-live/fish-audio-consented-custom-voices";
import { listPrivateDramaChildVoices } from "@/lib/ai-live/fish-audio-private-drama-voices";
import { listPrivateDramaCloneVoices } from "@/lib/ai-live/fish-audio-private-drama-clone-voices";
import { FishAudioModelLookupError, listTracerDramaCharacterVoices, resolveFishAudioModelVoice } from "@/lib/ai-live/fish-audio-drama-character-voices";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

function authorizedAdminToken(request: Request): boolean {
  const expected = process.env.TRACER_ADMIN_TOKEN;
  const authorization = request.headers.get("authorization") ?? "";
  const supplied = authorization.slice(0, 7).toLowerCase() === "bearer " ? authorization.slice(7).trim() : "";
  if (!expected || !supplied) return false;
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
}

function json(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

export async function GET(request: Request) {
  if (!authorizedAdminToken(request)) {
    const authError = await requireAutomationAuth(request);
    if (authError) return authError;
  }

  const apiKey = process.env.FISH_AUDIO_API_KEY;
  if (!apiKey) {
    return json({ ok: false, error: "fish_audio_not_configured", message: "FISH_AUDIO_API_KEY is not configured." }, 503);
  }

  let registeredVoices: Array<{ id: string; title: string; description: string; languages: string[]; tags: string[]; source: "id_registered" }> = [];
  let voiceRegistryAvailable = true;
  try {
    const db = createSupabaseAdminClient();
    const { data, error } = await db.from("fish_audio_registered_voices").select("model_id,title,metadata").order("updated_at", { ascending: false });
    if (error) throw error;
    registeredVoices = (data ?? []).map((row) => ({
      id: row.model_id,
      title: row.title,
      description: "TRACER共通登録・Fish Audio ID照合済み",
      languages: ["ja"],
      tags: ["Fish Audio登録モデル", "TRACER共通登録"],
      source: "id_registered" as const,
    }));
  } catch {
    // The catalogue must still expose the explicitly assigned, Fish Audio-verified
    // drama voices when the registry database is temporarily unavailable.
    // Do not turn a registry outage into an empty voice list.
    voiceRegistryAvailable = false;
  }

  const customVoices = getConsentedCustomJapaneseVoices();
  let publicVoices: Awaited<ReturnType<typeof listLicensedJapaneseVoices>> = [];
  let publicLibraryAvailable = true;
  let privateChildVoices: Awaited<ReturnType<typeof listPrivateDramaChildVoices>> = [];
  let privateCloneVoices: Awaited<ReturnType<typeof listPrivateDramaCloneVoices>> = [];
  let dramaCharacterVoices: Awaited<ReturnType<typeof listTracerDramaCharacterVoices>> = [];
  let privateChildLibraryAvailable = true;
  const [publicResult, privateChildResult, privateCloneResult, dramaCharacterResult] = await Promise.allSettled([
    listLicensedJapaneseVoices(apiKey),
    listPrivateDramaChildVoices(apiKey),
    listPrivateDramaCloneVoices(apiKey),
    listTracerDramaCharacterVoices(apiKey),
  ]);
  if (publicResult.status === "fulfilled") {
    publicVoices = publicResult.value;
  } else {
    publicLibraryAvailable = false;
  }
  if (privateChildResult.status === "fulfilled") {
    privateChildVoices = privateChildResult.value;
  } else {
    privateChildLibraryAvailable = false;
  }
  if (privateCloneResult.status === "fulfilled") {
    privateCloneVoices = privateCloneResult.value;
  }
  if (dramaCharacterResult.status === "fulfilled") {
    dramaCharacterVoices = dramaCharacterResult.value;
  }

  // Automatically add fixed drama-character IDs to the shared registry only
  // after Fish Audio has confirmed that each model is accessible and TTS-capable.
  // This removes the need for a separate manual ID-registration step while
  // keeping inaccessible or unverified IDs out of the registry.
  const missingCharacterVoices = dramaCharacterVoices.filter(
    (voice) => !registeredVoices.some((registered) => registered.id === voice.id),
  );
  if (missingCharacterVoices.length > 0) {
    const db = createSupabaseAdminClient();
    const { error: registrationError } = await db.from("fish_audio_registered_voices").upsert(
      missingCharacterVoices.map((voice) => ({
        model_id: voice.id,
        title: voice.title,
        model_type: "tts",
        model_state: "verified",
        metadata: { verified_by: "fish_audio_model_api", language: "ja", source: "tracer_drama_character_voice" },
        updated_at: new Date().toISOString(),
      })),
      { onConflict: "model_id" },
    );
    if (!registrationError) {
      registeredVoices = [
      ...registeredVoices,
      ...missingCharacterVoices.map((voice) => ({
        id: voice.id,
        title: voice.title,
        description: "TRACER共通登録・Fish Audio ID照合済み",
        languages: ["ja"],
        tags: ["Fish Audio登録モデル", "TRACER共通登録"],
        source: "id_registered" as const,
      })),
      ];
    }
  }
  // Always surface Fish Audio-verified assigned drama voices, even if saving
  // their registry rows failed. This is a read-path fallback, not a DB mutation.
  for (const voice of dramaCharacterVoices) {
    if (!registeredVoices.some((registered) => registered.id === voice.id)) {
      registeredVoices.push({
        id: voice.id,
        title: voice.title,
        description: voice.description,
        languages: voice.languages,
        tags: voice.tags,
        source: "id_registered",
      });
    }
  }

  // Count only voices actually added to the combined catalogue. A character ID
  // already present in the shared registry belongs to that registry bucket
  // and must not be counted again as a role-specific voice.
  const uniqueDramaCharacterVoices = dramaCharacterVoices.filter(
    (voice) => !registeredVoices.some((registered) => registered.id === voice.id),
  );
  const voices = [
    ...publicVoices.map((voice) => ({ ...voice, source: "public_licensed" as const })),
    ...registeredVoices,
    ...customVoices,
    ...privateCloneVoices.map((voice) => ({ ...voice, source: "user_provided_clone" as const, consentStatus: "confirmed" as const })),
    ...uniqueDramaCharacterVoices.map((voice) => ({ ...voice, source: "private_drama_character" as const })),
    ...privateChildVoices.map((voice) => ({ ...voice, source: "private_voice_design" as const })),
  ];
  return json({
    ok: true,
    voices,
    count: voices.length,
    registeredVoiceCount: registeredVoices.length,
    voiceRegistryAvailable,
    publicLicensedCount: publicVoices.length,
    consentedCustomCount: customVoices.length,
    privateChildVoiceCount: privateChildVoices.length,
    privateDramaCloneCount: privateCloneVoices.length,
    dramaCharacterVoiceCount: uniqueDramaCharacterVoices.length,
    privateChildLibraryAvailable,
    publicLibraryAvailable,
    language: "ja",
  });
}


/** Verify and register a user-supplied Fish Audio TTS model ID. */
export async function POST(request: Request) {
  if (!authorizedAdminToken(request)) {
    const authError = await requireAutomationAuth(request);
    if (authError) return authError;
  }
  const apiKey = process.env.FISH_AUDIO_API_KEY;
  if (!apiKey) return json({ ok: false, error: "fish_audio_not_configured", message: "FISH_AUDIO_API_KEY is not configured." }, 503);
  let input: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ ok: false, error: "invalid_json_object" }, 400);
    input = parsed as Record<string, unknown>;
  } catch { return json({ ok: false, error: "invalid_json" }, 400); }
  const id = typeof input.id === "string" ? input.id.trim() : "";
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(id) || !title || title.length > 60) {
    return json({ ok: false, error: "invalid_voice_registration", message: "モデルIDと60文字以内の表示名を入力してください。" }, 400);
  }
  try {
    const voice = await resolveFishAudioModelVoice(apiKey, id, title);
    if (!voice) return json({ ok: false, error: "fish_audio_model_not_accessible", message: "このIDのTTSモデルをFish Audioアカウントから確認できません。IDとAPIキーのアカウントを確認してください。" }, 404);
    const db = createSupabaseAdminClient();
    const { error: saveError } = await db.from("fish_audio_registered_voices").upsert({
      model_id: id,
      title: title.trim(),
      model_type: "tts",
      model_state: "verified",
      metadata: { verified_by: "fish_audio_model_api", language: "ja" },
      updated_at: new Date().toISOString(),
    }, { onConflict: "model_id" });
    if (saveError) {
      return json({ ok: false, error: "voice_registry_save_failed", message: "Fish Audioでの照合は成功しましたが、TRACER共通台帳への保存に失敗しました。登録完了にはなっていません。" }, 503);
    }
    return json({ ok: true, voice: { ...voice, source: "id_registered" } });
  } catch {
    return json({ ok: false, error: "fish_audio_model_lookup_unavailable", message: "Fish Audioへのモデル照会に失敗しました。時間をおいて再試行してください。" }, 502);
  }
}

/** Remove a user-added voice from the TRACER catalogue only; never delete the model from Fish Audio. */
export async function DELETE(request: Request) {
  if (!authorizedAdminToken(request)) {
    const authError = await requireAutomationAuth(request);
    if (authError) return authError;
  }
  let input: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ ok: false, error: "invalid_json_object" }, 400);
    input = parsed as Record<string, unknown>;
  } catch { return json({ ok: false, error: "invalid_json" }, 400); }
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(id)) return json({ ok: false, error: "invalid_voice_id" }, 400);
  const protectedIds = new Set(["7478a76f38974bd2afa89c1bbe6831c7", "160840e5c583459d89dc5521e7f175e5"]);
  if (protectedIds.has(id)) return json({ ok: false, error: "protected_voice", message: "蒼真・美月の固定ボイスは誤削除防止のため、この画面から削除できません。" }, 409);
  try {
    const db = createSupabaseAdminClient();
    const { data, error } = await db.from("fish_audio_registered_voices").delete().eq("model_id", id).select("model_id").maybeSingle();
    if (error) throw error;
    if (!data) return json({ ok: false, error: "voice_not_found", message: "TRACER共通ボイス台帳に登録が見つかりません。" }, 404);
    return json({ ok: true, id, message: "TRACER共通ボイス一覧から削除しました。Fish Audio側のモデルと過去のドラマ配役は削除していません。" });
  } catch {
    return json({ ok: false, error: "voice_delete_failed", message: "ボイス一覧から削除できませんでした。" }, 503);
  }
}
