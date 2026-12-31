-- 0586: 관리자 계정은 멤버십 정합성 보정에서 제외
--
-- 관리자(users.role='admin')는 결제 없이도 전곡 청취·테스트를 할 수 있어야 한다
-- (2026-12-31 oogam 관리자 3명 추가). 매시간 도는 cron_downgrade_unpaid_artists 는
-- 이미 관리자를 건너뛰지만, 관리자 화면에서 수동으로 돌리는
-- admin_sync_membership_from_subscriptions 는 active 구독이 없는 관리자를
-- free 로 내려버렸다. 관리자를 순회 대상에서 뺀다. 나머지 로직은 그대로.

create or replace function public.admin_sync_membership_from_subscriptions(p_dry_run boolean default false)
 returns table(downgraded_count integer, upgraded_count integer, total_scanned integer, details jsonb)
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_u record;
  v_active_sub_exists boolean;
  v_active_sub_plan text;
  v_scanned int := 0;
  v_down int := 0;
  v_up int := 0;
  v_details jsonb := '[]'::jsonb;
begin
  begin
    if not public._internal_is_admin_caller() then raise exception 'admin only'; end if;
  exception when undefined_function then
    if not exists (select 1 from public.users as u where u.id = auth.uid() and u.role='admin') then
      raise exception 'admin only';
    end if;
  end;

  -- 모든 user 를 순회하면서 active subscription 존재 여부로 tier 정합성 보정.
  -- 같은 user 에 active 와 canceled 가 동시 존재할 수 있음 → active 우선.
  -- 0586: 관리자는 결제와 무관하게 등급을 유지하므로 제외.
  for v_u in
    select u.id, u.membership_tier, u.subscription_type
    from public.users as u
    where coalesce(u.role, '') <> 'admin'
  loop
    v_scanned := v_scanned + 1;

    select
      exists (
        select 1 from public.subscriptions as s
        where s.user_id = v_u.id and s.status = 'active'
      )
      into v_active_sub_exists;

    if v_active_sub_exists then
      select s.plan_type into v_active_sub_plan
      from public.subscriptions as s
      where s.user_id = v_u.id and s.status = 'active'
      order by s.last_paid_at desc nulls last, s.created_at desc
      limit 1;
    else
      v_active_sub_plan := null;
    end if;

    -- 케이스 A) active sub 없는데 tier 가 free 아님 → free 로 downgrade
    if not v_active_sub_exists and v_u.membership_tier <> 'free' then
      v_down := v_down + 1;
      v_details := v_details || jsonb_build_object(
        'user_id', v_u.id, 'action', 'downgrade',
        'from_tier', v_u.membership_tier, 'to_tier', 'free'
      );
      if not p_dry_run then
        update public.users as u
        set membership_tier = 'free', subscription_type = 'free'
        where u.id = v_u.id;
      end if;
    -- 케이스 B) active sub 있는데 tier 가 그 plan 과 불일치 → tier 보정
    elsif v_active_sub_exists and v_active_sub_plan in ('individual','business')
          and v_u.membership_tier <> v_active_sub_plan then
      v_up := v_up + 1;
      v_details := v_details || jsonb_build_object(
        'user_id', v_u.id, 'action', 'sync_to_active',
        'from_tier', v_u.membership_tier, 'to_tier', v_active_sub_plan
      );
      if not p_dry_run then
        update public.users as u
        set membership_tier = v_active_sub_plan, subscription_type = v_active_sub_plan
        where u.id = v_u.id;
      end if;
    end if;
  end loop;

  return query select v_down, v_up, v_scanned, v_details;
end;
$function$;
