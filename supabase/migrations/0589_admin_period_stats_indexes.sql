-- 0589: 기간 통계(0588) 조회용 커버링 인덱스
--
-- 기간 합계의 '활성 회원'(visitor_events ∪ stream_events 의 user_id)과 방문/스트리밍 집계가
-- 힙을 읽느라 캐시가 식으면 수 초 걸렸다. created_at 범위 + 필요한 열만 인덱스에서 읽게 한다.
-- 운영 적용 후 1년 조회 약 0.35초 (전: 3~12초).
create index if not exists idx_stream_events_created_cover
  on public.stream_events (created_at) include (user_id, event_type);
create index if not exists idx_visitor_events_created_cover
  on public.visitor_events (created_at) include (session_id, user_id);
