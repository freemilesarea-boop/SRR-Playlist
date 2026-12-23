-- 0584_track_review_assist.sql
--
-- 검수 보조: 검수 대기곡의 '반려 위험도'와 '먼저 들어 볼 구간'.
--
-- 왜
--   0548 구간 분석(고역 비율 한 가지, AUC 0.68)보다 정확한 모델이 필요했다. 2026-12 파일럿에서
--   운영 검수 기록 5,000곡(최근 업로드 3,124곡 기준)으로 학습한 모델이 AUC 0.79 를 냈다.
--     · '반려 유력'  — 업로드의 약 31%, 그중 실제 통과 약 7%
--     · '통과 가능'  — 업로드의 약 13%, 그중 실제 통과 약 68%
--   자동 통과·거절에 쓰기엔 부족해서(좋은 곡의 약 1/3 을 잘못 거름) 검수 화면 참고 표시와
--   위험도순 정렬에만 쓴다. 판정은 항상 직원이 한다.
--
-- 구조
--   GitHub Actions(.github/workflows/review-assist.yml)가 몇 시간마다 scripts/review_assist/score.py 를
--   돌려 대기곡을 채점하고 여기에 저장한다. 엣지 함수는 CPU 한도 때문에 CLAP 모델을 못 돌린다.
--   Actions 는 service_role 키 대신 전용 토큰(Vault 'review_assist_token')만 갖는다 —
--   이 토큰으로는 아래 두 함수(대기곡 목록·채점 저장)만 부를 수 있다.
--
-- 바뀌는 것
--   · track_review_assist — 곡별 통과 가능성·등급·의심 구간·증상
--   · review_assist_next_batch(token, limit, version) — 아직 채점 안 된 대기곡 + 아티스트 과거 통과 이력
--   · review_assist_save(token, rows) — 채점 결과 저장
--   · admin_get_review_assist(track_ids) — 검수 화면 표시용
--   · list_pending_review_tracks(+ p_sort) — p_sort = 'risk' 면 반려 위험 높은 곡부터

create table if not exists public.track_review_assist (
  track_id uuid primary key references public.tracks(id) on delete cascade,
  version text not null,
  status text not null check (status in ('ok', 'error')),
  pass_prob real,
  level text check (level in ('high', 'mid', 'low')),
  suspects jsonb,
  symptoms text[],
  seg_scores jsonb,
  error text,
  scored_at timestamptz not null default now()
);
alter table public.track_review_assist enable row level security;
revoke all on public.track_review_assist from anon, authenticated;

-- 전용 토큰 (값은 Supabase 대시보드 → Vault 에서 확인해 GitHub Secret REVIEW_ASSIST_TOKEN 에 넣는다)
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'review_assist_token') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(24), 'hex'), 'review_assist_token',
                                '검수 보조 GitHub Actions 전용 토큰 (0584)');
  end if;
end $$;

create or replace function public._review_assist_token_ok(p_token text)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $$
  select coalesce(length(p_token) >= 32, false)
     and exists (select 1 from vault.decrypted_secrets where name = 'review_assist_token' and decrypted_secret = p_token);
$$;
revoke all on function public._review_assist_token_ok(text) from public, anon, authenticated;

create or replace function public.review_assist_next_batch(p_token text, p_limit int default 8, p_version text default 'ra-v1')
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public'
as $$
begin
  if not public._review_assist_token_ok(p_token) then raise exception 'forbidden'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', c.id, 'audio_url', c.audio_url,
                                        'prior_ok', c.prior_ok, 'prior_n', c.prior_n))
      from (
        select t.id, t.audio_url,
               (select count(*) filter (where h.release_status = 'released') from public.tracks h
                 where h.owner_user_id = t.owner_user_id and h.id <> t.id
                   and h.release_status in ('released', 'removed')) as prior_ok,
               (select count(*) from public.tracks h
                 where h.owner_user_id = t.owner_user_id and h.id <> t.id
                   and h.release_status in ('released', 'removed')) as prior_n
          from public.tracks t
         where t.source_type = 'artist_upload'
           and t.audio_url is not null
           and (t.visibility_status = 'pending_review' or t.release_status in ('submitted', 'review_pending', 'changes_requested'))
           and t.release_status not in ('removed', 'rejected', 'released', 'approved', 'scheduled')
           and not exists (select 1 from public.track_review_assist a
                            where a.track_id = t.id and a.version = p_version)
         order by t.created_at desc
         limit greatest(1, least(coalesce(p_limit, 8), 50))
      ) c), '[]'::jsonb);
end;
$$;
revoke all on function public.review_assist_next_batch(text, int, text) from public;
grant execute on function public.review_assist_next_batch(text, int, text) to anon, service_role;

create or replace function public.review_assist_save(p_token text, p_rows jsonb)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare v_n int;
begin
  if not public._review_assist_token_ok(p_token) then raise exception 'forbidden'; end if;
  insert into public.track_review_assist (track_id, version, status, pass_prob, level, suspects, symptoms, seg_scores, error, scored_at)
  select (r->>'track_id')::uuid, coalesce(r->>'version', 'ra-v1'),
         case when r->>'error' is null then 'ok' else 'error' end,
         (r->>'pass_prob')::real,
         case when r->>'level' in ('high', 'mid', 'low') then r->>'level' end,
         r->'suspects',
         case when jsonb_typeof(r->'symptoms') = 'array'
              then array(select jsonb_array_elements_text(r->'symptoms')) end,
         r->'seg_scores', left(r->>'error', 300), now()
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r
   where exists (select 1 from public.tracks t where t.id = (r->>'track_id')::uuid)
  on conflict (track_id) do update set
    version = excluded.version, status = excluded.status, pass_prob = excluded.pass_prob, level = excluded.level,
    suspects = excluded.suspects, symptoms = excluded.symptoms, seg_scores = excluded.seg_scores,
    error = excluded.error, scored_at = now();
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;
revoke all on function public.review_assist_save(text, jsonb) from public;
grant execute on function public.review_assist_save(text, jsonb) to anon, service_role;

create or replace function public.admin_get_review_assist(p_track_ids uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public'
as $$
begin
  if not exists (select 1 from public.users u where u.id = auth.uid() and u.role = 'admin') then
    raise exception 'admin only';
  end if;
  return coalesce((select jsonb_agg(jsonb_build_object('track_id', a.track_id, 'status', a.status,
                    'pass_prob', a.pass_prob, 'level', a.level, 'suspects', a.suspects, 'symptoms', a.symptoms,
                    'seg_scores', a.seg_scores, 'scored_at', a.scored_at, 'version', a.version))
                     from public.track_review_assist a where a.track_id = any(p_track_ids)), '[]'::jsonb);
end;
$$;
revoke all on function public.admin_get_review_assist(uuid[]) from public, anon;
grant execute on function public.admin_get_review_assist(uuid[]) to authenticated;

-- list_pending_review_tracks: p_sort 추가 ('risk' = 통과 가능성 낮은 곡부터, 채점 전 곡은 뒤로).
-- 3인자 버전을 남기면 PostgREST 호출이 모호해지므로 지우고 기본값 있는 4인자로 다시 만든다.
drop function if exists public.list_pending_review_tracks(integer, integer, uuid);
create or replace function public.list_pending_review_tracks(p_limit integer default 50, p_offset integer default 0,
                                                             p_artist_id uuid default null, p_sort text default null)
returns table(track_id uuid, track_code text, title text, artist text, artist_name text, album_name text, release_title text,
  isrc text, rights_holder_name text, rights_confirmed_at timestamp with time zone, main_genre text, sub_genre text, mood text,
  suitable_store text, lyrics text, audio_url text, cover_url text, payout_verification_status text, payout_bank_name text,
  admin_note text, created_at timestamp with time zone, release_status text, release_date date,
  submitted_at timestamp with time zone, review_started_at timestamp with time zone, changes_requested_reason text,
  storage_path text, audio_content_type text, duration integer, audio_content_length bigint, audio_health_status text,
  ai_status text, ai_energy_level text, ai_store_fit jsonb, ai_moods text[], mismatch_score numeric, mismatch_reasons text[],
  ai_explanation text, q_integrated_lufs numeric, q_true_peak numeric, q_loudness_range numeric, q_clipping boolean,
  q_passed boolean, owner_trust_score numeric, owner_trust_tier text)
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if not exists (select 1 from public.users u where u.id = auth.uid() and u.role='admin') then raise exception 'admin only'; end if;
  return query
  select t.id, t.track_code, t.title, t.artist, ap.artist_name, t.album_name, t.release_title, t.isrc,
    t.rights_holder_name, t.rights_confirmed_at, t.main_genre, t.sub_genre, t.mood, t.suitable_store, t.lyrics,
    t.audio_url, t.cover_url, pa.verification_status, pa.bank_name, t.admin_note, t.created_at,
    t.release_status, t.release_date, t.submitted_at, t.review_started_at, t.changes_requested_reason,
    t.storage_path, t.audio_content_type, t.duration, t.audio_content_length, t.audio_health_status,
    m.status, m.ai_energy_level, m.ai_store_fit, m.ai_moods, m.mismatch_score, m.mismatch_reasons, m.explanation,
    q.integrated_lufs, q.true_peak, q.loudness_range, q.clipping_detected, q.passed_quality_check,
    ap.metadata_trust_score, public._metadata_trust_tier(ap.metadata_trust_score)
  from public.tracks t
  left join public.artist_profiles ap on ap.user_id = t.owner_user_id
  left join public.artist_payout_accounts pa on pa.id = t.payout_account_id
  left join public.track_ai_metadata m on m.track_id = t.id
  left join lateral (select * from public.track_audio_quality qq where qq.track_id=t.id order by qq.analyzed_at desc limit 1) q on true
  left join public.track_review_assist ra on ra.track_id = t.id and ra.status = 'ok'
  where t.source_type = 'artist_upload'
    and (t.visibility_status = 'pending_review' or t.release_status in ('submitted','review_pending','changes_requested'))
    and t.release_status not in ('removed','rejected','released','approved','scheduled')
    and (p_artist_id is null or t.owner_user_id = p_artist_id)
  order by case when p_sort = 'risk' then coalesce(ra.pass_prob, 2) end asc nulls last,
           ap.metadata_trust_score asc nulls last, t.created_at desc
  limit greatest(1, p_limit) offset greatest(0, p_offset);
end; $function$;
grant execute on function public.list_pending_review_tracks(integer, integer, uuid, text) to anon, authenticated, service_role;
