import { useEffect, useState } from 'react';
import { Check, X, ArrowLeft, Mail, Clock, Sparkles, Store, Music, AlertTriangle, CreditCard } from 'lucide-react';
import { Link } from 'react-router-dom';
import { openExternalUrl } from '@/lib/externalNav';
import { canShowPurchaseUi } from '@/lib/purchaseGate';
import { useAuthStore } from '@/store/authStore';
import { supabase } from '@/lib/supabase';
import { friendlyError } from '@/lib/errorMessages';
import {
  createPayappSubscription,
  cancelPayappSubscription,
  expireMyScheduledCancellation,
  finalizeCardChange,
  type SubscriptionSnapshot,
} from '@/lib/subscriptionApi';
import { cardChangeWindow, fmtKoreanDate, CARD_CHANGE_WINDOW_DAYS } from '@/lib/cardChange';
import { toast } from '@/store/toastStore';
import { validatePromotionCode, type PromotionValidation } from '@/lib/adminApi';
import { isPausedSubscription, resumeNotice, resumeCheckoutTarget } from '@/lib/subscriptionResume';
import type { SubscriptionType } from '@/types/db';
import Alert from '@/components/Alert';

/** 결제창으로 카드 변경을 시작했다는 표시 — 돌아왔을 때 마무리(옛 자동결제 해지)를 확인한다. */
const CARD_CHANGE_FLAG = 'deudda_card_change_started';

function fmtPeriodEnd(s: string | null | undefined): string {
  if (!s) return '결제 기간 종료일';
  return new Date(s).toLocaleDateString('ko-KR', {
    year: 'numeric', month: 'long', day: 'numeric',
  });
}

interface PendingRequest {
  id: string;
  requested_plan: SubscriptionType;
  status: 'pending' | 'contacted' | 'approved' | 'rejected' | 'cancelled';
  created_at: string;
}

// SubscriptionType 은 'free'|'personal'|'individual'|'business' 인데 비교표는
// 3개 컬럼 (free / 일반 / 사업자) 만 표시하므로 narrowed key set 사용.
type PlanKey = 'free' | 'personal' | 'business';

// users.membership_tier (단일 진실 원천) → UI plan key 매핑.
//   tier='individual' → UI 'personal' (구버전 subscription_type 호환)
//   tier='business'   → UI 'business'
//   tier='free' / null/unknown → 'free'
function tierToPlanKey(tier: string | null | undefined): PlanKey {
  if (tier === 'individual' || tier === 'personal') return 'personal';
  if (tier === 'business') return 'business';
  return 'free';
}

interface PlanCfg {
  key: PlanKey;
  name: string;
  tagline: string;
  price: number;
  cta: string;
  highlight?: boolean;
  icon: React.ReactNode;
}

const PLANS: PlanCfg[] = [
  {
    key: 'free',
    name: '무료',
    tagline: '가볍게 시작',
    price: 0,
    cta: '무료로 시작',
    icon: <Music size={18} />,
  },
  {
    key: 'personal',
    name: '일반',
    tagline: '내 일상에',
    price: 4900,
    cta: '광고 없이 감성 음악 듣기',
    icon: <Sparkles size={18} />,
  },
  {
    key: 'business',
    name: '사업자',
    tagline: '매장에서 그대로',
    price: 6900,
    cta: '우리 매장 음악 자동 운영하기',
    highlight: true,
    icon: <Store size={18} />,
  },
];

interface FeatureRow {
  group: string;
  label: string;
  values: Record<PlanKey, boolean | string>;
}

const FEATURES: FeatureRow[] = [
  // 음악 감상
  {
    group: '음악 감상',
    label: '플레이리스트 감상',
    values: { free: '일부', personal: '무제한', business: '무제한' },
  },
  {
    group: '음악 감상',
    label: '광고 없음',
    values: { free: false, personal: true, business: true },
  },
  {
    group: '음악 감상',
    label: '좋아요 / 보관함',
    values: { free: false, personal: true, business: true },
  },
  {
    group: '음악 감상',
    label: '프리미엄 감성 플리',
    values: { free: false, personal: true, business: true },
  },
  // 매장 운영
  {
    group: '매장 운영',
    label: '매장 모드 (셔플 + 무한반복)',
    values: { free: false, personal: false, business: true },
  },
  {
    group: '매장 운영',
    label: '화면 꺼짐 방지 (WakeLock)',
    values: { free: false, personal: false, business: true },
  },
  {
    group: '매장 운영',
    label: '시간대 자동 추천',
    values: { free: false, personal: false, business: true },
  },
  {
    group: '매장 운영',
    label: '업종별 추천 (카페·PT·필라테스 등)',
    values: { free: false, personal: false, business: true },
  },
  {
    group: '매장 운영',
    label: '장시간 재생 최적화',
    values: { free: false, personal: false, business: true },
  },
  {
    group: '매장 운영',
    label: '직원 공유 (예정)',
    values: { free: false, personal: false, business: '예정' },
  },
];

export default function SubscriptionPage() {
  const { profile, user, refreshProfile } = useAuthStore();
  const [busy, setBusy] = useState<SubscriptionType | null>(null);
  const [pending, setPending] = useState<PendingRequest | null>(null);
  const [phoneModal, setPhoneModal] = useState<{ plan: 'personal' | 'business'; phone: string } | null>(null);
  // 직접 fetch 한 fresh tier — zustand 캐시 stale 일 수 있어 진입/포커스마다 새로 읽음.
  const [freshTier, setFreshTier] = useState<string | null>(null);
  const [activeSub, setActiveSub] = useState<SubscriptionSnapshot | null>(null);
  const [cancelModalOpen, setCancelModalOpen] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [cardChangeOpen, setCardChangeOpen] = useState(false);
  const [cardChangeBusy, setCardChangeBusy] = useState(false);

  // 표시 기준: fresh tier 가 있으면 그것, 없으면 profile.membership_tier, 그것도 없으면 free.
  // membership_tier 는 webhook(state=64/refund 등) 가 직접 set 하는 단일 진실 원천.
  const tier = freshTier ?? profile?.membership_tier ?? 'free';
  const current: PlanKey = tierToPlanKey(tier);
  // RESUME-PAUSED-SUBSCRIPTION-1 — 정지(해지 예약) 상태에서는 membership_tier 가 유예
  // 기간 동안 남아 있어 요금제 카드가 '이용 중' 으로 잠겨 재결제가 불가능했다.
  // 정지 상태면 잠금을 풀어 언제든 바로 다시 결제할 수 있게 한다.
  const paused = isPausedSubscription(activeSub);
  const resume = resumeNotice(activeSub);
  // 아티스트 요금제는 상품이 달라 이 페이지 카드로 결제하면 안 된다 — 대시보드로 안내.
  const resumeTarget = resumeCheckoutTarget(activeSub?.plan_type);
  const resumeHere = paused && resumeTarget.kind === 'plan';
  // 사업자 계정에는 일반(개인) 요금제를 보여주지 않는다 — 서버(create-payapp-subscription)도 거절한다.
  // 이미 일반 요금제를 이용 중인 사업자는 자기 요금제가 '이용 중'으로 보이도록 그 카드만 남긴다.
  const isBusinessAccount = profile?.account_type === 'business';
  const plans = PLANS.filter(
    (p) => !(isBusinessAccount && p.key === 'personal' && !(current === 'personal' && !resumeHere)),
  );

  async function startPayappCheckout(
    planUi: 'personal' | 'business',
    phone: string,
    promotionCode?: string | null,
  ) {
    if (!user) return;
    // 앱에서는 어떤 경로로도 외부 결제창을 열지 않는다(스토어 결제 정책).
    // UI 를 한 군데 빠뜨려도 여기서 막힌다 — purchaseGate.ts 참고.
    if (!canShowPurchaseUi()) return;
    setBusy(planUi);
    try {
      // SubscriptionType 'personal' ↔ PayApp 'individual' 매핑
      const planType: 'individual' | 'business' = planUi === 'personal' ? 'individual' : 'business';
      const res = await createPayappSubscription({
        plan_type: planType,
        recvphone: phone,
        promotion_code: promotionCode ?? null,
      });
      if (res.ok && res.payurl) {
        // PayApp 결제창으로 이동. 권한 부여는 절대 여기서 X — feedbackurl 웹훅에서만.
        // 앱에서는 WebView 를 그대로 넘기면 돌아올 길이 없다 → 시스템 브라우저로 연다.
        await openExternalUrl(res.payurl, {
          onReturn: () => {
            // 앱: 결제창을 닫고 돌아왔다. 권한은 웹훅이 부여하므로 여기서는
            // 서버 상태를 다시 읽어 화면만 갱신한다(반영에 몇 초 걸릴 수 있음).
            void useAuthStore.getState().refreshProfile();
          },
        });
        return;
      }
      // 결제 직전 서버 재검증에서 프로모션 사유가 오면 친화 메시지로 표시
      const reasonMsg = res.reason ? PROMO_REASON_MSG[res.reason] : undefined;
      toast.error(reasonMsg ?? res.error ?? 'PayApp 결제 생성 실패');
    } catch (e) {
      toast.error(friendlyError(e, 'PayApp 결제 생성 실패'));
    } finally {
      setBusy(null);
      setPhoneModal(null);
    }
  }

  async function loadPending() {
    if (!user) return;
    const { data } = await supabase
      .from('subscription_requests')
      .select('id, requested_plan, status, created_at')
      .eq('user_id', user.id)
      .eq('status', 'pending')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    setPending((data as PendingRequest) ?? null);
  }

  // 현재 로그인 user 의 membership_tier 를 supabase 에서 직접 fetch — RLS 통과 후
  // zustand profile 캐시와 별개로 진실값 확보. refreshProfile 도 동시에 트리거.
  async function reloadFreshTier() {
    if (!user) return;
    // 만료된 cancel_scheduled 정리 (period_end 지났으면 free 로 회수)
    try {
      await expireMyScheduledCancellation();
    } catch {
      /* 0056 미적용 환경 — 조용히 폴백 */
    }
    const { data, error } = await supabase
      .from('users')
      .select('membership_tier')
      .eq('id', user.id)
      .maybeSingle();
    if (!error && data) setFreshTier((data as { membership_tier: string | null }).membership_tier ?? 'free');
    // 활성 또는 cancel_scheduled subscription 1건 fetch (UI 표시용)
    try {
      const { data: subData } = await supabase
        .from('subscriptions')
        .select(
          'id, plan_type, status, price, current_period_start, current_period_end, last_paid_at, canceled_at, cancel_requested_at, payapp_rebill_no, created_at',
        )
        .eq('user_id', user.id)
        .in('status', ['active', 'cancel_scheduled', 'payment_waiting', 'pending'])
        .order('created_at', { ascending: false })
        .limit(5);
      // 결제창을 열었다 닫으면 pending row 가 새로 생긴다 — 그래도 이용 중인 구독을 보여준다.
      const rows = (subData as SubscriptionSnapshot[] | null) ?? [];
      const rank = (s: SubscriptionSnapshot['status']) =>
        s === 'active' ? 0 : s === 'cancel_scheduled' ? 1 : s === 'payment_waiting' ? 2 : 3;
      const picked = [...rows].sort((a, b) => rank(a.status) - rank(b.status))[0] ?? null;
      setActiveSub(picked);
    } catch {
      setActiveSub(null);
    }
    void refreshProfile();
  }

  async function startCardChange(phone: string) {
    if (!activeSub || !canShowPurchaseUi()) return;
    setCardChangeBusy(true);
    try {
      const res = await createPayappSubscription({
        plan_type: activeSub.plan_type,
        recvphone: phone,
        card_change: true,
      });
      if (res.ok && res.payurl) {
        try { sessionStorage.setItem(CARD_CHANGE_FLAG, String(Date.now())); } catch { /* noop */ }
        await openExternalUrl(res.payurl, {
          onReturn: () => { void checkCardChange(); },
        });
        setCardChangeOpen(false);
        return;
      }
      toast.error(res.error ?? '카드 변경을 시작하지 못했어요.');
    } catch (e) {
      toast.error(friendlyError(e, '카드 변경을 시작하지 못했어요.'));
    } finally {
      setCardChangeBusy(false);
    }
  }

  /** 카드 변경 결제 후 돌아왔을 때: 옛 카드 자동결제 해지를 마무리하고 결과를 알린다. */
  async function checkCardChange() {
    let started = false;
    try { started = !!sessionStorage.getItem(CARD_CHANGE_FLAG); } catch { /* noop */ }
    if (!started) return;
    const latest = await finalizeCardChange();
    if (latest?.status === 'done') {
      try { sessionStorage.removeItem(CARD_CHANGE_FLAG); } catch { /* noop */ }
      toast.success('결제 카드가 변경됐어요. 다음 결제부터 새 카드로 결제돼요.');
    } else if (latest?.status === 'paid' || latest?.status === 'cancel_failed') {
      // 새 카드 결제는 됐고 옛 자동결제 해지가 아직이다 — 서버가 다시 시도한다.
      toast.info('새 카드 결제가 완료됐어요. 기존 카드 자동결제 해지를 처리하고 있어요.');
    }
    await reloadFreshTier();
  }

  async function handleConfirmCancel() {
    if (!activeSub) return;
    setCanceling(true);
    try {
      const res = await cancelPayappSubscription(activeSub.id, 'user_request');
      if (!res.ok) {
        toast.error(res.error ?? '구독 취소 실패');
        return;
      }
      toast.success(res.message ?? '구독이 취소 예약됐어요.');
      setCancelModalOpen(false);
      await reloadFreshTier();
    } catch (e) {
      toast.error(friendlyError(e, '구독 취소 실패'));
    } finally {
      setCanceling(false);
    }
  }

  useEffect(() => {
    void loadPending();
    void reloadFreshTier();
    void checkCardChange();
    // 페이지 포커스 / 가시성 변화 시 결제 직후 webhook 적용 반영 위해 refresh.
    function onFocus() {
      void reloadFreshTier();
      void checkCardChange();
    }
    function onVisibility() {
      if (document.visibilityState === 'visible') {
        void reloadFreshTier();
        void checkCardChange();
      }
    }
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  async function requestPlan(plan: PlanKey) {
    // 정지 상태면 현재 tier 와 같은 요금제라도 재결제를 허용한다.
    if (!user || (plan === current && !resumeHere)) return;
    if (plan === 'free') {
      // membership_tier 는 서버(webhook/정산 RPC)만 변경 가능 — 클라이언트가 직접 내릴 수 없다.
      // 활성 구독이 있으면 정식 해지 플로우(PayApp 정기결제 해지 + 기간 종료 시 free 회수)를 사용.
      if (activeSub && (activeSub.status === 'active' || activeSub.status === 'payment_waiting')) {
        setCancelModalOpen(true);
      } else {
        toast.info('현재 활성 구독이 없어요. 결제/정산 문의는 고객센터로 연락해주세요.');
      }
      return;
    }

    // PayApp 결제 플로우 — 전화번호 입력 모달
    if (plan === 'personal' && isBusinessAccount) return;
    if (plan === 'personal' || plan === 'business') {
      setPhoneModal({ plan, phone: '' });
      return;
    }
  }

  async function cancelPending() {
    if (!pending) return;
    const { error } = await supabase
      .from('subscription_requests')
      .update({ status: 'cancelled' })
      .eq('id', pending.id);
    if (error) {
      toast.error(error.message);
      return;
    }
    setPending(null);
    toast.info('신청이 취소됐어요.');
  }

  // 그룹별로 features 묶기
  const groups = Array.from(new Set(FEATURES.map((f) => f.group)));

  return (
    <div className="space-y-6 px-4 pb-8 pt-6 sm:px-6">
      <header className="flex items-center gap-3">
        <Link
          to="/profile"
          className="flex h-9 w-9 items-center justify-center rounded-full bg-bg-card"
          aria-label="뒤로"
        >
          <ArrowLeft size={18} />
        </Link>
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight">구독</h1>
          <p className="text-xs text-ink-mute">필요한 만큼만, 가볍게.</p>
        </div>
      </header>

      {pending && (
        <div className="space-y-2 rounded-2xl bg-accent/10 p-4 ring-1 ring-accent/30">
          <div className="flex items-center gap-2 text-sm font-bold text-accent">
            <Clock size={14} />
            {pending.requested_plan === 'business' ? '사업자' : '일반'} 플랜 신청 대기 중
          </div>
          <p className="text-xs leading-relaxed text-ink-mute">
            운영자가 확인 후 결제 안내를 이메일/카카오톡으로 전달드려요. 평균 1영업일 이내.
          </p>
          <div className="flex flex-wrap gap-2 pt-1">
            <a
              href="mailto:hello@srr-playlist.app?subject=듣다 구독 문의"
              className="inline-flex items-center gap-1 rounded-md bg-bg-card px-3 py-1.5 text-xs hover:bg-bg-hover"
            >
              <Mail size={12} /> 이메일 문의
            </a>
            <button
              onClick={cancelPending}
              className="inline-flex items-center gap-1 rounded-md bg-bg-card px-3 py-1.5 text-xs text-ink-mute hover:bg-red-500/25 hover:text-red-200"
            >
              신청 취소
            </button>
          </div>
        </div>
      )}

      {/* 플랜 카드 (요약) — 앱에서는 가격·결제 CTA 가 모두 붙어 있어 통째로 감춘다. */}
      {canShowPurchaseUi() && (
      <div className={`grid gap-3 ${plans.length === 3 ? 'md:grid-cols-3' : 'md:grid-cols-2'}`}>
        {plans.map((p) => {
          // 정지 상태에서는 '이용 중' 잠금 없이 재결제 CTA 를 노출한다.
          const isCurrent = current === p.key && !resumeHere;
          const isResumeTarget = current === p.key && resumeHere && p.key !== 'free';
          const isPending = pending?.requested_plan === p.key;
          const isBusy = busy === p.key;
          return (
            <div
              key={p.key}
              className={`relative space-y-3 rounded-3xl p-5 transition ${
                p.highlight
                  ? 'bg-gradient-to-br from-accent-soft/40 to-bg-card ring-1 ring-accent/40 shadow-2xl'
                  : isCurrent
                    ? 'bg-bg-card ring-1 ring-accent/60'
                    : 'bg-bg-card ring-1 ring-line/10'
              }`}
            >
              {p.highlight && !isCurrent && (
                <div className="absolute -top-2.5 left-1/2 -translate-x-1/2 rounded-full bg-accent px-2.5 py-0.5 text-[10px] font-bold text-black shadow-lg">
                  추천
                </div>
              )}
              {isCurrent && (
                <div className="absolute right-3 top-3 rounded-full bg-accent px-2 py-0.5 text-[10px] font-bold text-black">
                  이용 중
                </div>
              )}
              <div className="flex items-center gap-2">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-ink/10 text-ink">
                  {p.icon}
                </div>
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-wider text-ink-dim">
                    {p.tagline}
                  </p>
                  <h2 className="text-lg font-bold leading-tight">{p.name}</h2>
                </div>
              </div>
              <p className="text-3xl font-black tracking-tight">
                {p.price === 0 ? '0원' : `${p.price.toLocaleString()}원`}
                <span className="ml-1 text-xs font-medium text-ink-mute">/월</span>
              </p>

              <button
                onClick={() => requestPlan(p.key)}
                disabled={isCurrent || isBusy || isPending}
                className={`w-full rounded-xl py-3 text-sm font-bold transition active:scale-[0.99] disabled:opacity-50 ${
                  p.highlight && !isCurrent
                    ? 'bg-accent text-black hover:opacity-90'
                    : 'bg-ink/10 text-ink hover:bg-ink/15'
                }`}
              >
                {isBusy
                  ? '처리 중…'
                  : isCurrent
                    ? '이용 중'
                    : isPending
                      ? '신청 대기 중'
                      : isResumeTarget
                        ? '다시 결제하고 이어서 이용'
                        : p.cta}
              </button>
            </div>
          );
        })}
      </div>
      )}

      {/* 비교표 */}
      <section className="overflow-hidden rounded-3xl bg-bg-card ring-1 ring-line/10">
        <header className="border-b border-line/10 px-5 py-4">
          <h2 className="text-base font-bold">기능 비교</h2>
          <p className="mt-0.5 text-xs text-ink-mute">한눈에 보세요.</p>
        </header>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line/10 text-[11px] uppercase tracking-wider text-ink-dim">
                <th className="px-4 py-3 text-left font-semibold">기능</th>
                {plans.map((p) => (
                  <th
                    key={p.key}
                    className={`px-3 py-3 text-center font-semibold ${
                      p.highlight ? 'text-accent' : ''
                    }`}
                  >
                    {p.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => (
                <>
                  <tr key={`g-${g}`} className="bg-bg-soft/40">
                    <td
                      colSpan={plans.length + 1}
                      className="px-4 py-2 text-[11px] font-bold uppercase tracking-wider text-ink-mute"
                    >
                      {g}
                    </td>
                  </tr>
                  {FEATURES.filter((f) => f.group === g).map((f) => (
                    <tr key={`${f.group}-${f.label}`} className="border-b border-line/10">
                      <td className="px-4 py-3 text-ink">{f.label}</td>
                      {plans.map((p) => {
                        const v = f.values[p.key];
                        return (
                          <td key={p.key} className="px-3 py-3 text-center">
                            {v === true && (
                              <Check
                                size={16}
                                className={`mx-auto ${p.highlight ? 'text-accent' : 'text-emerald-400'}`}
                              />
                            )}
                            {v === false && <X size={16} className="mx-auto text-ink-dim" />}
                            {typeof v === 'string' && (
                              <span
                                className={`text-xs font-semibold ${
                                  p.highlight ? 'text-accent' : 'text-ink'
                                }`}
                              >
                                {v}
                              </span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* 현재 구독 상태 + 취소 버튼 */}
      {resume && activeSub && (
        <Alert tone="warning" title={resume.title}>
          <p className="leading-relaxed">{resume.body}</p>
          {/* 앱에서는 재결제 CTA 도 감춘다 — 상태 안내(resume.body)는 그대로 남긴다. */}
          {canShowPurchaseUi() && (resumeTarget.kind === 'plan' ? (
            <button
              onClick={() => setPhoneModal({ plan: resumeTarget.plan, phone: '' })}
              disabled={busy !== null}
              className="mt-2 inline-flex items-center gap-1 rounded-md bg-accent px-3 py-1.5 text-xs font-bold text-black hover:opacity-90 disabled:opacity-60"
            >
              {resume.ctaLabel}
            </button>
          ) : (
            // 아티스트 요금제(월 6,900 / 4,900)는 대시보드 결제 카드에서 진행.
            <Link
              to="/artist#payment-required"
              className="mt-2 inline-flex items-center gap-1 rounded-md bg-accent px-3 py-1.5 text-xs font-bold text-black hover:opacity-90"
            >
              {resume.ctaLabel}
            </Link>
          ))}
        </Alert>
      )}
      {activeSub && activeSub.status === 'active' && (
        <section className="space-y-2 rounded-2xl bg-bg-card p-4 ring-1 ring-line/10">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-bold">
              {activeSub.plan_type === 'business' ? '사업자' : '일반'} 구독
            </h3>
            <span className="text-[10px] font-bold uppercase tracking-wider text-ink-dim">
              이용 중
            </span>
          </div>
          <p className="text-xs leading-relaxed text-ink-mute">
            다음 결제일:{' '}
            <strong className="text-ink">{fmtPeriodEnd(activeSub.current_period_end)}</strong>
          </p>
          {(() => {
            const w = cardChangeWindow(activeSub.current_period_end);
            return (
              <>
                {w.overdue && (
                  <p className="text-xs leading-relaxed text-amber-300">
                    자동결제가 완료되지 않았어요. 결제 카드를 바꿔 다시 결제해 주세요.
                  </p>
                )}
                <div className="flex flex-wrap gap-2 pt-1">
                  {canShowPurchaseUi() && (
                    <button
                      onClick={() => setCardChangeOpen(true)}
                      disabled={!w.allowed}
                      className="inline-flex items-center gap-1 rounded-md bg-bg-soft px-3 py-1.5 text-xs font-semibold ring-1 ring-line/15 hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <CreditCard size={12} /> 결제 카드 변경
                    </button>
                  )}
                  <button
                    onClick={() => setCancelModalOpen(true)}
                    className="inline-flex items-center gap-1 rounded-md bg-red-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-600"
                  >
                    구독 취소
                  </button>
                </div>
                {canShowPurchaseUi() && !w.allowed && w.availableFrom && (
                  <p className="text-[11px] leading-relaxed text-ink-dim">
                    결제 카드는 다음 결제일 {CARD_CHANGE_WINDOW_DAYS}일 전인{' '}
                    {fmtKoreanDate(w.availableFrom)}부터 바꿀 수 있어요.
                  </p>
                )}
              </>
            );
          })()}
        </section>
      )}

      <div className="space-y-2 rounded-2xl bg-bg-card p-4 ring-1 ring-line/10">
        <h3 className="text-sm font-bold">결제 안내</h3>
        <p className="text-xs leading-relaxed text-ink-mute">
          PayApp 정기결제로 매월 자동 결제됩니다. 결제 완료/구독 활성화는 PayApp 결제 확인 후
          자동 반영돼요.
        </p>
        <p className="text-xs leading-relaxed text-ink-mute">
          <strong>해지 정책:</strong> 구독을 취소해도 결제한 이용 기간이 끝날 때까지는 음원 등록·유통
          신청을 포함한 유료 기능을 그대로 이용할 수 있어요. 다음 결제일부터 자동결제가 중단됩니다.
        </p>
        <p className="text-xs leading-relaxed text-ink-mute">
          <strong>재개 정책:</strong> 정지했더라도 기간이 끝나기를 기다릴 필요 없이 언제든 바로 다시
          결제해 이용을 이어갈 수 있어요. 재결제한 시점부터 새 결제 주기(1개월)가 시작됩니다.
        </p>
        <a
          href="mailto:freemilesarea@gmail.com?subject=듣다 매장 구독 문의"
          className="inline-flex min-h-11 items-center gap-1 text-xs text-accent hover:underline"
        >
          <Mail size={12} /> 매장 일괄 도입 문의
        </a>
      </div>

      {cancelModalOpen && activeSub && (
        <CancelConfirmModal
          periodEnd={activeSub.current_period_end}
          busy={canceling}
          onCancel={() => setCancelModalOpen(false)}
          onConfirm={handleConfirmCancel}
        />
      )}

      {cardChangeOpen && activeSub && (
        <CardChangeModal
          price={activeSub.price}
          busy={cardChangeBusy}
          onCancel={() => setCardChangeOpen(false)}
          onConfirm={startCardChange}
        />
      )}

      {phoneModal && (
        <PhoneModal
          plan={phoneModal.plan}
          busy={busy === phoneModal.plan}
          onCancel={() => setPhoneModal(null)}
          onConfirm={(p, promo) => startPayappCheckout(phoneModal.plan, p, promo)}
        />
      )}
    </div>
  );
}

function CancelConfirmModal({
  periodEnd,
  busy,
  onCancel,
  onConfirm,
}: {
  periodEnd: string | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div
      className="fixed inset-0 z-[80] flex items-end justify-center bg-black/70 backdrop-blur-sm sm:items-center"
      onClick={onCancel}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md space-y-4 rounded-t-3xl bg-bg-soft p-5 ring-1 ring-line/15 sm:rounded-3xl"
      >
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-red-500/25 text-red-300">
            <AlertTriangle size={18} />
          </span>
          <div>
            <h3 className="text-base font-bold">구독을 취소할까요?</h3>
            <p className="mt-1 text-xs leading-relaxed text-ink-mute">
              구독을 취소해도 현재 결제 기간이 끝날 때까지 Premium 기능을 이용할 수 있어요.{' '}
              <strong>{fmtPeriodEnd(periodEnd)}</strong> 이후 자동결제가 중단됩니다.
            </p>
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <button onClick={onCancel} disabled={busy} className="btn-ghost px-3 py-2 text-xs">
            계속 이용하기
          </button>
          <button
            onClick={onConfirm}
            disabled={busy}
            className="rounded-lg bg-red-500 px-4 py-2 text-xs font-bold text-white hover:bg-red-600 disabled:opacity-60"
          >
            {busy ? '취소 중…' : '구독 취소'}
          </button>
        </div>
      </div>
    </div>
  );
}

function CardChangeModal({
  price,
  busy,
  onCancel,
  onConfirm,
}: {
  price: number;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (phone: string) => void;
}) {
  const [phone, setPhone] = useState('');
  const valid = phone.replace(/\D/g, '').length >= 9;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-3 sm:items-center">
      <div className="w-full max-w-sm space-y-3 rounded-2xl bg-bg-card p-5 ring-1 ring-line/10">
        <h3 className="flex items-center gap-2 text-base font-bold">
          <CreditCard size={16} /> 결제 카드 변경
        </h3>
        <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-ink-mute">
          <li>
            새 카드로 정기결제를 다시 등록해요. 등록하면서 <strong className="text-ink">{price.toLocaleString()}원</strong>이
            바로 결제되고, 오늘부터 1개월 이용 기간이 새로 시작돼요.
          </li>
          <li>새 카드 결제가 끝나면 기존 카드의 자동결제는 자동으로 해지돼요.</li>
          <li>결제창을 닫으면 아무것도 바뀌지 않고 기존 카드로 계속 결제돼요.</li>
        </ul>
        <input
          type="tel"
          autoFocus
          placeholder="결제 알림 받을 휴대폰 번호 (010-0000-0000)"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          className="input"
        />
        <div className="flex justify-end gap-2 pt-1">
          <button onClick={onCancel} disabled={busy} className="btn-ghost px-3 py-2 text-xs">
            닫기
          </button>
          <button
            onClick={() => onConfirm(phone)}
            disabled={!valid || busy}
            className="btn-primary px-4 py-2 text-xs"
          >
            {busy ? '결제창 준비중…' : '새 카드 등록하기'}
          </button>
        </div>
      </div>
    </div>
  );
}

const PROMO_REASON_MSG: Record<string, string> = {
  invalid: '사용할 수 없는 프로모션 코드입니다.',
  inactive: '사용할 수 없는 프로모션 코드입니다.',
  empty: '사용할 수 없는 프로모션 코드입니다.',
  not_started: '아직 사용할 수 없는 프로모션 코드입니다.',
  expired: '만료된 프로모션 코드입니다.',
  plan_mismatch: '이 요금제에는 사용할 수 없는 코드입니다.',
  plan_not_found: '사용할 수 없는 프로모션 코드입니다.',
  usage_limit_reached: '선착순 혜택이 모두 마감되었습니다.',
};

function PhoneModal({
  plan,
  busy,
  onCancel,
  onConfirm,
}: {
  plan: 'personal' | 'business';
  busy: boolean;
  onCancel: () => void;
  onConfirm: (phone: string, promotionCode: string | null) => void;
}) {
  const [phone, setPhone] = useState('');
  const [promoInput, setPromoInput] = useState('');
  const [promoChecking, setPromoChecking] = useState(false);
  const [promoError, setPromoError] = useState<string | null>(null);
  const [applied, setApplied] = useState<PromotionValidation | null>(null);
  const valid = phone.replace(/\D/g, '').length >= 9;
  const planType: 'individual' | 'business' = plan === 'business' ? 'business' : 'individual';

  async function applyPromo() {
    const code = promoInput.trim();
    if (!code) return;
    setPromoChecking(true);
    setPromoError(null);
    try {
      const v = await validatePromotionCode(code, planType);
      if (v.valid) {
        setApplied(v);
      } else {
        setApplied(null);
        setPromoError(PROMO_REASON_MSG[v.reason] ?? '사용할 수 없는 프로모션 코드입니다.');
      }
    } catch {
      setApplied(null);
      setPromoError('프로모션 코드 확인 중 오류가 발생했어요.');
    } finally {
      setPromoChecking(false);
    }
  }

  function clearPromo() {
    setApplied(null);
    setPromoInput('');
    setPromoError(null);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-3 sm:items-center">
      <div className="w-full max-w-sm space-y-3 rounded-2xl bg-bg-card p-5 ring-1 ring-line/10">
        <h3 className="text-base font-bold">
          {plan === 'business' ? '듣다 사업자 정기이용권' : '듣다 정기이용권'} 결제
        </h3>
        <p className="text-xs text-ink-mute">
          결제 알림을 받을 휴대폰 번호를 입력해주세요. PayApp 결제창으로 이동합니다.
        </p>
        <input
          type="tel"
          autoFocus
          placeholder="010-0000-0000"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          className="input"
        />

        {/* 프로모션 코드 */}
        <div className="space-y-1.5">
          <label className="text-xs font-semibold text-ink-mute">프로모션 코드</label>
          <div className="flex gap-2">
            <input
              type="text"
              placeholder="코드 입력 (선택)"
              value={promoInput}
              disabled={!!applied}
              onChange={(e) => setPromoInput(e.target.value.toUpperCase())}
              className="input flex-1 disabled:opacity-60"
            />
            {applied ? (
              <button onClick={clearPromo} className="btn-ghost shrink-0 px-3 py-2 text-xs">
                해제
              </button>
            ) : (
              <button
                onClick={applyPromo}
                disabled={!promoInput.trim() || promoChecking}
                className="btn-primary shrink-0 px-4 py-2 text-xs"
              >
                {promoChecking ? '확인 중…' : '적용'}
              </button>
            )}
          </div>
          {promoError && <p className="text-xs text-red-400">{promoError}</p>}
        </div>

        {/* 가격 요약 — 서버 검증 결과 기준 (최종 금액은 결제 시 서버 재계산) */}
        {applied && (
          <div className="space-y-1 rounded-xl bg-bg-soft/60 p-3 text-xs ring-1 ring-accent/30">
            <div className="flex items-center justify-between text-ink-mute">
              <span>정상가</span>
              <span className="line-through">{applied.original_amount?.toLocaleString()}원</span>
            </div>
            <div className="flex items-center justify-between text-accent">
              <span>{applied.name || applied.code} 할인</span>
              <span>-{applied.discount_amount?.toLocaleString()}원</span>
            </div>
            <div className="flex items-center justify-between border-t border-line/10 pt-1 font-bold text-ink">
              <span>결제 금액</span>
              <span>{applied.final_amount?.toLocaleString()}원</span>
            </div>
            {applied.remaining != null && (
              <p className="pt-0.5 text-[11px] font-semibold text-accent">
                남은 혜택 {applied.remaining.toLocaleString()}개
              </p>
            )}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button onClick={onCancel} className="btn-ghost px-3 py-2 text-xs">
            취소
          </button>
          <button
            onClick={() => onConfirm(phone, applied ? promoInput.trim() : null)}
            disabled={!valid || busy}
            className="btn-primary px-4 py-2 text-xs"
          >
            {busy ? '결제창 준비중…' : 'PayApp 결제하기'}
          </button>
        </div>
      </div>
    </div>
  );
}
