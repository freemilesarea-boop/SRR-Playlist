-- 0579 — 확인 완료된 계좌에 지급 정보(실명·주민번호·원천징수 동의)만 추가하면 '확인 완료' 유지.
--
-- 2026-12-07: 구 폼(submit_artist_payout_account)으로 계좌만 등록한 아티스트 24명은
--   verified 지만 실명·주민번호·원천징수 동의가 없어 지급이 보류된다. 이들이 정산 탭에서
--   정보를 채우면 v2 가 상태를 'pending' 으로 되돌려, 관리자 재확인 전까지 업로드가 막혔다.
--
-- 바뀐 점
--   (1) 구 폼 계좌는 account_number 에 평문 숫자가 있고 암호문이 없다. 지금까지는 이것을
--       새 마스킹 값과 비교해 항상 '계좌번호 변경'으로 잡혔다 → 숫자끼리 비교한다.
--   (2) 아래를 모두 만족하면 상태를 verified 로 유지한다(정보 추가):
--       - 이전 상태 verified, 이전 실명·주민번호 둘 다 없음
--       - 은행·계좌번호·예금주가 그대로
--       - 입력한 실명 = 예금주 (공백 무시) — 본인 명의 확인을 대신한다
--     그 밖(계좌 변경, 실명≠예금주 등)은 지금처럼 pending.
--   변경 이력(artist_payout_account_changes)은 그대로 남는다(status = approved).

create or replace function public.submit_artist_payout_account_v2(
  p_legal_name text, p_resident_registration_number text, p_bank_name text,
  p_account_number text, p_account_holder text, p_tax_consent_text text,
  p_tax_withholding_type text default 'business_income_3_3'::text,
  p_consent_ip inet default null::inet, p_consent_user_agent text default null::text)
returns table(account_id uuid, verification_status text)
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $function$
declare
  v_uid uuid := auth.uid();
  v_rrn_digits text;
  v_acct_digits text;
  v_account_id uuid;
  v_status text;
  v_key text;
  v_prev public.artist_payout_accounts%rowtype;
  v_prev_acct_digits text;
  v_changed text[] := '{}';
  v_change_type text;
  v_next_status text;
  v_pending_cnt int := 0;
  v_pending_amt bigint := 0;
  v_new_masked text;
  v_pii_fill boolean := false;
begin
  if v_uid is null then raise exception 'unauthorized'; end if;
  if p_legal_name is null or length(btrim(p_legal_name)) = 0 then raise exception 'legal_name_required'; end if;
  if p_bank_name is null or length(btrim(p_bank_name)) = 0 then raise exception 'bank_name_required'; end if;
  if p_account_number is null or length(btrim(p_account_number)) = 0 then raise exception 'account_number_required'; end if;
  if p_account_holder is null or length(btrim(p_account_holder)) = 0 then raise exception 'account_holder_required'; end if;
  if p_tax_consent_text is null or length(btrim(p_tax_consent_text)) = 0 then raise exception 'tax_consent_required'; end if;
  if p_tax_withholding_type not in ('business_income_3_3','other_income_8_8','none') then
    raise exception 'invalid_tax_withholding_type: %', p_tax_withholding_type; end if;

  v_rrn_digits := regexp_replace(coalesce(p_resident_registration_number, ''), '\D', '', 'g');
  if length(v_rrn_digits) <> 13 then
    raise exception 'rrn_format_invalid' using hint = '주민등록번호 13자리를 정확히 입력해주세요.';
  end if;
  v_acct_digits := regexp_replace(p_account_number, '\D', '', 'g');
  v_key := public._payout_pii_key();
  v_new_masked := public._mask_account_number(v_acct_digits);

  select * into v_prev from public.artist_payout_accounts a where a.user_id = v_uid;

  if not found then
    v_change_type := 'create';
    v_next_status := 'pending';
    v_changed := array['legal_name','bank_name','account_number','account_holder','tax_withholding_type'];
  else
    v_change_type := 'update';

    begin
      v_prev_acct_digits := case
        when v_prev.account_number_encrypted is null then null
        else pgp_sym_decrypt(v_prev.account_number_encrypted, v_key)
      end;
    exception when others then
      v_prev_acct_digits := null;
    end;

    if v_prev_acct_digits is null then
      -- 0579: 구 폼 계좌는 평문 숫자 → 숫자끼리 비교. 마스킹 값이면 마스킹끼리 비교.
      if coalesce(v_prev.account_number, '') like '%*%' then
        if coalesce(v_prev.account_number, '') is distinct from coalesce(v_new_masked, '') then
          v_changed := array_append(v_changed, 'account_number');
        end if;
      elsif regexp_replace(coalesce(v_prev.account_number, ''), '\D', '', 'g') is distinct from v_acct_digits then
        v_changed := array_append(v_changed, 'account_number');
      end if;
    elsif v_prev_acct_digits is distinct from v_acct_digits then
      v_changed := array_append(v_changed, 'account_number');
    end if;

    if coalesce(v_prev.bank_name, '')       is distinct from btrim(p_bank_name)       then v_changed := array_append(v_changed, 'bank_name'); end if;
    if coalesce(v_prev.account_holder, '')  is distinct from btrim(p_account_holder)  then v_changed := array_append(v_changed, 'account_holder'); end if;
    if coalesce(v_prev.legal_name, '')      is distinct from btrim(p_legal_name)      then v_changed := array_append(v_changed, 'legal_name'); end if;
    if coalesce(v_prev.tax_withholding_type, '') is distinct from p_tax_withholding_type then v_changed := array_append(v_changed, 'tax_withholding_type'); end if;

    begin
      if v_prev.rrn_encrypted is null
         or pgp_sym_decrypt(v_prev.rrn_encrypted, v_key) is distinct from v_rrn_digits then
        v_changed := array_append(v_changed, 'resident_registration_number');
      end if;
    exception when others then
      v_changed := array_append(v_changed, 'resident_registration_number');
    end;

    -- 0579: 확인된 계좌에 지급 정보만 처음 채우는 경우
    v_pii_fill := v_prev.verification_status = 'verified'
      and v_prev.legal_name is null
      and v_prev.rrn_encrypted is null
      and not (v_changed && array['account_number','bank_name','account_holder'])
      and regexp_replace(btrim(p_legal_name), '\s', '', 'g')
          = regexp_replace(btrim(p_account_holder), '\s', '', 'g');

    v_next_status := case
      when v_pii_fill then 'verified'
      when array_length(v_changed, 1) > 0 then 'pending'
      when v_prev.verification_status = 'rejected' then 'pending'
      else v_prev.verification_status
    end;

    if array_length(v_changed, 1) > 0 then
      select count(*)::int, coalesce(sum(s.total_settlement_amount), 0)::bigint
        into v_pending_cnt, v_pending_amt
      from public.artist_settlements s
      where s.artist_user_id = v_uid and s.status in ('pending', 'held');
    end if;
  end if;

  insert into public.artist_payout_accounts as a (
    user_id, bank_name, account_number, account_holder,
    legal_name, rrn_encrypted, account_number_encrypted,
    tax_withholding_type, tax_consent_at, tax_consent_text,
    tax_consent_ip, tax_consent_user_agent, verification_status
  ) values (
    v_uid, btrim(p_bank_name),
    v_new_masked,
    btrim(p_account_holder), btrim(p_legal_name),
    pgp_sym_encrypt(v_rrn_digits, v_key)::bytea,
    pgp_sym_encrypt(v_acct_digits, v_key)::bytea,
    p_tax_withholding_type, now(), btrim(p_tax_consent_text),
    p_consent_ip, p_consent_user_agent, 'pending'
  )
  on conflict (user_id) do update set
    bank_name = excluded.bank_name,
    account_number = excluded.account_number,
    account_holder = excluded.account_holder,
    legal_name = excluded.legal_name,
    rrn_encrypted = excluded.rrn_encrypted,
    account_number_encrypted = excluded.account_number_encrypted,
    tax_withholding_type = excluded.tax_withholding_type,
    tax_consent_at = excluded.tax_consent_at,
    tax_consent_text = excluded.tax_consent_text,
    tax_consent_ip = excluded.tax_consent_ip,
    tax_consent_user_agent = excluded.tax_consent_user_agent,
    verification_status = v_next_status,
    verified_by  = case when v_next_status = 'verified' then a.verified_by  else null end,
    verified_at  = case when v_next_status = 'verified' then a.verified_at  else null end,
    rejected_reason = case when v_next_status = 'rejected' then a.rejected_reason else null end,
    updated_at = now()
  returning a.id, a.verification_status into v_account_id, v_status;

  if v_change_type = 'create' or array_length(v_changed, 1) > 0 then
    insert into public.artist_payout_account_changes (
      user_id, account_id, change_type,
      prev_legal_name, prev_bank_name, prev_masked_account_number,
      prev_account_holder, prev_tax_withholding_type, prev_verification_status,
      new_legal_name, new_bank_name, new_masked_account_number,
      new_account_holder, new_tax_withholding_type,
      changed_fields, pending_settlement_count, pending_settlement_amount,
      status, requested_ip, requested_user_agent
    ) values (
      v_uid, v_account_id, v_change_type,
      v_prev.legal_name, v_prev.bank_name, public._mask_account_number(v_prev.account_number),
      v_prev.account_holder, v_prev.tax_withholding_type, v_prev.verification_status,
      btrim(p_legal_name), btrim(p_bank_name), v_new_masked,
      btrim(p_account_holder), p_tax_withholding_type,
      v_changed, v_pending_cnt, v_pending_amt,
      case when v_status = 'verified' then 'approved' else 'pending' end,
      p_consent_ip, p_consent_user_agent
    );
  end if;

  return query select v_account_id, v_status;
end; $function$;
