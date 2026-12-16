import { Suspense, useEffect, useState } from 'react';
import { Routes, Route, Navigate, useNavigate } from 'react-router-dom';
import { useAuthStore } from '@/store/authStore';
import { canShowPurchaseUi } from '@/lib/purchaseGate';
import { useWakeLock } from '@/hooks/useWakeLock';
import { useSignupConversion } from '@/hooks/useSignupConversion';
import { useTrackVisit } from '@/hooks/useTrackVisit';
import { usePlayerStore } from '@/store/playerStore';
import { useBusinessStore } from '@/store/businessStore';
import { useThemeStore } from '@/store/themeStore';
import { usePlaybackSettingsStore } from '@/store/playbackSettingsStore';
import { isSupabaseConfigured } from '@/lib/supabase';
import { lazyWithRetry, clearChunkReloadFlag } from '@/lib/lazyWithRetry';
import { OPERATOR_ROUTE_PATHS } from '@/lib/operatorRouteRegistry';
import { installUnloadGuard, reloadApp } from '@/lib/playbackGuard';
import { shouldKeepAlive, syncBackgroundPlayback } from '@/lib/storePlaybackService';
import ConfigMissingScreen from '@/components/ConfigMissingScreen';
import Toaster from '@/components/Toaster';
import GlobalGate from '@/components/player/GlobalGate';
import Onboarding from '@/components/Onboarding';
import NativePushPrompt from '@/components/NativePushPrompt';
import AppShell from '@/components/AppShell';
import FloatingSupportButton from '@/components/FloatingSupportButton';
import { LogoMark } from '@/components/Logo';
import AppWebLegalPage from '@/components/AppWebLegalPage';

// 홈/로그인은 즉시 로드, 나머지는 라우트 단위로 코드 스플리팅.
// 앱(iOS/Android) 번들에서 뺀 화면 — App Store 2.5.19.
// `__APP_BUILD__ ? AppRemovedPage : lazyWithRetry(...)` 는 빌드 상수라서 앱 빌드에서는 원래 화면의
// import() 자체가 사라진다(lazyWithRetry 호출은 부수효과로 취급돼 라우트만 빼서는 번들에 남는다).
function AppRemovedPage() {
  return <Navigate to="/" replace />;
}

// lazyWithRetry — 새 deploy 직후 옛 manifest 의 chunk 404 시 1회 자동 reload.
import HomePage from '@/pages/HomePage';
import LoginPage from '@/pages/LoginPage';
const PlaylistPage = lazyWithRetry(() => import('@/pages/PlaylistPage'));
const BusinessPage = lazyWithRetry(() => import('@/pages/BusinessPage'));
const LibraryPage = lazyWithRetry(() => import('@/pages/LibraryPage'));
const SubscriptionPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/SubscriptionPage'));
const PricingPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/PricingPage'));
const BusinessRegisterPage = lazyWithRetry(() => import('@/pages/BusinessRegisterPage'));
const AdminPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/AdminPage'));
const ProfilePage = lazyWithRetry(() => import('@/pages/ProfilePage'));
const ChartPage = lazyWithRetry(() => import('@/pages/ChartPage'));
const SearchPage = lazyWithRetry(() => import('@/pages/SearchPage'));
const TrackSharePage = lazyWithRetry(() => import('@/pages/TrackSharePage'));
const CuratorProfilePage = lazyWithRetry(() => import('@/pages/CuratorProfilePage'));
const PaymentSuccessPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/PaymentSuccessPage'));
const PaymentFailPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/PaymentFailPage'));
const ArtistLayout = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/components/artist/ArtistLayout'));
const ArtistDashboardPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/ArtistDashboardPage'));
const ArtistContractPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/ArtistContractPage'));
const ArtistSettlementsPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/ArtistSettlementsPage'));
// 앱 번들에는 약관·개인정보 본문(웹 정기결제 조항 포함)을 넣지 않고 웹 문서를 연다 — AppWebLegalPage.
const TermsPage = __APP_BUILD__
  ? () => <AppWebLegalPage title="이용약관" path="/terms" />
  : lazyWithRetry(() => import('@/pages/legal/TermsPage'));
const ServicePage = lazyWithRetry(() => import('@/pages/ServicePage'));
const ServicePreviewPage = lazyWithRetry(() => import('@/pages/ServicePreviewPage'));
const EnterpriseGuideListPage = lazyWithRetry(() => import('@/pages/EnterpriseGuideListPage'));
const EnterpriseGuidePage = lazyWithRetry(() => import('@/pages/EnterpriseGuidePage'));
const SalesPartnersPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/SalesPartnersPage'));
const PrivacyPage = __APP_BUILD__
  ? () => <AppWebLegalPage title="개인정보 처리방침" path="/privacy" />
  : lazyWithRetry(() => import('@/pages/legal/PrivacyPage'));
const NoticePage = lazyWithRetry(() => import('@/pages/legal/NoticePage'));
const NoticePostPage = lazyWithRetry(() => import('@/pages/legal/NoticePostPage'));
const SupportPage = lazyWithRetry(() => import('@/pages/legal/SupportPage'));
const AccountDeletionPage = lazyWithRetry(() => import('@/pages/legal/AccountDeletionPage'));
const AuthCallbackPage = lazyWithRetry(() => import('@/pages/AuthCallbackPage'));
const AuthResetPasswordPage = lazyWithRetry(() => import('@/pages/AuthResetPasswordPage'));
const FindAccountPage = lazyWithRetry(() => import('@/pages/FindAccountPage'));
const CuratorStudioPage = lazyWithRetry(() => import('@/pages/CuratorStudioPage'));
const MyPlaylistsPage = lazyWithRetry(() => import('@/pages/MyPlaylistsPage'));
const UserPlaylistDetailPage = lazyWithRetry(() => import('@/pages/UserPlaylistDetailPage'));
const StorePlayerPage = lazyWithRetry(() => import('@/pages/StorePlayerPage'));
const AnnouncerPage = lazyWithRetry(() => import('@/pages/AnnouncerPage'));
const EnterpriseHqContentPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/EnterpriseHqContentPage'));
const SalespersonDashboardPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/SalespersonDashboardPage'));
const FranchiseHqDashboardPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/FranchiseHqDashboardPage'));
const EnterpriseHqMePage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/EnterpriseHqMePage'));
const EnterprisePayPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/EnterprisePayPage'));
const EnterprisePaySuccessPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/EnterprisePaySuccessPage'));
const EnterprisePayFailPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/EnterprisePayFailPage'));
const EnterpriseHqOpsPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/EnterpriseHqOpsPage'));
const EnterpriseOpsStoresPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/EnterpriseOpsStoresPage'));
const EnterpriseOpsStoreDetailPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/EnterpriseOpsStoreDetailPage'));
const EnterpriseHqIntelPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/EnterpriseHqIntelPage'));
const EnterpriseHqNotificationsPage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/EnterpriseHqNotificationsPage'));
const ExplorePlaylistsPage = lazyWithRetry(() => import('@/pages/ExplorePlaylistsPage'));
const CuratorsListPage = lazyWithRetry(() => import('@/pages/CuratorsListPage'));
const BrandPage = lazyWithRetry(() => import('@/pages/BrandPage'));
const BrandPlayerPage = lazyWithRetry(() => import('@/pages/BrandPlayerPage'));
const BrandAnnouncerPage = lazyWithRetry(() => import('@/pages/BrandAnnouncerPage'));
// ADMIN-UX-IMPLEMENT-1 — 운영자 전용 셸(소비자 AppShell 과 분리). 자체 게이트로 운영자만 진입.
const OperatorLayout = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/components/operator/OperatorLayout'));
const OperatorHomePage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/pages/OperatorHomePage'));
// ADMIN-UX-IMPLEMENT-2 — Canonical /ops 하위 라우트(레지스트리 기반 제네릭 페이지, 기존 패널 재사용).
const OperatorRoutePage = __APP_BUILD__ ? AppRemovedPage : lazyWithRetry(() => import('@/components/operator/OperatorRoutePage'));

/** 부팅 후 이만큼 정상 동작하면 chunk 복구 횟수를 초기화한다. */
const CHUNK_FLAG_CLEAR_DELAY_MS = 30_000;

function RouteFallback() {
  // chunk 로드가 10초 이상 지속되면 (네트워크 hang / 캐시 꼬임) 새로고침 안내
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    const id = window.setTimeout(() => setStuck(true), 10_000);
    return () => window.clearTimeout(id);
  }, []);
  return (
    <div className="flex h-[60vh] flex-col items-center justify-center gap-3 text-ink-mute">
      <LogoMark size={40} className="animate-pulse text-accent" />
      <p>불러오는 중…</p>
      {stuck && (
        <button
          onClick={() => reloadApp('route-fallback-stuck')}
          className="inline-flex items-center gap-1.5 rounded-full bg-accent px-4 py-2 text-sm font-bold text-white ring-1 ring-white/15 hover:bg-accent-soft"
        >
          새로고침
        </button>
      )}
    </div>
  );
}

/**
 * 결제 화면 게이트 — 앱(네이티브)에서는 결제 화면 대신 안내를 보여준다.
 * 구글/애플이 외부 결제 링크아웃을 금지하기 때문. 자세한 내용은 purchaseGate.ts.
 */
function RequireWebPurchase({ children }: { children: React.ReactNode }) {
  // 2026-12-04 App Store 3.1.1 재반려: "앱에서는 요금제 가입을 할 수 없어요" 안내 화면 자체가
  // 유료 요금제가 있다는 근거로 쓰였다. 앱에서는 결제·구독 화면에 들어오면 조용히 홈으로 보낸다.
  if (!canShowPurchaseUi()) return <Navigate to="/" replace />;
  return <>{children}</>;
}

function RequireAuth({ children }: { children: React.ReactNode }) {
  const session = useAuthStore((s) => s.session);
  const isAuthReady = useAuthStore((s) => s.isAuthReady);
  // 세션 복원 전에는 절대 /login 으로 보내지 않고 로더 표시 (로그인 루프 방지)
  if (!isAuthReady) {
    return (
      <div className="flex h-dvh flex-col items-center justify-center gap-3 text-ink-mute">
        <LogoMark size={44} className="animate-pulse text-accent" />
        <p>불러오는 중…</p>
      </div>
    );
  }
  if (!session) return <Navigate to="/login" replace />;
  // 탈퇴/비활성/프로필 상태는 App 전역 게이트가 라우트 렌더 전에 처리함
  return <>{children}</>;
}

function RequireAdmin({ children }: { children: React.ReactNode }) {
  const profile = useAuthStore((s) => s.profile);
  const isAuthReady = useAuthStore((s) => s.isAuthReady);
  const isProfileReady = useAuthStore((s) => s.isProfileReady);
  if (!isAuthReady || !isProfileReady) {
    return (
      <div className="flex h-[60vh] items-center justify-center text-ink-mute">
        권한 확인 중…
      </div>
    );
  }
  if (profile?.role !== 'admin') {
    return (
      <div className="flex h-[60vh] flex-col items-center justify-center gap-2 px-6 text-center">
        <p className="text-sm text-ink-mute">관리자 권한이 필요해요.</p>
        <Navigate to="/" replace />
      </div>
    );
  }
  return <>{children}</>;
}

export default function App() {
  const init = useAuthStore((s) => s.init);
  const authUser = useAuthStore((s) => s.user);
  const authProfile = useAuthStore((s) => s.profile);
  const isAuthReady = useAuthStore((s) => s.isAuthReady);
  const isProfileReady = useAuthStore((s) => s.isProfileReady);
  const profileError = useAuthStore((s) => s.profileError);
  const signOut = useAuthStore((s) => s.signOut);
  const loadProfile = useAuthStore((s) => s.loadProfile);
  const refreshProfile = useAuthStore((s) => s.refreshProfile);
  const initTheme = useThemeStore((s) => s.init);
  const refreshTimeSlot = useThemeStore((s) => s.refreshTimeSlot);
  const playing = usePlayerStore((s) => s.playing);
  // 매장/브랜드 플레이어 모드 — wake lock 을 재생 여부와 분리해서 유지하기 위해 필요.
  const businessMode = useBusinessStore((s) => s.businessMode);

  const initPlayback = usePlaybackSettingsStore((s) => s.init);

  useEffect(() => {
    initTheme();
    initPlayback();
  }, [initTheme, initPlayback]);

  // 1분마다 KST 시간대 체크 (자정/06시/12시/18시/21시 경계 통과 시 자동 전환)
  useEffect(() => {
    const id = window.setInterval(refreshTimeSlot, 60_000);
    return () => window.clearInterval(id);
  }, [refreshTimeSlot]);

  useEffect(() => {
    void init();
  }, [init]);

  // chunk 복구 리로드 횟수는 **부팅 직후 바로 지우지 않는다.**
  // 예전에는 여기서 즉시 지워서, 어떤 페이지 파일이 계속 실패하면
  // "실패 → 리로드 → 부팅(횟수 0으로 초기화) → 또 실패 → 리로드" 가 끝없이 돌았다
  // (2026-12-10 웹 /my/playlists 무한 새로고침 제보). 부팅 후 일정 시간 문제없이
  // 살아 있을 때만 지워서, 같은 문서 수명 안의 재실패는 정책상 1회에서 멈추게 한다.
  useEffect(() => {
    const id = window.setTimeout(clearChunkReloadFlag, CHUNK_FLAG_CLEAR_DELAY_MS);
    return () => window.clearTimeout(id);
  }, []);

  // 네이티브 앱(Capacitor) OAuth 딥링크 콜백 → 코드 교환 후 라우팅. 웹에서는 no-op.
  const navigate = useNavigate();
  useEffect(() => {
    void (async () => {
      const { initNativeAuthDeepLink } = await import('@/lib/nativeAuth');
      await initNativeAuthDeepLink((path) => navigate(path, { replace: true }));
    })();
  }, [navigate]);

  // 네이티브 푸시 알림 탭 → 알림에 담긴 앱 내부 경로로 이동. 웹에서는 no-op.
  useEffect(() => {
    void (async () => {
      const { initNativePushRouting } = await import('@/lib/nativePush');
      await initNativePushRouting((path) => navigate(path));
    })();
  }, [navigate]);

  // 재생 중 창 닫기/새로고침 시 "음악 중단" 경고 (명시적 정지/로그아웃 시 제외)
  useEffect(() => installUnloadGuard(), []);

  // 화면 꺼짐 방지 — 어떤 모드든 재생 중이면 wake lock (개인/매장 공통).
  // BRAND-PLAYER-UNATTENDED-RECOVERY-1: 매장/브랜드 플레이어는 재생이 잠깐 끊겨도
  // 화면을 살려둬야 한다. playing 에만 걸어두면 오류로 멈추는 순간 wake lock 이 풀려
  // 모니터/PC 가 잠들고, 그때부터는 자동 복구 자체가 불가능해진다.
  useWakeLock(playing || businessMode);

  // 안드로이드 백그라운드 재생 유지 — 매장 모드로 재생 중일 때만 포그라운드 서비스를 띄운다.
  // (iOS 는 AVAudioSession .playback 으로 OS 가 보장, 웹은 해당 없음 → 내부에서 no-op)
  useEffect(() => {
    const desired = shouldKeepAlive({ storeMode: businessMode, playing });
    void syncBackgroundPlayback(desired);
  }, [businessMode, playing]);

  // 앱 종료 시 서비스가 남지 않도록 정리.
  useEffect(() => () => { void syncBackgroundPlayback(false); }, []);

  useTrackVisit();
  useSignupConversion();

  if (!isSupabaseConfigured) {
    return <ConfigMissingScreen />;
  }

  // ── 전역 라우팅 분기 (auth/profile readiness 기반) ──────────────
  // 원칙: auth 복원 전 → 로더. 세션 있음+profile 로딩 → 로더. 절대 로딩 중 /login·signOut 안 함.
  const decision: 'loading' | 'withdrawn' | 'disabled' | 'profile_error' | 'profile_missing' | 'app' =
    !isAuthReady
      ? 'loading'
      : authUser
        ? !isProfileReady
          ? 'loading'
          : authProfile?.withdrawn_at
            ? 'withdrawn'
            : (authProfile as { disabled_at?: string | null } | null)?.disabled_at
              ? 'disabled'
              : !authProfile && profileError
                ? 'profile_error'
                : !authProfile
                  ? 'profile_missing'
                  : 'app'
        : 'app'; // 비로그인: public 허용, private 은 RequireAuth 가 /login 처리

  if (import.meta.env.DEV) {
     
    console.debug('[auth-route]', {
      path: window.location.pathname,
      isAuthReady, isProfileReady,
      hasSession: !!authUser, userId: authUser?.id?.slice(0, 8) ?? null,
      hasProfile: !!authProfile,
      withdrawn: !!authProfile?.withdrawn_at,
      signupCompleted: (authProfile as { signup_completed?: boolean } | null)?.signup_completed ?? null,
      profileError,
      decision,
    });
  }

  return (
    <>
      <Toaster />
      {decision === 'loading' ? (
        <AccountStatusLoader />
      ) : decision === 'withdrawn' ? (
        <WithdrawnAccountScreen onSignOut={() => void signOut()} />
      ) : decision === 'disabled' ? (
        <DisabledAccountScreen onSignOut={() => void signOut()} />
      ) : decision === 'profile_error' ? (
        <ProfileErrorScreen
          onRetry={() => authUser && void loadProfile(authUser.id)}
          onSignOut={signOut}
        />
      ) : decision === 'profile_missing' ? (
        <ProfileBootstrapScreen
          userId={authUser?.id ?? ''}
          onReload={refreshProfile}
          onSignOut={signOut}
        />
      ) : (
        <>
          <GlobalGate />
          <Onboarding />
          {/* 앱(iOS/Android)만 — 알림 허용 묻기 · 허용된 기기 토큰 재등록 */}
          <NativePushPrompt />
          {/* FAB 는 createPortal 로 body 마운트 — AppShell/라우트 의존성 0 */}
          <FloatingSupportButton />
          <Suspense fallback={<RouteFallback />}>
            <Routes>
              <Route path="/login" element={<LoginPage />} />
              <Route path="/auth/callback" element={<AuthCallbackPage />} />
              <Route path="/auth/reset" element={<AuthResetPasswordPage />} />
              <Route path="/auth/find" element={<FindAccountPage />} />
              <Route element={<AppShell />}>
                {/* ---- 공개 (비회원 열람 가능, 재생 시 Player gate 가 로그인 유도) ---- */}
                <Route index element={<HomePage />} />
                <Route path="/charts" element={<ChartPage />} />
                <Route path="/search" element={<SearchPage />} />
                <Route path="/playlist/:id" element={<PlaylistPage />} />
                <Route path="/playlists" element={<ExplorePlaylistsPage />} />
                <Route path="/track/:id" element={<TrackSharePage />} />
                <Route path="/curator/:handle" element={<CuratorProfilePage />} />
                <Route path="/curators" element={<CuratorsListPage />} />
                <Route path="/terms" element={<TermsPage />} />
                <Route path="/privacy" element={<PrivacyPage />} />
                <Route path="/notice" element={<NoticePage />} />
                <Route path="/notice/:no" element={<NoticePostPage />} />
                <Route path="/support" element={<SupportPage />} />
                {/* 구글 플레이 '데이터 삭제' 선언에 등록한 공개 URL — 로그인 뒤로 옮기면 안 된다. */}
                <Route path="/account-deletion" element={<AccountDeletionPage />} />
                <Route path="/service" element={<ServicePage />} />
                <Route path="/service/preview" element={<ServicePreviewPage />} />
                <Route path="/enterprise-guide" element={<EnterpriseGuideListPage />} />
                <Route path="/enterprise-guide/:slug" element={<EnterpriseGuidePage />} />
                {/* 앱(iOS/Android) 번들에서는 결제·요금제·아티스트 정산·본사/영업·관리자 화면을 라우트째 뺀다.
                    __APP_BUILD__ 는 빌드 상수라 이 화면들의 코드가 앱 바이너리에 아예 안 들어간다(App Store 2.5.19).
                    웹 빌드는 그대로. 앱에서 이 주소로 들어오면 맨 아래 '*' 로 홈에 간다. */}
                {!__APP_BUILD__ && (
                <>
                <Route path="/sales-partners" element={<SalesPartnersPage />} />

                {/* ---- 보호 (로그인 필요) ---- */}
                <Route path="/payment/success" element={<RequireAuth><RequireWebPurchase><PaymentSuccessPage /></RequireWebPurchase></RequireAuth>} />
                <Route path="/payment/fail" element={<RequireAuth><RequireWebPurchase><PaymentFailPage /></RequireWebPurchase></RequireAuth>} />
                {/* 아티스트 라우트는 공통 ArtistLayout 하위로 — 최상단 결제 제한 배너 항상 표시 */}
                <Route element={<RequireAuth><ArtistLayout /></RequireAuth>}>
                  <Route path="/artist" element={<ArtistDashboardPage />} />
                  <Route path="/artist/contract" element={<ArtistContractPage />} />
                  <Route path="/artist/settlements" element={<ArtistSettlementsPage />} />
                </Route>
                </>
                )}
                <Route path="/business" element={<RequireAuth><BusinessPage /></RequireAuth>} />
                <Route path="/business/player" element={<RequireAuth><StorePlayerPage /></RequireAuth>} />
                <Route path="/business/announcer" element={<RequireAuth><AnnouncerPage /></RequireAuth>} />
                <Route path="/brand" element={<RequireAuth><BrandPage /></RequireAuth>} />
                <Route path="/brand/player/:brandId" element={<RequireAuth><BrandPlayerPage /></RequireAuth>} />
                <Route path="/brand/announcer/:brandId" element={<RequireAuth><BrandAnnouncerPage /></RequireAuth>} />
                <Route path="/library" element={<RequireAuth><LibraryPage /></RequireAuth>} />
                {!__APP_BUILD__ && (
                <>
                <Route path="/subscription" element={<RequireAuth><RequireWebPurchase><SubscriptionPage /></RequireWebPurchase></RequireAuth>} />
                <Route path="/pricing" element={<RequireAuth><RequireWebPurchase><PricingPage /></RequireWebPurchase></RequireAuth>} />
                </>
                )}
                <Route path="/business/register" element={<RequireAuth><BusinessRegisterPage /></RequireAuth>} />
                <Route path="/profile" element={<RequireAuth><ProfilePage /></RequireAuth>} />
                <Route path="/curator/studio" element={<RequireAuth><CuratorStudioPage /></RequireAuth>} />
                <Route path="/my/playlists" element={<RequireAuth><MyPlaylistsPage /></RequireAuth>} />
                {!__APP_BUILD__ && (
                <>
                <Route path="/sales" element={<RequireAuth><SalespersonDashboardPage /></RequireAuth>} />
                <Route path="/enterprise/hq" element={<RequireAuth><FranchiseHqDashboardPage /></RequireAuth>} />
                <Route path="/enterprise/me" element={<RequireAuth><EnterpriseHqMePage /></RequireAuth>} />
                <Route path="/enterprise/pay" element={<RequireAuth><RequireWebPurchase><EnterprisePayPage /></RequireWebPurchase></RequireAuth>} />
                <Route path="/enterprise/pay/success" element={<RequireAuth><RequireWebPurchase><EnterprisePaySuccessPage /></RequireWebPurchase></RequireAuth>} />
                <Route path="/enterprise/pay/fail" element={<RequireAuth><RequireWebPurchase><EnterprisePayFailPage /></RequireWebPurchase></RequireAuth>} />
                <Route path="/enterprise/ops" element={<RequireAuth><EnterpriseHqOpsPage /></RequireAuth>} />
                <Route path="/enterprise/operations/stores" element={<RequireAuth><EnterpriseOpsStoresPage /></RequireAuth>} />
                <Route path="/enterprise/operations/stores/:storeId" element={<RequireAuth><EnterpriseOpsStoreDetailPage /></RequireAuth>} />
                <Route path="/enterprise/intel" element={<RequireAuth><EnterpriseHqIntelPage /></RequireAuth>} />
                <Route path="/enterprise/notifications" element={<RequireAuth><EnterpriseHqNotificationsPage /></RequireAuth>} />
                <Route path="/enterprise/content" element={<RequireAuth><EnterpriseHqContentPage /></RequireAuth>} />
                </>
                )}
                <Route path="/my/playlist/:id" element={<UserPlaylistDetailPage />} />
                {!__APP_BUILD__ && (
                <Route
                  path="/admin"
                  element={
                    <RequireAdmin>
                      <AdminPage />
                    </RequireAdmin>
                  }
                />
                )}
              </Route>
              {/* 운영자 셸 — AppShell 밖에 별도 마운트 (소비자 Sidebar/Player/BottomNav 없음).
                  RequireAuth 로 세션 확인 후, OperatorLayout 내부에서 운영자 여부를 게이트. */}
              {!__APP_BUILD__ && (
              <>
              <Route element={<RequireAuth><OperatorLayout /></RequireAuth>}>
                <Route path="/ops" element={<OperatorHomePage />} />
                {/* Canonical /ops 하위 라우트 — 레지스트리에서 파생, 기존 Admin 패널 재사용 */}
                {OPERATOR_ROUTE_PATHS.map((p) => (
                  <Route key={p} path={p} element={<OperatorRoutePage />} />
                ))}
                {/* 알 수 없는 /ops/* — 소비자 홈이 아니라 콘솔 안에서 안전 처리 */}
                <Route path="/ops/*" element={<OperatorRoutePage />} />
              </Route>
              </>
              )}
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
        </>
      )}
    </>
  );
}

function AccountStatusLoader() {
  return (
    <div className="flex h-dvh flex-col items-center justify-center gap-3 text-ink-mute">
      <LogoMark size={44} className="animate-pulse text-accent" />
      <p>불러오는 중…</p>
    </div>
  );
}

function WithdrawnAccountScreen({ onSignOut }: { onSignOut: () => void }) {
  return (
    <div className="flex h-dvh flex-col items-center justify-center gap-3 px-6 text-center">
      <LogoMark size={40} className="text-accent" />
      <p className="text-lg font-bold">이 계정은 회원 탈퇴 처리되었습니다.</p>
      <p className="text-sm text-ink-mute">
        동일한 이메일로 다시 가입하실 수 있습니다.
      </p>
      <button
        onClick={onSignOut}
        className="mt-2 rounded-xl bg-accent px-5 py-2.5 text-sm font-bold text-bg hover:opacity-90"
      >
        로그아웃 후 새로 가입하기
      </button>
    </div>
  );
}

function DisabledAccountScreen({ onSignOut }: { onSignOut: () => void }) {
  return (
    <div className="flex h-dvh flex-col items-center justify-center gap-3 px-6 text-center">
      <p className="text-lg font-bold">계정이 비활성화됐어요</p>
      <p className="text-sm text-ink-mute">
        운영자가 이 계정을 일시 비활성화했어요.<br />
        문의는 freemilesarea@gmail.com 으로 보내주세요.
      </p>
      <button
        onClick={onSignOut}
        className="mt-2 rounded-xl bg-accent px-4 py-2 text-sm font-bold text-bg hover:opacity-90"
      >
        로그아웃
      </button>
    </div>
  );
}

// 프로필 조회가 에러(네트워크 등)로 실패한 경우 — 절대 자동 signOut 하지 않고 재시도 제공.
function ProfileErrorScreen({ onRetry, onSignOut }: { onRetry: () => void; onSignOut: () => Promise<void> }) {
  return (
    <div className="flex h-dvh flex-col items-center justify-center gap-3 px-6 text-center">
      <LogoMark size={40} className="text-accent" />
      <p className="text-lg font-bold">정보를 불러오지 못했어요</p>
      <p className="text-sm text-ink-mute">네트워크 상태를 확인하고 다시 시도해주세요.</p>
      <div className="mt-2 flex gap-2">
        <button onClick={onRetry} className="rounded-xl bg-accent px-4 py-2 text-sm font-bold text-bg hover:opacity-90">
          다시 시도
        </button>
        <button onClick={() => void onSignOut()} className="rounded-xl bg-bg-card px-4 py-2 text-sm font-semibold text-ink-mute ring-1 ring-line/15 hover:text-ink">
          로그아웃
        </button>
      </div>
    </div>
  );
}

// auth 세션은 있으나 public.users 프로필이 아직 없음 (가입 트리거 지연/초기화).
// 자동 signOut 하지 않는다 — 트리거 지연을 대비해 잠깐 재조회하고, 그래도 없으면 수동 선택 제공.
function ProfileBootstrapScreen({
  userId,
  onReload,
  onSignOut,
}: {
  userId: string;
  /**
   * 반드시 "사일런트" 재조회여야 한다(refreshProfile). loadProfile 은 isProfileReady 를
   * false 로 내려 이 화면을 언마운트시키고, 재마운트되면 시도 횟수가 0 으로 돌아가
   * 무한 재조회 + 로더 깜빡임이 된다.
   */
  onReload: () => Promise<void>;
  onSignOut: () => Promise<void>;
}) {
  const [exhausted, setExhausted] = useState(false);
  useEffect(() => {
    if (!userId) return;
    let alive = true;
    let attempts = 0;
    const tick = () => {
      attempts += 1;
      void onReload().finally(() => {
        if (!alive) return;
        if (attempts >= 3) setExhausted(true);
      });
    };
    // 트리거 지연 대비 1.2초 간격 재조회 (자동 signOut 없음)
    const id = window.setInterval(() => {
      if (attempts >= 3) {
        window.clearInterval(id);
        return;
      }
      tick();
    }, 1200);
    tick();
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [userId, onReload]);

  return (
    <div className="flex h-dvh flex-col items-center justify-center gap-3 px-6 text-center">
      <LogoMark size={40} className={exhausted ? 'text-accent' : 'animate-pulse text-accent'} />
      <p className="text-lg font-bold">계정을 준비하고 있어요</p>
      <p className="text-sm text-ink-mute">
        {exhausted
          ? '가입 정보를 불러오지 못했어요. 다시 시도하거나 로그아웃 후 다시 로그인해주세요.'
          : '잠시만 기다려주세요…'}
      </p>
      {exhausted && (
        <div className="mt-2 flex gap-2">
          <button
            onClick={() => void onReload()}
            className="rounded-xl bg-accent px-4 py-2 text-sm font-bold text-bg hover:opacity-90"
          >
            다시 시도
          </button>
          <button
            onClick={() => void onSignOut()}
            className="rounded-xl bg-bg-card px-4 py-2 text-sm font-semibold text-ink-mute ring-1 ring-line/15 hover:text-ink"
          >
            로그아웃
          </button>
        </div>
      )}
    </div>
  );
}
