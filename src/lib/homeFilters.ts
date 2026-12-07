/**
 * homeFilters.ts — 홈 상단 필터 칩(전체 · 매장용 · 카페 · 음식점 · 헬스장 · 집중 · 휴식).
 *
 * 칩을 고르면 아래 플레이리스트 줄들이 그 분류에 맞는 것만 남는다.
 * 플레이리스트에 "분위기" 컬럼이 따로 없어서, 업종(business_category)·분류(category)·
 * 제목·설명에 든 낱말로 판단한다. DOM 의존이 없어서 단위 테스트로 확인한다.
 */

export type HomeFilter = 'all' | 'business' | 'cafe' | 'restaurant' | 'gym' | 'focus' | 'rest';

export const HOME_FILTERS: { key: HomeFilter; label: string }[] = [
  { key: 'all', label: '전체' },
  { key: 'business', label: '매장용' },
  { key: 'cafe', label: '카페' },
  { key: 'restaurant', label: '음식점' },
  { key: 'gym', label: '헬스장' },
  { key: 'focus', label: '집중' },
  { key: 'rest', label: '휴식' },
];

const KEYWORDS: Record<Exclude<HomeFilter, 'all' | 'business'>, string[]> = {
  cafe: ['카페', '커피', '브런치', 'cafe', 'coffee'],
  restaurant: ['식당', '음식점', '레스토랑', '다이닝', '비스트로', 'restaurant', 'dining'],
  gym: ['헬스', '피트니스', '운동', '필라테스', '요가', 'gym', 'fitness', 'workout'],
  focus: ['사무실', '오피스', '집중', '독서', '공부', '작업', '스터디', 'office', 'focus', 'study'],
  rest: ['휴식', '라운지', '호텔', '힐링', '명상', '릴렉스', '수면', 'lounge', 'relax', 'chill'],
};

export interface FilterablePlaylist {
  title: string;
  category?: string | null;
  business_category?: string | null;
  description?: string | null;
  subtitle?: string | null;
  is_business_only?: boolean;
}

export function matchesHomeFilter(p: FilterablePlaylist, filter: HomeFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'business') return !!p.is_business_only || !!p.business_category;
  const hay = [p.business_category, p.category, p.title, p.subtitle, p.description]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return KEYWORDS[filter].some((k) => hay.includes(k));
}

export function filterForHome<T extends FilterablePlaylist>(list: T[], filter: HomeFilter): T[] {
  return filter === 'all' ? list : list.filter((p) => matchesHomeFilter(p, filter));
}

/** "오후 2시" — 시간대 줄 설명에 쓴다. */
export function hourLabel(d: Date = new Date()): string {
  const h = d.getHours();
  const ampm = h < 12 ? '오전' : '오후';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${ampm} ${h12}시`;
}
