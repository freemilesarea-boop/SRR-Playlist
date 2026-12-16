# 유입 → 가입 완료 → 첫 유료 결제 추적 (GA4 + 관리자 화면)

마이그레이션: `supabase/migrations/0580_acquisition_funnel.sql`
클라이언트: `src/lib/acquisition.ts`, `src/hooks/useSignupConversion.ts`
관리자 화면: `/admin?tab=acquisition` (정산 › 결제·매출 › **유입·전환**)

## 1. 채널 정의

| 코드 | 화면 표기 | 판정 |
|---|---|---|
| `instagram_ad` | 인스타그램 광고 | `utm_source`=instagram/ig + `utm_medium`=paid·cpc·cpm·ad(s)·paid_social·sponsored 등 |
| `instagram_organic` | 인스타그램 일반 | 인스타 태그(유료 매체 아님) 또는 instagram.com 리퍼러 |
| `naver_cafe_banner` | 네이버 카페 배너 | **태그로만**: source 나 medium 에 `cafe` |
| `naver_search` | 네이버 검색 | `utm_source=naver&utm_medium=organic/search` 또는 리퍼러 search.naver.com / m.search.naver.com |
| `google_search` | 구글 검색 | `utm_source=google&utm_medium=organic/search` 또는 리퍼러 google.* |
| `article` | 기사 | **태그로만**: medium 또는 source 가 article/press/news/pr/media |
| `other` | 기타 사이트·태그 | 위에 해당하지 않는 태그, 또는 태그 없는 다른 사이트(카페·언론사 포함 — 추정하지 않음) |
| `direct_unknown` | 직접·미확인 | 리퍼러·태그 없음(주소 입력, 앱, 메신저 등) |
| (null) | 미확인(기록 전) | 0580 배포 전 가입자·방문 |

- 최초 유입은 브라우저(localStorage `deudda.first_touch.v1`)에 한 번 저장되고 가입 때 `users.acq_*` 로 고정됩니다.
  저장값이 `직접·미확인`이면 다음 확정 채널 방문으로 한 번만 보강합니다.
- 로그인(OAuth)·결제(PayApp)·우리 도메인에서 돌아온 진입은 새 유입으로 치지 않습니다.
- 저장값: UTM(소문자, 100자, `@` 포함 값 버림), 리퍼러 **호스트**, 랜딩 **pathname**. 쿼리·토큰·이메일은 저장하지 않습니다.
- 자가응답 "어디서 듣다를 알게 되셨나요?"(`users.signup_source`)는 **선택 항목**이고 자동 유입과 별도 필드입니다.

## 2. 링크 UTM 규칙 (광고·제휴 링크에 반드시 붙이기)

| 용도 | 예시 |
|---|---|
| 인스타 광고 | `https://www.deudda.com/?utm_source=instagram&utm_medium=paid_social&utm_campaign=<캠페인>` |
| 인스타 프로필/게시물 | `?utm_source=instagram&utm_medium=social&utm_campaign=<게시물>` |
| 네이버 카페 배너 | `?utm_source=naver_cafe&utm_medium=banner&utm_campaign=<카페명>` |
| 기사 링크 | `?utm_source=<언론사>&utm_medium=article&utm_campaign=<기사>` |

캠페인명에 개인정보(이메일·전화번호)를 넣지 마세요(`@` 가 있으면 버려집니다).

## 3. 이벤트

### sign_up (브라우저, gtag)
- 조건: `users.signup_completed = true` **그리고** 이메일 인증 완료(OAuth 는 생성 시 인증) → DB 가 `signup_completed_at` 기록.
- 클라이언트가 `claim_signup_conversion()` 을 호출해 `claimed=true` 일 때만 한 번 전송. 이미 보냈거나(새로고침·재로그인),
  기존 회원(배포 시점 가입 완료자 전원 처리 완료), 가입 미완료(폼 열기·실패·취소·이메일 미인증), 중복 가입(Supabase 가 계정을 만들지 않음)은 전송 없음.
- 파라미터: `method`(email/google/kakao/apple), `signup_channel`(최초 유입 채널 코드), `account_type`.

### purchase / refund (서버, Measurement Protocol)
- `payment_orders.status` 가 `paid` 로 바뀌는 순간(PayApp 웹훅이 결제사 승인 + 금액 일치를 검증한 뒤) DB 트리거가
  outbox `ga4_conversion_events` 에 적재 → pg_cron `srr-ga4-conversions` 가 1분마다 GA4 로 전송.
- 중복 제거: `(event_name, transaction_id)` 유니크. `transaction_id` = 결제사 거래번호(mul_no)의 해시. 웹훅 재전송·재시도·정기결제 갱신 모두 거래별 1회.
- 파라미터: `value`, `currency=KRW`, `transaction_id`, `items`, `plan_type`, `is_first_payment`(yes/no), `first_touch_channel`(가입 시점 최초 유입).
- 실패·취소·결제창 이탈은 GA 이벤트 없음(관리자 화면에 별도 표시). 환불은 `refund` 이벤트. 0원·무료 체험은 purchase 아님.
- 결제 시작 화면의 GA `client_id`/`session_id` 를 주문에 저장해 같은 GA 사용자·세션에 붙입니다(모르면 무작위 client_id — 매출 합계만 맞음).
- GA 로 보내지 않는 것: 회원 ID, 이메일, 이름, 원본 주문번호, URL 쿼리·토큰.

## 4. GA4 설정 (관리자가 GA 화면에서 1회)

1. **Measurement Protocol API secret 만들기** — 관리 › 데이터 스트림 › 웹(G-GBS7QGPY8Q) › Measurement Protocol API secrets › 만들기.
2. **Supabase Vault 에 저장** (SQL Editor, 값은 채팅에 붙이지 말 것):
   ```sql
   select vault.create_secret('<API secret>', 'ga4_mp_api_secret', 'GA4 Measurement Protocol');
   ```
   저장 전까지 purchase/refund 는 outbox 에 쌓이고, 71시간이 지난 건은 GA 가 받지 않으므로 `skipped` 처리됩니다.
3. **주요 이벤트(Key events)** — 관리 › 이벤트 에서 `sign_up`, `purchase` 를 주요 이벤트로 표시.
4. **맞춤 측정기준(이벤트 범위)** — 관리 › 맞춤 정의 › 맞춤 측정기준 만들기:
   `signup_channel`, `first_touch_channel`, `is_first_payment`, `plan_type`, `method`(내장 매개변수라 이미 있으면 생략).
5. **조회** — 탐색 › 자유 형식:
   - 행: `signup_channel`(맞춤) / 값: 이벤트 수, 필터: 이벤트 이름 = sign_up
   - 행: `first_touch_channel`(맞춤), `is_first_payment`(맞춤) / 값: 이벤트 수, 구매 수익, 필터: 이벤트 이름 = purchase
   - GA 기본 채널(세션 기본 채널 그룹)과 비교하려면 행에 `세션 소스/매체` 를 추가.
   - 맞춤 측정기준은 **등록한 뒤부터** 쌓입니다(소급 안 됨).

## 5. 확인 쿼리 (운영)

```sql
-- outbox 상태
select event_name, status, count(*) from ga4_conversion_events group by 1,2;
-- 가입 완료 / GA 전송 여부(개인정보 없이 집계)
select date_trunc('day', signup_completed_at) d, count(*), count(signup_ga_claimed_at)
  from users where signup_completed_at > now() - interval '7 days' group by 1 order by 1;
```

## 6. 슬랙 · oogam 알림 (0581)

`admin_notifications` 에 한 줄 넣으면 기존 경로로 슬랙(`notification_slack_webhook_url`)과
oogam(`oogam_report_token`)에 함께 전달됩니다(1분 주기).

| 종류(kind) | 언제 | 내용 |
|---|---|---|
| `member_signup` | 가입 완료(필수 정보 + 이메일 인증 / OAuth 온보딩) 시 1회 | 이름(닉네임), 회원 유형, 가입 방법, 유입 채널(UTM), 본인 응답 |
| `payment_paid` | 결제 승인으로 status 가 paid 가 될 때 1회 | 첫 유료 결제(가입 유입 채널) / 정기결제 갱신(누적 횟수), 금액, 요금제 |
| `payment_refunded` | 환불 시 1회 | 금액, 요금제 |

이메일·전화번호는 넣지 않습니다(이메일 앞부분과 같은 기본 닉네임도 생략). 실패·취소·결제창 이탈은
알림 없음(미납은 기존 '결제 확인 필요' 알림). 같은 웹훅 재전송은 상태 변화가 없어 알림이 다시 가지 않습니다.
