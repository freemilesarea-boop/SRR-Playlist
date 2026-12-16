-- 0583: 관리자 회원관리(admin_member_list) 속도·안정화
--
-- 원인: 목록을 부를 때마다 전체 회원(406명)의 재생 통계를 member_playback_totals(u.id) 로
-- 실시간 계산했다(stream_sessions_v2 25만 + stream_events 30만 행). 정렬·페이지 자르기보다
-- 먼저 전원을 계산하므로 100명만 보여도 406명 분을 매번 돌았다. 평균 1.6~1.9초, 부하가
-- 겹치면 authenticated 의 statement_timeout(8초)에 걸려 "알 수 없는 오류 (57014)" 가 떴다.
--
-- 변경:
-- 1) admin_member_stats_cache: 회원별 재생 통계·마지막 방문 시각을 미리 계산해 둔다.
--    cron 'srr-admin-member-stats' 가 5분마다 갱신한다 (목록의 재생 수치는 최대 5분 늦을 수 있음).
--    회원 상세(admin_member_detail)는 그대로 실시간이다.
-- 2) admin_member_list: 캐시를 조인하고, 필터·정렬·페이지 자르기를 먼저 한 뒤
--    본사/가맹점/구독 같은 부가 정보는 잘린 페이지(최대 p_limit 명)에만 계산한다.
--    반환 형식·필터·정렬 의미는 그대로다.

create table if not exists public.admin_member_stats_cache (
  user_id uuid primary key references public.users(id) on delete cascade,
  total_streams bigint not null default 0,
  total_listened_seconds bigint not null default 0,
  total_verified_seconds bigint not null default 0,
  last_seen_at timestamptz,
  refreshed_at timestamptz not null default now()
);

alter table public.admin_member_stats_cache enable row level security;
-- 정책 없음: security definer 함수(관리자 확인 포함)로만 읽는다.
revoke all on public.admin_member_stats_cache from anon, authenticated;

create or replace function public.refresh_admin_member_stats_cache()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n integer;
begin
  insert into public.admin_member_stats_cache as c
    (user_id, total_streams, total_listened_seconds, total_verified_seconds, last_seen_at, refreshed_at)
  select u.id,
         coalesce(mt.total_streams, 0),
         coalesce(mt.total_listened_seconds, 0),
         coalesce(mt.total_verified_seconds, 0),
         (select max(ve.created_at) from public.visitor_events ve where ve.user_id = u.id),
         now()
    from public.users u
    cross join lateral public.member_playback_totals(u.id) mt
  on conflict (user_id) do update
     set total_streams = excluded.total_streams,
         total_listened_seconds = excluded.total_listened_seconds,
         total_verified_seconds = excluded.total_verified_seconds,
         last_seen_at = excluded.last_seen_at,
         refreshed_at = excluded.refreshed_at;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke all on function public.refresh_admin_member_stats_cache() from public, anon, authenticated;

select public.refresh_admin_member_stats_cache();

do $$
begin
  if exists (select 1 from cron.job where jobname = 'srr-admin-member-stats') then
    perform cron.unschedule('srr-admin-member-stats');
  end if;
  perform cron.schedule('srr-admin-member-stats', '*/5 * * * *', 'select public.refresh_admin_member_stats_cache()');
end $$;

create or replace function public.admin_member_list(
  p_limit integer default 100,
  p_offset integer default 0,
  p_search text default null,
  p_plan text default null,
  p_role text default null,
  p_status text default null,
  p_category text default null,
  p_sort text default 'created_desc'
)
returns table(
  id uuid, email text, nickname text, role text, subscription_type text, account_type text,
  membership_tier text, signup_completed boolean, identity_verified boolean, business_verified boolean,
  business_number text, created_at timestamptz, last_seen_at timestamptz, total_streams bigint,
  total_listened_seconds bigint, total_verified_seconds bigint, withdrawn_at timestamptz,
  disabled_at timestamptz, pii_masked_at timestamptz, last_sign_in_at timestamptz,
  has_cancel_scheduled boolean, has_promotion boolean, plan_type text, is_enterprise_hq boolean,
  is_franchise_store boolean, enterprise_name text
)
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_search_pattern text := case
    when p_search is null or length(btrim(p_search)) = 0 then null
    else '%' || lower(btrim(p_search)) || '%'
  end;
  v_sort text := case
    when p_sort in ('created_desc', 'created_asc', 'last_seen_desc', 'listened_desc', 'streams_desc', 'nickname_asc')
      then p_sort
    else 'created_desc'
  end;
begin
  begin
    if not public._internal_is_admin_caller() then raise exception 'admin only'; end if;
  exception when undefined_function then
    if not exists (select 1 from public.users as u where u.id = auth.uid() and u.role='admin') then
      raise exception 'admin only';
    end if;
  end;

  return query
  with page as (
    -- 1단계: 필터·정렬·페이지 자르기 (싼 컬럼과 캐시만 사용)
    select
      u.id as c_id, au.email::text as c_email, u.nickname as c_nickname, u.role as c_role,
      u.subscription_type as c_subscription_type, u.account_type as c_account_type,
      u.membership_tier as c_membership_tier,
      u.signup_completed as c_signup_completed, u.identity_verified as c_identity_verified,
      u.created_at as c_created_at,
      coalesce(sc.last_seen_at, null) as c_last_seen_at,
      coalesce(sc.total_streams, 0)::bigint as c_total_streams,
      coalesce(sc.total_listened_seconds, 0)::bigint as c_total_listened_seconds,
      coalesce(sc.total_verified_seconds, 0)::bigint as c_total_verified_seconds,
      u.withdrawn_at as c_withdrawn_at, u.disabled_at as c_disabled_at,
      u.pii_masked_at as c_pii_masked_at, au.last_sign_in_at as c_last_sign_in_at,
      u.plan_type as c_plan_type
    from public.users as u
    left join auth.users as au on au.id = u.id
    left join public.admin_member_stats_cache as sc on sc.user_id = u.id
    where
      (v_search_pattern is null
        or lower(coalesce(au.email,'')) like v_search_pattern
        or lower(coalesce(u.nickname,'')) like v_search_pattern
        or u.id::text like v_search_pattern)
      and (p_plan is null or u.subscription_type = p_plan or u.membership_tier = p_plan)
      and (p_role is null or u.role = p_role)
      and (
        p_status is null
        or (p_status = 'active' and u.withdrawn_at is null and u.disabled_at is null)
        or (p_status = 'withdrawn' and u.withdrawn_at is not null)
        or (p_status = 'disabled' and u.disabled_at is not null)
        or (p_status = 'cancel_scheduled' and exists(
              select 1 from public.subscriptions as s where s.user_id = u.id and s.status = 'cancel_scheduled'))
      )
      and (
        p_category is null
        or (p_category = 'artist' and u.account_type = 'artist')
        or (p_category = 'hq' and exists(
              select 1 from public.enterprise_accounts as ea
              where ea.auth_user_id = u.id and ea.deleted_at is null))
        or (p_category = 'franchise' and exists(
              select 1 from public.franchise_stores as fs
              where fs.store_id = u.id and fs.status = 'active'))
        or (p_category = 'business' and u.account_type = 'business'
              and not exists(
                select 1 from public.franchise_stores as fs
                where fs.store_id = u.id and fs.status = 'active'))
        or (p_category = 'individual' and coalesce(u.account_type,'individual') = 'individual'
              and not exists(
                select 1 from public.enterprise_accounts as ea
                where ea.auth_user_id = u.id and ea.deleted_at is null))
      )
    order by
      case when v_sort = 'created_asc'    then u.created_at end asc,
      case when v_sort = 'last_seen_desc' then sc.last_seen_at end desc nulls last,
      case when v_sort = 'listened_desc'  then coalesce(sc.total_listened_seconds, 0) end desc nulls last,
      case when v_sort = 'streams_desc'   then coalesce(sc.total_streams, 0) end desc nulls last,
      case when v_sort = 'nickname_asc'
        then lower(coalesce(nullif(btrim(u.nickname), ''), au.email::text)) end asc nulls last,
      u.created_at desc,
      u.id
    limit p_limit offset p_offset
  )
  -- 2단계: 잘린 페이지에만 부가 정보 계산
  select
    p.c_id, p.c_email, p.c_nickname, p.c_role, p.c_subscription_type, p.c_account_type,
    p.c_membership_tier, p.c_signup_completed, p.c_identity_verified,
    coalesce(bvp.business_verified, false),
    bvp.business_number,
    p.c_created_at, p.c_last_seen_at, p.c_total_streams,
    p.c_total_listened_seconds, p.c_total_verified_seconds, p.c_withdrawn_at,
    p.c_disabled_at, p.c_pii_masked_at, p.c_last_sign_in_at,
    exists(select 1 from public.subscriptions as s where s.user_id = p.c_id and s.status = 'cancel_scheduled'),
    exists(select 1 from public.promotion_code_redemptions as r where r.user_id = p.c_id),
    p.c_plan_type,
    exists(select 1 from public.enterprise_accounts as ea
            where ea.auth_user_id = p.c_id and ea.deleted_at is null),
    exists(select 1 from public.franchise_stores as fs
            where fs.store_id = p.c_id and fs.status = 'active'),
    coalesce(
      (select ea.enterprise_name from public.enterprise_accounts as ea
        where ea.auth_user_id = p.c_id and ea.deleted_at is null
        order by ea.created_at limit 1),
      (select ea2.enterprise_name
         from public.franchise_stores as fs
         join public.enterprise_franchises as ef
           on ef.franchise_id = fs.franchise_id and ef.role = 'primary' and ef.deleted_at is null
         join public.enterprise_accounts as ea2 on ea2.id = ef.enterprise_account_id
        where fs.store_id = p.c_id and fs.status = 'active'
        limit 1)
    )
  from page as p
  left join public.business_verification_profiles as bvp on bvp.user_id = p.c_id
  order by
    case when v_sort = 'created_asc'    then p.c_created_at end asc,
    case when v_sort = 'last_seen_desc' then p.c_last_seen_at end desc nulls last,
    case when v_sort = 'listened_desc'  then p.c_total_listened_seconds end desc nulls last,
    case when v_sort = 'streams_desc'   then p.c_total_streams end desc nulls last,
    case when v_sort = 'nickname_asc'
      then lower(coalesce(nullif(btrim(p.c_nickname), ''), p.c_email)) end asc nulls last,
    p.c_created_at desc,
    p.c_id;
end; $function$;
