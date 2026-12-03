import { describe, it, expect, vi } from 'vitest';
vi.mock('@/lib/supabase', () => ({ supabase: {} }));
vi.mock('@/lib/native', () => ({ isNativeApp: () => false }));
const { providerLabel, isSocialProvider, accountRecoveryErrorMessage, passwordResetRedirect } = await import('./accountRecovery');

describe('accountRecovery', () => {
  it('가입 방식 이름', () => {
    expect(providerLabel('google')).toBe('Google');
    expect(providerLabel('email')).toBe('이메일·비밀번호');
    expect(isSocialProvider('kakao')).toBe(true);
    expect(isSocialProvider('email')).toBe(false);
  });
  it('서버 오류 코드를 사용자 문구로', () => {
    expect(accountRecoveryErrorMessage(new Error('too_many_attempts'))).toContain('1시간');
    expect(accountRecoveryErrorMessage({ message: 'invalid_input' })).toContain('정확히');
    expect(accountRecoveryErrorMessage(new Error('boom'))).toContain('다시 시도');
  });
  it('재설정 링크: 웹은 현재 주소, 앱은 www.deudda.com', () => {
    expect(passwordResetRedirect('https://srr-playlist.vercel.app', false)).toBe('https://srr-playlist.vercel.app/auth/reset');
    expect(passwordResetRedirect('capacitor://localhost', true)).toBe('https://www.deudda.com/auth/reset');
  });
});

describe('재설정 메일로 들어온 로그인', () => {
  it('PASSWORD_RECOVERY 면 재설정 화면으로 보낸다', async () => {
    const { shouldOpenPasswordReset } = await import('./accountRecovery');
    expect(shouldOpenPasswordReset('PASSWORD_RECOVERY', '/')).toBe(true);
    expect(shouldOpenPasswordReset('PASSWORD_RECOVERY', '/auth/reset')).toBe(false);
    expect(shouldOpenPasswordReset('SIGNED_IN', '/')).toBe(false);
  });
});

describe('재설정 링크 주소 판별', () => {
  it('type=recovery / recovery=1 을 알아본다', async () => {
    const { isRecoveryUrl, shouldOpenPasswordReset } = await import('./accountRecovery');
    expect(isRecoveryUrl('#access_token=x&type=recovery', '')).toBe(true);
    expect(isRecoveryUrl('', '?code=abc&recovery=1')).toBe(true);
    expect(isRecoveryUrl('#access_token=x&type=signup', '?code=abc')).toBe(false);
    expect(shouldOpenPasswordReset('INITIAL_SESSION', '/', true)).toBe(true);
    expect(shouldOpenPasswordReset('TOKEN_REFRESHED', '/', true)).toBe(false);
  });
});
