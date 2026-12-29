/**
 * cardChange.ts — 결제 카드 변경 가능 시점 (0585).
 *
 * PayApp 정기결제는 카드만 바꾸는 기능이 없어 새 카드로 다시 등록해야 하고, 등록 즉시
 * 1회 결제되며 그때부터 1개월이 새로 시작된다. 기간이 많이 남았을 때 바꾸면 남은 날이
 * 사라지므로 다음 결제일 3일 전부터(또는 결제가 밀린 뒤) 만 허용한다.
 * 서버(supabase/functions/_shared/cardChange.ts)와 같은 규칙이다 — 화면은 안내용이고
 * 최종 판단은 서버가 한다.
 */

export const CARD_CHANGE_WINDOW_DAYS = 3;

export interface CardChangeWindow {
  allowed: boolean;
  /** 변경 가능 시작 시각 (결제일 3일 전). 결제일을 모르면 null. */
  availableFrom: Date | null;
  /** 결제일이 지났다(자동결제 실패 등). */
  overdue: boolean;
}

export function cardChangeWindow(
  periodEnd: string | null | undefined,
  now: Date = new Date(),
): CardChangeWindow {
  if (!periodEnd) return { allowed: true, availableFrom: null, overdue: false };
  const end = new Date(periodEnd).getTime();
  if (!Number.isFinite(end)) return { allowed: true, availableFrom: null, overdue: false };
  const from = end - CARD_CHANGE_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  return {
    allowed: now.getTime() >= from,
    availableFrom: new Date(from),
    overdue: now.getTime() >= end,
  };
}

export function fmtKoreanDate(d: Date): string {
  return d.toLocaleDateString('ko-KR', { month: 'long', day: 'numeric' });
}
