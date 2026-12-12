// @vitest-environment jsdom
/**
 * 2026-12-11 App Review(iPad) 회귀 — 네이티브 첫 로그인 시 "불러오는 중…" 영구 정지.
 *
 * auth-js 는 setSession/exchangeCodeForSession 의 auth 잠금을 쥔 채 onAuthStateChange
 * 콜백을 await 하고, 같은 잠금이 풀려야 REST 요청(토큰 조회)이 나간다. 이 mock 은 그
 * 순서를 그대로 흉내 낸다: 콜백이 끝나기 전엔 users 조회가 응답하지 않는다.
 * 콜백이 프로필 로드를 await 하면 교착 → isProfileReady 가 영원히 false.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Cb = (event: string, session: unknown) => Promise<void> | void;
const h = vi.hoisted(() => ({
  cb: null as null | ((event: string, session: unknown) => Promise<void> | void),
  lockReleased: null as null | Promise<void>,
}));

vi.mock('@/lib/supabase', () => {
  const profile = { id: 'u1', account_type: null, role: 'user' };
  const builder = {
    select: () => builder,
    eq: () => builder,
    // 잠금이 풀린 뒤에야 응답 — auth-js 의 fetchWithAuth → getSession 대기와 같다.
    maybeSingle: async () => {
      await h.lockReleased;
      return { data: profile, error: null };
    },
  };
  return {
    isSupabaseConfigured: true,
    supabase: {
      auth: {
        getSession: async () => ({ data: { session: null } }),
        onAuthStateChange: (cb: Cb) => {
          h.cb = cb;
          return { data: { subscription: { unsubscribe() {} } } };
        },
      },
      from: () => builder,
      rpc: async () => ({ data: null, error: null }),
    },
  };
});

describe('authStore — 잠금 안에서 발화한 SIGNED_IN', () => {
  beforeEach(() => {
    (window as unknown as { __srrAuthSubBound?: boolean }).__srrAuthSubBound = false;
  });

  it('콜백이 프로필 로드를 기다리지 않아 교착 없이 프로필이 준비된다', async () => {
    const { useAuthStore } = await import('./authStore');
    await useAuthStore.getState().init();
    expect(h.cb).toBeTypeOf('function');

    // setSession 흉내: 잠금을 쥔 채 콜백을 await, 끝나야 잠금 해제.
    let release!: () => void;
    h.lockReleased = new Promise<void>((r) => { release = r; });
    const session = { user: { id: 'u1', email: null } };
    const notify = Promise.resolve(h.cb!('SIGNED_IN', session));
    const settled = await Promise.race([
      notify.then(() => 'returned'),
      new Promise((r) => setTimeout(() => r('blocked'), 200)),
    ]);
    expect(settled).toBe('returned');
    // 콜백이 돌아온 시점엔 로더 게이트가 내려가 있어야 한다(앱 화면 잠깐 노출 방지).
    expect(useAuthStore.getState().isProfileReady).toBe(false);
    release();

    await vi.waitFor(() => {
      expect(useAuthStore.getState().isProfileReady).toBe(true);
    });
    expect(useAuthStore.getState().profile?.id).toBe('u1');
  });
});
