-- 0587: 관리자 관리(추가·비활성·역할 변경)는 총관리자(owner)만
--
-- 2026-12-31 운영 요청: 총관리자 ceo@oogam.co.kr, 관리직 minseo@oogam.co.kr, dohj@oogam.co.kr.
-- 관리직도 super_admin 이라 관리자 페이지 기능은 전부 쓰지만, 관리자 계정을 다루는 일은
-- 총관리자만 한다.
--
-- · admin_users.is_owner — 총관리자 표시. RPC 로는 바꿀 수 없다(SQL 로만).
-- · can_manage_admins() — super_admin 이면서 활성 owner 일 때만 true.
--   admin_add_admin / admin_set_admin_active / admin_update_admin_role / admin_list_admins /
--   admin_recent_action_log / admin_my_permissions 가 이 함수 하나로 판정하므로 함께 바뀐다.
-- · owner 계정은 RPC 로 비활성화·역할 변경할 수 없다(총관리자가 스스로 잠기는 일 방지).

alter table public.admin_users add column if not exists is_owner boolean not null default false;

update public.admin_users set is_owner = true where lower(email) = 'ceo@oogam.co.kr';

create or replace function public.can_manage_admins()
 returns boolean
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select coalesce(public.current_admin_role() = 'super_admin', false)
     and exists (
       select 1 from public.admin_users a
       where a.is_active and a.is_owner
         and (a.user_id = auth.uid()
              or lower(a.email) = lower((select email from auth.users where id = auth.uid())))
     );
$function$;

create or replace function public.admin_set_admin_active(p_id uuid, p_active boolean)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v_uid uuid := auth.uid(); v_cur record; v_super_cnt int;
begin
  if not public.can_manage_admins() then raise exception 'owner only'; end if;
  select * into v_cur from public.admin_users where id = p_id;
  if v_cur.id is null then raise exception 'not found'; end if;
  if v_cur.is_owner and not p_active then raise exception '총관리자는 비활성화할 수 없습니다'; end if;
  if not p_active and v_cur.role='super_admin' and v_cur.is_active then
    select count(*) into v_super_cnt from public.admin_users where role='super_admin' and is_active;
    if v_super_cnt <= 1 then raise exception '마지막 super_admin 은 비활성화할 수 없습니다'; end if;
  end if;
  update public.admin_users set is_active=p_active, updated_at=now() where id=p_id;
  if v_cur.user_id is not null then
    if p_active then update public.users set role='admin' where id=v_cur.user_id and role<>'admin';
    else update public.users set role='user' where id=v_cur.user_id and role='admin'; end if;
  end if;
  insert into public.admin_action_log(actor_user_id, action, target_email, target_id, detail)
  values (v_uid, case when p_active then 'activate' else 'deactivate' end, v_cur.email, p_id, jsonb_build_object('role', v_cur.role));
  return jsonb_build_object('ok', true);
end; $function$;

create or replace function public.admin_update_admin_role(p_id uuid, p_role text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v_uid uuid := auth.uid(); v_cur record; v_super_cnt int;
begin
  if not public.can_manage_admins() then raise exception 'owner only'; end if;
  if p_role not in ('super_admin','content_admin','curator_admin','sales_admin','reviewer') then raise exception 'invalid role'; end if;
  select * into v_cur from public.admin_users where id = p_id;
  if v_cur.id is null then raise exception 'not found'; end if;
  if v_cur.is_owner and p_role <> 'super_admin' then raise exception '총관리자의 역할은 변경할 수 없습니다'; end if;
  if v_cur.role='super_admin' and p_role<>'super_admin' then
    select count(*) into v_super_cnt from public.admin_users where role='super_admin' and is_active;
    if v_super_cnt <= 1 then raise exception '마지막 super_admin 의 역할은 변경할 수 없습니다'; end if;
  end if;
  update public.admin_users set role=p_role, updated_at=now() where id=p_id;
  insert into public.admin_action_log(actor_user_id, action, target_email, target_id, detail)
  values (v_uid, 'update_role', v_cur.email, p_id, jsonb_build_object('from', v_cur.role, 'to', p_role));
  return jsonb_build_object('ok', true);
end; $function$;
