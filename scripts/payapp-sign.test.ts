// PayApp REST API v2 서명 규칙 검증 (supabase/functions/_shared/payapp.ts).
// 문서: https://docs.payapp.kr/dev_center01.html — hash = sha256(userid + requestdate + requestkey)
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  PAYAPP_API_URL_V2, PayappConfigError, parsePayappResponse, payappApiUrl, payappPost,
  requestDateKst, signPayappParams,
} from '../supabase/functions/_shared/payapp';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

describe('payappApiUrl', () => {
  it('defaults to v2', () => {
    expect(payappApiUrl(undefined)).toBe(PAYAPP_API_URL_V2);
    expect(payappApiUrl('')).toBe(PAYAPP_API_URL_V2);
  });
  it('replaces the legacy apiLoad.html URL with v2', () => {
    expect(payappApiUrl('https://api.payapp.kr/oapi/apiLoad.html')).toBe(PAYAPP_API_URL_V2);
  });
  it('keeps any other explicit override', () => {
    expect(payappApiUrl('https://example.test/mock')).toBe('https://example.test/mock');
  });
});

describe('requestDateKst', () => {
  it('formats yyyymmddhhiiss in KST (UTC+9)', () => {
    expect(requestDateKst(new Date('2026-10-07T04:30:00Z'))).toBe('20261007133000');
    // crosses midnight into the next KST day
    expect(requestDateKst(new Date('2026-12-31T15:00:05Z'))).toBe('20270101000005');
  });
});

describe('signPayappParams', () => {
  const now = new Date('2026-10-07T04:30:00Z');

  it('adds requestdate and sha256(userid + requestdate + requestkey) for rebillCancel', async () => {
    const p = new URLSearchParams({ cmd: 'rebillCancel', userid: 'shop', linkkey: 'LK', rebill_no: '123' });
    await signPayappParams(p, { userid: 'shop', requestkey: 'RK', now });
    expect(p.get('requestdate')).toBe('20261007133000');
    expect(p.get('hash')).toBe(sha('shop20261007133000RK'));
    expect(p.has('requestkey')).toBe(false); // 비밀키는 본문에 싣지 않는다
  });

  it('signs paycancel too', async () => {
    const p = new URLSearchParams({ cmd: 'paycancel', userid: 'shop' });
    await signPayappParams(p, { userid: 'shop', requestkey: 'RK', now });
    expect(p.get('hash')).toBe(sha('shop20261007133000RK'));
  });

  it('leaves unsigned cmds (payrequest, rebillRegist) untouched', async () => {
    for (const cmd of ['payrequest', 'rebillRegist']) {
      const p = new URLSearchParams({ cmd, userid: 'shop' });
      await signPayappParams(p, { userid: 'shop', requestkey: '', now });
      expect(p.has('requestdate')).toBe(false);
      expect(p.has('hash')).toBe(false);
    }
  });

  it('refuses to send a signed cmd without requestkey', async () => {
    const p = new URLSearchParams({ cmd: 'rebillCancel', userid: 'shop' });
    await expect(signPayappParams(p, { userid: 'shop', requestkey: '' })).rejects.toBeInstanceOf(PayappConfigError);
  });
});

describe('parsePayappResponse', () => {
  it('parses success', () => {
    const r = parsePayappResponse('state=1&errorMessage=&errno=00000');
    expect(r.ok).toBe(true);
    expect(r.errno).toBe('00000');
  });
  it('parses failure with a URL-encoded Korean message', () => {
    const r = parsePayappResponse(`state=0&errorMessage=${encodeURIComponent('취소가 가능한 상태가 아닙니다')}&errno=80010`);
    expect(r.ok).toBe(false);
    expect(r.errorMessage).toBe('취소가 가능한 상태가 아닙니다');
  });
});

describe('payappPost', () => {
  it('posts the signed form to v2', async () => {
    let url = ''; let body = '';
    const fetchImpl = (async (u: string, init: RequestInit) => {
      url = u; body = String(init.body);
      return new Response('state=1&errorMessage=&errno=00000');
    }) as unknown as typeof fetch;
    const p = new URLSearchParams({ cmd: 'rebillCancel', userid: 'shop', linkkey: 'LK', rebill_no: '9' });
    const r = await payappPost(p, { userid: 'shop', requestkey: 'RK', apiUrl: 'https://api.payapp.kr/oapi/apiLoad.html', fetchImpl });
    expect(r.ok).toBe(true);
    expect(url).toBe(PAYAPP_API_URL_V2);
    const sent = new URLSearchParams(body);
    expect(sent.get('cmd')).toBe('rebillCancel');
    expect(sent.get('hash')).toBe(sha(`shop${sent.get('requestdate')}RK`));
  });
});
