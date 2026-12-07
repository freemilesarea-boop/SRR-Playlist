-- 0578 — 운영용 1회성 내보내기 토큰 + 비공개 exports 버킷.
--
-- 2026-12-07: 전체 음원 목록(manifest) 내보내기(export-audio-manifest)용.
--   토큰은 SQL 안에서만 만들고 pg_net 호출에 바로 실어 보낸다(화면·채팅에 노출 안 함).
--   RLS 켜고 정책 없음 → service_role 만 읽고 쓴다.

create table if not exists public.ops_export_tokens (
  token      uuid primary key default gen_random_uuid(),
  purpose    text not null,
  created_at timestamptz not null default now(),
  used_at    timestamptz
);
alter table public.ops_export_tokens enable row level security;
revoke all on public.ops_export_tokens from anon, authenticated;

insert into storage.buckets (id, name, public)
values ('exports', 'exports', false)
on conflict (id) do update set public = false;
