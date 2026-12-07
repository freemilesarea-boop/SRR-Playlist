import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Play } from 'lucide-react';
import { fetchTrackChart, chartTrackToTrackRow, type ChartTrack } from '@/lib/chartsApi';
import { isPlayableUrl } from '@/lib/audio';
import { filterPlayableTracks } from '@/lib/trackPlayability';
import { usePlayerStore } from '@/store/playerStore';
import { useAuthStore } from '@/store/authStore';
import { useGateStore } from '@/store/gateStore';
import { toast } from '@/store/toastStore';
import AutoCover from './AutoCover';
import { ShelfHeader } from './home/HomeShelf';
import type { PlaylistRow } from '@/types/db';

interface Props {
  /** 플레이리스트 탭 — 인기·많이 팔로우한 플레이리스트를 합친 것 (HomePage 가 넘긴다) */
  playlists?: PlaylistRow[];
  counts?: Map<string, { total: number; playable: number }>;
  covers?: Map<string, string>;
}

/**
 * 홈 "듣다 차트" — 곡 / 플레이리스트 탭. 곡 재생(handlePlay)은 리뉴얼 전 그대로다.
 */
export default function HomeChartSection({ playlists, counts, covers }: Props) {
  const [tracks, setTracks] = useState<ChartTrack[]>([]);
  const [loading, setLoading] = useState(true);
  const [isFallback, setIsFallback] = useState(false);
  const setQueue = usePlayerStore((s) => s.setQueue);
  const currentTrackId = usePlayerStore((s) => s.queue[s.index]?.id);

  useEffect(() => {
    let alive = true;
    fetchTrackChart('weekly', 12)
      .then((res) => {
        if (!alive) return;
        setTracks(res.tracks);
        setIsFallback(res.isFallback);
      })
      .catch(() => {})
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, []);

  function handlePlay(idx: number) {
    if (!useAuthStore.getState().session) {
      toast.info('로그인 후 이용해주세요.');
      useGateStore.getState().open('login');
      return;
    }
    if (tracks.length === 0) return;
    if (!isPlayableUrl(tracks[idx]?.audio_url)) return; // 재생 불가 행은 변경 없음
    const rows = tracks.map(chartTrackToTrackRow);
    const { playable } = filterPlayableTracks(rows);
    if (playable.length === 0) {
      toast.info('아직 재생 가능한 곡이 없어요.');
      return;
    }
    const targetId = tracks[idx].track_id;
    const startIndex = Math.max(0, playable.findIndex((t) => t.id === targetId));
    setQueue(playable, startIndex < 0 ? 0 : startIndex, null);
  }

  const [tab, setTab] = useState<'track' | 'playlist'>('track');
  const plRows = (playlists ?? []).slice(0, 12);
  const hasTracks = !loading && tracks.length > 0;
  const hasPlaylists = plRows.length > 0;
  if (!hasTracks && !hasPlaylists) return null;
  const activeTab = tab === 'playlist' && hasPlaylists ? 'playlist' : hasTracks ? 'track' : 'playlist';

  const tabs = (
    <div role="tablist" aria-label="차트 종류" className="flex gap-1">
      {(
        [
          ['track', '곡', hasTracks],
          ['playlist', '플레이리스트', hasPlaylists],
        ] as const
      ).map(([key, label, enabled]) =>
        enabled ? (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={activeTab === key}
            onClick={() => setTab(key)}
            className={`h-8 rounded-2xl px-3 text-[13px] font-medium transition-colors ${
              activeTab === key ? 'bg-ink text-bg' : 'text-ink-mute hover:text-ink'
            }`}
          >
            {label}
          </button>
        ) : null,
      )}
    </div>
  );

  // 데스크톱: 12줄을 세로 4줄 × 3열로(열 먼저 채움). 모바일: 위 5줄만.
  const gridCls = 'grid grid-cols-1 gap-x-6 lg:grid-flow-col lg:grid-cols-3 lg:grid-rows-4';
  const rowHidden = (i: number) => (i >= 5 ? 'hidden lg:flex' : 'flex');

  return (
    <section aria-label="듣다 차트">
      <ShelfHeader
        title="듣다 차트"
        description={
          isFallback && activeTab === 'track'
            ? '추천 곡 미리보기 — 재생 기록이 쌓이면 순위로 바뀌어요'
            : '이번 주 듣다에서 많이 재생된 곡과 플레이리스트'
        }
        seeAllHref="/charts"
        right={tabs}
      />
      {activeTab === 'track' ? (
        <ol className={gridCls}>
          {tracks.slice(0, 12).map((t, i) => {
            const playable = isPlayableUrl(t.audio_url);
            const current = currentTrackId === t.track_id;
            return (
              <li key={t.track_id} className={rowHidden(i)}>
                <button
                  type="button"
                  onClick={playable ? () => handlePlay(i) : undefined}
                  aria-disabled={!playable}
                  title={playable ? undefined : '재생할 수 없는 트랙입니다'}
                  className={`group flex h-16 w-full items-center gap-3 rounded-lg px-2 text-left transition-colors hover:bg-bg-hover ${
                    playable ? '' : 'cursor-not-allowed opacity-[0.55]'
                  }`}
                >
                  <span className="w-6 shrink-0 text-center text-[15px] font-bold tabular-nums text-ink">{i + 1}</span>
                  <span className="relative h-12 w-12 shrink-0 overflow-hidden rounded-md bg-bg-card">
                    <AutoCover title={t.title} category={t.genre} imageUrl={t.cover_url} size="sm" />
                    {playable && (
                      <span className="absolute inset-0 flex items-center justify-center bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100">
                        <Play size={16} fill="currentColor" aria-hidden />
                      </span>
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={`block truncate text-[14px] font-semibold ${current ? 'text-accent' : 'text-ink'}`}>
                      {t.title}
                    </span>
                    <span className="block truncate text-[12px] text-ink-dim lg:text-[13px]">{t.artist ?? '—'}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      ) : (
        <ol className={gridCls}>
          {plRows.map((p, i) => (
            <li key={p.id} className={rowHidden(i)}>
              <Link
                to={`/playlist/${p.id}`}
                className="flex h-16 w-full items-center gap-3 rounded-lg px-2 transition-colors hover:bg-bg-hover"
              >
                <span className="w-6 shrink-0 text-center text-[15px] font-bold tabular-nums text-ink">{i + 1}</span>
                <span className="h-12 w-12 shrink-0 overflow-hidden rounded-md bg-bg-card">
                  <AutoCover
                    title={p.title}
                    category={p.category}
                    imageUrl={covers?.get(p.id) ?? p.thumbnail_url}
                    size="sm"
                  />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14px] font-semibold text-ink">{p.title}</span>
                  <span className="block truncate text-[12px] text-ink-dim lg:text-[13px]">
                    {counts?.get(p.id) ? `플레이리스트 · 곡 ${counts.get(p.id)!.playable}개` : '플레이리스트'}
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
