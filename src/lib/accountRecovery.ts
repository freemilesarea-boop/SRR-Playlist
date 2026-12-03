/**
 * accountRecovery.ts — 아이디(가입 이메일) 찾기 · 비밀번호 재설정 메일.
 *
 * 아이디 찾기: 이름 + 휴대폰 번호 → 가린 이메일 + 가입 방식 (migration 0575).
 * 비밀번호 찾기: Supabase 재설정 메일 → /auth/reset (AuthResetPasswordPage 가 새 비밀번호를 받는다).
 */
import { supabase } from '@/lib/supabase';
import { isNativeApp } from '@/lib/native';

export interface FoundAccount {
  masked_email: string;
  provider: string;
  joined_on: string;
}

const PROVIDER_LABEL: Record<string, string> = {
  email: '이메일·비밀번호',
  google: 'Google',
  kakao: '카카오',
  apple: 'Apple',
};

/** 가입 방식 안내 문구. 소셜 가입자는 비밀번호 대신 그 버튼으로 로그인한다. */
export function providerLabel(provider: string): string {
  return PROVIDER_LABEL[provider] ?? provider;
}

export function isSocialProvider(provider: string): boolean {
  return provider !== 'email';
}

export function accountRecoveryErrorMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : typeof e === 'object' && e && 'message' in e ? String((e as { message: unknown }).message) : String(e);
  if (/too_many_attempts/.test(msg)) return '조회를 너무 많이 시도했어요. 1시간 뒤에 다시 시도해 주세요.';
  if (/invalid_input/.test(msg)) return '이름과 휴대폰 번호를 정확히 입력해 주세요.';
  if (/rate limit|security purposes/i.test(msg)) return '메일을 너무 자주 요청했어요. 잠시 후 다시 시도해 주세요.';
  return '잠시 후 다시 시도해 주세요.';
}

export async function findAccountByNamePhone(fullName: string, phone: string): Promise<FoundAccount[]> {
  const { data, error } = await supabase.rpc('find_account_by_name_phone', {
    p_full_name: fullName.trim(),
    p_phone: phone,
  });
  if (error) throw error;
  return (data ?? []) as FoundAccount[];
}

/** 재설정 링크가 돌아올 주소. 앱에서는 웹(www.deudda.com)에서 새 비밀번호를 정한다. */
export function passwordResetRedirect(origin = typeof window === 'undefined' ? '' : window.location.origin, native = isNativeApp()): string {
  return `${native ? 'https://www.deudda.com' : origin}/auth/reset`;
}

export async function sendPasswordResetEmail(email: string): Promise<void> {
  const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), { redirectTo: passwordResetRedirect() });
  if (error) throw error;
}

/**
 * 재설정 메일 링크로 들어와 로그인된 순간(PASSWORD_RECOVERY) 새 비밀번호 화면으로 보낼지.
 *
 * 2026-12-03: 메일 링크를 누르면 로그인만 되고 비밀번호를 바꾸는 화면이 나오지 않았다.
 * 링크의 돌아올 주소(/auth/reset)가 Supabase 허용 목록에 없으면 Supabase 는 사이트 첫 화면으로
 * 돌려보내고, 세션만 만들어진다. 앱이 이 이벤트를 직접 보고 재설정 화면으로 옮긴다.
 */
export function shouldOpenPasswordReset(event: string, pathname: string, recoveryLinkSeen = false): boolean {
  if (pathname === '/auth/reset') return false;
  if (event === 'PASSWORD_RECOVERY') return true;
  // supabase-js 는 주소의 토큰을 구독보다 먼저 처리해 PASSWORD_RECOVERY 를 놓칠 수 있다 →
  // 부팅 때 주소에서 본 type=recovery 표시로도 판단한다.
  return recoveryLinkSeen && (event === 'SIGNED_IN' || event === 'INITIAL_SESSION');
}

export const RECOVERY_FLAG_KEY = 'deudda:pw-recovery';

/** 메일 링크 주소(#…type=recovery 또는 ?recovery=1)인지. */
export function isRecoveryUrl(hash: string, search: string): boolean {
  return /(^|[#&?])type=recovery(&|$)/.test(hash) || /(^|[?&])(type=recovery|recovery=1)(&|$)/.test(search);
}

export function recoveryLinkSeen(): boolean {
  try { return sessionStorage.getItem(RECOVERY_FLAG_KEY) === '1'; } catch { return false; }
}

export function clearRecoveryLinkSeen(): void {
  try { sessionStorage.removeItem(RECOVERY_FLAG_KEY); } catch { /* 저장소 없음 */ }
}
