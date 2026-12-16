/**
 * artistAppGate.ts — 앱(iOS/Android)에서는 아티스트 유료 기능을 열지 않는다.
 *
 * App Store 심사(2026-11-30, 3.1.1): 앱 밖에서 결제한 구독으로 유료 기능을 쓰게 하면서
 * 인앱결제로는 팔지 않는다는 지적. 감상 구독은 리더 앱 예외(3.1.3(a), 음악)로 설명하고,
 * 매장·본사 요금제는 B2B(3.1.3(c))로 설명한다. 아티스트 요금제(음원 업로드·유통·정산)는
 * 감상 콘텐츠가 아니라 유료 기능이라 그 예외에 들지 않으므로 앱에서는 아예 진입시키지 않는다.
 * 웹에서는 그대로다.
 *
 * 안내 문구에는 결제·가격·웹 주소·링크를 넣지 않는다(앱 밖 결제 유도 금지).
 */
import { isNativeApp } from '@/lib/native';

export function artistToolsInApp(): boolean {
  // __APP_BUILD__ 는 빌드 상수 — 앱 번들에서는 false 로 접혀 아티스트 정산 코드가 번들에서 빠진다(2.5.19).
  return !__APP_BUILD__ && !isNativeApp();
}

export const ARTIST_WEB_ONLY_TITLE = '아티스트 기능은 PC에서 이용할 수 있어요';
export const ARTIST_WEB_ONLY_BODY = '음원 등록·관리는 PC 브라우저의 듣다에서 이용해 주세요.';
