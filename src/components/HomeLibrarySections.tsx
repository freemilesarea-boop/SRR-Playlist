import { useEffect, useState } from 'react';
import {
  fetchContinueListening,
  fetchRecentlyPlayedTracks,
  type ContinueListening,
} from '@/lib/libraryApi';
import { loadPlayerSession } from '@/lib/playerSession';
import { useAuthStore } from '@/store/authStore';
import { useGateStore } from '@/store/gateStore';
import { usePlayerStore } from '@/store/playerStore';
import { isPlayableUrl } from '@/lib/audio';
import { filterPlayableTracks, getTrackPlaybackState } from '@/lib/trackPlayability';
import type { PlaylistRow, TrackRow } from '@/types/db';
import type { HomeFilter } from '@/lib/homeFilters';
import {
  HomeSection,
  ShelfHeader,
  ShelfItem,
  ShelfRow,
  SquareButtonCard,
  SquareLinkCard,
} from '@/components/home/HomeShelf';
import { toast } from '@/store/toastStore';

interface Props {
  /** 최근 들은 플레이리스트 (HomePage 가 이미 불러온 것) */
  recentPlaylists?: PlaylistRow[];
  counts?: Map<string, { total: number; playable: number }>;
  covers?: Map<string, string>;
  /** 홈 필터 칩. '전체'가 아니면 곡 카드(이어듣기·최근 곡)는 빼고 플레이리스트만 거른 것을 보인다. */
  filter?: HomeFilter;
}

/**
 * 홈 "이어 듣기" 줄 — 이어듣기 카드 + 최근 들은 플레이리스트 + 최근 들은 곡.
 * 재생 로직(play / continuePlay)은 리뉴얼 전 그대로다. 바뀐 것은 그리는 모양뿐.
 */
export default function HomeLibrarySections({ recentPlaylists, counts, covers, filter = 'all' }: Props) {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const setQueue = usePlayerStore((s) => s.setQueue);
  const currentTrackId = usePlayerStore((s) => s.queue[s.index]?.id);
  const [cont, setCont] = useState<ContinueListening | null>(null);
  const [recent, setRecent] = useState<TrackRow[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    Promise.all([
      fetchContinueListening(userId),
      fetchRecentlyPlayedTracks(userId, 10),
    ])
      .then(([c, r]) => {
        if (!alive) return;
        setCont(c);
        setRecent(r);
      })
      .catch(() => {})
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [userId]);

  function play(tracks: TrackRow[], idx: number) {
    if (!useAuthStore.getState().session) {
      toast.info('로그인 후 이용해주세요.');
      useGateStore.getState().open('login');
      return;
    }
    const { playable, dropped } = filterPlayableTracks(tracks);
    if (playable.length === 0) {
      toast.info('아직 재생 가능한 곡이 없어요.');
      return;
    }
    const origStart = tracks[idx];
    const start = origStart ? Math.max(0, playable.findIndex((t) => t.id === origStart.id)) : 0;
    if (dropped.length > 0) {
      toast.info(`재생 불가 ${dropped.length}곡은 제외하고 재생할게요`);
    }
    setQueue(playable, start < 0 ? 0 : start, null);
  }

  /**
   * "이어듣기" 클릭 핸들러.
   * localStorage 세션 스냅샷이 같은 트랙으로 있으면 → 큐 통째로 복원 + seek.
   * 없으면 → 단일 트랙만 재생 (기존 동작).
   */
  function continuePlay(c: ContinueListening) {
    if (!c.track) return;
    const snap = loadPlayerSession();
    const hasMatchingSnapshot =
      snap &&
      snap.queue.length > 0 &&
      snap.track_id === c.track.id &&
      isPlayableUrl(snap.queue[snap.current_index]?.audio_url ?? '');

    if (hasMatchingSnapshot) {
      // 큐 전체 + index + seek 복원
      usePlayerStore.setState({
        queue: snap.queue,
        index: Math.max(0, Math.min(snap.current_index, snap.queue.length - 1)),
        playlist: snap.playlist ?? null,
        playing: true,
        shuffle: snap.shuffle,
        repeat: snap.repeat,
        currentTime: snap.current_time,
        duration: snap.duration,
        pendingSeekSec: snap.current_time > 1 ? snap.current_time : null,
        shuffleOrder: [],
      });
      if (snap.shuffle) usePlayerStore.getState().setShuffle(true);
      return;
    }

    // fallback: 단일 트랙
    play([c.track], 0);
    // DB 기록된 위치로 seek
    if (c.position_sec > 1) {
      usePlayerStore.setState({ pendingSeekSec: c.position_sec });
    }
  }

  const playlists = recentPlaylists ?? [];
  const showTrackCards = filter === 'all';
  if (loading && playlists.length === 0) return null;
  const hasCont = showTrackCards && !!cont?.track;
  const trackCards = showTrackCards ? recent.slice(0, 12) : [];
  if (!hasCont && playlists.length === 0 && trackCards.length === 0) return null;

  const contProgress =
    cont && cont.duration_sec && cont.duration_sec > 0
      ? Math.min(100, (cont.position_sec / cont.duration_sec) * 100)
      : 0;

  return (
    <HomeSection label="이어 듣기">
      <ShelfHeader
        title="이어 듣기"
        description="최근에 재생한 플레이리스트를 이어서 들어요"
        seeAllHref="/library"
      />
      <ShelfRow>
        {hasCont && cont?.track && (
          <ShelfItem>
            <SquareButtonCard
              onClick={() => continuePlay(cont)}
              ariaLabel={`${cont.track.title} 이어서 듣기`}
              title={cont.track.title}
              description={`이어서 듣기 · ${cont.track.artist ?? '—'}`}
              category={cont.track.genre}
              imageUrl={cont.track.cover_url}
              progress={contProgress}
              active={currentTrackId === cont.track.id}
            />
          </ShelfItem>
        )}
        {playlists.slice(0, 12).map((p) => {
          const c = counts?.get(p.id);
          const noAudio = c && c.total > 0 && c.playable === 0;
          return (
            <ShelfItem key={`pl-${p.id}`}>
              <SquareLinkCard
                to={`/playlist/${p.id}`}
                title={p.title}
                description={c ? `플레이리스트 · 곡 ${c.playable}개` : '플레이리스트'}
                category={p.category}
                imageUrl={covers?.get(p.id) ?? p.thumbnail_url}
                badge={noAudio ? '음원 준비중' : null}
              />
            </ShelfItem>
          );
        })}
        {trackCards.map((t, i) => {
          const state = getTrackPlaybackState(t);
          const playable = state === 'ready';
          return (
            <ShelfItem key={`tr-${t.id}`}>
              <SquareButtonCard
                onClick={playable ? () => play(recent, i) : undefined}
                disabledReason="재생할 수 없는 트랙입니다"
                ariaLabel={`${t.title} 재생`}
                title={t.title}
                description={`곡 · ${t.artist ?? '—'}`}
                category={t.genre}
                imageUrl={t.cover_url}
                active={currentTrackId === t.id}
                badge={playable ? null : '재생 불가'}
              />
            </ShelfItem>
          );
        })}
      </ShelfRow>
    </HomeSection>
  );
}
