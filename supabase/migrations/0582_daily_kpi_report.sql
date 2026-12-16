-- 0582: 듣다 일일 지표 리포트 (매일 11:00 KST) + oogam 대화방 분리
--
-- 1) _kpi_window(from, to): 구간 지표(방문자·업로드·통과·가입·첫 결제)와
--    구간 끝 시점의 누적 지표(총 발매·총 업로드)를 jsonb 로 계산한다.
-- 2) srr_daily_kpi_report(dry_run, today):
--    - 매일: 전일 vs 그 전날
--    - 수요일: 지난 7일 vs 그 전 7일 (지난주 수요일 대비)
--    - 그 달 마지막 수요일: 이번 달 1일~어제 vs 지난달 같은 기간
--    admin_notifications(kind 'daily_kpi_report') 에 넣으면 슬랙·oogam 으로 나간다.
-- 3) oogam 전달 시 출처(source)를 종류별로 나눈다 → oogam 이 출처별 대화방을 자동 생성
--    store_check_report → '듣다 정기점검' ("듣다 정기점검 리포트" 방)
--    daily_kpi_report   → '듣다 일일'     ("듣다 일일 리포트" 방)
--    그 외               → '듣다'          (기존 "듣다 리포트" 방)
-- 4) cron 'srr-daily-kpi-report' 0 2 * * * (UTC) = 매일 11:00 KST

create or replace function public._kpi_window(p_from timestamptz, p_to timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with first_paid as (
    select distinct on (user_id) user_id, plan_type, coalesce(paid_at, created_at) as paid_ts
      from public.payment_orders
     where status in ('paid', 'refunded')
     order by user_id, coalesce(paid_at, created_at)
  ),
  last_state as (
    select distinct on (track_id) track_id, to_release_status
      from public.track_moderation_events
     where created_at < p_to and to_release_status is not null
     order by track_id, created_at desc, id desc
  )
  select jsonb_build_object(
    'visitors', (select count(distinct coalesce(anonymous_id::text, session_id, user_id::text))
                   from public.visitor_events where created_at >= p_from and created_at < p_to),
    'uploads', (select count(*) from public.tracks where created_at >= p_from and created_at < p_to),
    'approved', (select count(distinct track_id) from public.track_moderation_events
                  where action = 'approved_and_released' and created_at >= p_from and created_at < p_to),
    'released_total', (select count(*) from last_state where to_release_status = 'released'),
    'uploads_total', (select count(*) from public.tracks where created_at < p_to),
    'user_signups', (select count(*) from public.users
                      where signup_completed_at >= p_from and signup_completed_at < p_to
                        and account_type in ('individual', 'business')),
    'artist_signups', (select count(*) from public.users
                        where signup_completed_at >= p_from and signup_completed_at < p_to
                          and account_type = 'artist'),
    'user_payments', (select count(*) from first_paid
                       where paid_ts >= p_from and paid_ts < p_to and plan_type in ('individual', 'business')),
    'artist_payments', (select count(*) from first_paid
                         where paid_ts >= p_from and paid_ts < p_to and plan_type like 'artist%')
  );
$$;

revoke all on function public._kpi_window(timestamptz, timestamptz) from public, anon, authenticated;

-- 증감 표시: ▲ 12.5% / ▼ 3.0% / 변동 없음 / 신규 발생
create or replace function public._kpi_delta(p_cur numeric, p_prev numeric)
returns text
language sql
immutable
as $$
  select case
    when coalesce(p_prev, 0) = 0 and coalesce(p_cur, 0) = 0 then '변동 없음'
    when coalesce(p_prev, 0) = 0 then '신규 발생'
    when p_cur = p_prev then '변동 없음'
    when p_cur > p_prev then '▲ ' || to_char(round((p_cur - p_prev) / p_prev * 100, 1), 'FM999990.0') || '%'
    else '▼ ' || to_char(round((p_prev - p_cur) / p_prev * 100, 1), 'FM999990.0') || '%'
  end;
$$;

-- 한 구간 비교 블록 (이전 값은 괄호 안에)
create or replace function public._kpi_block(p_cur jsonb, p_prev jsonb, p_prev_label text)
returns text
language plpgsql
immutable
as $$
declare
  v_lines text[] := '{}';
  v_def text[][] := array[
    array['visitors', '총 방문자', '명'],
    array['uploads', '신규 업로드', '곡'],
    array['approved', '통과된 음원', '곡'],
    array['released_total', '총 발매 음원', '곡'],
    array['uploads_total', '총 업로드', '곡'],
    array['user_signups', '신규 유저 가입', '건'],
    array['artist_signups', '신규 아티스트 가입', '건'],
    array['user_payments', '신규 유저 결제', '건'],
    array['artist_payments', '신규 아티스트 결제', '건']
  ];
  i int;
  c numeric;
  p numeric;
begin
  for i in 1 .. array_length(v_def, 1) loop
    c := coalesce((p_cur ->> v_def[i][1])::numeric, 0);
    p := coalesce((p_prev ->> v_def[i][1])::numeric, 0);
    v_lines := v_lines || format('• %s: %s%s  %s (%s %s%s)',
      v_def[i][2], to_char(c, 'FM999,999,990'), v_def[i][3],
      public._kpi_delta(c, p), p_prev_label, to_char(p, 'FM999,999,990'), v_def[i][3]);
  end loop;
  return array_to_string(v_lines, E'\n');
end;
$$;

create or replace function public.srr_daily_kpi_report(p_dry_run boolean default false, p_today date default null)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_today date := coalesce(p_today, (now() at time zone 'Asia/Seoul')::date);
  v_day date := v_today - 1;
  v_dow text[] := array['일', '월', '화', '수', '목', '금', '토'];
  v_is_wed boolean := extract(isodow from v_today) = 3;
  v_is_last_wed boolean := extract(isodow from v_today) = 3
                           and extract(month from v_today + 7) <> extract(month from v_today);
  v_body text;
  v_title text;
  v_m_start date;
  v_pm_start date;
  v_pm_end date;
begin
  -- KST 날짜 → timestamptz 경계
  v_body := format(E'■ 전일 지표 · %s(%s)\n', to_char(v_day, 'MM/DD'), v_dow[extract(dow from v_day)::int + 1])
    || public._kpi_block(
         public._kpi_window((v_day::timestamp at time zone 'Asia/Seoul'), (v_today::timestamp at time zone 'Asia/Seoul')),
         public._kpi_window(((v_day - 1)::timestamp at time zone 'Asia/Seoul'), (v_day::timestamp at time zone 'Asia/Seoul')),
         '전일');
  v_title := format('[일일 리포트] %s(%s) 듣다 지표', to_char(v_day, 'MM/DD'), v_dow[extract(dow from v_day)::int + 1]);

  if v_is_wed then
    v_body := v_body || format(E'\n\n■ 주간 비교 · 지난 7일(%s~%s) vs 그 전 7일(%s~%s)\n',
        to_char(v_today - 7, 'MM/DD'), to_char(v_day, 'MM/DD'),
        to_char(v_today - 14, 'MM/DD'), to_char(v_today - 8, 'MM/DD'))
      || public._kpi_block(
           public._kpi_window(((v_today - 7)::timestamp at time zone 'Asia/Seoul'), (v_today::timestamp at time zone 'Asia/Seoul')),
           public._kpi_window(((v_today - 14)::timestamp at time zone 'Asia/Seoul'), ((v_today - 7)::timestamp at time zone 'Asia/Seoul')),
           '전주');
    v_title := v_title || ' + 주간';
  end if;

  if v_is_last_wed then
    v_m_start := date_trunc('month', v_day)::date;
    v_pm_start := (v_m_start - interval '1 month')::date;
    -- 지난달 같은 일수 (지난달이 더 짧으면 말일까지)
    v_pm_end := least(v_pm_start + (v_today - v_m_start), v_m_start);
    v_body := v_body || format(E'\n\n■ 월간 비교 · 이번 달(%s~%s) vs 지난달 같은 기간(%s~%s)\n',
        to_char(v_m_start, 'MM/DD'), to_char(v_day, 'MM/DD'),
        to_char(v_pm_start, 'MM/DD'), to_char(v_pm_end - 1, 'MM/DD'))
      || public._kpi_block(
           public._kpi_window((v_m_start::timestamp at time zone 'Asia/Seoul'), (v_today::timestamp at time zone 'Asia/Seoul')),
           public._kpi_window((v_pm_start::timestamp at time zone 'Asia/Seoul'), (v_pm_end::timestamp at time zone 'Asia/Seoul')),
           '전월');
    v_title := v_title || ' + 월간';
  end if;

  v_body := v_body || E'\n\n※ 방문자는 기기 기준 중복 제외, 가입은 가입 완료 기준, 결제는 회원별 첫 결제 기준 (총 발매·총 업로드는 해당 시점 누적)';

  if not p_dry_run then
    insert into public.admin_notifications (kind, severity, title, body, context)
    values ('daily_kpi_report', 'info', v_title, v_body,
            jsonb_build_object('source', 'srr_daily_kpi_report', 'day', v_day,
                               'weekly', v_is_wed, 'monthly', v_is_last_wed));
  end if;
  return v_title || E'\n\n' || v_body;
end;
$$;

revoke all on function public.srr_daily_kpi_report(boolean, date) from public, anon, authenticated;

-- oogam 전달: 종류별 출처 분리 (oogam 은 출처마다 "<출처> 리포트" 대화방을 만든다)
create or replace function public.cron_forward_notifications_to_oogam(p_limit integer default 20)
returns integer
language plpgsql
security definer
set search_path to 'public', 'extensions', 'net'
as $function$
declare
  v_token text;
  v_last bigint;
  v_sent int := 0;
  r record;
begin
  select decrypted_secret into v_token from vault.decrypted_secrets where name = 'oogam_report_token' limit 1;
  if coalesce(v_token, '') = '' then
    return 0;
  end if;

  select last_id into v_last from public.oogam_forward_state where id = 1 for update skip locked;
  if v_last is null then
    return 0; -- 다른 실행이 처리 중
  end if;

  for r in
    select id, kind, severity, title, body, created_at
      from public.admin_notifications
     where id > v_last
     order by id
     limit greatest(1, p_limit)
  loop
    begin
      perform net.http_post(
        url := 'https://oogam.co.kr/api/v1/integrations/reports',
        headers := jsonb_build_object('content-type', 'application/json', 'x-oogam-token', v_token),
        body := jsonb_build_object(
          'source', case r.kind
                      when 'store_check_report' then '듣다 정기점검'
                      when 'daily_kpi_report' then '듣다 일일'
                      else '듣다' end,
          'kind', left(coalesce(r.kind, 'notification'), 60),
          'severity', case lower(coalesce(r.severity, 'info'))
                        when 'error' then 'ERROR' when 'critical' then 'ERROR'
                        when 'warning' then 'WARNING' when 'success' then 'SUCCESS'
                        else 'INFO' end,
          'title', left(coalesce(nullif(r.title, ''), '(제목 없음)'), 200),
          'body', left(coalesce(r.body, ''), 20000),
          'dedupeKey', 'deudda-admin-notification-' || r.id,
          'occurredAt', to_char(r.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ),
        timeout_milliseconds := 8000);
      v_sent := v_sent + 1;
    exception when others then
      update public.oogam_forward_state set last_error = left(SQLERRM, 200), last_run_at = now() where id = 1;
      exit; -- 다음 실행에서 이 알림부터 다시 시도
    end;
    v_last := r.id;
  end loop;

  update public.oogam_forward_state
     set last_id = v_last, last_run_at = now(), last_sent = v_sent,
         last_error = case when v_sent > 0 then null else last_error end
   where id = 1;
  return v_sent;
end;
$function$;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'srr-daily-kpi-report') then
    perform cron.unschedule('srr-daily-kpi-report');
  end if;
  perform cron.schedule('srr-daily-kpi-report', '0 2 * * *', 'select public.srr_daily_kpi_report(false)');
end $$;
