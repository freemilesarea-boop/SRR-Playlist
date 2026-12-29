// supabase/functions/payapp-feedback/index.ts
//
// PayApp feedbackurl 웹훅 처리기 (2차 보강판).
//
// 검증 5중:
//   - userid  === PAYAPP_USERID      (가맹점 식별)
//   - linkval === PAYAPP_LINKVAL     (콜백 검증 토큰)
//   - linkkey === PAYAPP_LINKKEY     (payload 에 포함될 때만)
//   - price   === payment_orders.amount  (가격 위변조 차단)
//   - hash    === sha256(userid + responsedate + PAYAPP_REQUESTKEY)  (2026-12, 통보 위변조 차단)
// → 하나라도 불일치하면 권한 부여 금지. PayApp 재시도 폭주 방지 위해 응답은 항상 SUCCESS.
//
// X6.43 멱등성 강화:
//   buildEventKey fallback 을 32-bit hash → SHA-256 (deterministic + collision ≈ 0)
//
// 0585 결제 카드 변경:
//   통보 처리를 마친 뒤, 새 카드 첫 결제가 반영된 카드 변경 건의 옛 정기결제를
//   PayApp 에서 해지한다(_shared/cardChange.ts). 결제 반영(state 4 트리거 포함)은
//   통보 insert 안에서 끝나므로 같은 요청에서 바로 해지할 수 있다.
//
// 2026-12-29: 이 파일은 운영 배포본(v35)을 기준으로 다시 맞췄다. 그 전 repo 본은
//   운영과 달랐다.
//
// deno-lint-ignore-file no-explicit-any

import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { type WebhookHashResult, verifyPayappWebhookHash, webhookHashBlocks } from '../_shared/payapp.ts';
import { finalizePaidCardChanges } from '../_shared/cardChange.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const PAYAPP_USERID = Deno.env.get('PAYAPP_USERID') ?? '';
const PAYAPP_LINKKEY = Deno.env.get('PAYAPP_LINKKEY') ?? '';
const PAYAPP_LINKVAL = Deno.env.get('PAYAPP_LINKVAL') ?? '';
// 통보 hash 검증용 (sha256(userid + responsedate + requestkey)). 미등록이면 hash 검증을 건너뛴다.
const PAYAPP_REQUESTKEY = Deno.env.get('PAYAPP_REQUESTKEY') ?? '';
const PAYAPP_API_URL = Deno.env.get('PAYAPP_API_URL') ?? '';

const sb = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false } });

const SUCCESS = () =>
  new Response('SUCCESS', { headers: { 'content-type': 'text/plain' }, status: 200 });

function payloadFromForm(form: URLSearchParams): Record<string, string> {
  const obj: Record<string, string> = {};
  for (const [k, v] of form.entries()) obj[k] = v;
  return obj;
}

function pickField(p: Record<string, string>, keys: string[]): string | null {
  for (const k of keys) {
    if (p[k] != null && String(p[k]).trim() !== '') return String(p[k]).trim();
  }
  return null;
}

function scanForSwkOrderNo(p: Record<string, string>): string | null {
  for (const v of Object.values(p)) {
    if (typeof v !== 'string') continue;
    const m = v.match(/swk_[0-9a-fA-F]{8}_[a-zA-Z0-9]+_[a-zA-Z0-9]+/);
    if (m) return m[0];
  }
  return null;
}

function normalizePayState(raw: string | null | undefined): number | null {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (s === '') return null;
  if (/^(4|paid|complete|completed|결제완료|완료)$/i.test(s)) return 4;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

const PAYAPP_PENDING_STATES = new Set<number>([1, 4, 10]);
const PAYAPP_PAID_STATES = new Set<number>([64]);
const PAYAPP_CANCEL_STATES = new Set<number>([8, 32]);
const PAYAPP_REFUND_STATES = new Set<number>([9, 70, 71]);
const PAYAPP_ACTIONABLE_STATES = new Set<number>([
  ...PAYAPP_PAID_STATES,
  ...PAYAPP_CANCEL_STATES,
  ...PAYAPP_REFUND_STATES,
]);

function isCancelSubscriptionWebhook(p: Record<string, string>): boolean {
  const truthy = (v?: string) =>
    v != null && /^(y|yes|t|true|1)$/i.test(String(v).trim());
  const stop = (v?: string) =>
    v != null && /^(cancel|stop|expire|terminate|해지)/i.test(String(v).trim());
  if (truthy(p.rebill_cancel) || truthy(p.unsubscribe) || truthy(p.subscription_cancel)) return true;
  if (stop(p.rebill_status) || stop(p.subscr_status) || stop(p.subscription_status)) return true;
  if (p.message && /정기결제\s*해지|구독\s*해지/i.test(p.message)) return true;
  return false;
}

function stateLabel(state: number | null): string {
  if (state == null) return 'unknown';
  switch (state) {
    case 1: return '요청수신';
    case 4: return '승인대기';
    case 8: return '요청취소';
    case 9: return '승인취소';
    case 10: return '입금대기';
    case 32: return '요청취소';
    case 64: return '승인완료';
    case 70: return '환불';
    case 71: return '환불';
    default: return 'unknown';
  }
}

function planFromAmount(amount: number | null): 'individual' | 'business' | null {
  if (amount === 4900) return 'individual';
  if (amount === 6900) return 'business';
  return null;
}

async function readPayload(req: Request): Promise<Record<string, string>> {
  const ct = req.headers.get('content-type') ?? '';
  if (ct.includes('application/json')) {
    try { return await req.json(); } catch { return {}; }
  }
  const text = await req.text();
  return payloadFromForm(new URLSearchParams(text));
}

/**
 * X6.43: buildEventKey 강화
 *   - 정상 케이스: mul_no 또는 rebill_no 있으면 그대로 key 조립
 *   - fallback: deterministic SHA-256 (collision risk 사실상 0)
 */
async function buildEventKey(p: Record<string, string>): Promise<string> {
  const mul = p.mul_no ?? p.mulno ?? '';
  const rebill = p.rebill_no ?? p.rebillno ?? '';
  const state = p.pay_state ?? p.paystate ?? '';
  const price = p.price ?? '';
  if (mul || rebill) return `payapp:${mul}:${rebill}:${state}:${price}`;
  const keys = Object.keys(p).sort();
  const normalized = JSON.stringify(Object.fromEntries(keys.map((k) => [k, p[k]])));
  const data = new TextEncoder().encode(normalized);
  const buf = await crypto.subtle.digest('SHA-256', data);
  const hex = Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `payapp:raw:${state}:${price}:${hex.slice(0, 32)}`;
}

interface Verification {
  ok: boolean;
  userid_ok: boolean;
  linkval_ok: boolean;
  linkkey_ok: 'ok' | 'fail' | 'absent';
  /** 통보 hash 검증 결과. 'fail', 또는 결제/취소 통보에서 'absent' 면 거부. */
  hash: WebhookHashResult;
  hash_blocks: boolean;
  price_ok: boolean;
  price_observed: number | null;
  price_expected: number | null;
  reasons: string[];
}

function verifyHeaders(
  p: Record<string, string>,
  expectedAmount: number | null,
  hash: WebhookHashResult,
  payState: number | null,
): Verification {
  const userid = p.userid ?? '';
  const linkval = p.linkval ?? '';
  const linkkey = p.linkkey ?? '';
  const priceNum = Number(p.price ?? 0) || null;
  const userid_ok = !!PAYAPP_USERID && userid === PAYAPP_USERID;
  const linkval_ok = !!PAYAPP_LINKVAL && linkval === PAYAPP_LINKVAL;
  const linkkey_ok: 'ok' | 'fail' | 'absent' =
    linkkey === '' ? 'absent' : (!!PAYAPP_LINKKEY && linkkey === PAYAPP_LINKKEY ? 'ok' : 'fail');
  const price_ok = expectedAmount != null && priceNum != null && priceNum === expectedAmount;
  const reasons: string[] = [];
  if (!userid_ok) reasons.push(`userid_mismatch (got=${userid})`);
  if (!linkval_ok) reasons.push('linkval_mismatch');
  if (linkkey_ok === 'fail') reasons.push('linkkey_mismatch');
  const hash_blocks = webhookHashBlocks(hash, payState);
  if (hash === 'fail') reasons.push('hash_mismatch');
  else if (hash_blocks) reasons.push('hash_absent');
  if (expectedAmount == null) reasons.push('expected_amount_unknown');
  else if (!price_ok) reasons.push(`price_mismatch (got=${priceNum}, expect=${expectedAmount})`);
  const ok = userid_ok && linkval_ok && price_ok && linkkey_ok !== 'fail' && !hash_blocks;
  return { ok, userid_ok, linkval_ok, linkkey_ok, hash, hash_blocks, price_ok, price_observed: priceNum, price_expected: expectedAmount, reasons };
}

function isoNow(): string { return new Date().toISOString(); }

async function logOp(payload: {
  level: 'info' | 'success' | 'warning' | 'error';
  status: string;
  message: string;
  details?: Record<string, unknown>;
  related_id?: string | null;
  duration_ms?: number | null;
  error_code?: string | null;
  error_message?: string | null;
}) {
  try {
    await sb.rpc('admin_log_operation', {
      p_source: 'payapp-feedback',
      p_category: 'webhook',
      p_level: payload.level,
      p_status: payload.status,
      p_message: payload.message,
      p_details: payload.details ?? {},
      p_user_id: null,
      p_related_id: payload.related_id ?? null,
      p_duration_ms: payload.duration_ms ?? null,
      p_error_code: payload.error_code ?? null,
      p_error_message: payload.error_message ?? null,
    });
  } catch (e) {
    console.warn('[payapp-feedback] logOp failed (non-fatal):', e);
  }
}

async function handle(req: Request): Promise<Response> {
  const t0 = Date.now();

  const payload = await readPayload(req);
  const eventKey = await buildEventKey(payload);
  const orderNo =
    pickField(payload, [
      'var1', 'order_no', 'orderno', 'orderNo',
      'order_id', 'orderid', 'custom_order_no', 'memo', 'var2',
    ]) ?? scanForSwkOrderNo(payload);
  const userIdRaw = pickField(payload, ['var2', 'user_id', 'userid_local']);
  const mulNo = pickField(payload, ['mul_no', 'mulno', 'payapp_mul_no', 'reqno', 'req_no', 'request_no']);
  const rebillNo = pickField(payload, ['rebill_no', 'rebillno']);
  const payState = normalizePayState(pickField(payload, ['pay_state', 'paystate', 'state', 'status']));
  const priceNum = (() => {
    const s = pickField(payload, ['price', 'amount', 'goodprice']);
    const n = s ? Number(s) : null;
    return Number.isFinite(n) ? n : null;
  })();

  let order: { id: string; user_id: string; subscription_id: string | null; plan_type: string; amount: number; payapp_mul_no: string | null; } | null = null;
  if (orderNo) {
    const { data } = await sb
      .from('payment_orders')
      .select('id, user_id, subscription_id, plan_type, amount, payapp_mul_no')
      .eq('order_no', orderNo)
      .maybeSingle();
    order = (data as typeof order) ?? null;
  }

  const hashResult = await verifyPayappWebhookHash(payload, { userid: PAYAPP_USERID, requestkey: PAYAPP_REQUESTKEY });
  const verification = verifyHeaders(payload, order?.amount ?? null, hashResult, payState);

  const { data: insertedEvent, error: insertErr } = await sb
    .from('payapp_webhook_events')
    .insert({
      event_key: eventKey,
      order_no: orderNo,
      user_id: userIdRaw,
      payapp_mul_no: mulNo,
      payapp_rebill_no: rebillNo,
      pay_state: payState,
      price: priceNum,
      linkval_verified: verification.ok,
      raw_payload: { ...payload, _verification: verification },
    })
    .select('id, processed_at')
    .maybeSingle();

  if (insertErr) {
    if (insertErr.code === '23505') {
      await logOp({
        level: 'info', status: 'skipped',
        message: 'duplicate webhook (event_key UNIQUE conflict)',
        details: { event_key: eventKey },
        related_id: mulNo, duration_ms: Date.now() - t0,
      });
      return SUCCESS();
    }
    console.error('[payapp-feedback] insert error:', insertErr);
    await logOp({
      level: 'error', status: 'failed',
      message: 'webhook event insert failed',
      details: { event_key: eventKey, error: insertErr.message },
      related_id: mulNo, duration_ms: Date.now() - t0,
      error_code: insertErr.code, error_message: insertErr.message,
    });
    return SUCCESS();
  }

  await logOp({
    level: 'info', status: 'started',
    message: `webhook received (state=${payState ?? '?'})`,
    details: { event_key: eventKey, order_no: orderNo, payapp_mul_no: mulNo, price: priceNum, pay_state: payState },
    related_id: mulNo,
  });

  const partialVerifyOk = verification.userid_ok && verification.linkval_ok && verification.linkkey_ok !== 'fail' && !verification.hash_blocks;
  const isPaidState = payState != null && PAYAPP_PAID_STATES.has(payState);
  const isRefundState = payState != null && PAYAPP_REFUND_STATES.has(payState);
  const isCancelState = payState != null && PAYAPP_CANCEL_STATES.has(payState);
  const isActionable = payState != null && PAYAPP_ACTIONABLE_STATES.has(payState);
  const label = stateLabel(payState);

  if (!verification.ok) {
    if (!order && partialVerifyOk && isActionable && mulNo) {
      // fall through
    } else {
      console.warn('[payapp-feedback] verification failed:', verification.reasons);
      await sb.from('payapp_webhook_events').update({
        processed_at: isoNow(), state_label: label,
        processing_error: 'verification_failed: ' + verification.reasons.join(','),
      }).eq('id', insertedEvent?.id);
      await logOp({
        level: 'warning', status: 'failed',
        message: 'webhook verification failed',
        details: { reasons: verification.reasons, pay_state: payState },
        related_id: mulNo, duration_ms: Date.now() - t0,
        error_code: 'VERIFY_FAIL', error_message: verification.reasons.join(','),
      });
      return SUCCESS();
    }
  }

  const buyerEmail = pickField(payload, ['recvemail','buyer_email','email','recv_email','useremail','reqemail','구매자이메일']);
  const buyerPhone = pickField(payload, ['recvphone','phone','buyer_phone','recv_phone','reqphone','hp','cellphone','tel','mobile','receiver_phone','receiverphone','구매자번호','구매자전화번호']);
  const goodname = pickField(payload, ['goodname','goodsname','pname']);
  const approvalNo = pickField(payload, ['approval_no','apv_no','card_apv_no','승인번호','approvalNo','approval','auth_no','authno','card_auth_no','payapp_apv','card_approval','aprv_no','cardno']);
  const eventAtRaw = pickField(payload, ['paid_at','pay_date','paydate','completedate','cancel_at','canceldate','refunded_at','refunddate']);
  const eventAt = eventAtRaw
    ? new Date(eventAtRaw.replace(' ', 'T') + (eventAtRaw.includes('+') ? '' : '+09:00')).toISOString()
    : isoNow();

  const isSubCancel = !isCancelState && !isRefundState && !isPaidState && isCancelSubscriptionWebhook(payload);
  if (isSubCancel && mulNo) {
    const cancelReason = pickField(payload, ['cancel_reason','reason','사유']) ?? 'PayApp 정기결제 해지';
    const { data: cancelData, error: cancelErr } = await sb.rpc(
      '_internal_apply_payapp_subscription_cancel_event',
      { p_payapp_mul_no: mulNo, p_payapp_rebill_no: rebillNo, p_reason: cancelReason, p_event_at: eventAt, p_source: 'webhook_subscription_cancel' },
    );
    const cancelRow = (Array.isArray(cancelData) ? cancelData[0] : cancelData) as { matched_user_id: string | null; matched_order_id: string | null; matched_subscription_id: string | null; membership_updated: boolean; final_membership_tier: string | null; message: string; } | undefined;
    await sb.from('payapp_webhook_events').update({
      matched_user_id: cancelRow?.matched_user_id ?? null,
      matched_order_id: cancelRow?.matched_order_id ?? null,
      matched_subscription_id: cancelRow?.matched_subscription_id ?? null,
      membership_updated: !!cancelRow?.membership_updated,
      final_membership_tier: cancelRow?.final_membership_tier ?? null,
      state_label: '정기결제 해지',
      processing_error: cancelErr?.message ?? (cancelRow?.membership_updated ? null : cancelRow?.message ?? null),
      processed_at: isoNow(),
    }).eq('id', insertedEvent?.id);
    await logOp({
      level: cancelRow?.membership_updated ? 'success' : 'warning',
      status: cancelRow?.membership_updated ? 'subscription_canceled' : 'failed',
      message: cancelRow?.membership_updated ? `정기결제 해지 반영 완료 (mul_no=${mulNo})` : `정기결제 해지 매칭 실패 (mul_no=${mulNo})`,
      details: { mul_no: mulNo, rebill_no: rebillNo, cancel_reason: cancelReason, matched_user_id: cancelRow?.matched_user_id, rpc_error: cancelErr?.message ?? null },
      related_id: mulNo, duration_ms: Date.now() - t0,
      error_code: cancelErr?.code ?? null, error_message: cancelErr?.message ?? null,
    });
    return SUCCESS();
  }

  if (isActionable && mulNo && payState != null) {
    const planType = planFromAmount(priceNum) ?? (order?.plan_type as 'individual' | 'business' | undefined);
    const amount = priceNum ?? order?.amount ?? null;
    const { data: applyData, error: applyErr } = await sb.rpc('_internal_apply_payapp_event', {
      p_payapp_mul_no: mulNo, p_pay_state: payState, p_amount: amount,
      p_plan_type: planType ?? 'individual',
      p_buyer_email: buyerEmail, p_buyer_phone: buyerPhone,
      p_event_at: eventAt, p_approval_no: approvalNo, p_goodname: goodname,
      p_order_no: orderNo, p_source: 'webhook', p_raw_payload: payload,
    });
    const row = (Array.isArray(applyData) ? applyData[0] : applyData) as { matched_user_id: string | null; matched_order_id: string | null; matched_subscription_id: string | null; membership_updated: boolean; final_membership_tier: string | null; final_status: string; message: string; } | undefined;
    if (applyErr || !row) {
      console.warn('[payapp-feedback] router apply failed:', applyErr?.message);
      await sb.from('payapp_webhook_events').update({
        processed_at: isoNow(), state_label: label,
        processing_error: applyErr?.message ?? 'router returned empty',
      }).eq('id', insertedEvent?.id);
      await logOp({
        level: 'error', status: 'failed',
        message: `router apply failed (state=${payState})`,
        details: { mul_no: mulNo, amount, plan_type: planType },
        related_id: mulNo, duration_ms: Date.now() - t0,
        error_code: 'ROUTER_FAIL', error_message: applyErr?.message ?? 'empty result',
      });
      return SUCCESS();
    }
    if (isPaidState && !row.matched_user_id && amount && planType) {
      await sb.from('payapp_manual_payment_imports').upsert({
        payapp_mul_no: mulNo, approval_no: approvalNo, buyer_email: buyerEmail, buyer_phone: buyerPhone,
        amount, plan_type: planType, goodname, paid_at: eventAt, status: 'unmatched',
        raw_payload: { ...payload, _source: 'webhook_unmatched' }, created_by: null,
      }, { onConflict: 'payapp_mul_no' });
    }
    await sb.from('payapp_webhook_events').update({
      matched_user_id: row.matched_user_id,
      matched_order_id: row.matched_order_id,
      matched_subscription_id: row.matched_subscription_id,
      membership_updated: row.membership_updated,
      final_membership_tier: row.final_membership_tier,
      state_label: label,
      processing_error: row.membership_updated ? null : row.message,
      processed_at: isoNow(),
    }).eq('id', insertedEvent?.id);
    const finalStatus = row.final_status ?? 'unknown';
    const logLevel: 'success' | 'warning' | 'error' = row.membership_updated ? 'success' : (finalStatus === 'unmatched' || finalStatus === 'pending' ? 'warning' : 'error');
    await logOp({
      level: logLevel,
      status: finalStatus === 'paid' ? 'completed' : (finalStatus === 'refunded' || finalStatus === 'canceled' ? 'completed' : 'pending'),
      message: `state=${payState} → ${finalStatus}` + (row.final_membership_tier ? ` (tier=${row.final_membership_tier})` : ''),
      details: { mul_no: mulNo, amount, plan_type: planType, matched_user_id: row.matched_user_id, final_status: finalStatus, is_paid_state: isPaidState, is_refund_state: isRefundState, is_cancel_state: isCancelState },
      related_id: mulNo, duration_ms: Date.now() - t0,
    });
    return SUCCESS();
  }

  let pendingMatchUserId: string | null = order?.user_id ?? null;
  let pendingMatchOrderId: string | null = order?.id ?? null;
  if (!pendingMatchUserId || !pendingMatchOrderId) {
    try {
      const { data: matchData } = await sb.rpc('_internal_match_user_for_event', {
        p_order_no: orderNo, p_payapp_mul_no: mulNo, p_buyer_email: buyerEmail, p_raw_payload: payload,
      });
      const matchRow = (Array.isArray(matchData) ? matchData[0] : matchData) as { matched_user_id: string | null; matched_order_id: string | null } | undefined;
      pendingMatchUserId = pendingMatchUserId ?? matchRow?.matched_user_id ?? null;
      pendingMatchOrderId = pendingMatchOrderId ?? matchRow?.matched_order_id ?? null;
    } catch (e) {
      console.warn('[payapp-feedback] _internal_match_user_for_event error:', String(e));
    }
  }

  if (!order) {
    await sb.from('payapp_webhook_events').update({
      processed_at: isoNow(), state_label: label,
      matched_user_id: pendingMatchUserId, matched_order_id: pendingMatchOrderId,
    }).eq('id', insertedEvent?.id);
    await logOp({
      level: 'info', status: 'skipped',
      message: `non-actionable state=${payState} (${label}), no payment_orders.var1 match` + (pendingMatchUserId ? ` — matched user via fallback: ${pendingMatchUserId}` : ''),
      details: { mul_no: mulNo, pay_state: payState, fallback_user: pendingMatchUserId, fallback_order: pendingMatchOrderId },
      related_id: mulNo, duration_ms: Date.now() - t0,
    });
    return SUCCESS();
  }

  if (payState === 1 || payState === 4) {
    await sb.from('payment_orders').update({ status: 'requested', raw_response: payload, payapp_state: payState, payapp_state_label: label }).eq('id', order.id);
    if (order.subscription_id) {
      await sb.from('subscriptions').update({ status: 'pending', payapp_pay_state: payState, payapp_state_label: label }).eq('id', order.subscription_id);
    }
  } else if (payState === 10) {
    await sb.from('payment_orders').update({ status: 'waiting', raw_response: payload, payapp_state: 10, payapp_state_label: label }).eq('id', order.id);
    if (order.subscription_id) {
      await sb.from('subscriptions').update({ status: 'payment_waiting', payapp_pay_state: 10, payapp_state_label: label }).eq('id', order.subscription_id);
    }
  }

  await sb.from('payapp_webhook_events').update({
    processed_at: isoNow(), state_label: label,
    matched_user_id: pendingMatchUserId, matched_order_id: pendingMatchOrderId,
  }).eq('id', insertedEvent?.id);

  return SUCCESS();
}

serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
  const res = await handle(req);
  // 0585: 카드 변경 마무리(옛 정기결제 해지). 통보 응답에는 영향을 주지 않는다.
  try {
    const r = await finalizePaidCardChanges(sb, {
      userid: PAYAPP_USERID,
      linkkey: PAYAPP_LINKKEY,
      requestkey: PAYAPP_REQUESTKEY,
      apiUrl: PAYAPP_API_URL,
      limit: 5,
    });
    if (r.processed > 0) {
      await logOp({
        level: r.failed > 0 ? 'warning' : 'success',
        status: r.failed > 0 ? 'failed' : 'completed',
        message: `card change finalize: done=${r.done} failed=${r.failed}`,
        details: { ...r },
      });
    }
  } catch (e) {
    console.warn('[payapp-feedback] card change finalize error (non-fatal):', String(e));
  }
  return res;
});
