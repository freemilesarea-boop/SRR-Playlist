import { describe, expect, it } from 'vitest';
import { filterForHome, hourLabel, matchesHomeFilter } from './homeFilters';

const p = (o: Partial<Parameters<typeof matchesHomeFilter>[0]>) => ({ title: '', ...o });

describe('matchesHomeFilter', () => {
  it('전체는 모두 통과', () => {
    expect(matchesHomeFilter(p({ title: '아무거나' }), 'all')).toBe(true);
  });
  it('매장용은 사업자 전용 또는 업종이 있는 것', () => {
    expect(matchesHomeFilter(p({ is_business_only: true }), 'business')).toBe(true);
    expect(matchesHomeFilter(p({ business_category: '카페' }), 'business')).toBe(true);
    expect(matchesHomeFilter(p({ title: '신곡' }), 'business')).toBe(false);
  });
  it('업종 이름으로 분류', () => {
    expect(matchesHomeFilter(p({ business_category: '카페' }), 'cafe')).toBe(true);
    expect(matchesHomeFilter(p({ business_category: '식당' }), 'restaurant')).toBe(true);
    expect(matchesHomeFilter(p({ business_category: '헬스장' }), 'gym')).toBe(true);
    expect(matchesHomeFilter(p({ business_category: '사무실' }), 'focus')).toBe(true);
    expect(matchesHomeFilter(p({ business_category: '라운지' }), 'rest')).toBe(true);
    expect(matchesHomeFilter(p({ business_category: '헬스장' }), 'cafe')).toBe(false);
  });
  it('제목·설명 낱말도 본다 (대소문자 무시)', () => {
    expect(matchesHomeFilter(p({ title: 'Morning Coffee' }), 'cafe')).toBe(true);
    expect(matchesHomeFilter(p({ title: 'x', description: '조용한 독서용' }), 'focus')).toBe(true);
  });
  it('filterForHome 은 순서를 지킨다', () => {
    const list = [p({ title: '카페 A' }), p({ title: '헬스 B' }), p({ title: '카페 C' })];
    expect(filterForHome(list, 'cafe').map((x) => x.title)).toEqual(['카페 A', '카페 C']);
    expect(filterForHome(list, 'all')).toBe(list);
  });
});

describe('hourLabel', () => {
  it('오전/오후 12시간제', () => {
    expect(hourLabel(new Date(2026, 0, 1, 0))).toBe('오전 12시');
    expect(hourLabel(new Date(2026, 0, 1, 9))).toBe('오전 9시');
    expect(hourLabel(new Date(2026, 0, 1, 12))).toBe('오후 12시');
    expect(hourLabel(new Date(2026, 0, 1, 14))).toBe('오후 2시');
  });
});
