import { useEffect } from 'react';
import { useAuthStore } from '@/store/authStore';
import { recordMyAcquisition, claimAndSendSignUp } from '@/lib/acquisition';

// 같은 탭에서 사용자별로 한 번만 시도한다(서버가 1회성을 최종 보장).
const acqSentFor = new Set<string>();
const claimDoneFor = new Set<string>();
const claimInFlight = new Set<string>();

/**
 * 0580 — 가입 완료 전환.
 *  1) 로그인되면 최초 유입을 서버에 알린다(record_my_acquisition) — 서버는 갓 만들어진
 *     계정의 빈 칸만 채우고, 기존 회원이면 아무것도 바꾸지 않는다(OAuth 가입 대비).
 *  2) 프로필이 가입 완료(signup_completed)면 claim_signup_conversion 으로 전환을 '한 번'
 *     받아 GA4 sign_up 을 보낸다. 기존 회원 로그인·새로고침·중복 가입은 서버가 claimed=false.
 */
export function useSignupConversion() {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const signupCompleted = useAuthStore((s) => !!(s.profile as { signup_completed?: boolean } | null)?.signup_completed);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    void (async () => {
      if (!acqSentFor.has(userId)) {
        acqSentFor.add(userId);
        await recordMyAcquisition();
      }
      if (cancelled || !signupCompleted) return;
      if (claimDoneFor.has(userId) || claimInFlight.has(userId)) return;
      claimInFlight.add(userId);
      try {
        const state = await claimAndSendSignUp();
        // 'pending'(아직 이메일 미인증 등)·'error' 면 다음 프로필 변화 때 다시 시도.
        if (state === 'sent' || state === 'already') claimDoneFor.add(userId);
      } finally {
        claimInFlight.delete(userId);
      }
    })();
    return () => { cancelled = true; };
  }, [userId, signupCompleted]);
}
