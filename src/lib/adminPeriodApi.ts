/**
 * adminPeriodApi.ts — 관리자 대시보드 기간 통계 RPC (0588).
 * 기간은 KST 'YYYY-MM-DD', 양 끝 포함.
 */
import { supabase } from './supabase';
import type { TopPlaylist, TopTrack } from './adminApi';
import type { PeriodRange, SeriesBucket } from './adminPeriod';

export interface PeriodTotals {
  visitors: number;
  unique_visitors: number;
  active_users: number;
  streams: number;
  new_users: number;
  revenue: number;
  paid_orders: number;
  payers: number;
  enterprise_revenue: number;
}

export interface PeriodStats {
  from: string;
  to: string;
  days: number;
  current: PeriodTotals;
  previous: PeriodTotals;
  previous_from: string;
  previous_to: string;
}

export interface PeriodSeriesPoint {
  bucket_start: string;
  visitors: number;
  unique_visitors: number;
  streams: number;
  new_users: number;
  revenue: number;
}

export async function fetchPeriodStats(r: PeriodRange): Promise<PeriodStats> {
  const { data, error } = await supabase.rpc('admin_period_stats', { p_from: r.from, p_to: r.to });
  if (error) throw error;
  return data as PeriodStats;
}

export async function fetchPeriodSeries(r: PeriodRange, bucket: SeriesBucket): Promise<PeriodSeriesPoint[]> {
  const { data, error } = await supabase.rpc('admin_period_series', {
    p_from: r.from, p_to: r.to, p_bucket: bucket,
  });
  if (error) throw error;
  return ((data ?? []) as PeriodSeriesPoint[]).map((p) => ({
    ...p,
    visitors: Number(p.visitors),
    unique_visitors: Number(p.unique_visitors),
    streams: Number(p.streams),
    new_users: Number(p.new_users),
    revenue: Number(p.revenue),
  }));
}

export async function fetchPeriodTopTracks(r: PeriodRange, limit = 10): Promise<TopTrack[]> {
  const { data, error } = await supabase.rpc('admin_period_top_tracks', { p_from: r.from, p_to: r.to, p_limit: limit });
  if (error) throw error;
  return (data ?? []) as TopTrack[];
}

export async function fetchPeriodTopPlaylists(r: PeriodRange, limit = 10): Promise<TopPlaylist[]> {
  const { data, error } = await supabase.rpc('admin_period_top_playlists', { p_from: r.from, p_to: r.to, p_limit: limit });
  if (error) throw error;
  return (data ?? []) as TopPlaylist[];
}
