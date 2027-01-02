import { useEffect, useRef, useState } from 'react';
import {
  Users,
  Eye,
  Headphones,
  TrendingUp,
  CreditCard,
  CalendarDays,
  Wallet,
  RefreshCw,
} from 'lucide-react';
import {
  AreaChart,
  Area,
  BarChart,
  Bar,
  PieChart,
  Pie,
  Cell,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import LiveStreamMonitor from './LiveStreamMonitor';
import {
  fetchDashboardStats,
  recomputeDailyMetrics,
  type DashboardStats,
  type TopTrack,
  type TopPlaylist,
} from '@/lib/adminApi';
import {
  fetchPeriodStats,
  fetchPeriodSeries,
  fetchPeriodTopTracks,
  fetchPeriodTopPlaylists,
  type PeriodStats,
  type PeriodSeriesPoint,
} from '@/lib/adminPeriodApi';
import {
  BUCKET_LABEL, bucketFor, bucketTick, changePct, initialPeriod, rangeLabel, type PeriodValue,
} from '@/lib/adminPeriod';
import PeriodPicker from './ui/PeriodPicker';
import { classifyAdminError, type AdminError } from '@/lib/adminErrors';
import AdminErrorState from './AdminErrorState';
import { toast } from '@/store/toastStore';
import { friendlyError } from '@/lib/errorMessages';

const KRW = (n: number) => `₩${n.toLocaleString('ko-KR')}`;
const NUM = (n: number) => n.toLocaleString('ko-KR');

export default function Dashboard() {
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [period, setPeriod] = useState<PeriodValue>(() => initialPeriod('7d'));
  const [pstats, setPstats] = useState<PeriodStats | null>(null);
  const [series, setSeries] = useState<PeriodSeriesPoint[]>([]);
  const [periodLoading, setPeriodLoading] = useState(false);
  const [topTracks, setTopTracks] = useState<TopTrack[]>([]);
  const [topPlaylists, setTopPlaylists] = useState<TopPlaylist[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<AdminError | null>(null);

  const bucket = bucketFor(period.range);
  const reqSeq = useRef(0);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      setStats(await fetchDashboardStats());
      await loadPeriod(period);
    } catch (e) {
      setError(classifyAdminError(e));
    } finally {
      setLoading(false);
    }
  }

  /** 기간 바뀔 때마다. 늦게 온 이전 응답이 새 기간 화면을 덮지 않게 순번으로 거른다. */
  async function loadPeriod(p: PeriodValue) {
    const seq = ++reqSeq.current;
    setPeriodLoading(true);
    try {
      const [ps, ser, tt, tp] = await Promise.all([
        fetchPeriodStats(p.range),
        fetchPeriodSeries(p.range, bucketFor(p.range)),
        fetchPeriodTopTracks(p.range, 10),
        fetchPeriodTopPlaylists(p.range, 10),
      ]);
      if (seq !== reqSeq.current) return;
      setPstats(ps);
      setSeries(ser);
      setTopTracks(tt);
      setTopPlaylists(tp);
    } finally {
      if (seq === reqSeq.current) setPeriodLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function changePeriod(p: PeriodValue) {
    setPeriod(p);
    loadPeriod(p).catch((e) => toast.error(friendlyError(e, '기간 통계를 불러오지 못했어요')));
  }

  async function refreshToday() {
    setRefreshing(true);
    try {
      await recomputeDailyMetrics();
      await load();
      toast.success('오늘 집계를 갱신했어요.');
    } catch (e) {
      toast.error(friendlyError(e, '갱신 실패'));
    } finally {
      setRefreshing(false);
    }
  }

  if (error) return <AdminErrorState error={error} onRetry={load} />;
  if (loading || !stats || !pstats) {
    return <div className="p-6 text-sm text-ink-mute">대시보드 불러오는 중…</div>;
  }

  const planData = [
    { name: '무료', value: stats.free_users, color: '#737373' },
    { name: '일반', value: stats.personal_users, color: '#a78bfa' },
    { name: '사업자', value: stats.business_users, color: '#10b981' },
  ];

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-bold tracking-tight">대시보드</h2>
          <p className="text-xs text-ink-mute">기간을 골라 핵심 지표를 봐요 (한국 시간 기준)</p>
        </div>
        <button
          onClick={refreshToday}
          disabled={refreshing}
          className="inline-flex items-center gap-1 rounded-full bg-bg-card px-3 py-1.5 text-xs hover:bg-bg-hover"
        >
          <RefreshCw size={12} className={refreshing ? 'animate-spin' : ''} />
          오늘 집계 새로고침
        </button>
      </div>

      {/* 실시간 스트리밍 모니터 (앱/웹 공용) */}
      <LiveStreamMonitor />

      {/* 기간 선택 */}
      <PeriodPicker value={period} onChange={changePeriod} disabled={periodLoading} />

      {/* 기간 지표 — 직전 같은 길이 기간 대비 증감 */}
      <div className={`space-y-2 ${periodLoading ? 'opacity-60' : ''}`} aria-busy={periodLoading}>
        <p className="text-[11px] text-ink-dim">
          {rangeLabel(period.range)} · {pstats.days}일 · 비교: 직전 {pstats.days}일
          ({rangeLabel({ from: pstats.previous_from, to: pstats.previous_to })})
        </p>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
          <MetricCard
            label="방문"
            value={NUM(pstats.current.visitors)}
            sub={`고유 ${NUM(pstats.current.unique_visitors)}`}
            delta={changePct(pstats.current.visitors, pstats.previous.visitors)}
            icon={<Eye size={16} />}
            tone="violet"
          />
          <MetricCard
            label="이용 회원"
            value={NUM(pstats.current.active_users)}
            sub="로그인 후 방문·재생"
            delta={changePct(pstats.current.active_users, pstats.previous.active_users)}
            icon={<Users size={16} />}
            tone="violet"
          />
          <MetricCard
            label="스트리밍"
            value={NUM(pstats.current.streams)}
            sub="30초+"
            delta={changePct(pstats.current.streams, pstats.previous.streams)}
            icon={<Headphones size={16} />}
            tone="sky"
          />
          <MetricCard
            label="신규 가입"
            value={NUM(pstats.current.new_users)}
            delta={changePct(pstats.current.new_users, pstats.previous.new_users)}
            icon={<Users size={16} />}
            tone="rose"
          />
          <MetricCard
            label="매출"
            value={KRW(pstats.current.revenue)}
            sub="개인·매장 결제 (환불 제외)"
            delta={changePct(pstats.current.revenue, pstats.previous.revenue)}
            icon={<Wallet size={16} />}
            tone="emerald"
          />
          <MetricCard
            label="결제"
            value={`${NUM(pstats.current.paid_orders)}건`}
            sub={`결제 회원 ${NUM(pstats.current.payers)}명`}
            delta={changePct(pstats.current.paid_orders, pstats.previous.paid_orders)}
            icon={<CreditCard size={16} />}
            tone="emerald"
          />
          <MetricCard
            label="기업 매출"
            value={KRW(pstats.current.enterprise_revenue)}
            sub="프랜차이즈 결제"
            delta={changePct(pstats.current.enterprise_revenue, pstats.previous.enterprise_revenue)}
            icon={<TrendingUp size={16} />}
            tone="emerald"
          />
          <MetricCard
            label="합계 매출"
            value={KRW(pstats.current.revenue + pstats.current.enterprise_revenue)}
            delta={changePct(
              pstats.current.revenue + pstats.current.enterprise_revenue,
              pstats.previous.revenue + pstats.previous.enterprise_revenue,
            )}
            icon={<CalendarDays size={16} />}
            tone="emerald"
          />
        </div>

        {/* 현재 상태 (기간과 무관) */}
        <p className="pt-2 text-[11px] text-ink-dim">지금 기준</p>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
          <MetricCard
            label="활성 구독자"
            value={NUM(stats.active_subscribers)}
            sub={`전체 ${NUM(stats.total_users)}`}
            icon={<CreditCard size={16} />}
            tone="violet"
          />
          <MetricCard
            label="대기 신청"
            value={NUM(stats.pending_subscriptions)}
            icon={<RefreshCw size={16} />}
            tone="yellow"
          />
          <MetricCard
            label="누적 매출"
            value={KRW(stats.total_revenue)}
            sub="개인·매장 결제"
            icon={<Wallet size={16} />}
            tone="emerald"
          />
        </div>
      </div>

      {/* 차트 그리드 */}
      <div className="grid gap-4 lg:grid-cols-2">
        <ChartPanel title={`${BUCKET_LABEL[bucket]} 방문`}>
          <ResponsiveContainer width="100%" height={200}>
            <AreaChart data={series}>
              <defs>
                <linearGradient id="vgrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#a78bfa" stopOpacity={0.5} />
                  <stop offset="100%" stopColor="#a78bfa" stopOpacity={0} />
                </linearGradient>
              </defs>
              <XAxis dataKey="bucket_start" tickFormatter={(d: string) => bucketTick(d, bucket)} tick={{ fontSize: 10, fill: '#737373' }} axisLine={false} tickLine={false} minTickGap={12} />
              <YAxis tick={{ fontSize: 10, fill: '#737373' }} axisLine={false} tickLine={false} width={28} />
              <Tooltip
                contentStyle={{
                  background: '#181818',
                  border: '1px solid rgba(255,255,255,0.1)',
                  borderRadius: 8,
                  fontSize: 11,
                }}
                labelFormatter={(d: string) => tooltipLabel(d, bucket)}
              />
              <Area type="monotone" dataKey="visitors" stroke="#a78bfa" strokeWidth={2} fill="url(#vgrad)" />
            </AreaChart>
          </ResponsiveContainer>
        </ChartPanel>

        <ChartPanel title={`${BUCKET_LABEL[bucket]} 스트리밍`}>
          <ResponsiveContainer width="100%" height={200}>
            <BarChart data={series}>
              <XAxis dataKey="bucket_start" tickFormatter={(d: string) => bucketTick(d, bucket)} tick={{ fontSize: 10, fill: '#737373' }} axisLine={false} tickLine={false} minTickGap={12} />
              <YAxis tick={{ fontSize: 10, fill: '#737373' }} axisLine={false} tickLine={false} width={28} />
              <Tooltip
                contentStyle={{
                  background: '#181818',
                  border: '1px solid rgba(255,255,255,0.1)',
                  borderRadius: 8,
                  fontSize: 11,
                }}
                labelFormatter={(d: string) => tooltipLabel(d, bucket)}
              />
              <Bar dataKey="streams" fill="#10b981" radius={[6, 6, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </ChartPanel>

        <ChartPanel title={`${BUCKET_LABEL[bucket]} 매출 (개인·매장)`}>
          <ResponsiveContainer width="100%" height={200}>
            <AreaChart data={series}>
              <defs>
                <linearGradient id="rgrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#fbbf24" stopOpacity={0.5} />
                  <stop offset="100%" stopColor="#fbbf24" stopOpacity={0} />
                </linearGradient>
              </defs>
              <XAxis dataKey="bucket_start" tickFormatter={(d: string) => bucketTick(d, bucket)} tick={{ fontSize: 10, fill: '#737373' }} axisLine={false} tickLine={false} minTickGap={12} />
              <YAxis
                tick={{ fontSize: 10, fill: '#737373' }}
                axisLine={false}
                tickLine={false}
                width={48}
                tickFormatter={(v) => `${(v / 1000).toFixed(0)}k`}
              />
              <Tooltip
                contentStyle={{
                  background: '#181818',
                  border: '1px solid rgba(255,255,255,0.1)',
                  borderRadius: 8,
                  fontSize: 11,
                }}
                formatter={(v: number) => KRW(v)}
                labelFormatter={(d: string) => tooltipLabel(d, bucket)}
              />
              <Area type="monotone" dataKey="revenue" stroke="#fbbf24" strokeWidth={2} fill="url(#rgrad)" />
            </AreaChart>
          </ResponsiveContainer>
        </ChartPanel>

        <ChartPanel title="플랜별 구독자 (지금 기준)">
          <div className="flex items-center gap-4">
            <ResponsiveContainer width="55%" height={180}>
              <PieChart>
                <Pie
                  data={planData}
                  innerRadius={42}
                  outerRadius={70}
                  paddingAngle={3}
                  dataKey="value"
                >
                  {planData.map((entry) => (
                    <Cell key={entry.name} fill={entry.color} stroke="none" />
                  ))}
                </Pie>
                <Tooltip
                  contentStyle={{
                    background: '#181818',
                    border: '1px solid rgba(255,255,255,0.1)',
                    borderRadius: 8,
                    fontSize: 11,
                  }}
                />
              </PieChart>
            </ResponsiveContainer>
            <ul className="space-y-1.5 text-xs">
              {planData.map((p) => (
                <li key={p.name} className="flex items-center gap-2">
                  <span
                    className="inline-block h-2.5 w-2.5 rounded-full"
                    style={{ background: p.color }}
                  />
                  <span className="text-ink-mute">{p.name}</span>
                  <span className="font-bold tabular-nums">{NUM(p.value)}</span>
                </li>
              ))}
            </ul>
          </div>
        </ChartPanel>
      </div>

      {/* Top tables */}
      <div className="grid gap-4 lg:grid-cols-2">
        <TopTable title={`인기 곡 TOP 10 · ${rangeLabel(period.range)}`}>
          {topTracks.length === 0 ? (
            <EmptyTable text="이 기간에 재생된 곡이 없어요" />
          ) : (
            topTracks.map((t, i) => (
              <div
                key={t.track_id}
                className="flex items-center justify-between gap-3 border-t border-line/10 px-3 py-2 first:border-t-0"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <span className="w-6 text-right text-xs text-ink-dim">{i + 1}</span>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{t.title}</p>
                    <p className="truncate text-xs text-ink-mute">{t.artist ?? '—'}</p>
                  </div>
                </div>
                <div className="shrink-0 text-right">
                  <p className="text-sm font-bold tabular-nums">{NUM(Number(t.plays))}</p>
                  <p className="text-[10px] text-ink-dim">완료 {NUM(Number(t.completes))}</p>
                </div>
              </div>
            ))
          )}
        </TopTable>

        <TopTable title={`인기 플레이리스트 TOP 10 · ${rangeLabel(period.range)}`}>
          {topPlaylists.length === 0 ? (
            <EmptyTable text="이 기간에 재생된 플레이리스트가 없어요" />
          ) : (
            topPlaylists.map((p, i) => (
              <div
                key={p.playlist_id}
                className="flex items-center justify-between gap-3 border-t border-line/10 px-3 py-2 first:border-t-0"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <span className="w-6 text-right text-xs text-ink-dim">{i + 1}</span>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{p.title}</p>
                    <p className="truncate text-xs text-ink-mute">{p.category}</p>
                  </div>
                </div>
                <p className="text-sm font-bold tabular-nums">{NUM(Number(p.plays))}</p>
              </div>
            ))
          )}
        </TopTable>
      </div>
    </div>
  );
}

function tooltipLabel(d: string, bucket: 'day' | 'week' | 'month'): string {
  if (bucket === 'week') return `${d.replaceAll('-', '.')} 주`;
  if (bucket === 'month') return `${d.slice(0, 7).replace('-', '.')}월`;
  return d.replaceAll('-', '.');
}

const TONE: Record<string, string> = {
  violet: 'from-violet-500/15 to-bg-card ring-violet-400/20 text-violet-300',
  sky: 'from-sky-500/15 to-bg-card ring-sky-400/50 text-sky-300',
  emerald: 'from-emerald-500/15 to-bg-card ring-emerald-400/50 text-emerald-300',
  rose: 'from-rose-500/15 to-bg-card ring-rose-400/50 text-rose-300',
  yellow: 'from-yellow-500/15 to-bg-card ring-yellow-400/20 text-yellow-300',
};

function MetricCard({
  label,
  value,
  sub,
  icon,
  tone = 'violet',
  delta,
}: {
  label: string;
  value: string;
  sub?: string;
  /** 직전 기간 대비 증감률(%). undefined 면 표시 안 함, null 이면 '비교 없음'. */
  delta?: number | null;
  icon: React.ReactNode;
  tone?: keyof typeof TONE;
}) {
  return (
    <div className={`rounded-2xl bg-gradient-to-br p-3 ring-1 ${TONE[tone]}`}>
      <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider opacity-80">
        {icon}
        <span>{label}</span>
      </div>
      <p className="mt-2 text-xl font-extrabold tracking-tight text-ink sm:text-2xl">
        {value}
      </p>
      {sub && <p className="mt-0.5 text-[10px] text-ink-dim">{sub}</p>}
      {delta !== undefined && (
        <p
          className={`mt-1 text-[10px] font-semibold tabular-nums ${
            delta == null ? 'text-ink-dim' : delta > 0 ? 'text-emerald-300' : delta < 0 ? 'text-rose-300' : 'text-ink-dim'
          }`}
        >
          {delta == null ? '직전 기간 없음' : `${delta > 0 ? '▲' : delta < 0 ? '▼' : ''} ${Math.abs(delta)}%`}
        </p>
      )}
    </div>
  );
}

function ChartPanel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-2xl bg-bg-card p-4 ring-1 ring-line/10">
      <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-ink-mute">{title}</h3>
      {children}
    </div>
  );
}

function TopTable({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="overflow-hidden rounded-2xl bg-bg-card ring-1 ring-line/10">
      <header className="border-b border-line/10 px-4 py-3">
        <h3 className="text-sm font-bold">{title}</h3>
      </header>
      <div className="max-h-96 overflow-y-auto">{children}</div>
    </div>
  );
}

function EmptyTable({ text }: { text: string }) {
  return <p className="px-3 py-8 text-center text-xs text-ink-mute">{text}</p>;
}
