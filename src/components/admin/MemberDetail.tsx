import { useEffect, useRef, useState } from 'react';
import {
  X, Mail, User as UserIcon, Calendar, Clock, Headphones, Wallet, Handshake,
  Ban, UserX, Eye, KeyRound, ShieldOff, AlertTriangle, LogOut, Ticket,
  GraduationCap, Music2, Shield, History, Megaphone, Phone, Copy,
  CreditCard, TrendingDown,
} from 'lucide-react';
import {
  fetchMemberDetail,
  adminDisableUser,
  adminEnableUser,
  adminWithdrawUser,
  adminRepairWithdrawnUser,
  adminMaskUserPii,
  adminForceSignOutUser,
  adminTriggerPasswordReset,
  adminGrantCurator,
  adminRevokeCurator,
  adminUpdateArtistPlanType,
  adminListArtistPlanAudit,
  type MemberDetail as MemberDetailType,
  type AdminArtistPlanType,
  type PlanAuditRow,
} from '@/lib/adminApi';
import {
  isBillingFailure,
  currentKstMonth,
  playbackDrop,
} from '@/lib/memberChurnSignals';
import { toast } from '@/store/toastStore';
import { errorMessage } from '@/lib/errorMessage';
import Alert from '@/components/Alert';
import { useModalA11y } from '@/hooks/useModalA11y';
import {
  fetchAdminMemberSignupSource, signupSourceLabel, SIGNUP_SOURCE_CONTEXT_LABEL,
  type AdminSignupSource, type SignupSourceContext,
} from '@/lib/signupSource';
import { fetchMemberAcquisition, type MemberAcquisition } from '@/lib/acquisitionAdminApi';
import { acqChannelLabel } from '@/lib/acquisition';

type DangerAction = 'disable' | 'enable' | 'withdraw' | 'withdraw_repair' | 'mask_pii' | 'password_reset' | 'force_signout';
interface PendingAction {
  kind: DangerAction;
  label: string;
  description: string;
  irreversible: boolean;
  requiresReason: boolean;
}

const PLAN_LABEL: Record<string, string> = {
  free: '무료',
  personal: '일반',
  individual: '일반', // 0040 표준 plan_type
  business: '사업자',
};

function fmtTime(s: number): string {
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}시간 ${m % 60}분`;
  return `${m}분`;
}

function fmtDateTime(s: string): string {
  return new Date(s).toLocaleString('ko-KR');
}

export default function MemberDetail({
  userId,
  onClose,
}: {
  userId: string;
  onClose: () => void;
}) {
  const [data, setData] = useState<MemberDetailType | null>(null);
  const [signupSource, setSignupSource] = useState<AdminSignupSource | null>(null);
  const [acq, setAcq] = useState<MemberAcquisition | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [reasonText, setReasonText] = useState('');
  const [confirmText, setConfirmText] = useState('');
  const [curatorBusy, setCuratorBusy] = useState(false);
  // X6.10 Phase 3 — plan 변경
  const [planTarget, setPlanTarget] = useState<AdminArtistPlanType | 'menu' | null>(null);
  const [planReason, setPlanReason] = useState('');
  const [planBusy, setPlanBusy] = useState(false);
  const [planAudit, setPlanAudit] = useState<PlanAuditRow[]>([]);
  const [showAudit, setShowAudit] = useState(false);

  async function applyPlanChange() {
    if (!planTarget || planTarget === 'menu') return;
    const reason = planReason.trim();
    if (!reason) {
      toast.error('변경 사유를 입력해주세요');
      return;
    }
    setPlanBusy(true);
    try {
      const res = await adminUpdateArtistPlanType(userId, planTarget, reason);
      toast.success(
        res.noop ? '이미 동일한 플랜이에요'
        : `플랜 변경 완료 — ${res.plan_label} (월 ${res.monthly_quota}곡)`,
      );
      setPlanTarget(null);
      setPlanReason('');
      reload();
      // audit 패널이 열려 있으면 갱신
      if (showAudit) void loadPlanAudit();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setPlanBusy(false);
    }
  }

  async function loadPlanAudit() {
    try {
      const rows = await adminListArtistPlanAudit(userId, 30);
      setPlanAudit(rows);
    } catch (e) {
      toast.error(errorMessage(e));
    }
  }

  function togglePlanAudit() {
    if (showAudit) {
      setShowAudit(false);
      return;
    }
    setShowAudit(true);
    void loadPlanAudit();
  }

  async function toggleCurator(grant: boolean) {
    setCuratorBusy(true);
    try {
      if (grant) await adminGrantCurator(userId);
      else await adminRevokeCurator(userId);
      toast.success(grant ? '큐레이터 권한을 부여했어요' : '큐레이터 권한을 회수했어요');
      reload();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setCuratorBusy(false);
    }
  }

  function reload() {
    setLoading(true);
    fetchMemberDetail(userId)
      .then((d) => setData(d))
      .catch((e) => {
        const msg = errorMessage(e);
        setError(msg);
        toast.error(msg);
      })
      .finally(() => setLoading(false));
  }

  async function execAction() {
    if (!pending) return;
    setActionBusy(true);
    try {
      const reason = reasonText.trim() || undefined;
      let resultMsg = '';
      switch (pending.kind) {
        case 'disable': {
          const r = await adminDisableUser(userId, reason);
          resultMsg = `비활성화 처리됨 (구독 ${r.canceled_subs}건 cancel_scheduled)`;
          // 강제 로그아웃 fire-and-forget
          void adminForceSignOutUser(userId).catch(() => {});
          break;
        }
        case 'enable': {
          await adminEnableUser(userId);
          resultMsg = '비활성화 해제됨';
          break;
        }
        case 'withdraw': {
          const r = await adminWithdrawUser(userId, reason);
          resultMsg = `탈퇴 처리됨 (구독 ${r.canceled_subs}건 cancel_scheduled)`;
          void adminForceSignOutUser(userId).catch(() => {});
          break;
        }
        case 'withdraw_repair': {
          const r = await adminRepairWithdrawnUser(userId, reason);
          resultMsg = `탈퇴 상태 정리됨 (마스킹 ${r.pii_masked ? '실행' : '유지'} · tier ${r.tier_fixed ? '보정' : '유지'} · 구독 ${r.canceled_subs}건 정리)`;
          break;
        }
        case 'mask_pii': {
          const r = await adminMaskUserPii(userId);
          resultMsg = `개인정보 마스킹 완료 → ${r.anon_nickname}`;
          break;
        }
        case 'password_reset': {
          const r = await adminTriggerPasswordReset(userId);
          resultMsg = `재설정 메일 발송됨 (${r.sent_to_hash})`;
          break;
        }
        case 'force_signout': {
          const r = await adminForceSignOutUser(userId);
          resultMsg = r.ok
            ? `강제 로그아웃 완료 (refresh_token ${r.deleted_tokens}개 삭제)`
            : `로그아웃 부분 실패: ${r.error ?? 'unknown'}`;
          break;
        }
      }
      toast.success(resultMsg);
      setPending(null);
      setReasonText('');
      setConfirmText('');
      reload();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setActionBusy(false);
    }
  }

  // 0580 — 자동 유입 경로·가입 완료·유료 여부. 부가 정보라 실패해도 상세 화면은 그대로.
  useEffect(() => {
    let alive = true;
    setAcq(null);
    fetchMemberAcquisition(userId)
      .then((r) => { if (alive) setAcq(r); })
      .catch(() => {});
    return () => { alive = false; };
  }, [userId]);

  // 0535 — 가입 경로. 부가 정보라 실패해도 상세 화면은 그대로 둔다.
  useEffect(() => {
    let alive = true;
    setSignupSource(null);
    fetchAdminMemberSignupSource(userId)
      .then((r) => { if (alive) setSignupSource(r); })
      .catch(() => {});
    return () => { alive = false; };
  }, [userId]);

  useEffect(() => {
    let alive = true;
    setError(null);
    fetchMemberDetail(userId)
      .then((d) => {
        if (alive) setData(d);
      })
      .catch((e) => {
        const msg = errorMessage(e);
        if (alive) setError(msg);
        toast.error(msg);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [userId]);

  // X6.42: focus trap + Esc
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalA11y(dialogRef, { onClose });

  return (
    <div
      ref={dialogRef}
      role="dialog" aria-modal="true"
      className="fixed inset-0 z-[80] flex items-end justify-center bg-black/70 backdrop-blur-sm sm:items-center"
      onClick={onClose}
    >
      <div
        className="relative max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-t-3xl bg-bg-soft shadow-2xl ring-1 ring-line/15 sm:rounded-3xl animate-slide-up"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sticky top-0 z-10 flex items-center justify-between border-b border-line/10 bg-bg-soft/95 px-5 py-3 backdrop-blur">
          <h2 className="text-base font-bold">회원 상세</h2>
          <button
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-full hover:bg-ink/5"
          >
            <X size={16} />
          </button>
        </div>

        {loading ? (
          <div className="p-8 text-center text-sm text-ink-mute">불러오는 중…</div>
        ) : error || !data ? (
          <div className="space-y-3 p-6">
            <p className="text-sm font-bold text-red-300">회원 상세 조회 실패</p>
            <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-bg-soft p-3 text-[11px] text-ink-mute">
              {error ?? '데이터를 받지 못했어요.'}
            </pre>
            <p className="text-xs text-ink-mute">
              0033 (admin_member_detail 시그니처 변경) 마이그레이션이 적용되지 않았을 수 있어요.
            </p>
          </div>
        ) : (
          <div className="space-y-5 p-5">
            {/* 기본 정보 */}
            <section className="space-y-2">
              <div className="flex items-center gap-3">
                <div className="flex h-12 w-12 items-center justify-center rounded-full bg-gradient-to-br from-accent to-accent-soft text-lg font-bold text-black">
                  {(data.user.nickname || data.user.email || '?').slice(0, 1).toUpperCase()}
                </div>
                <div>
                  <h3 className="text-lg font-bold">{data.user.nickname || '이름없음'}</h3>
                  <p className="flex items-center gap-1 text-xs text-ink-mute">
                    <Mail size={11} /> {data.user.email}
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <KV label="권한" value={data.user.role} />
                <KV label="플랜" value={PLAN_LABEL[data.user.subscription_type] ?? data.user.subscription_type} />
                <KV label="가입일" value={new Date(data.user.created_at).toLocaleDateString('ko-KR')} />
                <KV label="최근방문" value={data.last_seen_at ? new Date(data.last_seen_at).toLocaleDateString('ko-KR') : '—'} />
                <KV label="최근로그인" value={data.user.last_sign_in_at ? fmtDateTime(data.user.last_sign_in_at) : '—'} />
                {data.user.disabled_at && (
                  <KV label="비활성화" value={fmtDateTime(data.user.disabled_at)} />
                )}
                {data.user.pii_masked_at && (
                  <KV label="PII 마스킹" value={fmtDateTime(data.user.pii_masked_at)} />
                )}
              </div>

              {/* 연락 정보 — 해지 의사를 밝힌 회원에게 직접 닿기 위한 자리.
                  값은 가입 때 이미 받아둔 것이고, 이 화면 자체가 관리자 전용이다
                  (admin_member_detail RPC 가 관리자만 통과시킨다). */}
              <ContactCard detail={data} />

              {/* X6.10 Phase 2/3 — 아티스트 플랜 정보 + 수동 변경 (artist 계정만) */}
              {data.user.account_type === 'artist' && (
                <div className="space-y-2 rounded-xl bg-bg-soft p-3 ring-1 ring-line/10">
                  <div className="flex items-center justify-between">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-ink-mute">
                      아티스트 플랜
                    </p>
                    <button
                      onClick={togglePlanAudit}
                      className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10px] text-ink-mute hover:bg-bg-hover"
                    >
                      <History size={10} /> 변경 이력
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    <KV label="plan_type" value={
                      data.user.plan_type === 'student_artist' ? '수강생 PRO'
                      : data.user.plan_type === 'general_artist' ? '일반'
                      : data.user.plan_type === 'legacy_student' ? 'legacy_student'
                      : data.user.plan_type === 'admin' ? 'admin'
                      : 'legacy (NULL)'
                    } />
                    <KV label="월 한도"
                        value={`${data.user.plan_monthly_quota ?? 50}곡`} />
                    <KV label="이번 달 사용"
                        value={`${data.user.plan_used_this_month ?? 0}곡`} />
                    <KV label="잔여"
                        value={`${Math.max(0, (data.user.plan_monthly_quota ?? 50) - (data.user.plan_used_this_month ?? 0))}곡`} />
                  </div>

                  {/* 플랜 변경 버튼 그룹 */}
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    <PlanButton
                      icon={<Music2 size={12} />}
                      label="일반 아티스트"
                      active={data.user.plan_type === 'general_artist'}
                      onClick={() => setPlanTarget('general_artist')}
                    />
                    <PlanButton
                      icon={<GraduationCap size={12} />}
                      label="수강생 PRO"
                      active={data.user.plan_type === 'student_artist'}
                      onClick={() => setPlanTarget('student_artist')}
                    />
                    <PlanButton
                      icon={<Shield size={12} />}
                      label="Legacy 유지"
                      active={!data.user.plan_type || data.user.plan_type === 'legacy_student'}
                      onClick={() => setPlanTarget(null)}
                    />
                  </div>

                  {/* 변경 이력 패널 */}
                  {showAudit && (
                    <div className="mt-2 rounded-lg bg-bg-card/60 p-2 ring-1 ring-line/10">
                      <p className="text-[10px] font-bold uppercase tracking-wider text-ink-mute">
                        변경 이력 (최근 {planAudit.length})
                      </p>
                      {planAudit.length === 0 ? (
                        <p className="mt-1 text-[11px] text-ink-dim">변경 이력 없음</p>
                      ) : (
                        <ul className="mt-1 space-y-1">
                          {planAudit.map((l) => (
                            <li key={l.id} className="flex flex-wrap gap-1.5 text-[11px]">
                              <span className="font-mono text-ink-dim">
                                {new Date(l.created_at).toLocaleString('ko-KR', { dateStyle: 'short', timeStyle: 'short' })}
                              </span>
                              <span className="text-ink-mute">
                                {l.before_plan_type ?? 'legacy'} → <strong>{l.after_plan_type ?? 'legacy'}</strong>
                              </span>
                              <span className="text-ink-dim">by {l.admin_email ?? '?'}</span>
                              <span className="w-full text-ink-mute">· {l.reason}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* 플랜 변경 사유 입력 모달 */}
              {planTarget !== null && planTarget !== 'menu' && (
                <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4"
                     onClick={() => !planBusy && setPlanTarget(null)}>
                  <div className="w-full max-w-md rounded-xl bg-bg-card p-5 ring-1 ring-line/20"
                       onClick={(e) => e.stopPropagation()}>
                    <h3 className="text-sm font-bold">
                      플랜 변경 — {' '}
                      <span className="text-accent">
                        {planTarget === 'general_artist' ? '일반 아티스트'
                          : planTarget === 'student_artist' ? '수강생 아티스트 PRO'
                          : 'Legacy 유지 (NULL)'}
                      </span>
                    </h3>
                    <p className="mt-1 text-[11px] text-ink-mute">
                      이 변경은 audit log 에 기록됩니다. 사유는 필수입니다.
                    </p>
                    <textarea
                      value={planReason}
                      onChange={(e) => setPlanReason(e.target.value)}
                      rows={3}
                      placeholder="예: 수강생 코드 등록 누락 / 결제 누락 / 운영 정책 변경"
                      className="mt-3 w-full rounded-md bg-bg-soft px-2.5 py-1.5 text-xs ring-1 ring-line/20 focus:outline-none focus:ring-accent/30"
                    />
                    <div className="mt-3 flex justify-end gap-2">
                      <button
                        disabled={planBusy}
                        onClick={() => setPlanTarget(null)}
                        className="rounded-md bg-bg-soft px-3 py-1.5 text-xs ring-1 ring-line/20 hover:bg-bg-hover disabled:opacity-50"
                      >
                        취소
                      </button>
                      <button
                        disabled={planBusy || !planReason.trim()}
                        onClick={() => void applyPlanChange()}
                        className="rounded-md bg-accent px-3 py-1.5 text-xs font-bold text-black hover:bg-accent/90 disabled:opacity-50"
                      >
                        {planBusy ? '저장 중…' : '변경 저장'}
                      </button>
                    </div>
                  </div>
                </div>
              )}
              {data.user.withdrawn_at && (
                <Alert tone="error" title={`탈퇴 처리됨 · ${fmtDateTime(data.user.withdrawn_at)}`}>
                  <div className="space-y-0.5 text-[12px] leading-relaxed">
                    <p>사유: {data.user.withdrawn_reason ?? '미기재'}</p>
                    <p>
                      개인정보 마스킹:{' '}
                      {data.user.pii_masked_at
                        ? `완료 (${fmtDateTime(data.user.pii_masked_at)})`
                        : '미완료 ⚠'}
                    </p>
                    <p>
                      요금제: {data.user.membership_tier ?? 'free'}
                      {data.user.membership_tier && data.user.membership_tier !== 'free'
                        ? ' ⚠ (free 아님)'
                        : ''}
                    </p>
                    <p>접근: 로그인·서비스 이용 차단됨</p>
                    {(!data.user.pii_masked_at ||
                      (data.user.membership_tier && data.user.membership_tier !== 'free')) && (
                      <p className="font-semibold text-slate-900 dark:text-amber-200">
                        일부 상태가 누락됐어요. 아래 Danger Zone 의 “탈퇴 상태 정리 / 마스킹 재실행”으로
                        보정하세요. (정산/계약/결제·음원 이력은 보존됩니다)
                      </p>
                    )}
                  </div>
                </Alert>
              )}
              {data.user.disabled_at && (
                <Alert tone="warning" title={`비활성화됨 · ${fmtDateTime(data.user.disabled_at)}`}>
                  {data.user.disabled_reason ?? '관리자가 일시 비활성화한 계정입니다.'}
                </Alert>
              )}
              {data.user.pii_masked_at && (
                <Alert tone="info">
                  <strong>PII 마스킹 완료</strong> · {fmtDateTime(data.user.pii_masked_at)}
                </Alert>
              )}
              {(() => {
                const grace = (data as unknown as {
                  subscriptions?: Array<{ status: string; current_period_end: string | null }>;
                }).subscriptions?.find(
                  (s) =>
                    s.status === 'cancel_scheduled' &&
                    (!s.current_period_end || new Date(s.current_period_end) > new Date()),
                );
                if (!grace) return null;
                return (
                  <Alert tone="warning">
                    <strong>구독 취소 예정</strong>
                    {grace.current_period_end &&
                      ` · ${new Date(grace.current_period_end).toLocaleDateString('ko-KR')} 종료`}
                  </Alert>
                );
              })()}
            </section>

            {/* 활동 요약 */}
            <section className="grid grid-cols-2 gap-2">
              <Stat icon={<Headphones size={14} />} label="총 스트리밍" value={data.total_streams.toLocaleString()} />
              <Stat icon={<Clock size={14} />} label="누적 청취" value={fmtTime(data.total_listened_seconds)} />
            </section>

            {/* 재생량 추이 — 해지는 결제보다 재생에서 먼저 보인다. */}
            <PlaybackTrendCard trend={data.playback_trend} />

            {/* 큐레이터 권한 — 일반 액션 (Danger Zone 과 분리) */}
            <section className="flex items-center justify-between gap-3 rounded-xl bg-bg-card px-3 py-2.5 ring-1 ring-line/10">
              <div>
                <p className="text-sm font-semibold">큐레이터 권한</p>
                <p className="text-xs text-ink-mute">
                  {data.user.is_curator
                    ? '플레이리스트를 직접 제작·출시할 수 있어요.'
                    : '부여 시 스튜디오에서 플레이리스트를 만들 수 있어요.'}
                </p>
              </div>
              {data.user.is_curator ? (
                <button
                  type="button"
                  onClick={() => void toggleCurator(false)}
                  disabled={curatorBusy}
                  className="btn-ghost shrink-0 text-xs disabled:opacity-50"
                >
                  권한 회수
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void toggleCurator(true)}
                  disabled={curatorBusy}
                  className="btn-primary shrink-0 text-xs disabled:opacity-50"
                >
                  큐레이터 지정
                </button>
              )}
            </section>

            {/* 자동 유입 경로 (0580) — 과거 가입자는 '미확인' */}
            {acq && (
              <section>
                <h4 className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-ink-mute">
                  <Megaphone size={14} /> 유입 · 가입 · 유료
                </h4>
                <div className="rounded-xl bg-bg-card px-3 py-2.5 ring-1 ring-line/10">
                  <p className="text-sm font-semibold">
                    {acq.channel ? acqChannelLabel(acq.channel) : '미확인'}
                    {(acq.utm_source || acq.utm_campaign) && (
                      <span className="ml-1 font-normal text-ink-mute">
                        · {[acq.utm_source, acq.utm_medium, acq.utm_campaign].filter(Boolean).join(' / ')}
                      </span>
                    )}
                    {!acq.utm_source && acq.ref_host && (
                      <span className="ml-1 font-normal text-ink-mute">· {acq.ref_host}</span>
                    )}
                  </p>
                  <p className="mt-0.5 text-xs text-ink-mute">
                    가입 완료 {acq.signup_completed_at ? new Date(acq.signup_completed_at).toLocaleDateString('ko-KR') : '미완료'}
                    {' · '}
                    {acq.first_paid_at
                      ? `첫 유료 ${new Date(acq.first_paid_at).toLocaleDateString('ko-KR')} (총 ${acq.paid_count}건)`
                      : '유료 결제 없음'}
                  </p>
                </div>
              </section>
            )}

            {/* 알게 된 경로 (응답이 있을 때만 노출) */}
            {signupSource && (
              <section>
                <h4 className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-ink-mute">
                  <Megaphone size={14} /> 알게 된 경로
                </h4>
                <div className="rounded-xl bg-bg-card px-3 py-2.5 ring-1 ring-line/10">
                  <p className="text-sm font-semibold">
                    {signupSourceLabel(signupSource.source)}
                    {signupSource.detail && (
                      <span className="ml-1 font-normal text-ink-mute">· {signupSource.detail}</span>
                    )}
                  </p>
                  <p className="mt-0.5 text-xs text-ink-mute">
                    {signupSource.context
                      ? SIGNUP_SOURCE_CONTEXT_LABEL[signupSource.context as SignupSourceContext] ?? signupSource.context
                      : '—'}
                    {signupSource.recorded_at && ` · ${new Date(signupSource.recorded_at).toLocaleString('ko-KR')}`}
                  </p>
                </div>
              </section>
            )}

            {/* 영업인 (있을 때만 노출) */}
            {data.sales_agent && (
              <section>
                <h4 className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-ink-mute">
                  <Handshake size={14} /> 연결된 영업인
                </h4>
                <div className="rounded-xl bg-bg-card px-3 py-2.5 ring-1 ring-line/10">
                  <div className="flex items-baseline gap-2">
                    <p className="text-sm font-semibold">{data.sales_agent.name}</p>
                    <code className="rounded bg-bg-soft px-1.5 py-0.5 font-mono text-[11px]">
                      {data.sales_agent.code}
                    </code>
                    {!data.sales_agent.is_active && (
                      <span className="rounded-full bg-ink/10 px-1.5 py-0.5 text-[10px] text-ink-dim">
                        비활성
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-xs text-ink-mute">
                    수수료율 {data.sales_agent.commission_rate}%
                  </p>
                </div>
              </section>
            )}

            {data.promotions && data.promotions.length > 0 && (
              <section>
                <h4 className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-ink-mute">
                  <Ticket size={14} /> 프로모션 적용 ({data.promotions.length})
                </h4>
                <div className="space-y-1.5">
                  {data.promotions.map((p, i) => (
                    <div key={i} className="rounded-xl bg-accent/5 px-3 py-2.5 ring-1 ring-accent/20">
                      <div className="flex items-baseline gap-2">
                        <code className="rounded bg-bg-soft px-1.5 py-0.5 font-mono text-[11px] font-bold">
                          {p.code}
                        </code>
                        {p.name && <span className="text-xs text-ink-mute">{p.name}</span>}
                      </div>
                      <p className="mt-1 text-xs text-ink-mute">
                        {p.original_amount != null && (
                          <span className="line-through">₩{p.original_amount.toLocaleString()}</span>
                        )}
                        {p.discount_amount != null && (
                          <span className="ml-1 text-accent">
                            -{p.discount_type === 'percent' ? `${p.discount_amount}%` : `₩${p.discount_amount.toLocaleString()}`}
                          </span>
                        )}
                        {p.final_amount != null && (
                          <span className="ml-1 font-semibold text-ink">→ ₩{p.final_amount.toLocaleString()}</span>
                        )}
                      </p>
                      <p className="mt-0.5 text-[10px] text-ink-dim">{fmtDateTime(p.redeemed_at)}</p>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* 최근 재생 */}
            <ListSection icon={<Headphones size={14} />} title={`최근 재생 (${data.recent_plays.length})`}>
              {data.recent_plays.length === 0 ? (
                <Empty>아직 재생 기록이 없어요</Empty>
              ) : (
                data.recent_plays.map((r, i) => (
                  <Row key={i}>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm">{r.track_title}</p>
                      <p className="truncate text-xs text-ink-mute">{r.playlist_title}</p>
                    </div>
                    <span className="shrink-0 text-xs text-ink-dim">
                      {fmtDateTime(r.created_at)}
                    </span>
                  </Row>
                ))
              )}
            </ListSection>

            {/* 최근 방문 */}
            <ListSection icon={<UserIcon size={14} />} title={`최근 방문 (${data.recent_visits.length})`}>
              {data.recent_visits.length === 0 ? (
                <Empty>방문 기록이 없어요</Empty>
              ) : (
                data.recent_visits.map((v, i) => (
                  <Row key={i}>
                    <code className="truncate font-mono text-xs">{v.path}</code>
                    <span className="text-xs text-ink-dim">{fmtDateTime(v.created_at)}</span>
                  </Row>
                ))
              )}
            </ListSection>

            {/* 정기결제 청구 시도 — 카드 거절이 쌓이면 해지 전에 연락할 수 있다. */}
            <BillingFailureCard detail={data} />

            {/* 결제 */}
            <ListSection icon={<Wallet size={14} />} title={`결제/매출 (${data.revenue.length})`}>
              {data.revenue.length === 0 ? (
                <Empty>결제 기록이 없어요</Empty>
              ) : (
                data.revenue.map((r, i) => (
                  <Row key={i}>
                    <div>
                      <p className="text-sm font-semibold">₩{r.amount.toLocaleString()}</p>
                      <p className="text-xs text-ink-mute">
                        {PLAN_LABEL[r.subscription_type] ?? r.subscription_type} · {r.status}
                      </p>
                      {r.sales_agent_code && (
                        <p className="mt-0.5 inline-flex items-center gap-1 text-[10px] text-ink-dim">
                          <Handshake size={10} /> 영업인{' '}
                          <code className="font-mono">{r.sales_agent_code}</code>
                        </p>
                      )}
                    </div>
                    <span className="text-xs text-ink-dim">
                      {new Date(r.paid_at).toLocaleDateString('ko-KR')}
                    </span>
                  </Row>
                ))
              )}
            </ListSection>

            {/* 구독 신청 */}
            <ListSection icon={<Calendar size={14} />} title={`구독 신청 (${data.subscription_requests.length})`}>
              {data.subscription_requests.length === 0 ? (
                <Empty>신청 내역이 없어요</Empty>
              ) : (
                data.subscription_requests.map((s, i) => (
                  <Row key={i}>
                    <div>
                      <p className="text-sm">{PLAN_LABEL[s.requested_plan] ?? s.requested_plan}</p>
                      <p className="text-xs text-ink-mute">{s.status}</p>
                    </div>
                    <span className="text-xs text-ink-dim">
                      {new Date(s.created_at).toLocaleDateString('ko-KR')}
                    </span>
                  </Row>
                ))
              )}
            </ListSection>

            {/* 위험 작업 — 0095 */}
            <section className="rounded-2xl border border-rose-500/40 bg-rose-500/25 p-4">
              <h4 className="mb-3 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-red-300">
                <AlertTriangle size={14} /> 위험 작업 (Danger Zone)
              </h4>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <DangerButton
                  icon={<KeyRound size={14} />}
                  label="비밀번호 재설정 메일 발송"
                  description="사용자에게 재설정 magic link 메일이 발송됩니다."
                  onClick={() =>
                    setPending({
                      kind: 'password_reset',
                      label: '비밀번호 재설정 메일 발송',
                      description: '사용자에게 magic link 가 담긴 메일이 발송돼요. 비밀번호 원문은 어디에도 노출되지 않아요.',
                      irreversible: false,
                      requiresReason: false,
                    })
                  }
                />
                <DangerButton
                  icon={<LogOut size={14} />}
                  label="강제 로그아웃 (모든 세션)"
                  description="해당 사용자의 모든 기기/탭 세션을 즉시 종료합니다."
                  onClick={() =>
                    setPending({
                      kind: 'force_signout',
                      label: '강제 로그아웃',
                      description: '사용자의 모든 refresh token 을 삭제해요. 즉시 모든 기기에서 로그아웃됩니다.',
                      irreversible: false,
                      requiresReason: false,
                    })
                  }
                />
                {data.user.disabled_at ? (
                  <DangerButton
                    icon={<ShieldOff size={14} />}
                    label="비활성화 해제"
                    description="계정 접근 권한을 복원합니다."
                    tone="ok"
                    onClick={() =>
                      setPending({
                        kind: 'enable',
                        label: '비활성화 해제',
                        description: '이 계정이 다시 로그인 및 서비스 이용할 수 있어요.',
                        irreversible: false,
                        requiresReason: false,
                      })
                    }
                  />
                ) : (
                  <DangerButton
                    icon={<Ban size={14} />}
                    label="비활성화"
                    description="계정 접근을 차단하고 활성 구독을 cancel_scheduled 처리합니다."
                    onClick={() =>
                      setPending({
                        kind: 'disable',
                        label: '비활성화 처리',
                        description: '계정 접근을 즉시 차단하고, 활성 구독은 cancel_scheduled 로 전환돼요. 강제 로그아웃도 함께 실행됩니다. 비활성화 해제로 복원 가능해요.',
                        irreversible: false,
                        requiresReason: true,
                      })
                    }
                  />
                )}
                <DangerButton
                  icon={<UserX size={14} />}
                  label="탈퇴 처리 (운영자 대행)"
                  description="활성 구독 자동 cancel + tier free. 개인정보는 마스킹되고 정산/계약/결제·음원 이력과 식별자는 보존됩니다."
                  disabled={!!data.user.withdrawn_at || data.user.role === 'admin'}
                  disabledReason={
                    data.user.role === 'admin'
                      ? '관리자 계정은 탈퇴 처리할 수 없습니다'
                      : data.user.withdrawn_at
                        ? '이미 탈퇴 처리된 회원입니다'
                        : undefined
                  }
                  onClick={() =>
                    setPending({
                      kind: 'withdraw',
                      label: '탈퇴 처리 (운영자 대행)',
                      description: '활성 구독을 cancel_scheduled 로 전환하고 계정 접근을 즉시 차단해요. 개인정보(이름·연락처·주소 등)는 마스킹되며, 결제/계약/정산/음원 이력과 식별자(이메일·아티스트명·사업자번호)는 보존됩니다. 강제 로그아웃도 함께 실행됩니다.',
                      irreversible: true,
                      requiresReason: true,
                    })
                  }
                />
                {data.user.withdrawn_at &&
                  (!data.user.pii_masked_at ||
                    (data.user.membership_tier && data.user.membership_tier !== 'free')) && (
                    <DangerButton
                      icon={<UserX size={14} />}
                      label="탈퇴 상태 정리 / 마스킹 재실행"
                      description="이미 탈퇴된 회원의 누락된 개인정보 마스킹·요금제·구독취소를 보정합니다. 이력은 보존됩니다."
                      onClick={() =>
                        setPending({
                          kind: 'withdraw_repair',
                          label: '탈퇴 상태 정리 / 마스킹 재실행',
                          description:
                            '이미 탈퇴 처리된 회원의 누락 항목(개인정보 마스킹, 요금제 free, 활성 구독 cancel_scheduled)을 보정해요. 재탈퇴가 아니며, 결제/계약/정산/음원 이력과 식별자는 보존됩니다.',
                          irreversible: true,
                          requiresReason: true,
                        })
                      }
                    />
                  )}
                <DangerButton
                  icon={<Eye size={14} />}
                  label="개인정보 마스킹"
                  description="이름/연락처/주소 등 PII 를 NULL 화. 정산용 식별자는 보존."
                  disabled={!!data.user.pii_masked_at}
                  onClick={() =>
                    setPending({
                      kind: 'mask_pii',
                      label: '개인정보 마스킹',
                      description: 'users / artist_profiles / business_profiles 의 PII (full_name, phone, address, birth_date, CI/DI 등) 를 NULL 처리해요. nickname 은 "탈퇴회원_xxxxxxxx" 로 익명화돼요. 정산용 artist_name, auth.users.email 은 보존됩니다. 되돌릴 수 없어요.',
                      irreversible: true,
                      requiresReason: false,
                    })
                  }
                />
              </div>
              <p className="mt-3 text-[10px] leading-relaxed text-ink-dim">
                * 모든 위험 작업은 admin_operation_logs 에 영구 기록됩니다.<br />
                * 본인 계정 / 마지막 관리자 계정은 자동으로 보호돼요.<br />
                * hard delete (계정 완전 삭제) 는 정산/계약/결제 이력 무결성을 위해 UI 에서 노출하지 않습니다.
              </p>
            </section>
          </div>
        )}
      </div>

      {/* 위험 작업 2단계 confirm modal */}
      {pending && (
        <DangerConfirmModal
          pending={pending}
          busy={actionBusy}
          reasonText={reasonText}
          confirmText={confirmText}
          onChangeReason={setReasonText}
          onChangeConfirm={setConfirmText}
          onCancel={() => {
            if (actionBusy) return;
            setPending(null);
            setReasonText('');
            setConfirmText('');
          }}
          onConfirm={() => void execAction()}
        />
      )}
    </div>
  );
}

function DangerButton({
  icon,
  label,
  description,
  onClick,
  disabled,
  disabledReason,
  tone = 'danger',
}: {
  icon: React.ReactNode;
  label: string;
  description: string;
  onClick: () => void;
  disabled?: boolean;
  disabledReason?: string;
  tone?: 'danger' | 'ok';
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={disabled && disabledReason ? disabledReason : undefined}
      className={`group flex flex-col items-start gap-1 rounded-xl bg-bg-card p-3 text-left ring-1 transition disabled:opacity-40 disabled:pointer-events-none ${
        tone === 'ok'
          ? 'ring-green-500/30 hover:bg-green-500/20 hover:ring-green-500/50'
          : 'ring-rose-500/50 hover:bg-rose-500/20 hover:ring-red-500/50'
      }`}
    >
      <span
        className={`flex items-center gap-1.5 text-xs font-bold ${
          tone === 'ok' ? 'text-green-300' : 'text-slate-900 dark:text-red-200'
        }`}
      >
        {icon} {label}
      </span>
      <span className="text-[11px] leading-relaxed text-ink-mute">{description}</span>
      {disabled && disabledReason && (
        <span className="mt-0.5 text-[10px] font-semibold text-amber-300 dark:text-amber-300">
          {disabledReason}
        </span>
      )}
    </button>
  );
}

function DangerConfirmModal({
  pending,
  busy,
  reasonText,
  confirmText,
  onChangeReason,
  onChangeConfirm,
  onCancel,
  onConfirm,
}: {
  pending: PendingAction;
  busy: boolean;
  reasonText: string;
  confirmText: string;
  onChangeReason: (v: string) => void;
  onChangeConfirm: (v: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const reasonOk = !pending.requiresReason || reasonText.trim().length >= 2;
  const confirmOk = confirmText.trim() === '확인';
  const canSubmit = reasonOk && confirmOk && !busy;

  return (
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
      onClick={onCancel}
    >
      <div
        className="w-full max-w-md space-y-4 rounded-2xl bg-bg-soft p-5 ring-1 ring-line/15"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-rose-500/25 text-red-300">
            <AlertTriangle size={18} />
          </div>
          <div className="flex-1">
            <h3 className="text-base font-bold">{pending.label}</h3>
            <p className="mt-1 text-xs leading-relaxed text-ink-mute">{pending.description}</p>
            {pending.irreversible && (
              <p className="mt-2 text-[11px] font-bold text-red-300">⚠ 이 작업은 되돌릴 수 없어요.</p>
            )}
          </div>
        </div>

        {pending.requiresReason && (
          <div className="space-y-1">
            <label className="text-[11px] font-bold uppercase tracking-wider text-ink-mute">
              사유 (2자 이상)
            </label>
            <input
              type="text"
              value={reasonText}
              onChange={(e) => onChangeReason(e.target.value)}
              placeholder="예: 약관 위반 / 본인 요청 / 어뷰징"
              disabled={busy}
              className="input text-sm"
            />
          </div>
        )}

        <div className="space-y-1">
          <label className="text-[11px] font-bold uppercase tracking-wider text-ink-mute">
            진행하려면 <code className="font-mono">확인</code> 을 입력하세요
          </label>
          <input
            type="text"
            value={confirmText}
            onChange={(e) => onChangeConfirm(e.target.value)}
            placeholder="확인"
            disabled={busy}
            className="input text-sm"
          />
        </div>

        <div className="flex gap-2 pt-1">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="btn-ghost flex-1 py-2.5 text-sm"
          >
            취소
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={!canSubmit}
            className="flex-1 rounded-full bg-red-500/90 px-4 py-2.5 text-sm font-bold text-white ring-1 ring-white/15 transition hover:bg-red-500 disabled:opacity-40 disabled:pointer-events-none"
          >
            {busy ? '처리 중…' : '실행'}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 한 줄 — 값이 있으면 눌러서 복사된다. 전화는 바로 걸 수 있게 한다. */
function ContactLine({
  label, value, href,
}: { label: string; value: string | null | undefined; href?: string }) {
  const text = (value ?? '').toString().trim();
  if (!text) return null;
  return (
    <div className="flex items-start justify-between gap-3 border-t border-line/10 py-1.5 first:border-t-0">
      <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wider text-ink-dim">
        {label}
      </span>
      <span className="flex min-w-0 items-center gap-1.5">
        {href ? (
          <a href={href} className="truncate text-sm font-semibold text-accent underline">{text}</a>
        ) : (
          <span className="truncate text-sm font-semibold">{text}</span>
        )}
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(text)
              .then(() => toast.success(`${label} 복사`))
              .catch(() => toast.info(text));
          }}
          aria-label={`${label} 복사`}
          className="shrink-0 rounded p-0.5 text-ink-dim hover:text-ink"
        >
          <Copy size={12} />
        </button>
      </span>
    </div>
  );
}

/**
 * 연락 정보 카드.
 *
 * 전에는 이메일과 닉네임만 보여서, 해지하겠다는 회원에게 전화 한 통 할 수가 없었다.
 * 전화번호·실명·주소·사업자 정보는 가입 때 이미 받아 저장돼 있었고 조회 경로만 없었다.
 *
 * 무료체험 상태를 같이 띄운다 — 체험 종료 직전이 해지방어가 가장 급한 시점이다.
 */
function ContactCard({ detail }: { detail: MemberDetailType }) {
  const c = detail.contact;
  const b = detail.business;
  const masked = !!detail.user.pii_masked_at;
  // 아티스트는 가입 경로가 달라 연락처가 별도 프로필에 있다. 사용자 레코드가 비면 그쪽을 쓴다.
  const name = c?.full_name || c?.artist_real_name || null;
  const phone = c?.phone || c?.artist_phone || null;
  const address = c?.address || c?.artist_address || null;
  const hasAny = !!(name || phone || address || c?.birth_date || b?.business_number || b?.store_name);

  return (
    <div className="space-y-2 rounded-xl bg-bg-soft p-3 ring-1 ring-line/10">
      <div className="flex items-center gap-1.5">
        <Phone size={12} className="text-ink-mute" />
        <p className="text-[10px] font-bold uppercase tracking-wider text-ink-mute">연락 정보</p>
      </div>

      {masked && (
        <Alert tone="warning">
          개인정보가 마스킹된 회원입니다. 아래 값은 마스킹된 상태로 저장된 것입니다.
        </Alert>
      )}

      {!hasAny ? (
        <p className="py-2 text-xs text-ink-dim">
          저장된 연락 정보가 없습니다. 가입 단계를 끝내지 않았거나 소셜 로그인만 한 회원입니다.
        </p>
      ) : (
        <div>
          <ContactLine label="이름" value={name} />
          <ContactLine label="전화" value={phone} href={phone ? `tel:${phone.replace(/[^0-9+]/g, '')}` : undefined} />
          <ContactLine label="이메일" value={detail.user.email} href={detail.user.email ? `mailto:${detail.user.email}` : undefined} />
          <ContactLine label="주소" value={address} />
          <ContactLine label="생년월일" value={c?.birth_date} />
          <ContactLine
            label="본인확인"
            value={c?.identity_verified ? `완료${c.identity_provider ? ` (${c.identity_provider})` : ''}` : null}
          />
          <ContactLine label="영업담당" value={c?.sales_agent_code} />
        </div>
      )}

      {/* 체험 종료가 임박한 회원이 곧 해지 후보다. */}
      {(c?.is_trial_active || c?.free_trial_ends_at) && (
        <div className="rounded-lg bg-bg-card px-2.5 py-2">
          <p className="text-[10px] font-bold uppercase tracking-wider text-ink-dim">무료체험</p>
          <p className="mt-0.5 text-sm font-semibold">
            {c?.is_trial_active ? '진행 중' : '종료'}
            {c?.free_trial_ends_at ? ` · ${new Date(c.free_trial_ends_at).toLocaleDateString('ko-KR')}까지` : ''}
          </p>
        </div>
      )}

      {b && (b.business_number || b.store_name) && (
        <div className="rounded-lg bg-bg-card px-2.5 py-2">
          <p className="text-[10px] font-bold uppercase tracking-wider text-ink-dim">사업자 · 매장</p>
          <div className="mt-0.5">
            <ContactLine label="상호" value={b.business_name} />
            <ContactLine label="대표자" value={b.representative_name} />
            <ContactLine label="사업자번호" value={b.business_number} />
            <ContactLine label="사업장" value={b.business_address} />
            <ContactLine label="업태" value={b.business_type} />
            <ContactLine label="매장명" value={b.store_name} />
            <ContactLine label="업종" value={b.store_category} />
            <ContactLine
              label="영업시간"
              value={b.open_time && b.close_time ? `${b.open_time} ~ ${b.close_time}` : null}
            />
            <ContactLine
              label="진위확인"
              value={b.business_verified ? '완료' : (b.verification_status || null)}
            />
          </div>
        </div>
      )}
    </div>
  );
}

const BILLING_STATUS_LABEL: Record<string, string> = {
  paid: '결제 성공',
  failed: '실패',
  provider_rejected: '카드사 거절',
  unknown: '응답 없음',
  skipped: '건너뜀 (카드 미등록)',
  eligible: '청구 대기',
  attempted: '시도',
  requesting: '요청 중',
  accepted: '접수',
  provider_accepted: '승인',
  awaiting_webhook: '입금 확인 대기',
  reconciled: '정산 보정',
};

/**
 * 정기결제 청구 시도 이력.
 *
 * 실패만 보여주면 "원래 결제가 안 되던 회원"인지 "이번에 처음 막힌 회원"인지
 * 구분이 안 돼서 성공 건까지 같이 세워 둔다. 카드 거절이 쌓이는 회원은
 * 해지 버튼을 누르기 전에 연락할 수 있는 회원이다.
 */
function BillingFailureCard({ detail }: { detail: MemberDetailType }) {
  const billing = detail.billing_failures;
  if (!billing) return null;
  const { charges, notifications, failure_count_90d, last_failure_at, last_paid_at } = billing;
  if (charges.length === 0 && notifications.length === 0 && failure_count_90d === 0) return null;

  return (
    <ListSection
      icon={<CreditCard size={14} />}
      title={`정기결제 청구 (최근 ${charges.length}건)`}
    >
      {failure_count_90d > 0 && (
        <div className="border-t border-line/10 px-3 py-2 first:border-t-0">
          <p className="flex items-center gap-1.5 text-sm font-semibold text-rose-300">
            <AlertTriangle size={13} /> 최근 90일 결제 실패 {failure_count_90d}건
          </p>
          <p className="mt-0.5 text-xs text-ink-mute">
            마지막 실패 {last_failure_at ? fmtDateTime(last_failure_at) : '—'}
            {' · '}
            마지막 성공 {last_paid_at ? fmtDateTime(last_paid_at) : '없음'}
          </p>
        </div>
      )}

      {charges.length === 0 ? (
        <Empty>청구 시도 기록이 없어요</Empty>
      ) : (
        charges.map((c) => {
          const failed = isBillingFailure(c.status);
          return (
            <Row key={c.id}>
              <div className="min-w-0">
                <p className="text-sm font-semibold">
                  {c.amount != null ? `₩${c.amount.toLocaleString()}` : '—'}
                  <span className={`ml-2 text-xs font-bold ${failed ? 'text-rose-300' : 'text-ink-mute'}`}>
                    {failed && <AlertTriangle size={10} className="mr-0.5 inline align-[-1px]" />}
                    {BILLING_STATUS_LABEL[c.status] ?? c.status}
                  </span>
                </p>
                <p className="text-xs text-ink-mute">
                  {PLAN_LABEL[c.plan_type ?? ''] ?? c.plan_type ?? '—'}
                  {c.operation_type ? ` · ${c.operation_type}` : ''}
                  {c.payapp_state ? ` · state ${c.payapp_state}` : ''}
                </p>
                {c.error_message && (
                  <p className="mt-0.5 break-words text-[11px] text-rose-200/80">{c.error_message}</p>
                )}
              </div>
              <span className="shrink-0 text-xs text-ink-dim">
                {c.requested_at ? new Date(c.requested_at).toLocaleDateString('ko-KR') : '—'}
              </span>
            </Row>
          );
        })
      )}

      {/* 안내가 실제로 전달됐는지. 알림이 실패하면 회원은 결제가 막힌 줄도 모른 채 해지된다. */}
      {notifications.length > 0 && (
        <div className="border-t border-line/10 px-3 py-2">
          <p className="mb-1 text-[10px] font-bold uppercase tracking-wider text-ink-dim">
            결제 실패 안내 발송
          </p>
          {notifications.map((n, i) => (
            <p key={i} className="text-xs text-ink-mute">
              {n.channel ?? '—'} · {n.template_type ?? '—'} ·{' '}
              <span className={n.status === 'sent' ? 'text-ink-mute' : 'text-rose-300'}>
                {n.status ?? '—'}
                {n.failure_code ? ` (${n.failure_code})` : ''}
              </span>
              {' · '}
              {new Date(n.sent_at ?? n.created_at).toLocaleDateString('ko-KR')}
            </p>
          ))}
        </div>
      )}
    </ListSection>
  );
}

/**
 * 최근 6개월 재생량 추이.
 *
 * 해지는 결제일보다 먼저 재생량에서 보인다 — 매장이 다른 서비스로 갈아타면
 * 구독은 살아 있어도 재생이 먼저 끊긴다. 진행 중인 달은 아직 덜 쌓여서
 * 비교에서 빼고(판정은 memberChurnSignals), 막대만 흐리게 그린다.
 */
function PlaybackTrendCard({ trend }: { trend: MemberDetailType['playback_trend'] }) {
  if (!trend || trend.length === 0) return null;
  const thisMonth = currentKstMonth();
  const max = Math.max(...trend.map((p) => p.listened_seconds), 1);
  const drop = playbackDrop(trend);

  return (
    <section>
      <h4 className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-ink-mute">
        <TrendingDown size={14} /> 재생량 추이 (최근 6개월)
      </h4>
      <div className="space-y-2 rounded-xl bg-bg-card p-3 ring-1 ring-line/10">
        {drop?.severe && (
          <p className="flex items-center gap-1.5 text-xs font-semibold text-rose-300">
            <AlertTriangle size={13} />
            {drop.previous.month} 대비 {drop.latest.month} 청취 {drop.dropPercent}% 감소 — 이탈 신호
          </p>
        )}
        <div className="flex items-end gap-[2px]" role="img"
             aria-label={trend.map((p) => `${p.month} ${fmtTime(p.listened_seconds)}`).join(', ')}>
          {trend.map((p) => {
            const partial = p.month === thisMonth;
            return (
              <div key={p.month} className="flex flex-1 flex-col items-center gap-1">
                <span className="text-[9px] tabular-nums text-ink-dim">
                  {p.listened_seconds > 0 ? Math.round(p.listened_seconds / 3600) : 0}h
                </span>
                <div
                  className={`w-full rounded-t ${partial ? 'bg-accent/40' : 'bg-accent'}`}
                  style={{ height: `${Math.max(2, (p.listened_seconds / max) * 56)}px` }}
                  title={`${p.month} · ${fmtTime(p.listened_seconds)} · ${p.plays.toLocaleString()}회`}
                />
                <span className="text-[9px] text-ink-dim">{p.month.slice(5)}월</span>
              </div>
            );
          })}
        </div>
        <p className="text-[10px] text-ink-dim">
          막대는 월 청취 시간. {thisMonth.slice(5)}월은 진행 중이라 비교에서 제외한다.
        </p>
      </div>
    </section>
  );
}

function KV({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-bg-card px-3 py-2">
      <p className="text-[10px] font-bold uppercase tracking-wider text-ink-dim">{label}</p>
      <p className="mt-0.5 text-sm font-semibold">{value}</p>
    </div>
  );
}

function PlanButton({
  icon, label, active, onClick,
}: {
  icon: React.ReactNode;
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold ring-1 transition ${
        active
          ? 'bg-accent/15 text-accent ring-accent/30'
          : 'bg-bg-card text-ink-mute ring-line/20 hover:bg-bg-hover'
      }`}
    >
      {icon} {label}
      {active && <span className="ml-0.5 text-[9px] opacity-70">(현재)</span>}
    </button>
  );
}

function Stat({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  return (
    <div className="rounded-xl bg-bg-card px-3 py-2.5">
      <p className="flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-ink-dim">
        {icon} {label}
      </p>
      <p className="mt-1 text-base font-extrabold">{value}</p>
    </div>
  );
}

function ListSection({
  icon,
  title,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section>
      <h4 className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-ink-mute">
        {icon} {title}
      </h4>
      <div className="overflow-hidden rounded-xl bg-bg-card ring-1 ring-line/10">{children}</div>
    </section>
  );
}

function Row({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 border-t border-line/10 px-3 py-2 text-sm first:border-t-0">
      {children}
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="px-3 py-4 text-center text-xs text-ink-dim">{children}</p>;
}
