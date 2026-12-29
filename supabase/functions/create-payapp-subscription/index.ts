// supabase/functions/create-payapp-subscription/index.ts
//
// PayApp 정기결제 등록(rebillRegist) 요청.
// - 로그인 사용자 검증
// - plan 가격은 DB seed 만 신뢰
// - subscriptions(pending) + payment_orders(requested) 생성
// - PayApp REST 호출 후 payurl 반환
// - card_change=true (0585 결제 카드 변경): 새 구독 row 없이 지금 active 구독에 주문을 붙이고
//   subscription_card_changes 에 기록. 다음 결제일 3일 전부터만 허용. 옛 rebill 해지는
//   첫 결제 반영 후 _shared/cardChange.ts 가 한다.
//
// deno-lint-ignore-file no-explicit-any

import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { payappApiUrl } from '../_shared/payapp.ts'; // v2: https://api.payapp.kr/oapi/v2
import { cardChangeAllowed } from '../_shared/cardChange.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const PAYAPP_USERID = Deno.env.get('PAYAPP_USERID') ?? '';
const PAYAPP_LINKKEY = Deno.env.get('PAYAPP_LINKKEY') ?? '';
const PAYAPP_API_URL = payappApiUrl(Deno.env.get('PAYAPP_API_URL'));
const PAYAPP_REBILL_EXPIRE = Deno.env.get('PAYAPP_REBILL_EXPIRE') ?? '2099-12-31';
// 결제창에 노출되는 판매자 메모 / 상품 설명. PayApp 의 'memo' 파라미터로 전송됨.
//   - 운영 secret 미설정이거나 빈 문자열이면 아래 fallback 적용.
//   - 운영 secret 에 옛 값('SWK monthly subscription' 등)이 그대로 남아 있으면 fallback 이
//     무력화되므로 반드시 `supabase secrets set PAYAPP_PAYMENT_MEMO="듣다 정기결제"`
//     로 갱신 후 `supabase functions deploy create-payapp-subscription` 재배포 필요.
const PAYAPP_PAYMENT_MEMO_RAW = Deno.env.get('PAYAPP_PAYMENT_MEMO') ?? '';
const PAYAPP_PAYMENT_MEMO =
  PAYAPP_PAYMENT_MEMO_RAW.trim().length > 0
    ? PAYAPP_PAYMENT_MEMO_RAW.trim()
    : '듣다 정기결제';
// 고객센터/지원 연락처 — 개인 휴대폰 사용 금지. 070/대표번호/업무용 번호만.
// PayApp REST 의 rebillRegist 자체에는 seller_phone 파라미터가 없으나, 일부 응답/대응 채널
// (returnurl 안내 페이지 등) 또는 cmd 종류에 따라 사용될 수 있도록 환경변수만 노출.
// 가맹점 정보(판매자 연락처)는 PayApp 콘솔의 가맹점 설정에서 직접 SUPPORT_PHONE 값으로 동기화 필요.
const SUPPORT_PHONE = Deno.env.get('SUPPORT_PHONE') ?? '';
// URL 분리:
//   PAYAPP_FEEDBACK_BASE_URL = Supabase Functions URL (webhook 수신 endpoint host)
//   PUBLIC_APP_URL           = 프론트 도메인 (return/fail 페이지 host)
// 우선순위: 명시된 신규 env → APP_BASE_URL legacy → 마지막 폴백 (SUPABASE_URL/빈문자열)
const APP_BASE_LEGACY = Deno.env.get('APP_BASE_URL') ?? '';
const PAYAPP_FEEDBACK_BASE_URL =
  Deno.env.get('PAYAPP_FEEDBACK_BASE_URL') || APP_BASE_LEGACY || SUPABASE_URL;
const PUBLIC_APP_URL = Deno.env.get('PUBLIC_APP_URL') || APP_BASE_LEGACY;

/** 정기결제 2회차+ 승인 실패 노티를 받는 엣지 함수. 화면이 아니라 웹훅이다. */
const PAYAPP_REBILL_FAIL_URL = `${PAYAPP_FEEDBACK_BASE_URL}/functions/v1/payapp-rebill-fail`;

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

function generateOrderNo(userId: string): string {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `swk_${userId.slice(0, 8)}_${ts}_${rand}`;
}

/** 결제 요청일의 day. 29~31 이면 90(말일 처리). */
function rebillDayFromToday(): string {
  const d = new Date().getDate();
  return d >= 29 ? '90' : String(d);
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  // env guard — 운영 배포 전 누락되면 결제창이 깨진 URL 로 진입하므로 명확히 실패시킴
  if (!PAYAPP_USERID || !PAYAPP_LINKKEY) {
    console.error('[create-payapp] PAYAPP_USERID / PAYAPP_LINKKEY 시크릿 누락');
    return json({ error: 'server misconfigured: payapp credentials missing' }, 500);
  }
  if (!PUBLIC_APP_URL) {
    console.error('[create-payapp] PUBLIC_APP_URL 또는 APP_BASE_URL 시크릿 누락');
    return json({ error: 'server misconfigured: PUBLIC_APP_URL missing' }, 500);
  }

  // 로그인 사용자 검증
  const authHeader = req.headers.get('authorization') ?? '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token) return json({ error: 'unauthorized' }, 401);

  const sbUser = createClient(SUPABASE_URL, Deno.env.get('SUPABASE_ANON_KEY') ?? '', {
    auth: { persistSession: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data: userRes, error: userErr } = await sbUser.auth.getUser();
  if (userErr || !userRes?.user) return json({ error: 'unauthorized' }, 401);
  const user = userRes.user;

  // 입력 파싱
  let body: {
    plan_type?: string; recvphone?: string; promotion_code?: string;
    ga_client_id?: string | null; ga_session_id?: string | null;
    card_change?: boolean;
  } = {};
  try {
    body = await req.json();
  } catch {
    return json({ error: 'invalid body' }, 400);
  }
  const cardChange = body.card_change === true;
  let planType = body.plan_type;
  const recvphone = (body.recvphone ?? '').replace(/\D/g, '');
  // 카드 변경은 프로모션 없이 지금 구독 금액 그대로 결제한다.
  const promotionCode = cardChange ? '' : (body.promotion_code ?? '').trim();
  // 0580 — GA4 Measurement Protocol 용 client/session id. 형식이 맞을 때만 저장(아니면 null).
  const gaClientId = typeof body.ga_client_id === 'string' && /^\d{1,12}\.\d{1,12}$/.test(body.ga_client_id)
    ? body.ga_client_id : null;
  const gaSessionId = typeof body.ga_session_id === 'string' && /^\d{1,12}$/.test(body.ga_session_id)
    ? body.ga_session_id : null;
  if (recvphone.length < 9) return json({ error: 'invalid phone' }, 400);

  // service role 으로 DB 작업
  const sb = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false } });

  // 0585 결제 카드 변경 — 이용 중인 구독과 같은 요금제·금액으로 새 카드 정기결제를 등록한다.
  let cardChangeSub: {
    id: string; plan_type: string; price: number | null;
    current_period_end: string | null; payapp_rebill_no: string | null;
  } | null = null;
  if (cardChange) {
    const { data: sub } = await sb
      .from('subscriptions')
      .select('id, plan_type, price, current_period_end, payapp_rebill_no, cancel_requested_at')
      .eq('user_id', user.id)
      .eq('status', 'active')
      .is('cancel_requested_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!sub) {
      return json({ error: '카드를 바꿀 이용 중인 구독이 없어요.', reason: 'no_active_subscription' }, 400);
    }
    const win = cardChangeAllowed(sub.current_period_end);
    if (!win.allowed) {
      return json({
        error: '결제 카드는 다음 결제일 3일 전부터 바꿀 수 있어요.',
        reason: 'card_change_too_early',
        available_from: win.availableFrom,
      }, 400);
    }
    cardChangeSub = sub;
    planType = sub.plan_type;
  }

  // X6.22 — 아티스트 플랜 분기 (artist_general 6,900 / artist_student 4,900)
  const ALLOWED_PLANS = ['individual', 'business', 'artist_general', 'artist_student'] as const;
  if (!ALLOWED_PLANS.includes(planType as (typeof ALLOWED_PLANS)[number])) {
    return json({ error: 'invalid plan_type' }, 400);
  }

  // 사업자 계정은 사업자 요금제만 — 2026-12-14 사업자 계정이 일반(4,900원)으로 결제한 사례.
  // 화면에서 카드를 감춰도 요청을 직접 보내면 통과하므로 서버에서 막는다.
  if (planType === 'individual' && !cardChange) {
    const { data: acct } = await sb
      .from('users')
      .select('account_type')
      .eq('id', user.id)
      .maybeSingle();
    if (acct?.account_type === 'business') {
      return json(
        { error: '사업자 회원은 사업자 요금제로만 결제할 수 있어요.', reason: 'business_requires_business_plan' },
        400,
      );
    }
  }

  // 가격은 서버 DB 만 신뢰
  const { data: plan, error: planErr } = await sb
    .from('subscription_plans')
    .select('plan_type, name, price, is_active')
    .eq('plan_type', planType)
    .maybeSingle();
  // 카드 변경은 지금 내고 있는 요금제가 판매 중단돼도 그대로 이어간다.
  if (planErr || !plan || (!plan.is_active && !cardChange)) {
    return json({ error: 'plan not found' }, 404);
  }

  // 프로모션 코드 — 서버에서 재검증 + 최종가격 재계산 (프론트 가격 신뢰 X)
  const originalAmount: number = plan.price;
  // 카드 변경: 지금 구독 금액(할인 포함)을 그대로 쓴다. 서버 DB 값이므로 신뢰 가능.
  let chargeAmount: number =
    cardChangeSub && typeof cardChangeSub.price === 'number' && cardChangeSub.price > 0
      ? cardChangeSub.price
      : plan.price;
  let promoId: string | null = null;
  let promoDiscount = 0;
  let redemptionId: string | null = null;
  if (promotionCode) {
    const { data: vr } = await sb.rpc('validate_promotion_code', {
      p_code: promotionCode,
      p_plan_type: plan.plan_type,
    });
    const v = vr as {
      valid?: boolean; reason?: string; promotion_code_id?: string;
      discount_amount?: number; final_amount?: number;
    } | null;
    if (!v?.valid) {
      return json({ error: 'invalid_promotion', reason: v?.reason ?? 'invalid' }, 400);
    }
    promoId = v.promotion_code_id ?? null;
    promoDiscount = v.discount_amount ?? 0;
    chargeAmount = typeof v.final_amount === 'number' ? v.final_amount : plan.price;

    // 선착순 슬롯 예약 — row lock 으로 동시 결제 race 직렬화. 마감 시 결제 차단.
    if (promoId) {
      const { data: rid } = await sb.rpc('redeem_promotion_code', {
        p_promotion_code_id: promoId,
        p_user_id: user.id,
        p_plan_type: plan.plan_type,
        p_original_amount: originalAmount,
        p_discount_amount: promoDiscount,
        p_final_amount: chargeAmount,
      });
      if (!rid) {
        return json({ error: 'invalid_promotion', reason: 'usage_limit_reached' }, 400);
      }
      redemptionId = rid as string;
    }
  }

  const orderNo = generateOrderNo(user.id);

  // 기존 pending 구독이 있으면 그걸 갱신, 없으면 신규.
  // RESUME-PAUSED-SUBSCRIPTION-1: 정지(cancel_scheduled) 구독은 건드리지 않는다.
  // 재결제는 항상 새 pending row 로 진행되고, 결제 성공 webhook 이 그 row 를 활성화하며
  // 이전 정지 구독을 대체 처리한다(migration 0495). 정지 상태여도 재결제는 막지 않는다.
  // 재시도로 pending 이 여러 건 쌓여 있어도 실패하지 않도록 최신 1건만 집는다.
  const { data: existing } = cardChangeSub
    ? { data: null }
    : await sb
      .from('subscriptions')
      .select('id, status')
      .eq('user_id', user.id)
      .in('status', ['pending', 'payment_waiting'])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

  let subscriptionId: string;
  if (cardChangeSub) {
    // 새 구독 row 를 만들지 않는다 — 결제 반영 로직이 active 구독을 집어 기간을 갱신한다.
    subscriptionId = cardChangeSub.id;
  } else if (existing) {
    subscriptionId = existing.id;
    await sb
      .from('subscriptions')
      .update({
        plan_type: plan.plan_type, price: chargeAmount, status: 'pending',
        promotion_code_id: promoId, discount_amount: promoDiscount,
        original_amount: originalAmount, current_amount: chargeAmount,
      })
      .eq('id', subscriptionId);
  } else {
    const { data: created, error: createErr } = await sb
      .from('subscriptions')
      .insert({
        user_id: user.id,
        plan_type: plan.plan_type,
        price: chargeAmount,
        status: 'pending',
        promotion_code_id: promoId,
        discount_amount: promoDiscount,
        original_amount: originalAmount,
        current_amount: chargeAmount,
      })
      .select('id')
      .single();
    if (createErr || !created) return json({ error: 'subscription create failed' }, 500);
    subscriptionId = created.id;
  }

  // payment_orders 생성 (서버 계산 금액)
  const { data: orderRow } = await sb.from('payment_orders').insert({
    user_id: user.id,
    subscription_id: subscriptionId,
    order_no: orderNo,
    plan_type: plan.plan_type,
    amount: chargeAmount,
    status: 'requested',
    promotion_code_id: promoId,
    discount_amount: promoDiscount,
    original_amount: originalAmount,
    final_amount: chargeAmount,
    ga_client_id: gaClientId,
    ga_session_id: gaSessionId,
  }).select('id').single();

  if (cardChangeSub) {
    const { error: ccErr } = await sb.from('subscription_card_changes').insert({
      user_id: user.id,
      subscription_id: cardChangeSub.id,
      order_no: orderNo,
      old_rebill_no: cardChangeSub.payapp_rebill_no,
    });
    if (ccErr) {
      await sb.from('payment_orders').update({ status: 'failed' }).eq('order_no', orderNo);
      return json({ error: 'card change create failed' }, 500);
    }
  }

  // 선착순 예약 단계에서 이미 사용기록(redemption) 생성됨 → order/subscription id 만 연결
  if (redemptionId) {
    await sb.from('promotion_code_redemptions')
      .update({
        payment_order_id: orderRow?.id ?? null,
        subscription_id: subscriptionId,
      })
      .eq('id', redemptionId);
  }

  // PayApp rebillRegist 호출
  const params = new URLSearchParams();
  params.set('cmd', 'rebillRegist');
  params.set('userid', PAYAPP_USERID);
  params.set('goodname', plan.name);
  params.set('goodprice', String(chargeAmount));
  params.set('recvphone', recvphone);
  params.set('recvemail', user.email ?? '');
  params.set('memo', PAYAPP_PAYMENT_MEMO);
  // PayApp 가 sellerphone 같은 파라미터를 지원하면 자동 첨부 (현재 공식 rebillRegist 에는 없음).
  // 운영 중 PayApp 응답/이메일 알림에 노출되는 판매자 번호는 PayApp 콘솔에서 SUPPORT_PHONE 으로 동기화.
  if (SUPPORT_PHONE) params.set('sellerphone', SUPPORT_PHONE);
  params.set('rebillCycleType', 'Month');
  params.set('rebillCycleMonth', rebillDayFromToday());
  params.set('rebillExpire', PAYAPP_REBILL_EXPIRE);
  params.set('feedbackurl', `${PAYAPP_FEEDBACK_BASE_URL}/functions/v1/payapp-feedback`);
  params.set('returnurl', `${PUBLIC_APP_URL}/payment/success?order_no=${orderNo}`);
  // failurl 은 '화면' 이 아니라 '노티 수신기' 다. PayApp 은 2회차+ 승인 실패 때 이 주소로
  // POST 하고 HTTP 200 + 본문 'SUCCESS' 를 기다린다(문서: pay_state=99). 예전에는 여기에
  // React 화면을 걸어놔서 HTML 이 돌아갔고, PayApp 은 재통보하다 포기했다 — 그래서 실패가
  // 한 건도 기록되지 않았고 회원이 조용히 끊겼다.
  params.set('failurl', PAYAPP_REBILL_FAIL_URL);
  params.set('var1', orderNo);
  params.set('var2', user.id);
  params.set('smsuse', 'n');
  params.set('openpaytype', 'card');
  // PayApp 가 feedbackurl 실패 시 재시도 — 우리 EF 는 항상 SUCCESS 반환하므로
  // 실제 재시도 폭주는 없음. 매뉴얼 권장값.
  params.set('checkretry', 'y');
  params.set('linkkey', PAYAPP_LINKKEY);

  // 디버그 로그 — 민감정보(linkkey/linkval/recvphone/recvemail/userid 값) 제외.
  // 브랜딩 문구 확인용. 운영자가 결제창에 표시되는 memo / goodname 을 검증 가능.
  console.log('[create-payapp] request preview:', {
    goodname: plan.name,
    goodprice: chargeAmount,
    memo: PAYAPP_PAYMENT_MEMO,
    userid_present: PAYAPP_USERID.length > 0,
    feedbackurl: `${PAYAPP_FEEDBACK_BASE_URL}/functions/v1/payapp-feedback`,
    returnurl: `${PUBLIC_APP_URL}/payment/success?order_no=${orderNo}`,
    failurl: PAYAPP_REBILL_FAIL_URL,
    order_no: orderNo,
    plan_type: plan.plan_type,
  });

  let payappResp: Record<string, string> = {};
  let respText = '';
  try {
    const resp = await fetch(PAYAPP_API_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    respText = await resp.text();
    payappResp = Object.fromEntries(new URLSearchParams(respText).entries());
  } catch (e) {
    await sb
      .from('payment_orders')
      .update({ status: 'failed', raw_response: { error: String(e) } })
      .eq('order_no', orderNo);
    // PayApp 호출 실패 → 예약한 선착순 슬롯 반환
    if (redemptionId) await sb.from('promotion_code_redemptions').delete().eq('id', redemptionId);
    if (cardChangeSub) await sb.from('subscription_card_changes').delete().eq('order_no', orderNo);
    return json({ error: 'payapp request failed' }, 502);
  }

  const state = payappResp.state ?? '';
  if (state === '1') {
    await sb
      .from('payment_orders')
      .update({
        payapp_rebill_no: payappResp.rebill_no ?? null,
        payapp_payurl: payappResp.payurl ?? null,
        raw_request: Object.fromEntries(params.entries()),
        raw_response: payappResp,
      })
      .eq('order_no', orderNo);
    if (cardChangeSub) {
      // 구독의 rebill 번호는 첫 결제가 반영될 때 바꾼다(0585 트리거). 지금 바꾸면
      // 회원이 결제를 그만둘 경우 옛 정기결제를 해지할 수 없게 된다.
      await sb
        .from('subscription_card_changes')
        .update({ new_rebill_no: payappResp.rebill_no ?? null })
        .eq('order_no', orderNo);
    } else {
      await sb
        .from('subscriptions')
        .update({ payapp_rebill_no: payappResp.rebill_no ?? null })
        .eq('id', subscriptionId);
    }

    return json({ ok: true, payurl: payappResp.payurl, order_no: orderNo });
  }

  // state != 1 → 실패
  await sb
    .from('payment_orders')
    .update({
      status: 'failed',
      raw_request: Object.fromEntries(params.entries()),
      raw_response: payappResp,
    })
    .eq('order_no', orderNo);
  // 결제 등록 실패 → 예약한 선착순 슬롯 반환
  if (redemptionId) await sb.from('promotion_code_redemptions').delete().eq('id', redemptionId);
  if (cardChangeSub) await sb.from('subscription_card_changes').delete().eq('order_no', orderNo);
  return json(
    {
      ok: false,
      error: payappResp.errorMessage ?? payappResp.errormessage ?? respText ?? 'unknown error',
    },
    400,
  );
});
