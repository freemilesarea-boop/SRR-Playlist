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
