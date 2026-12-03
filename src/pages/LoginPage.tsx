import { useEffect, useState } from 'react';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { Mail, Lock, AlertCircle, ArrowLeft } from 'lucide-react';
import Alert from '@/components/Alert';
import { useAuthStore } from '@/store/authStore';
import { isSupabaseConfigured } from '@/lib/supabase';
import { isKakaoLoginEnabled } from '@/lib/kakao';
import { isAppleLoginEnabled } from '@/lib/appleLogin';
import { detectInAppBrowser, isPwaStandalone, needsExternalBrowserForGoogle, type InAppBrowserName } from '@/lib/inAppBrowser';
import { isNativeApp } from '@/lib/native';
import {
  isBrowserOpenFailure,
  nativeOAuthMessage,
  NO_BROWSER_MESSAGE,
  PROVIDER_BLOCKED_MESSAGE,
} from '@/lib/oauthOutcome';
import SignupTypeSelector, { type AccountType } from '@/components/auth/SignupTypeSelector';
import IndividualSignupForm from '@/components/auth/IndividualSignupForm';
import BusinessSignupForm from '@/components/auth/BusinessSignupForm';
import ArtistSignupForm from '@/components/auth/ArtistSignupForm';
import ArtistWebOnlyNotice from '@/components/artist/ArtistWebOnlyNotice';
import { artistToolsInApp } from '@/lib/artistAppGate';
import EnterpriseHqSignupForm from '@/components/auth/EnterpriseHqSignupForm';
import EnterpriseBrandSignupForm from '@/components/auth/EnterpriseBrandSignupForm';
import EnterpriseStoreSignupForm from '@/components/auth/EnterpriseStoreSignupForm';
import InAppBrowserWarningModal from '@/components/auth/InAppBrowserWarningModal';
import Logo from '@/components/Logo';
import { friendlyError } from '@/lib/errorMessages';

type Mode =
  | 'signin'
  | 'signup-type'
  | 'signup-individual'
  | 'signup-business'
  | 'signup-artist'
  | 'signup-enterprise-hq'          // Brand Registry 자동 매칭 flow (기본, Phase 3-2+)
  | 'signup-enterprise-hq-legacy'   // 0363 invite code flow (URL only, 카드 노출 X)
  | 'signup-enterprise-store';

const FIRST_ROUTE_KEY = 'srr-first-route-done';

function firstRouteFor(accountType: string | undefined | null): string {
  switch (accountType) {
    case 'business':
      return '/business';
    case 'artist':
      return '/artist';
    default:
      return '/';
  }
}

export default function LoginPage() {
  const { session, signInWithPassword, signInWithGoogle, signInWithKakao, signInWithApple, resendSignupEmail } = useAuthStore();
  const profile = useAuthStore((s) => s.profile);
  const isProfileReady = useAuthStore((s) => s.isProfileReady);
  const location = useLocation();
  // 로그인 게이트(SubscriptionGate) 또는 공유 링크에서 넘어온 returnTo URL.
  // 명시적 returnTo 있으면 그곳으로, 없고 첫 로그인이면 account_type 기반 분기.
  const explicitReturn = (location.state as { from?: string } | null)?.from ?? null;
  function computeTarget(): string {
    if (explicitReturn) return explicitReturn;
    let done = false;
    try {
      done = localStorage.getItem(FIRST_ROUTE_KEY) === 'true';
    } catch {
      /* noop */
    }
    if (done) return '/';
    try {
      localStorage.setItem(FIRST_ROUTE_KEY, 'true');
    } catch {
      /* noop */
    }
    return firstRouteFor(profile?.account_type);
  }
  const [mode, setMode] = useState<Mode>('signin');
  // Phase 1-9 — 초대 링크 prefill (?signup=enterprise-hq&brand=...&code=...)
  const [enterprisePrefill, setEnterprisePrefill] = useState<{
    brandName: string; inviteCode: string;
  } | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [signupDone, setSignupDone] = useState(false);
  const [signupEmail, setSignupEmail] = useState<string | null>(null);
  const [resending, setResending] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);
  const [googleBusy, setGoogleBusy] = useState(false);
  const [kakaoBusy, setKakaoBusy] = useState(false);
  const [appleBusy, setAppleBusy] = useState(false);
  // X6.33: PWA standalone 케이스도 같은 모달 흐름 사용 — isPwa flag 로 분기.
  const [inAppWarning, setInAppWarning] = useState<{
    label: string | null;
    name: InAppBrowserName | null;
    isPwa: boolean;
  } | null>(null);
  // X6.26 — Google OAuth callback 에서 error 가 붙어 돌아오면 친절한 메시지로 노출.
  // AuthCallbackPage 가 `?error=oauth_callback_failed` 로 redirect 함.
  const [searchParams, setSearchParams] = useSearchParams();
  useEffect(() => {
    const errParam = searchParams.get('error');
    if (errParam) {
      setError(
        '앱 내 브라우저 또는 회사/학교 Google 계정에서는 로그인이 제한될 수 있습니다. ' +
          'Chrome 또는 Safari에서 다시 시도하거나, 이메일로 가입/로그인해주세요.',
      );
      // URL 정리 — 새로고침 시 에러 반복 방지
      const next = new URLSearchParams(searchParams);
      next.delete('error');
      setSearchParams(next, { replace: true });
    }

    // Phase 1-9 / Phase 3-2 — 초대 링크 prefill
    // /login?signup=enterprise-hq&brand=<encoded>&code=<encoded>          → Brand Registry (기본, Phase 3-2+)
    // /login?signup=enterprise-brand&brand=<encoded>&code=<encoded>       → alias (backward compat) → Brand Registry
    // /login?signup=enterprise-hq-legacy&brand=<encoded>&code=<encoded>   → 0363 invite (legacy, 카드 없음)
    // /login?signup=enterprise-store&brand=<encoded>&code=<encoded>       → 매장 초대
    const signupParam = searchParams.get('signup');
    if (
      signupParam === 'enterprise-hq'
      || signupParam === 'enterprise-brand'
      || signupParam === 'enterprise-hq-legacy'
      || signupParam === 'enterprise-store'
    ) {
      const brand = searchParams.get('brand') ?? '';
      const code = searchParams.get('code') ?? '';
      const nextMode: Mode =
        signupParam === 'enterprise-hq'         ? 'signup-enterprise-hq'
      : signupParam === 'enterprise-brand'      ? 'signup-enterprise-hq'          // alias
      : signupParam === 'enterprise-hq-legacy'  ? 'signup-enterprise-hq-legacy'   // 0363 invite
      :                                           'signup-enterprise-store';
      setMode(nextMode);
      setEnterprisePrefill({ brandName: brand, inviteCode: code });
      // URL 정리 — 새로고침 시 prefill 반복 안내 방지
      const next = new URLSearchParams(searchParams);
      next.delete('signup'); next.delete('brand'); next.delete('code');
      setSearchParams(next, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 60초 쿨다운 타이머 — Supabase resend rate limit 회피 + 사용자 피드백.
  function startResendCooldown() {
    setResendCooldown(60);
    const id = window.setInterval(() => {
      setResendCooldown((s) => {
        if (s <= 1) {
          window.clearInterval(id);
          return 0;
        }
        return s - 1;
      });
    }, 1000);
  }

  async function handleResend(targetEmail: string) {
    if (!targetEmail || resending || resendCooldown > 0) return;
    setResending(true);
    setError(null);
    try {
      await resendSignupEmail(targetEmail);
      // 토스트 + 쿨다운 시작. UI 에 "60초 후 다시" 노출.
      const { toast } = await import('@/store/toastStore');
      toast.success('인증 메일을 다시 보냈어요. 받은편지함과 스팸함을 확인해주세요.');
      startResendCooldown();
    } catch (err) {
      // X6.38: 친화 메시지 매핑 (rate limit 등). 매칭 안 되면 '재발송 실패'
      setError(friendlyError(err, '재발송 실패'));
    } finally {
      setResending(false);
    }
  }

  async function onGoogleSignIn() {
    setError(null);
    // X6.26 — 인앱브라우저 (카카오톡/인스타/네이버앱 등) 에서는 Google 이 정책상
    // OAuth 를 차단하는 경우가 많아, 진행 전 안내 모달부터 띄움.
    // X6.33 — PWA standalone 모드 (홈 화면 추가 후 앱 실행) 도 Google 이
    // 브라우저 UI 부재를 이유로 disallowed_useragent 로 차단. 동일 모달 노출.
    const det = detectInAppBrowser();
    const pwa = isPwaStandalone();
    // 우리 앱은 Google 로그인을 시스템 브라우저로 열므로 안내 없이 바로 진행한다.
    if (needsExternalBrowserForGoogle({ native: isNativeApp(), inApp: det.isInApp, pwa })) {
      setInAppWarning({ label: det.label, name: det.name, isPwa: pwa });
      return;
    }
    setGoogleBusy(true);
    try {
      // 웹: redirectTo 로 페이지가 떠나므로 null 이 오거나 아예 도달하지 않는다.
      // 앱: 시스템 브라우저 왕복이 끝날 때까지 기다렸다가 결말을 돌려준다.
      const outcome = await signInWithGoogle();
      if (outcome) setError(nativeOAuthMessage(outcome));
    } catch (err) {
      // raw provider 에러 노출 금지 — 사용자에게는 친절한 안내만.
      const raw = err instanceof Error ? err.message : '';
      // 진단용으로 콘솔에만 raw 흔적.

      if (raw) console.warn('[google-oauth]', raw);
      setError(isBrowserOpenFailure(raw) ? NO_BROWSER_MESSAGE : PROVIDER_BLOCKED_MESSAGE);
    } finally {
      // 예전에는 성공 경로에서 이걸 풀지 않았다. 웹은 페이지가 떠나니 티가 안 났지만
      // 앱은 같은 화면에 남아서 버튼이 "Google 처리 중…" 으로 영구히 잠겼다.
      setGoogleBusy(false);
    }
  }

  async function onAppleSignIn() {
    setError(null);
    setAppleBusy(true);
    try {
      const outcome = await signInWithApple();
      if (outcome) setError(nativeOAuthMessage(outcome));
    } catch (err) {
      const raw = err instanceof Error ? err.message : '';
      if (raw) console.warn('[apple-oauth]', raw);
      setError(isBrowserOpenFailure(raw) ? NO_BROWSER_MESSAGE : 'Apple 로그인을 완료하지 못했어요. 잠시 후 다시 시도하거나 이메일로 로그인해주세요.');
    } finally {
      setAppleBusy(false);
    }
  }

  async function onKakaoSignIn() {
    setError(null);
    setKakaoBusy(true);
    try {
      const outcome = await signInWithKakao();
      if (outcome) setError(nativeOAuthMessage(outcome));
    } catch (err) {
      const raw = err instanceof Error ? err.message : '';
      // Supabase 에서 카카오 provider 비활성화일 때 raw JSON 메시지가 노출되는 것 방지.
      const friendly = /provider.*not.*enabled|unsupported provider|validation_failed/i.test(raw)
        ? '카카오 로그인 설정이 완료되지 않았습니다. 잠시 후 다시 시도하거나 운영팀에 문의해주세요.'
        : raw || '카카오 로그인에 실패했어요.';
      setError(friendly);
      const { toast } = await import('@/store/toastStore');
      toast.error(friendly);
    } finally {
      // 구글과 같은 이유 — 앱에서는 성공/취소 어느 쪽이든 이 화면에 남으므로 반드시 푼다.
      setKakaoBusy(false);
    }
  }

  // profile 로드 끝나기 전엔 분기가 부정확 — session 있고 profile ready 일 때만 navigate.
  // (profile 로드 도중엔 기존 LoginPage UI 가 잠깐 보이지만 곧 redirect.)
  if (session && isProfileReady) return <Navigate to={computeTarget()} replace />;

  async function onSignIn(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await signInWithPassword(email, password);
    } catch (err) {
      // X6.38: 친화 메시지 (Invalid login credentials → "이메일/비밀번호 불일치" 등)
      setError(friendlyError(err, '이메일 또는 비밀번호가 올바르지 않습니다.'));
    } finally {
      setBusy(false);
    }
  }

  function onTypeSelect(t: AccountType) {
    if (t === 'individual') setMode('signup-individual');
    else if (t === 'business') setMode('signup-business');
    else if (t === 'artist') setMode('signup-artist');
    // 엔터프라이즈 본사 카드 → 발급된 HQ 초대코드(hq_invite_code) 가입 flow.
    // (본사에 배포한 코드가 hq_invite_code 이므로 그 코드로 바로 가입. Brand Registry
    //  자동매칭 flow 는 ?signup=enterprise-brand URL 로 유지.)
    else if (t === 'enterprise-hq') setMode('signup-enterprise-hq-legacy');
    else setMode('signup-enterprise-store');
  }

  const showBackButton = mode !== 'signin';

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-bg px-6 pt-safe pb-safe">
      <div className="w-full max-w-md space-y-6 animate-fade-in py-10">
        <div className="space-y-2 text-center">
          <Logo size={56} className="mx-auto rounded-2xl" />
          <h1 className="text-2xl font-bold tracking-tight">듣다</h1>
          <p className="text-sm text-ink-mute">상황에 어울리는 음악, 흐르듯 자연스럽게.</p>
        </div>

        {!isSupabaseConfigured && (
          <div className="flex items-start gap-2 rounded-xl border border-yellow-500/40 bg-yellow-500/20 p-3 text-xs text-slate-900 dark:text-yellow-200">
            <AlertCircle size={16} className="mt-0.5 shrink-0" />
            <div>
              Supabase 환경 변수가 설정되지 않았어요. <br />
              <code className="font-mono">.env</code>에{' '}
              <code className="font-mono">VITE_SUPABASE_URL</code>,{' '}
              <code className="font-mono">VITE_SUPABASE_ANON_KEY</code>를 추가해주세요.
            </div>
          </div>
        )}

        {showBackButton && (
          <button
            type="button"
            onClick={() => setMode(mode === 'signup-type' ? 'signin' : 'signup-type')}
            className="inline-flex items-center gap-1 text-xs text-ink-mute hover:text-ink"
          >
            <ArrowLeft size={12} /> 뒤로
          </button>
        )}

        {signupDone ? (
          <div className="space-y-3 rounded-2xl bg-bg-card p-5 text-center">
            <p className="text-sm font-semibold">회원가입 신청 완료</p>
            <p className="text-xs text-ink-mute">
              이메일 인증 메일을 확인한 뒤 로그인해주세요.
              {signupEmail && (
                <>
                  <br />
                  <span className="mt-1 inline-block font-mono text-[11px] text-ink">
                    {signupEmail}
                  </span>{' '}
                  로 발송됨
                </>
              )}
            </p>
            {error && <Alert tone="error">{error}</Alert>}
            <div className="space-y-2 pt-1">
              <button
                type="button"
                onClick={() => signupEmail && void handleResend(signupEmail)}
                disabled={!signupEmail || resending || resendCooldown > 0}
                className="btn-ghost w-full py-2.5 text-sm disabled:opacity-50"
              >
                {resending
                  ? '재발송 중…'
                  : resendCooldown > 0
                    ? `재발송 (${resendCooldown}초 후 가능)`
                    : '메일 다시 보내기'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setSignupDone(false);
                  setError(null);
                  setMode('signin');
                }}
                className="btn-primary w-full"
              >
                로그인 화면으로
              </button>
            </div>
            <p className="text-[10px] text-ink-dim">
              메일이 안 오면 스팸함을 확인하고, 60초 후 다시 보내기를 눌러주세요.
            </p>
          </div>
        ) : (
          <>
            {mode === 'signin' && (
              <form onSubmit={onSignIn} className="space-y-3">
                <div className="relative">
                  <Mail size={16} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-ink-dim" />
                  <input
                    id="email-input"
                    type="email"
                    required
                    autoComplete="email"
                    placeholder="이메일"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="input pl-10"
                  />
                </div>
                <div className="relative">
                  <Lock size={16} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-ink-dim" />
                  <input
                    type="password"
                    required
                    minLength={6}
                    autoComplete="current-password"
                    placeholder="비밀번호 (6자 이상)"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="input pl-10"
                  />
                </div>

                {error && <Alert tone="error">{error}</Alert>}

                <button type="submit" disabled={busy} className="btn-primary w-full py-3">
                  {busy ? '잠시만요…' : '로그인'}
                </button>

                {/* 이메일 인증 미수신 도움 — signin 모드에 늘 노출 */}
                <button
                  type="button"
                  onClick={() => {
                    const v = email.trim();
                    if (!v) {
                      setError('재발송할 이메일을 위쪽에 먼저 입력해주세요.');
                      return;
                    }
                    void handleResend(v);
                  }}
                  disabled={resending || resendCooldown > 0}
                  className="block w-full text-center text-[11px] text-ink-mute hover:text-ink disabled:opacity-50"
                >
                  {resending
                    ? '재발송 중…'
                    : resendCooldown > 0
                      ? `재발송 (${resendCooldown}초 후 가능)`
                      : '인증 메일이 안 왔어요 — 재발송'}
                </button>
                <div className="flex items-center justify-center gap-3 text-[12px] text-ink-mute">
                  <Link to="/auth/find?tab=id" className="hover:text-ink">아이디 찾기</Link>
                  <span aria-hidden className="text-ink-dim">·</span>
                  <Link to="/auth/find?tab=password" className="hover:text-ink">비밀번호 찾기</Link>
                </div>
              </form>
            )}

            {mode === 'signup-type' && (
              <div className="space-y-3">
                <p className="text-center text-sm text-ink-mute">회원 유형을 선택해주세요</p>
                <SignupTypeSelector value={null} onSelect={onTypeSelect} />
              </div>
            )}

            {mode === 'signup-individual' && (
              <IndividualSignupForm
                onDone={(submittedEmail) => {
                  setSignupEmail(submittedEmail);
                  setSignupDone(true);
                }}
              />
            )}

            {mode === 'signup-business' && (
              <BusinessSignupForm
                onDone={(submittedEmail) => {
                  setSignupEmail(submittedEmail);
                  setSignupDone(true);
                }}
              />
            )}

            {/* 앱에서는 아티스트 가입 폼을 열지 않는다(App Store 3.1.1, artistAppGate.ts). */}
            {mode === 'signup-artist' && !artistToolsInApp() && <ArtistWebOnlyNotice />}
            {mode === 'signup-artist' && artistToolsInApp() && (
              <ArtistSignupForm
                onDone={(submittedEmail) => {
                  setSignupEmail(submittedEmail);
                  setSignupDone(true);
                }}
              />
            )}

            {/*
              Phase 3-2+ — 엔터프라이즈 본사 카드는 Brand Registry 자동 매칭 flow 를 기본으로 사용.
              validate_brand_registry_signup / claim_brand_registry_enterprise RPC 흐름.
              성공 시 enterprise_accounts + contract 자동 생성 + 관리자 승인 대기 상태.
            */}
            {mode === 'signup-enterprise-hq' && (
              <EnterpriseBrandSignupForm
                initialBrandName={enterprisePrefill?.brandName ?? ''}
                initialBrandCode={enterprisePrefill?.inviteCode ?? ''}
                onDone={(submittedEmail) => {
                  setSignupEmail(submittedEmail);
                  setSignupDone(true);
                }}
              />
            )}

            {/*
              Legacy — 0363 invite code flow. 사용자 노출 카드 없음.
              /login?signup=enterprise-hq-legacy&brand=X&code=Y 로만 접근 가능.
              기존 발급된 초대 코드가 있는 본사 담당자용 backward-compat.
            */}
            {mode === 'signup-enterprise-hq-legacy' && (
              <EnterpriseHqSignupForm
                initialBrandName={enterprisePrefill?.brandName ?? ''}
                initialInviteCode={enterprisePrefill?.inviteCode ?? ''}
                onDone={(submittedEmail) => {
                  setSignupEmail(submittedEmail);
                  setSignupDone(true);
                }}
              />
            )}

            {mode === 'signup-enterprise-store' && (
              <EnterpriseStoreSignupForm
                initialBrandName={enterprisePrefill?.brandName ?? ''}
                initialInviteCode={enterprisePrefill?.inviteCode ?? ''}
                onDone={(submittedEmail) => {
                  setSignupEmail(submittedEmail);
                  setSignupDone(true);
                }}
              />
            )}

            {(mode === 'signin' || mode === 'signup-type') && (
              <>
                <div className="relative flex items-center gap-3 text-xs text-ink-dim">
                  <div className="h-px flex-1 bg-ink/10" />
                  <span>또는</span>
                  <div className="h-px flex-1 bg-ink/10" />
                </div>

                {/* Sign in with Apple — iOS 앱 필수(App Store 지침 4.8). 애플 가이드에 맞춰
                    검정 바탕 · 흰 로고, 다른 로그인 버튼과 같은 크기·위치 비중. */}
                {isAppleLoginEnabled() && (
                  <button
                    type="button"
                    onClick={onAppleSignIn}
                    disabled={appleBusy}
                    className="flex w-full items-center justify-center gap-2.5 rounded-full bg-black px-4 py-3 text-sm font-semibold text-white shadow-card ring-1 ring-white/15 transition hover:bg-neutral-900 active:scale-[0.98] disabled:opacity-60 disabled:pointer-events-none"
                    aria-label={mode === 'signin' ? 'Apple로 로그인' : 'Apple로 회원가입'}
                  >
                    {appleBusy ? (
                      <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                    ) : (
                      <AppleLogo />
                    )}
                    <span>
                      {appleBusy
                        ? 'Apple 처리 중…'
                        : mode === 'signin'
                          ? 'Apple로 로그인'
                          : 'Apple로 회원가입'}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={onGoogleSignIn}
                  disabled={googleBusy}
                  className="flex w-full items-center justify-center gap-2.5 rounded-full bg-white px-4 py-3 text-sm font-semibold text-[#1f1f1f] shadow-card ring-1 ring-black/10 transition hover:bg-neutral-100 active:scale-[0.98] disabled:opacity-60 disabled:pointer-events-none"
                >
                  {googleBusy ? (
                    <span className="h-4 w-4 animate-spin rounded-full border-2 border-[#1f1f1f]/30 border-t-[#1f1f1f]" />
                  ) : (
                    <GoogleLogo />
                  )}
                  <span>
                    {googleBusy
                      ? 'Google 처리 중…'
                      : mode === 'signin'
                        ? 'Google로 로그인'
                        : 'Google로 회원가입'}
                  </span>
                </button>

                {/* X6.13 — 카카오 OAuth 활성화 전까지 UI 숨김.
                    심사 통과 후 VITE_ENABLE_KAKAO_LOGIN=true 로 재오픈.
                    핸들러/상태는 그대로 유지. */}
                {isKakaoLoginEnabled() && (
                  <button
                    type="button"
                    onClick={onKakaoSignIn}
                    disabled={kakaoBusy}
                    className="flex w-full items-center justify-center gap-2.5 rounded-full bg-[#FEE500] px-4 py-3 text-sm font-semibold text-[#191919]/85 shadow-card ring-1 ring-black/10 transition hover:bg-[#FDD800] active:scale-[0.98] disabled:opacity-60 disabled:pointer-events-none"
                    aria-label={mode === 'signin' ? '카카오로 로그인' : '카카오로 회원가입'}
                  >
                    {kakaoBusy ? (
                      <span className="h-4 w-4 animate-spin rounded-full border-2 border-black/30 border-t-black" />
                    ) : (
                      <KakaoLogo />
                    )}
                    <span>
                      {kakaoBusy
                        ? '카카오 처리 중…'
                        : mode === 'signin'
                          ? '카카오로 로그인'
                          : '카카오로 회원가입'}
                    </span>
                  </button>
                )}

                {mode === 'signin' ? (
                  <button
                    type="button"
                    className="block w-full text-center text-xs text-ink-mute hover:text-ink"
                    onClick={() => {
                      setMode('signup-type');
                      setError(null);
                    }}
                  >
                    처음이신가요? <span className="font-semibold text-accent">회원가입</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="block w-full text-center text-xs text-ink-mute hover:text-ink"
                    onClick={() => {
                      setMode('signin');
                      setError(null);
                    }}
                  >
                    이미 계정이 있으신가요? <span className="font-semibold text-accent">로그인</span>
                  </button>
                )}
              </>
            )}
          </>
        )}

        <p className="text-center text-[10px] text-ink-dim">
          주민등록번호는 저장하지 않습니다. 외부 본인확인기관 결과만 보관합니다.
        </p>
      </div>

      {inAppWarning && (
        <InAppBrowserWarningModal
          browserLabel={inAppWarning.label}
          browserName={inAppWarning.name}
          isPwa={inAppWarning.isPwa}
          onClose={() => setInAppWarning(null)}
          onContinueWithEmail={() => {
            // 이메일 로그인 폼에 포커스 — signin 모드로 유지하고 email input 으로 스크롤
            setMode('signin');
            window.setTimeout(() => {
              const el = document.getElementById('email-input');
              if (el) {
                el.focus();
                el.scrollIntoView({ behavior: 'smooth', block: 'center' });
              }
            }, 50);
          }}
        />
      )}
    </div>
  );
}

function AppleLogo() {
  return (
    <svg width="16" height="16" viewBox="0 0 814 1000" aria-hidden="true" fill="currentColor">
      <path d="M788.1 340.9c-5.8 4.5-108.2 62.2-108.2 190.5 0 148.4 130.3 200.9 134.2 202.2-.6 3.2-20.7 71.9-68.7 141.9-42.8 61.6-87.5 123.1-155.5 123.1s-85.5-39.5-164-39.5c-76.5 0-103.7 40.8-165.9 40.8s-105.6-57-155.5-127C46.7 790.7 0 663 0 541.8c0-194.4 126.4-297.5 250.8-297.5 66.1 0 121.2 43.4 162.7 43.4 39.5 0 101.1-46 176.3-46 28.5 0 130.9 2.6 198.3 99.2zm-234-181.5c31.1-36.9 53.1-88.1 53.1-139.3 0-7.1-.6-14.3-1.9-20.1-50.6 1.9-110.8 33.7-147.1 75.8-28.5 32.4-55.1 83.6-55.1 135.5 0 7.8 1.3 15.6 1.9 18.1 3.2.6 8.4 1.3 13.6 1.3 45.4 0 102.5-30.4 135.5-71.3z" />
    </svg>
  );
}

function GoogleLogo() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" xmlns="http://www.w3.org/2000/svg" aria-hidden>
      <path
        fill="#4285F4"
        d="M17.64 9.2c0-.637-.057-1.251-.164-1.84H9v3.481h4.844a4.14 4.14 0 0 1-1.796 2.716v2.259h2.908c1.702-1.567 2.684-3.875 2.684-6.615z"
      />
      <path
        fill="#34A853"
        d="M9 18c2.43 0 4.467-.806 5.956-2.184l-2.908-2.259c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 0 0 9 18z"
      />
      <path
        fill="#FBBC05"
        d="M3.964 10.706A5.41 5.41 0 0 1 3.682 9c0-.593.102-1.17.282-1.706V4.962H.957A8.997 8.997 0 0 0 0 9c0 1.452.348 2.827.957 4.038l3.007-2.332z"
      />
      <path
        fill="#EA4335"
        d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.962L3.964 7.294C4.672 5.167 6.656 3.58 9 3.58z"
      />
    </svg>
  );
}

function KakaoLogo() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" xmlns="http://www.w3.org/2000/svg" aria-hidden>
      <path
        fill="#191919"
        d="M9 1.5C4.582 1.5 1 4.27 1 7.69c0 2.226 1.522 4.18 3.808 5.27-.15.508-.96 3.236-.992 3.395 0 0-.02.166.087.23.107.063.232.014.232.014.225-.031 3.486-2.291 4.052-2.673A11.59 11.59 0 0 0 9 13.88c4.418 0 8-2.77 8-6.19S13.418 1.5 9 1.5z"
      />
    </svg>
  );
}
