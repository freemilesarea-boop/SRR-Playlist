import { describe, expect, it } from 'vitest';
import {
  addMonths, bucketFor, bucketTick, changePct, daysInRange, kstToday, presetRange, rangeLabel, validateRange,
} from './adminPeriod';

describe('adminPeriod', () => {
  it('kstToday는 한국 시간 날짜', () => {
    expect(kstToday(new Date('2026-12-31T15:30:00Z'))).toBe('2027-01-01');
    expect(kstToday(new Date('2026-12-31T14:59:00Z'))).toBe('2026-12-31');
  });

  it('프리셋은 오늘을 포함해 끝난다', () => {
    const t = '2027-01-02';
    expect(presetRange('today', t)).toEqual({ from: t, to: t });
    expect(presetRange('7d', t)).toEqual({ from: '2026-12-27', to: t });
    expect(daysInRange(presetRange('7d', t))).toBe(7);
    expect(daysInRange(presetRange('30d', t))).toBe(30);
    expect(presetRange('3m', t)).toEqual({ from: '2026-10-03', to: t });
    expect(presetRange('6m', t)).toEqual({ from: '2026-07-03', to: t });
    expect(presetRange('1y', t)).toEqual({ from: '2026-01-03', to: t });
  });

  it('addMonths는 말일을 보정한다', () => {
    expect(addMonths('2026-03-31', -1)).toBe('2026-02-28');
    expect(addMonths('2028-03-31', -1)).toBe('2028-02-29');
  });

  it('직접 지정 기간 검사', () => {
    expect(validateRange({ from: '2026-10-01', to: '2026-12-31' })).toBeNull();
    expect(validateRange({ from: '', to: '2026-12-31' })).toMatch(/골라/);
    expect(validateRange({ from: '2026-12-31', to: '2026-10-01' })).toMatch(/빨라/);
    expect(validateRange({ from: '2024-01-01', to: '2026-12-31' })).toMatch(/800/);
  });

  it('기간 길이에 따라 일/주/월 단위', () => {
    expect(bucketFor(presetRange('3m', '2027-01-02'))).toBe('day');
    expect(bucketFor(presetRange('1y', '2027-01-02'))).toBe('week');
    expect(bucketFor({ from: '2025-01-01', to: '2026-12-31' })).toBe('month');
    expect(bucketTick('2026-12-07', 'day')).toBe('12/7');
    expect(bucketTick('2026-12-01', 'month')).toBe('26.12');
  });

  it('라벨과 증감률', () => {
    expect(rangeLabel({ from: '2026-12-31', to: '2026-12-31' })).toBe('2026.12.31');
    expect(rangeLabel({ from: '2026-10-01', to: '2026-12-31' })).toBe('2026.10.01 ~ 2026.12.31');
    expect(changePct(150, 100)).toBe(50);
    expect(changePct(5, 0)).toBeNull();
    expect(changePct(2, 3)).toBe(-33.3);
  });
});
