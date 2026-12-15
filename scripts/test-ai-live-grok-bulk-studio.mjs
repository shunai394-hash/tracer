import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
const route=readFileSync("app/api/admin/ai-live/grok-tts/route.ts","utf8");
const page=readFileSync("public/ai-live-grok-bulk-studio.html","utf8");
test("Grok TTS bridge is server-side, authenticated, bounded and one-shot",()=>{
 assert.match(route,/process\.env\.XAI_API_KEY/);
 assert.match(route,/https:\/\/api\.x\.ai\/v1\/tts/);
 assert.match(route,/authorizedAdminToken\(request\)/);
 assert.match(route,/requireAutomationAuth\(request\)/);
 assert.match(route,/MAX_TEXT_CHARS = 60000/);
 assert.match(route,/MAX_AUDIO_BYTES = 12 \* 1024 \* 1024/);
 assert.match(route,/AbortSignal\.timeout/);
 assert.doesNotMatch(route,/console\.(?:log|error)/);
});
test("independent bulk studio requires explicit user action and confirms estimated spend",()=>{
 assert.match(page,/noindex,nofollow/);
 assert.match(page,/api\/admin\/ai-live\/grok-tts/);
 assert.match(page,/confirm\(/);
 assert.match(page,/generateOne/);
 assert.match(page,/この行を生成/);
 assert.match(page,/MP3保存/);
 assert.match(page,/tracer:grok-cast:/);
 assert.match(page,/localStorage\.setItem/);
 assert.match(page,/data-speaker/);
 assert.doesNotMatch(page,/XAI_API_KEY/);
});
