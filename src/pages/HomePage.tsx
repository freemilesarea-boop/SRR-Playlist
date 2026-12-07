import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ListMusic, Search, Store } from 'lucide-react';
import { fetchPlaylists, fetchRecentPlaylists, fetchPlaylistCounts, fetchPlaylistCovers } from '@/lib/api';
import { fetchPopularPlaylistsByFollows, type PopularPlaylist } from '@/lib/playlistFollowApi';
import { fetchFeaturedCurators, type FeaturedCurator } from '@/lib/curatorApi';
import { useAuthStore } from '@/store/authStore';
import type { PlaylistRow } from '@/types/db';
import SiteNoticeModal from '@/components/SiteNoticeModal';
import HomeNoticeBar from '@/components/HomeNoticeBar';
import HomeChartSection from '@/components/HomeChartSection';
import HomeLibrarySections from '@/components/HomeLibrarySections';
import FilterChips from '@/components/home/FilterChips';
import TodayPick from '@/components/home/TodayPick';
import {
  HomeSection,
  ShelfHeader,
  ShelfItem,
  ShelfRow,
  ShelfSkeleton,
  SquareLinkCard,
} from '@/components/home/HomeShelf';
import { currentTimeSlot } from '@/lib/format';
import { fetchCuratorMadePlaylists, type CuratorMadePlaylist } from '@/lib/curatorStudioApi';
import { fetchNewPublicPlaylists, type NewPublicPlaylist } from '@/lib/userPlaylistApi';
import { filterForHome, hourLabel, matchesHomeFilter, type HomeFilter } from '@/lib/homeFilters';
import { isStoreAccount } from '@/lib/nativeLanding';
import EmptyState from '@/components/common/EmptyState';

/**
 * 홈 — 리뉴얼(듣다_메인_페이지_리뉴얼.pdf).
 * 공지 한 줄 · 필터 칩 · 섹션 7개(이어 듣기 / 오늘의 추천 / 지금 시간대 / 매장·업종별 / 듣다 차트 /
 * 새로 나온 / 큐레이터). 사업자 계정은 매장 카드와 매장·업종별 추천이 맨 위로 온다.
 *
 * 재생 안전: 이 화면은 사용자가 누를 때만 재생한다(자동 재생 없음). 플레이어·매장 재생
 * 화면·하트비트·복구 쪽 코드는 건드리지 않는다. 색은 테마 토큰만 써서 나이트/라이트가 각자 칠해진다.
 */
export default function HomePage() {
  const { profile, user } = useAuthStore();
  const [playlists, setPlaylists] = useState<PlaylistRow[]>([]);
  const [recents, setRecents] = useState<PlaylistRow[]>([]);
  const [counts, setCounts] = useState<Map<string, { total: number; playable: number }>>(new Map());
  const [covers, setCovers] = useState<Map<string, string>>(new Map());
  const [popularByFollows, setPopularByFollows] = useState<PopularPlaylist[]>([]);
  const [featuredCurators, setFeaturedCurators] = useState<FeaturedCurator[]>([]);
  const [curatorMade, setCuratorMade] = useState<CuratorMadePlaylist[]>([]);
  const [newPublic, setNewPublic] = useState<NewPublicPlaylist[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // 큐레이터 제작 출시 플리 (0098 미적용 시 빈 배열 → 섹션 숨김)
  useEffect(() => {
    let alive = true;
    void fetchCuratorMadePlaylists(10).then((rows) => {
      if (alive) setCuratorMade(rows);
    });
    return () => {
      alive = false;
    };
  }, []);

  // 신규 공개 플리 — released 카탈로그 + 공개 user_playlists 통합 (0101)
  useEffect(() => {
    let alive = true;
    void fetchNewPublicPlaylists(12).then((rows) => {
      if (alive) setNewPublic(rows);
    });
    return () => {
      alive = false;
    };
  }, []);

  // 팔로워 기준 인기 플리 (0012 미적용 시 빈 배열 → 섹션 숨김)
  useEffect(() => {
    let alive = true;
    void fetchPopularPlaylistsByFollows(10).then((rows) => {
      if (alive) setPopularByFollows(rows);
    });
    return () => {
      alive = false;
    };
  }, []);

  // 인기 큐레이터 (0013 미적용 시 빈 배열 → 섹션 숨김)
  useEffect(() => {
    let alive = true;
    void fetchFeaturedCurators(12).then((rows) => {
      if (alive) setFeaturedCurators(rows);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.all([
      fetchPlaylists().catch((e) => {
        if (alive) setError(String(e));
        return [];
      }),
      user ? fetchRecentPlaylists(user.id).catch(() => []) : Promise.resolve([]),
      fetchPlaylistCounts().catch(() => new Map()),
      fetchPlaylistCovers().catch(() => new Map<string, string>()),
    ]).then(([all, recent, cnt, cov]) => {
      if (!alive) return;
      setPlaylists(all);
      setRecents(recent);
      setCounts(cnt);
      setCovers(cov);
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [user]);

  const slot = currentTimeSlot();

  const personal = useMemo(() => playlists.filter((p) => !p.is_business_only), [playlists]);
  const business = useMemo(() => playlists.filter((p) => p.is_business_only), [playlists]);

  // 재생 가능한 트랙이 있는 플리 우선 정렬
  function sortByPlayable(list: PlaylistRow[]): PlaylistRow[] {
    return [...list].sort((a, b) => {
      const ca = counts.get(a.id)?.playable ?? 0;
      const cb = counts.get(b.id)?.playable ?? 0;
      if (ca !== cb) return cb - ca;
      return a.sort_order - b.sort_order;
    });
  }

  // ‘오늘의 추천’ — 시간대 매칭 + 재생가능한 것 중 1개
  const featured = useMemo(() => {
    const slotMatch = personal.filter((p) => p.time_slot === slot);
    const sortedSlot = sortByPlayable(slotMatch);
    return sortedSlot[0] ?? sortByPlayable(personal)[0] ?? playlists[0] ?? null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [personal, slot, counts]);

  const slotPlaylists = useMemo(
    () => sortByPlayable(playlists.filter((p) => p.time_slot === slot)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [playlists, slot, counts],
  );

  const popular = useMemo(
    () => sortByPlayable(personal).slice(0, 8),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [personal, counts],
  );

  const businessPicks = useMemo(
    () => sortByPlayable(business).slice(0, 8),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [business, counts],
  );

  // 0113 — 업종별 추천 (AI 자동 생성 플레이리스트)
  const autoGenerated = useMemo(
    () =>
      [...playlists]
        .filter((p) => p.is_auto_generated)
        .sort((a, b) => (counts.get(b.id)?.playable ?? 0) - (counts.get(a.id)?.playable ?? 0))
        .slice(0, 12),
     
    [playlists, counts],
  );

  const newest = useMemo(
    () =>
      [...playlists]
        .sort(
          (a, b) =>
            new Date(b.created_at ?? 0).getTime() - new Date(a.created_at ?? 0).getTime(),
        )
        .slice(0, 8),
    [playlists],
  );

  // ── 리뉴얼(시안 2a): 18칸 → 7개 섹션 + 필터 칩 ─────────────────────────
  const [filter, setFilter] = useState<HomeFilter>('all');
  const storeAccount = isStoreAccount({
    accountType: profile?.account_type ?? null,
    membershipTier: profile?.membership_tier ?? null,
    subscriptionType: profile?.subscription_type ?? null,
  });
  const myCategory = profile?.business_category ?? null;

  const fRecents = useMemo(() => filterForHome(recents, filter), [recents, filter]);

  // 오늘의 추천 — 필터에 맞는 것 중 시간대 우선, 재생 가능한 것 우선
  const todayPick = useMemo(() => {
    if (filter === 'all') return featured;
    const pool = filterForHome(playlists, filter);
    const slotMatch = sortByPlayable(pool.filter((p) => p.time_slot === slot));
    return slotMatch[0] ?? sortByPlayable(pool)[0] ?? null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter, featured, playlists, slot, counts]);

  const fSlot = useMemo(
    () => filterForHome(slotPlaylists, filter).filter((p) => p.id !== todayPick?.id).slice(0, 12),
    [slotPlaylists, filter, todayPick],
  );

  // 매장·업종별 = 카페·매장 추천 + 업종별(자동 생성). 사업자면 내 업종을 앞으로.
  const fBusiness = useMemo(() => {
    const seen = new Set<string>();
    const merged = [...businessPicks, ...autoGenerated].filter((p) => {
      if (seen.has(p.id)) return false;
      seen.add(p.id);
      return true;
    });
    const list = filterForHome(merged, filter);
    if (!myCategory) return list.slice(0, 12);
    return [...list]
      .sort((a, b) => Number(b.business_category === myCategory) - Number(a.business_category === myCategory))
      .slice(0, 12);
  }, [businessPicks, autoGenerated, filter, myCategory]);

  // 차트 · 플레이리스트 탭 = 많이 팔로우한 + 인기
  const chartPlaylists = useMemo(() => {
    const seen = new Set<string>();
    return [...popularByFollows, ...popular].filter((p) => {
      if (seen.has(p.id)) return false;
      seen.add(p.id);
      return true;
    });
  }, [popularByFollows, popular]);

  // 새로 나온 = 신규 공개(카탈로그+사용자) + 큐레이터 제작 + 새로 추가된
  const fNew = useMemo(() => {
    type NewItem = { key: string; to: string; title: string; desc: string; category: string | null; image: string | null };
    const seen = new Set<string>();
    const out: (NewItem & Parameters<typeof matchesHomeFilter>[0])[] = [];
    const push = (id: string, item: NewItem & Parameters<typeof matchesHomeFilter>[0]) => {
      if (seen.has(id)) return;
      seen.add(id);
      out.push(item);
    };
    for (const p of newPublic) {
      push(p.id, {
        key: `${p.source}-${p.id}`,
        to: p.source === 'user' ? `/my/playlist/${p.id}` : `/playlist/${p.id}`,
        title: p.title,
        desc: p.source === 'user' ? '사용자 플레이리스트' : (p.category ?? '플레이리스트'),
        category: p.category ?? null,
        image: p.cover_url ?? p.thumbnail_url ?? null,
      });
    }
    for (const p of curatorMade) {
      push(p.id, {
        key: `c-${p.id}`,
        to: `/playlist/${p.id}`,
        title: p.title,
        desc: p.curator_name ? `큐레이터 ${p.curator_name}` : (p.category ?? '플레이리스트'),
        category: p.category ?? null,
        image: p.thumbnail_url ?? null,
      });
    }
    for (const p of newest) {
      push(p.id, {
        key: `n-${p.id}`,
        to: `/playlist/${p.id}`,
        title: p.title,
        desc: p.description || p.category || '플레이리스트',
        category: p.category,
        image: covers.get(p.id) ?? p.thumbnail_url,
        business_category: p.business_category,
        description: p.description,
        is_business_only: p.is_business_only,
      });
    }
    return filterForHome(out, filter).slice(0, 12);
  }, [newPublic, curatorMade, newest, covers, filter]);

  const isAll = filter === 'all';
  const nothingForFilter =
    !isAll && !loading && !todayPick && fRecents.length === 0 && fSlot.length === 0 && fBusiness.length === 0 && fNew.length === 0;

  const playlistShelf = (list: PlaylistRow[]) => (
    <ShelfRow>
      {list.map((p) => {
        const c = counts.get(p.id);
        const noAudio = c && c.total > 0 && c.playable === 0;
        return (
          <ShelfItem key={p.id}>
            <SquareLinkCard
              to={`/playlist/${p.id}`}
              title={p.title}
              description={p.subtitle || p.description || (c ? `플레이리스트 · 곡 ${c.playable}개` : p.category)}
              category={p.category}
              imageUrl={covers.get(p.id) ?? p.thumbnail_url}
              badge={noAudio ? '음원 준비중' : null}
            />
          </ShelfItem>
        );
      })}
    </ShelfRow>
  );

  const businessSection = fBusiness.length > 0 && (
    <HomeSection label="매장·업종별 추천">
      <ShelfHeader
        title="매장·업종별 추천"
        description="업종과 분위기에 맞춰 고른 플레이리스트"
        seeAllHref="/playlists?view=business"
      />
      {playlistShelf(fBusiness)}
    </HomeSection>
  );

  return (
    <div className="space-y-9 px-4 pb-16 pt-5 sm:px-6 lg:space-y-12 lg:px-8 lg:pt-8">
      <SiteNoticeModal />

      <div className="space-y-4">
        {/* 모바일 머리줄 — 로고 · 검색. 오른쪽 끝은 앱 공통 테마 토글(고정 위치) 자리라 비워 둔다. */}
        <div className="-mt-2 flex h-11 items-center justify-between pr-12 lg:hidden">
          <span className="text-[22px] font-extrabold tracking-[-0.02em] text-ink">듣다</span>
          {/* 모바일 웹 하단탭에는 검색 칸이 없다 → 여기서 검색으로 */}
          <Link
            to="/search"
            aria-label="검색"
            className="flex h-10 w-10 items-center justify-center rounded-full text-ink hover:bg-bg-hover"
          >
            <Search size={20} aria-hidden />
          </Link>
        </div>
        <HomeNoticeBar />
        <FilterChips value={filter} onChange={setFilter} />
      </div>

      {error && (
        <div className="rounded-lg bg-bg-card p-3 text-[13px] text-ink-mute" role="alert">
          데이터를 불러오지 못했어요. 잠시 후 다시 열어주세요.
        </div>
      )}

      {/* 사업자 변형 — 매장 카드 + 매장·업종별 추천을 맨 위로 */}
      {storeAccount && (
        <section aria-label="내 매장" className="flex items-center gap-4 rounded-xl bg-bg-card p-4 lg:p-5">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-bg-hover text-ink">
            <Store size={22} aria-hidden />
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[15px] font-semibold text-ink">내 매장</p>
            <p className="truncate text-[13px] text-ink-mute">
              {myCategory ? `${myCategory} · ` : ''}매장 음악은 매장 재생 화면에서 틀어요
            </p>
          </div>
          <Link
            to="/business/player"
            className="hidden h-10 shrink-0 items-center rounded-full bg-bg-hover px-[18px] text-[13px] font-semibold text-ink hover:bg-bg sm:inline-flex"
          >
            재생 화면
          </Link>
          <Link to="/business" className="shrink-0 text-[13px] font-semibold text-ink-mute hover:text-ink">
            매장 설정
          </Link>
        </section>
      )}
      {storeAccount && businessSection}

      {/* 1. 이어 듣기 — 이어듣기 + 최근 들은 플레이리스트 + 최근 들은 곡 */}
      <HomeLibrarySections recentPlaylists={fRecents} counts={counts} covers={covers} filter={filter} />

      {/* 2. 오늘의 추천 — 배너 한 장 */}
      {todayPick && (
        <TodayPick
          playlist={todayPick}
          coverUrl={covers.get(todayPick.id)}
          playableCount={counts.get(todayPick.id)?.playable}
          totalCount={counts.get(todayPick.id)?.total}
        />
      )}

      {/* 3. 지금 시간대에 어울리는 음악 */}
      {fSlot.length > 0 && (
        <HomeSection label="지금 시간대에 어울리는 음악">
          <ShelfHeader
            title="지금 시간대에 어울리는 음악"
            description={`${hourLabel()}, 지금 분위기에 맞춘 플레이리스트`}
            seeAllHref={`/playlists?view=time&slot=${slot}`}
          />
          {playlistShelf(fSlot)}
        </HomeSection>
      )}

      {/* 4. 매장·업종별 추천 (사업자는 위에서 이미 보였다) */}
      {!storeAccount && businessSection}

      {/* 5. 듣다 차트 — 곡 / 플레이리스트 (차트는 분류가 없어서 '전체'에서만) */}
      {isAll && <HomeChartSection playlists={chartPlaylists} counts={counts} covers={covers} />}

      {/* 6. 새로 나온 플레이리스트 */}
      {fNew.length > 0 && (
        <HomeSection label="새로 나온 플레이리스트">
          <ShelfHeader
            title="새로 나온 플레이리스트"
            description="이번 주에 새로 올라온 플레이리스트"
            seeAllHref="/playlists?view=new"
          />
          <ShelfRow>
            {fNew.map((p) => (
              <ShelfItem key={p.key}>
                <SquareLinkCard to={p.to} title={p.title} description={p.desc} category={p.category} imageUrl={p.image} />
              </ShelfItem>
            ))}
          </ShelfRow>
        </HomeSection>
      )}

      {/* 7. 큐레이터 — 동그라미 카드 */}
      {isAll && featuredCurators.length > 0 && (
        <HomeSection label="큐레이터">
          <ShelfHeader title="큐레이터" description="매장 음악을 골라 주는 큐레이터" seeAllHref="/curators" />
          <ShelfRow>
            {featuredCurators.map((c) => (
              <ShelfItem key={c.user_id}>
                <SquareLinkCard
                  round
                  to={`/curator/${c.handle}`}
                  title={c.display_name}
                  description={`플레이리스트 ${c.playlist_count}개`}
                  imageUrl={c.profile_image_url}
                />
              </ShelfItem>
            ))}
          </ShelfRow>
        </HomeSection>
      )}

      {nothingForFilter && (
        <div className="rounded-xl bg-bg-card px-4 py-10 text-center">
          <p className="text-[15px] font-semibold text-ink">이 분류에 맞는 플레이리스트가 아직 없어요</p>
          <button
            type="button"
            onClick={() => setFilter('all')}
            className="mt-3 text-[13px] font-semibold text-ink-mute hover:text-ink"
          >
            전체 보기
          </button>
        </div>
      )}

      {loading && <ShelfSkeleton rows={3} />}

      {!loading && playlists.length === 0 && (
        <EmptyState
          icon={<ListMusic size={20} />}
          title="아직 등록된 플레이리스트가 없어요"
          subtitle="관리자 페이지에서 플레이리스트와 트랙을 추가해보세요"
        />
      )}
    </div>
  );
}
