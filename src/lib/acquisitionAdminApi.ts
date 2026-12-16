/**
 * 관리자 유입·전환 퍼널 — supabase/migrations/0580_acquisition_funnel.sql 의 admin RPC.
 * 두 RPC 모두 users.role='admin' 만 허용(기존 관리자 권한과 동일).
 */
import { supabase } from '@/lib/supabase';
import { acqChannelLabel } from '@/lib/acquisition';

export interface FunnelRow {
  channel: string;
  visitors: number;
  visits: number;
  signups: number;
  /** 이 기간 가입 완료자 중 지금까지 유료 결제한 회원 수(가입 코호트 전환) */
  signup_paid: number;
  /** 이 기간에 첫 유료 결제를 한 회원 수(가입 시점 최초 유입 채널 기준) */
  first_paid: number;
}

export interface FunnelTotals {
  visitors: number;
  visits: number;
  signups: number;
  paid_count: number;
  paid_amount: number;
  first_paid_members: number;
  trial_started: number;
  failed: number;
  canceled: number;
  refunded: number;
  abandoned: number;
  channel_tracking_since: string | null;
  acq_tracking_since: string | null;
}

export interface FunnelResult {
  rows: FunnelRow[];
  totals: FunnelTotals;
}

export async function fetchAcquisitionFunnel(from: Date, to: Date): Promise<FunnelResult> {
  const { data, error } = await supabase.rpc('admin_acquisition_funnel', {
    p_from: from.toISOString(),
    p_to: to.toISOString(),
  });
  if (error) throw error;
  return data as FunnelResult;
}

export interface MemberAcquisition {
  channel: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  ref_host: string | null;
  landing_path: string | null;
  first_seen_at: string | null;
  signup_completed_at: string | null;
  first_paid_at: string | null;
  paid_count: number;
}

export async function fetchMemberAcquisition(userId: string): Promise<MemberAcquisition | null> {
  const { data, error } = await supabase.rpc('admin_member_acquisition', { p_user_id: userId });
  if (error) throw error;
  return (data ?? null) as MemberAcquisition | null;
}

/** 'unknown'(채널 기록 전 과거 데이터)은 '미확인'. */
export function funnelChannelLabel(key: string): string {
  return key === 'unknown' ? '미확인(기록 전)' : acqChannelLabel(key);
}

/** 0 으로 나누면 null(표시: —). 소수 1자리 %. */
export function rate(num: number, den: number): number | null {
  if (!den) return null;
  return Math.round((num / den) * 1000) / 10;
}
