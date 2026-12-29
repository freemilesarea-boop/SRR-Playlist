import { describe, expect, it } from 'vitest';
import { cardChangeWindow, CARD_CHANGE_WINDOW_DAYS } from './cardChange';

const DAY = 24 * 60 * 60 * 1000;

describe('cardChangeWindow', () => {
  const end = '2027-01-20T03:00:00.000Z';
  const endMs = new Date(end).getTime();

  it('결제일 3일 전보다 이르면 막는다', () => {
    const w = cardChangeWindow(end, new Date(endMs - CARD_CHANGE_WINDOW_DAYS * DAY - 1000));
    expect(w.allowed).toBe(false);
    expect(w.overdue).toBe(false);
    expect(w.availableFrom?.getTime()).toBe(endMs - 3 * DAY);
  });

  it('결제일 3일 전부터 허용한다', () => {
    expect(cardChangeWindow(end, new Date(endMs - 3 * DAY)).allowed).toBe(true);
    expect(cardChangeWindow(end, new Date(endMs - DAY)).allowed).toBe(true);
  });

  it('결제일이 지나면(결제 실패) 허용하고 overdue 로 표시한다', () => {
    const w = cardChangeWindow(end, new Date(endMs + 5 * DAY));
    expect(w.allowed).toBe(true);
    expect(w.overdue).toBe(true);
  });

  it('결제일을 모르면 허용한다', () => {
    expect(cardChangeWindow(null).allowed).toBe(true);
    expect(cardChangeWindow('not-a-date').allowed).toBe(true);
  });
});
