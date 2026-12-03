-- 0576 — 투게더스(데모 본사 브랜드) 를 트로트 전용으로.
--
-- 운영 결정(2026-12-03): 브랜드 진입 코드 '투게더스' 로 들어오는 매장에는 트로트만 나온다.
-- 트로트 음원은 지금 0곡이고 앞으로 수백 곡이 계속 올라온다. 그래서
--   (1) 음악 정책: 허용·선호 장르 = Trot 하나. 다른 장르 차단 목록·분위기 제한은 비운다
--       (트로트는 신나는 곡이 많아 '신나는' 분위기 차단에 걸리면 안 된다).
--   (2) 오늘 이미 만들어진 재즈·로파이 목록을 지운다 → 플레이어가 정책대로 그때그때 목록을 만든다.
--   (3) 하루 한 번(0시)만 목록을 만들면 낮에 올라온 곡이 다음 날에야 나온다 → 이 브랜드만
--       매시 정각에 오늘 목록을 다시 만든다(곡이 없으면 아무것도 바꾸지 않는다). 목록이 바뀌면
--       플레이어가 버전 변화를 보고 새 목록을 받는다.
-- 트로트 곡이 올라오기 전까지 이 브랜드는 무음이다(운영자 확인함).
--
-- brand id 는 운영 DB 의 '데모' 브랜드(진입 코드 투게더스, Deudda 데모 본사)다.

update public.brand_music_policies
   set allowed_genres = array['Trot'],
       preferred_genres = array['Trot'],
       blocked_genres = '{}',
       blocked_moods = '{}',
       preferred_moods = '{}',
       energy_min = null, energy_max = null,
       bpm_min = null, bpm_max = null,
       vocal_policy = 'any',
       policy_mode = 'custom',
       auto_generate_enabled = true,
       updated_at = now()
 where brand_id = '119f1688-8355-48a1-8ca2-34aeb9539a0c';

delete from public.brand_daily_playlists
 where brand_id = '119f1688-8355-48a1-8ca2-34aeb9539a0c'
   and service_date = (now() at time zone 'Asia/Seoul')::date;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'srr-brand-togethers-hourly';
    perform cron.schedule('srr-brand-togethers-hourly', '5 * * * *',
      'select public.generate_brand_daily_playlist(''119f1688-8355-48a1-8ca2-34aeb9539a0c''::uuid, true);');
  end if;
end;
$$;
