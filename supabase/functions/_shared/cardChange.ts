// supabase/functions/_shared/cardChange.ts
//
// 결제 카드 변경(0585) 마무리: 새 카드 첫 결제가 반영된(paid) 카드 변경 건의
// 옛 정기결제(rebill)를 PayApp 에서 해지한다(rebillCancel, v2 서명).
//
// 호출처
//   · payapp-feedback — 결제 통보를 처리한 같은 요청 안에서 (가장 빠른 경로)
//   · finalize-card-change — 회원이 결제창에서 돌아왔을 때 본인 건만 (보조 경로)
// 실패하면 'cancel_failed' 로 남겨 다음 호출에서 다시 시도한다.

// deno-lint-ignore-file no-explicit-any

import { payappPost, PayappConfigError } from './payapp.ts';

/** 다음 결제일 며칠 전부터 카드 변경을 허용하는가. src/lib/cardChange.ts 와 같은 값. */
export const CARD_CHANGE_WINDOW_DAYS = 3;
const MAX_ATTEMPTS = 10;

export interface CardChangeOpts {
  userid: string;
  linkkey: string;
  requestkey: string;
  apiUrl?: string | null;
  /** 지정하면 이 회원 건만 처리. */
  userId?: string;
  limit?: number;
}

export interface CardChangeResult {
  processed: number;
  done: number;
  failed: number;
}

/** PayApp 이 "이미 해지됨" 으로 답하면 목적은 달성된 것. */
function isAlreadyCanceled(msg: string): boolean {
  return /already|이미|해지된|해지 된/i.test(msg);
}

export async function finalizePaidCardChanges(sb: any, opts: CardChangeOpts): Promise<CardChangeResult> {
  const result: CardChangeResult = { processed: 0, done: 0, failed: 0 };
  let q = sb
    .from('subscription_card_changes')
    .select('id, old_rebill_no, new_rebill_no, attempts')
    .in('status', ['paid', 'cancel_failed'])
    .lt('attempts', MAX_ATTEMPTS)
    .order('paid_at', { ascending: true })
    .limit(opts.limit ?? 10);
  if (opts.userId) q = q.eq('user_id', opts.userId);
  const { data: rows, error } = await q;
  if (error || !rows?.length) return result;

  for (const row of rows as Array<{ id: string; old_rebill_no: string | null; new_rebill_no: string | null; attempts: number }>) {
    result.processed++;
    // 해지할 옛 rebill 이 없거나 새 것과 같으면 할 일 없음.
    if (!row.old_rebill_no || row.old_rebill_no === row.new_rebill_no) {
      await sb.from('subscription_card_changes')
        .update({ status: 'done', finalized_at: new Date().toISOString(), last_error: null })
        .eq('id', row.id);
      result.done++;
      continue;
    }

    let ok = false;
    let err = '';
    try {
      const params = new URLSearchParams();
      params.set('cmd', 'rebillCancel');
      params.set('userid', opts.userid);
      params.set('rebill_no', row.old_rebill_no);
      params.set('linkkey', opts.linkkey);
      const res = await payappPost(params, {
        userid: opts.userid,
        requestkey: opts.requestkey,
        apiUrl: opts.apiUrl,
      });
      ok = res.ok || isAlreadyCanceled(res.errorMessage);
      if (!ok) err = `${res.errno} ${res.errorMessage}`.trim() || res.raw;
    } catch (e) {
      err = e instanceof PayappConfigError ? 'config_error: PAYAPP_REQUESTKEY missing' : `network: ${String(e)}`;
    }

    if (ok) {
      await sb.from('subscription_card_changes')
        .update({
          status: 'done', finalized_at: new Date().toISOString(),
          attempts: row.attempts + 1, last_error: null,
        })
        .eq('id', row.id);
      result.done++;
    } else {
      console.warn('[card-change] old rebill cancel failed:', row.id, err);
      await sb.from('subscription_card_changes')
        .update({ status: 'cancel_failed', attempts: row.attempts + 1, last_error: err.slice(0, 500) })
        .eq('id', row.id);
      result.failed++;
    }
  }
  return result;
}

/**
 * 카드 변경 가능 여부. 다음 결제일(current_period_end) 3일 전부터, 또는 결제가 밀려
 * 결제일이 지난 뒤에 가능. 결제일이 없으면(옛 데이터) 허용한다.
 */
export function cardChangeAllowed(periodEnd: string | null, now: Date = new Date()): {
  allowed: boolean;
  availableFrom: string | null;
} {
  if (!periodEnd) return { allowed: true, availableFrom: null };
  const end = new Date(periodEnd).getTime();
  if (!Number.isFinite(end)) return { allowed: true, availableFrom: null };
  const from = end - CARD_CHANGE_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  return { allowed: now.getTime() >= from, availableFrom: new Date(from).toISOString() };
}
