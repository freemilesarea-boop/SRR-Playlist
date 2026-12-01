// @vitest-environment jsdom
/**
 * 사업자 안내방송 만들기 (0574) — 문구 → 음성 만들기 → 미리듣기 → 예약 저장 흐름.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const api = vi.hoisted(() => ({
  list: vi.fn(),
  generate: vi.fn(),
  create: vi.fn(),
  setStatus: vi.fn(),
  remove: vi.fn(),
  update: vi.fn(),
}));

vi.mock('@/lib/api/storeTtsAnnouncementApi', async (orig) => ({
  ...(await orig<typeof import('@/lib/api/storeTtsAnnouncementApi')>()),
  listStoreTtsAnnouncements: api.list,
  generateStoreTtsVoice: api.generate,
  createStoreTtsAnnouncement: api.create,
  setStoreTtsAnnouncementStatus: api.setStatus,
  deleteStoreTtsAnnouncement: api.remove,
  updateStoreTtsAnnouncement: api.update,
}));
vi.mock('@/lib/purchaseGate', () => ({ canShowPurchaseUi: () => true }));
vi.mock('@/store/toastStore', () => ({
  toast: { info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

import StoreAnnouncementsPage from './StoreAnnouncementsPage';

const LIMITS = { max_chars: 200, max_active: 20, max_generations_per_day: 50 };
const TEXT = '오전 10시부터 오후 2시까지 삼겹살 1근에 만원에 할인합니다';
const VOICE = {
  file_path: 'store-tts/u1/abc.mp3',
  file_url: 'https://x/storage/v1/object/public/enterprise-announcements/store-tts/u1/abc.mp3',
  spoken_text: '오전 열 시부터 오후 두 시까지 삼겹살 한 근에 만 원에 할인합니다',
  duration_seconds: 6.2,
};

function renderPage() {
  return render(<MemoryRouter><StoreAnnouncementsPage /></MemoryRouter>);
}

beforeEach(() => {
  api.list.mockResolvedValue({ is_business: true, limits: LIMITS, data: [] });
  api.generate.mockResolvedValue(VOICE);
  api.create.mockResolvedValue({ schedule_id: 's1' });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('StoreAnnouncementsPage', () => {
  it('문구로 음성을 만들고, 읽는 방식을 보여 주고, 예약을 저장한다', async () => {
    renderPage();
    await screen.findByText('아직 만든 안내방송이 없어요.');

    const save = screen.getByRole('button', { name: /저장하고 예약하기/ }) as HTMLButtonElement;
    expect(save.disabled).toBe(true); // 음성 없이는 저장 불가

    fireEvent.change(screen.getByLabelText('1. 안내 문구'), { target: { value: TEXT } });
    fireEvent.click(screen.getByRole('button', { name: /음성 만들기/ }));

    await screen.findByText(VOICE.spoken_text);
    expect(api.generate).toHaveBeenCalledWith(TEXT, 1.0);
    await waitFor(() => expect(save.disabled).toBe(false));

    fireEvent.click(save);
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    expect(api.create.mock.calls[0][0]).toMatchObject({
      text: TEXT,
      title: TEXT,
      voice: VOICE,
      recurrenceRule: 'daily:12:00',
      playMode: 'after_current_track',
      maxPlaysPerDay: 20,
      startsAt: null,
      endsAt: null,
    });
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2)); // 저장 뒤 목록 새로고침
  });

  it('음성을 만든 뒤 문구를 고치면 다시 만들 때까지 저장을 막는다', async () => {
    renderPage();
    await screen.findByText('아직 만든 안내방송이 없어요.');
    const textarea = screen.getByLabelText('1. 안내 문구');
    fireEvent.change(textarea, { target: { value: TEXT } });
    fireEvent.click(screen.getByRole('button', { name: /음성 만들기/ }));
    await screen.findByText(VOICE.spoken_text);

    fireEvent.change(textarea, { target: { value: TEXT + '!' } });
    expect(screen.getByText(/음성을 다시 만들어 주세요/)).toBeTruthy();
    expect((screen.getByRole('button', { name: /저장하고 예약하기/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('사업자 요금제가 아니면 만들기 대신 요금제 안내를 보여 준다', async () => {
    api.list.mockResolvedValue({ is_business: false, limits: LIMITS, data: [] });
    renderPage();
    await screen.findByText('사업자 요금제에서 쓸 수 있어요.');
    expect(screen.queryByLabelText('1. 안내 문구')).toBeNull();
    expect(screen.getByRole('link', { name: '요금제 보기' }).getAttribute('href')).toBe('/subscription');
  });

  it('등록된 안내를 끄고 켤 수 있다', async () => {
    api.list.mockResolvedValue({
      is_business: true, limits: LIMITS,
      data: [{
        schedule_id: 's1', asset_id: 'a1', title: '삼겹살 할인', text: TEXT, spoken_text: VOICE.spoken_text,
        file_path: VOICE.file_path, file_url: VOICE.file_url, duration_seconds: 6.2, status: 'active',
        recurrence_rule: 'daily:10:00-14:00/30', starts_at: null, ends_at: null, play_mode: 'after_current_track',
        max_plays_per_day: 20, created_at: '2026-12-01T00:00:00Z', next_run_at: null, plays_today: 3, last_played_at: null,
      }],
    });
    api.setStatus.mockResolvedValue(undefined);
    renderPage();
    await screen.findByText('삼겹살 할인');
    expect(screen.getByText(/오늘 3번 나감/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /끄기/ }));
    await waitFor(() => expect(api.setStatus).toHaveBeenCalledWith('s1', 'paused'));
  });
});
