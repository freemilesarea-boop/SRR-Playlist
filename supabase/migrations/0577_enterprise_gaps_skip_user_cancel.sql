-- 0577 — 매장이 직접 해지한 가맹 구독은 미납(enterprise_billing_gaps)에서 뺀다.
--
-- 2026-12-06: 이루밍스터디카페 김포장기역점이 12/1 08:32 앱에서 직접 구독을 해지했다
--   (subscriptions.status = cancel_scheduled, cancel_reason = user_request).
--   그런데 해지 흐름이 미러 구독(subscriptions)만 바꾸고 가맹 결제 구독
--   (enterprise_payment_subscriptions)은 'active' 로 남겨, 기간이 끝난 뒤 미납으로 잡혔다.
--   결제 실패 기록은 없다 — 해지라서 12/3 정기결제가 시도되지 않았다.
--
-- (1) 미납 목록: 미러 구독이 해지(예약)된 가맹 구독은 제외한다.
-- (2) 김포장기역점 가맹 구독을 canceled 로 정리한다(해지 확인, 운영자 확인 2026-12-06).

create or replace function public.enterprise_billing_gaps(p_grace_days integer default 2)
returns table(subscription_id uuid, payer_user_id uuid, enterprise_name text, store_label text,
              amount integer, period_end timestamp with time zone, days_overdue numeric,
              last_paid_at timestamp with time zone)
language sql
stable security definer
set search_path to 'public'
as $function$
  select s.id,
         s.payer_user_id,
         ea.enterprise_name,
         coalesce(fs.store_name, au.email, s.payer_user_id::text) as store_label,
         s.amount,
         s.current_period_end,
         round(extract(epoch from (now() - s.current_period_end)) / 86400.0, 1) as days_overdue,
         s.last_paid_at
    from public.enterprise_payment_subscriptions s
    join public.enterprise_accounts ea on ea.id = s.enterprise_account_id
    left join public.franchise_stores fs on fs.id = s.franchise_store_id
    left join auth.users au on au.id = s.payer_user_id
   where s.status = 'active'
     and s.current_period_end is not null
     and s.current_period_end < now() - make_interval(days => greatest(p_grace_days, 0))
     and not exists (
       select 1 from public.enterprise_payment_orders o
        where o.subscription_id = s.id
          and o.status = 'paid'
          and o.paid_at >= s.current_period_end
     )
     -- 0577: 매장이 직접 해지한 구독은 미납이 아니다
     and not exists (
       select 1 from public.subscriptions cs
        where cs.enterprise_subscription_id = s.id
          and cs.status in ('cancel_scheduled', 'canceled')
     )
   order by s.current_period_end;
$function$;

update public.enterprise_payment_subscriptions
   set status = 'canceled'
 where id = '1e3df4f1-876c-4926-b13d-12dc685930aa'
   and status = 'active';
