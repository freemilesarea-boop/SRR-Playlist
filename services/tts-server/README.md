---
title: srr-tts
sdk: docker
app_port: 7860
pinned: false
---

# 스르륵 안내방송 음성 서버 (MeloTTS 한국어)

사업자 화면 **매장 → 안내방송 만들기**에서 적은 문구를 음성(mp3)으로 바꿔 주는 서버입니다.

- **모델**: [MeloTTS-Korean](https://huggingface.co/myshell-ai/MeloTTS-Korean)
  - MIT 라이선스라 상업적으로 써도 됩니다.
  - 그래픽카드 없이 CPU로 돌아갑니다.
- **숫자 읽기**: `korean_numbers.py`가 숫자를 소리 나는 대로 한글로 바꾼 뒤 음성을 만듭니다. 예) `1근` → 한 근, `10,000원` → 만 원, `14시` → 오후 두 시, `1+1` → 원 플러스 원
- **호출하는 곳**: Supabase Edge Function `store-tts-generate`만 호출합니다. 공유 비밀값(`TTS_SHARED_SECRET`)이 없는 요청은 거부합니다.

전체 흐름은 이렇습니다.

```
화면(/business/announcements) → Edge Function store-tts-generate
  → 이 서버 /synthesize → mp3 → Supabase 저장소(store-tts/<사용자>/)
  → store_tts_announcement_create 로 예약 → 기존 매장 안내방송 재생
```

## 1. 무료로 올리기 (Hugging Face Spaces)

1. https://huggingface.co 에 가입하고 로그인합니다.
2. 오른쪽 위 프로필 → **New Space**(새 Space)를 누른 뒤 아래처럼 고릅니다.
   - Space name(이름): `srr-tts`
   - Select the Space SDK(방식): **Docker** → **Blank**(빈 템플릿)
   - Space hardware(사양): **CPU basic · FREE**(무료)
   - Visibility(공개 여부): **Public**(공개)
     - 비공개로 하면 Supabase에서 호출할 수 없습니다.
     - 코드만 공개되고, 요청은 비밀값으로 막혀 있으니 괜찮습니다.
3. 만든 Space의 **Settings**(설정) → **Variables and secrets**(변수와 비밀값) → **New secret**(새 비밀값)에 아래를 넣습니다.
   - Name(이름): `TTS_SHARED_SECRET`
   - Value(값): 아무도 모르는 긴 문자열
     - 예를 들어 터미널에서 `openssl rand -hex 32`를 실행해 나온 값을 씁니다.
     - 이 값은 3단계에서 Supabase에도 똑같이 넣습니다.
4. 파일을 올립니다. 터미널에서 아래 명령을 차례로 실행하세요. `<내아이디>`는 Hugging Face 아이디로 바꿉니다.

```bash
cd ~
```

```bash
git clone https://huggingface.co/spaces/<내아이디>/srr-tts
```

```bash
cp ~/SRR-Playlist/services/tts-server/{Dockerfile,README.md,app.py,korean_numbers.py,requirements.txt} ~/srr-tts/
```

```bash
cd ~/srr-tts && git add . && git commit -m "srr tts server" && git push
```

`git push` 할 때 비밀번호를 물으면 Hugging Face **Settings → Access Tokens**(액세스 토큰)에서 **Write**(쓰기) 권한 토큰을 만들어 넣으세요.

5. 첫 빌드는 10~20분 걸립니다. Space 화면 위쪽 상태가 **Running**(실행 중)이 되면 아래 주소에서 `{"ok":true,...}`가 보이면 됩니다.
   `https://<내아이디>-srr-tts.hf.space/health`

무료 사양은 48시간 동안 아무도 쓰지 않으면 잠듭니다. 잠든 상태에서 첫 요청은 깨어나느라 1분 안팎 걸리고, 그다음부터는 몇 초 안에 만들어집니다. 음성은 사장님이 등록할 때 한 번만 만들기 때문에, 방송 시간에는 이 서버가 잠들어 있어도 상관없습니다.

## 2. 앱 쪽 연결 (Supabase)

1. DB 변경을 적용합니다: `supabase/migrations/0574_store_tts_announcements.sql`

```bash
cd ~/SRR-Playlist && supabase db push
```

2. Supabase 대시보드 → **Edge Functions** → **Secrets**(비밀값)에 두 개를 넣습니다.
   - `TTS_SERVER_URL` = `https://<내아이디>-srr-tts.hf.space`
   - `TTS_SHARED_SECRET` = 1단계에서 만든 값과 똑같이
3. 함수를 배포합니다.

```bash
cd ~/SRR-Playlist && supabase functions deploy store-tts-generate
```

## 3. 직접 돌려 보기 (선택)

```bash
cd ~/SRR-Playlist/services/tts-server && docker build -t srr-tts . && docker run -p 7860:7860 -e TTS_SHARED_SECRET=test srr-tts
```

```bash
curl -s -X POST localhost:7860/synthesize -H 'authorization: Bearer test' -H 'content-type: application/json' -d '{"text":"삼겹살 1근에 만원"}' | head -c 200
```

숫자 읽기 테스트만 돌리려면 아래 명령을 씁니다. 모델 없이도 돌아갑니다.

```bash
cd ~/SRR-Playlist/services/tts-server && python3 -m pytest -q test_korean_numbers.py
```

## 제한 (DB `_store_tts_limits()`)

| 항목 | 값 |
|---|---|
| 문구 길이 | 200자 |
| 매장당 등록 개수 | 20개 |
| 음성 만들기 | 하루 50번 |

욕설·성인·도박 같은 금칙어는 `_store_tts_blocked_word()`에서 막습니다.
