/**
 * adminPeriod.ts — 관리자 통계 기간 선택 (0588).
 *
 * 날짜는 모두 한국 시간(KST) 기준 'YYYY-MM-DD' 문자열이고, 시작·종료일을 둘 다 포함한다.
 * 서버 RPC(admin_period_*)가 같은 규칙으로 자른다.
 */

export type PeriodPreset = 'today' | '7d' | '30d' | '3m' | '6m' | '1y' | 'custom';

export const PERIOD_PRESETS: Array<{ key: Exclude<PeriodPreset, 'custom'>; label: string }> = [
  { key: 'today', label: '오늘' },
  { key: '7d', label: '7일' },
  { key: '30d', label: '30일' },
  { key: '3m', label: '3개월' },
  { key: '6m', label: '6개월' },
  { key: '1y', label: '1년' },
];

/** 서버와 같은 상한. */
export const PERIOD_MAX_DAYS = 801;

export interface PeriodRange {
  from: string;
  to: string;
}

export interface PeriodValue {
  preset: PeriodPreset;
  range: PeriodRange;
}

const DAY_MS = 86_400_000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** KST 기준 오늘 날짜. */
export function kstToday(now: Date = new Date()): string {
  return new Date(now.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
}

function parse(d: string): number {
  return Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
}

function fmt(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function addDays(d: string, n: number): string {
  return fmt(parse(d) + n * DAY_MS);
}

/** 같은 날 m개월 전 (말일 보정: 3/31 - 1개월 = 2/28·29). */
export function addMonths(d: string, m: number): string {
  const y = Number(d.slice(0, 4));
  const mo = Number(d.slice(5, 7)) - 1 + m;
  const day = Number(d.slice(8, 10));
  const last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  return fmt(Date.UTC(y, mo, Math.min(day, last)));
}

/** 양 끝 포함 일수. */
export function daysInRange(r: PeriodRange): number {
  return Math.round((parse(r.to) - parse(r.from)) / DAY_MS) + 1;
}

/**
 * 프리셋 → 기간. 오늘을 포함해 끝난다.
 * 7일 = 오늘 포함 7일, 3개월 = 3개월 전 다음 날부터 오늘까지.
 */
export function presetRange(preset: Exclude<PeriodPreset, 'custom'>, today: string = kstToday()): PeriodRange {
  switch (preset) {
    case 'today': return { from: today, to: today };
    case '7d': return { from: addDays(today, -6), to: today };
    case '30d': return { from: addDays(today, -29), to: today };
    case '3m': return { from: addDays(addMonths(today, -3), 1), to: today };
    case '6m': return { from: addDays(addMonths(today, -6), 1), to: today };
    case '1y': return { from: addDays(addMonths(today, -12), 1), to: today };
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 직접 지정한 기간 검사. 문제없으면 null, 아니면 화면에 보일 문구. */
export function validateRange(r: PeriodRange): string | null {
  if (!DATE_RE.test(r.from) || !DATE_RE.test(r.to)) return '시작일과 종료일을 모두 골라 주세요.';
  if (r.to < r.from) return '종료일이 시작일보다 빨라요.';
  if (daysInRange(r) > PERIOD_MAX_DAYS) return '기간은 최대 800일까지 볼 수 있어요.';
  return null;
}

export type SeriesBucket = 'day' | 'week' | 'month';

/** 서버 'auto' 와 같은 규칙: 92일 이하 일별, 366일 이하 주별, 그 이상 월별. */
export function bucketFor(r: PeriodRange): SeriesBucket {
  const n = daysInRange(r);
  if (n <= 92) return 'day';
  if (n <= 366) return 'week';
  return 'month';
}

export const BUCKET_LABEL: Record<SeriesBucket, string> = { day: '일별', week: '주별', month: '월별' };

/** 차트 x축 라벨. */
export function bucketTick(d: string, bucket: SeriesBucket): string {
  const m = Number(d.slice(5, 7));
  const day = Number(d.slice(8, 10));
  if (bucket === 'month') return `${d.slice(2, 4)}.${String(m).padStart(2, '0')}`;
  return `${m}/${day}`;
}

/** '2026.10.01 ~ 2026.12.31' (하루면 한 날짜만). */
export function rangeLabel(r: PeriodRange): string {
  const f = (d: string) => d.replaceAll('-', '.');
  return r.from === r.to ? f(r.from) : `${f(r.from)} ~ ${f(r.to)}`;
}

/** 직전 기간 대비 증감률(%). 직전이 0이면 null. */
export function changePct(cur: number, prev: number): number | null {
  if (!prev) return null;
  return Math.round(((cur - prev) / prev) * 1000) / 10;
}

export function initialPeriod(preset: Exclude<PeriodPreset, 'custom'> = '7d', today: string = kstToday()): PeriodValue {
  return { preset, range: presetRange(preset, today) };
}
