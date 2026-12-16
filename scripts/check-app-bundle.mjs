#!/usr/bin/env node
/**
 * check-app-bundle — 앱(iOS/Android) 번들에 결제·요금제·아티스트 정산 코드가 남았는지 검사.
 *
 * App Store 2.5.19 (2026-12-16 반려): "앱 설명에 없는 사업자 결제, 구독 요금, 아티스트
 * 지급·정산 기능이 바이너리에 숨어 있다". 화면에서 숨기는 것으로는 부족하고 코드가
 * 아예 없어야 한다. `npm run build:app` 이 끝나면 dist/ 를 훑어 금지 표식이 하나라도
 * 있으면 실패한다. 웹 빌드에는 쓰지 않는다.
 *
 * 사용: node scripts/check-app-bundle.mjs [distDir]
 */
import fs from 'node:fs';
import path from 'node:path';

const dist = path.resolve(process.argv[2] ?? 'dist');

/** [표식, 왜 금지인지] — 대소문자 무시 */
export const FORBIDDEN = [
  ['payapp', '외부 결제(PayApp)'],
  ['create-payapp', '결제 생성 함수'],
  ['payment_orders', '결제 주문'],
  ['/pricing', '요금제 화면'],
  ['/payment/', '결제 결과 화면'],
  ['/enterprise/pay', '본사 결제'],
  ['settlement', '정산'],
  ['payout', '지급'],
  ['정산', '정산'],
  ['지급 계좌', '지급'],
  ['원천징수', '지급(세금)'],
  ['요금제 가입', '요금제'],
  ['결제하기', '결제 버튼'],
  ['월 4,900', '가격'],
  ['4,900원', '가격'],
  ['₩', '가격 표기'],
];

// cap-strip-native-assets.mjs 가 앱 복사본에서 지우는 것 — 앱에는 들어가지 않으므로 검사하지 않는다.
const STRIPPED = new Set(['ffmpeg', 'robots.txt']);

function walk(dir, top = true) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (top && STRIPPED.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, false));
    else if (/\.(js|mjs|html|json|css|txt|webmanifest)$/i.test(e.name)) out.push(p);
  }
  return out;
}

if (!fs.existsSync(dist)) {
  console.error(`[check-app-bundle] ${dist} 가 없습니다. 먼저 빌드하세요.`);
  process.exit(2);
}

const hits = [];
for (const file of walk(dist)) {
  const text = fs.readFileSync(file, 'utf8');
  const lower = text.toLowerCase();
  for (const [mark, why] of FORBIDDEN) {
    let i = lower.indexOf(mark.toLowerCase());
    while (i !== -1) {
      hits.push({ file: path.relative(dist, file), mark, why, ctx: text.slice(Math.max(0, i - 60), i + 60).replace(/\s+/g, ' ') });
      i = lower.indexOf(mark.toLowerCase(), i + mark.length);
    }
  }
}

if (hits.length) {
  const byMark = new Map();
  for (const h of hits) byMark.set(h.mark, (byMark.get(h.mark) ?? 0) + 1);
  console.error(`[check-app-bundle] 앱 번들에 금지 표식 ${hits.length}건:`);
  for (const [m, n] of byMark) console.error(`  - "${m}" ${n}건`);
  for (const h of hits.slice(0, Number(process.env.CHECK_APP_BUNDLE_SHOW ?? 40))) {
    console.error(`    ${h.file} [${h.mark}] …${h.ctx}…`);
  }
  process.exit(1);
}
console.log('[check-app-bundle] OK — 결제·요금제·정산 표식 없음');
