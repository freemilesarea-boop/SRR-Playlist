-- 0588: 관리자 대시보드 기간 선택 (오늘 / 7일 / 30일 / 3개월 / 6개월 / 1년 / 직접 지정)
--
-- 기존 admin_dashboard_stats·admin_top_tracks·admin_top_playlists 는 '오늘'만,
-- admin_daily_series 는 최근 N일만 본다. 임의 기간(KST 날짜, 양끝 포함)을 받는 RPC 를 새로 둔다.
-- 기존 RPC 는 다른 화면이 쓰므로 그대로 둔다.
--
-- · admin_period_stats(p_from, p_to)          기간 합계 + 직전 같은 길이 기간 합계(증감 비교용)
-- · admin_period_series(p_from, p_to, p_bucket) 일/주/월 단위 추이 ('auto': 92일 이하 일, 366일 이하 주, 그 이상 월)
-- · admin_period_top_tracks / admin_period_top_playlists  기간 인기 곡·플레이리스트
--
-- 정의는 대시보드 기존 카드와 같다: 방문=visitor_events 행, 고유 방문=session_id,
-- 스트리밍=stream_events 'milestone_30s', 매출=payment_orders paid & 미환불 (기업 결제는 따로).
-- 기간은 최대 800일.
--
-- 같은 변경: 총관리자(0587 is_owner)에 freemilesarea@gmail.com 추가(2026-12-31 운영 요청).

update public.admin_users set is_owner = true where lower(email) = 'freemilesarea@gmail.com';

create or replace function public._admin_period_bounds(p_from date, p_to date)
 returns table(from_ts timestamptz, to_ts timestamptz)
 language plpgsql
 immutable
as $function$
begin
  if p_from is null or p_to is null then raise exception '기간을 지정하세요'; end if;
  if p_to < p_from then raise exception '종료일이 시작일보다 빠릅니다'; end if;
  if p_to - p_from > 800 then raise exception '기간은 최대 800일까지 조회할 수 있습니다'; end if;
  return query select (p_from::text || ' 00:00:00+09')::timestamptz,
                      ((p_to + 1)::text || ' 00:00:00+09')::timestamptz;
end;
$function$;

create or replace function public._admin_period_totals(p_from_ts timestamptz, p_to_ts timestamptz)
 returns jsonb
 language sql
 stable
 security definer
 set search_path to 'public'
as $function$
  select jsonb_build_object(
    'visitors', (select count(*) from public.visitor_events ve
                  where ve.created_at >= p_from_ts and ve.created_at < p_to_ts),
    'unique_visitors', (select count(distinct ve.session_id) from public.visitor_events ve
                  where ve.created_at >= p_from_ts and ve.created_at < p_to_ts),
    'active_users', (select count(distinct x.uid) from (
                  select ve.user_id uid from public.visitor_events ve
                   where ve.user_id is not null and ve.created_at >= p_from_ts and ve.created_at < p_to_ts
                  union
                  select se.user_id from public.stream_events se
                   where se.user_id is not null and se.created_at >= p_from_ts and se.created_at < p_to_ts) x),
    'streams', (select count(*) from public.stream_events se
                  where se.created_at >= p_from_ts and se.created_at < p_to_ts
                    and se.event_type = 'milestone_30s'),
    'new_users', (select count(*) from public.users u
                  where u.created_at >= p_from_ts and u.created_at < p_to_ts),
    'revenue', coalesce((select sum(po.amount) from public.payment_orders po
                  where po.status = 'paid' and po.refunded_at is null
                    and po.paid_at >= p_from_ts and po.paid_at < p_to_ts), 0),
    'paid_orders', (select count(*) from public.payment_orders po
                  where po.status = 'paid' and po.refunded_at is null
                    and po.paid_at >= p_from_ts and po.paid_at < p_to_ts),
    'payers', (select count(distinct po.user_id) from public.payment_orders po
                  where po.status = 'paid' and po.refunded_at is null
                    and po.paid_at >= p_from_ts and po.paid_at < p_to_ts),
    'enterprise_revenue', coalesce((select sum(eo.amount) from public.enterprise_payment_orders eo
                  where eo.status = 'paid' and eo.paid_at >= p_from_ts and eo.paid_at < p_to_ts), 0)
  );
$function$;

revoke all on function public._admin_period_totals(timestamptz, timestamptz) from public, anon, authenticated;

create or replace function public.admin_period_stats(p_from date, p_to date)
 returns jsonb
 language plpgsql
 stable
 security definer
 set search_path to 'public'
as $function$
declare
  b record;
  v_len int := p_to - p_from + 1;
  v_prev_from date := p_from - (p_to - p_from + 1);
begin
  if not public._internal_is_admin_caller() then raise exception 'admin only'; end if;
  select * into b from public._admin_period_bounds(p_from, p_to);
  return jsonb_build_object(
    'from', p_from, 'to', p_to, 'days', v_len,
    'current', public._admin_period_totals(b.from_ts, b.to_ts),
    'previous_from', v_prev_from, 'previous_to', p_from - 1,
    'previous', public._admin_period_totals(
        (v_prev_from::text || ' 00:00:00+09')::timestamptz, b.from_ts)
  );
end;
$function$;

create or replace function public.admin_period_series(p_from date, p_to date, p_bucket text default 'auto')
 returns table(bucket_start date, visitors bigint, unique_visitors bigint, streams bigint,
               new_users bigint, revenue bigint)
 language plpgsql
 stable
 security definer
 set search_path to 'public'
as $function$
declare
  b record;
  v_unit text;
begin
  if not public._internal_is_admin_caller() then raise exception 'admin only'; end if;
  select * into b from public._admin_period_bounds(p_from, p_to);
  v_unit := case
    when p_bucket in ('day','week','month') then p_bucket
    when p_to - p_from + 1 <= 92 then 'day'
    when p_to - p_from + 1 <= 366 then 'week'
    else 'month' end;

  return query
  with buckets as (
    select distinct (date_trunc(v_unit, g)::date) as bs
    from generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') g
  ),
  ve as (
    select date_trunc(v_unit, (x.created_at at time zone 'Asia/Seoul'))::date bs,
           count(*)::bigint c, count(distinct x.session_id)::bigint u
    from public.visitor_events x
    where x.created_at >= b.from_ts and x.created_at < b.to_ts group by 1
  ),
  se as (
    select date_trunc(v_unit, (x.created_at at time zone 'Asia/Seoul'))::date bs, count(*)::bigint c
    from public.stream_events x
    where x.created_at >= b.from_ts and x.created_at < b.to_ts and x.event_type = 'milestone_30s'
    group by 1
  ),
  nu as (
    select date_trunc(v_unit, (x.created_at at time zone 'Asia/Seoul'))::date bs, count(*)::bigint c
    from public.users x
    where x.created_at >= b.from_ts and x.created_at < b.to_ts group by 1
  ),
  po as (
    select date_trunc(v_unit, (x.paid_at at time zone 'Asia/Seoul'))::date bs, sum(x.amount)::bigint c
    from public.payment_orders x
    where x.status = 'paid' and x.refunded_at is null
      and x.paid_at >= b.from_ts and x.paid_at < b.to_ts group by 1
  )
  select bk.bs, coalesce(ve.c,0), coalesce(ve.u,0), coalesce(se.c,0), coalesce(nu.c,0), coalesce(po.c,0)
  from buckets bk
  left join ve on ve.bs = bk.bs
  left join se on se.bs = bk.bs
  left join nu on nu.bs = bk.bs
  left join po on po.bs = bk.bs
  order by bk.bs;
end;
$function$;

create or replace function public.admin_period_top_tracks(p_from date, p_to date, p_limit int default 10)
 returns table(track_id uuid, title text, artist text, plays bigint, completes bigint, avg_seconds numeric)
 language plpgsql
 stable
 security definer
 set search_path to 'public'
as $function$
declare b record;
begin
  if not public._internal_is_admin_caller() then raise exception 'admin only'; end if;
  select * into b from public._admin_period_bounds(p_from, p_to);
  return query
  select t.id, t.title, t.artist,
    count(*) filter (where se.event_type = 'milestone_30s'),
    count(*) filter (where se.completed = true),
    coalesce(avg(se.listened_seconds) filter (where se.event_type in ('milestone_30s','complete')), 0)::numeric
  from public.stream_events se join public.tracks t on t.id = se.track_id
  where se.created_at >= b.from_ts and se.created_at < b.to_ts
  group by t.id, t.title, t.artist
  order by 4 desc
  limit greatest(1, least(p_limit, 100));
end;
$function$;

create or replace function public.admin_period_top_playlists(p_from date, p_to date, p_limit int default 10)
 returns table(playlist_id uuid, title text, category text, plays bigint)
 language plpgsql
 stable
 security definer
 set search_path to 'public'
as $function$
declare b record;
begin
  if not public._internal_is_admin_caller() then raise exception 'admin only'; end if;
  select * into b from public._admin_period_bounds(p_from, p_to);
  return query
  select p.id, p.title, p.category, count(*) filter (where se.event_type = 'milestone_30s')
  from public.stream_events se join public.playlists p on p.id = se.playlist_id
  where se.created_at >= b.from_ts and se.created_at < b.to_ts
  group by p.id, p.title, p.category
  order by 4 desc
  limit greatest(1, least(p_limit, 100));
end;
$function$;

revoke all on function public.admin_period_stats(date, date) from public, anon;
revoke all on function public.admin_period_series(date, date, text) from public, anon;
revoke all on function public.admin_period_top_tracks(date, date, int) from public, anon;
revoke all on function public.admin_period_top_playlists(date, date, int) from public, anon;
grant execute on function public.admin_period_stats(date, date) to authenticated;
grant execute on function public.admin_period_series(date, date, text) to authenticated;
grant execute on function public.admin_period_top_tracks(date, date, int) to authenticated;
grant execute on function public.admin_period_top_playlists(date, date, int) to authenticated;
