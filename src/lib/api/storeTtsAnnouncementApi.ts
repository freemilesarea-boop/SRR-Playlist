/**
 * storeTtsAnnouncementApi — 사업자 직접 안내방송 (글자 → 음성) (0574).
 *
 * 음성 만들기: Edge Function store-tts-generate (MeloTTS 서버 호출 + 저장소 업로드)
 * 등록·목록·일시정지·삭제: store_tts_announcement_* RPC
 * 재생: 기존 매장 안내방송(AnnouncementOverlay) 그대로 — 본인 매장 범위 일정으로 등록된다.
 */
import { supabase } from '@/lib/supabase';
import type { AnnouncementPlayMode } from '@/lib/api/announcementApi';

export type StoreTtsStatus = 'active' | 'paused';

export interface StoreTtsAnnouncement {
  schedule_id: string;
  asset_id: string;
  title: string;
  text: string | null;
  spoken_text: string | null;
  file_path: string;
  file_url: string;
  duration_seconds: number | null;
  status: StoreTtsStatus | 'expired' | 'disabled';
  recurrence_rule: string | null;
  starts_at: string | null;
  ends_at: string | null;
  play_mode: AnnouncementPlayMode;
  max_plays_per_day: number;
  created_at: string;
  next_run_at: string | null;
  plays_today: number;
  last_played_at: string | null;
}

export interface StoreTtsLimits {
  max_chars: number;
  max_active: number;
  max_generations_per_day: number;
}

export interface StoreTtsListResult {
  is_business: boolean;
  limits: StoreTtsLimits;
  data: StoreTtsAnnouncement[];
}

export interface GeneratedVoice {
  file_path: string;
  file_url: string;
  spoken_text: string;
  duration_seconds: number;
}

/** 서버가 돌려준 한국어 안내 문구를 그대로 보여 주기 위한 에러. */
export class StoreTtsError extends Error {
  reason: string;
  constructor(message: string, reason = 'error') {
    super(message);
    this.reason = reason;
  }
}

/** Postgres 예외 메시지(P0001 로 던진 한국어 문구)를 꺼낸다. */
function rpcError(error: { message?: string } | null): StoreTtsError {
  const msg = error?.message ?? '';
  return new StoreTtsError(/[가-힣]/.test(msg) ? msg : '저장하지 못했어요. 잠시 후 다시 시도해 주세요.');
}

export async function generateStoreTtsVoice(text: string, speed = 1.0): Promise<GeneratedVoice> {
  const { data, error } = await supabase.functions.invoke('store-tts-generate', { body: { text, speed } });
  if (error) {
    // 2xx 가 아니면 본문(reason/message)이 error.context(Response) 에 있다.
    const ctx = (error as { context?: Response }).context;
    const body: { reason?: string; message?: string } | null =
      ctx && typeof ctx.json === 'function' ? await ctx.json().catch(() => null) : null;
    throw new StoreTtsError(body?.message ?? '음성을 만들지 못했어요. 잠시 후 다시 시도해 주세요.', body?.reason ?? 'error');
  }
  const res = data as ({ ok: true } & GeneratedVoice) | { ok: false; reason: string; message: string };
  if (!res.ok) throw new StoreTtsError(res.message, res.reason);
  return res;
}

export async function listStoreTtsAnnouncements(): Promise<StoreTtsListResult> {
  const { data, error } = await supabase.rpc('store_tts_announcement_list');
  if (error) throw rpcError(error);
  return data as StoreTtsListResult;
}

export interface CreateStoreTtsInput {
  title: string;
  text: string;
  voice: GeneratedVoice;
  recurrenceRule: string;
  playMode: AnnouncementPlayMode;
  maxPlaysPerDay: number;
  startsAt?: string | null;
  endsAt?: string | null;
}

export async function createStoreTtsAnnouncement(input: CreateStoreTtsInput): Promise<{ schedule_id: string }> {
  const { data, error } = await supabase.rpc('store_tts_announcement_create', {
    p_title: input.title,
    p_text: input.text,
    p_spoken_text: input.voice.spoken_text,
    p_file_path: input.voice.file_path,
    p_file_url: input.voice.file_url,
    p_duration_seconds: input.voice.duration_seconds,
    p_recurrence_rule: input.recurrenceRule,
    p_play_mode: input.playMode,
    p_max_plays_per_day: input.maxPlaysPerDay,
    p_starts_at: input.startsAt ?? null,
    p_ends_at: input.endsAt ?? null,
  });
  if (error) throw rpcError(error);
  return data as { schedule_id: string };
}

export interface UpdateStoreTtsInput {
  scheduleId: string;
  title: string;
  recurrenceRule: string;
  playMode: AnnouncementPlayMode;
  maxPlaysPerDay: number;
  startsAt?: string | null;
  endsAt?: string | null;
}

export async function updateStoreTtsAnnouncement(input: UpdateStoreTtsInput): Promise<void> {
  const { error } = await supabase.rpc('store_tts_announcement_update', {
    p_schedule_id: input.scheduleId,
    p_title: input.title,
    p_recurrence_rule: input.recurrenceRule,
    p_play_mode: input.playMode,
    p_max_plays_per_day: input.maxPlaysPerDay,
    p_starts_at: input.startsAt ?? null,
    p_ends_at: input.endsAt ?? null,
  });
  if (error) throw rpcError(error);
}

export async function setStoreTtsAnnouncementStatus(scheduleId: string, status: StoreTtsStatus): Promise<void> {
  const { error } = await supabase.rpc('store_tts_announcement_set_status', {
    p_schedule_id: scheduleId, p_status: status,
  });
  if (error) throw rpcError(error);
}

export async function deleteStoreTtsAnnouncement(scheduleId: string): Promise<void> {
  const { error } = await supabase.rpc('store_tts_announcement_delete', { p_schedule_id: scheduleId });
  if (error) throw rpcError(error);
}

/** 'YYYY-MM-DD' (한국 날짜) → 그날 0시/23:59:59 KST 의 ISO. 비어 있으면 null. */
export function kstDayStart(date: string): string | null {
  return date ? new Date(`${date}T00:00:00+09:00`).toISOString() : null;
}
export function kstDayEnd(date: string): string | null {
  return date ? new Date(`${date}T23:59:59+09:00`).toISOString() : null;
}
/** ISO → 'YYYY-MM-DD' (한국 날짜). */
export function toKstDate(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(new Date(iso).getTime() + 9 * 3600_000);
  return d.toISOString().slice(0, 10);
}
