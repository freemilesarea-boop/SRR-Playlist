-- 0585_payapp_card_change.sql
--
-- 결제 카드 변경(재등록).
--
-- PayApp 정기결제에는 "카드만 바꾸는" API 가 없다. 새 카드로 rebillRegist 를 다시 하고
-- (등록 즉시 1회 결제) 기존 정기결제(rebill)를 해지해야 한다. 이용 기간은 결제 시점부터
-- 1개월이라, 기간이 많이 남은 회원이 바꾸면 남은 날이 사라진다 → 다음 결제일 3일 전부터
-- (또는 결제가 밀린 뒤) 에만 변경을 허용한다(create-payapp-subscription 에서 검사).
--
-- 흐름
--   1) create-payapp-subscription(card_change=true)
--        · 새 구독 row 를 만들지 않는다. payment_orders.subscription_id = 지금 active 구독.
--          (_internal_apply_payapp_paid_event 는 유저의 active 구독을 집어 기간을 갱신하므로
--           같은 row 를 쓰는 것이 기존 결제 반영 로직과 맞다.)
--        · subscription_card_changes 에 (order_no, old_rebill_no, new_rebill_no) 기록.
--   2) 새 카드 첫 결제가 반영돼 그 주문이 paid 가 되면 (아래 트리거)
--        · card change → 'paid', subscriptions.payapp_rebill_no 를 새 rebill 로 교체.
--   3) payapp-feedback(같은 통보 요청 안) / finalize-card-change 가
--        · 옛 rebill 을 PayApp rebillCancel(서명) → 'done'. 실패하면 'cancel_failed' 로 재시도.
--   4) 옛 rebill 해지 통보가 와도 구독을 해지 예약으로 바꾸지 않는다
--        (_internal_apply_payapp_subscription_cancel_event 가드).

create table if not exists public.subscription_card_changes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  subscription_id uuid not null references public.subscriptions(id) on delete cascade,
  order_no text not null unique,
  old_rebill_no text,
  new_rebill_no text,
  status text not null default 'requested'
    check (status in ('requested', 'paid', 'done', 'cancel_failed')),
  attempts integer not null default 0,
  last_error text,
  created_at timestamptz not null default now(),
  paid_at timestamptz,
  finalized_at timestamptz
);

create index if not exists subscription_card_changes_pending_idx
  on public.subscription_card_changes (status)
  where status in ('paid', 'cancel_failed');
create index if not exists subscription_card_changes_old_rebill_idx
  on public.subscription_card_changes (old_rebill_no);
create index if not exists subscription_card_changes_user_idx
  on public.subscription_card_changes (user_id, created_at desc);

alter table public.subscription_card_changes enable row level security;

drop policy if exists subscription_card_changes_select_own on public.subscription_card_changes;
create policy subscription_card_changes_select_own on public.subscription_card_changes
  for select to authenticated using (user_id = auth.uid());

drop policy if exists subscription_card_changes_admin_select on public.subscription_card_changes;
create policy subscription_card_changes_admin_select on public.subscription_card_changes
  for select to authenticated using (
    exists (select 1 from public.users u where u.id = auth.uid() and u.role = 'admin')
  );

comment on table public.subscription_card_changes is
  '0585 결제 카드 변경 요청. 새 rebill 첫 결제(paid) 후 옛 rebill 을 PayApp 에서 해지한다.';

-- ----------------------------------------------------------------------------
-- 2) 카드 변경 주문이 paid 가 되면 구독의 rebill 번호를 새 것으로 바꾼다.
-- ----------------------------------------------------------------------------
create or replace function public._trg_card_change_on_order_paid()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_cc record;
begin
  update public.subscription_card_changes as cc
  set status = 'paid',
      paid_at = coalesce(NEW.paid_at, now()),
      new_rebill_no = coalesce(cc.new_rebill_no, NEW.payapp_rebill_no)
  where cc.order_no = NEW.order_no
    and cc.status = 'requested'
  returning cc.subscription_id, cc.new_rebill_no into v_cc;

  if found and v_cc.new_rebill_no is not null then
    update public.subscriptions as s
    set payapp_rebill_no = v_cc.new_rebill_no
    where s.id = v_cc.subscription_id;
  end if;

  return NEW;
end;
$$;

drop trigger if exists trg_card_change_on_order_paid on public.payment_orders;
create trigger trg_card_change_on_order_paid
  after update of status on public.payment_orders
  for each row
  when (NEW.status = 'paid' and OLD.status is distinct from 'paid')
  execute function public._trg_card_change_on_order_paid();

-- ----------------------------------------------------------------------------
-- 4) 정기결제 해지 통보 가드.
--    카드 변경으로 대체된 옛 rebill 의 해지 통보는 무시한다. 그대로 두면 이용 중인
--    구독이 '해지 예약' 이 된다. (구독 row 의 rebill 번호가 실제와 어긋난 기존 회원이
--    있어 "rebill 번호가 다르면 무시" 같은 넓은 가드는 쓰지 않는다.)
--    (나머지는 0056/0495 이후 운영본과 동일)
-- ----------------------------------------------------------------------------
create or replace function public._internal_apply_payapp_subscription_cancel_event(
  p_payapp_mul_no text,
  p_payapp_rebill_no text default null::text,
  p_reason text default 'PayApp 정기결제 해지'::text,
  p_event_at timestamp with time zone default now(),
  p_source text default 'unknown'::text
)
returns table(matched_user_id uuid, matched_order_id uuid, matched_subscription_id uuid,
              membership_updated boolean, final_membership_tier text, message text)
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_user_id uuid;
  v_order_id uuid;
  v_sub_id uuid;
  v_sub record;
  v_now timestamptz := coalesce(p_event_at, now());
  v_payload jsonb;
  v_tier text;
  v_grace boolean := false;
  v_evt_rebill text := nullif(btrim(coalesce(p_payapp_rebill_no, '')), '');
  v_order_rebill text;
begin
  if p_payapp_mul_no is not null and length(btrim(p_payapp_mul_no)) > 0 then
    select po.user_id, po.id, po.subscription_id, po.payapp_rebill_no
      into v_user_id, v_order_id, v_sub_id, v_order_rebill
    from public.payment_orders as po
    where po.payapp_mul_no = btrim(p_payapp_mul_no)
    order by po.created_at desc limit 1;
  end if;

  if v_user_id is null and v_evt_rebill is not null then
    select s.user_id, s.id into v_user_id, v_sub_id
    from public.subscriptions as s
    where s.payapp_rebill_no = v_evt_rebill
    order by s.created_at desc limit 1;
  end if;

  if v_user_id is null then
    return query select null::uuid, null::uuid, null::uuid, false, null::text,
      ('no matching subscription for cancel — mul_no=' || coalesce(p_payapp_mul_no,'∅') ||
       ', rebill_no=' || coalesce(p_payapp_rebill_no,'∅'))::text;
    return;
  end if;

  if v_sub_id is null then
    select s.id into v_sub_id from public.subscriptions as s
    where s.user_id = v_user_id
    order by case s.status when 'active' then 0 when 'pending' then 1
                          when 'payment_waiting' then 2 when 'cancel_scheduled' then 3 else 4 end,
             s.created_at desc
    limit 1;
  end if;

  -- 0585: 카드 변경으로 대체된 rebill 의 해지 통보는 무시.
  v_evt_rebill := coalesce(v_evt_rebill, nullif(btrim(coalesce(v_order_rebill, '')), ''));
  if v_evt_rebill is not null then
    if exists (
      select 1 from public.subscription_card_changes as cc
      where cc.old_rebill_no = v_evt_rebill
        and cc.status in ('paid', 'done', 'cancel_failed')
        and cc.old_rebill_no is distinct from cc.new_rebill_no
    ) then
      return query select v_user_id, v_order_id, v_sub_id, false,
        (select u.membership_tier from public.users as u where u.id = v_user_id),
        ('ignored: rebill ' || v_evt_rebill || ' was replaced (card change) — subscription untouched')::text;
      return;
    end if;
  end if;

  if v_sub_id is not null then
    select s.status, s.current_period_end into v_sub
    from public.subscriptions as s where s.id = v_sub_id;
    if v_sub.status = 'cancel_scheduled'
       or (v_sub.current_period_end is not null and v_sub.current_period_end > v_now) then
      v_grace := true;
    end if;
  end if;

  v_payload := jsonb_build_object(
    'subscription_canceled', true,
    'reason', p_reason,
    'event_at', v_now,
    'source', p_source,
    'mul_no', p_payapp_mul_no,
    'rebill_no', p_payapp_rebill_no,
    'grace_period', v_grace
  );

  if v_sub_id is not null then
    update public.subscriptions as s
    set status = case when v_grace then 'cancel_scheduled' else 'canceled' end,
        auto_renew = false,
        canceled_at = coalesce(s.canceled_at, v_now),
        cancel_reason = coalesce(s.cancel_reason, p_reason),
        last_payapp_state_label = '정기결제 해지'
    where s.id = v_sub_id;
  end if;

  if v_order_id is not null then
    update public.payment_orders as po
    set cancel_reason = coalesce(po.cancel_reason, p_reason),
        raw_response = coalesce(po.raw_response, '{}'::jsonb) || v_payload
    where po.id = v_order_id;
  end if;

  if not v_grace then
    update public.users as u
    set membership_tier = 'free', subscription_type = 'free'
    where u.id = v_user_id;
  end if;

  select u.membership_tier into v_tier from public.users as u where u.id = v_user_id;

  return query select v_user_id, v_order_id, v_sub_id, (not v_grace), v_tier,
    (case when v_grace
       then 'cancel scheduled — membership retained until period end'
       else 'subscription canceled — membership=free (reason: ' || p_reason || ')'
     end)::text;
end;
$function$;
