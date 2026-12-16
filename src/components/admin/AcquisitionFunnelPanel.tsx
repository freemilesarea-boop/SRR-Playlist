import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  fetchAcquisitionFunnel, funnelChannelLabel, rate, type FunnelResult,
} from '@/lib/acquisitionAdminApi';
import { classifyAdminError, type AdminError } from '@/lib/adminErrors';
import AdminErrorState from './AdminErrorState';

const PRESETS = [
  { key: '7', label: '최근 7일', days: 7 },
  { key: '30', label: '최근 30일', days: 30 },
  { key: '90', label: '최근 90일', days: 90 },
] as const;

const fmt = (n: number) => (n ?? 0).toLocaleString('ko-KR');
const pct = (v: number | null) => (v == null ? '—' : `${v}%`);
const dateInput = (d: Date) => {
  const k = new Date(d.getTime() + 9 * 3600 * 1000); // KST 날짜
  return k.toISOString().slice(0, 10);
};
const kstStart = (s: string) => new Date(`${s}T00:00:00+09:00`);

/** 관리자 — 기간·채널별 방문자/방문, 가입 완료, 첫 유료 결제, 전환율. */
export default function AcquisitionFunnelPanel() {
  const today = useMemo(() => new Date(), []);
  const [fromStr, setFromStr] = useState(() => dateInput(new Date(today.getTime() - 29 * 86400000)));
  const [toStr, setToStr] = useState(() => dateInput(today));
  const [data, setData] = useState<FunnelResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<AdminError | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const from = kstStart(fromStr);
      const to = new Date(kstStart(toStr).getTime() + 86400000); // 종료일 포함
      setData(await fetchAcquisitionFunnel(from, to));
    } catch (e) {
      setError(classifyAdminError(e));
    } finally {
      setLoading(false);
    }
  }, [fromStr, toStr]);

  useEffect(() => { void load(); }, [load]);

  function preset(days: number) {
    const now = new Date();
    setFromStr(dateInput(new Date(now.getTime() - (days - 1) * 86400000)));
    setToStr(dateInput(now));
  }

  if (error) return <AdminErrorState error={error} onRetry={load} />;

  const t = data?.totals;
  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-lg font-bold tracking-tight">유입·전환</h2>
        <p className="text-xs text-ink-mute">
          채널별 방문 → 가입 완료 → 첫 유료 결제. 가입·결제는 <b>가입 시점의 최초 유입</b> 기준이고, 방문은 그 방문의 진입 채널 기준이에요.
        </p>
      </div>

      <div className="flex flex-wrap items-end gap-2">
        {PRESETS.map((p) => (
          <button key={p.key} type="button" onClick={() => preset(p.days)} className="btn-ghost text-xs">
            {p.label}
          </button>
        ))}
        <label className="text-[11px] text-ink-mute">
          시작
          <input type="date" value={fromStr} max={toStr} onChange={(e) => setFromStr(e.target.value)} className="input ml-1 py-1 text-xs" />
        </label>
        <label className="text-[11px] text-ink-mute">
          종료
          <input type="date" value={toStr} min={fromStr} onChange={(e) => setToStr(e.target.value)} className="input ml-1 py-1 text-xs" />
        </label>
      </div>

      {loading || !data || !t ? (
        <div className="p-6 text-sm text-ink-mute">불러오는 중…</div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Card label="방문자" value={fmt(t.visitors)} sub={`방문 ${fmt(t.visits)}회`} />
            <Card label="신규 가입 완료" value={`${fmt(t.signups)}명`} sub={`방문자 대비 ${pct(rate(t.signups, t.visitors))}`} />
            <Card label="첫 유료 결제" value={`${fmt(t.first_paid_members)}명`} sub={`결제 ${fmt(t.paid_count)}건 · ₩${fmt(t.paid_amount)}`} highlight />
            <Card label="무료 체험 시작" value={`${fmt(t.trial_started)}명`} sub="결제 아님(별도 표시)" />
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Card label="결제 실패" value={`${fmt(t.failed)}건`} />
            <Card label="결제 취소" value={`${fmt(t.canceled)}건`} />
            <Card label="환불" value={`${fmt(t.refunded)}건`} />
            <Card label="결제창 이탈(미완료)" value={`${fmt(t.abandoned)}건`} />
          </div>

          <div className="overflow-hidden rounded-2xl bg-bg-card ring-1 ring-line/10">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-line/10 text-[11px] uppercase tracking-wider text-ink-dim">
                    <th className="px-3 py-2.5 text-left">채널</th>
                    <th className="px-3 py-2.5 text-right">방문자</th>
                    <th className="px-3 py-2.5 text-right">방문</th>
                    <th className="px-3 py-2.5 text-right">가입 완료</th>
                    <th className="px-3 py-2.5 text-right">가입 전환율</th>
                    <th className="px-3 py-2.5 text-right">첫 유료 결제</th>
                    <th className="px-3 py-2.5 text-right" title="이 기간 가입자 중 지금까지 유료 결제한 비율">가입→유료</th>
                  </tr>
                </thead>
                <tbody>
                  {data.rows.length === 0 ? (
                    <tr><td colSpan={7} className="px-3 py-8 text-center text-xs text-ink-mute">기록 없음</td></tr>
                  ) : data.rows.map((r) => (
                    <tr key={r.channel} className="border-b border-line/5">
                      <td className="px-3 py-2">{funnelChannelLabel(r.channel)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(r.visitors)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(r.visits)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(r.signups)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{pct(rate(r.signups, r.visitors))}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(r.first_paid)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{pct(rate(r.signup_paid, r.signups))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <ul className="space-y-1 text-[11px] text-ink-dim">
            <li>· 미확인(기록 전): 채널 추적을 시작하기 전 방문·가입이라 출처를 알 수 없어요. 추정해서 채우지 않습니다.</li>
            <li>· 직접·미확인: 리퍼러·UTM 이 없는 유입(주소 직접 입력, 앱, 메신저 링크 등).</li>
            <li>· 기사·네이버 카페 배너는 UTM 태그가 붙은 링크로 들어온 경우만 집계해요. 태그 없는 카페·언론사 유입은 ‘기타 사이트’로 잡혀요.</li>
            <li>· 결제 건수는 실제 승인된 결제(환불된 건 포함, 0원 제외). 본사·가맹점(엔터프라이즈) 청구는 포함하지 않아요.</li>
            <li>· 과거 가입자의 가입 완료 시각은 계정 생성 시각으로 근사했어요.</li>
            {t.channel_tracking_since && <li>· 방문 채널 기록 시작: {new Date(t.channel_tracking_since).toLocaleString('ko-KR')}</li>}
          </ul>
        </>
      )}
    </div>
  );
}

function Card({ label, value, sub, highlight }: { label: string; value: string; sub?: string; highlight?: boolean }) {
  return (
    <div className={`rounded-2xl p-3 ring-1 ${highlight ? 'bg-accent/10 ring-accent/30' : 'bg-bg-card ring-line/10'}`}>
      <p className="text-[11px] text-ink-mute">{label}</p>
      <p className="mt-1 text-lg font-bold tabular-nums">{value}</p>
      {sub && <p className="mt-0.5 text-[11px] text-ink-dim">{sub}</p>}
    </div>
  );
}
