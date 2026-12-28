// PayApp REST API v2 서명 규칙 검증 (supabase/functions/_shared/payapp.ts).
// 문서: https://docs.payapp.kr/dev_center01.html — hash = sha256(userid + requestdate + requestkey)
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  PAYAPP_API_URL_V2, PayappConfigError, parsePayappResponse, payappApiUrl, payappPost,
  requestDateKst, sha256Hex, signPayappParams, verifyPayappWebhookHash, webhookHashBlocks,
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

describe('verifyPayappWebhookHash', () => {
  const userid = 'seller1';
  const requestkey = 'rk_secret';
  const responsedate = '20261228153000';

  it('올바른 hash 는 ok', async () => {
    const hash = await sha256Hex(`${userid}${responsedate}${requestkey}`);
    expect(await verifyPayappWebhookHash({ userid, responsedate, hash }, { userid, requestkey })).toBe('ok');
  });

  it('대문자 hash 도 ok', async () => {
    const hash = (await sha256Hex(`${userid}${responsedate}${requestkey}`)).toUpperCase();
    expect(await verifyPayappWebhookHash({ userid, responsedate, hash }, { userid, requestkey })).toBe('ok');
  });

  it('다른 키로 만든 hash 는 fail', async () => {
    const hash = await sha256Hex(`${userid}${responsedate}other`);
    expect(await verifyPayappWebhookHash({ userid, responsedate, hash }, { userid, requestkey })).toBe('fail');
  });

  it('통보 userid 를 바꿔 만든 hash 는 우리 userid 기준이라 fail', async () => {
    const hash = await sha256Hex(`attacker${responsedate}${requestkey}`);
    expect(await verifyPayappWebhookHash({ userid: 'attacker', responsedate, hash }, { userid, requestkey })).toBe('fail');
  });

  it('hash 또는 responsedate 가 없으면 absent', async () => {
    expect(await verifyPayappWebhookHash({ userid, responsedate }, { userid, requestkey })).toBe('absent');
    expect(await verifyPayappWebhookHash({ userid, hash: 'ab' }, { userid, requestkey })).toBe('absent');
  });

  it('키 미등록이면 no_key', async () => {
    expect(await verifyPayappWebhookHash({ userid, responsedate, hash: 'ab' }, { userid, requestkey: '' })).toBe('no_key');
  });
});

describe('webhookHashBlocks', () => {
  it('fail 은 항상 거부', () => {
    expect(webhookHashBlocks('fail', 4)).toBe(true);
    expect(webhookHashBlocks('fail', 1)).toBe(true);
  });
  it('absent 는 결제/취소 상태에서 거부, 요청(1)·입금대기(10)는 통과', () => {
    expect(webhookHashBlocks('absent', 4)).toBe(true);
    expect(webhookHashBlocks('absent', 64)).toBe(true);
    expect(webhookHashBlocks('absent', 9)).toBe(true);
    expect(webhookHashBlocks('absent', null)).toBe(true);
    expect(webhookHashBlocks('absent', 1)).toBe(false);
    expect(webhookHashBlocks('absent', 10)).toBe(false);
  });
  it('ok·no_key 는 통과', () => {
    expect(webhookHashBlocks('ok', 4)).toBe(false);
    expect(webhookHashBlocks('no_key', 4)).toBe(false);
  });
});
