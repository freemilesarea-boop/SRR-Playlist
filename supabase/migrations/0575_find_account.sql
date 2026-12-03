-- 0575 — 아이디(가입 이메일) 찾기.
--
-- 로그인 아이디는 이메일이다. 이름 + 휴대폰 번호가 맞는 계정의 이메일을 **일부 가려서** 알려 준다
-- (ab*****@gmail.com). 어떤 방식으로 가입했는지(Google·카카오·Apple·이메일)도 함께 알려 줘서,
-- 소셜 가입자는 비밀번호 대신 그 버튼으로 로그인하면 된다는 것을 안다.
--
-- 남용 방지: 같은 휴대폰 번호로는 1시간에 5번, 전체는 1분에 30번까지만 조회한다.
-- 일치하지 않으면 빈 결과(어떤 정보가 틀렸는지 알려 주지 않는다). 탈퇴 회원은 제외.

create table if not exists public.account_lookup_attempts (
  id bigserial primary key,
  phone_key text not null,
  matched integer not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists idx_account_lookup_attempts_key on public.account_lookup_attempts (phone_key, created_at desc);
create index if not exists idx_account_lookup_attempts_time on public.account_lookup_attempts (created_at desc);
alter table public.account_lookup_attempts enable row level security;
revoke all on public.account_lookup_attempts from anon, authenticated;

create or replace function public._mask_email(p_email text)
returns text
language sql
immutable
as $function$
  select case
    when p_email is null or position('@' in p_email) = 0 then null
    else left(split_part(p_email, '@', 1), least(2, greatest(1, length(split_part(p_email, '@', 1)) - 1)))
         || repeat('*', greatest(3, length(split_part(p_email, '@', 1)) - 2))
         || '@' || split_part(p_email, '@', 2)
  end
$function$;

create or replace function public.find_account_by_name_phone(p_full_name text, p_phone text)
returns table (masked_email text, provider text, joined_on date)
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_name text := btrim(coalesce(p_full_name, ''));
  v_digits text := regexp_replace(coalesce(p_phone, ''), '\D', '', 'g');
  v_n integer;
begin
  if char_length(v_name) < 2 or char_length(v_digits) < 9 or char_length(v_digits) > 13 then
    raise exception 'invalid_input';
  end if;

  if (select count(*) from public.account_lookup_attempts
       where phone_key = v_digits and created_at > now() - interval '1 hour') >= 5
     or (select count(*) from public.account_lookup_attempts
       where created_at > now() - interval '1 minute') >= 30 then
    raise exception 'too_many_attempts';
  end if;

  return query
    select public._mask_email(au.email::text),
           coalesce(nullif(au.raw_app_meta_data->>'provider', ''), 'email'),
           (au.created_at at time zone 'Asia/Seoul')::date
      from public.users u
      join auth.users au on au.id = u.id
     where u.withdrawn_at is null
       and btrim(coalesce(u.full_name, '')) = v_name
       and regexp_replace(coalesce(u.phone, ''), '\D', '', 'g') = v_digits
       and au.email is not null
     order by au.created_at
     limit 5;

  get diagnostics v_n = row_count;
  insert into public.account_lookup_attempts (phone_key, matched) values (v_digits, v_n);
end;
$function$;
revoke all on function public.find_account_by_name_phone(text, text) from public;
grant execute on function public.find_account_by_name_phone(text, text) to anon, authenticated;
