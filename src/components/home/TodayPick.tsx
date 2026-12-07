/**
 * 오늘의 추천 — 배너 한 장. 커버 · 제목 · 설명 · "곡 N개" · 재생(보라 48) · 보관함에 저장.
 *
 * 재생은 플레이리스트 상세(PlaylistPage.handlePlay)와 같은 순서를 그대로 밟는다:
 * 로그인 확인 → 곡 불러오기 → 재생 가능한 곡만 → setQueue(catalog 컨텍스트) → 최근 재생 기록.
 * 플레이어 쪽 코드는 건드리지 않는다. 사용자가 버튼을 눌렀을 때만 재생한다(자동 재생 없음).
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Play, Check, Plus } from 'lucide-react';
import type { PlaylistRow } from '@/types/db';
import AutoCover from '@/components/AutoCover';
import { fetchPlaylistTracks, logRecentPlay } from '@/lib/api';
import { filterPlayableTracks } from '@/lib/trackPlayability';
import { isPlaylistFollowedLocal, togglePlaylistFollow } from '@/lib/playlistFollowApi';
import { usePlayerStore } from '@/store/playerStore';
import { useAuthStore } from '@/store/authStore';
import { useGateStore } from '@/store/gateStore';
import { toast } from '@/store/toastStore';

export default function TodayPick({
  playlist,
  coverUrl,
  playableCount,
  totalCount,
}: {
  playlist: PlaylistRow;
  coverUrl?: string | null;
  playableCount?: number;
  totalCount?: number;
}) {
  const setQueue = usePlayerStore((s) => s.setQueue);
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    setSaved(isPlaylistFollowedLocal(playlist.id));
  }, [playlist.id]);

  async function handlePlay() {
    if (busy) return;
    if (!useAuthStore.getState().session) {
      toast.info('로그인 후 이용해주세요.');
      useGateStore.getState().open('login');
      return;
    }
    setBusy(true);
    try {
      const tracks = await fetchPlaylistTracks(playlist.id);
      if (tracks.length === 0) {
        toast.info('이 플레이리스트에는 아직 곡이 없어요.');
        return;
      }
      const { playable, dropped } = filterPlayableTracks(tracks);
      if (playable.length === 0) {
        toast.info('아직 재생 가능한 곡이 없어요.');
        return;
      }
      if (dropped.length > 0) toast.info(`재생 불가 ${dropped.length}곡은 제외하고 재생할게요`);
      setQueue(playable, 0, playlist, { type: 'catalog', id: playlist.id });
      const uid = useAuthStore.getState().user?.id;
      if (uid) void logRecentPlay(uid, playlist.id).catch(() => {});
    } catch {
      toast.error('곡을 불러오지 못했어요. 잠시 후 다시 시도해주세요.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSave() {
    const next = !saved;
    setSaved(next);
    const res = await togglePlaylistFollow(playlist, next, userId);
    if (!res.ok) {
      setSaved(!next);
      return;
    }
    toast.success(next ? '보관함에 저장했어요.' : '보관함에서 뺐어요.');
  }

  const count = typeof totalCount === 'number' ? (playableCount ?? totalCount) : null;

  return (
    <section aria-label="오늘의 추천" className="rounded-xl bg-bg-card p-4 lg:p-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:gap-6">
        <Link
          to={`/playlist/${playlist.id}`}
          className="block w-[140px] shrink-0 overflow-hidden rounded-lg lg:w-[168px]"
          aria-label={`${playlist.title} 상세 보기`}
        >
          <div className="aspect-square">
            <AutoCover
              title={playlist.title}
              category={playlist.category}
              imageUrl={coverUrl ?? playlist.thumbnail_url}
              size="xl"
              useAbstract
              priority
            />
          </div>
        </Link>
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-semibold text-ink-mute">오늘의 추천</p>
          <Link to={`/playlist/${playlist.id}`} className="mt-1 block">
            <h2 className="line-clamp-2 text-[22px] font-bold leading-tight tracking-[-0.02em] text-ink hover:underline lg:text-[28px]">
              {playlist.title}
            </h2>
          </Link>
          {playlist.description && (
            <p className="mt-1.5 line-clamp-1 text-[13px] text-ink-mute lg:text-[14px]">{playlist.description}</p>
          )}
          {count !== null && (
            <p className="mt-1 text-[12px] text-ink-dim lg:text-[13px]">
              {count > 0 ? `곡 ${count}개` : '음원 준비중'}
            </p>
          )}
          <div className="mt-4 flex items-center gap-3">
            <button
              type="button"
              onClick={handlePlay}
              disabled={busy}
              aria-label={`${playlist.title} 재생`}
              className="flex h-12 w-12 items-center justify-center rounded-full bg-accent text-white transition-colors hover:bg-accent-soft disabled:opacity-60"
            >
              <Play size={20} fill="currentColor" className="ml-0.5" aria-hidden />
            </button>
            <button
              type="button"
              onClick={handleSave}
              aria-pressed={saved}
              className="inline-flex h-10 items-center gap-1.5 rounded-full bg-bg-hover px-[18px] text-[13px] font-semibold text-ink transition-colors hover:bg-bg"
            >
              {saved ? <Check size={15} aria-hidden /> : <Plus size={15} aria-hidden />}
              {saved ? '보관함에 저장됨' : '보관함에 저장'}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
