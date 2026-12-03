-- 0574 — 미납 무료 전환 대상을 '아티스트 계정이면 어떤 요금제든' 으로 넓힌다.
--
-- 왜: 2026-12-03 하수연(아티스트 계정, 개인 정기이용권 4,900원)이 12/1 정기결제에 실패(회원한도초과)했는데,
--   0571 은 plan_type 이 artist_* 인 구독만 봐서 이 회원은 무료 전환·정산 차단 대상에서 빠졌다.
--   운영 결정: 아티스트 회원은 요금제와 상관없이 미납이면 무료 전환(발매 음원 유지, 정산 지급 차단 0572).
-- 나머지 규칙(하루 유예, 직원·관리자 제외, 다른 유효 구독 보유 시 제외, 결제 시 자동 복구)은 0571 그대로.

create or replace function public.cron_downgrade_unpaid_artists()
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  r record;
  v_n int := 0;
  v_names text := '';
begin
  for r in
    select s.id as subscription_id, s.user_id, s.current_period_end,
           u.membership_tier, u.subscription_type,
           public._billing_member_label(u.full_name, u.nickname) as label
      from public.subscriptions s
      join public.users u on u.id = s.user_id
     where s.status = 'active'
       -- 0574: 아티스트 플랜 가입자 + 아티스트 계정이면 요금제와 상관없이
       and (s.plan_type like 'artist%' or u.account_type = 'artist')
       and s.enterprise_subscription_id is null
       and s.current_period_end is not null
       and s.current_period_end < now() - interval '1 day'
       and u.withdrawn_at is null
       and coalesce(u.role, '') <> 'admin'
       and not exists (select 1 from public.billing_staff_accounts b where b.user_id = s.user_id)
       -- 같은 사람에게 이용 기간이 남은 다른 구독이 있으면 건드리지 않는다
       and not exists (
         select 1 from public.subscriptions s2
          where s2.user_id = s.user_id and s2.id <> s.id
            and s2.status in ('active', 'cancel_scheduled')
            and s2.current_period_end > now())
       and (coalesce(u.membership_tier, 'free') <> 'free' or coalesce(u.subscription_type, 'free') <> 'free')
     for update of u skip locked
  loop
    insert into public.artist_unpaid_downgrades
      (user_id, subscription_id, period_end, prev_membership_tier, prev_subscription_type)
    values (r.user_id, r.subscription_id, r.current_period_end, r.membership_tier, r.subscription_type)
    on conflict (subscription_id) where restored_at is null do nothing;

    update public.users
       set membership_tier = 'free', subscription_type = 'free'
     where id = r.user_id;

    v_n := v_n + 1;
    v_names := v_names || case when v_n > 1 then ', ' else '' end || r.label;
  end loop;

  if v_n > 0 then
    insert into public.admin_notifications (kind, severity, title, body, context)
    values ('artist_unpaid_downgrade', 'info',
      '미납 아티스트 ' || v_n || '명 무료 전환',
      left(v_names, 500) || ' — 결제가 끊겨 감상 등급을 무료로 내렸습니다. 결제되면 자동으로 되돌아갑니다.',
      jsonb_build_object('count', v_n, 'tab', 'billing-attention'));
  end if;

  return jsonb_build_object('downgraded', v_n);
end;
$function$;
revoke all on function public.cron_downgrade_unpaid_artists() from public, anon, authenticated;
