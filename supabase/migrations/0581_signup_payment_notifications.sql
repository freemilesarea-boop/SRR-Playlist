-- 0581_signup_payment_notifications.sql
-- 신규 가입 완료 · 결제(첫 유료 / 정기 갱신) · 환불 알림.
--
-- admin_notifications 에 한 줄 넣으면 기존 경로로 함께 나간다:
--   · 슬랙  — cron_dispatch_pending_notifications (admin_settings.notification_slack_webhook_url)
--   · oogam — cron_forward_notifications_to_oogam (vault oogam_report_token)
-- 알림 본문: 이름(닉네임)·회원 유형·가입 방법·유입 채널·플랜·금액. 이메일·전화번호는 넣지 않는다.
-- 중복 방지: 가입은 signup_completed_at 이 처음 채워질 때 1회(0580), 결제는 status 가 paid/refunded 로
--           '바뀔 때' 1회(같은 웹훅 재전송은 상태 변화가 없어 알림 없음).

create or replace function public._acq_channel_label(p text)
returns text language sql immutable as $$
  select case p
    when 'instagram_ad' then '인스타그램 광고'
    when 'instagram_organic' then '인스타그램 일반'
    when 'naver_cafe_banner' then '네이버 카페 배너'
    when 'naver_search' then '네이버 검색'
    when 'google_search' then '구글 검색'
    when 'article' then '기사'
    when 'other' then '기타 사이트·태그'
    when 'direct_unknown' then '직접·미확인'
    else '미확인'
  end
$$;

-- 이름 + 닉네임. 닉네임이 이메일 앞부분(가입 기본값)이면 이메일 일부가 노출되므로 뺀다.
create or replace function public._member_label(p_user_id uuid)
returns text language sql stable security definer set search_path = public, auth as $$
  select coalesce(
    nullif(btrim(u.full_name), '') ||
      case when x.nick is not null and x.nick <> btrim(u.full_name) then ' (' || x.nick || ')' else '' end,
    x.nick,
    '이름 없음')
  from public.users u
  left join auth.users a on a.id = u.id
  cross join lateral (
    select case when nullif(btrim(u.nickname), '') is null then null
                when lower(btrim(u.nickname)) = lower(split_part(coalesce(a.email, ''), '@', 1)) then null
                when position('@' in u.nickname) > 0 then null
                else btrim(u.nickname) end as nick
  ) x
  where u.id = p_user_id
$$;
revoke all on function public._member_label(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 신규 가입 완료
-- ---------------------------------------------------------------------------
create or replace function public._trg_users_signup_notify()
returns trigger language plpgsql security definer set search_path = public, auth as $$
declare
  v_provider text;
  v_type text;
  v_src text;
begin
  if new.signup_completed_at is null
     or (tg_op = 'UPDATE' and old.signup_completed_at is not null) then
    return new;
  end if;
  -- 오래된 계정의 뒤늦은 완료·과거 데이터 보정은 '신규 가입' 알림 대상이 아님
  if new.created_at < now() - interval '30 days' then
    return new;
  end if;
  begin
    select coalesce(a.raw_app_meta_data->>'provider', 'email') into v_provider from auth.users a where a.id = new.id;
    v_type := case new.account_type
      when 'individual' then '일반 회원' when 'business' then '사업자 회원'
      when 'artist' then '아티스트' else coalesce(new.account_type, '회원') end;
    v_src := public._acq_channel_label(new.acq_channel)
      || case when new.acq_utm_source is not null or new.acq_utm_campaign is not null
              then ' (' || concat_ws(' / ', new.acq_utm_source, new.acq_utm_medium, new.acq_utm_campaign) || ')'
              when new.acq_ref_host is not null then ' (' || new.acq_ref_host || ')'
              else '' end;
    insert into public.admin_notifications (kind, severity, title, body, context)
    values (
      'member_signup', 'info',
      '🎉 신규 가입 · ' || v_type,
      coalesce(public._member_label(new.id), '이름 없음') || ' · ' ||
        case coalesce(v_provider, 'email')
          when 'email' then '이메일 가입' when 'google' then '구글 가입'
          when 'kakao' then '카카오 가입' when 'apple' then 'Apple 가입' else v_provider || ' 가입' end
        || E'\n유입: ' || v_src
        || case when new.signup_source is not null
                then E'\n본인 응답: ' || case new.signup_source
                       when 'news' then '뉴스·기사' when 'search' then '네이버·구글 검색' when 'sns' then '인스타그램·SNS'
                       when 'youtube' then '유튜브' when 'blog_community' then '블로그·카페·커뮤니티' when 'ad' then '광고'
                       when 'referral' then '지인 추천' when 'sales_agent' then '영업 담당자 안내' when 'hq_notice' then '본사 안내'
                       when 'other' then '기타' else new.signup_source end
                     || coalesce(' · ' || new.signup_source_detail, '') else '' end,
      jsonb_build_object('user_id', new.id, 'tab', 'members', 'channel', new.acq_channel, 'method', v_provider));
  exception when others then
    raise log 'signup notify failed: %', SQLERRM; -- 가입은 절대 막지 않는다
  end;
  return new;
end;
$$;

drop trigger if exists trg_users_signup_notify on public.users;
-- 컬럼 지정(update of signup_completed_at)을 하면 BEFORE 트리거(0580 가드)가 채운 값에는
-- 발동하지 않는다(온보딩 완료·pendingSignup 경로). 그래서 모든 update 에서 old/new 로 판단.
create trigger trg_users_signup_notify
  after insert or update on public.users
  for each row execute function public._trg_users_signup_notify();

-- ---------------------------------------------------------------------------
-- 결제 · 환불
-- ---------------------------------------------------------------------------
create or replace function public._trg_payment_orders_notify()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_amount int := coalesce(new.final_amount, new.amount, 0);
  v_plan text;
  v_first boolean;
  v_n int;
  v_channel text;
  v_title text;
  v_body text;
  v_kind text;
begin
  if v_amount <= 0 or new.user_id is null then
    return new;
  end if;
  if new.status = 'paid' and (tg_op = 'INSERT' or old.status is distinct from 'paid') then
    v_kind := 'payment_paid';
  elsif new.status = 'refunded' and tg_op = 'UPDATE' and old.status is distinct from 'refunded' then
    v_kind := 'payment_refunded';
  else
    return new;
  end if;

  begin
    v_plan := case new.plan_type
      when 'individual' then '일반 요금제' when 'business' then '사업자 요금제'
      when 'artist_general' then '아티스트(일반)' when 'artist_student' then '아티스트(학생)'
      else coalesce(new.plan_type, '요금제') end;
    select count(*) into v_n from public.payment_orders o
     where o.user_id = new.user_id and o.status in ('paid', 'refunded')
       and coalesce(o.final_amount, o.amount, 0) > 0;
    v_first := not exists (
      select 1 from public.payment_orders o
       where o.user_id = new.user_id and o.id <> new.id
         and o.status in ('paid', 'refunded') and coalesce(o.final_amount, o.amount, 0) > 0
         and coalesce(o.paid_at, o.created_at) < coalesce(new.paid_at, now()));
    select acq_channel into v_channel from public.users where id = new.user_id;

    if v_kind = 'payment_paid' then
      v_title := case when v_first then '💳 첫 유료 결제 · ' else '🔁 정기결제 갱신 · ' end
                 || '₩' || to_char(v_amount, 'FM999,999,999');
      v_body := coalesce(public._member_label(new.user_id), '이름 없음') || ' · ' || v_plan
                || case when v_first then E'\n가입 유입: ' || public._acq_channel_label(v_channel)
                        else E'\n누적 결제 ' || v_n || '회' end;
    else
      v_title := '↩️ 환불 · ₩' || to_char(v_amount, 'FM999,999,999');
      v_body := coalesce(public._member_label(new.user_id), '이름 없음') || ' · ' || v_plan;
    end if;

    insert into public.admin_notifications (kind, severity, title, body, context)
    values (v_kind, case when v_kind = 'payment_refunded' then 'warning' else 'info' end, v_title, v_body,
      jsonb_build_object('user_id', new.user_id, 'payment_order_id', new.id, 'tab', 'revenue',
                         'amount', v_amount, 'plan_type', new.plan_type, 'first_payment', v_first));
  exception when others then
    raise log 'payment notify failed: %', SQLERRM; -- 결제 처리는 절대 막지 않는다
  end;
  return new;
end;
$$;

drop trigger if exists trg_payment_orders_notify on public.payment_orders;
create trigger trg_payment_orders_notify
  after insert or update of status on public.payment_orders
  for each row execute function public._trg_payment_orders_notify();
