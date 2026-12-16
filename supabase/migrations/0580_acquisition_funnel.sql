-- 0580_acquisition_funnel.sql
-- 유입(채널) → 가입 완료 → 첫 유료 결제 추적.
--
-- 구성
--   1) users.acq_*            : 자동으로 잡힌 '최초 유입' (가입 시점에 고정, 0535 의 자가응답
--                               signup_source 와 별개 필드)
--   2) users.signup_completed_at / signup_ga_claimed_at
--                             : 가입 완료(= signup_completed + 이메일 인증) 시각과
--                               GA4 sign_up 을 이미 보냈는지(1회성)
--   3) visitor_events.channel/anonymous_id/utm_*  : 방문자/방문 집계용 세션 진입 채널
--   4) payment_orders.ga_client_id/ga_session_id  : 결제 시작 화면의 GA 식별자(난수, 개인정보 아님)
--   5) ga4_conversion_events  : 서버에서 결제 승인을 확인한 뒤 GA4 로 보낼 purchase/refund
--                               outbox. (event_name, transaction_id) 유니크 → 웹훅 재전송·재시도
--                               중복 제거. pg_cron 이 1분마다 Measurement Protocol 로 전송.
--   6) admin RPC              : admin_acquisition_funnel(기간·채널별 퍼널),
--                               admin_member_acquisition(회원 1명의 유입·가입·유료)
--
-- 개인정보: GA 로 나가는 값은 채널 코드·플랜·금액·해시된 거래 ID·GA 난수 client_id 뿐.
-- 회원 ID·이메일·이름·주문번호(회원 ID 접두사 포함)는 보내지 않는다.
-- 과거 데이터: 이 마이그레이션 이전 가입자는 acq_channel 이 null → 관리자 화면에서 '미확인'.

-- ---------------------------------------------------------------------------
-- 1) 컬럼
-- ---------------------------------------------------------------------------
alter table public.users
  add column if not exists acq_channel text,
  add column if not exists acq_utm_source text,
  add column if not exists acq_utm_medium text,
  add column if not exists acq_utm_campaign text,
  add column if not exists acq_ref_host text,
  add column if not exists acq_landing_path text,
  add column if not exists acq_first_seen_at timestamptz,
  add column if not exists acq_recorded_at timestamptz,
  add column if not exists signup_completed_at timestamptz,
  add column if not exists signup_ga_claimed_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'users_acq_channel_check') then
    alter table public.users add constraint users_acq_channel_check check (
      acq_channel is null or acq_channel in (
        'instagram_ad','instagram_organic','naver_cafe_banner','naver_search',
        'google_search','article','other','direct_unknown'));
  end if;
end $$;

create index if not exists users_signup_completed_at_idx on public.users (signup_completed_at);

alter table public.visitor_events
  add column if not exists channel text,
  add column if not exists anonymous_id text,
  add column if not exists utm_source text,
  add column if not exists utm_medium text,
  add column if not exists utm_campaign text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'visitor_events_channel_check') then
    alter table public.visitor_events add constraint visitor_events_channel_check check (
      (channel is null or channel in (
        'instagram_ad','instagram_organic','naver_cafe_banner','naver_search',
        'google_search','article','other','direct_unknown'))
      and (anonymous_id is null or length(anonymous_id) <= 64)
      and (utm_source is null or (length(utm_source) <= 100 and position('@' in utm_source) = 0))
      and (utm_medium is null or (length(utm_medium) <= 100 and position('@' in utm_medium) = 0))
      and (utm_campaign is null or (length(utm_campaign) <= 100 and position('@' in utm_campaign) = 0)));
  end if;
end $$;

create index if not exists visitor_events_created_at_idx on public.visitor_events (created_at);

alter table public.payment_orders
  add column if not exists ga_client_id text,
  add column if not exists ga_session_id text;

-- ---------------------------------------------------------------------------
-- 2) 공용 헬퍼
-- ---------------------------------------------------------------------------
create or replace function public._acq_clean(p text, p_len int default 100)
returns text language sql immutable as $$
  select case
    when p is null then null
    when position('@' in p) > 0 then null
    else nullif(left(lower(btrim(p)), p_len), '')
  end
$$;

create or replace function public._acq_channel_ok(p text)
returns boolean language sql immutable as $$
  select p in ('instagram_ad','instagram_organic','naver_cafe_banner','naver_search',
               'google_search','article','other','direct_unknown')
$$;

-- 메타데이터/RPC 의 acq 값을 users 행에 쓴다. p_upgrade=true 면 기존 '직접·미확인'을
-- 확정 채널로 한 번 보강할 수 있다. 호출부는 security definer.
create or replace function public._acq_apply(p_user_id uuid, p_meta jsonb, p_upgrade boolean)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  v_channel text := public._acq_clean(p_meta->>'acq_channel', 40);
  v_first timestamptz;
  v_n int;
begin
  if v_channel is null or not public._acq_channel_ok(v_channel) then
    return false;
  end if;
  begin
    v_first := (p_meta->>'acq_first_seen_at')::timestamptz;
  exception when others then
    v_first := null;
  end;
  if v_first is not null and (v_first > now() + interval '5 minutes' or v_first < now() - interval '400 days') then
    v_first := null;
  end if;

  perform set_config('deudda.acq_write', 'on', true);
  update public.users u set
    acq_channel      = v_channel,
    acq_utm_source   = public._acq_clean(p_meta->>'acq_utm_source'),
    acq_utm_medium   = public._acq_clean(p_meta->>'acq_utm_medium'),
    acq_utm_campaign = public._acq_clean(p_meta->>'acq_utm_campaign'),
    acq_ref_host     = public._acq_clean(p_meta->>'acq_ref_host'),
    acq_landing_path = left(nullif(btrim(split_part(split_part(coalesce(p_meta->>'acq_landing_path',''), '?', 1), '#', 1)), ''), 200),
    acq_first_seen_at = v_first,
    acq_recorded_at  = now()
  where u.id = p_user_id
    and (u.acq_channel is null
         or (p_upgrade and u.acq_channel = 'direct_unknown' and v_channel <> 'direct_unknown'
             and u.signup_completed_at is null));
  get diagnostics v_n = row_count;
  perform set_config('deudda.acq_write', 'off', true);
  return v_n > 0;
end;
$$;
revoke all on function public._acq_apply(uuid, jsonb, boolean) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3) users 가드 + 가입 완료 시각
--    회원이 자기 행을 update 할 수 있어도 acq_* / signup_completed_at / signup_ga_claimed_at 은
--    이 마이그레이션의 함수(deudda.acq_write=on)만 바꿀 수 있다.
-- ---------------------------------------------------------------------------
create or replace function public._trg_users_acquisition_guard()
returns trigger language plpgsql security definer set search_path = public, auth as $$
declare
  v_trusted boolean := coalesce(current_setting('deudda.acq_write', true), '') = 'on';
begin
  if tg_op = 'UPDATE' and not v_trusted then
    new.acq_channel := old.acq_channel;
    new.acq_utm_source := old.acq_utm_source;
    new.acq_utm_medium := old.acq_utm_medium;
    new.acq_utm_campaign := old.acq_utm_campaign;
    new.acq_ref_host := old.acq_ref_host;
    new.acq_landing_path := old.acq_landing_path;
    new.acq_first_seen_at := old.acq_first_seen_at;
    new.acq_recorded_at := old.acq_recorded_at;
    new.signup_completed_at := old.signup_completed_at;
    new.signup_ga_claimed_at := old.signup_ga_claimed_at;
  elsif tg_op = 'INSERT' and not v_trusted then
    new.signup_completed_at := null;
    new.signup_ga_claimed_at := null;
  end if;

  -- 가입 완료 = 필수 정보 입력 완료(signup_completed) + 이메일 인증 완료.
  -- (OAuth 는 생성 시 이메일 인증 상태라 온보딩 완료 시점이 곧 가입 완료.)
  if new.signup_completed is true and new.signup_completed_at is null
     and exists (select 1 from auth.users a where a.id = new.id and a.email_confirmed_at is not null) then
    new.signup_completed_at := now();
  end if;
  return new;
end;
$$;

drop trigger if exists trg_users_acquisition_guard on public.users;
create trigger trg_users_acquisition_guard
  before insert or update on public.users
  for each row execute function public._trg_users_acquisition_guard();

-- 이메일 인증이 나중에 끝나는 경우(필수 정보는 가입 때 이미 입력)
create or replace function public._trg_auth_email_confirmed_signup()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if old.email_confirmed_at is null and new.email_confirmed_at is not null then
    begin
      perform set_config('deudda.acq_write', 'on', true);
      update public.users set signup_completed_at = now()
       where id = new.id and signup_completed is true and signup_completed_at is null;
      perform set_config('deudda.acq_write', 'off', true);
    exception when others then
      raise log 'signup_completed_at on confirm failed: %', SQLERRM;
    end;
  end if;
  return new;
end;
$$;

drop trigger if exists on_auth_user_email_confirmed_signup on auth.users;
create trigger on_auth_user_email_confirmed_signup
  after update of email_confirmed_at on auth.users
  for each row execute function public._trg_auth_email_confirmed_signup();

-- 이메일 가입: signUp metadata 의 acq_* 를 users 로(handle_new_user 다음에 실행 — 트리거 이름순).
create or replace function public._capture_acquisition_from_meta()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  begin
    perform public._acq_apply(new.id, coalesce(new.raw_user_meta_data, '{}'::jsonb), false);
  exception when others then
    raise log 'acquisition capture failed: %', SQLERRM;
  end;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_acquisition on auth.users;
create trigger on_auth_user_created_acquisition
  after insert on auth.users
  for each row execute function public._capture_acquisition_from_meta();

-- 기존 가입 완료 회원: 가입 완료 시각은 생성 시각으로 근사, GA sign_up 은 이미 보낸 것으로 처리
-- (배포 후 기존 회원 로그인에서 sign_up 이 찍히지 않게).
select set_config('deudda.acq_write', 'on', true);
update public.users
   set signup_completed_at = coalesce(signup_completed_at, created_at),
       signup_ga_claimed_at = coalesce(signup_ga_claimed_at, now())
 where signup_completed is true;
select set_config('deudda.acq_write', 'off', true);

-- ---------------------------------------------------------------------------
-- 4) 회원용 RPC
-- ---------------------------------------------------------------------------
-- OAuth 가입: 로그인 직후 클라이언트가 최초 유입을 알린다. 갓 생성된(1시간 이내) 계정이고
-- 아직 가입 완료 전일 때만 반영 → 기존 회원 로그인에서는 아무것도 바뀌지 않는다.
create or replace function public.record_my_acquisition(p_touch jsonb)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_created timestamptz;
begin
  if v_uid is null or p_touch is null or jsonb_typeof(p_touch) <> 'object' then
    return false;
  end if;
  select created_at into v_created from public.users where id = v_uid;
  if v_created is null or v_created < now() - interval '1 hour' then
    return false;
  end if;
  return public._acq_apply(v_uid, p_touch, true);
end;
$$;
revoke all on function public.record_my_acquisition(jsonb) from public, anon;
grant execute on function public.record_my_acquisition(jsonb) to authenticated;

-- 가입 완료 전환을 한 번만 받는다. claimed=true 일 때만 클라이언트가 GA4 sign_up 을 보낸다.
--   state: 'claimed' | 'pending'(아직 가입 완료 아님) | 'already'(이미 보냄/기존 회원)
create or replace function public.claim_signup_conversion()
returns jsonb language plpgsql security definer set search_path = public, auth as $$
declare
  v_uid uuid := auth.uid();
  v_row public.users%rowtype;
  v_provider text;
begin
  if v_uid is null then
    return jsonb_build_object('claimed', false, 'state', 'pending');
  end if;
  select * into v_row from public.users where id = v_uid for update;
  if not found or v_row.signup_completed_at is null then
    return jsonb_build_object('claimed', false, 'state', 'pending');
  end if;
  if v_row.signup_ga_claimed_at is not null then
    return jsonb_build_object('claimed', false, 'state', 'already');
  end if;

  perform set_config('deudda.acq_write', 'on', true);
  update public.users set signup_ga_claimed_at = now() where id = v_uid;
  perform set_config('deudda.acq_write', 'off', true);

  -- 오래 묵은 계정이 뒤늦게 완료된 경우(30일 초과)는 '신규 가입' 이벤트로 보지 않는다.
  if v_row.created_at < now() - interval '30 days' then
    return jsonb_build_object('claimed', false, 'state', 'already');
  end if;

  select coalesce(a.raw_app_meta_data->>'provider', 'email') into v_provider
    from auth.users a where a.id = v_uid;
  return jsonb_build_object(
    'claimed', true,
    'state', 'claimed',
    'method', coalesce(v_provider, 'email'),
    'channel', coalesce(v_row.acq_channel, 'direct_unknown'),
    'account_type', v_row.account_type);
end;
$$;
revoke all on function public.claim_signup_conversion() from public, anon;
grant execute on function public.claim_signup_conversion() to authenticated;

-- ---------------------------------------------------------------------------
-- 5) GA4 purchase/refund outbox
-- ---------------------------------------------------------------------------
create table if not exists public.ga4_conversion_events (
  id bigserial primary key,
  event_name text not null check (event_name in ('purchase', 'refund')),
  transaction_id text not null,
  payment_order_id uuid references public.payment_orders(id) on delete set null,
  amount integer not null,
  plan_type text,
  is_first_payment boolean,
  first_touch_channel text,
  client_id text not null,
  session_id text,
  occurred_at timestamptz not null default now(),
  status text not null default 'pending' check (status in ('pending', 'sent', 'skipped')),
  attempts int not null default 0,
  net_request_id bigint,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  unique (event_name, transaction_id)
);
alter table public.ga4_conversion_events enable row level security;
revoke all on public.ga4_conversion_events from anon, authenticated;
create index if not exists ga4_conversion_events_pending_idx
  on public.ga4_conversion_events (created_at) where status = 'pending';

create or replace function public._ga4_tx_id(p_order public.payment_orders)
returns text language sql immutable as $$
  -- 결제사 거래번호(mul_no) 기준. 해시해서 보낸다(원본 주문번호엔 회원 ID 접두사가 있다).
  select 'tx_' || left(md5('deudda:' || coalesce(p_order.payapp_mul_no, p_order.id::text)), 20)
$$;

create or replace function public._trg_payment_orders_ga4()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_event text;
  v_amount int := coalesce(new.final_amount, new.amount, 0);
  v_client text;
  v_session text;
  v_first boolean;
  v_channel text;
  v_at timestamptz;
begin
  if new.status = 'paid' and (tg_op = 'INSERT' or old.status is distinct from 'paid') then
    v_event := 'purchase';
    v_at := coalesce(new.paid_at, now());
  elsif new.status = 'refunded' and tg_op = 'UPDATE' and old.status is distinct from 'refunded' then
    v_event := 'refund';
    v_at := coalesce(new.refunded_at, now());
  else
    return new;
  end if;
  if v_amount <= 0 then
    return new; -- 무료(0원) 처리는 매출 이벤트가 아님
  end if;

  begin
    v_client := new.ga_client_id;
    v_session := new.ga_session_id;
    if v_client is null then
      select o.ga_client_id into v_client
        from public.payment_orders o
       where o.user_id = new.user_id and o.ga_client_id is not null and o.id <> new.id
       order by o.created_at desc limit 1;
    end if;
    if v_client is null then
      -- GA 식별자를 모르면 무작위 client_id(회원과 연결 불가) — 매출 집계만 맞춘다.
      v_client := (floor(random() * 1e9)::bigint + 1)::text || '.' || extract(epoch from now())::bigint::text;
    end if;

    v_first := not exists (
      select 1 from public.payment_orders o
       where o.user_id = new.user_id and o.id <> new.id
         and o.status in ('paid', 'refunded') and coalesce(o.final_amount, o.amount, 0) > 0
         and coalesce(o.paid_at, o.created_at) < v_at);
    select acq_channel into v_channel from public.users where id = new.user_id;

    insert into public.ga4_conversion_events
      (event_name, transaction_id, payment_order_id, amount, plan_type, is_first_payment,
       first_touch_channel, client_id, session_id, occurred_at)
    values
      (v_event, public._ga4_tx_id(new), new.id, v_amount, new.plan_type,
       case when v_event = 'purchase' then v_first end,
       coalesce(v_channel, 'direct_unknown'), v_client, v_session, v_at)
    on conflict (event_name, transaction_id) do nothing;
  exception when others then
    raise log 'ga4 outbox enqueue failed: %', SQLERRM; -- 결제 처리는 절대 막지 않는다
  end;
  return new;
end;
$$;

drop trigger if exists trg_payment_orders_ga4 on public.payment_orders;
create trigger trg_payment_orders_ga4
  after insert or update of status on public.payment_orders
  for each row execute function public._trg_payment_orders_ga4();

-- 1분마다 outbox → GA4 Measurement Protocol.
-- API secret 은 vault 'ga4_mp_api_secret'. 없으면 pending 으로 쌓아 두고(72시간 지나면 skipped)
-- 아무것도 보내지 않는다.
create or replace function public.cron_dispatch_ga4_conversions(p_limit int default 25)
returns int language plpgsql security definer set search_path = public, extensions, net, vault as $$
declare
  v_secret text;
  r record;
  v_params jsonb;
  v_body jsonb;
  v_req bigint;
  v_n int := 0;
begin
  update public.ga4_conversion_events
     set status = 'skipped'
   where status = 'pending' and occurred_at < now() - interval '71 hours';

  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'ga4_mp_api_secret' limit 1;
  if coalesce(v_secret, '') = '' then
    return 0;
  end if;

  for r in
    select * from public.ga4_conversion_events
     where status = 'pending'
     order by created_at
     limit greatest(1, least(p_limit, 100))
     for update skip locked
  loop
    v_params := jsonb_build_object(
      'transaction_id', r.transaction_id,
      'value', r.amount,
      'currency', 'KRW',
      'engagement_time_msec', 1,
      'first_touch_channel', r.first_touch_channel,
      'plan_type', r.plan_type);
    if r.event_name = 'purchase' then
      v_params := v_params
        || jsonb_build_object('is_first_payment', case when r.is_first_payment then 'yes' else 'no' end)
        || jsonb_build_object('items', jsonb_build_array(jsonb_build_object(
             'item_id', coalesce(r.plan_type, 'plan'), 'item_name', coalesce(r.plan_type, 'plan'),
             'price', r.amount, 'quantity', 1)));
    end if;
    if r.session_id ~ '^\d{1,12}$' then
      v_params := v_params || jsonb_build_object('session_id', r.session_id::bigint);
    end if;
    v_body := jsonb_build_object(
      'client_id', r.client_id,
      'timestamp_micros', (extract(epoch from r.occurred_at) * 1000000)::bigint,
      'events', jsonb_build_array(jsonb_build_object('name', r.event_name, 'params', v_params)));

    select net.http_post(
      url := 'https://www.google-analytics.com/mp/collect',
      params := jsonb_build_object('measurement_id', 'G-GBS7QGPY8Q', 'api_secret', v_secret),
      headers := jsonb_build_object('content-type', 'application/json'),
      body := v_body,
      timeout_milliseconds := 10000) into v_req;

    update public.ga4_conversion_events
       set status = 'sent', sent_at = now(), attempts = attempts + 1, net_request_id = v_req
     where id = r.id;
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$$;
revoke all on function public.cron_dispatch_ga4_conversions(int) from public, anon, authenticated;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'srr-ga4-conversions') then
    perform cron.unschedule('srr-ga4-conversions');
  end if;
  perform cron.schedule('srr-ga4-conversions', '* * * * *', 'select public.cron_dispatch_ga4_conversions(25);');
end $$;

-- ---------------------------------------------------------------------------
-- 6) 관리자 RPC (users.role = 'admin' 만 — 기존 관리자 권한과 동일, 넓히지 않음)
-- ---------------------------------------------------------------------------
create or replace function public.admin_acquisition_funnel(p_from timestamptz, p_to timestamptz)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_rows jsonb;
  v_totals jsonb;
begin
  if not exists (select 1 from public.users u where u.id = auth.uid() and u.role = 'admin') then
    raise exception 'unauthorized';
  end if;
  if p_from is null or p_to is null or p_to <= p_from or p_to - p_from > interval '400 days' then
    raise exception 'invalid range';
  end if;

  with sess as (
    -- 세션 단위 진입 채널: 그 세션의 첫 기록 채널. 채널 기록 전(과거) 세션은 'unknown'(미확인).
    select v.session_id,
           (array_agg(coalesce(v.anonymous_id, v.session_id) order by v.created_at))[1] as visitor_key,
           coalesce((array_agg(v.channel order by v.created_at) filter (where v.channel is not null))[1], 'unknown') as channel
      from public.visitor_events v
     where v.created_at >= p_from and v.created_at < p_to and v.session_id is not null
     group by v.session_id
  ),
  visits as (
    select channel, count(*) as visits, count(distinct visitor_key) as visitors
      from sess group by channel
  ),
  signups as (
    select coalesce(u.acq_channel, 'unknown') as channel,
           count(*) as signups,
           count(*) filter (where exists (
             select 1 from public.payment_orders o
              where o.user_id = u.id and o.status in ('paid', 'refunded')
                and coalesce(o.final_amount, o.amount, 0) > 0)) as signup_paid
      from public.users u
     where u.signup_completed_at >= p_from and u.signup_completed_at < p_to
     group by 1
  ),
  first_paid as (
    select f.user_id, f.first_paid_at
      from (select o.user_id, min(coalesce(o.paid_at, o.created_at)) as first_paid_at
              from public.payment_orders o
             where o.status in ('paid', 'refunded') and coalesce(o.final_amount, o.amount, 0) > 0
             group by o.user_id) f
     where f.first_paid_at >= p_from and f.first_paid_at < p_to
  ),
  fp as (
    select coalesce(u.acq_channel, 'unknown') as channel, count(*) as first_paid
      from first_paid f join public.users u on u.id = f.user_id
     group by 1
  ),
  chans as (
    select channel from visits union select channel from signups union select channel from fp
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'channel', c.channel,
           'visitors', coalesce(vi.visitors, 0),
           'visits', coalesce(vi.visits, 0),
           'signups', coalesce(s.signups, 0),
           'signup_paid', coalesce(s.signup_paid, 0),
           'first_paid', coalesce(fp.first_paid, 0)
         ) order by coalesce(vi.visitors, 0) desc, c.channel), '[]'::jsonb)
    into v_rows
    from chans c
    left join visits vi on vi.channel = c.channel
    left join signups s on s.channel = c.channel
    left join fp on fp.channel = c.channel;

  select jsonb_build_object(
    'visitors', (select count(distinct coalesce(v.anonymous_id, v.session_id)) from public.visitor_events v
                  where v.created_at >= p_from and v.created_at < p_to and v.session_id is not null),
    'visits', (select count(distinct v.session_id) from public.visitor_events v
                where v.created_at >= p_from and v.created_at < p_to),
    'signups', (select count(*) from public.users u
                 where u.signup_completed_at >= p_from and u.signup_completed_at < p_to),
    'paid_count', (select count(*) from public.payment_orders o
                    where o.status in ('paid', 'refunded') and coalesce(o.final_amount, o.amount, 0) > 0
                      and coalesce(o.paid_at, o.created_at) >= p_from and coalesce(o.paid_at, o.created_at) < p_to),
    'paid_amount', (select coalesce(sum(coalesce(o.final_amount, o.amount)), 0) from public.payment_orders o
                     where o.status in ('paid', 'refunded') and coalesce(o.final_amount, o.amount, 0) > 0
                       and coalesce(o.paid_at, o.created_at) >= p_from and coalesce(o.paid_at, o.created_at) < p_to),
    'first_paid_members', (select count(*) from (
                     select o.user_id, min(coalesce(o.paid_at, o.created_at)) m from public.payment_orders o
                      where o.status in ('paid', 'refunded') and coalesce(o.final_amount, o.amount, 0) > 0
                      group by o.user_id) x where x.m >= p_from and x.m < p_to),
    'trial_started', (select count(*) from public.users u
                       where u.free_trial_started_at >= p_from and u.free_trial_started_at < p_to),
    'failed', (select count(*) from public.payment_orders o
                where o.status = 'failed' and o.created_at >= p_from and o.created_at < p_to),
    'canceled', (select count(*) from public.payment_orders o
                  where o.status in ('canceled', 'cancelled') and o.created_at >= p_from and o.created_at < p_to),
    'refunded', (select count(*) from public.payment_orders o
                  where o.status = 'refunded' and coalesce(o.refunded_at, o.updated_at) >= p_from
                    and coalesce(o.refunded_at, o.updated_at) < p_to),
    'abandoned', (select count(*) from public.payment_orders o
                   where o.status = 'requested' and o.created_at >= p_from and o.created_at < p_to),
    'channel_tracking_since', (select min(created_at) from public.visitor_events where channel is not null),
    'acq_tracking_since', (select min(acq_recorded_at) from public.users where acq_recorded_at is not null)
  ) into v_totals;

  return jsonb_build_object('rows', v_rows, 'totals', v_totals, 'from', p_from, 'to', p_to);
end;
$$;
revoke all on function public.admin_acquisition_funnel(timestamptz, timestamptz) from public, anon;
grant execute on function public.admin_acquisition_funnel(timestamptz, timestamptz) to authenticated;

create or replace function public.admin_member_acquisition(p_user_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_row public.users%rowtype;
  v_first_paid timestamptz;
  v_paid_count int;
begin
  if not exists (select 1 from public.users u where u.id = auth.uid() and u.role = 'admin') then
    raise exception 'unauthorized';
  end if;
  select * into v_row from public.users where id = p_user_id;
  if not found then
    return null;
  end if;
  select min(coalesce(o.paid_at, o.created_at)), count(*)
    into v_first_paid, v_paid_count
    from public.payment_orders o
   where o.user_id = p_user_id and o.status in ('paid', 'refunded') and coalesce(o.final_amount, o.amount, 0) > 0;
  return jsonb_build_object(
    'channel', v_row.acq_channel,
    'utm_source', v_row.acq_utm_source,
    'utm_medium', v_row.acq_utm_medium,
    'utm_campaign', v_row.acq_utm_campaign,
    'ref_host', v_row.acq_ref_host,
    'landing_path', v_row.acq_landing_path,
    'first_seen_at', v_row.acq_first_seen_at,
    'signup_completed_at', v_row.signup_completed_at,
    'first_paid_at', v_first_paid,
    'paid_count', coalesce(v_paid_count, 0));
end;
$$;
revoke all on function public.admin_member_acquisition(uuid) from public, anon;
grant execute on function public.admin_member_acquisition(uuid) to authenticated;
