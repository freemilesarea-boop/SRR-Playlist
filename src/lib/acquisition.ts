/**
 * acquisition.ts — 유입 경로(채널) 자동 분류 + 최초 유입(first touch) 보존.
 * Migration: supabase/migrations/0580_acquisition_funnel.sql
 *
 * 원칙
 *  - 광고 UTM 이 있으면 UTM 을 우선한다.
 *  - 태그 없는 유입은 리퍼러 호스트로만 판단하고, 확실한 것(네이버/구글 검색 결과 페이지,
 *    인스타그램)만 채널로 확정한다. 태그 없는 카페·뉴스 사이트는 '기사'/'카페 배너'로
 *    추정하지 않고 'other'(기타 사이트)로 둔다.
 *  - 리퍼러가 없으면 '직접·미확인'.
 *  - 저장 값에는 개인정보가 들어가지 않게 한다: URL 은 pathname 만, 쿼리·해시·토큰은 버리고,
 *    '@' 가 섞인 UTM 값은 버린다.
 *
 * 최초 유입은 localStorage 에 한 번 기록되고, 가입(signUp metadata / OAuth 후 RPC) 때
 * users.acq_* 로 옮겨진다. 이후 방문에서 바뀌지 않는다 — 단 저장된 값이 '직접·미확인'이고
 * 새 방문이 확정 채널이면 한 번 보강한다(OAuth 왕복 등으로 리퍼러를 잃은 경우 대비).
 */

export const ACQ_CHANNELS = [
  'instagram_ad',
  'instagram_organic',
  'naver_cafe_banner',
  'naver_search',
  'google_search',
  'article',
  'other',
  'direct_unknown',
] as const;

export type AcqChannel = (typeof ACQ_CHANNELS)[number];

export const ACQ_CHANNEL_LABEL: Record<AcqChannel, string> = {
  instagram_ad: '인스타그램 광고',
  instagram_organic: '인스타그램 일반',
  naver_cafe_banner: '네이버 카페 배너',
  naver_search: '네이버 검색',
  google_search: '구글 검색',
  article: '기사',
  other: '기타 사이트·태그',
  direct_unknown: '직접·미확인',
};

export function acqChannelLabel(key: string | null | undefined): string {
  if (!key) return '미확인';
  return (ACQ_CHANNEL_LABEL as Record<string, string>)[key] ?? key;
}

export interface AcqTouch {
  channel: AcqChannel;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  ref_host: string | null;
  landing_path: string | null;
  at: string; // ISO
}

/** 우리 도메인·로그인·결제 왕복에서 돌아온 리퍼러는 유입으로 치지 않는다. */
const IGNORED_REF_HOST_PATTERNS: RegExp[] = [
  /(^|\.)deudda\.com$/,
  /(^|\.)srr-playlist\.vercel\.app$/,
  /^localhost$/,
  /^accounts\.google\./,
  /(^|\.)kauth\.kakao\.com$/,
  /(^|\.)accounts\.kakao\.com$/,
  /(^|\.)appleid\.apple\.com$/,
  /(^|\.)supabase\.co$/,
  /(^|\.)nid\.naver\.com$/,
  // 결제창 복귀(웹 전용). 앱 번들에는 결제 흔적을 남기지 않는다(App Store 2.5.19).
  ...(__APP_BUILD__ ? [] : [/(^|\.)payapp\.kr$/]),
];

const PAID_MEDIUMS = new Set([
  'paid', 'cpc', 'cpm', 'ad', 'ads', 'ppc', 'paid_social', 'paidsocial', 'paid-social',
  'sponsored', 'display', 'banner_ad', 'social_paid',
]);
const ARTICLE_TOKENS = new Set(['article', 'press', 'news', 'pr', 'media']);
const SEARCH_MEDIUMS = new Set(['organic', 'search', 'seo']);

/** UTM 값 정리 — 소문자, 100자, 이메일처럼 보이는 값은 버린다. */
export function sanitizeUtm(v: string | null | undefined): string | null {
  if (v == null) return null;
  const t = String(v).trim().toLowerCase();
  if (!t || t.includes('@')) return null;
  return t.slice(0, 100);
}

function hostOf(referrer: string | null | undefined): string | null {
  if (!referrer) return null;
  try {
    const h = new URL(referrer).hostname.toLowerCase();
    return h || null;
  } catch {
    return null;
  }
}

export function isIgnoredRefHost(host: string | null): boolean {
  if (!host) return false;
  return IGNORED_REF_HOST_PATTERNS.some((re) => re.test(host));
}

function isInstagram(v: string): boolean {
  return v === 'ig' || v.includes('instagram') || v === 'insta';
}

function classifyByUtm(src: string | null, med: string | null): AcqChannel | null {
  if (!src && !med) return null;
  const s = src ?? '';
  const m = med ?? '';
  if (isInstagram(s)) return PAID_MEDIUMS.has(m) ? 'instagram_ad' : 'instagram_organic';
  if (s.includes('cafe') || m.includes('cafe')) return 'naver_cafe_banner';
  if (ARTICLE_TOKENS.has(m) || ARTICLE_TOKENS.has(s)) return 'article';
  if (s === 'naver' && (SEARCH_MEDIUMS.has(m) || m === '')) return 'naver_search';
  if (s === 'google' && (SEARCH_MEDIUMS.has(m) || m === '')) return 'google_search';
  return 'other';
}

function classifyByRefHost(host: string): AcqChannel {
  if (host === 'search.naver.com' || host === 'm.search.naver.com') return 'naver_search';
  if (/^(www\.)?google\.[a-z.]+$/.test(host)) return 'google_search';
  if (host === 'instagram.com' || host.endsWith('.instagram.com')) return 'instagram_organic';
  return 'other';
}

/**
 * 한 번의 진입(랜딩)을 채널로 분류한다. 순수 함수.
 * @param url  진입 URL(전체). 쿼리에서 UTM 을 읽고, 저장은 pathname 만.
 * @param referrer document.referrer
 * @returns 유입으로 칠 수 없는 진입(우리 사이트·로그인·결제에서 돌아옴)이면 null
 */
export function classifyTouch(url: string, referrer: string | null | undefined, now = new Date()): AcqTouch | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const q = parsed.searchParams;
  const utm_source = sanitizeUtm(q.get('utm_source'));
  const utm_medium = sanitizeUtm(q.get('utm_medium'));
  const utm_campaign = sanitizeUtm(q.get('utm_campaign'));
  const rawHost = hostOf(referrer);
  const ignored = isIgnoredRefHost(rawHost);
  const ref_host = ignored ? null : rawHost;
  const landing_path = parsed.pathname.slice(0, 200) || '/';

  const byUtm = classifyByUtm(utm_source, utm_medium);
  if (byUtm) {
    return { channel: byUtm, utm_source, utm_medium, utm_campaign, ref_host, landing_path, at: now.toISOString() };
  }
  if (ignored) return null; // 내부 이동·OAuth/결제 복귀 — 새 유입 아님
  const channel: AcqChannel = ref_host ? classifyByRefHost(ref_host) : 'direct_unknown';
  return { channel, utm_source: null, utm_medium: null, utm_campaign: null, ref_host, landing_path, at: now.toISOString() };
}

/**
 * 저장된 최초 유입과 새 진입을 합친다. 순수 함수.
 *  - 저장값 없음 → 새 진입
 *  - 저장값이 '직접·미확인'이고 새 진입이 확정 채널 → 새 진입으로 보강
 *  - 그 외 → 저장값 유지(최초 유입 보존)
 */
export function mergeFirstTouch(stored: AcqTouch | null, next: AcqTouch | null): AcqTouch | null {
  if (!next) return stored;
  if (!stored) return next;
  if (stored.channel === 'direct_unknown' && next.channel !== 'direct_unknown') return next;
  return stored;
}

// ---------------------------------------------------------------------------
// 브라우저 저장소 연동
// ---------------------------------------------------------------------------

const FIRST_TOUCH_KEY = 'deudda.first_touch.v1';
const SESSION_TOUCH_KEY = 'deudda.session_touch.v1';

function isAcqChannel(v: unknown): v is AcqChannel {
  return typeof v === 'string' && (ACQ_CHANNELS as readonly string[]).includes(v);
}

function parseTouch(raw: string | null): AcqTouch | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Partial<AcqTouch>;
    if (!o || !isAcqChannel(o.channel)) return null;
    return {
      channel: o.channel,
      utm_source: sanitizeUtm(o.utm_source),
      utm_medium: sanitizeUtm(o.utm_medium),
      utm_campaign: sanitizeUtm(o.utm_campaign),
      ref_host: typeof o.ref_host === 'string' ? o.ref_host.slice(0, 100) : null,
      landing_path: typeof o.landing_path === 'string' ? o.landing_path.slice(0, 200) : null,
      at: typeof o.at === 'string' ? o.at : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function readFirstTouch(): AcqTouch | null {
  try {
    return parseTouch(localStorage.getItem(FIRST_TOUCH_KEY));
  } catch {
    return null;
  }
}

/** 이번 브라우저 세션의 진입 채널(방문 통계용). 없으면 null. */
export function readSessionTouch(): AcqTouch | null {
  try {
    return parseTouch(sessionStorage.getItem(SESSION_TOUCH_KEY));
  } catch {
    return null;
  }
}

/**
 * 앱 부팅 때 1회 호출. 현재 URL·리퍼러로 진입을 분류해 최초 유입과 세션 진입을 기록한다.
 * 실패해도 아무것도 막지 않는다.
 */
export function captureAcquisition(): AcqTouch | null {
  if (typeof window === 'undefined') return null;
  try {
    const touch = classifyTouch(window.location.href, document.referrer);
    const merged = mergeFirstTouch(readFirstTouch(), touch);
    if (merged) {
      try { localStorage.setItem(FIRST_TOUCH_KEY, JSON.stringify(merged)); } catch { /* noop */ }
    }
    // 세션 진입: 이번 탭 세션에서 처음 분류된 것만(내부 이동·OAuth 복귀로 덮지 않음).
    // UTM 이 붙은 새 진입이면 세션 진입도 갱신한다(같은 탭에서 광고를 다시 누른 경우).
    if (touch) {
      const cur = readSessionTouch();
      if (!cur || touch.utm_source || touch.utm_medium) {
        try { sessionStorage.setItem(SESSION_TOUCH_KEY, JSON.stringify(touch)); } catch { /* noop */ }
      }
    }
    return merged;
  } catch {
    return null;
  }
}

/** signUp metadata 에 섞어 넣을 값(auth 트리거가 users.acq_* 로 옮긴다). */
export function acquisitionMetadata(t: AcqTouch | null = readFirstTouch()): Record<string, string> {
  if (!t) return {};
  const out: Record<string, string> = { acq_channel: t.channel, acq_first_seen_at: t.at };
  if (t.utm_source) out.acq_utm_source = t.utm_source;
  if (t.utm_medium) out.acq_utm_medium = t.utm_medium;
  if (t.utm_campaign) out.acq_utm_campaign = t.utm_campaign;
  if (t.ref_host) out.acq_ref_host = t.ref_host;
  if (t.landing_path) out.acq_landing_path = t.landing_path;
  return out;
}

/** OAuth 로그인 직후 — 갓 생성된 계정에만 서버가 반영한다(기존 회원은 서버가 무시). */
export async function recordMyAcquisition(): Promise<void> {
  const t = readFirstTouch();
  if (!t) return;
  try {
    const { supabase } = await import('@/lib/supabase');
    await supabase.rpc('record_my_acquisition', { p_touch: acquisitionMetadata(t) });
  } catch { /* best-effort */ }
}

// ---------------------------------------------------------------------------
// GA4 (gtag) 연동 — 개인정보(이름·이메일·회원 ID·원본 URL)는 절대 싣지 않는다.
// ---------------------------------------------------------------------------

export const GA_MEASUREMENT_ID = 'G-GBS7QGPY8Q';

type Gtag = (...args: unknown[]) => void;
function gtagFn(): Gtag | null {
  const w = window as unknown as { gtag?: Gtag };
  return typeof w.gtag === 'function' ? w.gtag : null;
}

export interface SignUpEventParams {
  method: string;
  signup_channel: string;
  account_type: string | null;
}

/** sign_up 이벤트 파라미터 — 허용 키만, 값은 짧은 코드값만. 순수 함수. */
export function buildSignUpParams(raw: { method?: unknown; channel?: unknown; account_type?: unknown }): SignUpEventParams {
  const clean = (v: unknown, max = 40) => (typeof v === 'string' && v && !v.includes('@') ? v.slice(0, max) : null);
  return {
    method: clean(raw.method) ?? 'unknown',
    signup_channel: isAcqChannel(raw.channel) ? raw.channel : 'direct_unknown',
    account_type: clean(raw.account_type),
  };
}

export function sendSignUpEvent(p: SignUpEventParams): void {
  const g = gtagFn();
  if (!g) return;
  g('event', 'sign_up', { ...p });
}

/**
 * 가입 완료 전환을 서버에서 '한 번만' 받아 GA4 sign_up 을 보낸다.
 * 서버(claim_signup_conversion)가 가입 완료(+이메일 인증) 여부와 1회성을 보장한다 —
 * 기존 회원 로그인·중복 가입·새로고침은 claimed=false 라 아무것도 보내지 않는다.
 */
export type ClaimState = 'sent' | 'already' | 'pending' | 'error';

export async function claimAndSendSignUp(): Promise<ClaimState> {
  try {
    const { supabase } = await import('@/lib/supabase');
    const { data, error } = await supabase.rpc('claim_signup_conversion');
    if (error || !data) return 'error';
    const r = data as { claimed?: boolean; state?: string; method?: string; channel?: string; account_type?: string };
    if (!r.claimed) return r.state === 'pending' ? 'pending' : 'already';
    sendSignUpEvent(buildSignUpParams({ method: r.method, channel: r.channel, account_type: r.account_type }));
    return 'sent';
  } catch {
    return 'error';
  }
}

/** GA client_id / session_id — 서버 purchase 이벤트를 같은 GA 사용자·세션에 붙이기 위함. */
export function parseGaCookieClientId(cookie: string): string | null {
  const m = /(?:^|;\s*)_ga=GA\d\.\d\.(\d+\.\d+)/.exec(cookie);
  return m ? m[1] : null;
}

export function parseGaSessionId(cookie: string, measurementId = GA_MEASUREMENT_ID): string | null {
  const suffix = measurementId.replace(/^G-/, '');
  const re = new RegExp(`(?:^|;\\s*)_ga_${suffix}=GS\\d\\.\\d\\.(?:s)?(\\d+)`);
  const m = re.exec(cookie);
  return m ? m[1] : null;
}

export async function getGaIds(timeoutMs = 800): Promise<{ ga_client_id: string | null; ga_session_id: string | null }> {
  const fromCookie = () => ({
    ga_client_id: parseGaCookieClientId(document.cookie),
    ga_session_id: parseGaSessionId(document.cookie),
  });
  const g = gtagFn();
  if (!g) return fromCookie();
  const ask = (field: string) =>
    new Promise<string | null>((resolve) => {
      const t = window.setTimeout(() => resolve(null), timeoutMs);
      try {
        g('get', GA_MEASUREMENT_ID, field, (v: unknown) => {
          window.clearTimeout(t);
          resolve(v == null ? null : String(v));
        });
      } catch {
        window.clearTimeout(t);
        resolve(null);
      }
    });
  const [cid, sid] = await Promise.all([ask('client_id'), ask('session_id')]);
  const c = fromCookie();
  return { ga_client_id: cid ?? c.ga_client_id, ga_session_id: sid ?? c.ga_session_id };
}
