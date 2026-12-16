// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('@/lib/supabase', () => ({ supabase: { rpc: vi.fn() } }));

import {
  classifyTouch, mergeFirstTouch, sanitizeUtm, acquisitionMetadata, buildSignUpParams,
  parseGaCookieClientId, parseGaSessionId, captureAcquisition, readFirstTouch, readSessionTouch,
  claimAndSendSignUp, type AcqTouch,
} from './acquisition';
import { supabase } from '@/lib/supabase';

const NOW = new Date('2026-12-16T00:00:00Z');
const ch = (url: string, ref: string | null = null) => classifyTouch(url, ref, NOW)?.channel ?? null;

describe('classifyTouch — UTM 우선', () => {
  it('인스타 광고 / 일반을 매체로 구분', () => {
    expect(ch('https://www.deudda.com/?utm_source=instagram&utm_medium=paid_social')).toBe('instagram_ad');
    expect(ch('https://www.deudda.com/?utm_source=ig&utm_medium=cpc')).toBe('instagram_ad');
    expect(ch('https://www.deudda.com/?utm_source=instagram&utm_medium=social')).toBe('instagram_organic');
    expect(ch('https://www.deudda.com/?utm_source=instagram')).toBe('instagram_organic');
  });
  it('네이버 카페 배너는 태그로만', () => {
    expect(ch('https://www.deudda.com/?utm_source=naver_cafe&utm_medium=banner')).toBe('naver_cafe_banner');
    expect(ch('https://www.deudda.com/?utm_source=naver&utm_medium=cafe_banner')).toBe('naver_cafe_banner');
  });
  it('기사는 태그로만', () => {
    expect(ch('https://www.deudda.com/?utm_source=hankyung&utm_medium=article')).toBe('article');
    expect(ch('https://www.deudda.com/?utm_source=press')).toBe('article');
  });
  it('검색 태그', () => {
    expect(ch('https://www.deudda.com/?utm_source=naver&utm_medium=organic')).toBe('naver_search');
    expect(ch('https://www.deudda.com/?utm_source=google&utm_medium=search')).toBe('google_search');
  });
  it('기타 태그는 other', () => {
    expect(ch('https://www.deudda.com/?utm_source=kakao&utm_medium=message')).toBe('other');
    expect(ch('https://www.deudda.com/?utm_source=naver&utm_medium=cpc')).toBe('other');
  });
  it('UTM 은 리퍼러보다 우선', () => {
    expect(ch('https://www.deudda.com/?utm_source=instagram&utm_medium=paid', 'https://www.google.com/')).toBe('instagram_ad');
  });
});

describe('classifyTouch — 태그 없는 리퍼러는 확실한 것만', () => {
  it('네이버/구글 검색 결과 페이지', () => {
    expect(ch('https://www.deudda.com/', 'https://search.naver.com/search.naver?query=x')).toBe('naver_search');
    expect(ch('https://www.deudda.com/', 'https://m.search.naver.com/')).toBe('naver_search');
    expect(ch('https://www.deudda.com/', 'https://www.google.com/')).toBe('google_search');
    expect(ch('https://www.deudda.com/', 'https://www.google.co.kr/')).toBe('google_search');
  });
  it('인스타그램(태그 없음) → 일반', () => {
    expect(ch('https://www.deudda.com/', 'https://l.instagram.com/')).toBe('instagram_organic');
  });
  it('태그 없는 카페·언론사는 기사/카페 배너로 추정하지 않는다', () => {
    expect(ch('https://www.deudda.com/', 'https://cafe.naver.com/somecafe')).toBe('other');
    expect(ch('https://www.deudda.com/', 'https://www.hankyung.com/article/1')).toBe('other');
  });
  it('리퍼러 없음 → 직접·미확인', () => {
    expect(ch('https://www.deudda.com/', '')).toBe('direct_unknown');
    expect(ch('https://www.deudda.com/', null)).toBe('direct_unknown');
  });
  it('우리 사이트·로그인·결제 복귀는 새 유입이 아님', () => {
    expect(classifyTouch('https://www.deudda.com/auth/callback?code=abc', 'https://accounts.google.com/', NOW)).toBeNull();
    expect(classifyTouch('https://www.deudda.com/', 'https://kauth.kakao.com/oauth', NOW)).toBeNull();
    expect(classifyTouch('https://www.deudda.com/pricing', 'https://www.deudda.com/', NOW)).toBeNull();
    expect(classifyTouch('https://www.deudda.com/payment/success', 'https://www.payapp.kr/x', NOW)).toBeNull();
    expect(classifyTouch('https://www.deudda.com/', 'https://abc.supabase.co/auth/v1/callback', NOW)).toBeNull();
  });
});

describe('개인정보 정리', () => {
  it('랜딩은 pathname 만(쿼리·토큰 제거)', () => {
    const t = classifyTouch('https://www.deudda.com/signup?token=SECRET&email=a%40b.com#x', null, NOW)!;
    expect(t.landing_path).toBe('/signup');
    expect(JSON.stringify(t)).not.toContain('SECRET');
  });
  it('이메일처럼 보이는 UTM 은 버린다', () => {
    expect(sanitizeUtm('someone@example.com')).toBeNull();
    expect(sanitizeUtm('  Instagram ')).toBe('instagram');
    expect(sanitizeUtm('x'.repeat(300))!.length).toBe(100);
  });
  it('리퍼러는 호스트만 저장', () => {
    const t = classifyTouch('https://www.deudda.com/', 'https://search.naver.com/search.naver?query=%EB%93%A3%EB%8B%A4', NOW)!;
    expect(t.ref_host).toBe('search.naver.com');
  });
});

describe('mergeFirstTouch — 최초 유입 보존', () => {
  const t = (channel: AcqTouch['channel']): AcqTouch => ({
    channel, utm_source: null, utm_medium: null, utm_campaign: null, ref_host: null, landing_path: '/', at: NOW.toISOString(),
  });
  it('이미 확정 채널이면 이후 방문으로 바뀌지 않는다', () => {
    expect(mergeFirstTouch(t('instagram_ad'), t('google_search'))!.channel).toBe('instagram_ad');
  });
  it('직접·미확인은 확정 채널로 한 번 보강', () => {
    expect(mergeFirstTouch(t('direct_unknown'), t('naver_search'))!.channel).toBe('naver_search');
    expect(mergeFirstTouch(t('direct_unknown'), t('direct_unknown'))!.channel).toBe('direct_unknown');
  });
  it('새 진입이 없으면(내부 이동) 그대로', () => {
    expect(mergeFirstTouch(t('article'), null)!.channel).toBe('article');
    expect(mergeFirstTouch(null, null)).toBeNull();
  });
});

describe('captureAcquisition — 브라우저 저장', () => {
  beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
  it('광고 진입 → OAuth 복귀 → 가입 metadata 에 최초 유입 유지', () => {
    window.history.replaceState(null, '', '/?utm_source=instagram&utm_medium=paid_social&utm_campaign=winter');
    Object.defineProperty(document, 'referrer', { value: '', configurable: true });
    captureAcquisition();
    // OAuth 복귀(구글 리퍼러, 쿼리에 code)
    window.history.replaceState(null, '', '/auth/callback?code=xyz');
    Object.defineProperty(document, 'referrer', { value: 'https://accounts.google.com/', configurable: true });
    captureAcquisition();
    expect(readFirstTouch()!.channel).toBe('instagram_ad');
    expect(readSessionTouch()!.channel).toBe('instagram_ad');
    const meta = acquisitionMetadata();
    expect(meta.acq_channel).toBe('instagram_ad');
    expect(meta.acq_utm_campaign).toBe('winter');
    expect(meta.acq_landing_path).toBe('/');
    expect(JSON.stringify(meta)).not.toContain('xyz');
  });
});

describe('GA sign_up 파라미터', () => {
  it('허용 키만, 이메일·ID 는 싣지 않는다', () => {
    const p = buildSignUpParams({ method: 'google', channel: 'naver_search', account_type: 'individual' });
    expect(p).toEqual({ method: 'google', signup_channel: 'naver_search', account_type: 'individual' });
    const bad = buildSignUpParams({ method: 'a@b.com', channel: 'evil', account_type: null });
    expect(bad).toEqual({ method: 'unknown', signup_channel: 'direct_unknown', account_type: null });
  });

  it('서버가 claimed 일 때만 gtag sign_up 을 1번 보낸다', async () => {
    const gtag = vi.fn();
    (window as unknown as { gtag: unknown }).gtag = gtag;
    const rpc = supabase.rpc as unknown as ReturnType<typeof vi.fn>;
    rpc.mockResolvedValueOnce({ data: { claimed: true, state: 'claimed', method: 'email', channel: 'instagram_ad', account_type: 'individual' }, error: null });
    rpc.mockResolvedValueOnce({ data: { claimed: false, state: 'already' }, error: null });
    rpc.mockResolvedValueOnce({ data: { claimed: false, state: 'pending' }, error: null });
    expect(await claimAndSendSignUp()).toBe('sent');
    expect(await claimAndSendSignUp()).toBe('already');
    expect(await claimAndSendSignUp()).toBe('pending');
    expect(gtag).toHaveBeenCalledTimes(1);
    expect(gtag).toHaveBeenCalledWith('event', 'sign_up', { method: 'email', signup_channel: 'instagram_ad', account_type: 'individual' });
  });
});

describe('GA 쿠키 파싱', () => {
  it('_ga client_id / _ga_<id> session_id', () => {
    const c = '_ga=GA1.1.123456789.1700000000; _ga_GBS7QGPY8Q=GS1.1.1734300000.3.1.1734300100.0.0.0; x=1';
    expect(parseGaCookieClientId(c)).toBe('123456789.1700000000');
    expect(parseGaSessionId(c)).toBe('1734300000');
    expect(parseGaSessionId('_ga_GBS7QGPY8Q=GS2.1.s1734300000$o3$g1')).toBe('1734300000');
    expect(parseGaCookieClientId('x=1')).toBeNull();
  });
});
