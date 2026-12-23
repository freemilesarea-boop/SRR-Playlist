/**
 * reviewAssist — 검수 대기곡 '반려 위험도'(0584 track_review_assist)를 검수 화면용으로 바꾼다.
 *
 * GitHub Actions(scripts/review_assist/score.py)가 3시간마다 대기곡을 채점한다.
 * 근거(2026-12 파일럿, 최근 업로드 3,124곡, 아티스트 묶음 교차검증 AUC 0.79):
 *   · 반려 유력(high) — 업로드의 약 31%, 실제 통과 약 7%
 *   · 확인 필요(mid)  — 약 56%, 실제 통과 약 17%
 *   · 통과 가능(low)  — 약 13%, 실제 통과 약 68%
 * 자동 판정에 쓰기엔 부족해서(좋은 곡의 약 1/3 을 잘못 거름) 참고 표시와 정렬에만 쓴다.
 */
import { supabase } from '@/lib/supabase';
import { formatClock } from '@/lib/segmentQc';

export type ReviewAssistLevel = 'high' | 'mid' | 'low';

export interface ReviewAssistSuspect {
  at: number;
  strong: boolean;
}

export interface ReviewAssistRow {
  track_id: string;
  status: 'ok' | 'error';
  pass_prob: number | null;
  level: ReviewAssistLevel | null;
  suspects: ReviewAssistSuspect[] | null;
  symptoms: string[] | null;
  scored_at: string;
}

export const LEVEL_LABEL: Record<ReviewAssistLevel, string> = {
  high: '반려 유력',
  mid: '확인 필요',
  low: '통과 가능',
};

export const LEVEL_DETAIL: Record<ReviewAssistLevel, string> = {
  high: '과거 비슷한 곡의 약 93%가 음질로 거절됐어요.',
  mid: '과거 비슷한 곡의 약 83%가 음질로 거절됐어요. 의심 구간을 먼저 들어 보세요.',
  low: '과거 비슷한 곡의 약 68%가 통과됐어요. 꼼꼼히 들어 보고 판단하세요.',
};

const SYMPTOM_LABEL: Record<string, string> = {
  late_degradation: '후반 음질 저하',
  noise: '노이즈',
  metallic: '금속성 잡음',
  boomy_bass: '저음 부밍',
  vocal_crack: '보컬 갈라짐',
  distortion: '찢어짐·왜곡',
};

export function symptomLabel(key: string): string {
  return SYMPTOM_LABEL[key] ?? key;
}

export function assistTitle(row: ReviewAssistRow): string {
  if (!row.level) return '';
  const pct = row.pass_prob != null ? ` 예상 통과 가능성 ${Math.round(row.pass_prob * 100)}%.` : '';
  const where = row.suspects?.length ? ` 먼저 들어 볼 구간: ${row.suspects.map((s) => formatClock(s.at)).join(', ')}.` : '';
  return `${LEVEL_DETAIL[row.level]}${pct}${where} (자동 분석 참고용 — 판정은 직접 들어 보고 해 주세요)`;
}

export async function fetchReviewAssist(trackIds: string[]): Promise<Map<string, ReviewAssistRow>> {
  const map = new Map<string, ReviewAssistRow>();
  if (trackIds.length === 0) return map;
  const { data, error } = await supabase.rpc('admin_get_review_assist', { p_track_ids: trackIds });
  if (error) throw error;
  for (const r of (data ?? []) as ReviewAssistRow[]) if (r.status === 'ok') map.set(r.track_id, r);
  return map;
}
