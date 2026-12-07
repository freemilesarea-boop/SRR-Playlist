// export-audio-manifest — 업로드된 전체 음원(tracks) 목록을 CSV 로 만들어
// 비공개 exports 버킷에 올리고, 기간 제한 서명 링크를 돌려준다.
//
// 인증: x-export-token 헤더 = ops_export_tokens 의 미사용·10분 이내 토큰(1회용).
// 호출: SQL 의 pg_net 에서만(토큰을 만들고 같은 문장에서 보냄).
import { createClient } from 'npm:@supabase/supabase-js@2';

const SIGNED_URL_DAYS = 7;

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = Array.isArray(v) ? v.join('|') : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
  const url = Deno.env.get('SUPABASE_URL')!;
  const db = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false },
  });

  const token = req.headers.get('x-export-token') ?? '';
  if (!/^[0-9a-f-]{36}$/i.test(token)) return new Response('unauthorized', { status: 401 });
  const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const { data: claimed, error: claimErr } = await db
    .from('ops_export_tokens')
    .update({ used_at: new Date().toISOString() })
    .eq('token', token)
    .eq('purpose', 'audio_manifest')
    .is('used_at', null)
    .gte('created_at', since)
    .select('token');
  if (claimErr || !claimed || claimed.length !== 1) return new Response('unauthorized', { status: 401 });

  const cols = [
    'id', 'title', 'artist', 'main_genre', 'sub_genre', 'genre', 'mood', 'language', 'instrumental',
    'vocal_type', 'bpm', 'duration', 'created_at', 'removed_at', 'audio_content_type',
    'audio_content_length', 'audio_sha256', 'storage_path', 'audio_url',
  ];
  const header = ['track_id', 'title', 'artist', 'main_genre', 'sub_genre', 'genre', 'mood', 'language',
    'instrumental', 'vocal_type', 'bpm', 'duration_sec', 'created_at', 'status', 'format',
    'size_bytes', 'sha256', 'storage_path', 'url'];
  const lines: string[] = [header.join(',')];
  const pageSize = 1000;
  let total = 0;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await db.from('tracks').select(cols.join(','))
      .order('created_at', { ascending: true }).order('id', { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) return new Response(`query failed: ${error.message}`, { status: 500 });
    for (const r of (data ?? []) as Record<string, unknown>[]) {
      const path = String(r.storage_path ?? '');
      const ext = (path.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
      lines.push([
        r.id, r.title, r.artist, r.main_genre, r.sub_genre, r.genre, r.mood, r.language, r.instrumental,
        r.vocal_type, r.bpm, r.duration, r.created_at, r.removed_at ? 'removed' : 'live', ext,
        r.audio_content_length, r.audio_sha256, path,
        path ? `${url}/storage/v1/object/public/audio/${path}` : r.audio_url,
      ].map(csvCell).join(','));
      total++;
    }
    if (!data || data.length < pageSize) break;
  }

  const stamp = new Date().toISOString().slice(0, 10);
  const objectPath = `audio-manifest/deudda_audio_manifest_${stamp}_${total}.csv`;
  const body = new TextEncoder().encode('﻿' + lines.join('\n') + '\n');
  const { error: upErr } = await db.storage.from('exports').upload(objectPath, body, {
    contentType: 'text/csv; charset=utf-8', upsert: true,
  });
  if (upErr) return new Response(`upload failed: ${upErr.message}`, { status: 500 });

  const { data: signed, error: signErr } = await db.storage.from('exports')
    .createSignedUrl(objectPath, SIGNED_URL_DAYS * 24 * 3600, { download: true });
  if (signErr || !signed) return new Response(`sign failed: ${signErr?.message}`, { status: 500 });

  return new Response(JSON.stringify({ total, objectPath, bytes: body.length, signedUrl: signed.signedUrl }), {
    headers: { 'Content-Type': 'application/json' },
  });
});
