-- 0574 — 사업자 직접 안내방송 (글자 → 음성, TTS)
--
-- 왜
--   지금까지 안내방송은 관리자 등록이나 본사 요청(음원 파일)으로만 만들 수 있었다.
--   2026-12-01: 사업자 회원이 문구만 적으면("오전 10시부터 오후 2시까지 삼겹살 1근에 만원에 할인합니다")
--   음성으로 만들어 원하는 시간에 자기 매장에서 나오게 한다.
--
-- 흐름
--   1) 화면 → Edge Function store-tts-generate: _store_tts_precheck 로 자격·문구 검사 →
--      음성 생성 서버(MeloTTS) → enterprise-announcements 버킷 store-tts/<uid>/ 에 mp3 업로드
--   2) 화면 → store_tts_announcement_create: 자산 + 매장 범위(scope 'store', 본인 uid) 일정 등록
--   3) 재생은 기존 그대로 — store_get_upcoming_announcements 가 scope 'store' 의 본인 uid 일정을 돌려준다.
--
-- 기존 재생·본사·관리자 흐름은 건드리지 않는다 (컬럼 추가 + 새 함수만).

-- ============================================================
-- 1) 컬럼 — 누가 만든 매장 안내인지, 원래 문구
-- ============================================================
alter table public.enterprise_announcement_assets
  add column if not exists owner_user_id   uuid references public.users(id) on delete cascade,
  add column if not exists source          text not null default 'upload',
  add column if not exists tts_text        text,
  add column if not exists tts_spoken_text text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'eaa_source_check') then
    alter table public.enterprise_announcement_assets
      add constraint eaa_source_check check (source in ('upload', 'store_tts'));
  end if;
end$$;

alter table public.enterprise_announcement_schedules
  add column if not exists owner_user_id uuid references public.users(id) on delete cascade;

create index if not exists idx_eaa_owner on public.enterprise_announcement_assets(owner_user_id)
  where owner_user_id is not null and deleted_at is null;
create index if not exists idx_eas_owner on public.enterprise_announcement_schedules(owner_user_id)
  where owner_user_id is not null and deleted_at is null;

-- 음성 생성 기록 — 하루 생성 횟수 제한용. Edge Function(service role)만 쓴다.
create table if not exists public.store_tts_generation_logs (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.users(id) on delete cascade,
  text_length int  not null,
  file_path   text,
  created_at  timestamptz not null default now()
);
create index if not exists idx_stgl_user_day on public.store_tts_generation_logs(user_id, created_at desc);
alter table public.store_tts_generation_logs enable row level security;
revoke all on public.store_tts_generation_logs from anon, authenticated;

-- ============================================================
-- 2) 규칙
-- ============================================================
create or replace function public._store_tts_is_business(p_uid uuid)
returns boolean
language sql stable security definer set search_path to 'public'
as $$
  select exists (
    select 1 from public.users u
     where u.id = p_uid
       and (coalesce(u.subscription_type, '') = 'business' or coalesce(u.membership_tier, '') = 'business')
  );
$$;
revoke all on function public._store_tts_is_business(uuid) from public, anon, authenticated;

-- 매장 손님에게 그대로 나가는 문구 — 욕설·성인·도박 류는 막는다. 공백을 지우고 비교.
create or replace function public._store_tts_blocked_word(p_text text)
returns text
language sql immutable
as $$
  select w from unnest(array[
    '시발','씨발','ㅅㅂ','병신','ㅂㅅ','개새끼','개새기','좆','존나','지랄','염병','썅',
    '섹스','야동','성인용품','조건만남','카지노','바카라','토토사이트','슬롯머신','마약','대마초','필로폰'
  ]) as w
  where position(w in regexp_replace(lower(coalesce(p_text, '')), '\s', '', 'g')) > 0
  limit 1;
$$;

-- 제한값 한곳에.
create or replace function public._store_tts_limits()
returns jsonb language sql immutable
as $$ select jsonb_build_object('max_chars', 200, 'max_active', 20, 'max_generations_per_day', 50); $$;

-- Edge Function 이 음성을 만들기 전에 부른다 (service role 전용).
create or replace function public._store_tts_precheck(p_user_id uuid, p_text text)
returns jsonb
language plpgsql stable security definer set search_path to 'public'
as $$
declare
  v_limits jsonb := public._store_tts_limits();
  v_text   text  := btrim(coalesce(p_text, ''));
  v_word   text;
  v_today  int;
begin
  if p_user_id is null then
    return jsonb_build_object('ok', false, 'reason', 'unauthorized', 'message', '로그인이 필요해요.');
  end if;
  if not public._store_tts_is_business(p_user_id) then
    return jsonb_build_object('ok', false, 'reason', 'not_business', 'message', '사업자 요금제에서 쓸 수 있어요.');
  end if;
  if v_text = '' then
    return jsonb_build_object('ok', false, 'reason', 'empty', 'message', '안내 문구를 입력해 주세요.');
  end if;
  if char_length(v_text) > (v_limits->>'max_chars')::int then
    return jsonb_build_object('ok', false, 'reason', 'too_long',
      'message', format('안내 문구는 %s자까지 쓸 수 있어요.', v_limits->>'max_chars'));
  end if;
  v_word := public._store_tts_blocked_word(v_text);
  if v_word is not null then
    return jsonb_build_object('ok', false, 'reason', 'blocked_word',
      'message', '매장 방송에 쓸 수 없는 표현이 들어 있어요. 문구를 바꿔 주세요.');
  end if;
  select count(*) into v_today from public.store_tts_generation_logs
   where user_id = p_user_id
     and created_at >= ((now() at time zone 'Asia/Seoul')::date)::timestamp at time zone 'Asia/Seoul';
  if v_today >= (v_limits->>'max_generations_per_day')::int then
    return jsonb_build_object('ok', false, 'reason', 'daily_limit',
      'message', format('음성은 하루 %s번까지 만들 수 있어요. 내일 다시 해 주세요.', v_limits->>'max_generations_per_day'));
  end if;
  return jsonb_build_object('ok', true, 'text', v_text, 'generations_today', v_today);
end;
$$;
revoke all on function public._store_tts_precheck(uuid, text) from public, anon, authenticated;
grant execute on function public._store_tts_precheck(uuid, text) to service_role;

-- 일정 값 검사 (등록·수정 공용). 문제가 있으면 예외.
create or replace function public._store_tts_check_schedule(
  p_recurrence_rule text, p_play_mode text, p_max_plays_per_day int,
  p_starts_at timestamptz, p_ends_at timestamptz)
returns void
language plpgsql immutable
as $$
begin
  if p_recurrence_rule is null or not public._announcement_rule_valid(p_recurrence_rule) then
    raise exception '재생 시간을 다시 골라 주세요.' using errcode = 'P0001';
  end if;
  if coalesce(p_play_mode, '') not in ('after_current_track', 'between_tracks') then
    raise exception '재생 방식이 올바르지 않아요.' using errcode = 'P0001';
  end if;
  if p_max_plays_per_day is null or p_max_plays_per_day < 1 or p_max_plays_per_day > 100 then
    raise exception '하루 최대 횟수는 1~100번 사이로 정해 주세요.' using errcode = 'P0001';
  end if;
  if p_starts_at is not null and p_ends_at is not null and p_ends_at < p_starts_at then
    raise exception '종료일이 시작일보다 빨라요.' using errcode = 'P0001';
  end if;
end;
$$;

-- ============================================================
-- 3) 사업자용 RPC
-- ============================================================
create or replace function public.store_tts_announcement_create(
  p_title             text,
  p_text              text,
  p_spoken_text       text,
  p_file_path         text,
  p_file_url          text,
  p_duration_seconds  numeric,
  p_recurrence_rule   text,
  p_play_mode         text default 'after_current_track',
  p_max_plays_per_day int  default 20,
  p_starts_at         timestamptz default null,
  p_ends_at           timestamptz default null
) returns jsonb
language plpgsql security definer set search_path to 'public'
as $$
declare
  v_uid      uuid := auth.uid();
  v_limits   jsonb := public._store_tts_limits();
  v_text     text := btrim(coalesce(p_text, ''));
  v_title    text := nullif(btrim(coalesce(p_title, '')), '');
  v_size     bigint;
  v_active   int;
  v_asset    uuid;
  v_schedule uuid;
begin
  if v_uid is null then raise exception 'unauthorized'; end if;
  if not public._store_tts_is_business(v_uid) then
    raise exception '사업자 요금제에서 쓸 수 있어요.' using errcode = 'P0001';
  end if;
  if v_text = '' or char_length(v_text) > (v_limits->>'max_chars')::int then
    raise exception '안내 문구는 1~%자로 써 주세요.', v_limits->>'max_chars' using errcode = 'P0001';
  end if;
  if public._store_tts_blocked_word(v_text || ' ' || coalesce(v_title, '')) is not null then
    raise exception '매장 방송에 쓸 수 없는 표현이 들어 있어요.' using errcode = 'P0001';
  end if;
  perform public._store_tts_check_schedule(p_recurrence_rule, p_play_mode, p_max_plays_per_day, p_starts_at, p_ends_at);

  -- 음성 파일은 Edge Function 이 본인 폴더에 올린 것만.
  if p_file_path is null or p_file_path !~ ('^store-tts/' || v_uid::text || '/[A-Za-z0-9_-]+\.mp3$') then
    raise exception 'invalid file_path' using errcode = 'P0001';
  end if;
  if p_file_url is null or right(p_file_url, char_length(p_file_path)) <> p_file_path then
    raise exception 'invalid file_url' using errcode = 'P0001';
  end if;
  select (o.metadata->>'size')::bigint into v_size
    from storage.objects o
   where o.bucket_id = 'enterprise-announcements' and o.name = p_file_path;
  if not found then
    raise exception '음성 파일을 찾지 못했어요. 음성을 다시 만들어 주세요.' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.enterprise_announcement_assets
              where file_path = p_file_path and deleted_at is null) then
    raise exception '이미 등록된 음성이에요.' using errcode = 'P0001';
  end if;

  select count(*) into v_active from public.enterprise_announcement_schedules
   where owner_user_id = v_uid and deleted_at is null;
  if v_active >= (v_limits->>'max_active')::int then
    raise exception '안내방송은 %개까지 등록할 수 있어요. 안 쓰는 안내를 지워 주세요.', v_limits->>'max_active'
      using errcode = 'P0001';
  end if;

  v_title := left(coalesce(v_title, v_text), 40);

  insert into public.enterprise_announcement_assets (
    enterprise_account_id, title, file_url, file_path, file_name, mime_type, file_size_bytes,
    duration_seconds, status, created_by, owner_user_id, source, tts_text, tts_spoken_text
  ) values (
    null, v_title, p_file_url, p_file_path, split_part(p_file_path, '/', 3), 'audio/mpeg', v_size,
    greatest(coalesce(p_duration_seconds, 0), 0), 'active', v_uid, v_uid, 'store_tts', v_text,
    nullif(btrim(coalesce(p_spoken_text, '')), '')
  ) returning id into v_asset;

  -- 범위는 반드시 본인 매장 하나 (scope 'enterprise' + enterprise null 은 전체 매장이 되므로 절대 쓰지 않는다).
  insert into public.enterprise_announcement_schedules (
    asset_id, enterprise_account_id, scope_type, scope_store_ids, name, status,
    starts_at, ends_at, timezone, recurrence_rule, play_mode, max_plays_per_day, created_by, owner_user_id
  ) values (
    v_asset, null, 'store', array[v_uid], v_title, 'active',
    p_starts_at, p_ends_at, 'Asia/Seoul', p_recurrence_rule, p_play_mode, p_max_plays_per_day, v_uid, v_uid
  ) returning id into v_schedule;

  return jsonb_build_object('success', true, 'asset_id', v_asset, 'schedule_id', v_schedule);
end;
$$;
revoke all on function public.store_tts_announcement_create(text,text,text,text,text,numeric,text,text,int,timestamptz,timestamptz) from public, anon;
grant execute on function public.store_tts_announcement_create(text,text,text,text,text,numeric,text,text,int,timestamptz,timestamptz) to authenticated;

create or replace function public.store_tts_announcement_list()
returns jsonb
language plpgsql stable security definer set search_path to 'public'
as $$
declare
  v_uid uuid := auth.uid();
  v_now timestamptz := now();
  v_today_start timestamptz;
begin
  if v_uid is null then raise exception 'unauthorized'; end if;
  v_today_start := ((v_now at time zone 'Asia/Seoul')::date)::timestamp at time zone 'Asia/Seoul';
  return jsonb_build_object(
    'is_business', public._store_tts_is_business(v_uid),
    'limits',      public._store_tts_limits(),
    'data', coalesce((
      select jsonb_agg(jsonb_build_object(
               'schedule_id',       s.id,
               'asset_id',          a.id,
               'title',             s.name,
               'text',              a.tts_text,
               'spoken_text',       a.tts_spoken_text,
               'file_path',         a.file_path,
               'file_url',          a.file_url,
               'duration_seconds',  a.duration_seconds,
               'status',            s.status,
               'recurrence_rule',   s.recurrence_rule,
               'starts_at',         s.starts_at,
               'ends_at',           s.ends_at,
               'play_mode',         s.play_mode,
               'max_plays_per_day', s.max_plays_per_day,
               'created_at',        s.created_at,
               'next_run_at',       case when s.status = 'active' then public._announcement_next_occurrence(
                                       s.recurrence_rule, s.starts_at, s.ends_at, v_now, s.timezone, 0) end,
               'plays_today',       (select count(*) from public.enterprise_announcement_play_logs pl
                                      where pl.schedule_id = s.id and pl.store_id = v_uid
                                        and pl.status = 'played' and pl.played_at >= v_today_start),
               'last_played_at',    (select max(pl.played_at) from public.enterprise_announcement_play_logs pl
                                      where pl.schedule_id = s.id and pl.store_id = v_uid and pl.status = 'played')
             ) order by s.created_at desc)
        from public.enterprise_announcement_schedules s
        join public.enterprise_announcement_assets a on a.id = s.asset_id
       where s.owner_user_id = v_uid and s.deleted_at is null and a.deleted_at is null
    ), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.store_tts_announcement_list() from public, anon;
grant execute on function public.store_tts_announcement_list() to authenticated;

create or replace function public.store_tts_announcement_update(
  p_schedule_id       uuid,
  p_title             text,
  p_recurrence_rule   text,
  p_play_mode         text,
  p_max_plays_per_day int,
  p_starts_at         timestamptz default null,
  p_ends_at           timestamptz default null
) returns jsonb
language plpgsql security definer set search_path to 'public'
as $$
declare
  v_uid   uuid := auth.uid();
  v_title text := left(nullif(btrim(coalesce(p_title, '')), ''), 40);
begin
  if v_uid is null then raise exception 'unauthorized'; end if;
  perform public._store_tts_check_schedule(p_recurrence_rule, p_play_mode, p_max_plays_per_day, p_starts_at, p_ends_at);
  if v_title is not null and public._store_tts_blocked_word(v_title) is not null then
    raise exception '매장 방송에 쓸 수 없는 표현이 들어 있어요.' using errcode = 'P0001';
  end if;
  update public.enterprise_announcement_schedules
     set name = coalesce(v_title, name), recurrence_rule = p_recurrence_rule, play_mode = p_play_mode,
         max_plays_per_day = p_max_plays_per_day, starts_at = p_starts_at, ends_at = p_ends_at
   where id = p_schedule_id and owner_user_id = v_uid and deleted_at is null;
  if not found then raise exception '안내방송을 찾지 못했어요.' using errcode = 'P0001'; end if;
  return jsonb_build_object('success', true);
end;
$$;
revoke all on function public.store_tts_announcement_update(uuid,text,text,text,int,timestamptz,timestamptz) from public, anon;
grant execute on function public.store_tts_announcement_update(uuid,text,text,text,int,timestamptz,timestamptz) to authenticated;

create or replace function public.store_tts_announcement_set_status(p_schedule_id uuid, p_status text)
returns jsonb
language plpgsql security definer set search_path to 'public'
as $$
declare v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'unauthorized'; end if;
  if p_status not in ('active', 'paused') then raise exception 'invalid status' using errcode = 'P0001'; end if;
  if p_status = 'active' and not public._store_tts_is_business(v_uid) then
    raise exception '사업자 요금제에서 쓸 수 있어요.' using errcode = 'P0001';
  end if;
  update public.enterprise_announcement_schedules set status = p_status
   where id = p_schedule_id and owner_user_id = v_uid and deleted_at is null;
  if not found then raise exception '안내방송을 찾지 못했어요.' using errcode = 'P0001'; end if;
  return jsonb_build_object('success', true, 'status', p_status);
end;
$$;
revoke all on function public.store_tts_announcement_set_status(uuid, text) from public, anon;
grant execute on function public.store_tts_announcement_set_status(uuid, text) to authenticated;

create or replace function public.store_tts_announcement_delete(p_schedule_id uuid)
returns jsonb
language plpgsql security definer set search_path to 'public'
as $$
declare
  v_uid   uuid := auth.uid();
  v_asset uuid;
begin
  if v_uid is null then raise exception 'unauthorized'; end if;
  update public.enterprise_announcement_schedules set deleted_at = now(), status = 'disabled'
   where id = p_schedule_id and owner_user_id = v_uid and deleted_at is null
  returning asset_id into v_asset;
  if v_asset is null then raise exception '안내방송을 찾지 못했어요.' using errcode = 'P0001'; end if;
  update public.enterprise_announcement_assets set deleted_at = now(), status = 'archived'
   where id = v_asset and owner_user_id = v_uid and deleted_at is null;
  return jsonb_build_object('success', true);
end;
$$;
revoke all on function public.store_tts_announcement_delete(uuid) from public, anon;
grant execute on function public.store_tts_announcement_delete(uuid) to authenticated;
