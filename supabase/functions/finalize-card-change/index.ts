// supabase/functions/finalize-card-change/index.ts
//
// 0585 결제 카드 변경 — 보조 경로. 회원이 결제창에서 돌아왔을 때 호출된다.
// 본인의 카드 변경 건 중 새 카드 첫 결제가 반영된(paid) 것의 옛 정기결제를 해지한다.
// 주 경로는 payapp-feedback(결제 통보 처리 직후)이고, 여기는 그게 실패했을 때의 재시도다.
//
// 응답: { ok, latest: { status, created_at, paid_at, finalized_at } | null }

// deno-lint-ignore-file no-explicit-any

import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { finalizePaidCardChanges } from '../_shared/cardChange.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const PAYAPP_USERID = Deno.env.get('PAYAPP_USERID') ?? '';
const PAYAPP_LINKKEY = Deno.env.get('PAYAPP_LINKKEY') ?? '';
const PAYAPP_REQUESTKEY = Deno.env.get('PAYAPP_REQUESTKEY') ?? '';
const PAYAPP_API_URL = Deno.env.get('PAYAPP_API_URL') ?? '';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...corsHeaders },
  });
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  const token = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return json({ error: 'unauthorized' }, 401);
  const sbUser = createClient(SUPABASE_URL, Deno.env.get('SUPABASE_ANON_KEY') ?? '', {
    auth: { persistSession: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data: userRes } = await sbUser.auth.getUser();
  if (!userRes?.user) return json({ error: 'unauthorized' }, 401);
  const userId = userRes.user.id;

  const sb = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false } });
  try {
    await finalizePaidCardChanges(sb, {
      userid: PAYAPP_USERID,
      linkkey: PAYAPP_LINKKEY,
      requestkey: PAYAPP_REQUESTKEY,
      apiUrl: PAYAPP_API_URL,
      userId,
      limit: 3,
    });
  } catch (e) {
    console.warn('[finalize-card-change] error:', String(e));
  }

  const { data: latest } = await sb
    .from('subscription_card_changes')
    .select('status, created_at, paid_at, finalized_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return json({ ok: true, latest: latest ?? null });
});
