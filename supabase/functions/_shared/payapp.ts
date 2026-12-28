// supabase/functions/_shared/payapp.ts
//
// PayApp REST API v2 공통 처리 (2026-12 PayApp 개발자센터 https://docs.payapp.kr/dev_center01.html 기준).
//
// 바뀐 점
//   · REST URL: https://api.payapp.kr/oapi/v2  (종전 /oapi/apiLoad.html)
//   · 요청 위변조·재전송 방지: 아래 cmd 는 requestdate + hash 가 필수다.
//       requestdate = yyyymmddhhiiss (PayApp 서버 시각 기준 ±15분)
//       hash        = sha256(userid + requestdate + requestkey)
//     requestkey 는 판매자 관리 사이트 "설정 > 연동 정보"의 API 호출 전용 비밀키(결제 KEY).
//     연동 KEY(linkkey)와 다른 값이며 요청 본문에 싣지 않는다 — Supabase secret PAYAPP_REQUESTKEY.
//   · payrequest / rebillRegist / billRequest 는 문서상 hash 가 없다(보내지 않는다).
//
// 순수 함수만 둔다(Deno·Node 공용) — scripts/payapp-sign.test.ts 에서 검증한다.

export const PAYAPP_API_URL_V2 = 'https://api.payapp.kr/oapi/v2';

/** 문서상 requestdate + hash 가 필수인 cmd. */
export const PAYAPP_SIGNED_CMDS: ReadonlySet<string> = new Set([
  'rebillCancel', 'rebillStop', 'rebillStart',
  'paycancel', 'paycancelreq',
  'billPay', 'billDelete',
  'cashStRegist', 'cashStCancel', 'getNaverpayCashPri',
]);

/**
 * 호출 URL. secret PAYAPP_API_URL 로 바꿀 수 있지만, 예전 주소(apiLoad.html)가 남아 있으면
 * v2 로 바꿔 쓴다 — 시크릿에 옛 주소가 박혀 있어도 이번 변경이 그대로 적용되게.
 */
export function payappApiUrl(envValue?: string | null): string {
  const v = (envValue ?? '').trim();
  if (!v || /apiLoad\.html/i.test(v)) return PAYAPP_API_URL_V2;
  return v;
}

/**
 * yyyymmddhhiiss (KST). Edge 런타임은 UTC 라 그대로 찍으면 9시간 어긋나 ±15분 허용 창을
 * 벗어난다. KST 는 서머타임이 없어 고정 +9.
 */
export function requestDateKst(now: Date = new Date()): string {
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${kst.getUTCFullYear()}${p(kst.getUTCMonth() + 1)}${p(kst.getUTCDate())}` +
    `${p(kst.getUTCHours())}${p(kst.getUTCMinutes())}${p(kst.getUTCSeconds())}`;
}

export async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export class PayappConfigError extends Error {}

/**
 * cmd 가 서명 대상이면 requestdate·hash 를 붙인다. 서명 대상인데 requestkey 가 없으면
 * PayappConfigError — 서명 없이 보내면 PayApp 이 거부하므로 미리 막고 원인을 분명히 남긴다.
 */
export async function signPayappParams(
  params: URLSearchParams,
  opts: { userid: string; requestkey: string; now?: Date },
): Promise<URLSearchParams> {
  const cmd = params.get('cmd') ?? '';
  if (!PAYAPP_SIGNED_CMDS.has(cmd)) return params;
  if (!opts.requestkey) {
    throw new PayappConfigError(`PAYAPP_REQUESTKEY 가 설정되지 않아 ${cmd} 요청에 서명할 수 없습니다.`);
  }
  const requestdate = requestDateKst(opts.now);
  params.set('requestdate', requestdate);
  params.set('hash', await sha256Hex(`${opts.userid}${requestdate}${opts.requestkey}`));
  return params;
}

export interface PayappResponse {
  ok: boolean;
  state: string;
  errno: string;
  errorMessage: string;
  fields: Record<string, string>;
  raw: string;
}

/** 응답은 URL-encoded query (state=1&errorMessage=&errno=00000). */
export function parsePayappResponse(raw: string): PayappResponse {
  const fields = Object.fromEntries(new URLSearchParams(raw).entries());
  const state = fields.state ?? '';
  return {
    ok: state === '1',
    state,
    errno: fields.errno ?? '',
    errorMessage: fields.errorMessage ?? fields.errmsg ?? '',
    fields,
    raw,
  };
}

/** 서명(필요 시) 후 v2 로 POST. */
export async function payappPost(
  params: URLSearchParams,
  opts: { userid: string; requestkey: string; apiUrl?: string | null; fetchImpl?: typeof fetch },
): Promise<PayappResponse> {
  await signPayappParams(params, opts);
  const f = opts.fetchImpl ?? fetch;
  const resp = await f(payappApiUrl(opts.apiUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
    body: params.toString(),
  });
  return parsePayappResponse(await resp.text());
}
