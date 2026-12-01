// supabase/functions/store-tts-generate/index.ts
//
// 사업자 안내방송 — 문구를 음성(mp3)으로 만든다 (0574).
//
// 호출: 사업자 화면(/business/announcements) → supabase.functions.invoke('store-tts-generate')
//   headers: Authorization: Bearer <로그인 토큰>
//   body: { text: string, speed?: number(0.8~1.2) }
//
// 순서
//   1) 로그인 확인 → _store_tts_precheck (사업자 요금제 · 200자 · 금칙어 · 하루 50번)
//   2) 음성 생성 서버(MeloTTS, services/tts-server) 호출 — 숫자는 서버가 한글로 풀어 읽는다
//   3) enterprise-announcements 버킷 store-tts/<uid>/<랜덤>.mp3 로 업로드 (service role)
//   4) { file_path, file_url, spoken_text, duration_seconds } 반환 — 등록은 화면이 store_tts_announcement_create 로
//
// 환경변수 (Supabase → Edge Functions → Secrets)
//   TTS_SERVER_URL      음성 생성 서버 주소 (예: https://<아이디>-srr-tts.hf.space)
//   TTS_SHARED_SECRET   음성 생성 서버와 같은 비밀값

import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const TTS_SERVER_URL = (Deno.env.get('TTS_SERVER_URL') ?? '').replace(/\/+$/, '');
const TTS_SHARED_SECRET = (Deno.env.get('TTS_SHARED_SECRET') ?? '').trim();

const BUCKET = 'enterprise-announcements';
// 무료 서버는 잠들어 있으면 깨는 데 1분 가까이 걸린다.
const TTS_TIMEOUT_MS = 110_000;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json' } });
}

function fail(status: number, reason: string, message: string): Response {
  return json({ ok: false, reason, message }, status);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return fail(405, 'method', 'POST 만 받아요.');
  if (!TTS_SERVER_URL || !TTS_SHARED_SECRET) {
    console.error('[store-tts-generate] TTS_SERVER_URL / TTS_SHARED_SECRET missing');
    return fail(503, 'not_configured', '음성 만들기 기능이 아직 준비되지 않았어요. 고객센터에 문의해 주세요.');
  }

  const token = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return fail(401, 'unauthorized', '로그인이 필요해요.');
  const sbUser = createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data: userRes, error: userErr } = await sbUser.auth.getUser();
  const uid = userRes?.user?.id;
  if (userErr || !uid) return fail(401, 'unauthorized', '로그인이 필요해요.');

  let text = '';
  let speed = 1.0;
  try {
    const body = await req.json();
    text = typeof body?.text === 'string' ? body.text : '';
    if (typeof body?.speed === 'number' && Number.isFinite(body.speed)) {
      speed = Math.min(1.2, Math.max(0.8, body.speed));
    }
  } catch {
    return fail(400, 'bad_request', '요청 형식이 올바르지 않아요.');
  }

  const sb = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false } });
  const { data: check, error: checkErr } = await sb.rpc('_store_tts_precheck', { p_user_id: uid, p_text: text });
  if (checkErr) {
    console.error('[store-tts-generate] precheck failed', checkErr.message);
    return fail(500, 'precheck_failed', '잠시 후 다시 시도해 주세요.');
  }
  const pre = check as { ok: boolean; reason?: string; message?: string; text?: string };
  if (!pre?.ok) return fail(pre?.reason === 'not_business' ? 403 : 400, pre?.reason ?? 'rejected', pre?.message ?? '만들 수 없어요.');

  // 음성 생성
  let tts: { normalized_text: string; audio_base64: string; duration_seconds: number };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TTS_TIMEOUT_MS);
    const res = await fetch(`${TTS_SERVER_URL}/synthesize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TTS_SHARED_SECRET}` },
      body: JSON.stringify({ text: pre.text ?? text, speed }),
      signal: ctrl.signal,
    }).finally(() => clearTimeout(timer));
    if (!res.ok) {
      console.error('[store-tts-generate] tts server', res.status, (await res.text()).slice(0, 300));
      return fail(502, 'tts_failed', '음성을 만들지 못했어요. 잠시 후 다시 시도해 주세요.');
    }
    tts = await res.json();
  } catch (e) {
    console.error('[store-tts-generate] tts server error', String(e));
    return fail(504, 'tts_timeout', '음성 서버가 응답하지 않아요. 1분 뒤 다시 시도해 주세요.');
  }

  const filePath = `store-tts/${uid}/${crypto.randomUUID().replace(/-/g, '')}.mp3`;
  const { error: upErr } = await sb.storage.from(BUCKET).upload(filePath, base64ToBytes(tts.audio_base64), {
    contentType: 'audio/mpeg',
    upsert: false,
  });
  if (upErr) {
    console.error('[store-tts-generate] upload failed', upErr.message);
    return fail(500, 'upload_failed', '음성 파일을 저장하지 못했어요. 다시 시도해 주세요.');
  }
  const { data: pub } = sb.storage.from(BUCKET).getPublicUrl(filePath);

  const { error: logErr } = await sb.from('store_tts_generation_logs').insert({
    user_id: uid, text_length: (pre.text ?? text).length, file_path: filePath,
  });
  if (logErr) console.warn('[store-tts-generate] log insert failed', logErr.message);

  return json({
    ok: true,
    file_path: filePath,
    file_url: pub.publicUrl,
    spoken_text: tts.normalized_text,
    duration_seconds: tts.duration_seconds,
  });
});
