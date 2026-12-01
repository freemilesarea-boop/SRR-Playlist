# 스르륵 안내방송 음성 생성 서버 — Hugging Face Spaces(Docker) 또는 아무 Docker 호스트.
FROM python:3.11-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg git build-essential \
 && rm -rf /var/lib/apt/lists/*

# HF Spaces 는 uid 1000 으로 실행한다.
RUN useradd -m -u 1000 user
ENV HOME=/home/user \
    HF_HOME=/home/user/.cache/huggingface \
    NLTK_DATA=/home/user/nltk_data \
    PYTHONUNBUFFERED=1 \
    PORT=7860
WORKDIR /home/user/app

# CPU 전용 빌드(그래픽카드 없음). 최신판으로 받는다 — 2026-12-01 torch 2.15 에서 확인.
RUN pip install --no-cache-dir torch torchaudio --index-url https://download.pytorch.org/whl/cpu
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt \
 && pip install --no-cache-dir --no-deps \
      "git+https://github.com/myshell-ai/MeloTTS.git@209145371cff8fc3bd60d7be902ea69cbdb7965a"

USER user
# 모델·사전을 이미지에 미리 받아 둔다 — 컨테이너가 깰 때 다시 받지 않게.
RUN python -c "import nltk; [nltk.download(p, quiet=True) for p in ('cmudict','averaged_perceptron_tagger','averaged_perceptron_tagger_eng')]" \
 && python -c "from melo.api import TTS; TTS(language='KR', device='cpu')"

COPY --chown=user korean_numbers.py app.py ./
EXPOSE 7860
CMD ["python", "app.py"]
